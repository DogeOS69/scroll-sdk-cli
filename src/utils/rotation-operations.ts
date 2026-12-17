/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values are operator-owned dynamic documents. */
import * as yaml from 'js-yaml'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {RotateKeyIntent, RotateKeyIntentStatus, RotationCluster} from './rotation-cluster.js'
import type {LivenessOutpoint, RotateKeyStatus, RotationExport} from './rotation-export.js'

import {canonicalDogecoinNetwork} from './dogecoin-network.js'
import {isIntentStatus} from './rotation-cluster.js'
import {assertDeploymentIdentity, assertPredecessor, formatOutpoint, isOutpoint, pinnedCutoffHeight, rotationSigners} from './rotation-export.js'
import {assertSignerTransportChart} from './spec-bootstrap.js'
import {WP_VALUES_FILE, isFreshPoll, parseLastPolls} from './tso-signer-polls.js'

/** Runs an external tool (helm, make, kubectl) with extra env; injectable for tests. Throws on failure. */
export type Run = (command: string, args: string[], cwd: string, env: Record<string, string>) => string
export const runTool: Run = (command, args, cwd, env) => execFileSync(command, args, {cwd, encoding: 'utf8', env: {...process.env, ...env}, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000})

// ---------------------------------------------------------------- register

/**
 * Merge every current and target key into the WP `tsoSigners`, in the chart's
 * field names, canonicalizing legacy network aliases. An identical entry is a
 * no-op, and a key already registered with another transport key (or the
 * reverse, or another role/delivery/network) is an error.
 */
const REGISTRATION_FIELDS = ['delivery', 'network', 'publicKeyOverride', 'roles', 'signatureMode', 'transportMldsaPubkey', 'transportPubkey'].join(',')

export function mergeRotationSigners(existing: unknown, rotation: RotationExport): {added: string[]; signers: any[]} {
  if (!Array.isArray(existing)) throw new Error(`${WP_VALUES_FILE} has no tsoSigners list`)
  const signers = existing.map(entry => ({...entry, network: canonicalDogecoinNetwork(entry?.network)}))
  const network = canonicalDogecoinNetwork(rotation.network)
  const added: string[] = []
  for (const signer of rotationSigners(rotation)) {
    // The WP refuses a pull signer without its ML-DSA-65 transport key (dogeos-core #2018).
    if (!signer.transport_mldsa_pubkey) throw new Error(`Signer ${signer.label} (${signer.public_key}) has no transport_mldsa_pubkey in the rotation export; the WP needs it for every pull signer since dogeos-core #2018. Re-export the proposal from a portal that records each signer's ML-DSA-65 transport key; nothing was written`)
    const matches = signers.filter((entry: any) => String(entry?.publicKeyOverride ?? '').toLowerCase() === signer.public_key || String(entry?.transportPubkey ?? '').toLowerCase() === signer.transport_pubkey || String(entry?.transportMldsaPubkey ?? '').toLowerCase() === signer.transport_mldsa_pubkey)
    if (matches.length === 0) {
      signers.push({delivery: 'pull', network, publicKeyOverride: signer.public_key, roles: ['Attestation'], signatureMode: 'ecdsa', transportMldsaPubkey: signer.transport_mldsa_pubkey, transportPubkey: signer.transport_pubkey})
      added.push(signer.public_key)
      continue
    }

    // An existing entry must be exactly the registration this command would add.
    const same = (entry: any) => Object.keys(entry).sort().join(',') === REGISTRATION_FIELDS
      && String(entry.publicKeyOverride).toLowerCase() === signer.public_key && String(entry.transportPubkey).toLowerCase() === signer.transport_pubkey
      && String(entry.transportMldsaPubkey).toLowerCase() === signer.transport_mldsa_pubkey
      && entry.delivery === 'pull' && entry.network === network && entry.signatureMode === 'ecdsa'
      && Array.isArray(entry.roles) && entry.roles.length === 1 && entry.roles[0] === 'Attestation'
    if (matches.length > 1 || !same(matches[0])) throw new Error(`Signer ${signer.label} (${signer.public_key}) conflicts with an existing tsoSigners entry (another transport key, public key, role, network, signature mode or field); nothing was written. If only its transport keys are new, first run scrollsdk setup attestation-signer --update-transport with its new descriptor`)
  }

  return {added, signers}
}

