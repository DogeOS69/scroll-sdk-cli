const CONTRACT_WRITE_MODE_ENV = 'DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE'

/**
 * Spike caps that Core's fee-oracle live-mode readiness gate requires (Core #1735). From
 * `v0.3.0-beta.10` the service refuses to start with `contract_write_mode = "live"` unless both
 * caps are set, parse as unsigned decimal integers and are greater than zero. Images before
 * beta.10 ignore the base-fee cap, so requiring both is safe for them.
 */
export const FEE_ORACLE_SPIKE_CAP_ENV = [
  'DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__BASE_FEE_SPIKE_CAP_DOGEWEI_DEC',
  'DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__BLOB_FEE_SPIKE_CAP_DOGEWEI_DEC',
] as const

/** Core's live gate also requires `hold`, so a cold start cannot publish a single-sample window. */
export const FEE_ORACLE_FIRST_VALID_ENV = 'DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__FIRST_VALID_ORACLE_VALUES'

/**
 * The fee-oracle env Core sees: the ConfigMap env (envFrom), overridden by the container `env:`
 * list, which Kubernetes applies last.
 */
export function feeOracleValuesEnv(values: unknown): Record<string, unknown> {
  const v = values as {configMaps?: {env?: {data?: Record<string, unknown>}}; env?: unknown} | undefined
  const merged: Record<string, unknown> = {...v?.configMaps?.env?.data}
  if (Array.isArray(v?.env)) {
    for (const entry of v.env as Array<{name?: unknown; value?: unknown}>) {
      if (entry && typeof entry.name === 'string' && entry.value !== undefined) merged[entry.name] = entry.value
    }
  }

  return merged
}

/**
 * Problems that would stop a live fee-oracle at startup, read from its ConfigMap env. Core
 * defaults the write mode to `dry_run`, which needs no caps. The CLI does not choose cap
 * values: they are policy owned by the values template or the operator.
 */
export function feeOracleLiveCapProblems(envData?: Record<string, unknown>): string[] {
  if (String(envData?.[CONTRACT_WRITE_MODE_ENV] ?? '').trim() !== 'live') return []

  const problems: string[] = []
  for (const key of FEE_ORACLE_SPIKE_CAP_ENV) {
    const raw = envData?.[key]
    const value = raw === undefined || raw === null ? '' : String(raw).trim()
    let reason: string | undefined
    if (value === '') reason = 'is not set'
    else if (!/^\d+$/.test(value)) reason = 'is not an unsigned decimal integer'
    else if (BigInt(value) === 0n) reason = 'is 0'
    if (reason) {
      problems.push(`fee-oracle configMaps.env.data.${key} ${reason}; with ${CONTRACT_WRITE_MODE_ENV}=live, fee-oracle v0.3.0-beta.10 and later refuse to start unless both spike caps are non-zero decimal integers (dogewei). Set both caps in values/fee-oracle-production.yaml (see the SDK fee-oracle example), or use dry_run`)
    }
  }

  const firstValid = String(envData?.[FEE_ORACLE_FIRST_VALID_ENV] ?? '').trim()
  if (firstValid !== 'hold') {
    problems.push(`fee-oracle configMaps.env.data.${FEE_ORACLE_FIRST_VALID_ENV} is ${firstValid === '' ? 'not set (Core defaults to update)' : `"${firstValid}"`}; with ${CONTRACT_WRITE_MODE_ENV}=live, fee-oracle refuses to start unless it is hold, so a cold start cannot publish a single-sample window. Set it to hold in values/fee-oracle-production.yaml (see the SDK fee-oracle example), or use dry_run`)
  }

  return problems
}
