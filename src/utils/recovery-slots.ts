import {createHash} from 'node:crypto'

import {normalizeCompressedSecp256k1PublicKey} from './secp256k1-public-key.js'

/**
 * Hashed recovery (Core #2051, v0.3.0-beta.11). The bridge script's recovery
 * branch commits to `R` slots, each the HASH160 of one holder's compressed
 * public key. Holders hand over only that hash (their hash card); recovery
 * public keys are never configured. These checks mirror Core's
 * `bridge_script_utils::{parse_recovery_slot_hash, RecoveryCommitment}`,
 * `BridgeScriptV2Policy::new` and the mainnet genesis floors, so the CLI
 * refuses what Core would refuse before any funding is requested.
 */

/** Largest `N + R` Core admits: attestation keys plus recovery slots. */
export const MAX_HASHED_RECOVERY_COHORT_KEYS = 13
/** Core `MAINNET_MIN_RECOVERY_SLOTS` and `MAINNET_MIN_RECOVERY_THRESHOLD`. */
export const MAINNET_MIN_RECOVERY_SLOTS = 3
export const MAINNET_MIN_RECOVERY_THRESHOLD = 2
/** Dogecoin Core's standard relay limit on a scriptSig. */
const MAX_STANDARD_SCRIPT_SIG_SIZE = 1650
/** A selected slot's signature (at most 73 bytes with its push) and key push (34 bytes). */
const MAX_RECOVERY_SLOT_GROUP_BYTES = 107

export const RECOVERY_SLOT_HASH_PATTERN = /^[\da-f]{40}$/

export function hash160Hex(bytes: Buffer): string {
  return createHash('ripemd160').update(createHash('sha256').update(bytes).digest()).digest('hex')
}

/** HASH160 of the compressed SEC1 encoding of `publicKey`: the value a recovery slot commits to. */
export function recoverySlotHash(publicKey: string): string {
  return hash160Hex(Buffer.from(normalizeCompressedSecp256k1PublicKey(publicKey, 'recovery public key'), 'hex'))
}

/** The slot hashes of a key and of its negation (same x, other parity byte): one secret signs for both. */
export function sameXSlotHashes(publicKey: string): [string, string] {
  const key = Buffer.from(normalizeCompressedSecp256k1PublicKey(publicKey, 'public key'), 'hex')
  const negation = Buffer.from(key)
  negation[0] = negation[0] === 0x02 ? 0x03 : 0x02
  return [hash160Hex(key), hash160Hex(negation)]
}

/** Five groups of eight hex characters, as the device and the portal show a slot hash. */
export function groupSlotHash(hash: string): string {
  return hash.match(/.{8}/g)!.join(' ')
}

/**
 * Parse a slot hash as operators configure it: exactly 40 lowercase hex characters.
 * A key-shaped value is refused by name, so a pasted public key is never taken for a hash.
 */
export function parseRecoverySlotHash(value: unknown, label: string): string {
  if (typeof value === 'string' && /^(?:0x)?(?:[\dA-Fa-f]{66}|[\dA-Fa-f]{130})$/.test(value)) {
    throw new Error(`${label} looks like a public key; use the HASH160 slot hash from the holder's hash card (recovery public keys are never configured)`)
  }

  if (typeof value !== 'string' || !RECOVERY_SLOT_HASH_PATTERN.test(value)) throw new Error(`${label} must be 40 lowercase hex characters (a HASH160 slot hash from the holder's hash card)`)
  return value
}

/** Script number byte length of a non-negative height, as a minimal push encodes it. */
function scriptNumberBytes(value: number): number {
  let bytes = 0
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes++
  // A set sign bit in the top byte needs one more byte.
  return value > 0 && Math.floor(value / 256 ** (bytes - 1)) >= 0x80 ? bytes + 1 : bytes
}

/** Core's redeem script size: `72 + <height push> + 34 (N + R)`. */
export function bridgeRedeemScriptBytes(attestationKeys: number, recoverySlots: number, timelock: number): number {
  const heightPush = timelock <= 16 ? 1 : 1 + scriptNumberBytes(timelock)
  return 72 + heightPush + 34 * (attestationKeys + recoverySlots)
}

