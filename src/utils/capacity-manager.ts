/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values and compiled deployment documents. */
import * as toml from '@iarna/toml'
import * as yaml from 'js-yaml'
import fs from 'node:fs'
import path from 'node:path'
import {isDeepStrictEqual} from 'node:util'

import type {CapacityManagerConfig} from '../types/capacity-manager.js'
import type {DeploymentSpec} from '../types/deployment-spec.js'
import type {ProofProgramPublicationV1} from '../types/proof-program-publication.js'
import type {ProofWorkerImageCheckV1} from '../types/proof-worker-image-check.js'
import type {ProverWorkerContractV1} from './proof-topology-compiler.js'

import {CAPACITY_PROVIDERS, applyCapacityDocument, readCapacityDocument} from './capacity-document.js'
import {capacityConnectionUrl, validateCapacityConnection} from './capacity-manager-network.js'
import {workerLaunch} from './capacity-manager-worker.js'
import {DSTACK_CONTROLLER_IMAGE} from './dstack-controller-values.js'
import {validateDstackAwsBackend} from './dstack-credentials.js'
import {assertDstackInternalIngress} from './dstack-internal-tls.js'
import {type DstackCaReader, DstackCaUnavailable, assertDstackPrivateTlsValues, dstackCaBundle, dstackPrivateTlsUrl, readDstackClusterCa} from './dstack-private-tls.js'
import {GenerationTransaction} from './generation-transaction.js'
import {dstackAwsIntent, withPreparedDstackAws} from './preparation-dstack-aws.js'
import {AwaitingInput, digest, localPath, writeJson} from './preparation-io.js'
import {DEFAULT_PROOF_DEPLOYMENT_CONTRACT, readProofDeploymentContract, resolveContractFile, validateProofDeploymentContract} from './proof-deployment-contract.js'
import {assertCapacityChartVersions, loadSdkTemplateFiles, mergeBootstrapValues} from './spec-bootstrap.js'
import {bindMakefileTarget, specDstackController, specKubernetesTarget} from './spec-kubernetes-target.js'

export const CAPACITY_MANAGER_VALUES = 'values/capacity-manager-production.yaml'
export const CAPACITY_MANAGER_PLAN = '.scrollsdk/capacity-manager/plan.json'
const CAPACITY_MANAGER_CONFIG = '.scrollsdk/capacity-manager/config.json'
// Include only capacity inputs/outputs; workflow locks, env and receipts stay excluded.
export const CAPACITY_MANAGER_STATE_PATHS = ['.scrollsdk/intent.json', '.scrollsdk/plan.json', '.scrollsdk/proof-workers/plan.json', '.scrollsdk/proof-workers/state.json', '.scrollsdk/capacity-manager'] as const

export function parseCapacityInput<T>(content: string, label: string, parse: (content: string) => T): T {
  try {return parse(content)} catch {
    // YAML and JSON parser errors can include credential-bearing source excerpts.
    throw new Error(`Invalid ${label}; correct its syntax and retry (private contents omitted)`)
  }
}

function readCapacitySpec(file: string, label: string, parse: (content: string) => unknown): DeploymentSpec {
  return parseCapacityInput(fs.readFileSync(file, 'utf8'), label, parse) as DeploymentSpec
}

/** The frozen intent as prepared, ignoring a runtime capacity.yaml. */
export function capacityIntentSpec(root: string): DeploymentSpec {
  if (fs.existsSync(localPath(root, CAPACITY_MANAGER_CONFIG))) throw new Error('Separate capacity-manager config is no longer supported; restore the saved deployment intent and use setup render')
  return withPreparedDstackAws(root, readCapacitySpec(localPath(root, '.scrollsdk/intent.json'), 'frozen intent (.scrollsdk/intent.json)', JSON.parse))
}

/** The intent with capacity taken from capacity.yaml once it exists (see `scrollsdk capacity deploy`). */
export function capacitySpec(root: string): DeploymentSpec {
  const spec = capacityIntentSpec(root)
  const document = readCapacityDocument(root)
  return document ? applyCapacityDocument(spec, document) : spec
}

const architectures = {A10G: '86', A100: '80', A6000: '86', L4: '89', L40S: '89', RTX3090: '86', RTX4090: '89'}
/** Usable VRAM per GPU as matched by dstack offers. */
const VRAM_GIB = {A10G: 22, A100: 40, A6000: 48, L4: 22, L40S: 44, RTX3090: 24, RTX4090: 24}
/** The families' `min_vram_gib`; Core requires `pool.vram_gib` to cover it. */
const FAMILY_MIN_VRAM_GIB = 16
type CapacityGpu = CapacityManagerConfig['gpu']

/**
 * Core puts `pool.vram_gib` into every run's GPU memory request, fallback runs
 * included, so it must be a floor that every selected GPU meets. Primary runs
 * still name their GPU, or with additional GPUs are limited by the fleet's GPU
 * list, so a lower floor does not widen their selection.
 */
function poolVramGib(primary: CapacityGpu[], fallback: CapacityGpu[]): number {
  const policy = (gpu: CapacityGpu) => ['A10G', 'L4'].includes(gpu) ? 22 : gpu === 'L40S' ? 44 : 24
  return Math.min(...primary.map(gpu => policy(gpu)), ...fallback.map(gpu => VRAM_GIB[gpu]))
}