/** The WP chart and version the deployment Makefile installs, so `helm template` renders the same release. */
function wpChart(deploymentDir: string, run: Run, env: Record<string, string>): string[] {
  const printed = run('make', ['-s', '--no-print-directory', '--eval=rotation-print-wp-chart: ; @echo $(WITHDRAWAL_PROCESSOR_CHART) $(WITHDRAWAL_PROCESSOR_CHART_VERSION)', 'rotation-print-wp-chart'], deploymentDir, env).trim().split(/\s+/)
  if (printed.length !== 2 || !printed[0]) throw new Error('Cannot read WITHDRAWAL_PROCESSOR_CHART and its version from the deployment Makefile')
  assertSignerTransportChart(printed[1])
  return [printed[0], '--version', printed[1]]
}

export interface RegisterOptions {cluster: RotationCluster; now?: () => number; rotation: RotationExport; run?: Run; sleep?: (ms: number) => Promise<void>; waitSeconds?: number}
export interface RegisterResult {added: string[]; installed: boolean; registered: true}

export async function registerRotation(options: RegisterOptions): Promise<RegisterResult> {
  const {cluster, rotation} = options
  const run = options.run ?? runTool
  // Every helm call, including one inside an older Makefile without --kube-context, targets the checked cluster.
  const env = {HELM_KUBECONTEXT: cluster.context}
  const status = await cluster.wpStatus()
  assertDeploymentIdentity(rotation, status)
  assertPredecessor(rotation, status)
  const file = path.join(cluster.deploymentDir, WP_VALUES_FILE)
  let values: any
  try {values = yaml.load(fs.readFileSync(file, 'utf8'))} catch {throw new Error(`Cannot read ${WP_VALUES_FILE}`)}
  const {added, signers} = mergeRotationSigners(values?.tsoSigners, rotation)
  const changed = added.length > 0 || signers.some((signer, index) => signer.network !== values.tsoSigners[index].network)
  const wanted = rotationSigners(rotation).map(signer => signer.public_key)
  const live = new Set(status.registered_signer_pubkeys.map(key => key.toLowerCase()))
  // Install changed registrations (including network aliases), or retry missing live keys.
  const install = changed || wanted.some(key => !live.has(key))
  if (install) {
    const merged = yaml.dump({...values, tsoSigners: signers}, {lineWidth: -1, noRefs: true})
    // Outside the render's catch, so a missing or too old chart keeps its own message.
    const chart = wpChart(cluster.deploymentDir, run, env)
    // Render the merged values with the chart's own guards before writing anything.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-register-'))
    try {
      fs.writeFileSync(path.join(scratch, 'values.yaml'), merged, {mode: 0o600})
      try {run('helm', ['template', 'withdrawal-processor', ...chart, '--kube-context', cluster.context, '--namespace', cluster.namespace, '--values', path.join(scratch, 'values.yaml')], cluster.deploymentDir, env)} catch {throw new Error('helm template rejected the merged tsoSigners; nothing was written')}
    } finally {fs.rmSync(scratch, {force: true, recursive: true})}

    if (changed) {
      const temporary = `${file}.tmp-${process.pid}`
      // eslint-disable-next-line no-bitwise -- keep the values file permissions
      fs.writeFileSync(temporary, merged, {flag: 'wx', mode: fs.statSync(file).mode & 0o777})
      fs.renameSync(temporary, file)
    }

    try {
      run('make', ['install-withdrawal-processor', `KUBE_CONTEXT=${cluster.context}`, `NAMESPACE=${cluster.namespace}`], cluster.deploymentDir, env)
      run('kubectl', ['--context', cluster.context, '-n', cluster.namespace, 'rollout', 'status', 'statefulset/withdrawal-processor', '--timeout=300s'], cluster.deploymentDir, env)
    } catch {throw new Error(`The WP install or rollout failed${changed ? ` after ${WP_VALUES_FILE} was updated` : ''}; fix it and re-run register, which installs again until the WP reports every key`)}
  }

  // The WP only reports keys the TSO confirmed to it; wait for every export key.
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? (ms => new Promise(resolve => {setTimeout(resolve, ms)}))
  const deadline = now() + (options.waitSeconds ?? 300) * 1000
  for (;;) {
    const registered = new Set((await cluster.wpStatus()).registered_signer_pubkeys.map(key => key.toLowerCase()))
    const missing = wanted.filter(key => !registered.has(key))
    if (missing.length === 0) return {added, installed: install, registered: true}
    if (now() >= deadline) throw new Error(`The WP does not report these keys as registered yet: ${missing.join(', ')}`)
    await sleep(5000)
  }
}

