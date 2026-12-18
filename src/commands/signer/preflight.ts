import { Command, Flags } from '@oclif/core'
import chalk from 'chalk'
import fs from 'node:fs'
import path from 'node:path'

import type { AttestationSignerDescriptor } from '../../utils/attestation-signer-descriptor.js'

import {
  ATTESTATION_SIGNER_NETWORKS,
  fetchSignerHealth,
  fetchSignerJson,
  loadDescriptorAttestationKey,
  normalizeSignerEndpoint,
} from '../../utils/attestation-signer-descriptor.js'
import { JsonOutputContext } from '../../utils/json-output.js'

// AdvanceL1 and AdvanceL2 must serve. A rotation may instead report
// `not_configured` (empty target allowlist): Core approves no allowlisted
// target for it and does not count it against `production_v2_ready`. A rotation with targets
// that still does not serve is a misconfiguration and fails.
const REQUIRED_SERVING_V2_CAPABILITIES = ['advance_l1', 'advance_l2'] as const
const ROTATION_V2_CAPABILITIES = ['rotate_key', 'rotate_sequencer_signer'] as const

export interface ProductionSignerV2Readiness {
  /** Rotation capabilities that report `not_configured` (empty allowlist). */
  notConfiguredRotations: string[]
}

export function assertProductionSignerV2Ready(options: {
  expectedNetwork: string
  expectedPublicKey: string
  policy: Record<string, unknown>
  ready: Record<string, unknown>
  readyStatus: number
}): ProductionSignerV2Readiness {
  const {policy, ready} = options
  if (policy.contract !== 'attestation_evidence_v2') {
    throw new Error(`/policy contract must be attestation_evidence_v2 (got ${JSON.stringify(policy.contract)})`)
  }

  if (policy.policy_mode !== 'enforce' || ready.mode !== 'enforce') {
    throw new Error('/policy and /ready must both report enforce')
  }

  if (policy.public_key !== options.expectedPublicKey) {
    throw new Error(`/policy public_key does not match /health (${String(policy.public_key)} != ${options.expectedPublicKey})`)
  }

  if (policy.network !== options.expectedNetwork) {
    throw new Error(`/policy network does not match /health (${String(policy.network)} != ${options.expectedNetwork})`)
  }

  if (!Array.isArray(policy.v2_capabilities)) throw new Error('/policy v2_capabilities must be an array')
  const rows = policy.v2_capabilities as Array<Record<string, unknown>>
  const names = rows.map(row => row.capability)
  const blocked: string[] = []
  const notConfiguredRotations: string[] = []
  const row = (capability: string): Record<string, unknown> => {
    const matches = rows.filter(r => r.capability === capability)
    if (matches.length !== 1) {
      throw new Error(`/policy must contain exactly one ${capability} capability row (found ${matches.length})`)
    }

    return matches[0]
  }

  const blockedEntry = (capability: string, r: Record<string, unknown>): string =>
    `${capability}=${String(r.production_block || 'unknown')}`

  for (const capability of REQUIRED_SERVING_V2_CAPABILITIES) {
    const r = row(capability)
    if (r.production_serving !== true) blocked.push(blockedEntry(capability, r))
  }

  for (const capability of ROTATION_V2_CAPABILITIES) {
    const r = row(capability)
    if (r.production_serving === true) continue
    if (r.not_configured === true) notConfiguredRotations.push(capability)
    else blocked.push(blockedEntry(capability, r))
  }

  if (new Set(names).size !== names.length) throw new Error('/policy contains duplicate V2 capability rows')
  if (options.readyStatus !== 200
    || policy.production_v2_ready !== true
    || ready.production_v2_ready !== true
    || blocked.length > 0) {
    throw new Error(
      `/ready returned HTTP ${options.readyStatus}; production V2 is not ready${blocked.length > 0 ? `; blocked: ${blocked.join(', ')}` : ''}`,
    )
  }

  return {notConfiguredRotations}
}

export function notConfiguredRotationsMessage(rotations: string[]): string {
  const selfFunding = rotations.includes('rotate_key')
    ? ' RotateKey can still sign the self-funding input of a replay-verified rotation.'
    : ''
  return `Not configured (empty allowlist, no allowlisted target, does not block readiness): ${rotations.join(', ')}.${selfFunding} Add a target only for an approved planned rotation.`
}

export class SignerPreflightCommand extends Command {
  static description = 'Probe your running attestation-signer from your own infrastructure and verify its runtime identity against your descriptor. Signers dial out to the TSO, so the probe targets the signer\'s local HTTP port. Add --require-production-ready after selecting enforcement=enforce to require dogeos-core attestation_evidence_v2 with advance_l1 and advance_l2 serving; rotate_key and rotate_sequencer_signer must serve or report not_configured (empty allowlist).'

