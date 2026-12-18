import {address} from 'bitcoinjs-lib'
import fs from 'node:fs'

import {KEY_ROTATION_MAX_GRACE_BLOCKS} from '../constants/deployment.js'
import {assertCompressedSecp256k1PublicKey, assertMldsa65PublicKey} from './attestation-signer-descriptor.js'
import {bridgeHash, parseBridgeScript, recoveryContainsKey} from './bridge-rotation.js'

export const ROTATION_EXPORT_SCHEMA = 'dogeos/rotation-export/v1'
/** The largest stated grace, in Dogecoin blocks. */
export const MAX_ROTATION_GRACE = KEY_ROTATION_MAX_GRACE_BLOCKS

/**
 * `transport_mldsa_pubkey` is the signer's ML-DSA-65 transport key (dogeos-core #2018). It is
 * optional here so an export can still be inspected, but registering a signer requires it.
 */
export interface RotationExportSigner {label: string; public_key: string; transport_mldsa_pubkey?: string; transport_pubkey: string}
export interface RotateKeyRequest {grace_blocks: null | number; idempotency_key: string; new_bridge_redeem_script_hex: string; new_key_hash: string}
/** A Dogecoin outpoint as the WP takes it: `0x` and the txid in RPC (display) byte order. */
export interface LivenessOutpoint {txid: string; vout: number}
/**
 * `dogeos/rotation-export/v1` with the deposit cutoff fields (`grace_blocks`, `deposit_cutoff_height`).
 * Unknown fields are ignored, except the retired `grace_wf_txs`, which is refused.
 */
export interface RotationExport {
  allowlist_entry: string
  current: {key_hash: string; redeem_script_hex: string; signers: RotationExportSigner[]; threshold: number}
  /**
   * The deposit cutoff height the portal recorded for the bound intent. It is required, and must
   * match, only when `allowlist_entry` has a `:<H>` suffix. With a bare entry it is informational:
   * signers ignore it and `send` does not compare it with the WP.
   */
  deposit_cutoff_height: null | number
  /**
   * The requested grace in Dogecoin blocks; null asks for the committed minimum. The WP derives the
   * deposit cutoff height from it when the intent binds, counted from the live tip; see dogeos-core
   * #1911 (`rotate_key_deposit_cutoff_for`) for the exact rule.
   */
  grace_blocks: null | number
  network: 'mainnet' | 'regtest' | 'testnet'
  proposal: string
  protocol_instance_id: string
  schema: typeof ROTATION_EXPORT_SCHEMA
  target: {key_hash: string; p2sh_address: string; redeem_script_hex: string; signers: RotationExportSigner[]; threshold: number}
  wp_rotate_key_request: RotateKeyRequest
}

/** The parts of WP `GET /protocol-actions/rotate-key/status` the rotation commands use. */
export interface RotateKeyStatus {
  active_intent: {idempotency_key: string; status: string} | null
  current_attestation: {pubkeys: string[]; threshold: number}
  current_key_hash: string
  deprecating: {deposit_cutoff_height: number; key_hash: string} | null
  min_grace_blocks: number
  network: string
  next_wf_tx_number: number
  protocol_instance_id: string
  registered_signer_pubkeys: string[]
}

type Json = Record<string, unknown>
function object(value: unknown, label: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Rotation export: ${label} must be an object`)
  return value as Json
}

function text(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Rotation export: invalid ${label}`)
  return value
}

const KEY_HASH = /^0x[\da-f]{40}$/
const SCRIPT = /^(?:[\da-f]{2})+$/

/** The WP's range for a stated grace, in Dogecoin blocks: 1..={@link MAX_ROTATION_GRACE}. */
function grace(value: unknown, label: string): null | number {
  if (value === null) return null
  if (value === undefined) throw new Error(`Rotation export: ${label} is missing; re-export the proposal with grace_blocks and deposit_cutoff_height`)
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_ROTATION_GRACE) throw new Error(`Rotation export: ${label} must be null or an integer in 1..${MAX_ROTATION_GRACE}`)
  return value as number
}

/** A Dogecoin block height (u32). Absent and null both mean unset. */
function cutoffHeight(value: unknown): null | number {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xFF_FF_FF_FF) throw new Error('Rotation export: deposit_cutoff_height must be null or a Dogecoin block height')
  return value as number
}

