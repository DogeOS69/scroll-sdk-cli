/**
 * Drop the retired buffer flag from `scroll`, in place. Every DogeOS Reth release
 * treats an absent flag as disabled, and releases with a strict chainspec schema
 * reject the field. Throws for any value other than `false` rather than discard it.
 */
export function dropRetiredL1DataFeeBufferCheck(scroll: {l1DataFeeBufferCheck?: unknown}): void {
  const flag = scroll.l1DataFeeBufferCheck
  if (flag !== undefined && flag !== false) throw new Error('config.scroll.l1DataFeeBufferCheck is retired in DogeOS Reth; refusing to discard an enabled or invalid setting')
  delete scroll.l1DataFeeBufferCheck
}

/** Drop disabled legacy metadata that native DogeOS Reth no longer accepts. */
export function normalizeNativeRethGenesis<T extends {config?: {scroll?: {l1DataFeeBufferCheck?: unknown}; systemContract?: unknown}}>(source: T): T {
  const genesis = structuredClone(source)
  const {config} = genesis
  if (config?.systemContract !== undefined || !config?.scroll) return genesis
  dropRetiredL1DataFeeBufferCheck(config.scroll)
  return genesis
}

/** Core `dogeos_genesis` modeled hardfork schedule, in activation order, with accepted aliases (lowercase). */
const MODELED_FORK_TIMES = [
  {aliases: ['euclidv2time'], name: 'euclidV2Time'},
  {aliases: ['feynmantime'], name: 'feynmanTime'},
  {aliases: ['galileotime'], name: 'galileoTime'},
  {aliases: ['galileov2time', 'galdogeos', 'galdogeostime'], name: 'galileoV2Time'},
  {aliases: ['tsukitime'], name: 'tsukiTime'},
  {aliases: ['tsukiv2time'], name: 'tsukiV2Time'},
] as const
const MODELED_FORK_MARKERS = ['euclidv2', 'feynman', 'galileo', 'galdogeos', 'tsuki']

function forkTime(value: unknown): bigint | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined
  if (typeof value !== 'string') return undefined
  if (/^0x[\da-f]+$/i.test(value)) return BigInt(value)
  return /^\d+$/.test(value) ? BigInt(value) : undefined
}

/**
 * Check the L2 genesis hardfork schedule as Core beta.10 parses it (`dogeos_genesis`): a
 * key that names a modeled fork but is not a known spelling is refused (this covers the
 * retired `tsukiFeeParamsTime`), each fork needs its predecessor and must not activate
 * before it, and `tsukiTime` needs `tsukiV2Time`. The DA submitter, proof coordinator and
 * materializer refuse such a genesis at startup. TsukiV2 batches use codec v12, so the CLI
 * also requires `tsukiV2Time`. A fresh deployment activates every fork at 0; a later
 * `tsukiV2Time` is only a scheduled upgrade, so it is reported as a warning.
 */
export function inspectGenesisForkSchedule(config?: unknown): {errors: string[]; warnings: string[]} {
  const errors: string[] = []
  const warnings: string[] = []
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {errors: ['L2 genesis has no config object'], warnings}

  const times = new Map<string, bigint>()
  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    const fork = MODELED_FORK_TIMES.find(entry => (entry.aliases as readonly string[]).includes(lower))
    if (!fork) {
      if (MODELED_FORK_MARKERS.some(marker => lower.includes(marker))) {
        errors.push(key === 'tsukiFeeParamsTime'
          ? 'L2 genesis config.tsukiFeeParamsTime is retired (TsukiV2 replaced it); remove it and set config.tsukiV2Time'
          : `L2 genesis config.${key} names a DogeOS hardfork but is not a supported key; Core refuses it`)
      }

      continue
    }

    const parsed = forkTime(value)
    if (parsed === undefined) {
      errors.push(`L2 genesis config.${key} must be a non-negative integer timestamp`)
      continue
    }

    const previous = times.get(fork.name)
    if (previous !== undefined && previous !== parsed) errors.push(`L2 genesis config sets ${fork.name} twice with different values`)
    times.set(fork.name, parsed)
  }

  for (let index = 1; index < MODELED_FORK_TIMES.length; index++) {
    const earlier = MODELED_FORK_TIMES[index - 1].name
    const later = MODELED_FORK_TIMES[index].name
    const earlierTime = times.get(earlier)
    const laterTime = times.get(later)
    if (laterTime === undefined) continue
    if (earlierTime === undefined) errors.push(`L2 genesis config sets ${later} without ${earlier}`)
    else if (earlierTime > laterTime) errors.push(`L2 genesis config.${later} (${laterTime}) is earlier than ${earlier} (${earlierTime})`)
  }

  const tsukiV2 = times.get('tsukiV2Time')
  if (tsukiV2 === undefined) {
    errors.push(times.has('tsukiTime')
      ? 'L2 genesis config.tsukiV2Time is missing; Core v0.3.0-beta.10 refuses a genesis that sets tsukiTime without it. For a new chain, regenerate the genesis with a contracts release whose template sets "tsukiV2Time": 0 (dogeos-v0.3.0-rc.12 or later); for a running chain, do not regenerate it: add tsukiV2Time to the existing values/genesis.yaml set to a future activation timestamp after the current head, coordinated with the rollup-node and Core rollout (never 0 on a chain that has produced blocks), then rerun bridge-init 1-prepare and prep-charts'
      : 'L2 genesis config.tsukiV2Time is missing; the CLI requires it because Core v0.3.0-beta.10 admits only codec v12 (TsukiV2) batches to proving. For a new chain, regenerate the genesis with a contracts release whose template sets "tsukiV2Time": 0 (dogeos-v0.3.0-rc.12 or later); for a running chain, do not regenerate it: add tsukiTime and tsukiV2Time to the existing values/genesis.yaml, set to future activation timestamps after the current head and coordinated with the rollup-node and Core rollout (never 0 on a chain that has produced blocks), then rerun bridge-init 1-prepare and prep-charts')
  } else if (tsukiV2 !== 0n) {
    warnings.push(`L2 genesis config.tsukiV2Time is ${tsukiV2}, not 0. A fresh deployment activates TsukiV2 at genesis; a later time is only for a scheduled upgrade of an existing chain, and blocks before it are not proof-admitted`)
  }

  return {errors, warnings}
}
