import {keccak256} from 'ethers'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'

import {GENESIS_PREDEPLOYS, L2_MESSAGE_QUEUE_RUNTIME} from '../constants/deployment.js'
import {inspectGenesisForkSchedule} from './native-reth-genesis.js'

// These addresses are hard-coded in Reth and its execution witnesses.
const requiredPredeploys = {
  BLOCK_HASH_HISTORY: '0x0000f90827f1c53a10cb7a02335b175320002935',
  L1_GAS_PRICE_ORACLE: GENESIS_PREDEPLOYS.L1_GAS_PRICE_ORACLE,
  L2_MESSAGE_QUEUE: GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE,
  L2_NATIVE_DOGE_TOKEN: GENESIS_PREDEPLOYS.L2_NATIVE_DOGE_TOKEN,
}

/** Reject unusable genesis output before Bridge funding or proof material generation. */
export function validateGenesisPredeploys(file: string): void {
  let alloc: Record<string, {code?: unknown}>
  try {
    const document = yaml.load(fs.readFileSync(file, 'utf8')) as {scrollConfig?: {alloc?: unknown} | string}
    const genesis = typeof document?.scrollConfig === 'string'
      ? JSON.parse(document.scrollConfig) : document?.scrollConfig
    if (!genesis?.alloc || typeof genesis.alloc !== 'object' || Array.isArray(genesis.alloc)) throw new Error('Invalid alloc')
    alloc = Object.fromEntries(Object.entries(genesis.alloc).map(([address, account]) => [
      address.toLowerCase().replace(/^0x/, ''), account,
    ])) as typeof alloc
  } catch {
    // YAML parser errors can include the input; never echo generated configuration.
    throw new Error('Generated genesis.yaml must contain scrollConfig with a valid genesis alloc')
  }

  for (const [name, address] of Object.entries(requiredPredeploys)) {
    const code = alloc[address.slice(2)]?.code
    if (typeof code !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(code) || /^0x0+$/i.test(code)) {
      throw new Error(`Generated genesis is missing executable ${name} at ${address}. Use the canonical contracts predeploy overrides and regenerate before preparing or funding the Bridge.`)
    }
  }

  const queueCode = alloc[GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE.slice(2)].code as string
  if ((queueCode.length - 2) / 2 !== L2_MESSAGE_QUEUE_RUNTIME.length || keccak256(queueCode.toLowerCase()) !== L2_MESSAGE_QUEUE_RUNTIME.keccak256) {
    throw new Error(`Generated genesis has an unexpected L2_MESSAGE_QUEUE runtime at ${GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE}; current core needs the hash-chain withdrawal queue from scroll-contracts dogeos-v0.3.0-rc.11 or later. Regenerate with the default contracts image or source.`)
  }
}

/**
 * Refuse a generated genesis whose hardfork schedule Core or the CLI would refuse (for example a
 * contracts generator older than rc.12, whose template has no tsukiV2Time), before its block hash
 * is committed into the protocol context. Returns warnings for a scheduled (non-zero) TsukiV2.
 */
export function validateGenesisForkSchedule(config: unknown, source: string): string[] {
  const {errors, warnings} = inspectGenesisForkSchedule(config)
  if (errors.length > 0) throw new Error(`${source} has an unsupported hardfork schedule: ${errors.join('; ')}. Regenerate it with contracts dogeos-v0.3.0-rc.12 or later.`)
  return warnings
}

/** Read genesis.yaml's scrollConfig and apply {@link validateGenesisForkSchedule}. */
export function validateGenesisForkScheduleFile(file: string): string[] {
  let config: unknown
  try {
    const document = yaml.load(fs.readFileSync(file, 'utf8')) as {scrollConfig?: {config?: unknown} | string}
    const genesis = typeof document?.scrollConfig === 'string' ? JSON.parse(document.scrollConfig) : document?.scrollConfig
    config = genesis?.config
  } catch {
    throw new Error('Generated genesis.yaml must contain scrollConfig with a valid genesis config')
  }

  return validateGenesisForkSchedule(config, 'Generated genesis')
}
