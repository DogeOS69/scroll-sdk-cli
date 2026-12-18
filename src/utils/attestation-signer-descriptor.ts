/**
 * Attestation-signer descriptor — the exchange contract between a signer
 * operator (a partner deploying attestation_signer on their own
 * infrastructure) and the bridge operator (who generates the bridge from the
 * collected descriptors and registers them in the TSO signer directory).
 *
 * The descriptor is the signer's `--print-identity` JSON plus a stable id:
 * the network, the compressed secp256k1 attestation public key that enters
 * the bridge redeem script, and the transport identity that authenticates
 * the signer's requests to the TSO: a compressed secp256k1 key and an
 * ML-DSA-65 key under one fixed suite (dogeos-core #2018 requires both
 * signatures on every public /signer/* request). Signers dial out to
 * the TSO, so the descriptor carries no endpoint. How the signer is hosted is
 * the operator's concern and never appears here.
 */
import bitcore from 'bitcore-lib-doge'
import fs from 'node:fs'
import { isIP } from 'node:net'

const { PublicKey } = bitcore

export const ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA = 'dogeos/attestation-signer-descriptor/v2'
/** The schema Core emitted before the hybrid transport suite; it has no ML-DSA key. */
const LEGACY_DESCRIPTOR_SCHEMA = 'dogeos/attestation-signer-descriptor/v1'
/** The only transport authentication suite Core accepts. */
export const SIGNER_TRANSPORT_AUTH_SUITE = 'dogeos-signer-auth-v1-secp256k1-ml-dsa-65'
/** An ML-DSA-65 public key is 1952 bytes. */
export const MLDSA65_PUBLIC_KEY_HEX_LENGTH = 3904

export const ATTESTATION_SIGNER_NETWORKS = ['mainnet', 'regtest', 'testnet'] as const

/** `attestation_signer --print-identity` output: the descriptor minus id. */
export interface AttestationSignerIdentity {
  network: (typeof ATTESTATION_SIGNER_NETWORKS)[number]
  /** Compressed secp256k1 attestation public key, 66 hex chars starting 02/03. */
  publicKey: string
  schema: typeof ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA
  transportAuthSuite: typeof SIGNER_TRANSPORT_AUTH_SUITE
  /** ML-DSA-65 transport public key, 3904 lowercase hex chars. */
  transportMldsaPubkey: string
  /** Compressed secp256k1 transport public key, 66 hex chars starting 02/03. */
  transportPubkey: string
}

export interface AttestationSignerDescriptor extends AttestationSignerIdentity {
  /** Stable operator-chosen identifier (DNS-label shaped, unique per bridge). */
  id: string
}

const ID_PATTERN = /^[\da-z]([\da-z-]{0,62}[\da-z])?$/

