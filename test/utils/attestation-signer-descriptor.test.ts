import { expect } from 'chai'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import {
  ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA,
  SIGNER_TRANSPORT_AUTH_SUITE,
  assertCompressedSecp256k1PublicKey,
  fetchSignerHealth,
  loadAttestationSignerDescriptor,
  normalizeSignerEndpoint,
  validateAttestationSignerDescriptor,
  validateAttestationSignerIdentity,
} from '../../src/utils/attestation-signer-descriptor.js'

// Deterministic valid compressed secp256k1 keys (G and 2G).
const VALID_PUBKEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const TRANSPORT_PUBKEY = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
// Shape-only ML-DSA-65 public key (1952 bytes).
const MLDSA_PUBKEY = 'a1'.repeat(1952)

function validDescriptor(): Record<string, unknown> {
  return {
    id: 'partner-a-signer-0',
    network: 'testnet',
    publicKey: VALID_PUBKEY,
    schema: ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA,
    transportAuthSuite: SIGNER_TRANSPORT_AUTH_SUITE,
    transportMldsaPubkey: MLDSA_PUBKEY,
    transportPubkey: TRANSPORT_PUBKEY,
  }
}

describe('attestation-signer descriptor contract', () => {
  it('accepts a well-formed descriptor and normalizes key case', () => {
    const raw = { ...validDescriptor(), publicKey: VALID_PUBKEY.toUpperCase(), transportMldsaPubkey: MLDSA_PUBKEY.toUpperCase(), transportPubkey: TRANSPORT_PUBKEY.toUpperCase() }
    const descriptor = validateAttestationSignerDescriptor(raw, 'test')
    expect(descriptor).to.deep.equal(validDescriptor())
  })

  it('accepts --print-identity output as the descriptor minus id', () => {
    const identity = validDescriptor()
    delete identity.id
    expect(validateAttestationSignerIdentity(identity, 'test')).to.deep.equal(identity)
    expect(() => validateAttestationSignerDescriptor(identity, 'test')).to.throw(/DNS-label/)
  })

  it('requires a distinct, valid transport key', () => {
    const withoutTransport = validDescriptor()
    delete withoutTransport.transportPubkey
    expect(() => validateAttestationSignerDescriptor(withoutTransport, 'test')).to.throw(/transportPubkey must be a non-empty string/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), transportPubkey: '02deadbeef' }, 'test')).to.throw(/transportPubkey.*compressed/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), transportPubkey: VALID_PUBKEY }, 'test')).to.throw(/must differ/)
  })

  it('requires the ML-DSA-65 transport key and the fixed suite', () => {
    const withoutMldsa = validDescriptor()
    delete withoutMldsa.transportMldsaPubkey
    expect(() => validateAttestationSignerDescriptor(withoutMldsa, 'test')).to.throw(/transportMldsaPubkey must be a non-empty string/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), transportMldsaPubkey: MLDSA_PUBKEY.slice(2) }, 'test')).to.throw(/ML-DSA-65 public key/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), transportMldsaPubkey: `zz${MLDSA_PUBKEY.slice(2)}` }, 'test')).to.throw(/ML-DSA-65 public key/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), transportAuthSuite: 'dogeos-signer-auth-v0-secp256k1' }, 'test')).to.throw(/transportAuthSuite must be/)
  })

  it('refuses a v1 descriptor, which has no ML-DSA-65 transport key', () => {
    const v1 = validDescriptor()
    delete v1.transportAuthSuite
    delete v1.transportMldsaPubkey
    expect(() => validateAttestationSignerDescriptor({ ...v1, schema: 'dogeos/attestation-signer-descriptor/v1' }, 'test')).to.throw(/generate-transport-key/)
  })

  it('rejects a wrong or missing schema marker', () => {
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), schema: 'v0' }, 'test')).to.throw(/schema/)
    const withoutSchema = validDescriptor()
    delete withoutSchema.schema
    expect(() => validateAttestationSignerDescriptor(withoutSchema, 'test')).to.throw(/schema/)
  })

  it('rejects uncompressed, malformed, and off-curve public keys', () => {
    expect(() => assertCompressedSecp256k1PublicKey(`04${'ab'.repeat(64)}`, 'test')).to.throw(/compressed/)
    expect(() => assertCompressedSecp256k1PublicKey('02deadbeef', 'test')).to.throw(/compressed/)
    expect(() => assertCompressedSecp256k1PublicKey(`02${'ff'.repeat(32)}`, 'test')).to.throw(/not a valid secp256k1 point/)
  })

  it('rejects endpoints with paths, queries, credentials, or non-http schemes', () => {
    expect(() => normalizeSignerEndpoint('https://a.example/sign', 'test')).to.throw(/bare base URL/)
    expect(() => normalizeSignerEndpoint('https://a.example/?x=1', 'test')).to.throw(/bare base URL/)
    expect(() => normalizeSignerEndpoint('https://user:pw@a.example', 'test')).to.throw(/bare base URL/)
    expect(() => normalizeSignerEndpoint('ftp://a.example', 'test')).to.throw(/http or https/)
    expect(() => normalizeSignerEndpoint('not-a-url', 'test')).to.throw(/absolute/)
    expect(normalizeSignerEndpoint('http://10.0.0.5:4040', 'test')).to.equal('http://10.0.0.5:4040')
  })

  it('rejects loopback probe endpoints unless explicitly allowed', () => {
    for (const endpoint of ['http://localhost:4040', 'http://127.0.0.1:4040', 'http://[::1]:4040']) {
      expect(() => normalizeSignerEndpoint(endpoint, 'test')).to.throw(/loopback/)
      expect(normalizeSignerEndpoint(endpoint, 'test', { allowLoopback: true })).to.equal(new URL(endpoint).origin)
    }
  })

  it('rejects bad ids and unknown networks', () => {
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), id: 'Bad_Id' }, 'test')).to.throw(/DNS-label/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), id: '-lead' }, 'test')).to.throw(/DNS-label/)
    expect(() => validateAttestationSignerDescriptor({ ...validDescriptor(), network: 'devnet' }, 'test')).to.throw(/network must be one of/)
  })

  it('probes /health, extracts the public key, and reports actionable connectivity errors', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ network: 'testnet', public_key: VALID_PUBKEY }))
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as { port: number }
    try {
      const health = await fetchSignerHealth(`http://127.0.0.1:${port}`, 10_000, { allowLoopback: true })
      expect(health.publicKey).to.equal(VALID_PUBKEY)
      expect(health.network).to.equal('testnet')
    } finally {
      await new Promise(resolve => { server.close(resolve) })
    }

    // Closed port must surface the cause, not a bare "fetch failed".
    try {
      await fetchSignerHealth(`http://127.0.0.1:${port}`, 10_000, { allowLoopback: true })
      expect.fail('expected fetchSignerHealth to reject on a closed port')
    } catch (error) {
      expect((error as Error).message).to.match(/GET http.*failed/).and.to.match(/check DNS, connectivity/)
    }
  })

  it('loads and validates a descriptor file from disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'descriptor-test-'))
    try {
      const file = path.join(dir, 'signer.json')
      fs.writeFileSync(file, JSON.stringify(validDescriptor()))
      const descriptor = loadAttestationSignerDescriptor(file)
      expect(descriptor.publicKey).to.equal(VALID_PUBKEY)

      fs.writeFileSync(file, '{not json')
      expect(() => loadAttestationSignerDescriptor(file)).to.throw(/failed to read descriptor/)
    } finally {
      fs.rmSync(dir, { force: true, recursive: true })
    }
  })
})