/** The GPU types a fleet accepts: `gpu` first, then `additionalGpus`. */
function poolGpus(pool: {additionalGpus?: CapacityGpu[]; gpu: CapacityGpu}): CapacityGpu[] {
  return [pool.gpu, ...(pool.additionalGpus ?? [])]
}

function validateAdditionalGpus(pool: {additionalGpus?: unknown; gpu: CapacityGpu}, label: string): void {
  const extra = pool.additionalGpus
  if (extra === undefined) return
  if (!Array.isArray(extra) || extra.some(gpu => typeof gpu !== 'string' || !Object.hasOwn(architectures, gpu)) || new Set([pool.gpu, ...extra]).size !== extra.length + 1) {
    throw new Error(`${label} must list distinct supported GPUs other than gpu: ${Object.keys(architectures).join(', ')}`)
  }
}

/** Match Core's transport boundary and preserve the operator's TLS endpoint. */
export function capacityManagerDstackUrl(value: unknown): string {
  const fail = (): never => {throw new Error('capacity-manager: set manager.dstack.serverUrl in values/capacity-manager-production.yaml to a verified HTTPS controller endpoint (HTTP is allowed only on an IP loopback address)')}
  if (typeof value !== 'string' || !value || /[\s\\]|<[^>]+>|\$env:/i.test(value)) return fail()
  let url: URL
  try {url = new URL(value)} catch {return fail()}
  const loopback = /^127(?:\.\d+){3}$/.test(url.hostname) || url.hostname === '[::1]'
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || !url.hostname || url.username || url.password || value.includes('?') || value.includes('#')) return fail()
  return value
}

