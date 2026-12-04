import fs from 'node:fs'
import path from 'node:path'

import type {CubesignerProductionPolicy} from '../types/doge-config.js'

import {bridgeHash, parseBridgeScript} from './bridge-rotation.js'
import {isCubesignerPolicyIdentifier} from './cubesigner-policy-name.js'
import {isDogecoinMainnet} from './mainnet-proof-posture.js'
import {normalizeSignerProofArtifactBaseUrl} from './proof-signer-policy-input.js'
import {proofFileHash, proofRegularFile} from './proof-software-release.js'
import {CUBESIGNER_REQUEST_CONTRACT_SEQUENCING_CONSENT_V5, CUBESIGNER_REQUEST_CONTRACT_V3} from './sequencing-two-of-two.js'

export type CubesignerPolicyMode = 'production_verifier_key_policy' | 'transport_only'
export interface PolicyReceiptReference {path: string; sha256: string}
export interface CubesignerPolicyReceiptInputs {
  attachment: PolicyReceiptReference
  environment: string
  liveEvidence?: PolicyReceiptReference
  organization: string
  protocolContext: PolicyReceiptReference
  release: PolicyReceiptReference
}
/** Material identity for rendering; contains no attachment or governance assertion. */
export interface CubesignerExpectedPolicyInputs extends Omit<CubesignerPolicyReceiptInputs, 'attachment'> {
  aggregateVerifyingKey: PolicyReceiptReference
  bridgeProgram: PolicyReceiptReference
  buildReceipt: PolicyReceiptReference
  key: {keyId: string; materialId: string; roleId: string}
  materials: PolicyReceiptReference
  publicBridge: PolicyReceiptReference
  publishedVersion: PolicyReceiptReference
}
export interface CubesignerPolicySelection {
  expectedPolicy?: CubesignerExpectedPolicyInputs
  mode?: CubesignerPolicyMode
  policyReceipts?: CubesignerPolicyReceiptInputs
  productionPolicy?: CubesignerProductionPolicy
}
type ObjectValue = Record<string, unknown>
const REQUEST_CONTRACTS = new Set([CUBESIGNER_REQUEST_CONTRACT_V3, CUBESIGNER_REQUEST_CONTRACT_SEQUENCING_CONSENT_V5])
const SDK_VERSION = '0.4.281'
export const LIVE_POLICY_EVIDENCE_PATH = '/app/proof-policy/live-evidence.json'

function object(value: unknown, label: string): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as ObjectValue
}

function string(value: unknown, label: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || (pattern && !pattern.test(value))) throw new Error(`Invalid ${label}`)
  return value
}

function digest(value: unknown, label: string): string {return string(value, label, /^sha256:[\da-f]{64}$/)}
function timestamp(value: unknown, label: string): void {
  if (!Number.isFinite(Date.parse(string(value, label))) || Date.parse(String(value)) > Date.now() + 300_000) throw new Error(`Invalid ${label}`)
}

function readFile(root: string, reference: PolicyReceiptReference, maxBytes: number): string {
  if (!reference || !/^(sha256:)?[\da-f]{64}$/.test(reference.sha256)) throw new Error('Policy input requires a pinned SHA-256')
  const file = proofRegularFile(path.resolve(root, reference.path), maxBytes)
  if (proofFileHash(file) !== reference.sha256.replace(/^sha256:/, '')) throw new Error(`Policy input digest mismatch: ${reference.path}`)
  return file
}

function receipt(root: string, reference: PolicyReceiptReference, schema: string): {file: string; value: ObjectValue} {
  const file = readFile(root, reference, 4 * 1024 * 1024)
  const value = object(JSON.parse(fs.readFileSync(file, 'utf8')), schema)
  if (value.schema !== schema) throw new Error(`Unsupported ${schema} receipt`)
  timestamp(value.createdAt, `${schema}.createdAt`)
  return {file, value}
}

