import type {EthereumDaConfig, EthereumDaFeeSpikeTier} from '../types/deployment-spec.js'

/** Shared submitter settings carried by DeploymentSpec and doge-config. */
export interface EthereumDaRuntimeConfig {
  confirmationDepth?: number | string
  confirmerPollIntervalMs?: number | string
  fetchLimit?: number | string
  finalizationDepth?: number | string
  l2Confirmations?: number | string
  l2RpcUrl?: string
  lifecycleDbPath?: string
  maxBlobBaseFeeWei?: string
  maxFeePerGasWei?: string
  minPriorityFeeWei?: string
  submitterDbPath?: string
}

/**
 * Core beta.9 renamed `batch.cutover.state_root` to `endpoint_block_hash` and rejects the old
 * key. The value changed meaning too, so a stale state root is never copied across.
 */
export const RETIRED_CUTOVER_STATE_ROOT_MESSAGE = 'was replaced by ethereumDa.batch.cutover.endpointBlockHash (dogeos-core v0.3.0-beta.9). '
  + 'Set endpointBlockHash to the block hash of the last L2 block in batch lastBatchIndex, not that block\'s state root, and remove stateRoot'

/** eth-da-submitter env keys current Core no longer accepts; values files are scrubbed of them. */
export const ETH_DA_SUBMITTER_RETIRED_ENV = [
  'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__ETH_CHAIN_ID',
  'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__L2_CHAIN_ID',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_BATCH_HASH',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_STATE_ROOT',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_WITHDRAW_ROOT',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_NEXT_WITHDRAW_INDEX',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_NEXT_RELAYED_DEPOSIT_INDEX',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_RELAYED_DEPOSIT_QUEUE_HASH',
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__MIN_CODEC_VERSION',
  // Core beta.9 renamed batch.cutover.state_root to endpoint_block_hash and rejects
  // the old key. The value changed meaning, so it is removed, not carried over.
  'DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__STATE_ROOT',
] as const

/**
 * A cutover is all or nothing in Core: once any `batch.cutover` key is present, `endpoint_block_hash`
 * is required. A values file that sets the other `CUTOVER__*` keys by hand, with the retired
 * `STATE_ROOT` now removed, would otherwise start a submitter that fails on a missing field.
 */
export function ethDaCutoverEnvProblems(productionYaml: any): string[] {
  // The ConfigMap env, overridden by the container env list, which Kubernetes applies last.
  const data: Record<string, unknown> = {...productionYaml?.configMaps?.env?.data}
  if (Array.isArray(productionYaml?.env)) {
    for (const entry of productionYaml.env) if (entry && typeof entry.name === 'string' && entry.value !== undefined) data[entry.name] = entry.value
  }

  const prefix = 'DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__'
  const endpoint = `${prefix}ENDPOINT_BLOCK_HASH`
  const set = (key: string) => data[key] !== undefined && data[key] !== null && String(data[key]).trim() !== ''
  const present = Object.keys(data).filter(key => key.startsWith(prefix) && set(key))
  if (present.length === 0 || set(endpoint)) return []
  return [`eth-da-submitter values set ${present.join(', ')} but not ${endpoint}. Core requires it for a cutover (it replaced the retired CUTOVER__STATE_ROOT): set it to the block hash of the last L2 block in the last batch, preferably through ethereumDa.batch.cutover.endpointBlockHash, or remove the cutover keys for a genesis deployment.`]
}

export const ETHEREUM_DA_RUNTIME_FIELDS = [
  'confirmationDepth', 'confirmerPollIntervalMs', 'fetchLimit', 'finalizationDepth',
  'l2Confirmations', 'l2RpcUrl', 'lifecycleDbPath', 'maxBlobBaseFeeWei',
  'maxFeePerGasWei', 'minPriorityFeeWei', 'submitterDbPath',
] as const satisfies readonly (keyof EthereumDaRuntimeConfig)[]

/** Emit only explicit intent; an absent field must not reset existing values. */
export function ethereumDaRuntimeEnv(config: EthereumDaRuntimeConfig): Record<string, string> {
  const fields = {
    confirmationDepth: 'ETHEREUM__CONFIRMATION_DEPTH',
    confirmerPollIntervalMs: 'ETHEREUM__CONFIRMER_POLL_INTERVAL_MS',
    fetchLimit: 'L2__FETCH_LIMIT',
    finalizationDepth: 'ETHEREUM__FINALIZATION_DEPTH',
    l2Confirmations: 'L2__CONFIRMATIONS',
    l2RpcUrl: 'L2__RPC_URL',
    lifecycleDbPath: 'STORE__LIFECYCLE_DB_PATH',
    maxBlobBaseFeeWei: 'ETHEREUM__MAX_BLOB_BASE_FEE_WEI',
    maxFeePerGasWei: 'ETHEREUM__MAX_FEE_PER_GAS_WEI',
    minPriorityFeeWei: 'ETHEREUM__MIN_PRIORITY_FEE_WEI',
    submitterDbPath: 'STORE__SUBMITTER_DB_PATH',
  } as const
  const env: Record<string, string> = {}
  for (const key of ETHEREUM_DA_RUNTIME_FIELDS) {
    const value = config[key]
    if (value !== undefined) env[`DOGEOS_ETH_DA_SUBMITTER_${fields[key]}`] = String(value)
  }

  if (config.submitterDbPath !== undefined && config.lifecycleDbPath === undefined) {
    env.DOGEOS_ETH_DA_SUBMITTER_STORE__LIFECYCLE_DB_PATH = config.submitterDbPath
  }

  return env
}