/** One side's signers must be exactly its script's attestation keys, in script order, at its threshold. */
function side(value: unknown, label: 'current' | 'target'): RotationExport['current'] {
  const source = object(value, label)
  const keyHash = text(source.key_hash, KEY_HASH, `${label}.key_hash`)
  const script = text(source.redeem_script_hex, SCRIPT, `${label}.redeem_script_hex`)
  if (bridgeHash(script) !== keyHash) throw new Error(`Rotation export: ${label}.key_hash is not HASH160 of its redeem script`)
  const parsed = parseBridgeScript(script)
  if (!Array.isArray(source.signers)) throw new Error(`Rotation export: ${label}.signers must be an array`)
  const signers = source.signers.map((entry, index) => {
    const signer = object(entry, `${label}.signers[${index}]`)
    if (typeof signer.label !== 'string') throw new Error(`Rotation export: ${label}.signers[${index}].label must be a string`)
    return {
      label: signer.label,
      public_key: assertCompressedSecp256k1PublicKey(text(signer.public_key, /^0[23][\da-f]{64}$/, `${label} public key`), `${label} public key`),
      transport_pubkey: assertCompressedSecp256k1PublicKey(text(signer.transport_pubkey, /^0[23][\da-f]{64}$/, `${label} transport key`), `${label} transport key`),
      ...(signer.transport_mldsa_pubkey === undefined || signer.transport_mldsa_pubkey === null ? {} : {
        transport_mldsa_pubkey: assertMldsa65PublicKey(text(signer.transport_mldsa_pubkey, /^[\da-f]+$/, `${label} ML-DSA-65 transport key`), `Rotation export: ${label} ML-DSA-65 transport key`),
      }),
    }
  })
  if (signers.map(s => s.public_key).join(',') !== parsed.attestation.keys.join(',')) throw new Error(`Rotation export: ${label}.signers differ from the attestation keys of its redeem script`)
  if (source.threshold !== parsed.attestation.threshold) throw new Error(`Rotation export: ${label}.threshold differs from its redeem script`)
  return {key_hash: keyHash, redeem_script_hex: script, signers, threshold: parsed.attestation.threshold}
}

/**
 * The portal's transport-key rules (`transportKeyProblems`) over current ∪ target. Each key
 * is already a valid compressed point. None equals any signer's public key, and no two
 * different public keys share one; a key in both sets carries the same transport key in each.
 */
export function assertTransportKeys(signers: RotationExportSigner[]): void {
  const publicKeys = new Set(signers.map(signer => signer.public_key))
  const byTransport = new Map<string, string>()
  const byPublic = new Map<string, string>()
  for (const signer of signers) {
    if (publicKeys.has(signer.transport_pubkey)) throw new Error(`Rotation export: the transport key of ${signer.label} is a signer's public key`)
    const owner = byTransport.get(signer.transport_pubkey)
    if (owner !== undefined && owner !== signer.public_key) throw new Error(`Rotation export: another signer has the same transport key as ${signer.label}`)
    byTransport.set(signer.transport_pubkey, signer.public_key)
    const seen = byPublic.get(signer.public_key)
    if (seen !== undefined && seen !== signer.transport_pubkey) throw new Error(`Rotation export: ${signer.label} has a different transport key in the other set`)
    byPublic.set(signer.public_key, signer.transport_pubkey)
  }

  // The same rules for the ML-DSA-65 transport keys the export carries.
  const byMldsa = new Map<string, string>()
  const mldsaByPublic = new Map<string, string | undefined>()
  for (const signer of signers) {
    const key = signer.transport_mldsa_pubkey
    if (mldsaByPublic.has(signer.public_key) && mldsaByPublic.get(signer.public_key) !== key) throw new Error(`Rotation export: ${signer.label} has a different ML-DSA-65 transport key in the other set`)
    mldsaByPublic.set(signer.public_key, key)
    if (key === undefined) continue
    const owner = byMldsa.get(key)
    if (owner !== undefined && owner !== signer.public_key) throw new Error(`Rotation export: another signer has the same ML-DSA-65 transport key as ${signer.label}`)
    byMldsa.set(key, signer.public_key)
  }
}

/**
 * The WP role-separation preflight (Core `dogeos_rotation_policy::role_conflict`): across the
 * current and target scripts together, every key holds one role. Recovery slots hold only hashes,
 * so each attestation and TEE key is also tested against both scripts' recovery slots. A key may
 * keep its role in both scripts.
 */