export function resolveCapacityManager(spec: DeploymentSpec): {fleet: Required<NonNullable<CapacityManagerConfig['fleet']>>} & {runtimeEstimates: Required<NonNullable<CapacityManagerConfig['runtimeEstimates']>>} & Pick<CapacityManagerConfig, 'connection' | 'fallback' | 'proverGatewayBaseUrl'> & Required<Omit<CapacityManagerConfig, 'connection' | 'fallback' | 'fleet' | 'proverGatewayBaseUrl' | 'runtimeEstimates'>> {
  const input = spec.capacityManager
  if (!input) throw new Error('Declare capacityManager in the deployment spec')
  if ('proofWorkers' in spec) throw new Error('proofWorkers has been removed; select capacityManager in the deployment spec')
  if (!spec.dstackController || spec.dstackController.enabled === false || spec.proofTopology?.mode !== 'active' || spec.proofTopology.generation !== 'real') throw new Error('capacityManager requires enabled dstackController and active real proving')
  const wpUrl = new URL(spec.proofTopology.deployment.proofWorkPublicUrl ?? 'http://withdrawal-processor:9300')
  if (!['http:', 'https:'].includes(wpUrl.protocol) || wpUrl.username || wpUrl.password || wpUrl.search || wpUrl.hash) throw new Error('capacityManager requires a credential-free WP HTTP endpoint')
  validateCapacityConnection(input.connection)
  const runtimeEstimates = {bridgeStateSeconds: 1800, l2RangeAggregationSeconds: 1800, scrollBatchSeconds: 300, scrollChunkSeconds: 60, ...input.runtimeEstimates}
  for (const value of Object.values(runtimeEstimates)) if (!Number.isSafeInteger(value) || value < 1) throw new Error('capacityManager.runtimeEstimates must contain positive integer seconds')
  // Before the fleet defaults read the list.
  validateAdditionalGpus(input, 'capacityManager.additionalGpus')
  const fleet = {action: input.fleet?.action ?? 'create', cpus: input.fleet?.cpus ?? 16, diskSizeGiB: input.fleet?.diskSizeGiB ?? 200, idleDurationSeconds: input.fleet?.idleDurationSeconds ?? 600, memoryGiB: input.fleet?.memoryGiB ?? (poolGpus(input).every(gpu => gpu === 'L40S') ? 128 : 64)}
  const maxPricePerHourUsd = input.maxPricePerHourUsd ?? (input.provider === 'vastai' ? 0.8 : 1.5)
  // The estimate must cover every fleet a worker can run in; see the check below.
  const workerBudgetUsdPerHour = input.workerBudgetUsdPerHour ?? Math.max(maxPricePerHourUsd, input.fallback?.maxPricePerHourUsd ?? 0)
  const config = {...input, additionalGpus: input.additionalGpus ?? [], fleet, instanceTypes: input.instanceTypes ?? [], maxHourlyCostUsd: input.maxHourlyCostUsd ?? (input.provider === 'vastai' ? 1.6 : 3), maxPricePerHourUsd, maxWorkers: input.maxWorkers ?? 2, minReliability: input.minReliability ?? 0.95, minWorkers: input.minWorkers ?? 1, runtimeEstimates, scaleDownTtlSeconds: input.scaleDownTtlSeconds ?? 300, steadyStateFloor: input.steadyStateFloor ?? 1, targetDrainSeconds: input.targetDrainSeconds ?? 600, workerBudgetUsdPerHour, workerIdPrefix: input.workerIdPrefix ?? `cm-${digest(spec.metadata.name).slice(0, 16)}`}
  if (!CAPACITY_PROVIDERS.includes(config.provider) || !Object.hasOwn(architectures, config.gpu)) throw new Error('Unsupported capacityManager provider/GPU')
  if (!config.image?.repository || !/^[\w./:-]+$/.test(config.image.repository) || !/^sha256:[\da-f]{64}$/.test(config.image.digest)) throw new Error('capacityManager.image must select a published immutable capacity-manager binary image')
  if (!/^[a-z][\da-z-]{0,29}$/.test(config.workerIdPrefix)) throw new Error('capacityManager.workerIdPrefix must be a lowercase resource prefix, at most 30 characters')
  for (const [key, values] of Object.entries({fleets: config.fleets, instanceTypes: config.instanceTypes, project: [config.project], regions: config.regions})) {
    if (!Array.isArray(values) || (key !== 'instanceTypes' && values.length === 0) || values.some(v => typeof v !== 'string' || !/^[\da-z][\w.-]*$/.test(v))) throw new Error(`capacityManager.${key} must contain explicit resource names`)
  }

  if (config.proverGatewayBaseUrl !== undefined) {
    let gatewayUrl: URL | undefined
    try {gatewayUrl = new URL(config.proverGatewayBaseUrl)} catch {}
    if (!gatewayUrl || !['http:', 'https:'].includes(gatewayUrl.protocol) || gatewayUrl.username || gatewayUrl.password || gatewayUrl.search || gatewayUrl.hash) throw new Error('capacityManager.proverGatewayBaseUrl must be a credential-free http(s) URL')
  }

  if (!['create', 'reuse'].includes(fleet.action)) throw new Error('capacityManager.fleet.action must be create or reuse')
  for (const key of ['cpus', 'diskSizeGiB', 'idleDurationSeconds', 'memoryGiB'] as const) if (!Number.isSafeInteger(fleet[key]) || fleet[key] < (key === 'idleDurationSeconds' ? 0 : 1)) throw new Error(`capacityManager.fleet.${key} must be a valid integer`)
  if (new Set(config.fleets).size !== config.fleets.length || config.fleets.some(name => !/^[a-z](?:[\da-z-]{0,61}[\da-z])?$/.test(name))) throw new Error('capacityManager.fleets must contain unique lowercase fleet names')
  const preparation = spec.preparation?.dstack
  if (preparation?.project && preparation.project !== config.project) throw new Error('preparation.dstack.project must match capacityManager.project; omit the duplicate project setting')
  if (preparation?.mode === 'import') {
    if (!preparation.providers?.includes(config.provider)) throw new Error('preparation.dstack.providers must include the capacityManager provider')
    if (config.provider === 'aws') {
      validateDstackAwsBackend(preparation.aws)
      if (config.regions.some(region => !preparation.aws!.vpcIds[region])) throw new Error('Every capacityManager AWS region requires an explicit dstack VPC ID')
      // Importing the AWS provider always prepares or verifies the controller role.
      dstackAwsIntent(spec)
    }
  }

  for (const key of ['maxWorkers', 'minWorkers', 'scaleDownTtlSeconds', 'steadyStateFloor', 'targetDrainSeconds'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < (key === 'minWorkers' || key === 'scaleDownTtlSeconds' || key === 'steadyStateFloor' ? 0 : 1)) throw new Error(`capacityManager.${key} has an invalid integer value`)
  }

  if (!Number.isFinite(config.minReliability) || config.minReliability < 0.95 || config.minReliability > 1) throw new Error('capacityManager.minReliability must be between 0.95 and 1')

  // Core's dstack adapter reserves eight extra slots and caps the inventory at 1024.
  if (config.maxWorkers > 1016) throw new Error('capacityManager.maxWorkers must be at most 1016 (Core capacity)')
  if (config.minWorkers > config.maxWorkers) throw new Error('capacityManager.minWorkers must not exceed maxWorkers')
  if (config.steadyStateFloor > config.maxWorkers) throw new Error('capacityManager.steadyStateFloor must not exceed maxWorkers')
  for (const key of ['maxPricePerHourUsd', 'maxHourlyCostUsd', 'workerBudgetUsdPerHour'] as const) if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`capacityManager.${key} must be positive and finite`)
  if (config.workerBudgetUsdPerHour < config.maxPricePerHourUsd) throw new Error('capacityManager.workerBudgetUsdPerHour must cover the primary maxPricePerHourUsd')
  if (config.maxHourlyCostUsd < config.workerBudgetUsdPerHour * config.minWorkers) throw new Error('capacityManager hourly budget cannot fund its minimum workers at the per-worker budget estimate')
  if (config.fallback) {
    const {fallback} = config
    if (!CAPACITY_PROVIDERS.includes(fallback.provider)) throw new Error('capacityManager.fallback.provider must be aws, gcp or vastai')
    if (config.fleets.includes(fallback.fleet)) throw new Error('Fallback fleet must be distinct from primary fleets')
    validateAdditionalGpus(fallback, 'capacityManager.fallback.additionalGpus')
    if (!Number.isFinite(fallback.maxPricePerHourUsd) || fallback.maxPricePerHourUsd <= 0) throw new Error('capacityManager.fallback.maxPricePerHourUsd must be positive and finite')
    // Core keeps one per-worker cost estimate for both fleets.
    if (config.workerBudgetUsdPerHour < fallback.maxPricePerHourUsd) throw new Error('capacityManager.workerBudgetUsdPerHour must cover the fallback maxPricePerHourUsd')
    // Every supported GPU has at least the families' FAMILY_MIN_VRAM_GIB, so any pair keeps poolVramGib above it.
    resolveCapacityManager(fallbackSpec(spec, config))
  }

  return config
}

