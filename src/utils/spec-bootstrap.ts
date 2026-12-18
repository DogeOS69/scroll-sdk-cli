import * as yaml from 'js-yaml'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'

import type {DeploymentSpec} from '../types/deployment-spec.js'

import {HISTORY_VALUES, validateBridgeHistory} from './bridge-history.js'
import {bindMakefileTarget} from './spec-kubernetes-target.js'

const REQUIRED_TEMPLATES = [
  'Makefile.example', 'withdrawal-processor/WithdrawalProcessor.toml',
  'proof-coordinator/ProofCoordinator.toml', 'values/scroll-monitor-production.yaml',
  'values/metrics-exporter-production.yaml',
  'values/l2-reth-sequencer-production.yaml', 'values/l2-reth-bootnode-production.yaml',
  'values/l2-reth-rpc-production.yaml', 'values/l2-reth-rpc-public-production.yaml',
  'values/eth-da-submitter-production.yaml', 'values/fee-oracle-production.yaml',
]

const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// These are runtime policy defaults in the projection, not spec-owned inputs.
// Preserve an operator's complete argument list, including an intentionally empty
// list: concatenating flags can change their meaning or introduce duplicates.
const RETH_INPUT_PATHS = new Set([
  'reth.networkId', 'reth.builderGasLimit', 'reth.l1Url', 'reth.sequencer',
  'reth.sequencer.enabled', 'reth.sequencer.feeRecipient',
])
const FEE_ORACLE_INPUTS = new Set([
  'DOGEOS_FEE_ORACLE_ETHEREUM_DA__ETH_RPC_URL', 'DOGEOS_FEE_ORACLE_L2__CHAIN_ID',
  'DOGEOS_FEE_ORACLE_L2__GAS_ORACLE_CONTRACT', 'DOGEOS_FEE_ORACLE_L2__RPC_URL',
])
function templateOwned(path: string): boolean {
  if (path === 'resources') return true
  // The CLI only projects a fresh opening; an operator's upgrade_genesis declares a reopening.
  if (path === 'config.opening_kind') return true
  if (path.startsWith('reth.')) return !RETH_INPUT_PATHS.has(path)
  const env = path.slice('configMaps.env.data.'.length)
  return path.startsWith('configMaps.env.data.DOGEOS_FEE_ORACLE_') && !FEE_ORACLE_INPUTS.has(env)
}

function mergeValues(base: unknown, override: unknown, project: boolean, explicitPaths: readonly string[] = [], path = ''): unknown {
  if (project && base !== undefined && !explicitPaths.includes(path) && templateOwned(path)) return base
  if (path.split('.').at(-1) === 'env' && Array.isArray(base) && Array.isArray(override)) {
    const entries = new Map(base.filter(entry => object(entry)).map(entry => [entry.name, entry]))
    for (const entry of override.filter(entry => object(entry))) entries.set(entry.name, entry)
    return [...entries.values()]
  }

  if (!object(base) || !object(override)) return override
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(override)])].map(field => [field,
    Object.hasOwn(override, field) ? mergeValues(base[field], override[field], project, explicitPaths, path ? `${path}.${field}` : field) : base[field]]))
}

/** Merge operator edits onto SDK defaults, then project deployment inputs. */
export function mergeBootstrapValues(template: string | undefined, generated: string, existing?: string, explicitPaths: readonly string[] = []): string {
  let base = template ? yaml.load(template) : undefined
  const operator = existing === undefined ? undefined : yaml.load(existing)
  if (existing !== undefined) base = mergeValues(base, operator, false)
  const merged = mergeValues(base, yaml.load(generated), true, explicitPaths)
  // Generated endpoint defaults must not reopen ingress explicitly disabled by
  // the operator. Keep projecting hosts and other deployment-owned inputs.
  const preserveDisabledIngress = (saved: unknown, target: unknown, inIngress = false): void => {
    if (!object(saved) || !object(target)) return
    for (const [key, value] of Object.entries(saved)) {
      if (inIngress && key === 'enabled' && value === false) target[key] = false
      else preserveDisabledIngress(value, target[key], inIngress || key === 'ingress')
    }
  }

  preserveDisabledIngress(operator, merged)
  return yaml.dump(merged, {lineWidth: -1, noRefs: true})
}