// ---------------------------------------------------------------- online

/** What a passing online check does not prove; printed with every online result. */
export const ONLINE_CHECK_LIMITS = 'Point-in-time: each key made a transport-key-authenticated TSO poll in the last 60 s. It does not prove the signer release, enforce vs observe mode, RPC or key-backend health, that old signers loaded the allowlist entry, or that the new set can sign. If the WP defers dispatch, the handoff happens later without another check.'

export interface OnlineResult {
  current: {fresh: number; required: number}
  passed: boolean
  signers: {fresh: boolean; lastPoll: null | number; publicKey: string; set: 'current' | 'target'}[]
}

/**
 * A key is online when its last authenticated poll is within `now - 60s ..= now + 5s`; a
 * missing sample or one further in the future fails. Pass: every target key, and at least M
 * of the live current attestation keys (members and M from the WP, never the export).
 */
export function onlineCheck(rotation: RotationExport, status: RotateKeyStatus, polls: Map<string, number>, nowSeconds: number): OnlineResult {
  const entry = (publicKey: string, set: 'current' | 'target') => {
    const lastPoll = polls.get(publicKey.toLowerCase())
    return {fresh: isFreshPoll(lastPoll, nowSeconds), lastPoll: lastPoll ?? null, publicKey: publicKey.toLowerCase(), set}
  }

  const current = status.current_attestation.pubkeys.map(key => entry(key, 'current'))
  const target = rotation.target.signers.map(signer => entry(signer.public_key, 'target'))
  const fresh = current.filter(item => item.fresh).length
  return {current: {fresh, required: status.current_attestation.threshold}, passed: target.every(item => item.fresh) && fresh >= status.current_attestation.threshold, signers: [...current, ...target]}
}

export async function checkOnline(cluster: RotationCluster, rotation: RotationExport, status: RotateKeyStatus, now = Date.now): Promise<OnlineResult> {
  return onlineCheck(rotation, status, parseLastPolls(await cluster.tsoMetrics()), Math.floor(now() / 1000))
}

// ---------------------------------------------------------------- send

/** The WP's five intent states and the exit code `send` reports for each. */
export const INTENT_EXIT_CODES: Readonly<Record<RotateKeyIntentStatus, number>> = {bound: 2, completed: 0, failed_terminal: 1, pending: 2, superseded: 1}
/** Intents the WP scheduler still drives toward signing; the other states are terminal. */
const ACTIVE_INTENT_STATUSES: ReadonlySet<RotateKeyIntentStatus> = new Set<RotateKeyIntentStatus>(['bound', 'pending'])

/** The bridge-funding marker a liveness funding transaction carries as its only, zero-value OP_RETURN. */
export const BRIDGE_FUNDING_MARKER_HEX = `6a4901${'00'.repeat(72)}`

/** Why a new intent needs a liveness outpoint, and how to create one. */
export function livenessFundingHelp(rotation: RotationExport): string {
  return `A new rotation intent needs --liveness-outpoint <txid:vout>: a confirmed, unspent output of at least 1 DOGE paying the target P2SH address ${rotation.target.p2sh_address}, `
    + `in a transaction that is not a deposit and whose only OP_RETURN is the zero-value bridge-funding marker ${BRIDGE_FUNDING_MARKER_HEX} (6a 49 01 and 72 zero bytes). `
    + 'Only the target signers can spend it, so the rotation proves they are live. Fund it, wait for the deposit confirmation depth, then re-run send with --liveness-outpoint'
}

/**
 * The stored intent must be this export's request, and the outpoint given on the command line
 * if any; otherwise the key was reused for another rotation or another funding output. The intent
 * state must be one core defines. For a pending or bound intent, a pinned export must match the
 * bound height, and a pending intent cannot be pinned at all.
 */