/** The fallback as a primary-shaped selection, inheriting the resolved primary's resources and budgets. */
function fallbackSpec(spec: DeploymentSpec, primary: Pick<CapacityManagerConfig, 'fleet' | 'maxHourlyCostUsd' | 'minReliability' | 'workerBudgetUsdPerHour'>): DeploymentSpec {
  const input = spec.capacityManager!
  const fallback = input.fallback!
  return {...spec, capacityManager: {...input, additionalGpus: fallback.additionalGpus, fallback: undefined, fleet: primary.fleet, fleets: [fallback.fleet], gpu: fallback.gpu, instanceTypes: fallback.instanceTypes ?? [], maxHourlyCostUsd: primary.maxHourlyCostUsd, maxPricePerHourUsd: fallback.maxPricePerHourUsd, minReliability: fallback.minReliability ?? primary.minReliability, provider: fallback.provider, regions: fallback.regions, workerBudgetUsdPerHour: primary.workerBudgetUsdPerHour}}
}

/** Reviewable dstack 0.21.5 fleet intent; preparation never requests initial instances. */
export function capacityManagerFleets(spec: DeploymentSpec): {action: 'create' | 'reuse'; configurations: Record<string, any>[]} {
  const config = resolveCapacityManager(spec)
  const configurations = config.fleets.map(name => ({
    ...(config.provider === 'vastai' ? {backend_options: [{min_reliability: config.minReliability, offer_order: 'price', type: 'vastai'}]} : {}),
    backends: [config.provider],
    idle_duration: `${config.fleet.idleDurationSeconds}s`,
    ...(config.instanceTypes.length > 0 ? {instance_types: config.instanceTypes} : {}),
    max_price: config.maxPricePerHourUsd,
    name,
    nodes: {max: config.maxWorkers, min: 0, target: 0},
    regions: config.regions,
    resources: {cpu: `${config.fleet.cpus}..`, disk: {size: `${config.fleet.diskSizeGiB}GB..`}, gpu: {count: 1, name: poolGpus(config), vendor: 'nvidia'}, memory: `${config.fleet.memoryGiB}GB..`},
    spot_policy: 'on-demand',
    type: 'fleet',
  }))
  if (config.fallback) configurations.push(...capacityManagerFleets(fallbackSpec(spec, config)).configurations as typeof configurations)
  return {action: config.fleet.action, configurations}
}

/** capacity.yaml field for each spec capacityManager field, for messages about a capacity.yaml change. */
const DOCUMENT_FIELDS: Record<string, string> = {
  additionalGpus: 'primary.additionalGpus', 'fleet.cpus': 'resources.cpus', 'fleet.diskSizeGiB': 'resources.diskGiB', 'fleet.idleDurationSeconds': 'resources.idleSeconds',
  'fleet.memoryGiB': 'resources.memoryGiB', fleets: 'primary.fleet', gpu: 'primary.gpu', instanceTypes: 'primary.instanceTypes', maxHourlyCostUsd: 'scaling.maxHourlyCostUsd', maxPricePerHourUsd: 'primary.maxPricePerHourUsd',
  maxWorkers: 'scaling.maxWorkers', minReliability: 'primary.minReliability', minWorkers: 'scaling.minWorkers', project: 'project', provider: 'primary.provider', regions: 'primary.regions',
  runtimeEstimates: 'runtimeEstimates', scaleDownTtlSeconds: 'scaling.scaleDownTtlSeconds', steadyStateFloor: 'scaling.steadyStateFloor', targetDrainSeconds: 'scaling.targetDrainSeconds',
  workerBudgetUsdPerHour: 'scaling.workerBudgetUsdPerHour',
}

/** A spec capacityManager message in capacity.yaml terms; fields only the frozen intent holds keep their spec names. */
export function inCapacityDocumentTerms(message: string): string {
  return message
    .replace('Unsupported capacityManager provider/GPU', `Unsupported primary.gpu; use one of ${Object.keys(architectures).join(', ')}`)
    .replaceAll(/capacityManager\.fallback\.(\w+)/g, 'fallback.$1')
    .replaceAll(/capacityManager\.(fleet\.\w+|\w+)/g, (match, key: string) => DOCUMENT_FIELDS[key] ?? match)
    .replaceAll(/capacityManager(?!\.)/g, 'capacity.yaml')
}

export function assertSdkWorkersRetired(root: string): void {
  const state = localPath(root, '.scrollsdk/proof-workers/state.json')
  const plan = localPath(root, '.scrollsdk/proof-workers/plan.json')
  if (fs.existsSync(plan) && (!fs.existsSync(state) || parseCapacityInput(fs.readFileSync(state, 'utf8'), 'proof-worker state JSON', JSON.parse).status !== 'destroyed')) throw new Error('A legacy manual worker session is still recorded. Retire its remote resources with the original tooling before activating Capacity Manager')
}

