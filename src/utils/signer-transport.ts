/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values are operator-owned dynamic documents. */
import type {AttestationSignerDescriptor} from './attestation-signer-descriptor.js'

import {canonicalDogecoinNetwork} from './dogecoin-network.js'

const lower = (value: unknown) => String(value ?? '').toLowerCase()

/**
 * Give registered WP `tsoSigners` the transport key pair of their new descriptors, matched by
 * attestation key. Signers are never added or removed, and nothing else in an entry changes.
 * `pending` lists pull signers that still have no ML-DSA-65 key, which the WP refuses since
 * dogeos-core #2018.
 */
export function updateSignerTransport(existing: unknown, descriptors: Pick<AttestationSignerDescriptor, 'id' | 'network' | 'publicKey' | 'transportMldsaPubkey' | 'transportPubkey'>[]): {pending: string[]; signers: any[]} {
  if (!Array.isArray(existing)) throw new Error('The WP values have no tsoSigners list; this option only updates registered signers')
  const signers = existing.map(entry => ({...entry}))
  for (const descriptor of descriptors) {
    const matches = signers.filter(entry => lower(entry.publicKeyOverride) === descriptor.publicKey)
    if (matches.length !== 1) throw new Error(`${descriptor.id}: expected one tsoSigners entry with publicKeyOverride ${descriptor.publicKey}, found ${matches.length}; nothing was written`)
    const [entry] = matches
    if (entry.delivery !== 'pull' || !entry.roles?.includes('Attestation') || canonicalDogecoinNetwork(entry.network) !== canonicalDogecoinNetwork(descriptor.network)) {
      throw new Error(`${descriptor.id}: its tsoSigners entry is not a pull Attestation signer on ${descriptor.network}; nothing was written`)
    }

    entry.transportMldsaPubkey = descriptor.transportMldsaPubkey
    entry.transportPubkey = descriptor.transportPubkey
  }

  const keys = signers.flatMap(entry => [entry.publicKeyOverride, entry.transportPubkey, entry.transportMldsaPubkey].filter(Boolean).map(key => lower(key)))
  if (new Set(keys).size !== keys.length) throw new Error('Every attestation and transport key in tsoSigners must be distinct; nothing was written')
  return {pending: signers.filter(entry => entry.delivery === 'pull' && !entry.transportMldsaPubkey).map(entry => lower(entry.publicKeyOverride)), signers}
}