export function assertRoleSeparation(currentScript: string, targetScript: string): void {
  const scripts = [parseBridgeScript(currentScript), parseBridgeScript(targetScript)]
  const roles = new Map<string, Set<string>>()
  for (const parsed of scripts) {
    const keyed: [string, string][] = [...parsed.attestation.keys.map((key): [string, string] => [key, 'attestation']), [parsed.tee, 'TEE']]
    for (const [key, role] of keyed) {
      const held = (roles.get(key) ?? new Set<string>()).add(role)
      if (scripts.some(script => recoveryContainsKey(script, key))) held.add('recovery')
      roles.set(key, held)
    }
  }

  const order = ['attestation', 'TEE', 'recovery']
  for (const [key, held] of [...roles].sort(([a], [b]) => a.localeCompare(b))) if (held.size > 1) throw new Error(`Rotation export: key ${key} holds more than one role across the current and target scripts (${order.filter(role => held.has(role)).join(', ')})`)
}

/** Self-consistency of an export, using the existing bridge script parser. Run before anything else. */
export function validateRotationExport(input: unknown): RotationExport {
  const source = object(input, 'export')
  if (source.schema !== ROTATION_EXPORT_SCHEMA) throw new Error(`Rotation export: schema must be ${ROTATION_EXPORT_SCHEMA}`)
  // An export from before the deposit-cutoff change counts the grace in WF transactions, and its
  // `:<n>` allowlist suffix is a grace, not a cutoff height. Say so instead of a range error.
  if ('grace_wf_txs' in source || 'grace_wf_txs' in object(source.wp_rotate_key_request, 'wp_rotate_key_request')) {
    throw new Error('Rotation export: grace_wf_txs is the retired WF-count grace; re-export the proposal with grace_blocks and deposit_cutoff_height')
  }

  const proposal = text(source.proposal, /^DGP-\d{4,}-rev[1-9]\d*$/, 'proposal')
  if (source.network !== 'mainnet' && source.network !== 'testnet' && source.network !== 'regtest') throw new Error('Rotation export: network must be mainnet, testnet or regtest')
  const protocolInstanceId = text(source.protocol_instance_id, /^0x[\da-f]{64}$/, 'protocol_instance_id')
  const current = side(source.current, 'current')
  const targetSide = side(source.target, 'target')
  // Dogecoin testnet and regtest share the P2SH version byte.
  const p2sh = address.toBase58Check(Buffer.from(targetSide.key_hash.slice(2), 'hex'), source.network === 'mainnet' ? 22 : 196)
  if (object(source.target, 'target').p2sh_address !== p2sh) throw new Error('Rotation export: target.p2sh_address is not the target script P2SH on this network')
  const target = {...targetSide, p2sh_address: p2sh}
  assertTransportKeys([...current.signers, ...target.signers])
  assertRoleSeparation(current.redeem_script_hex, target.redeem_script_hex)

  const graceBlocks = grace(source.grace_blocks, 'grace_blocks')
  const depositCutoffHeight = cutoffHeight(source.deposit_cutoff_height)
  const entry = text(source.allowlist_entry, /^0x[\da-f]{40}(?::(?:0|[1-9]\d{0,9}))?$/, 'allowlist_entry')
  const [entryHash, entryCutoff] = entry.split(':')
  if (entryHash !== target.key_hash) throw new Error('Rotation export: allowlist_entry is not the target key hash')
  // As attestation_signer inspect-rotation: an exact entry pins the bound intent's deposit cutoff height.
  if (entryCutoff !== undefined && depositCutoffHeight === null) throw new Error(`Rotation export: allowlist_entry pins deposit cutoff ${entryCutoff} but deposit_cutoff_height is unset`)
  if (entryCutoff !== undefined && entryCutoff !== String(depositCutoffHeight)) throw new Error(`Rotation export: allowlist_entry deposit cutoff ${entryCutoff} differs from deposit_cutoff_height ${depositCutoffHeight}`)
  const request = object(source.wp_rotate_key_request, 'wp_rotate_key_request')
  // The key is the bare protocol instance hex (no 0x), then the proposal.
  if (request.idempotency_key !== `${protocolInstanceId.slice(2)}-${proposal}`) throw new Error('Rotation export: wp_rotate_key_request.idempotency_key must be <protocol_instance_id hex>-<proposal>')
  if (request.new_key_hash !== target.key_hash) throw new Error('Rotation export: wp_rotate_key_request.new_key_hash differs from the target key hash')
  if (request.new_bridge_redeem_script_hex !== target.redeem_script_hex) throw new Error('Rotation export: wp_rotate_key_request script differs from the target script')
  if (grace(request.grace_blocks, 'wp_rotate_key_request.grace_blocks') !== graceBlocks) throw new Error('Rotation export: wp_rotate_key_request.grace_blocks differs from grace_blocks')
  return {
    allowlist_entry: entry, current, deposit_cutoff_height: depositCutoffHeight, grace_blocks: graceBlocks, network: source.network, proposal, protocol_instance_id: protocolInstanceId,
    schema: ROTATION_EXPORT_SCHEMA, target,
    wp_rotate_key_request: {grace_blocks: graceBlocks, idempotency_key: request.idempotency_key, new_bridge_redeem_script_hex: target.redeem_script_hex, new_key_hash: target.key_hash},
  }
}