/** Keep operator tuning unless the spec explicitly owns the same field. */
export function preserveCapacityTuning(spec: DeploymentSpec, values: any, existing: any): void {
  const intent = spec.capacityManager!
  const oldPolicy = existing.manager?.policy ? toml.parse(existing.manager.policy) as any : {}
  const policy = toml.parse(values.manager.policy) as any
  for (const [family, field] of [['scroll_chunk', 'scrollChunkSeconds'], ['scroll_batch', 'scrollBatchSeconds'], ['l2_range_aggregation', 'l2RangeAggregationSeconds'], ['bridge_state', 'bridgeStateSeconds']] as const) {
    const value = oldPolicy.families?.[family]?.runtime_seconds
    if (intent.runtimeEstimates?.[field] === undefined && value !== undefined) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Capacity runtime estimates must be positive seconds')
      policy.families[family].runtime_seconds = value
    }
  }

  for (const [field, key] of [['targetDrainSeconds', 'target_drain_seconds'], ['scaleDownTtlSeconds', 'scale_down_ttl_seconds'], ['steadyStateFloor', 'steady_state_floor']] as const) {
    const value = oldPolicy.global?.[key]
    if (intent[field] === undefined && value !== undefined) {
      if (!Number.isSafeInteger(value) || value < (key === 'steady_state_floor' ? 0 : 1)) throw new Error('Capacity drain/scale-down tuning must be positive seconds, and the steady-state floor a nonnegative integer')
      policy.global[key] = value
    }
  }

  values.manager.policy = toml.stringify(policy)
  for (const fleet of values.initialization?.fleets ?? []) {
    const old = existing.initialization?.fleets?.find((item: any) => item.name === fleet.name)
    if (!old) continue
    // The memory default follows the GPU list, so a changed list takes the new default.
    const sameGpus = isDeepStrictEqual(old.resources?.gpu?.name, fleet.resources?.gpu?.name)
    for (const [field, key] of [['cpus', 'cpu'], ['memoryGiB', 'memory'], ['diskSizeGiB', 'disk']] as const) {
      if (intent.fleet?.[field] === undefined && old.resources?.[key] !== undefined && (key !== 'memory' || sameGpus)) fleet.resources[key] = structuredClone(old.resources[key])
    }

    if (intent.fleet?.idleDurationSeconds === undefined && old.idle_duration !== undefined) fleet.idle_duration = old.idle_duration
  }
}

export function buildCapacityManagerValues(spec: DeploymentSpec, worker: ProverWorkerContractV1, publication: ProofProgramPublicationV1, imageCheck: ProofWorkerImageCheckV1): Record<string, any> {
  const config = resolveCapacityManager(spec)
  if (!/^sha256:[\da-f]{64}$/.test(worker.image.digest) || worker.required_build_class !== 'production' || !isDeepStrictEqual(worker.image, imageCheck.image) || !imageCheck.cudaArchitectures.includes(architectures[config.gpu])) throw new Error('capacityManager GPU/image does not match the checked production Worker')
  if (publication.verification.anonymousHttpReadback !== 'passed' || publication.verification.authenticatedS3Readback !== 'passed') throw new Error('Publish and verify Worker artifacts before preparing capacity-manager')
  const families = Object.fromEntries([['scroll_chunk', config.runtimeEstimates.scrollChunkSeconds], ['scroll_batch', config.runtimeEstimates.scrollBatchSeconds], ['l2_range_aggregation', config.runtimeEstimates.l2RangeAggregationSeconds], ['bridge_state', config.runtimeEstimates.bridgeStateSeconds]].map(([name, seconds]) => [name, {max_workers: config.maxWorkers, min_vram_gib: FAMILY_MIN_VRAM_GIB, min_workers: 0, runtime_seconds: seconds}]))
  const policy = {families, global: {liveness_floor: config.minWorkers, max_workers: config.maxWorkers, scale_down_ttl_seconds: config.scaleDownTtlSeconds, steady_state_floor: config.steadyStateFloor, target_drain_seconds: config.targetDrainSeconds}, pool: {...(config.additionalGpus.length > 0 ? {} : {gpu_class: config.gpu}), hourly_cost_usd_per_worker: config.workerBudgetUsdPerHour, max_hourly_cost_usd: config.maxHourlyCostUsd, max_workers: config.maxWorkers, provider: config.provider, provider_diversity_min: 1, vram_gib: poolVramGib(poolGpus(config), config.fallback ? poolGpus(config.fallback) : [])}}
  const selectedArchitectures = [...poolGpus(config), ...(config.fallback ? poolGpus(config.fallback) : [])].map(gpu => architectures[gpu])
  if (selectedArchitectures.some(architecture => !imageCheck.cudaArchitectures.includes(architecture))) throw new Error('Selected GPU/image does not match the checked production Worker')
  const launch = workerLaunch(worker, publication, '{worker_id}', selectedArchitectures)
  return {image: config.image, manager: {dstack: {fallbackFleet: config.fallback?.fleet ?? '', fleets: config.fleets, instanceTypes: config.instanceTypes, maxPricePerHourUsd: config.maxPricePerHourUsd, project: config.project, regions: config.regions}, policy: toml.stringify(policy as any), ...(config.proverGatewayBaseUrl ? {proverGatewayBaseUrl: config.proverGatewayBaseUrl} : {}), proofWorkBaseUrl: spec.proofTopology!.deployment.proofWorkPublicUrl ?? 'http://withdrawal-processor:9300', workerCommand: launch.command, workerEnv: launch.env, workerIdPrefix: config.workerIdPrefix, workerImage: `${worker.image.repository}@${worker.image.digest}`}, prepared: true}
}

