/* eslint-disable no-bitwise -- POSIX file flags and permission checks. */
import bitcore from 'bitcore-lib-doge'
import fs from 'node:fs'
import path from 'node:path'

import {groupSlotHash, recoverySlotHash} from './recovery-slots.js'

export type RecoveryNetwork = 'mainnet' | 'regtest' | 'testnet'
const PRIVATE_FILE = 'recovery-key.private.json'
/** The hash card (Core INTERFACES.md section 4): the only thing a holder hands over. */
const HASH_CARD_FILE = 'recovery-slot-hash.json'
/** Written by CLI releases before hashed recovery; its public key was handed over. */
const LEGACY_PUBLIC_FILE = 'recovery-key.public.json'
const PRIVATE_SCHEMA = 'dogeos/recovery-key-private/v1'
const HASH_CARD_KIND = 'recovery-slot-hash'

const networkOf = (network: RecoveryNetwork) => {
  if (network === 'mainnet') return bitcore.Networks.livenet
  if (network === 'testnet') return bitcore.Networks.testnet
  if (network === 'regtest') return bitcore.Networks.regtest
  throw new Error('Select mainnet, testnet or regtest')
}

/** RFC 3339 UTC with seconds precision and a Z suffix, as the shared formats require. */
const timestamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

function hashCard(network: RecoveryNetwork, hash160: string, created: string) {
  return {created, hash160, kind: HASH_CARD_KIND, network, version: 1}
}

/** Public metadata only: never the private key, and never the public key either. */
function result(directory: string, card: ReturnType<typeof hashCard>) {
  return {...card, hash160Grouped: groupSlotHash(card.hash160), hashCardFile: path.join(directory, HASH_CARD_FILE), privateFile: path.join(directory, PRIVATE_FILE)}
}

/** No RPC or deployment configuration is needed. Never return private material or the public key. */
export function createRecoveryKey(output: string, network: RecoveryNetwork) {
  const selectedNetwork = networkOf(network)
  const directory = path.resolve(output)
  try {fs.mkdirSync(directory, {mode: 0o700})} catch {
    throw new Error('Use a new recovery-key directory under an existing private parent. Existing directories are never overwritten; use --action inspect for an existing key.')
  }

  try {
    // bitcore uses Node crypto.randomBytes and rejects invalid secp256k1 scalars.
    const key = new bitcore.PrivateKey(undefined, selectedNetwork)
    const card = hashCard(network, recoverySlotHash(key.toPublicKey().toString()), timestamp(new Date()))
    fs.writeFileSync(path.join(directory, PRIVATE_FILE), JSON.stringify({network, privateKeyWif: key.toWIF(), schema: PRIVATE_SCHEMA}, null, 2) + '\n', {flag: 'wx', mode: 0o600})
    fs.writeFileSync(path.join(directory, HASH_CARD_FILE), JSON.stringify(card, null, 2) + '\n', {flag: 'wx', mode: 0o600})
    return result(directory, card)
  } catch {
    // Preserve any saved private key; a failed second write must not destroy it.
    throw new Error('Could not finish writing the recovery key. Preserve the output directory and any private file; no existing files were overwritten.')
  }
}

function readRecord(file: string, privateFile: boolean): Record<string, unknown> {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096 || (privateFile && (stat.mode & 0o077) !== 0)) throw new Error('Invalid key file')
    return JSON.parse(fs.readFileSync(fd, 'utf8'))
  } finally {fs.closeSync(fd)}
}

/** Verify a saved/backup key and its hash card without rotating it or exposing key material in errors. */
export function inspectRecoveryKey(output: string, network: RecoveryNetwork) {
  const selectedNetwork = networkOf(network)
  const directory = path.resolve(output)
  if (fs.existsSync(path.join(directory, LEGACY_PUBLIC_FILE))) {
    throw new Error(`${LEGACY_PUBLIC_FILE} shows this key was created by an earlier CLI, which handed over its public key. A hashed-recovery Bridge (Core v0.3.0-beta.11 and later) needs a key whose public key was never shared: create a new key in a new directory and hand over its hash card.`)
  }

  try {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('Invalid private directory')
    const saved = readRecord(path.join(directory, PRIVATE_FILE), true)
    if (saved.schema !== PRIVATE_SCHEMA || saved.network !== network || typeof saved.privateKeyWif !== 'string') throw new Error('Invalid key record')
    const key = bitcore.PrivateKey.fromWIF(saved.privateKeyWif)
    const publicKey = key.toPublicKey().toString()
    if (!/^(02|03)[\da-f]{64}$/.test(publicKey) || new bitcore.PrivateKey(key.toString(), selectedNetwork).toWIF() !== saved.privateKeyWif) throw new Error('Invalid key network or format')
    const shared = readRecord(path.join(directory, HASH_CARD_FILE), false)
    if (shared.version !== 1 || shared.kind !== HASH_CARD_KIND || shared.network !== network || shared.hash160 !== recoverySlotHash(publicKey)
      || typeof shared.created !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(shared.created)) throw new Error('Hash card mismatch')
    return result(directory, hashCard(network, shared.hash160 as string, shared.created))
  } catch {
    throw new Error('Cannot verify recovery key: check the private file and the hash card, the selected network, directory permissions (0700), and private-file permissions (0600). Symlinks are not accepted. Key material omitted.')
  }
}