function checkCurrentProtocol(root: string, refs: Pick<CubesignerPolicyReceiptInputs, 'protocolContext'>, release: ObjectValue): void {
  const context = readFile(root, refs.protocolContext, 4 * 1024 * 1024)
  const expected = digest(release.protocolContextSha256, 'policy protocol digest')
  if (expected !== `sha256:${proofFileHash(context)}`) throw new Error('Policy release belongs to a different protocol context')
  const current = path.join(root, '.data/protocol_context.json')
  if (fs.existsSync(current) && `sha256:${proofFileHash(proofRegularFile(current))}` !== expected) {
    throw new Error('Hosted CubeSigner policy belongs to a previous Bridge; rebuild and attach it for the current .data/protocol_context.json, then import updated receipts')
  }
}

/** Import provider readback evidence only. This function never attaches a policy. */
export function resolveCubesignerPolicy(input: {
  deploymentDir?: string
  keys: Array<{keyId: string; materialId: string; roleId: string}>
  network: string
  scope?: 'activation' | 'preparation'
  selection?: CubesignerPolicySelection
}): {liveEvidence?: string; mode: CubesignerPolicyMode; policy?: CubesignerProductionPolicy; requestContract?: string; warnings: string[]} {
  const {selection} = input
  const mode = selection?.mode
  if (!mode) {
    if (selection?.productionPolicy?.liveEvidenceReportPath) throw new Error('Legacy live evidence has no verified mount; import receipt-backed liveEvidence before generating values')
    // One-release migration behavior retains the fail-closed runtime default.
    // Enforcement readiness rejects this legacy path; no transport downgrade.
    return {mode: 'production_verifier_key_policy', policy: selection?.productionPolicy, warnings: ['CubeSigner mode is implicit legacy configuration; select an explicit mode and import policy receipts before enforcement']}
  }

  if (!['production_verifier_key_policy', 'transport_only'].includes(mode)) throw new Error('Unsupported CubeSigner policy mode')
  const root = path.resolve(input.deploymentDir ?? '.')
  const prepared = input.scope === 'preparation' ? selection?.expectedPolicy : undefined
  const refs = prepared ?? selection?.policyReceipts
  if (mode === 'transport_only') {
    // Core parses the legacy `dogecoin` network alias as mainnet; on Core develop
    // the CubeSigner signer also refuses transport_only on mainnet.
    if (isDogecoinMainnet(input.network)) throw new Error('CubeSigner transport_only is forbidden on mainnet')
    const warnings = ['CubeSigner transport_only does not independently verify proofs in CubeSigner; WP proof enforcement is configured separately']
    if (refs && 'attachment' in refs && refs.attachment) {
      const attached = receipt(root, refs.attachment, 'dogeos/cubesigner-policy-attachment/v1').value
      if (attached.policyIdentifier) {
        const release = receipt(root, refs.release, 'dogeos/cubesigner-policy-release/v1')
        checkCurrentProtocol(root, refs, release.value)
        if (input.keys.length !== 1) throw new Error('Policy attachment requires the exact singleton CubeSigner key and role')
        const bindings = {...input.keys[0], environment: refs.environment, organization: refs.organization,
          policyIdentifier: release.value.policyIdentifier, releaseSha256: `sha256:${proofFileHash(release.file)}`}
        for (const [field, expected] of Object.entries(bindings)) {
          if (attached[field] !== expected) throw new Error(`Policy attachment ${field} does not match selected release/key`)
        }

        if (attached.readback !== 'verified') throw new Error('Policy attachment lacks verified provider readback')
        warnings.push('The key has a hosted policy attached; transport_only does not bypass that policy')
      }
    } else {
      warnings.push('No hosted-policy attachment receipt supplied: current remote policy/Bridge namespace has not been checked. transport_only does not bypass an attached policy; verify provider readback after every Bridge replacement.')
    }

    return {mode, warnings}
  }

  if (!refs) throw new Error('Explicit production_verifier_key_policy requires release and attachment receipts')
  if (selection?.productionPolicy) throw new Error('Receipt-backed policy conflicts with manually transcribed productionPolicy')
  if (input.keys.length !== 1) throw new Error('Policy attachment requires the exact singleton CubeSigner key and role')
  const key = input.keys[0]
  const release = receipt(root, refs.release, 'dogeos/cubesigner-policy-release/v1')
  const attachment = 'attachment' in refs ? receipt(root, refs.attachment, 'dogeos/cubesigner-policy-attachment/v1').value : undefined
  const r = release.value
  string(r.coreRevision, 'policy core revision', /^[\da-f]{40}$/)
  const identifier = string(r.policyIdentifier, 'immutable policy identifier')
  if (!isCubesignerPolicyIdentifier(identifier)) throw new Error('Invalid immutable policy identifier: use a 3-30 character lowercase ASCII letter/digit/underscore name, starting with a letter or digit and excluding latest, and a concrete version')
  if (r.sdkVersion !== SDK_VERSION || typeof r.requestContract !== 'string' || !REQUEST_CONTRACTS.has(r.requestContract)) throw new Error('Policy SDK/request contract mismatch')
  const authority = string(r.proofResolverAuthority, 'proof resolver authority')
  const url = new URL(authority)
  if (url.protocol !== 'https:' || url.origin !== authority || url.username || url.password) throw new Error('Policy resolver must be an HTTPS authority')
  const wasm = object(r.wasm, 'policy Wasm')
  const artifactDigest = digest(wasm.sha256, 'policy artifact digest')
  const wasmFile = readFile(path.dirname(release.file), {path: string(wasm.path, 'Wasm path'), sha256: artifactDigest}, 128 * 1024 * 1024)
  if (wasm.sizeBytes !== fs.statSync(wasmFile).size) throw new Error('Policy Wasm size mismatch')
  if (!fs.readFileSync(wasmFile).subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]))) throw new Error('Policy artifact is not Wasm')
  checkCurrentProtocol(root, refs, r)
  const tests = r.tests === undefined ? undefined : object(r.tests, 'policy tests')
  if (tests) {
    if (tests.result !== 'passed') throw new Error('Policy release tests did not pass')
    readFile(path.dirname(release.file), {path: string(tests.path, 'policy tests path'), sha256: digest(tests.sha256, 'policy tests digest')}, 16 * 1024 * 1024)
  }

  const bindings = {environment: string(refs.environment, 'CubeSigner environment'), organization: string(refs.organization, 'CubeSigner organization'), ...key, policyArtifactDigest: artifactDigest, policyIdentifier: identifier, proofResolverAuthority: authority, releaseSha256: `sha256:${proofFileHash(release.file)}`}
  for (const [field, expected] of Object.entries(bindings)) {
    if (attachment && attachment[field] !== expected) throw new Error(`Policy attachment ${field} does not match selected release/key`)
  }

  if (attachment && (attachment.readback !== 'verified' || attachment.c2fEgressAuthority !== authority)) throw new Error('Policy attachment lacks matching provider readback/C2F egress')
  const policy: CubesignerProductionPolicy = {
    policyArtifactDigest: artifactDigest, policyIdentifier: identifier, programIdentityDigest: digest(r.programIdentityDigest, 'program identity digest'),
    proofResolverAuthority: authority,
    verifierIdentityDigest: digest(r.verifierIdentityDigest, 'verifier identity digest'),
  }
  const provenance = object(r.verifierProvenance, 'verifier provenance')
  digest(provenance.bridgeProgramSha256, 'BridgeState program provenance')
  digest(provenance.aggregateVerifyingKeySha256, 'aggregate VK provenance')
  let liveEvidence: string | undefined
  if ((!prepared && r.requiresLiveEvidence === true) || refs.liveEvidence) {
    if (!refs.liveEvidence) throw new Error('Selected policy requires live evidence')
    liveEvidence = readFile(root, refs.liveEvidence, 512 * 1024)
    const report = object(JSON.parse(fs.readFileSync(liveEvidence, 'utf8')), 'live evidence')
    const reviewedCanary = prepared && report.schema === 'scrollsdk/cubesigner-live-acceptance/v1' && report.scope === 'canary'
      && report.targetKeyId === key.keyId && report.productionBindingReviewed === true
    if (report.result !== 'passed' || report.policyIdentifier !== identifier || (!reviewedCanary && report.keyId !== key.keyId) || report.protocolContextSha256 !== r.protocolContextSha256) throw new Error('Live evidence does not bind the selected policy, key and context')
    policy.liveEvidenceReportDigest = `sha256:${proofFileHash(liveEvidence)}`
    policy.liveEvidenceReportPath = LIVE_POLICY_EVIDENCE_PATH
  }

  if (prepared) {
    for (const field of ['keyId', 'materialId', 'roleId'] as const) {
      if (prepared.key?.[field] !== key[field]) throw new Error('Expected policy key/role mismatch')
    }

    if (!/\/v[1-9]\d*$/.test(identifier)) throw new Error('Expected production policy needs a concrete published version v1 or later')
    for (const [ref, expected] of [[prepared.bridgeProgram, provenance.bridgeProgramSha256], [prepared.aggregateVerifyingKey, provenance.aggregateVerifyingKeySha256]] as const) {
      if (`sha256:${proofFileHash(readFile(root, ref, 512 * 1024 * 1024))}` !== expected) throw new Error('Expected policy program/VK artifact mismatch')
    }

    const material = object(JSON.parse(fs.readFileSync(readFile(root, prepared.materials, 4 * 1024 * 1024), 'utf8')), 'proof materials')
    const bridgeMaterial = object(material.bridge, 'real Bridge materials')
    const software = object(material.software, 'real software materials')
    if (material.schema !== 'scrollsdk/proof-materials/v1' || material.schemaVersion !== 1 || software.identitySource !== 'real_identity_probe'
      || bridgeMaterial.protocolContextSha256 !== String(r.protocolContextSha256).replace('sha256:', '')
      || object(object(bridgeMaterial.artifacts, 'Bridge artifacts').appExe, 'Bridge program').sha256 !== String(provenance.bridgeProgramSha256).replace('sha256:', '')
      || object(object(software.artifacts, 'software artifacts').aggregateVerifyingKey, 'aggregate VK').sha256 !== String(provenance.aggregateVerifyingKeySha256).replace('sha256:', '')) throw new Error('Expected policy requires real context-bound material identities')
    const bridge = object(JSON.parse(fs.readFileSync(readFile(root, prepared.publicBridge, 1024 * 1024), 'utf8')), 'public Bridge')
    const script = string(bridge.redeem_script_hex, 'Bridge redeem script')
    const parsed = parseBridgeScript(script)
    const context = object(JSON.parse(fs.readFileSync(readFile(root, refs.protocolContext, 4 * 1024 * 1024), 'utf8')), 'protocol context')
    if (object(context.genesis, 'protocol genesis').genesis_bridge_key_hash !== bridgeHash(script)) throw new Error('Public Bridge script differs from the protocol context')
    const bindings = object(r.bindings, 'reviewed build bindings')
    const baseUrl = normalizeSignerProofArtifactBaseUrl(string(bindings.proofArtifactBaseUrl, 'compiled resolver base URL'))
    if (baseUrl !== bindings.proofArtifactBaseUrl || new URL(baseUrl).origin !== authority) throw new Error('Compiled resolver base URL differs from the release authority')
    const identity = object(object(material.bridge, 'Bridge materials').identity, 'Bridge identity')
    if (![identity.programCommitmentHash, identity.verificationKeyHash].every(value => /^(0x)?[\da-f]{64}$/.test(String(value))) || bindings.namespaceId !== parsed.namespace || bindings.bridgeKeyHash !== bridgeHash(script)
      || bindings.teePublicKey !== parsed.tee || bindings.bridgeProgramCommitment !== identity.programCommitmentHash
      || bindings.aggregateVkIdentity !== identity.verificationKeyHash) throw new Error('Policy namespace/Bridge/program commitment/VK bindings mismatch')
    // Compiled bindings in a report are optional: reconciliation already binds the report to the exact
    // policy source commit, Wasm hash and protocol context, and the Wasm hash pins the compiled inputs.
    // When a report does carry bindings they must match the values compiled here.
    if (tests) {
      const testsReport = object(JSON.parse(fs.readFileSync(readFile(path.dirname(release.file), {path: string(tests.path, 'test report'), sha256: String(tests.sha256)}, 16 * 1024 * 1024), 'utf8')), 'tests')
      if (testsReport.bindings !== undefined) {
        for (const [field, value] of Object.entries(bindings)) {
          if (object(testsReport.bindings, 'tested build bindings')[field] !== value) throw new Error('Reviewed tests do not bind compiled policy inputs')
        }
      }
    }

    const build = object(JSON.parse(fs.readFileSync(readFile(root, prepared.buildReceipt, 1024 * 1024), 'utf8')), 'build receipt')
    if (!['dogeos/cubesigner-policy-build-receipt/v2', 'dogeos/cubesigner-policy-external-build/v1'].includes(String(build.schema))) throw new Error('Unsupported expected policy build receipt')
    const buildWasm = object(build.wasm, 'build Wasm')
    if (build.coreRevision !== r.coreRevision || `sha256:${buildWasm.sha256}` !== artifactDigest) throw new Error('Expected policy build provenance mismatch')
    if (build.schema === 'dogeos/cubesigner-policy-external-build/v1') {
      const script = object(build.buildScript, 'external build script')
      if (!/^[\da-f]{40}$/.test(String(script.revision)) || !/^[\da-f]{64}$/.test(String(script.sha256))
        || object(build.protocolContext, 'build context').sha256 !== String(r.protocolContextSha256).replace('sha256:', '')) throw new Error('External build script/context provenance is incomplete')
    } else if (!/^.+@sha256:[\da-f]{64}$/.test(String(build.compilerImage))) throw new Error('Policy compiler image is not pinned')
    const published = object(JSON.parse(fs.readFileSync(readFile(root, prepared.publishedVersion, 1024 * 1024), 'utf8')), 'published version')
    if (published.schema !== 'scrollsdk/cubesigner-policy-published/v1' || published.policyIdentifier !== identifier
      || published.policyArtifactDigest !== artifactDigest || published.environment !== refs.environment || published.organization !== refs.organization) throw new Error('Expected policy published version mismatch')
  }

  return {liveEvidence, mode, policy, requestContract: r.requestContract, warnings: [
    ...(prepared ? ['Configuration prepared; CubeSigner activation pending. Do not install cubesigner-signer until verify-activation passes.'] : []),
    ...(tests ? [] : ['Policy release records no test report (test evidence: not-provided); the policy Wasm, provenance and protocol context checks still apply.']),
  ]}
}