/** The controller certificate does not exist yet; install dstack-controller first. */
export class DstackCaPending extends AwaitingInput {}

/** The HTTPS URL of the controller Service, on any port: the shape privateTls generates. */
function isPrivateTlsServiceUrl(value: unknown, name: string, namespace: string): boolean {
  try {
    const url = new URL(String(value))
    return url.protocol === 'https:' && url.hostname === `${name}.${namespace}.svc`
  } catch {return false}
}

/** The kube context the last completed preparation read the recorded CA from. */
function recordedKubeContext(root: string): string | undefined {
  try {return JSON.parse(fs.readFileSync(localPath(root, CAPACITY_MANAGER_PLAN), 'utf8')).kubeContext} catch {return undefined}
}

/**
 * Reads the controller CA from the cluster. With `recorded` (prep-charts only, same server URL), a missing
 * Secret or an unreachable cluster keeps that CA, so the rest of the manager values are still regenerated.
 */
function dstackClusterCaBundle(spec: DeploymentSpec, name: string, namespace: string, readCa: DstackCaReader, recorded?: string): {bundle: string; warning?: string} {
  const {kubeContext} = specKubernetesTarget(spec)
  if (!kubeContext) throw new Error('dstackController.privateTls requires infrastructure.kubeContext to read the controller CA')
  const secret = `${name}-tls`
  const keep = (bundle: string, reason: string) => ({bundle: dstackCaBundle(bundle), warning: `${reason}; kept the dstack CA already recorded in the capacity-manager values`})
  let pem: string | undefined
  try {pem = readCa({kubeContext, namespace, secret})} catch (error) {
    if (error instanceof DstackCaUnavailable && recorded) return keep(recorded, error.message)
    throw error
  }

  if (pem) return {bundle: dstackCaBundle(pem)}
  if (recorded) return keep(recorded, `The ${secret} Secret was not found in namespace ${namespace}`)
  throw new DstackCaPending({message: `Install dstack-controller with privateTls (make install-dstack-controller) and wait for cert-manager to issue the ${secret} Secret in namespace ${namespace}, then rerun the same command`})
}

/**
 * `fleetUpdate` is set by the capacity commands only: their chart initialization updates existing fleets in place.
 * Preparation keeps the intent's create/reuse, so the first activation keeps its meaning.
 */
export interface CapacityPreparationOptions {fleetUpdate?: boolean}

export function prepareCapacityManager(root: string, readContract = validateProofDeploymentContract, readCa: DstackCaReader = readDstackClusterCa, options: CapacityPreparationOptions = {}): {namespace: string; project: string; valuesFile: string} {
  const transaction = GenerationTransaction.begin(root, CAPACITY_MANAGER_STATE_PATHS)
  try {
    const {namespace, project, valuesFile} = prepareCapacityManagerInDirectory(transaction.stagingRoot, readContract, readCa, false, options)
    const original = transaction.toOriginalPath(valuesFile)
    transaction.commit()
    return {namespace, project, valuesFile: original}
  } catch (error) {
    transaction.rollback()
    throw error
  }
}

/** Writes a values file only when its content changes, so an unchanged operator file keeps its comments and layout. */
function writeValues(file: string, values: unknown): void {
  if (fs.existsSync(file) && isDeepStrictEqual(yaml.load(fs.readFileSync(file, 'utf8')), values)) return
  fs.writeFileSync(file, yaml.dump(values, {lineWidth: -1, noRefs: true}))
}