/** Core `recovery_script_sig_bound`: the largest recovery scriptSig when exactly `Mr` slots sign. */
export function recoveryScriptSigBound(redeemBytes: number, slots: number, threshold: number): number {
  const pushOverhead = redeemBytes <= 75 ? 1 : redeemBytes <= 255 ? 2 : 3
  return redeemBytes + pushOverhead + 1 + slots + MAX_RECOVERY_SLOT_GROUP_BYTES * threshold
}

export interface RecoveryCommitmentInput {
  /** Attestation public keys of the script (any SEC1 encoding). */
  attestation?: string[]
  network: string
  slotHashes: unknown
  /** TEE public key of the script, when known. */
  tee?: string
  threshold: unknown
  timelock?: number
}

/**
 * Every reason Core would refuse this recovery commitment at genesis, as messages.
 * Keys that are not valid points are left to the checks that own them.
 */
export function recoveryCommitmentProblems(input: RecoveryCommitmentInput, label = 'bridge.recovery'): string[] {
  const problems: string[] = []
  if (!Array.isArray(input.slotHashes) || input.slotHashes.length === 0) return [`${label}.slotHashes must list the holders' slot hashes in slot order`]
  const hashes: string[] = []
  for (const [index, value] of input.slotHashes.entries()) {
    try {hashes.push(parseRecoverySlotHash(value, `${label}.slotHashes[${index}]`))} catch (error) {problems.push((error as Error).message)}
  }

  if (problems.length > 0) return problems
  for (const [index, hash] of hashes.entries()) {
    const first = hashes.indexOf(hash)
    if (first !== index) problems.push(`${label}.slotHashes: slots ${first + 1} and ${index + 1} commit to the same hash`)
  }

  const slots = hashes.length
  const {threshold} = input
  if (!Number.isSafeInteger(threshold) || (threshold as number) < 1 || (threshold as number) > slots) problems.push(`${label}.threshold must be between 1 and the ${slots} recovery slots`)
  else if (input.network === 'mainnet' && (slots < MAINNET_MIN_RECOVERY_SLOTS || (threshold as number) < MAINNET_MIN_RECOVERY_THRESHOLD)) {
    problems.push(`${label}: a mainnet Bridge needs at least ${MAINNET_MIN_RECOVERY_SLOTS} recovery slots and a threshold of at least ${MAINNET_MIN_RECOVERY_THRESHOLD} (Core refuses ${threshold} of ${slots})`)
  }

  const attestation = input.attestation ?? []
  if (attestation.length + slots > MAX_HASHED_RECOVERY_COHORT_KEYS) {
    problems.push(`${label}: ${attestation.length} attestation keys plus ${slots} recovery slots exceed Core's limit of ${MAX_HASHED_RECOVERY_COHORT_KEYS}`)
  } else if (Number.isSafeInteger(threshold) && input.timelock !== undefined && Number.isSafeInteger(input.timelock) && input.timelock > 0) {
    const bound = recoveryScriptSigBound(bridgeRedeemScriptBytes(attestation.length, slots, input.timelock), slots, threshold as number)
    if (bound > MAX_STANDARD_SCRIPT_SIG_SIZE) problems.push(`${label}: a recovery spend by ${threshold} of ${slots} slots could need a ${bound}-byte scriptSig, above the ${MAX_STANDARD_SCRIPT_SIG_SIZE}-byte relay limit; lower the threshold or the number of keys`)
  }

  const roles: [string, string][] = [...attestation.map((key): [string, string] => [key, 'attestation']), ...(input.tee ? [[input.tee, 'TEE'] as [string, string]] : [])]
  for (const [key, role] of roles) {
    let forms: [string, string]
    try {forms = sameXSlotHashes(key)} catch {continue}
    for (const [index, hash] of hashes.entries()) {
      if (forms[0] === hash) problems.push(`${label}.slotHashes[${index}] is the hash of ${role} key ${key}; a recovery holder must have a key of their own`)
      else if (forms[1] === hash) problems.push(`${label}.slotHashes[${index}] is the hash of the negation of ${role} key ${key}, which the same secret signs for`)
    }
  }

  return problems
}

export function assertRecoveryCommitment(input: RecoveryCommitmentInput, label?: string): string[] {
  const problems = recoveryCommitmentProblems(input, label)
  if (problems.length > 0) throw new Error(problems.join('; '))
  return input.slotHashes as string[]
}