export function assertIntentMatches(rotation: RotationExport, intent: RotateKeyIntent, livenessOutpoint?: LivenessOutpoint): void {
  const request = rotation.wp_rotate_key_request
  // A null-grace request is stored with the grace the WP resolved, so only a stated grace is compared.
  const graceDiffers = request.grace_blocks !== null && intent.payload.grace_blocks !== request.grace_blocks
  const stored = formatOutpoint(intent.payload.liveness_outpoint)
  const outpointDiffers = livenessOutpoint !== undefined && stored !== formatOutpoint(livenessOutpoint)
  if (intent.payload.new_key_hash.toLowerCase() !== request.new_key_hash || intent.payload.new_bridge_redeem_script_hex.toLowerCase() !== request.new_bridge_redeem_script_hex || graceDiffers || outpointDiffers) {
    throw new Error(`The WP already stores a different rotation under idempotency key ${request.idempotency_key} (stored liveness outpoint ${stored}${livenessOutpoint ? `, requested ${formatOutpoint(livenessOutpoint)}` : ''}); do not resubmit`)
  }

  // An exact allowlist entry pins the bound cutoff; attestors with that pin refuse any other.
  // A pending intent has no H the pin could have been read from: either it never bound, or lineage
  // repair unbound it and the next binding may choose another H. The WP no longer drives a
  // terminal intent, so it is only reported, with any pin mismatch (existingIntentReport).
  if (!isIntentStatus(intent.status)) throw new Error(`The WP reports rotate-key intent status ${JSON.stringify(intent.status)}, which this CLI does not know; upgrade the CLI before acting on it`)
  const pinned = ACTIVE_INTENT_STATUSES.has(intent.status) ? pinnedCutoffHeight(rotation) : null
  if (pinned !== null && (intent.status === 'pending' || intent.deposit_cutoff_height === null)) {
    throw new Error(`The export pins deposit cutoff height ${pinned}, but the intent is not bound yet; the WP fixes the cutoff only when it binds. Use a bare allowlist entry until then`)
  }

  if (pinned !== null && intent.deposit_cutoff_height !== pinned) {
    throw new Error(`The intent is bound to deposit cutoff height ${intent.deposit_cutoff_height}, but the export pins ${pinned}; attestors with the pinned entry will not sign. Re-issue the export with the bound height or a bare allowlist entry`)
  }
}

/** The WP's error text from a non-2xx body (`{"error": "..."}`), if any. */
function wpError(body: unknown): string {
  const error = (body as {error?: unknown} | undefined)?.error
  return typeof error === 'string' ? `: ${error}` : ''
}

export type SendOutcome =
  | {exitCode: number; intent: RotateKeyIntent; kind: 'existing'}
  | {kind: 'preview'; liveness: {outpoint: string; valueSats: number}; response: unknown}
  | {kind: 'proposed'; response: unknown; status: number}

export interface SendOptions {cluster: RotationCluster; livenessOutpoint?: LivenessOutpoint; now?: () => number; preview: boolean; rotation: RotationExport}

/**
 * Report an existing intent ({@link assertIntentMatches}) and stop, or, for a new intent, refuse a
 * pinned export, require a liveness outpoint, run the predecessor, overlap and online checks and
 * then POST `/build` (preview, non-durable) or `/propose` (durable). The WP validates the outpoint
 * over Dogecoin RPC on both routes.
 */