function prepareCapacityManagerInDirectory(root: string, readContract: typeof validateProofDeploymentContract, readCa: DstackCaReader, keepRecordedCa = false, {fleetUpdate = false}: CapacityPreparationOptions = {}): {namespace: string; project: string; valuesFile: string; warning?: string} {
  const spec = capacitySpec(root)
  resolveCapacityManager(spec)
  assertSdkWorkersRetired(root)
  const contract = readContract(root)
  if (contract.mode !== 'active' || contract.generation !== 'real' || !contract.worker.contractFile || !contract.inputs?.publication) throw new Error('capacity-manager requires compiled active/real topology and published Worker artifacts')
  const read = (file: string) => parseCapacityInput(fs.readFileSync(resolveContractFile(root, file), 'utf8'), file, JSON.parse)
  const projected = buildCapacityManagerValues(spec, read(contract.worker.contractFile), read(contract.inputs.publication.path), read('.data/proof-worker-image-check-v1.json'))
  const file = localPath(root, CAPACITY_MANAGER_VALUES)
  let template: string
  if (fs.existsSync(file)) template = fs.readFileSync(file, 'utf8')
  else {
    const planFile = localPath(root, '.scrollsdk/plan.json')
    const sdkDirectory = fs.existsSync(planFile) ? read('.scrollsdk/plan.json').sdkDirectory : undefined
    if (!sdkDirectory || !spec.templates?.sdkRevision) throw new Error('Missing capacity-manager values: restore the saved SDK checkout with the frozen templates.sdkRevision available')
    template = loadSdkTemplateFiles(path.resolve(sdkDirectory), spec.templates.sdkRevision).files[CAPACITY_MANAGER_VALUES]
    if (!template) throw new Error('Pinned SDK revision lacks capacity-manager production values')
  }

  const readValues = (file: string) => parseCapacityInput(fs.readFileSync(localPath(root, file), 'utf8'), file, yaml.load) as any
  const controller = readValues('values/dstack-controller-production.yaml')
  const coordinator = readValues(contract.components.proofCoordinator.valuesFile)
  specDstackController(spec)
  const dstackNamespace = specKubernetesTarget(spec).namespace
  const dstackName = controller.fullnameOverride ?? 'dstack-controller'
  const existing = parseCapacityInput(template, 'capacity-manager values YAML', yaml.load) as any
  const internalTls = spec.dstackController?.internalTls
  const privateTls = spec.dstackController?.privateTls
  if ([spec.capacityManager?.connection, internalTls, privateTls].filter(Boolean).length > 1) throw new Error('Select one dstack TLS owner: capacityManager.connection, dstackController.internalTls or dstackController.privateTls')
  if (spec.capacityManager?.connection?.mode === 'existing-alb' && controller.ingress?.enabled) throw new Error('Disable dstack Ingress before selecting the separately managed internal ALB')
  if (internalTls) assertDstackInternalIngress(controller, internalTls)
  if (privateTls) assertDstackPrivateTlsValues(controller, privateTls)
  // The privateTls Service URL closes with it; falling back to the saved URL would leave the manager on a closed port.
  if (!privateTls && !internalTls && !spec.capacityManager?.connection && isPrivateTlsServiceUrl(existing.manager?.dstack?.serverUrl, dstackName, dstackNamespace)) {
    throw new Error('The capacity-manager values still use the privateTls Service URL: select capacityManager.connection or dstackController.internalTls, or set manager.dstack.serverUrl to the new endpoint. Changing the URL is a migration: drain the managed workers through the old URL first')
  }

  projected.manager.dstack.serverUrl = capacityManagerDstackUrl(privateTls ? dstackPrivateTlsUrl(dstackName, dstackNamespace, privateTls) : internalTls ? `https://${internalTls.hostname}` : capacityConnectionUrl(root, spec.capacityManager?.connection) ?? existing.manager?.dstack?.serverUrl)
  // A .svc name resolves only inside the cluster, and Service ranges need not be RFC 1918.
  const privateDns = spec.capacityManager?.connection?.mode === 'existing-alb' || Boolean(internalTls)
  projected.dstackAuth = controller.auth
  if (!controller.auth?.existingSecret || !controller.auth?.key) throw new Error('Dstack auth Secret reference is required')
  projected.wpAuth = {existingSecret: coordinator.persistence.secrets.name, key: 'proof-work-token'}
  // dogeos-core #1598: the manager holds the coordinator's worker-credential
  // master and mints one credential per run. It is read from the coordinator's
  // own Secret, never from a worker Secret, and no dstack project secret is used.
  projected.workerCredentialMaster = {existingSecret: coordinator.persistence.secrets.name, key: 'prover-worker-token'}
  // Clear a shared-token binding kept from older generated values; the chart
  // refuses both modes at once.
  projected.manager.workerTokenSecret = ''
  const makefile = localPath(root, 'Makefile')
  if (fs.existsSync(makefile)) assertCapacityChartVersions(fs.readFileSync(makefile, 'utf8'), spec, {fleetUpdate})
  // Final values require WP to admit the manager even while the manager waits for the dstack CA.
  const wpFile = localPath(root, contract.components.withdrawalProcessor.valuesFile)
  const wp = readValues(contract.components.withdrawalProcessor.valuesFile)
  if (!wp.networkPolicy?.enabled) throw new Error('Enable WP NetworkPolicy before preparing capacity-manager')
  wp.networkPolicy.allowFrom ??= {}
  wp.networkPolicy.allowFrom.capacityManager = [{podSelector: {matchLabels: {'app.kubernetes.io/name': 'capacity-manager'}}}]
  writeValues(wpFile, wp)
  // Read after the chart checks and the WP binding, before the manager's own files.
  // An empty bundle keeps the public roots and clears a stale CA.
  // The Service URL is the same in every cluster, so the recorded CA must also come from this kube context.
  const sameEndpoint = existing.manager?.dstack?.serverUrl === projected.manager.dstack.serverUrl && recordedKubeContext(root) === specKubernetesTarget(spec).kubeContext
  const recordedCa = keepRecordedCa && sameEndpoint ? existing.manager?.dstack?.caBundle || undefined : undefined
  const ca = privateTls ? dstackClusterCaBundle(spec, dstackName, dstackNamespace, readCa, recordedCa) : {bundle: ''}
  projected.manager.dstack.caBundle = ca.bundle

  // The manager image is a component image: after preparation the operator upgrades it in the values file.
  if (readCapacityDocument(root) && existing.image?.digest) projected.image = existing.image
  const content = mergeBootstrapValues(template, yaml.dump(projected))
  const values = yaml.load(content) as any
  // Fixed, separately named manager: deployment/selector and Secret destination are a shared contract.
  if (values.fullnameOverride !== 'capacity-manager') throw new Error('Keep capacity-manager fullnameOverride at its template name')
  const planFile = localPath(root, CAPACITY_MANAGER_PLAN)
  const fleetIntent = capacityManagerFleets(spec)
  const fleetAction = fleetUpdate ? 'update' : fleetIntent.action
  // The chart's pre-install/pre-upgrade hook checks the backends and creates missing fleets.
  values.initialization = {
    enabled: true, fleetAction, fleets: fleetIntent.configurations,
    image: DSTACK_CONTROLLER_IMAGE, provider: spec.capacityManager!.provider,
    ...(spec.capacityManager!.fallback ? {fallbackProvider: spec.capacityManager!.fallback.provider} : {}),
    privateDns,
  }
  // capacity.yaml is the whole source once it exists: no tuning is carried over from the previous values.
  if (!readCapacityDocument(root)) preserveCapacityTuning(spec, values, existing)
  if (spec.capacityManager?.connection?.mode === 'existing-alb') {
    const binding = read('.scrollsdk/capacity-manager/dstack-targetgroupbinding.json')
    controller.targetGroupBinding = binding.spec
    writeValues(localPath(root, 'values/dstack-controller-production.yaml'), controller)
  }

  writeValues(file, values)
  if (fs.existsSync(makefile)) fs.writeFileSync(makefile, bindMakefileTarget(fs.readFileSync(makefile, 'utf8'), spec))
  // A fleet no longer declared keeps no file here; dstack keeps the fleet itself until it is deleted there.
  const fleetDirectory = localPath(root, '.scrollsdk/capacity-manager/fleets')
  const declared = new Set(fleetIntent.configurations.map(configuration => `${configuration.name}.yaml`))
  if (fs.existsSync(fleetDirectory)) for (const entry of fs.readdirSync(fleetDirectory)) if (entry.endsWith('.yaml') && !declared.has(entry)) fs.rmSync(path.join(fleetDirectory, entry))
  const fleetFiles = fleetIntent.configurations.map(configuration => {
    const relative = `.scrollsdk/capacity-manager/fleets/${configuration.name}.yaml`
    const content = yaml.dump(configuration, {lineWidth: -1, noRefs: true})
    fs.mkdirSync(localPath(root, '.scrollsdk/capacity-manager/fleets'), {recursive: true})
    fs.writeFileSync(localPath(root, relative), content)
    return {path: relative}
  })
  writeJson(planFile, {...specKubernetesTarget(spec), dstack: {auth: controller.auth, deployment: dstackName, namespace: dstackNamespace, serverUrl: projected.manager.dstack.serverUrl}, fleets: {action: fleetAction, files: fleetFiles}, generationId: contract.generationId, namespace: spec.infrastructure.namespace ?? 'default', privateDns, project: projected.manager.dstack.project, proofSecret: coordinator.persistence.secrets.name, ...(spec.capacityManager!.fallback ? {fallbackProvider: spec.capacityManager!.fallback.provider} : {}), provider: spec.capacityManager!.provider, schema: 'scrollsdk/capacity-manager/v1', valuesFile: CAPACITY_MANAGER_VALUES, workerCredentialMaster: projected.workerCredentialMaster})
  return {namespace: spec.infrastructure.namespace ?? 'default', project: projected.manager.dstack.project, valuesFile: file, warning: ca.warning}
}