/**
 * The deposit cutoff height an exact `allowlist_entry` (`0x<hash>:<H>`) pins, or null for a bare
 * entry. Only the suffix pins, as in the signer; a bare entry may still carry `deposit_cutoff_height`.
 */
export function pinnedCutoffHeight(rotation: RotationExport): null | number {
  const suffix = rotation.allowlist_entry.split(':')[1]
  return suffix === undefined ? null : Number(suffix)
}

/** A WP-reported outpoint: `{txid: "0x<64 hex>", vout: u32}`. */
export function isOutpoint(value: unknown): value is LivenessOutpoint {
  const outpoint = value as LivenessOutpoint | null | undefined
  return typeof outpoint?.txid === 'string' && /^0x[\da-f]{64}$/i.test(outpoint.txid) && Number.isSafeInteger(outpoint.vout) && outpoint.vout >= 0 && outpoint.vout <= 0xFF_FF_FF_FF
}

/** `<txid>:<vout>` as `dogecoin-cli` prints it; a `0x` prefix is accepted. */
export function parseLivenessOutpoint(value: string): LivenessOutpoint {
  const match = /^(?:0x)?([\da-f]{64}):(\d{1,10})$/i.exec(value)
  if (!match || Number(match[2]) > 0xFF_FF_FF_FF) throw new Error('--liveness-outpoint must be <txid>:<vout>, the txid as 64 hex characters')
  return {txid: `0x${match[1].toLowerCase()}`, vout: Number(match[2])}
}

/** `<txid>:<vout>` without `0x`, the form `dogecoin-cli` prints. */
export function formatOutpoint(outpoint: LivenessOutpoint): string {
  return `${outpoint.txid.replace(/^0x/i, '').toLowerCase()}:${outpoint.vout}`
}

export function readRotationExport(file: string): RotationExport {
  let value: unknown
  try {value = JSON.parse(fs.readFileSync(file, 'utf8'))} catch {throw new Error('Cannot read the rotation export JSON')}
  return validateRotationExport(value)
}

/** W1 must describe the export's deployment. The WP reports Dogecoin mainnet as `mainnet`; the `dogecoin` alias is config input only. */
export function assertDeploymentIdentity(rotation: RotationExport, status: RotateKeyStatus): void {
  if (status.protocol_instance_id.toLowerCase() !== rotation.protocol_instance_id) throw new Error('The WP serves another deployment: protocol_instance_id differs from the export')
  if (status.network !== rotation.network) throw new Error(`The WP network ${JSON.stringify(status.network)} differs from the export network ${rotation.network}`)
}

/** The live bridge must still be the export's current bridge: key hash, threshold and attestation key set. */
export function assertPredecessor(rotation: RotationExport, status: RotateKeyStatus): void {
  if (status.current_key_hash.toLowerCase() !== rotation.current.key_hash) throw new Error('The live bridge key differs from the export current key; the rotation is stale or already applied')
  const live = [...status.current_attestation.pubkeys].map(key => key.toLowerCase()).sort()
  const exported = rotation.current.signers.map(signer => signer.public_key).sort()
  if (status.current_attestation.threshold !== rotation.current.threshold || live.join(',') !== exported.join(',')) throw new Error('The live attestation set or threshold differs from the export current set')
}

/** Every key the export names, current then target. */
export function rotationSigners(rotation: RotationExport): RotationExportSigner[] {
  return [...rotation.current.signers, ...rotation.target.signers]
}