/** Fixed mainnet policy, shared by spec validation and legacy chart preparation. */
export function ethereumDaMainnetPolicyErrors(
  chain: EthereumDaConfig['chain'],
  runtime: EthereumDaRuntimeConfig = {},
  maxPendingBlobTxs?: number | string,
): Array<{message: string; path: string}> {
  if (chain !== 'mainnet') return []
  return ([
    ['publish.maxPendingBlobTxs', maxPendingBlobTxs, 10],
    ['confirmationDepth', runtime.confirmationDepth, 8],
    ['finalizationDepth', runtime.finalizationDepth, 8],
  ] as const).flatMap(([field, value, required]) => value === undefined || value === required || value === String(required)
    ? [] : [{message: `ethereumDa.${field} must be ${required} when ethereumDa.chain is mainnet`, path: `ethereumDa.${field}`}])
}

/** Omitted mainnet fields are filled; explicit conflicts must never be overwritten. */
export function resolveEthereumDaSubmitterPolicy(
  chain: EthereumDaConfig['chain'],
  runtime: EthereumDaRuntimeConfig = {},
  maxPendingBlobTxs?: number | string,
): {maxPendingBlobTxs: number | string | undefined; runtime: EthereumDaRuntimeConfig} {
  const errors = ethereumDaMainnetPolicyErrors(chain, runtime, maxPendingBlobTxs)
  if (errors.length > 0) throw new Error(errors.map(error => error.message).join('; '))
  return {
    maxPendingBlobTxs: maxPendingBlobTxs ?? (chain === undefined ? undefined : 10),
    runtime: chain === 'mainnet' ? {...runtime, confirmationDepth: 8, finalizationDepth: 8} : runtime,
  }
}

/** Default hard fee caps for generated eth-da-submitter values: 1000 gwei for both (dogeos-core #1736). */
export const ETHEREUM_DA_DEFAULT_MAX_FEE_WEI = '1000000000000'

/** Longest max_wait of the submitter's default tiers (10x for 6 h); scroll-monitor ships the same value. */
export const ETHEREUM_DA_DEFAULT_FEE_SPIKE_MAX_WAIT_SECONDS = 21_600

/**
 * Parses a submitter duration the way eth_da_submitter does (`parse_duration_field`): one integer
 * with an optional `ms`, `s`, `m` or `h` suffix; no suffix means seconds. The integer must fit
 * the submitter's u64. Returns seconds.
 */
export function parseEthereumDaDurationSeconds(value: string): number | undefined {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value.trim())
  if (!match || BigInt(match[1]) > 18_446_744_073_709_551_615n) return undefined
  const amount = Number(match[1])
  const unit = match[2] ?? 's'
  return amount * ({h: 3600, m: 60, ms: 0.001, s: 1} as const)[unit as 'h' | 'm' | 'ms' | 's']
}

/** Renders tiers in the TOML inline form the submitter reads from `PUBLISH__FEE_SPIKE_TIERS`. */
export function renderEthereumDaFeeSpikeTiers(tiers: readonly EthereumDaFeeSpikeTier[]): string {
  return `[${tiers.map(tier => `{min_ratio=${tier.minRatio},max_wait=${JSON.stringify(tier.maxWait)}}`).join(',')}]`
}

/**
 * Mirrors the submitter's start-up checks: each tier has min_ratio >= 2 and a positive max_wait
 * in the submitter's duration form, min_ratio rises from tier to tier and max_wait never shortens.
 */
export function validateEthereumDaFeeSpikeTiers(
  tiers: unknown,
  pushError: (path: string, message: string) => void,
): void {
  const path = 'ethereumDa.publish.feeSpikeTiers'
  if (tiers === undefined) return
  if (!Array.isArray(tiers)) {
    pushError(path, `${path} must be a list of {minRatio, maxWait} entries ([] turns the wait off)`)
    return
  }

  let previousRatio: number | undefined
  let previousWait: number | undefined
  for (const [index, tier] of tiers.entries()) {
    const entryPath = `${path}[${index}]`
    const minRatio = (tier as Partial<EthereumDaFeeSpikeTier> | null)?.minRatio
    const maxWait = (tier as Partial<EthereumDaFeeSpikeTier> | null)?.maxWait
    if (typeof minRatio !== 'number' || !Number.isSafeInteger(minRatio) || minRatio < 2) {
      pushError(`${entryPath}.minRatio`, `${entryPath}.minRatio must be an integer of at least 2`)
    } else if (previousRatio !== undefined && minRatio <= previousRatio) {
      pushError(`${entryPath}.minRatio`, `${path} must rise in minRatio from one tier to the next`)
    }

    const waitSeconds = typeof maxWait === 'string' ? parseEthereumDaDurationSeconds(maxWait) : undefined
    if (waitSeconds === undefined || waitSeconds <= 0) {
      pushError(`${entryPath}.maxWait`, `${entryPath}.maxWait must be a quoted duration: a positive integer with an optional ms, s, m or h suffix, such as "2h"`)
    } else if (previousWait !== undefined && waitSeconds < previousWait) {
      pushError(`${entryPath}.maxWait`, `${path} must not shorten maxWait from one tier to the next`)
    }

    if (typeof minRatio === 'number') previousRatio = minRatio
    if (waitSeconds !== undefined) previousWait = waitSeconds
  }
}