export function assertCompressedSecp256k1PublicKey(value: string, source: string): string {
  const normalized = value.toLowerCase()
  if (!/^0[23][\da-f]{64}$/.test(normalized)) {
    throw new Error(`${source}: publicKey must be a compressed secp256k1 key (66 hex chars starting 02/03)`)
  }

  // bitcore silently reduces out-of-range x coordinates mod p, so parsing
  // alone is not enough: require the parsed point to round-trip to the exact
  // input bytes, otherwise a corrupted key could normalize to a DIFFERENT
  // point and end up in the bridge redeem script unnoticed.
  let roundTrip: string
  try {
    const parsed = PublicKey.fromString(normalized)
    if (!parsed.compressed) throw new Error('not compressed')
    roundTrip = parsed.toString().toLowerCase()
  } catch (error) {
    throw new Error(`${source}: publicKey is not a valid secp256k1 point: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (roundTrip !== normalized) {
    throw new Error(`${source}: publicKey is not a valid secp256k1 point (does not round-trip: parsed as ${roundTrip})`)
  }

  return normalized
}

/** Shape check of an ML-DSA-65 public key; Core checks it again when it parses it. */
export function assertMldsa65PublicKey(value: string, source: string): string {
  const normalized = value.trim().toLowerCase()
  if (normalized.length !== MLDSA65_PUBLIC_KEY_HEX_LENGTH || !/^[\da-f]+$/.test(normalized)) {
    throw new Error(`${source}: must be an ML-DSA-65 public key (${MLDSA65_PUBLIC_KEY_HEX_LENGTH} hex chars, the transportMldsaPubkey that attestation_signer --print-identity prints)`)
  }

  return normalized
}

function isLoopbackOrUnspecifiedUrlHost(urlHostname: string): boolean {
  const rawHostname = urlHostname.toLowerCase()
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname
  return hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '0.0.0.0'
    || hostname === '::'
    || hostname === '::1'
    || (isIP(hostname) === 4 && hostname.startsWith('127.'))
}

export function normalizeExternalHttpBaseUrl(
  value: string,
  source: string,
  options: { allowLoopback?: boolean; remoteNetwork: string }
): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${source}: endpoint must be an absolute http(s) URL`)
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${source}: endpoint must use http or https (got ${url.protocol.replace(':', '')})`)
  }

  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    throw new Error(`${source}: endpoint must be a bare base URL without path, query, or credentials`)
  }

  if (isLoopbackOrUnspecifiedUrlHost(url.hostname) && !options.allowLoopback) {
    throw new Error(`${source}: endpoint host ${url.hostname} is loopback/unspecified and cannot be reached from the ${options.remoteNetwork}; use a routable VPN IP or DNS name`)
  }

  return url.origin
}

export function normalizeSignerEndpoint(
  value: string,
  source: string,
  options: { allowLoopback?: boolean } = {}
): string {
  return normalizeExternalHttpBaseUrl(value, source, {
    ...options,
    remoteNetwork: 'bridge operator\'s TSO network',
  })
}

function descriptorNetwork(value: unknown, source: string): AttestationSignerIdentity['network'] {
  const network = ATTESTATION_SIGNER_NETWORKS.find(item => item === String(value).trim())
  if (!network) throw new Error(`${source}: network must be one of ${ATTESTATION_SIGNER_NETWORKS.join(', ')}`)
  return network
}

export function validateAttestationSignerIdentity(raw: unknown, source: string): AttestationSignerIdentity {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${source}: descriptor must be a JSON object`)
  }

  const value = raw as Record<string, unknown>
  if (value.schema === LEGACY_DESCRIPTOR_SCHEMA) {
    throw new Error(`${source}: ${LEGACY_DESCRIPTOR_SCHEMA} has no ML-DSA-65 transport key, which the TSO requires since dogeos-core #2018. Generate a new transport key with \`attestation_signer generate-transport-key\` and export ${ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA} with --print-identity`)
  }

  if (value.schema !== ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA) {
    throw new Error(`${source}: schema must be ${ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA} (got ${JSON.stringify(value.schema)})`)
  }

  for (const field of ['network', 'publicKey', 'transportAuthSuite', 'transportMldsaPubkey', 'transportPubkey'] as const) {
    if (typeof value[field] !== 'string' || value[field].trim() === '') {
      throw new Error(`${source}: ${field} must be a non-empty string`)
    }
  }

  const network = descriptorNetwork(value.network, source)
  const publicKey = assertCompressedSecp256k1PublicKey((value.publicKey as string).trim(), source)
  const transportPubkey = assertCompressedSecp256k1PublicKey((value.transportPubkey as string).trim(), `${source} transportPubkey`)
  if (transportPubkey === publicKey) {
    throw new Error(`${source}: transportPubkey must differ from publicKey; the transport key is separate from the signing key`)
  }

  if (value.transportAuthSuite !== SIGNER_TRANSPORT_AUTH_SUITE) {
    throw new Error(`${source}: transportAuthSuite must be ${SIGNER_TRANSPORT_AUTH_SUITE} (got ${JSON.stringify(value.transportAuthSuite)})`)
  }

  const transportMldsaPubkey = assertMldsa65PublicKey(value.transportMldsaPubkey as string, `${source} transportMldsaPubkey`)
  return {
    network,
    publicKey,
    schema: ATTESTATION_SIGNER_DESCRIPTOR_SCHEMA,
    transportAuthSuite: SIGNER_TRANSPORT_AUTH_SUITE,
    transportMldsaPubkey,
    transportPubkey,
  }
}