export function cubesignerPolicyEnvironment(resolved: ReturnType<typeof resolveCubesignerPolicy>): Record<string, string> {
  const p = resolved.policy
  return {
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_ARTIFACT_DIGEST: p?.policyArtifactDigest ?? '',
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_IDENTIFIER: p?.policyIdentifier ?? '',
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_LIVE_EVIDENCE_REPORT_DIGEST: p?.liveEvidenceReportDigest ?? '',
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_LIVE_EVIDENCE_REPORT_PATH: p?.liveEvidenceReportPath ?? '',
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE: resolved.mode,
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_PROGRAM_IDENTITY_DIGEST: p?.programIdentityDigest ?? '',
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_PROOF_RESOLVER_AUTHORITY: p?.proofResolverAuthority ?? '',
    // The gateway label must match the attached policy's contract (v3 or the sequencing-consent v5), so
    // generated values carry the release's label and activation compares it with the deployed one.
    ...(p && resolved.requestContract ? {DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT: resolved.requestContract} : {}),
    DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_VERIFIER_IDENTITY_DIGEST: p?.verifierIdentityDigest ?? '',
  }
}

export function cubesignerLiveEvidenceProjection(resolved: ReturnType<typeof resolveCubesignerPolicy>): {
  configMaps: Record<string, unknown>; persistence: Record<string, unknown>
} {
  if (!resolved.liveEvidence) return {configMaps: {}, persistence: {}}
  return {
    configMaps: {'proof-policy-live-evidence': {data: {'live-evidence.json': fs.readFileSync(resolved.liveEvidence, 'utf8')}, enabled: true}},
    persistence: {'proof-policy-live-evidence': {enabled: true, mountPath: LIVE_POLICY_EVIDENCE_PATH, name: 'proof-policy-live-evidence', readOnly: true, subPath: 'live-evidence.json', type: 'configMap'}},
  }
}