export async function sendRotation(options: SendOptions): Promise<SendOutcome> {
  const {cluster, livenessOutpoint, rotation} = options
  const status = await cluster.wpStatus()
  assertDeploymentIdentity(rotation, status)
  const intent = await cluster.wpIntent(rotation.wp_rotate_key_request.idempotency_key)
  if (intent) {
    // A stored intent is never resubmitted. send reports it, or refuses an export that differs from it
    // (target, grace or outpoint) or pins a cutoff the active intent has not bound.
    assertIntentMatches(rotation, intent, livenessOutpoint)
    return {exitCode: INTENT_EXIT_CODES[intent.status], intent, kind: 'existing'}
  }

  // The WP fixes the cutoff height only when the intent binds, so a new intent cannot carry a pin.
  const pinned = pinnedCutoffHeight(rotation)
  if (pinned !== null) throw new Error(`The export pins deposit cutoff height ${pinned}, but no intent exists yet; the WP fixes the cutoff only when the intent binds. Send the export with a bare allowlist entry`)
  assertPredecessor(rotation, status)
  if (status.deprecating) throw new Error(`A previous rotation is still in its grace window (deprecating ${status.deprecating.key_hash} until the deposit scan passes the cutoff height ${status.deprecating.deposit_cutoff_height})`)
  if (status.active_intent) throw new Error(`The WP already has an active rotation intent ${status.active_intent.idempotency_key} (${status.active_intent.status})`)
  // Only after the checks above, so nobody funds an output for a rotation that is blocked anyway.
  if (!livenessOutpoint) throw new Error(livenessFundingHelp(rotation))
  const online = await checkOnline(cluster, rotation, status, options.now)
  if (!online.passed) throw new Error(`Online check failed: ${online.current.fresh}/${online.current.required} current and ${online.signers.filter(s => s.set === 'target' && s.fresh).length}/${rotation.target.signers.length} target signers polled in the last 60 s; run bridge rotation online for details`)
  const request = {...rotation.wp_rotate_key_request, liveness_outpoint: livenessOutpoint}
  if (options.preview) {
    const response = await cluster.postWp('/build', request)
    // A 422 carries the WP's reason, such as a liveness outpoint that is unconfirmed, spent or not bridge-funding shaped.
    if (response.status !== 200) throw new Error(`WP preview (/build) returned HTTP ${response.status}${wpError(response.body)}; nothing was stored`)
    // A WP without the liveness requirement ignores the field; only an echo shows the outpoint was checked.
    const body = response.body as {liveness_outpoint?: unknown; liveness_value_sats?: unknown} | undefined
    if (!isOutpoint(body?.liveness_outpoint) || formatOutpoint(body.liveness_outpoint) !== formatOutpoint(livenessOutpoint) || !Number.isSafeInteger(body.liveness_value_sats)) {
      throw new Error('The WP preview (/build) does not echo the liveness outpoint and its value, so it did not validate it; deploy a WP that requires liveness_outpoint')
    }

    return {kind: 'preview', liveness: {outpoint: formatOutpoint(livenessOutpoint), valueSats: body.liveness_value_sats as number}, response: body}
  }

  let response: {body: unknown; status: number}
  try {
    response = await cluster.postWp('/propose', request)
  } catch {throw new Error('The /propose request failed: the submission may already be stored. Re-run send with the same export; it reports the stored intent instead of resubmitting')}

  // Validation, including the liveness outpoint, runs before the store; a later dispatch error can also be a 422.
  if (response.status === 422) throw new Error(`/propose was refused (HTTP 422${wpError(response.body)}). If it was refused at validation, nothing was stored; fix the cause and re-run send. Re-running send first looks up the intent and reports it if one was stored`)
  if (response.status !== 200 && response.status !== 202) throw new Error(`/propose returned HTTP ${response.status}${wpError(response.body)}. The submission may already be stored. Re-run send with the same export; it reports the stored intent instead of resubmitting`)
  return {kind: 'proposed', response: response.body, status: response.status}
}

const TERMINAL_RETRY = 'Nothing was resubmitted; a retry needs a new proposal revision, so a new idempotency key.'
const INTENT_NOTES: Readonly<Record<RotateKeyIntentStatus, string>> = {
  bound: 'Already stored; the WP drives it. Nothing was resubmitted.',
  completed: 'Already stored and completed. Nothing was resubmitted.',
  failed_terminal: `Already stored and failed terminally. ${TERMINAL_RETRY}`,
  pending: 'Already stored; the WP drives it. Nothing was resubmitted.',
  superseded: `Already stored and superseded. ${TERMINAL_RETRY}`,
}

/**
 * What `send` prints for an intent already stored: the intent, its liveness outpoint as
 * `<txid>:<vout>`, a note for its state, and pinMismatch when a finished intent bound another height
 * than the export's `:<H>` pin.
 */
export function existingIntentReport(rotation: RotationExport, intent: RotateKeyIntent): Record<string, unknown> {
  // Active intents with a mismatched pin were refused before this. A finished intent that bound
  // another height may have failed for the pin; one that never bound a height never reached signing.
  const pinned = pinnedCutoffHeight(rotation)
  const consequence = intent.status === 'completed'
    ? 'it completed with the bound height, so this export does not describe the signed rotation'
    : 'attestors with the pinned entry would have refused to sign it'
  const pinMismatch = pinned !== null && intent.deposit_cutoff_height !== null && intent.deposit_cutoff_height !== pinned
    ? `The export pins deposit cutoff height ${pinned}, but the intent bound ${intent.deposit_cutoff_height}; ${consequence}`
    : undefined
  return {idempotencyKey: rotation.wp_rotate_key_request.idempotency_key, intent, livenessOutpoint: formatOutpoint(intent.payload.liveness_outpoint), note: INTENT_NOTES[intent.status], ...(pinMismatch && {pinMismatch})}
}

/** Sibling file of the export, e.g. `rotation-export.send.json`. */
export function besideExport(exportFile: string, suffix: string): string {
  const parsed = path.parse(path.resolve(exportFile))
  return path.join(parsed.dir, `${parsed.name}.${suffix}.json`)
}
