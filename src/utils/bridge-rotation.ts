import {opcodes as op, script} from 'bitcoinjs-lib'
import {createHash} from 'node:crypto'

import {assertCompressedSecp256k1PublicKey} from './attestation-signer-descriptor.js'
import {hash160Hex, sameXSlotHashes} from './recovery-slots.js'

/** A parsed bridge script. The recovery branch holds slot hashes only (Core #2051). */
export interface BridgeScript {
  attestation: {keys: string[]; threshold: number}; namespace: string; recovery: {slotHashes: string[]; threshold: number}
  tee: string; timelock: number
}

/** Whether `publicKey` fills a recovery slot of `script`: HASH160 of its compressed form is a slot hash. */
export function recoveryContainsKey(script: BridgeScript, publicKey: string): boolean {
  return script.recovery.slotHashes.includes(hash160Hex(Buffer.from(publicKey, 'hex')))
}

export function bridgeHash(hex: string): string {return `0x${createHash('ripemd160').update(createHash('sha256').update(Buffer.from(hex, 'hex')).digest()).digest('hex')}`}
function integer(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${label} must be an integer between ${min} and ${max}`)
  return value as number
}

export function parseBridgeScript(hex: string): BridgeScript {
  if (!/^(?:[\da-f]{2})+$/.test(hex) || hex.length > 1040) throw new Error('Bridge script must be lowercase hex and at most 520 bytes')
  const chunks = script.decompile(Buffer.from(hex, 'hex'))
  if (!chunks) throw new Error('Invalid bridge script')
  let index = 0
  const take = () => chunks[index++]
  const opcode = (expected: number) => {if (take() !== expected) throw new Error('Unexpected bridge script layout')}
  const data = (size: number) => {const item = take(); if (!(item instanceof Uint8Array) || item.length !== size) throw new Error('Invalid bridge script data'); return Buffer.from(item).toString('hex')}
  const number = () => {const item = take(); if (typeof item === 'number') {if (item === op.OP_0) return 0; if (item >= op.OP_1 && item <= op.OP_16) return item - op.OP_1 + 1; throw new Error('Invalid script number')} if (!item) throw new Error('Missing script number'); return script.number.decode(item, 5, true)}
  const multisig = () => {
    const threshold = number(); const keys: string[] = []
    while (chunks[index] instanceof Uint8Array && (chunks[index] as Uint8Array).length === 33) keys.push(assertCompressedSecp256k1PublicKey(data(33), 'bridge key'))
    if (number() !== keys.length || new Set(keys).size !== keys.length) throw new Error('Invalid bridge multisig key set')
    integer(threshold, 'Multisig threshold', 1, keys.length); opcode(op.OP_CHECKMULTISIGVERIFY)
    return {keys, threshold}
  }

  const namespace = data(20); opcode(op.OP_DROP); opcode(op.OP_IF)
  const attestation = multisig(); const tee = assertCompressedSecp256k1PublicKey(data(33), 'TEE key'); opcode(op.OP_CHECKSIGVERIFY); opcode(op.OP_ELSE)
  const timelock = integer(number(), 'Recovery timelock', 0, 499_999_999); opcode(op.OP_CHECKLOCKTIMEVERIFY); opcode(op.OP_DROP)
  // Hashed recovery: OP_0 OP_TOALTSTACK, then one 13-opcode block per slot, then the slot count check.
  const zero = take(); if (zero !== op.OP_0 && !(zero instanceof Uint8Array && zero.length === 0)) throw new Error('Unexpected bridge script layout'); opcode(op.OP_TOALTSTACK)
  const slotHashes: string[] = []
  while (chunks[index] === op.OP_IF) {
    opcode(op.OP_IF); opcode(op.OP_DUP); opcode(op.OP_SIZE)
    if (number() !== 33) throw new Error('Invalid recovery slot key size')
    opcode(op.OP_EQUALVERIFY); opcode(op.OP_HASH160); slotHashes.push(data(20)); opcode(op.OP_EQUALVERIFY); opcode(op.OP_CHECKSIGVERIFY)
    opcode(op.OP_FROMALTSTACK); opcode(op.OP_1ADD); opcode(op.OP_TOALTSTACK); opcode(op.OP_ENDIF)
  }

  opcode(op.OP_FROMALTSTACK)
  const recovery = {slotHashes, threshold: integer(number(), 'Recovery threshold', 1, slotHashes.length)}
  opcode(op.OP_GREATERTHANOREQUAL); opcode(op.OP_VERIFY); opcode(op.OP_ENDIF); opcode(op.OP_1)
  if (index !== chunks.length || attestation.keys.includes(tee)) throw new Error('Invalid bridge script suffix or TEE role reuse')
  if (new Set(slotHashes).size !== slotHashes.length) throw new Error('Invalid bridge script: duplicate recovery slot')
  for (const key of [...attestation.keys, tee]) if (sameXSlotHashes(key).some(hash => slotHashes.includes(hash))) throw new Error('Invalid bridge script: a recovery slot commits to an attestation or TEE key')
  return {attestation, namespace, recovery, tee, timelock}
}