  static examples = [
    '$ scrollsdk signer preflight --dir signer-partner-a-signer-0',
    '$ scrollsdk signer preflight --endpoint http://127.0.0.1:4040 --expected-public-key 02ab... --network mainnet',
    '$ scrollsdk signer preflight --dir signer-partner-a-signer-0 --require-production-ready',
  ]

  static flags = {
    dir: Flags.string({ description: 'signer init output directory; its descriptor.json provides the expected network and public key' }),
    endpoint: Flags.string({ default: 'http://127.0.0.1:4040', description: 'Signer local HTTP base URL to probe (the partner kit binds 4040 to host loopback; no inbound signer access is required)' }),
    'expected-public-key': Flags.string({ description: 'Fail unless the runtime public key equals this compressed secp256k1 key (with --dir, defaults to the descriptor publicKey)' }),
    json: Flags.boolean({ default: false, description: 'Output structured JSON' }),
    network: Flags.string({ description: 'Expected Dogecoin network (defaults to descriptor network with --dir, else to the network reported by /health)', options: [...ATTESTATION_SIGNER_NETWORKS] }),
    'require-production-ready': Flags.boolean({default: false, description: 'Also require /ready and /policy to prove attestation_evidence_v2 production readiness: advance_l1 and advance_l2 serving, each rotation serving or not_configured'}),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(SignerPreflightCommand)
    const json = new JsonOutputContext('signer preflight', flags.json)
    try {
      let fromDir: Pick<AttestationSignerDescriptor, 'network' | 'publicKey'> | undefined
      let dirDescriptorFile: string | undefined
      if (flags.dir) {
        dirDescriptorFile = path.join(path.resolve(flags.dir), 'descriptor.json')
        if (!fs.existsSync(dirDescriptorFile)) throw new Error(`${dirDescriptorFile} not found; run scrollsdk signer init --identity first`)
        fromDir = loadDescriptorAttestationKey(dirDescriptorFile)
      }

      const probe = {allowLoopback: true}
      const endpoint = normalizeSignerEndpoint(flags.endpoint, '--endpoint', probe)
      const health = await fetchSignerHealth(endpoint, undefined, probe)
      json.logSuccess(`Signer at ${endpoint} is healthy; runtime public key ${health.publicKey}`)

      const expected = (flags['expected-public-key'] || fromDir?.publicKey)?.toLowerCase()
      if (expected && expected !== health.publicKey) {
        throw new Error(`runtime public key ${health.publicKey} does not match the expected key ${expected}${flags['expected-public-key'] ? '' : ` from ${dirDescriptorFile}`}`)
      }

      const network = flags.network || fromDir?.network || health.network
      if (!network) throw new Error('/health did not report a network; pass --network explicitly')
      if (!(ATTESTATION_SIGNER_NETWORKS as readonly string[]).includes(network)) {
        throw new Error(`network ${network} is not one of ${ATTESTATION_SIGNER_NETWORKS.join(', ')}`)
      }

      if (health.network && health.network !== network) {
        throw new Error(`/health reports network ${health.network}, but the expected network is ${network}`)
      }

      let productionReady = false
      let notConfiguredRotations: string[] | undefined
      if (flags['require-production-ready']) {
        const [ready, policy] = await Promise.all([
          fetchSignerJson(endpoint, '/ready', undefined, probe),
          fetchSignerJson(endpoint, '/policy', undefined, probe),
        ])
        if (policy.status !== 200) throw new Error(`${policy.url} returned HTTP ${policy.status}`)
        const readiness = assertProductionSignerV2Ready({
          expectedNetwork: network,
          expectedPublicKey: health.publicKey,
          policy: policy.body,
          ready: ready.body,
          readyStatus: ready.status,
        })
        productionReady = true
        notConfiguredRotations = readiness.notConfiguredRotations
        json.logSuccess('Signer reports fail-closed attestation_evidence_v2 production readiness')
        if (notConfiguredRotations.length > 0) {
          json.log(notConfiguredRotationsMessage(notConfiguredRotations))
        }
      }

      if (flags.json) json.success({endpoint, network, productionReady, publicKey: health.publicKey, ...(notConfiguredRotations && {notConfiguredRotations})})
      else this.log(chalk.green('Preflight passed.'))
    } catch (error) {
      json.error('E803_SIGNER_PREFLIGHT_FAILED', error instanceof Error ? error.message : String(error), 'CONFIGURATION', true)
    }
  }
}

export default SignerPreflightCommand