export function validateAttestationSignerDescriptor(raw: unknown, source: string): AttestationSignerDescriptor {
  const identity = validateAttestationSignerIdentity(raw, source)
  const {id} = raw as Record<string, unknown>
  if (typeof id !== 'string' || !ID_PATTERN.test(id.trim())) {
    throw new Error(`${source}: id must be DNS-label shaped (lowercase letters, digits, dashes; max 64 chars)`)
  }

  return {...identity, id: id.trim()}
}

function readDescriptor(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`${filePath}: failed to read descriptor: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function loadAttestationSignerDescriptor(filePath: string): AttestationSignerDescriptor {
  return validateAttestationSignerDescriptor(readDescriptor(filePath), filePath)
}

/**
 * The attestation identity a running signer must report. It needs no transport
 * key, so a signer on a release before dogeos-core #2018 keeps its v1 descriptor.
 */
export function loadDescriptorAttestationKey(filePath: string): Pick<AttestationSignerDescriptor, 'network' | 'publicKey'> {
  const raw = readDescriptor(filePath) as Record<string, unknown> | null
  if (raw?.schema !== LEGACY_DESCRIPTOR_SCHEMA) return validateAttestationSignerDescriptor(raw, filePath)
  return {network: descriptorNetwork(raw.network, filePath), publicKey: assertCompressedSecp256k1PublicKey(String(raw.publicKey).trim(), filePath)}
}

export interface SignerHealthReport {
  network?: string
  publicKey: string
  raw: Record<string, unknown>
}

export interface SignerJsonReport {
  body: Record<string, unknown>
  status: number
  url: string
}

/** Fetch a signer JSON status surface, preserving fail-closed HTTP status. */
export async function fetchSignerJson(
  endpoint: string,
  pathname: '/health' | '/policy' | '/ready',
  timeoutMs = 10_000,
  options: {allowLoopback?: boolean} = {},
): Promise<SignerJsonReport> {
  const url = `${normalizeSignerEndpoint(endpoint, 'endpoint', options)}${pathname}`
  let response: Response
  try {
    response = await fetch(url, {signal: AbortSignal.timeout(timeoutMs)})
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`GET ${url} timed out after ${timeoutMs}ms (endpoint unreachable from this network?)`)
    }

    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
    const causeCode = cause && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
    const detail = cause ? `${causeCode ? `${causeCode}: ` : ''}${cause.message}` : (error instanceof Error ? error.message : String(error))
    throw new Error(`GET ${url} failed: ${detail} (check DNS, connectivity, and TLS from this network)`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error(`${url} returned HTTP ${response.status} with a non-JSON body`)
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`${url} returned HTTP ${response.status} with a non-object JSON body`)
  }

  return {body: body as Record<string, unknown>, status: response.status, url}
}

/**
 * Probe a running attestation_signer's /health endpoint and extract the
 * runtime public key. Used by `signer preflight` on the signer operator's
 * infrastructure before the finalized descriptor is handed to the bridge
 * operator.
 */
export async function fetchSignerHealth(
  endpoint: string,
  timeoutMs = 10_000,
  options: { allowLoopback?: boolean } = {}
): Promise<SignerHealthReport> {
  const {body, status, url} = await fetchSignerJson(endpoint, '/health', timeoutMs, options)
  if (status < 200 || status >= 300) throw new Error(`${url} returned HTTP ${status}`)
  const publicKey = body.public_key
  if (typeof publicKey !== 'string' || publicKey === '') {
    throw new Error(`${url} response is missing public_key`)
  }

  return {
    network: typeof body.network === 'string' ? body.network : undefined,
    publicKey: assertCompressedSecp256k1PublicKey(publicKey, url),
    raw: body,
  }
}