/** Resolve a checkout once; callers persist this full commit in the frozen plan. */
export function resolveSdkRevision(sdkDirectory: string, override?: string): string {
  if (override !== undefined && !/^[\da-f]{40}$/.test(override)) throw new Error('templates.sdkRevision must be a full SDK commit hash when supplied')
  try {
    return execFileSync('git', ['-C', sdkDirectory, 'rev-parse', '--verify', `${override ?? 'HEAD'}^{commit}`], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
  } catch {throw new Error('Cannot resolve SDK commit in --sdk-dir')}
}

const chartBelow = (version: RegExpMatchArray, patch: number) => Number(version[1]) === 0 && (Number(version[2]) < 1 || Number(version[2]) === 1 && Number(version[3]) < patch)

/** Reject chart pins that silently ignore fleet initialization or endpoint binding. */
/**
 * `fleetUpdate`: the initialization Job updates existing fleets in place
 * (`fleetAction: update`, set by the capacity commands), which needs capacity-manager chart 0.1.9.
 */
export function assertCapacityChartVersions(makefile: string, spec: DeploymentSpec, options: {fleetUpdate?: boolean} = {}): void {
  if (!spec.capacityManager) return
  const privateTls = Boolean(spec.dstackController?.privateTls)
  const charts = ['CAPACITY_MANAGER', ...(spec.capacityManager.connection?.mode === 'existing-alb' || privateTls ? ['DSTACK_CONTROLLER'] : [])]
  for (const chart of charts) {
    const pin = makefile.match(new RegExp(`^${chart}_CHART_VERSION\\s*(?:\\?=|:=|=)\\s*([^\\s#]+)`, 'm'))?.[1]
    // Custom installation flows without Makefile pins must select compatible charts.
    if (!pin) continue
    const version = pin.match(/^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/)
    if (!version || chartBelow(version, 6)) throw new Error(`${chart} requires chart >= 0.1.6 for fleet initialization/private endpoint binding; select a compatible templates.sdkRevision and chart pin`)
    if (privateTls && chartBelow(version, chart === 'CAPACITY_MANAGER' ? 8 : 7)) throw new Error('dstackController.privateTls requires dstack-controller chart >= 0.1.7 and capacity-manager chart >= 0.1.8; select a compatible templates.sdkRevision and chart pins')
    if (chart === 'CAPACITY_MANAGER' && chartBelow(version, 9)) {
      if (options.fleetUpdate) throw new Error('scrollsdk capacity deploy and render require capacity-manager chart >= 0.1.9, which updates existing fleets in place; set CAPACITY_MANAGER_CHART_VERSION in the Makefile')
      if (spec.capacityManager.fallback?.provider === 'aws') throw new Error('An AWS fallback requires capacity-manager chart >= 0.1.9; set CAPACITY_MANAGER_CHART_VERSION in the Makefile')
    }

    if (chart === 'CAPACITY_MANAGER' && chartBelow(version, 12) && spec.capacityManager.proverGatewayBaseUrl) {
      throw new Error('capacityManager.proverGatewayBaseUrl requires capacity-manager chart >= 0.1.12; set CAPACITY_MANAGER_CHART_VERSION in the Makefile')
    }

    // Older charts reject the provider in their values schema, at helm install.
    if (chart === 'CAPACITY_MANAGER' && chartBelow(version, 10) && [spec.capacityManager.fallback?.provider, spec.capacityManager.provider].includes('gcp')) {
      throw new Error('A GCP provider requires capacity-manager chart >= 0.1.10; set CAPACITY_MANAGER_CHART_VERSION in the Makefile')
    }
  }
}

/**
 * The WP chart renders `tsoSigners.transportMldsaPubkey` from 0.1.30. An older chart drops the
 * ML-DSA-65 transport key without an error, and a WP with dogeos-core #2018 then refuses every
 * pull signer at startup.
 */
export function assertSignerTransportChartVersion(makefile: string, signers: {transportMldsaPubkey?: string}[] | undefined): void {
  if (!signers?.some(signer => signer.transportMldsaPubkey)) return
  const pin = makefile.match(/^WITHDRAWAL_PROCESSOR_CHART_VERSION\s*(?:\?=|:=|=)\s*([^\s#]+)/m)?.[1]
  // Custom installation flows without Makefile pins must select compatible charts.
  if (pin) assertSignerTransportChart(pin)
}

export function assertSignerTransportChart(pin: string): void {
  const version = pin.match(/^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/)
  if (!version || chartBelow(version, 30)) throw new Error(`The signers' ML-DSA-65 transport keys need withdrawal-processor chart >= 0.1.30 (WITHDRAWAL_PROCESSOR_CHART_VERSION is ${pin}); an older chart drops them without an error. Set WITHDRAWAL_PROCESSOR_CHART_VERSION in the Makefile, or select a templates.sdkRevision that contains it`)
}

/** Build a reviewable file plan from committed templates, never a mutable working tree. */
export function planSpecBootstrap(spec: DeploymentSpec, sdkDirectory?: string): Record<string, string> {
  validateBridgeHistory(spec)
  const errors: string[] = []
  if (!sdkDirectory) errors.push('--sdk-dir must point to a local SDK checkout containing that commit')
  if (!spec.identities) errors.push('identities must explicitly declare service and node identity operations')
  if (!spec.proofTopology) errors.push('proofTopology must explicitly select disabled/active, mock/real and observe/enforce')
  for (const service of ['l2Rpc', ...(spec.infrastructure.sequencerCount ? ['l2Sequencer'] : []), ...(spec.infrastructure.bootnodeCount ? ['l2Bootnode'] : [])] as const) {
    const tag = spec.images?.services?.[service as 'l2Rpc']?.tag
    if (!tag || /todo|<|>|\$env:|^latest$/i.test(tag)) errors.push(`images.services.${service}.tag must select an explicit approved Reth release`)
  }

  if (errors.length > 0) throw new Error(`Bootstrap inputs are incomplete:\n- ${errors.join('\n- ')}`)
  const {files, hashes, revision} = loadSdkTemplateFiles(sdkDirectory!, spec.templates?.sdkRevision)
  if (spec.bridgeHistory?.enabled && !files[`values/${HISTORY_VALUES}`]) throw new Error('Selected SDK revision lacks dogeos-bridge-history templates; select SDK PR #189 or a release containing it')
  if (!spec.bridgeHistory?.enabled) {
    delete files[`values/${HISTORY_VALUES}`]
    delete hashes[`values/${HISTORY_VALUES}`]
  }

  if (spec.ethereumDa?.chain !== 'devnet') {
    delete files['values/l1-devnet-production.yaml']
    delete hashes['values/l1-devnet-production.yaml']
  }

  assertCapacityChartVersions(files.Makefile, spec)
  assertSignerTransportChartVersion(files.Makefile, spec.bridge?.attestation?.signers)
  if (spec.capacityManager && !files['values/capacity-manager-production.yaml']) throw new Error('Selected SDK revision lacks capacity-manager templates; use SDK PR #145 or a release containing it')
  if (!spec.capacityManager) {
    delete files['values/capacity-manager-production.yaml']
    delete hashes['values/capacity-manager-production.yaml']
  }

  files.Makefile = bindMakefileTarget(adaptNodeCounts(files.Makefile, spec), spec)
  files['.data/spec-bootstrap.json'] = JSON.stringify({
    pendingStages: ['identity provisioning/import', 'contract and genesis generation', 'Bridge initialization and canonical protocol context', 'proof materials, compilation and publication', 'secret preparation and chart reconciliation'], schema: 'dogeos/spec-bootstrap/v1', sdkRevision: revision,
    templateHashes: hashes,
  }, null, 2) + '\n'
  return files
}

/** Read committed SDK templates for every values-generation entry point. */
export function loadSdkTemplateFiles(sdkDirectory: string, revisionOverride?: string): {files: Record<string, string>; hashes: Record<string, string>; revision: string} {
  const revision = resolveSdkRevision(sdkDirectory, revisionOverride)
  const git = (...args: string[]): string => execFileSync('git', ['-C', sdkDirectory, ...args], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']})
  let listing: string
  try {listing = git('ls-tree', '-r', revision, '--', 'examples/')} catch {throw new Error('Pinned SDK commit is unavailable in --sdk-dir')}
  const sourceFiles = new Map(listing.trim().split('\n').filter(Boolean).map(line => {
    const [metadata, name] = line.split('\t')
    return [name.slice('examples/'.length), metadata.split(' ')[0]]
  }))
  const missing = REQUIRED_TEMPLATES.filter(file => !sourceFiles.has(file))
  if (missing.length > 0) throw new Error(`Pinned SDK revision lacks required templates:\n- ${missing.join('\n- ')}`)
  const files: Record<string, string> = {}
  const hashes: Record<string, string> = {}
  for (const [file, mode] of sourceFiles) {
    // Qualified DevNet profiles contain deployment-specific endpoints and are opt-in overlays.
    if (file.startsWith('values/capacity-manager-devnet-')) continue
    if (!(file === 'Makefile.example' || file.endsWith('.sh') && !file.includes('/') || /^(?:values|withdrawal-processor|proof-coordinator)\//.test(file))) continue
    if (!['100644', '100755'].includes(mode) || file.split('/').includes('..')) throw new Error(`Unsupported SDK template entry: ${file}`)
    const content = git('show', `${revision}:examples/${file}`)
    hashes[file] = createHash('sha256').update(content).digest('hex')
    files[file === 'Makefile.example' ? 'Makefile' : file] = content
  }

  return {files, hashes, revision}
}

function adaptNodeCounts(source: string, spec: DeploymentSpec): string {
  let lines = source.split('\n')
  const replaceRule = (name: string, body: string): void => {
    const start = lines.indexOf(`${name}:`)
    if (start < 0) throw new Error(`Pinned SDK Makefile lacks ${name}`)
    let end = start + 1
    // Replace only this recipe. Global variables and directives between targets
    // belong to the surrounding Makefile, not to the preceding node rule.
    while (end < lines.length && (lines[end].trim() === '' || lines[end].startsWith('\t'))) end++
    lines.splice(start, end - start, ...body.trimEnd().split('\n'), '')
  }

  for (const [role, count] of [['sequencer', spec.infrastructure.sequencerCount], ['bootnode', spec.infrastructure.bootnodeCount]] as const) {
    const names = Array.from({length: count}, (_, index) => `l2-reth-${role}-${index}`)
    let inserted = false
    lines = lines.flatMap(line => {
      if (!line.startsWith(`\tvalues/l2-reth-${role}-production-`)) return [line]
      if (inserted) return []
      inserted = true
      return names.map((_, index) => `\tvalues/l2-reth-${role}-production-${index}.yaml \\`)
    })
    const install = `install-l2-reth-${role}:\n\t@set -eu; for index in ${Array.from({length: count}, (_, i) => i).join(' ')}; do \\\n\t\thelm --kube-context "$(KUBE_CONTEXT)" upgrade -i l2-reth-${role}-$$index $(L2_RETH_CHART) -n "$(NAMESPACE)" --version=$(L2_RETH_CHART_VERSION) --values values/l2-reth-${role}-production-$$index.yaml $(L2_RETH_GENESIS_NORMALIZER_ARGS); \\\n\tdone\n\n`
    replaceRule(`install-l2-reth-${role}`, install)
    const remove = `delete-l2-reth-${role}:\n${names.map(name => `\thelm --kube-context "$(KUBE_CONTEXT)" delete -n "$(NAMESPACE)" ${name} || true\n\tkubectl --context "$(KUBE_CONTEXT)" delete pvc -n "$(NAMESPACE)" ${name}-data || true\n`).join('') || '\t@true\n'}\n`
    replaceRule(`delete-l2-reth-${role}`, remove)
  }

  return lines.join('\n')
}
