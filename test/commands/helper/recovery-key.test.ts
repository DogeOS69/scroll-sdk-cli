/* eslint-disable no-bitwise -- Assert POSIX file permissions. */
import bitcore from 'bitcore-lib-doge'
import {expect} from 'chai'
import {spawnSync} from 'node:child_process'
import {createECDH, createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cli = path.resolve('bin/run.js')
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))
const hash160 = (hex: string) => createHash('ripemd160').update(createHash('sha256').update(Buffer.from(hex, 'hex')).digest()).digest('hex')

describe('helper recovery-key offline CLI', () => {
  let root: string
  let directory: string
  const run = (args: string[] = [], network = 'testnet') => spawnSync(process.execPath, [cli, 'helper', 'recovery-key', '--output', directory, '--network', network, ...args], {cwd: root, encoding: 'utf8'})
  const privatePath = () => path.join(directory, 'recovery-key.private.json')
  const cardPath = () => path.join(directory, 'recovery-slot-hash.json')
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-key-test-'))
    directory = path.join(root, 'custodian')
  })
  afterEach(() => fs.rmSync(root, {force: true, recursive: true}))

  for (const network of ['mainnet', 'testnet', 'regtest']) {
    it(`creates a ${network} key without deployment files and hands over only its hash card`, () => {
      const generated = run(['--json'], network)
      expect(generated.status, generated.stderr).to.equal(0)
      const output = JSON.parse(generated.stdout)
      const secret = read(privatePath())
      const card = read(cardPath())
      // Core INTERFACES.md section 4: no public key, xpub, signature or certificate.
      expect(card).to.have.keys('version', 'kind', 'network', 'hash160', 'created')
      expect(card).to.include({kind: 'recovery-slot-hash', network, version: 1})
      expect(card.created).to.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      expect(fs.existsSync(path.join(directory, 'recovery-key.public.json'))).to.equal(false)
      // Independent OpenSSL derivation confirms the slot hash is HASH160 of the saved key's compressed public key.
      const key = bitcore.PrivateKey.fromWIF(secret.privateKeyWif)
      const ecdh = createECDH('secp256k1')
      ecdh.setPrivateKey(Buffer.from(key.toString().padStart(64, '0'), 'hex'))
      const publicKey = ecdh.getPublicKey('hex', 'compressed')
      expect(card.hash160).to.equal(hash160(publicKey))
      expect(output.data.hash160).to.equal(card.hash160)
      expect(output.data.hash160Grouped).to.equal(card.hash160.match(/.{8}/g).join(' '))
      expect(output.data).not.to.have.any.keys('privateKeyWif', 'publicKey')
      expect(generated.stdout + generated.stderr).not.to.include(publicKey)
      const selected = network === 'mainnet' ? bitcore.Networks.livenet : network === 'regtest' ? bitcore.Networks.regtest : bitcore.Networks.testnet
      expect(new bitcore.PrivateKey(key.toString(), selected).toWIF() === secret.privateKeyWif).to.equal(true)
      expect((generated.stdout + generated.stderr).includes(secret.privateKeyWif)).to.equal(false)
      expect(fs.statSync(directory).mode & 0o777).to.equal(0o700)
      expect(fs.statSync(privatePath()).mode & 0o777).to.equal(0o600)
      const original = fs.readFileSync(privatePath(), 'utf8')
      const inspected = run(['--action', 'inspect', '--json'], network)
      expect(inspected.status, inspected.stderr).to.equal(0)
      expect(JSON.parse(inspected.stdout).data.hash160).to.equal(card.hash160)
      expect((inspected.stdout + inspected.stderr).includes(secret.privateKeyWif)).to.equal(false)
      expect(inspected.stdout + inspected.stderr).not.to.include(publicKey)
      expect(fs.readFileSync(privatePath(), 'utf8') === original).to.equal(true)
    })
  }

  it('never rotates an existing key, and verifies a restored backup', () => {
    expect(run().status).to.equal(0)
    const original = fs.readFileSync(privatePath(), 'utf8')
    const {hash160: slotHash} = read(cardPath())
    const repeated = run(['--json'])
    expect(repeated.status).not.to.equal(0)
    expect(fs.readFileSync(privatePath(), 'utf8') === original).to.equal(true)
    const backup = path.join(root, 'restored')
    fs.mkdirSync(backup, {mode: 0o700})
    fs.cpSync(directory, backup, {recursive: true})
    directory = backup
    const inspected = run(['--action', 'inspect', '--json'])
    expect(inspected.status, inspected.stderr).to.equal(0)
    expect(JSON.parse(inspected.stdout).data.hash160).to.equal(slotHash)
  })

  it('refuses a key from an earlier CLI, whose public key was handed over', () => {
    expect(run().status).to.equal(0)
    fs.writeFileSync(path.join(directory, 'recovery-key.public.json'), '{}')
    const inspected = run(['--action', 'inspect', '--json'])
    expect(inspected.status).not.to.equal(0)
    expect(inspected.stdout + inspected.stderr).to.include('create a new key')
  })

  it('does not print secrets in human output, network errors or malformed-file errors', () => {
    const generated = run()
    expect(generated.status).to.equal(0)
    const secret = read(privatePath()).privateKeyWif
    const wrongNetwork = run(['--action', 'inspect'], 'regtest')
    expect(wrongNetwork.status).not.to.equal(0)
    fs.writeFileSync(privatePath(), `{"broken": "${secret}`)
    const invalid = run(['--action', 'inspect', '--json'])
    expect(invalid.status).not.to.equal(0)
    for (const response of [generated, wrongNetwork, invalid]) expect((response.stdout + response.stderr).includes(secret)).to.equal(false)
  })

  it('rejects a mismatched hash card and exposed private-file permissions', () => {
    expect(run().status).to.equal(0)
    const saved = fs.readFileSync(cardPath(), 'utf8')
    fs.writeFileSync(cardPath(), JSON.stringify({...JSON.parse(saved), hash160: hash160(new bitcore.PrivateKey().toPublicKey().toString())}))
    expect(run(['--action', 'inspect']).status).not.to.equal(0)
    fs.writeFileSync(cardPath(), JSON.stringify({...JSON.parse(saved), network: 'mainnet'}))
    expect(run(['--action', 'inspect']).status).not.to.equal(0)
    fs.writeFileSync(cardPath(), saved)
    expect(run(['--action', 'inspect']).status).to.equal(0)
    fs.chmodSync(privatePath(), 0o644)
    expect(run(['--action', 'inspect']).status).not.to.equal(0)
  })

  it('refuses symlink directories and private files without altering their targets', () => {
    expect(run().status).to.equal(0)
    const original = fs.readFileSync(privatePath(), 'utf8')
    const target = directory
    directory = path.join(root, 'linked')
    fs.symlinkSync(target, directory)
    expect(run().status).not.to.equal(0)
    expect(run(['--action', 'inspect']).status).not.to.equal(0)
    directory = target
    fs.renameSync(privatePath(), path.join(root, 'saved-private.json'))
    fs.symlinkSync(path.join(root, 'saved-private.json'), privatePath())
    expect(run(['--action', 'inspect']).status).not.to.equal(0)
    expect(fs.readFileSync(path.join(root, 'saved-private.json'), 'utf8') === original).to.equal(true)
  })
})
