/* eslint-disable @typescript-eslint/no-explicit-any -- Dynamic export mutations and Helm fixtures. */
import {address, opcodes as op, script} from 'bitcoinjs-lib'
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {createECDH, createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {RotateKeyIntent, RotateKeyIntentStatus, RotationCluster} from '../../src/utils/rotation-cluster.js'

import {type BridgeScript, bridgeHash, parseBridgeScript} from '../../src/utils/bridge-rotation.js'
import {type RotateKeyStatus, type RotationExport, assertDeploymentIdentity, assertPredecessor, assertRoleSeparation, assertTransportKeys, parseLivenessOutpoint, validateRotationExport} from '../../src/utils/rotation-export.js'
import {BRIDGE_FUNDING_MARKER_HEX, assertIntentMatches, existingIntentReport, mergeRotationSigners, onlineCheck, registerRotation, sendRotation} from '../../src/utils/rotation-operations.js'
import {WP_VALUES_FILE, parseLastPolls} from '../../src/utils/tso-signer-polls.js'

// The governance portal's export goldens (dogeos-gov-portal #125, vectors/rotation-export/), with a
// shape-only transport_mldsa_pubkey per signer that the portal does not export yet (dogeos-core #2018).
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../fixtures/rotation-export', name), 'utf8'))
const GOLDEN = fixture('mainnet-example.json')
const EXACT_CUTOFF = fixture('mainnet-example-exact-cutoff.json')
const golden = (): any => structuredClone(GOLDEN)
const key = () => {const ec = createECDH('secp256k1'); ec.generateKeys(); return ec.getPublicKey('hex', 'compressed')}


function status(rotation: RotationExport, change: Partial<RotateKeyStatus> = {}): RotateKeyStatus {
  return {
    active_intent: null, current_attestation: {pubkeys: rotation.current.signers.map(s => s.public_key), threshold: rotation.current.threshold}, current_key_hash: rotation.current.key_hash,
    deprecating: null, min_grace_blocks: 10, network: 'mainnet', next_wf_tx_number: 40, protocol_instance_id: rotation.protocol_instance_id, registered_signer_pubkeys: [], ...change,
  }
}

const entry = (signer: {public_key: string; transport_mldsa_pubkey?: string; transport_pubkey: string}) => ({delivery: 'pull', network: 'mainnet', publicKeyOverride: signer.public_key, roles: ['Attestation'], signatureMode: 'ecdsa', transportMldsaPubkey: signer.transport_mldsa_pubkey, transportPubkey: signer.transport_pubkey})
const metrics = (entries: [string, number][]) => ['# HELP tso_core_signer_last_poll_timestamp_seconds x', '# TYPE tso_core_signer_last_poll_timestamp_seconds gauge',
  ...entries.map(([pubkey, at]) => `tso_core_signer_last_poll_timestamp_seconds{signer_pubkey="${pubkey}"} ${at}`), 'tso_core_other_metric 1'].join('\n')

describe('bridge rotation export validation', () => {
  it('accepts the goldens, bare and exact-cutoff', () => {
    const rotation = validateRotationExport(golden())
    expect(rotation.wp_rotate_key_request.idempotency_key).to.equal(`${GOLDEN.protocol_instance_id.slice(2)}-DGP-0012-rev2`)
    expect(rotation.deposit_cutoff_height).to.equal(null)
    const exact = validateRotationExport(EXACT_CUTOFF)
    expect(exact.allowlist_entry).to.equal(`${GOLDEN.target.key_hash}:5501234`)
    expect(exact.deposit_cutoff_height).to.equal(5_501_234)
    expect(exact.wp_rotate_key_request).not.to.have.property('deposit_cutoff_height')
  })

  it('checks an exact entry against deposit_cutoff_height, as the signer does', () => {
    const mismatch = structuredClone(EXACT_CUTOFF)
    mismatch.allowlist_entry = `${GOLDEN.target.key_hash}:5501235`
    expect(() => validateRotationExport(mismatch)).to.throw('differs from deposit_cutoff_height 5501234')
    // The old WF-count grace pin no longer names the cutoff.
    const gracePin = golden()
    gracePin.allowlist_entry = `${GOLDEN.target.key_hash}:20160`
    expect(() => validateRotationExport(gracePin)).to.throw('deposit_cutoff_height is unset')
    // A bare entry may carry the bound height without pinning it.
    const bare = structuredClone(EXACT_CUTOFF)
    bare.allowlist_entry = GOLDEN.target.key_hash
    expect(validateRotationExport(bare).deposit_cutoff_height).to.equal(5_501_234)
    for (const height of [-1, 1.5, '5501234', 2 ** 32]) {
      const bad = structuredClone(EXACT_CUTOFF)
      bad.deposit_cutoff_height = height
      expect(() => validateRotationExport(bad)).to.throw('deposit_cutoff_height must be null or a Dogecoin block height')
    }

    const leadingZero = structuredClone(EXACT_CUTOFF)
    leadingZero.allowlist_entry = `${GOLDEN.target.key_hash}:05501234`
    expect(() => validateRotationExport(leadingZero)).to.throw('allowlist_entry')
  })

  it('accepts the grace and cutoff bounds and refuses just past them', () => {
    for (const grace of [1, 260_000]) {
      const value = golden()
      value.grace_blocks = grace
      value.wp_rotate_key_request.grace_blocks = grace
      expect(validateRotationExport(value).grace_blocks).to.equal(grace)
    }

    for (const height of [0, 4_294_967_295]) {
      const value = structuredClone(EXACT_CUTOFF)
      value.deposit_cutoff_height = height
      value.allowlist_entry = `${GOLDEN.target.key_hash}:${height}`
      expect(validateRotationExport(value).deposit_cutoff_height).to.equal(height)
    }

    const tooHigh = structuredClone(EXACT_CUTOFF)
    tooHigh.deposit_cutoff_height = 4_294_967_296
    tooHigh.allowlist_entry = `${GOLDEN.target.key_hash}:4294967296`
    expect(() => validateRotationExport(tooHigh)).to.throw('deposit_cutoff_height')
    const elevenDigits = structuredClone(EXACT_CUTOFF)
    elevenDigits.allowlist_entry = `${GOLDEN.target.key_hash}:10000000000`
    expect(() => validateRotationExport(elevenDigits)).to.throw('allowlist_entry')
  })

  const mutations: [string, (value: any) => void, string][] = [
    ['schema', v => {v.schema = 'dogeos/rotation-export/v2'}, 'schema'],
    ['network', v => {v.network = 'dogecoin'}, 'network'],
    ['protocol id', v => {v.protocol_instance_id = v.protocol_instance_id.slice(2)}, 'protocol_instance_id'],
    ['current key hash', v => {v.current.key_hash = v.target.key_hash}, 'HASH160'],
    ['target script', v => {v.target.redeem_script_hex = v.current.redeem_script_hex}, 'HASH160'],
    ['target signer order', v => {v.target.signers.reverse()}, 'attestation keys'],
    ['target signer missing', v => {v.target.signers.pop()}, 'attestation keys'],
    ['threshold', v => {v.target.threshold = 2}, 'threshold'],
    ['transport encoding', v => {v.target.signers[0].transport_pubkey = `04${'11'.repeat(32)}`}, 'transport key'],
    ['transport key off the curve', v => {v.target.signers[0].transport_pubkey = `03${'03'.repeat(32)}`}, 'not a valid secp256k1 point'],
    ['transport key equal to its public key', v => {v.target.signers[1].transport_pubkey = v.target.signers[1].public_key}, "is a signer's public key"],
    ['transport key equal to another signer public key', v => {v.target.signers[1].transport_pubkey = v.current.signers[0].public_key}, "is a signer's public key"],
    ['transport key shared by two public keys', v => {v.target.signers[0].transport_pubkey = v.current.signers[0].transport_pubkey}, 'same transport key'],
    ['ML-DSA transport key length', v => {v.target.signers[0].transport_mldsa_pubkey = v.target.signers[0].transport_mldsa_pubkey.slice(2)}, 'ML-DSA-65 transport key'],
    ['ML-DSA transport key encoding', v => {v.target.signers[0].transport_mldsa_pubkey = `zz${v.target.signers[0].transport_mldsa_pubkey.slice(2)}`}, 'ML-DSA-65 transport key'],
    ['ML-DSA transport key shared by two public keys', v => {v.target.signers[0].transport_mldsa_pubkey = v.current.signers[0].transport_mldsa_pubkey}, 'same ML-DSA-65 transport key'],
    ['p2sh address', v => {v.target.p2sh_address = GOLDEN.bridge_json.p2sh_address.replace('A', 'B')}, 'p2sh_address'],
    ['grace null with a stated request grace', v => {v.grace_blocks = null}, 'grace_blocks'],
    ['request grace null with a stated grace', v => {v.wp_rotate_key_request.grace_blocks = null}, 'grace_blocks'],
    ['grace over ceiling', v => {v.grace_blocks = 260_001; v.wp_rotate_key_request.grace_blocks = 260_001}, 'grace_blocks'],
    ['allowlist for another hash', v => {v.allowlist_entry = v.current.key_hash}, 'allowlist_entry'],
    ['allowlist pin without a cutoff height', v => {v.allowlist_entry = `${v.target.key_hash}:20161`}, 'allowlist_entry'],
    ['0x idempotency key', v => {v.wp_rotate_key_request.idempotency_key = `0x${v.wp_rotate_key_request.idempotency_key}`}, 'idempotency_key'],
    ['request hash', v => {v.wp_rotate_key_request.new_key_hash = v.current.key_hash}, 'new_key_hash'],
    ['request script', v => {v.wp_rotate_key_request.new_bridge_redeem_script_hex = v.current.redeem_script_hex}, 'script'],
    ['request grace', v => {v.wp_rotate_key_request.grace_blocks = 20_161}, 'grace'],
  ]
  for (const [name, mutate, message] of mutations) {
    it(`rejects a changed ${name}`, () => {
      const value = golden()
      mutate(value)
      expect(() => validateRotationExport(value)).to.throw(message)
    })
  }
})

function nullGrace() {
  const value = golden()
  value.grace_blocks = null
  value.wp_rotate_key_request.grace_blocks = null
  return value
}

describe('bridge rotation export: null grace, regtest and kept signers', () => {
  it('accepts a null grace, keeps null in the WP request, and refuses a zero grace as the WP does', () => {
    const rotation = validateRotationExport(nullGrace())
    expect(rotation.grace_blocks).to.equal(null)
    expect(rotation.wp_rotate_key_request.grace_blocks).to.equal(null)
    // The grace no longer constrains the pin: a null-grace export may pin the bound height.
    const exact = nullGrace()
    exact.deposit_cutoff_height = EXACT_CUTOFF.deposit_cutoff_height
    exact.allowlist_entry = EXACT_CUTOFF.allowlist_entry
    expect(validateRotationExport(exact).allowlist_entry).to.equal(EXACT_CUTOFF.allowlist_entry)
    const zero = golden()
    zero.grace_blocks = 0
    zero.wp_rotate_key_request.grace_blocks = 0
    expect(() => validateRotationExport(zero)).to.throw('1..260000')
  })

  it('says a missing grace_blocks is missing, not out of range', () => {
    const missing = golden() as Record<string, any>
    delete missing.grace_blocks
    expect(() => validateRotationExport(missing)).to.throw('grace_blocks is missing')
  })

  it('names the retired grace_wf_txs instead of reporting a bad grace_blocks', () => {
    for (const where of ['export', 'wp_rotate_key_request'] as const) {
      const retired = golden() as Record<string, any>
      const holder = where === 'export' ? retired : retired.wp_rotate_key_request
      holder.grace_wf_txs = holder.grace_blocks
      delete holder.grace_blocks
      expect(() => validateRotationExport(retired)).to.throw('grace_wf_txs is the retired WF-count grace')
      // Also next to a valid grace_blocks, as a portal in transition might write it.
      holder.grace_blocks = holder.grace_wf_txs
      expect(() => validateRotationExport(retired)).to.throw('grace_wf_txs is the retired WF-count grace')
    }
  })

  it('matches a stored intent from a null-grace request whatever grace the WP resolved', () => {
    const rotation = validateRotationExport(nullGrace())
    const intent = (change: Partial<RotateKeyIntent['payload']>): RotateKeyIntent => ({activation_wf_tx_number: null, deposit_cutoff_height: null, job_status: null,
      payload: {grace_blocks: 10, liveness_outpoint: {txid: `0x${'1f'.repeat(32)}`, vout: 1}, new_bridge_redeem_script_hex: rotation.target.redeem_script_hex, new_key_hash: rotation.target.key_hash, ...change}, signed_txid: null, status: 'pending'})
    assertIntentMatches(rotation, intent({}))
    assertIntentMatches(rotation, intent({grace_blocks: 20_160}))
    expect(() => assertIntentMatches(rotation, intent({new_key_hash: rotation.current.key_hash}))).to.throw('different rotation')
    expect(() => assertIntentMatches(rotation, intent({new_bridge_redeem_script_hex: rotation.current.redeem_script_hex}))).to.throw('different rotation')
  })

  it('accepts a regtest export, with the testnet P2SH version, against a regtest WP', () => {
    const value = golden()
    value.network = 'regtest'
    value.target.p2sh_address = address.toBase58Check(Buffer.from(value.target.key_hash.slice(2), 'hex'), 196)
    const rotation = validateRotationExport(value)
    assertDeploymentIdentity(rotation, status(rotation, {network: 'regtest'}))
    for (const network of ['mainnet', 'dogecoin', 'testnet', 'bitcoin']) {
      expect(() => assertDeploymentIdentity(rotation, status(rotation, {network}))).to.throw('network')
    }

    expect(() => validateRotationExport({...value, target: {...value.target, p2sh_address: GOLDEN.target.p2sh_address}})).to.throw('p2sh_address')
  })

  it('lets a signer kept in both sets carry the same transport key, but not a different one', () => {
    const kept = GOLDEN.current.signers[0]
    assertTransportKeys([...GOLDEN.current.signers, ...GOLDEN.target.signers, kept])
    expect(() => assertTransportKeys([...GOLDEN.current.signers, ...GOLDEN.target.signers, {...kept, transport_pubkey: GOLDEN.target.signers[0].transport_pubkey}])).to.throw('same transport key')
    expect(() => assertTransportKeys([...GOLDEN.current.signers, ...GOLDEN.target.signers, {...kept, transport_pubkey: key()}])).to.throw('different transport key in the other set')
  })

  it('lets a kept signer carry the same ML-DSA-65 transport key, but not a different or missing one', () => {
    const kept = GOLDEN.current.signers[0]
    expect(() => assertTransportKeys([...GOLDEN.current.signers, ...GOLDEN.target.signers, {...kept, transport_mldsa_pubkey: 'ab'.repeat(1952)}])).to.throw('different ML-DSA-65 transport key in the other set')
    const withoutMldsa = {...kept}
    delete withoutMldsa.transport_mldsa_pubkey
    expect(() => assertTransportKeys([...GOLDEN.current.signers, ...GOLDEN.target.signers, withoutMldsa])).to.throw('different ML-DSA-65 transport key in the other set')
  })

  it('reads an export without ML-DSA-65 transport keys, but refuses to register its signers', () => {
    const value = golden()
    for (const signer of [...value.current.signers, ...value.target.signers]) delete signer.transport_mldsa_pubkey
    const rotation = validateRotationExport(value)
    expect(rotation.target.signers[0]).not.to.have.property('transport_mldsa_pubkey')
    expect(() => mergeRotationSigners([], rotation)).to.throw('has no transport_mldsa_pubkey')
  })
})

const slotHash = (publicKey: string) => createHash('ripemd160').update(createHash('sha256').update(Buffer.from(publicKey, 'hex')).digest()).digest('hex')
/** The negation of a compressed key: same x, other parity byte. */
const negation = (publicKey: string) => `${publicKey.startsWith('02') ? '03' : '02'}${publicKey.slice(2)}`

/** The bridge script layout `parseBridgeScript` reads: Core #2051 hashed recovery. */
function compileBridge(parsed: BridgeScript): string {
  const small = (value: number) => op.OP_1 + value - 1
  const slots = parsed.recovery.slotHashes.flatMap(hash => [op.OP_IF, op.OP_DUP, op.OP_SIZE, script.number.encode(33), op.OP_EQUALVERIFY, op.OP_HASH160, Buffer.from(hash, 'hex'),
    op.OP_EQUALVERIFY, op.OP_CHECKSIGVERIFY, op.OP_FROMALTSTACK, op.OP_1ADD, op.OP_TOALTSTACK, op.OP_ENDIF])
  return Buffer.from(script.compile([Buffer.from(parsed.namespace, 'hex'), op.OP_DROP, op.OP_IF, small(parsed.attestation.threshold), ...parsed.attestation.keys.map(k => Buffer.from(k, 'hex')),
    small(parsed.attestation.keys.length), op.OP_CHECKMULTISIGVERIFY, Buffer.from(parsed.tee, 'hex'), op.OP_CHECKSIGVERIFY, op.OP_ELSE,
    script.number.encode(parsed.timelock), op.OP_CHECKLOCKTIMEVERIFY, op.OP_DROP, op.OP_0, op.OP_TOALTSTACK, ...slots,
    op.OP_FROMALTSTACK, small(parsed.recovery.threshold), op.OP_GREATERTHANOREQUAL, op.OP_VERIFY, op.OP_ENDIF, op.OP_1])).toString('hex')
}

/** The golden export with another target script, every derived field recomputed. */
function withTargetScript(change: (parsed: BridgeScript) => void): any {
  const value = golden()
  const parsed = parseBridgeScript(value.target.redeem_script_hex)
  change(parsed)
  const hex = compileBridge(parsed)
  const keyHash = bridgeHash(hex)
  value.target = {...value.target, key_hash: keyHash, p2sh_address: address.toBase58Check(Buffer.from(keyHash.slice(2), 'hex'), 22), redeem_script_hex: hex}
  value.allowlist_entry = keyHash
  value.wp_rotate_key_request = {...value.wp_rotate_key_request, new_bridge_redeem_script_hex: hex, new_key_hash: keyHash}
  return value
}

describe('bridge rotation export role separation', () => {
  const current = parseBridgeScript(GOLDEN.current.redeem_script_hex)

  it('rebuilds the golden target script byte for byte', () => {
    expect(withTargetScript(() => {}).target.redeem_script_hex).to.equal(GOLDEN.target.redeem_script_hex)
    validateRotationExport(withTargetScript(() => {}))
  })

  it('rejects an export where a current key holds another role in the target script', () => {
    const attestor = current.attestation.keys[0]
    expect(() => validateRotationExport(withTargetScript(parsed => {parsed.recovery.slotHashes[0] = slotHash(attestor)}))).to.throw(`key ${attestor} holds more than one role across the current and target scripts (attestation, recovery)`)
    expect(() => validateRotationExport(withTargetScript(parsed => {parsed.tee = attestor}))).to.throw('(attestation, TEE)')
    expect(() => validateRotationExport(withTargetScript(parsed => {parsed.tee = key(); parsed.recovery.slotHashes[0] = slotHash(current.tee)}))).to.throw('(TEE, recovery)')
  })

  it('allows a key to keep its role in both scripts, and rejects two roles within one script', () => {
    const kept = compileBridge({...current, attestation: {keys: [current.attestation.keys[0], key()], threshold: 2}})
    assertRoleSeparation(GOLDEN.current.redeem_script_hex, kept)
    const target = parseBridgeScript(GOLDEN.target.redeem_script_hex)
    const tee = compileBridge({...target, attestation: {keys: [current.tee, key()], threshold: 1}, tee: key()})
    expect(() => assertRoleSeparation(GOLDEN.current.redeem_script_hex, tee)).to.throw('(attestation, TEE)')
    // Within one script a slot may not commit to an attestation or TEE key, nor to its negation.
    for (const committed of [target.attestation.keys[0], negation(target.tee)]) {
      const both = compileBridge({...target, recovery: {slotHashes: [slotHash(committed), slotHash(key())], threshold: 1}})
      expect(() => assertRoleSeparation(both, GOLDEN.target.redeem_script_hex)).to.throw('a recovery slot commits to an attestation or TEE key')
    }
  })

  it('reads the hashed recovery branch and refuses malformed slots', () => {
    const target = parseBridgeScript(GOLDEN.target.redeem_script_hex)
    expect(target.recovery.slotHashes).to.have.length(3)
    expect(target.recovery.slotHashes.every(hash => /^[\da-f]{40}$/.test(hash))).to.equal(true)
    expect(target.recovery.threshold).to.equal(2)
    expect(GOLDEN.target.redeem_script_hex.length / 2).to.equal(77 + 34 * (target.attestation.keys.length + target.recovery.slotHashes.length))
    const duplicate = compileBridge({...target, recovery: {slotHashes: [target.recovery.slotHashes[0], target.recovery.slotHashes[0]], threshold: 1}})
    expect(() => parseBridgeScript(duplicate)).to.throw('duplicate recovery slot')
    expect(() => parseBridgeScript(compileBridge({...target, recovery: {slotHashes: target.recovery.slotHashes, threshold: 4}}))).to.throw('Recovery threshold')
    // The multisig recovery branch of releases before Core #2051 is refused.
    const legacy = Buffer.from(script.compile([Buffer.from(target.namespace, 'hex'), op.OP_DROP, op.OP_IF, op.OP_1, Buffer.from(target.attestation.keys[0], 'hex'), op.OP_1, op.OP_CHECKMULTISIGVERIFY,
      Buffer.from(target.tee, 'hex'), op.OP_CHECKSIGVERIFY, op.OP_ELSE, script.number.encode(target.timelock), op.OP_CHECKLOCKTIMEVERIFY, op.OP_DROP,
      op.OP_1, Buffer.from(key(), 'hex'), op.OP_1, op.OP_CHECKMULTISIGVERIFY, op.OP_ENDIF, op.OP_1])).toString('hex')
    expect(() => parseBridgeScript(legacy)).to.throw()
  })
})

describe('bridge rotation deployment identity and predecessor checks', () => {
  const rotation = validateRotationExport(golden())
  it('accepts canonical mainnet and rejects every other network name', () => {
    assertDeploymentIdentity(rotation, status(rotation))
    for (const network of ['dogecoin', 'Mainnet', 'MAINNET', 'regtest', 'bitcoin', 'signet', 'unknown', '']) {
      expect(() => assertDeploymentIdentity(rotation, status(rotation, {network}))).to.throw('network')
    }

    expect(() => assertDeploymentIdentity(rotation, status(rotation, {network: 'testnet'}))).to.throw('network')
    expect(() => assertDeploymentIdentity(rotation, status(rotation, {protocol_instance_id: `0x${'3b'.repeat(32)}`}))).to.throw('another deployment')
  })

  it('requires the live current key, threshold and attestation set, in any order', () => {
    assertPredecessor(rotation, status(rotation, {current_attestation: {pubkeys: rotation.current.signers.map(s => s.public_key).reverse(), threshold: 2}}))
    expect(() => assertPredecessor(rotation, status(rotation, {current_key_hash: rotation.target.key_hash}))).to.throw('stale or already applied')
    expect(() => assertPredecessor(rotation, status(rotation, {current_attestation: {pubkeys: rotation.current.signers.map(s => s.public_key), threshold: 3}}))).to.throw('threshold')
    expect(() => assertPredecessor(rotation, status(rotation, {current_attestation: {pubkeys: [key(), ...rotation.current.signers.slice(1).map(s => s.public_key)], threshold: 2}}))).to.throw('attestation set')
  })
})

describe('bridge rotation register', () => {
  let root: string
  const correctness = {delivery: 'push', network: 'mainnet', publicKeyOverride: key(), roles: ['Correctness'], signatureMode: 'ecdsa', uri: 'http://cubesigner-signer:3000'}
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-register-'))
    fs.mkdirSync(path.join(root, 'values'))
  })
  afterEach(() => fs.rmSync(root, {force: true, recursive: true}))

  function setup(rotation: RotationExport, tsoSigners: unknown[]) {
    fs.writeFileSync(path.join(root, WP_VALUES_FILE), yaml.dump({image: {tag: 'x'}, tsoSigners}))
    const calls: string[][] = []
    const envs: Record<string, string>[] = []
    let registered: string[] = []
    const cluster = {context: 'ctx', deploymentDir: root, namespace: 'ns', async wpStatus() {return status(rotation, {registered_signer_pubkeys: registered})}} as unknown as RotationCluster
    const run = (command: string, args: string[], _cwd?: string, env: Record<string, string> = {}) => {
      calls.push([command, ...args])
      envs.push(env)
      if (command === 'make' && args[0] === '-s') return 'oci://chart/withdrawal-processor 0.1.30\n'
      // After rollout the WP reports what the TSO registered: every key in the values.
      if (command === 'kubectl') registered = (yaml.load(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')) as any).tsoSigners.map((s: any) => s.publicKeyOverride)
      return ''
    }

    return {calls, cluster, envs, run}
  }


  it('merges target keys, renders before writing, installs, and is a no-op on rerun', async () => {
    const rotation = validateRotationExport(golden())
    const {calls, cluster, envs, run} = setup(rotation, [correctness, ...rotation.current.signers.map(signer => entry(signer))])
    const result = await registerRotation({cluster, rotation, run, async sleep() {}})
    // Every tool call targets the checked context, even through an older Makefile without --kube-context.
    expect(envs).to.have.length(4)
    expect(envs.every(env => env.HELM_KUBECONTEXT === 'ctx')).to.equal(true)
    expect(calls[1]).to.include.members(['--kube-context', 'ctx'])
    expect(result).to.deep.equal({added: rotation.target.signers.map(s => s.public_key), installed: true, registered: true})
    expect(calls.map(call => call.slice(0, 2).join(' '))).to.deep.equal(['make -s', 'helm template', 'make install-withdrawal-processor', 'kubectl --context'])
    expect(calls[1]).to.include.members(['oci://chart/withdrawal-processor', '--version', '0.1.30', '--namespace', 'ns'])
    const written = yaml.load(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')) as any
    expect(written.tsoSigners).to.deep.equal([correctness, ...rotation.current.signers.map(signer => entry(signer)), ...rotation.target.signers.map(signer => entry(signer))])
    expect(written.image).to.deep.equal({tag: 'x'})
    const before = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
    calls.length = 0
    expect(await registerRotation({cluster, rotation, run, async sleep() {}})).to.deep.equal({added: [], installed: false, registered: true})
    expect(calls).to.deep.equal([])
    expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(before)
  })

  it('refuses a chart that drops the ML-DSA-65 transport key, before writing anything', async () => {
    const rotation = validateRotationExport(golden())
    const {calls, cluster, run} = setup(rotation, [correctness, ...rotation.current.signers.map(signer => entry(signer))])
    const before = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
    const old = (command: string, args: string[]) => command === 'make' && args[0] === '-s' ? 'oci://chart/withdrawal-processor 0.1.29\n' : run(command, args)
    let error: unknown
    try {await registerRotation({cluster, rotation, run: old})} catch (error_) {error = error_}
    expect(String(error)).to.contain('withdrawal-processor chart >= 0.1.30')
    expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(before)
    expect(calls.some(call => call[1] === 'install-withdrawal-processor')).to.equal(false)
  })

  it('normalizes legacy entries and persists them even when every key is already registered', async () => {
    const rotation = validateRotationExport(golden())
    const canonical = [correctness, ...rotation.current.signers.map(signer => entry(signer)), ...rotation.target.signers.map(signer => entry(signer))]
    const legacy = canonical.map(signer => ({...signer, network: 'dogecoin'}))
    const {calls, cluster, run} = setup(rotation, legacy)
    cluster.wpStatus = async () => status(rotation, {registered_signer_pubkeys: canonical.map(signer => signer.publicKeyOverride)})
    expect(await registerRotation({cluster, rotation, run})).to.deep.equal({added: [], installed: true, registered: true})
    expect((yaml.load(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')) as any).tsoSigners).to.deep.equal(canonical)
    expect(legacy.every(signer => signer.network === 'dogecoin')).to.equal(true)
    calls.length = 0
    expect(await registerRotation({cluster, rotation, run})).to.deep.equal({added: [], installed: false, registered: true})
    expect(calls).to.deep.equal([])
  })

  for (const network of ['testnet', 'regtest', 'bitcoin']) {
    it(`rejects ${network} signer entries without writing or installing`, async () => {
      const rotation = validateRotationExport(golden())
      const {calls, cluster, run} = setup(rotation, [{...entry(rotation.current.signers[0]), network}])
      const before = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
      let error: unknown
      try {await registerRotation({cluster, rotation, run})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('network')
      expect(calls).to.deep.equal([])
      expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(before)
    })
  }

  it('refuses a transport-key conflict, and a helm template failure, without writing anything', async () => {
    const rotation = validateRotationExport(golden())
    const conflicting = {...entry(rotation.target.signers[0]), transportPubkey: key()}
    const {calls, cluster, run} = setup(rotation, [correctness, ...rotation.current.signers.map(signer => entry(signer)), conflicting])
    const before = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
    let error: unknown
    try {await registerRotation({cluster, rotation, run})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('conflicts with an existing tsoSigners entry')
    expect(calls).to.deep.equal([])
    expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(before)
    // The same transport key on another public key is a conflict too.
    expect(() => mergeRotationSigners([{...entry(rotation.target.signers[0]), publicKeyOverride: key()}], rotation)).to.throw('conflicts')
    // So is the same ML-DSA-65 transport key on another public key, and an entry from before that key.
    expect(() => mergeRotationSigners([{...entry(rotation.target.signers[0]), publicKeyOverride: key(), transportPubkey: key()}], rotation)).to.throw('conflicts')
    const legacy: Partial<ReturnType<typeof entry>> = entry(rotation.target.signers[0])
    delete legacy.transportMldsaPubkey
    expect(() => mergeRotationSigners([legacy], rotation)).to.throw('--update-transport')

    const clean = setup(rotation, [correctness, ...rotation.current.signers.map(signer => entry(signer))])
    const failing = (command: string, args: string[]) => {
      if (command === 'helm') throw new Error('chart fail guard')
      return clean.run(command, args)
    }

    const cleanBefore = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
    error = undefined
    try {await registerRotation({cluster: clean.cluster, rotation, run: failing})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('nothing was written')
    expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(cleanBefore)
    expect(clean.calls.some(call => call[0] === 'make' && call[1] === 'install-withdrawal-processor')).to.equal(false)
  })

  it('installs again on a rerun after a failed install, without rewriting values', async () => {
    const rotation = validateRotationExport(golden())
    const {calls, cluster, run} = setup(rotation, [correctness, ...rotation.current.signers.map(signer => entry(signer))])
    const failInstall = (command: string, args: string[]) => {
      if (command === 'make' && args[0] === 'install-withdrawal-processor') throw new Error('cluster unreachable')
      return run(command, args)
    }

    let error: unknown
    try {await registerRotation({cluster, rotation, run: failInstall})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('re-run register')
    const saved = fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')
    calls.length = 0
    expect(await registerRotation({cluster, rotation, run, async sleep() {}})).to.deep.equal({added: [], installed: true, registered: true})
    expect(calls.map(call => call.slice(0, 2).join(' '))).to.deep.equal(['make -s', 'helm template', 'make install-withdrawal-processor', 'kubectl --context'])
    expect(fs.readFileSync(path.join(root, WP_VALUES_FILE), 'utf8')).to.equal(saved)
  })

  it('treats an entry with another signature mode or an extra field as a conflict', () => {
    const rotation = validateRotationExport(golden())
    const signer = rotation.target.signers[0]
    for (const existing of [{...entry(signer), signatureMode: 'shadowfork_sentinel'}, {...entry(signer), uri: 'http://signer:3000'}, {...entry(signer), roles: ['Attestation', 'Correctness']}]) {
      expect(() => mergeRotationSigners([existing], rotation)).to.throw('conflicts')
    }

    expect(mergeRotationSigners([entry(signer)], rotation).added).to.not.include(signer.public_key)
  })

  it('refuses a stale predecessor before touching values', async () => {
    const rotation = validateRotationExport(golden())
    const {calls, cluster, run} = setup(rotation, [correctness])
    cluster.wpStatus = async () => status(rotation, {current_key_hash: rotation.target.key_hash})
    let error: unknown
    try {await registerRotation({cluster, rotation, run})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('stale or already applied')
    expect(calls).to.deep.equal([])
  })

  it('refuses a WP that reports another network name before touching values', async () => {
    const rotation = validateRotationExport(golden())
    const {calls, cluster, run} = setup(rotation, [correctness])
    cluster.wpStatus = async () => status(rotation, {network: 'dogecoin'})
    let error: unknown
    try {await registerRotation({cluster, rotation, run})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('The WP network "dogecoin" differs')
    expect(calls).to.deep.equal([])
  })
})

describe('bridge rotation online check', () => {
  const rotation = validateRotationExport(golden())
  const now = 1_800_000_000
  const everyone = (at: number): [string, number][] => [...rotation.current.signers, ...rotation.target.signers].map(s => [s.public_key, at])
  const check = (entries: [string, number][], live = status(rotation)) => onlineCheck(rotation, live, parseLastPolls(metrics(entries)), now)

  it('passes when every target and at least M current keys polled within 60 s, allowing 5 s of skew', () => {
    expect(check(everyone(now - 60)).passed).to.equal(true)
    expect(check(everyone(now + 5)).passed).to.equal(true)
    // One current signer down still leaves M = 2 of 3.
    expect(check(everyone(now).filter(([pubkey]) => pubkey !== rotation.current.signers[0].public_key)).passed).to.equal(true)
  })

  it('fails on a missing, stale or future target poll, or fewer than M current polls', () => {
    expect(check(everyone(now).filter(([pubkey]) => pubkey !== rotation.target.signers[3].public_key)).passed).to.equal(false)
    expect(check(everyone(now - 61)).passed).to.equal(false)
    expect(check(everyone(now + 6)).passed).to.equal(false)
    const twoCurrentDown = everyone(now).filter(([pubkey]) => !rotation.current.signers.slice(0, 2).some(s => s.public_key === pubkey))
    const result = check(twoCurrentDown)
    expect(result.passed).to.equal(false)
    expect(result.current).to.deep.equal({fresh: 1, required: 2})
  })

  it('takes the current members and M from the live WP, not the export', () => {
    const other = [key(), key(), key()]
    const live = status(rotation, {current_attestation: {pubkeys: other, threshold: 3}})
    expect(check(everyone(now), live).passed).to.equal(false)
    expect(check([...everyone(now), ...other.map((pubkey): [string, number] => [pubkey, now])], live).passed).to.equal(true)
  })
})

describe('bridge rotation liveness outpoint', () => {
  it('parses <txid>:<vout> into the WP form, and rejects anything else', () => {
    expect(parseLivenessOutpoint(`${'AB'.repeat(32)}:3`)).to.deep.equal({txid: `0x${'ab'.repeat(32)}`, vout: 3})
    // Not a palindrome: the txid keeps dogecoin-cli's display order, which the WP's Txid32 parses.
    const display = '0123456789abcdef'.repeat(4)
    expect(parseLivenessOutpoint(`${display}:0`)).to.deep.equal({txid: `0x${display}`, vout: 0})
    expect(parseLivenessOutpoint(`0x${'ab'.repeat(32)}:4294967295`)).to.deep.equal({txid: `0x${'ab'.repeat(32)}`, vout: 4_294_967_295})
    for (const bad of ['ab'.repeat(32), `${'ab'.repeat(31)}:0`, `${'ab'.repeat(32)}:-1`, `${'ab'.repeat(32)}:4294967296`, `${'ab'.repeat(32)}:1.5`, `${'zz'.repeat(32)}:0`]) {
      expect(() => parseLivenessOutpoint(bad)).to.throw('--liveness-outpoint')
    }
  })
})

describe('bridge rotation send', () => {
  const rotation = validateRotationExport(golden())
  const OUTPOINT = parseLivenessOutpoint(`${'1f'.repeat(32)}:1`)
  const fresh = () => [...rotation.current.signers, ...rotation.target.signers].map(s => `tso_core_signer_last_poll_timestamp_seconds{signer_pubkey="${s.public_key}"} ${Math.floor(Date.now() / 1000)}`).join('\n')
  const stored = (change: Partial<RotateKeyIntent['payload']> = {}, state = 'completed'): RotateKeyIntent => ({
    activation_wf_tx_number: 41, deposit_cutoff_height: 20_201, job_status: 'completed',
    payload: {grace_blocks: 20_160, liveness_outpoint: OUTPOINT, new_bridge_redeem_script_hex: rotation.target.redeem_script_hex, new_key_hash: rotation.target.key_hash, ...change}, signed_txid: 'aa'.repeat(32), status: state as RotateKeyIntentStatus,
  })
  const atCutoff = (height: null | number, state: string): RotateKeyIntent => ({...stored({}, state), deposit_cutoff_height: height})

  function cluster(intent: RotateKeyIntent | null, post: (route: string) => Promise<{body: unknown; status: number}> = async () => ({body: {status: 'pending'}, status: 202})) {
    const posts: string[] = []
    const lookups: string[] = []
    const value = {
      async postWp(route: string, body: unknown) {posts.push(route); expect(body).to.deep.equal({...rotation.wp_rotate_key_request, liveness_outpoint: OUTPOINT}); return post(route)},
      async tsoMetrics() {return fresh()},
      async wpIntent(idempotencyKey: string) {lookups.push(idempotencyKey); return intent},
      async wpStatus() {return status(rotation)},
    } as unknown as RotationCluster
    return {cluster: value, lookups, posts}
  }

  it('only send without --preview calls /propose; --preview calls /build', async () => {
    const built = {liveness_outpoint: OUTPOINT, liveness_value_sats: 100_000_000, wf_unsigned_txid: 'ab'}
    const preview = cluster(null, async () => ({body: built, status: 200}))
    expect(await sendRotation({cluster: preview.cluster, livenessOutpoint: OUTPOINT, preview: true, rotation})).to.deep.equal({kind: 'preview', liveness: {outpoint: `${'1f'.repeat(32)}:1`, valueSats: 100_000_000}, response: built})
    expect(preview.posts).to.deep.equal(['/build'])
    const send = cluster(null)
    expect(await sendRotation({cluster: send.cluster, livenessOutpoint: OUTPOINT, preview: false, rotation})).to.deep.include({kind: 'proposed', status: 202})
    expect(send.posts).to.deep.equal(['/propose'])
    expect(send.lookups).to.deep.equal([rotation.wp_rotate_key_request.idempotency_key])
  })

  it('refuses a new intent without a liveness outpoint and says how to fund one', async () => {
    for (const preview of [false, true]) {
      const missing = cluster(null)
      missing.cluster.tsoMetrics = async () => {throw new Error('online check must not run')}
      let error: unknown
      try {await sendRotation({cluster: missing.cluster, preview, rotation})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('--liveness-outpoint').and.contain(rotation.target.p2sh_address).and.contain('at least 1 DOGE').and.contain(BRIDGE_FUNDING_MARKER_HEX)
      expect(missing.posts).to.deep.equal([])
    }

    expect(BRIDGE_FUNDING_MARKER_HEX).to.equal(`6a4901${'00'.repeat(72)}`)
  })

  it('refuses a preview whose response does not echo the liveness outpoint and its value', async () => {
    for (const body of [{wf_unsigned_txid: 'ab'}, {liveness_outpoint: {...OUTPOINT, vout: 2}, liveness_value_sats: 100_000_000}, {liveness_outpoint: OUTPOINT}]) {
      const ignoring = cluster(null, async () => ({body, status: 200}))
      let error: unknown
      try {await sendRotation({cluster: ignoring.cluster, livenessOutpoint: OUTPOINT, preview: true, rotation})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('does not echo the liveness outpoint')
    }
  })

  it('shows the WP reason when the preview rejects the liveness outpoint', async () => {
    const reason = `liveness_outpoint ${'1f'.repeat(32)}:1 is not locked to P2SH(new_key_hash)`
    const rejected = cluster(null, async () => ({body: {error: reason}, status: 422}))
    let error: unknown
    try {await sendRotation({cluster: rejected.cluster, livenessOutpoint: OUTPOINT, preview: true, rotation})} catch (error_) {error = error_}
    expect((error as Error).message).to.equal(`WP preview (/build) returned HTTP 422: ${reason}; nothing was stored`)
    const proposed = cluster(null, async () => ({body: {error: reason}, status: 422}))
    try {await sendRotation({cluster: proposed.cluster, livenessOutpoint: OUTPOINT, preview: false, rotation})} catch (error_) {error = error_}
    expect((error as Error).message).to.equal(`/propose was refused (HTTP 422: ${reason}). If it was refused at validation, nothing was stored; fix the cause and re-run send. Re-running send first looks up the intent and reports it if one was stored`)
  })

  it('reports an existing intent without an outpoint, and refuses one stored with another outpoint', async () => {
    const existing = cluster(stored({liveness_outpoint: OUTPOINT}, 'pending'))
    expect(await sendRotation({cluster: existing.cluster, preview: false, rotation})).to.deep.include({exitCode: 2, kind: 'existing'})
    expect(await sendRotation({cluster: existing.cluster, livenessOutpoint: parseLivenessOutpoint(`${'1F'.repeat(32)}:1`), preview: false, rotation})).to.deep.include({kind: 'existing'})
    const mismatch = cluster(stored({liveness_outpoint: {...OUTPOINT, vout: 2}}, 'pending'))
    let error: unknown
    try {await sendRotation({cluster: mismatch.cluster, livenessOutpoint: OUTPOINT, preview: false, rotation})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('different rotation').and.contain(`stored liveness outpoint ${'1f'.repeat(32)}:2, requested ${'1f'.repeat(32)}:1`)

    expect(existing.posts).to.deep.equal([])
  })

  it('prints the stored liveness outpoint of an existing intent as <txid>:<vout>', () => {
    expect(existingIntentReport(rotation, stored({liveness_outpoint: {txid: `0x${'1F'.repeat(32)}`, vout: 1}}))).to.deep.include({idempotencyKey: rotation.wp_rotate_key_request.idempotency_key, livenessOutpoint: `${'1f'.repeat(32)}:1`})
  })

  it('says a terminal intent is not driven any further, and an active one is', () => {
    expect(existingIntentReport(rotation, stored({}, 'bound')).note).to.contain('the WP drives it')
    expect(existingIntentReport(rotation, stored({}, 'completed')).note).to.contain('completed')
    for (const state of ['failed_terminal', 'superseded']) {
      expect(existingIntentReport(rotation, stored({}, state)).note).to.contain('new idempotency key').and.not.contain('the WP drives it')
    }
  })

  it('reports a pin mismatch on a terminal intent, which may be why it failed', () => {
    const pinned = validateRotationExport(EXACT_CUTOFF)
    expect(existingIntentReport(pinned, atCutoff(5_501_300, 'failed_terminal')).pinMismatch).to.contain('pins deposit cutoff height 5501234').and.contain('bound 5501300')
    // An intent that never bound a height never reached signing, so the pin played no part.
    for (const state of ['superseded', 'failed_terminal', 'completed']) {
      expect(existingIntentReport(pinned, atCutoff(null, state))).not.to.have.property('pinMismatch')
    }

    // Only the allowlist suffix pins: a bare entry with a stale height reports no mismatch.
    const bare = structuredClone(EXACT_CUTOFF)
    bare.allowlist_entry = GOLDEN.target.key_hash
    for (const state of ['completed', 'failed_terminal']) {
      expect(existingIntentReport(validateRotationExport(bare), atCutoff(5_501_300, state))).not.to.have.property('pinMismatch')
    }

    expect(existingIntentReport(pinned, atCutoff(5_501_300, 'completed')).pinMismatch).to.contain('completed with the bound height').and.not.contain('refused to sign')
    expect(existingIntentReport(pinned, atCutoff(5_501_234, 'completed'))).not.to.have.property('pinMismatch')
    expect(existingIntentReport(rotation, atCutoff(5_501_300, 'failed_terminal'))).not.to.have.property('pinMismatch')
  })

  it('refuses an intent status it does not know instead of reading it as terminal', async () => {
    for (const state of ['retrying', 'constructor']) {
      const unknown = cluster(stored({}, state))
      let error: unknown
      try {await sendRotation({cluster: unknown.cluster, preview: false, rotation: validateRotationExport(EXACT_CUTOFF)})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain(`status ${JSON.stringify(state)}`).and.contain('upgrade the CLI')
      expect(unknown.posts).to.deep.equal([])
    }
  })

  it('reports an existing intent and never resubmits it, even with --preview', async () => {
    for (const [state, exitCode] of [['completed', 0], ['pending', 2], ['bound', 2], ['failed_terminal', 1], ['superseded', 1]] as const) {
      for (const preview of [false, true]) {
        const existing = cluster(stored({}, state))
        // Predecessor and online checks would fail after a completed rotation; they must not run.
        existing.cluster.wpStatus = async () => status(rotation, {current_key_hash: rotation.target.key_hash, deprecating: {deposit_cutoff_height: 20_201, key_hash: rotation.current.key_hash}})
        existing.cluster.tsoMetrics = async () => {throw new Error('online check must not run')}
        expect(await sendRotation({cluster: existing.cluster, preview, rotation})).to.deep.include({exitCode, kind: 'existing'})
        expect(existing.posts).to.deep.equal([])
      }
    }
  })

  it('treats a stored payload mismatch as an error', async () => {
    for (const change of [{grace_blocks: 20_161}, {new_key_hash: rotation.current.key_hash}, {new_bridge_redeem_script_hex: rotation.current.redeem_script_hex}]) {
      const mismatch = cluster(stored(change, 'pending'))
      let error: unknown
      try {await sendRotation({cluster: mismatch.cluster, preview: false, rotation})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('different rotation')
      expect(mismatch.posts).to.deep.equal([])
    }
  })

  it('checks a pinned export against the bound cutoff height of the stored intent', async () => {
    const pinned = validateRotationExport(EXACT_CUTOFF)
    const sendPinned = async (stored_: RotateKeyIntent) => {
      const existing = cluster(stored_)
      try {return await sendRotation({cluster: existing.cluster, preview: false, rotation: pinned})} finally {expect(existing.posts).to.deep.equal([])}
    }

    expect(await sendPinned(atCutoff(5_501_234, 'bound'))).to.deep.include({exitCode: 2, kind: 'existing'})
    let error: unknown
    try {await sendPinned(atCutoff(5_501_300, 'bound'))} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('bound to deposit cutoff height 5501300').and.contain('pins 5501234')
    // Not bound yet: the pin cannot have come from the WP.
    error = undefined
    try {await sendPinned(atCutoff(null, 'pending'))} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('not bound yet').and.contain('bare allowlist entry')
    // A bound intent without a height cannot be checked against the pin, so it is refused too.
    expect(() => assertIntentMatches(validateRotationExport(EXACT_CUTOFF), atCutoff(null, 'bound'))).to.throw('not bound yet')
    // Pending is refused even if the WP were to report the pinned height early.
    error = undefined
    try {await sendPinned(atCutoff(5_501_234, 'pending'))} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('not bound yet')
    expect(await sendPinned(atCutoff(5_501_300, 'superseded'))).to.deep.include({exitCode: 1, kind: 'existing'})
    // A terminal intent is past signing: report it whatever the pin says.
    expect(await sendPinned(atCutoff(5_501_300, 'completed'))).to.deep.include({exitCode: 0, kind: 'existing'})
    expect(await sendPinned(atCutoff(null, 'failed_terminal'))).to.deep.include({exitCode: 1, kind: 'existing'})

    // Only the allowlist suffix pins: a bare entry carrying another height is not refused.
    const bare = structuredClone(EXACT_CUTOFF)
    bare.allowlist_entry = GOLDEN.target.key_hash
    const existing = cluster(atCutoff(5_501_300, 'bound'))
    expect(await sendRotation({cluster: existing.cluster, preview: false, rotation: validateRotationExport(bare)})).to.deep.include({exitCode: 2, kind: 'existing'})
  })

  it('refuses a pinned export when no intent exists, since the cutoff is fixed only at binding', async () => {
    const pinned = validateRotationExport(EXACT_CUTOFF)
    for (const preview of [false, true]) {
      const fresh = cluster(null)
      let error: unknown
      try {await sendRotation({cluster: fresh.cluster, livenessOutpoint: OUTPOINT, preview, rotation: pinned})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('no intent exists yet').and.contain('bare allowlist entry')
      expect(fresh.posts).to.deep.equal([])
    }
  })

  it('sends a bare export that carries a deposit_cutoff_height, which the WP never receives', async () => {
    const bare = structuredClone(EXACT_CUTOFF)
    bare.allowlist_entry = GOLDEN.target.key_hash
    const carried = validateRotationExport(bare)
    expect(carried.wp_rotate_key_request).to.deep.equal(rotation.wp_rotate_key_request)
    const fresh = cluster(null)
    expect(await sendRotation({cluster: fresh.cluster, livenessOutpoint: OUTPOINT, preview: false, rotation: carried})).to.deep.include({kind: 'proposed', status: 202})
    expect(fresh.posts).to.deep.equal(['/propose'])
  })

  it('says the submission may already be stored on any /propose HTTP failure', async () => {
    for (const post of [async () => {throw new Error('socket hang up')}, async () => ({body: {}, status: 503}), async () => ({body: {}, status: 500})]) {
      const failing = cluster(null, post)
      let error: unknown
      try {await sendRotation({cluster: failing.cluster, livenessOutpoint: OUTPOINT, preview: false, rotation})} catch (error_) {error = error_}
      expect((error as Error).message).to.contain('may already be stored')
    }
  })

  it('refuses a new intent while a rotation overlaps, an intent is active, or signers are offline', async () => {
    const cases: [Partial<RotateKeyStatus>, string][] = [
      [{deprecating: {deposit_cutoff_height: 50, key_hash: `0x${'11'.repeat(20)}`}}, 'until the deposit scan passes the cutoff height 50'],
      [{active_intent: {idempotency_key: 'other', status: 'pending'}}, 'active rotation intent'],
      [{current_key_hash: rotation.target.key_hash}, 'stale or already applied'],
    ]
    // Without an outpoint too: a blocked rotation is reported before the operator is asked to fund one.
    for (const [change, message] of cases) {
      for (const livenessOutpoint of [OUTPOINT, undefined]) {
        const blocked = cluster(null)
        blocked.cluster.wpStatus = async () => status(rotation, change)
        let error: unknown
        try {await sendRotation({cluster: blocked.cluster, livenessOutpoint, preview: false, rotation})} catch (error_) {error = error_}
        expect((error as Error).message).to.contain(message)
        expect(blocked.posts).to.deep.equal([])
      }
    }

    const offline = cluster(null)
    offline.cluster.tsoMetrics = async () => ''
    let error: unknown
    try {await sendRotation({cluster: offline.cluster, livenessOutpoint: OUTPOINT, preview: true, rotation})} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('Online check failed')
    expect(offline.posts).to.deep.equal([])
  })
})