/**
 * Called inside prep-charts' filesystem transaction, after proof reconciliation. Returns a warning when
 * the private dstack CA is not issued or cannot be read: failing here would roll back the controller
 * values that have to be installed first. A CA already recorded for the same server URL is kept and the
 * rest is regenerated. Without one, only WP is bound and the manager's files are kept. The separate
 * capacity-manager step always reads the CA from the cluster.
 */
export function prepareCapacityManagerIfSelected(root: string, readCa: DstackCaReader = readDstackClusterCa, readContract = validateProofDeploymentContract): string | undefined {
  const intent = localPath(root, '.scrollsdk/intent.json')
  if (!fs.existsSync(intent)) return
  const spec = capacitySpec(root)
  if (!spec.capacityManager) return
  // Initial proof rendering precedes publication. Final rendering must prepare it.
  if (!fs.existsSync(localPath(root, DEFAULT_PROOF_DEPLOYMENT_CONTRACT))) return
  if (!readProofDeploymentContract(root).contract.inputs?.publication) return
  try {
    const {warning} = prepareCapacityManagerInDirectory(root, readContract, readCa, true)
    if (warning) return `capacity-manager values were regenerated: ${warning}`
  } catch (error) {
    if (error instanceof DstackCaPending || error instanceof DstackCaUnavailable) {
      // These values belong to an earlier generation. The chart refuses to install unprepared values.
      const file = localPath(root, CAPACITY_MANAGER_VALUES)
      const values = fs.existsSync(file) ? yaml.load(fs.readFileSync(file, 'utf8')) as any : undefined
      if (values?.prepared) fs.writeFileSync(file, yaml.dump({...values, prepared: false}, {lineWidth: -1, noRefs: true}))
      return `capacity-manager values were not updated and stay unprepared until the dstack CA can be read: ${error.message}`
    }

    throw error
  }
}
