import {expect} from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {loadAttestationSignerDescriptor, loadDescriptorAttestationKey} from '../../src/utils/attestation-signer-descriptor.js'
import {updateSignerTransport} from '../../src/utils/signer-transport.js'

// Valid curve points: 1G and 2G.
const G1 = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const G2 = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'

describe('updating registered signer transport keys', () => {
  const tee = {delivery: 'push', network: 'mainnet', publicKeyOverride: `02${'11'.repeat(32)}`, roles: ['Correctness'], uri: 'http://signer:3000'}
  const legacy = (byte: string) => ({delivery: 'pull', network: 'mainnet', publicKeyOverride: `02${byte.repeat(32)}`, roles: ['Attestation'], signatureMode: 'ecdsa', transportPubkey: `03${byte.repeat(32)}`})
  const descriptor = {id: 'a', network: 'mainnet' as const, publicKey: `02${'22'.repeat(32)}`, transportMldsaPubkey: 'a4'.repeat(1952), transportPubkey: `03${'44'.repeat(32)}`}

  it('replaces both transport keys of the matching entry only, and lists signers still without an ML-DSA key', () => {
    const existing = [tee, legacy('22'), legacy('33')]
    const {pending, signers} = updateSignerTransport(existing, [descriptor])
    expect(signers).to.deep.equal([tee, {...legacy('22'), transportMldsaPubkey: descriptor.transportMldsaPubkey, transportPubkey: descriptor.transportPubkey}, legacy('33')])
    expect(pending).to.deep.equal([`02${'33'.repeat(32)}`])
    expect(existing[1]).to.deep.equal(legacy('22'))
    expect(updateSignerTransport(signers, [descriptor]).signers).to.deep.equal(signers)
  })

  it('refuses unknown signers, other networks, other roles and reused keys', () => {
    expect(() => updateSignerTransport(undefined, [descriptor])).to.throw('no tsoSigners')
    expect(() => updateSignerTransport([legacy('33')], [descriptor])).to.throw('found 0')
    expect(() => updateSignerTransport([legacy('22')], [{...descriptor, network: 'testnet'}])).to.throw('not a pull Attestation signer')
    expect(() => updateSignerTransport([tee], [{...descriptor, publicKey: tee.publicKeyOverride}])).to.throw('not a pull Attestation signer')
    expect(() => updateSignerTransport([legacy('22'), legacy('33')], [{...descriptor, transportPubkey: legacy('33').transportPubkey}])).to.throw('must be distinct')
  })

  it('reads the attestation key of a v1 descriptor for preflight, while imports still require v2', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'descriptor-v1-'))
    try {
      const file = path.join(root, 'descriptor.json')
      const v1 = {id: 'a', network: 'testnet', publicKey: G1, schema: 'dogeos/attestation-signer-descriptor/v1', transportPubkey: G2}
      fs.writeFileSync(file, JSON.stringify(v1))
      expect(loadDescriptorAttestationKey(file)).to.deep.equal({network: 'testnet', publicKey: G1})
      expect(() => loadAttestationSignerDescriptor(file)).to.throw('generate-transport-key')
      fs.writeFileSync(file, JSON.stringify({...v1, network: 'other'}))
      expect(() => loadDescriptorAttestationKey(file)).to.throw('network must be one of')
      fs.writeFileSync(file, JSON.stringify({...v1, schema: 'unknown'}))
      expect(() => loadDescriptorAttestationKey(file)).to.throw('schema must be')
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })
})
