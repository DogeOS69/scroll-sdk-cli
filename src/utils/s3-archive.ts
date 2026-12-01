/** Match eth-da-submitter's native prefix normalization; never rewrite object keys. */
export function normalizeS3ArchiveKeyPrefix(value = ''): string {
  const segments = value.trim().split('/').filter(Boolean)
  if (segments.some(segment => segment === '.' || segment === '..' || !/^[\w.-]+$/.test(segment))) {
    throw new Error("S3 archive key prefix segments may contain only ASCII letters, numbers, '.', '_', or '-'; . and .. are not allowed")
  }

  return segments.join('/')
}

export interface S3ArchiveUrlConfig {
  bucket?: string
  keyPrefix?: string
  publicBaseUrl?: string
  region?: string
}

export function buildS3PublicBaseUrl(config: S3ArchiveUrlConfig): string | undefined {
  const configured = config.publicBaseUrl?.trim()
  if (configured) return configured

  const bucket = config.bucket?.trim()
  const region = config.region?.trim()
  if (!bucket || !region) return undefined

  return `https://${bucket}.s3.${region}.amazonaws.com`
}

export function appendUrlPath(baseUrl: string | undefined, path: string | undefined): string | undefined {
  const base = baseUrl?.trim()
  if (!base) return undefined

  const cleanPath = path?.trim().replaceAll(/^\/+|\/+$/g, '')
  if (!cleanPath) return base

  return `${base.replaceAll(/\/+$/g, '')}/${cleanPath}`
}

export function buildS3PublicPrefixUrl(config: S3ArchiveUrlConfig): string | undefined {
  return appendUrlPath(buildS3PublicBaseUrl(config), config.keyPrefix)
}

export interface S3ArchivePublicBaseUrlFindings {
  errors: string[]
  warnings: string[]
}

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/
// <bucket>.s3.<region>.amazonaws.com, <bucket>.s3-<region>.amazonaws.com,
// <bucket>.s3.dualstack.<region>.amazonaws.com, s3.<region>.amazonaws.com and
// the regionless legacy forms. Bucket names may contain dots.
const AWS_S3_REST_HOST_PATTERN = /^(?:(?<bucket>.+)\.)?s3(?:\.dualstack)?(?:[.-](?<region>[\da-z-]+))?\.amazonaws\.com(?:\.cn)?$/

function parseAwsS3RestHost(host: string): {bucket?: string; region?: string} | undefined {
  const match = AWS_S3_REST_HOST_PATTERN.exec(host.toLowerCase())
  if (!match) return undefined
  const {bucket, region} = match.groups ?? {}
  if (region !== undefined && !AWS_REGION_PATTERN.test(region)) return undefined
  return {bucket, region}
}

/**
 * Static consistency rules for `ethereumDa.blobArchive.s3.publicBaseUrl`.
 *
 * Core's `aws_s3` blob source (Withdrawal Processor, l1_interface and the
 * proof coordinator) appends the normalized key prefix and the versioned hash
 * as path segments to this base itself: `GET {base}/{keyPrefix}/{0x-hash}`.
 * The CLI builds the Reth `blobS3Url` the same way by string concatenation.
 * So the base must name the bucket root as served over HTTP, never the key
 * prefix, and it must not carry userinfo, a query or a fragment (the CLI's
 * concatenation would put the path after them, and a public read URL has no
 * business holding credentials).
 *
 * When the base is a direct AWS S3 REST endpoint the bucket and region it
 * names must be the submitter's `bucket` and `region`, so readers fetch the
 * objects the submitter writes. A custom host (CloudFront or another gateway)
 * cannot be tied to the bucket statically; only an obviously duplicated key
 * prefix is reported, as a warning.
 */
export function s3ArchivePublicBaseUrlFindings(config: S3ArchiveUrlConfig, path = 'ethereumDa.blobArchive.s3.publicBaseUrl'): S3ArchivePublicBaseUrlFindings {
  const findings: S3ArchivePublicBaseUrlFindings = {errors: [], warnings: []}
  const raw = config.publicBaseUrl?.trim()
  const url = raw ? parseHttpUrl(raw) : undefined
  // A missing or non-HTTP base is reported by the generic URL validation.
  if (!raw || !url) return findings

  if (url.username || url.password) findings.errors.push(`${path} must not contain userinfo`)
  if (url.search || raw.includes('?')) findings.errors.push(`${path} must not contain a query string`)
  if (url.hash || raw.includes('#')) findings.errors.push(`${path} must not contain a fragment`)

  if (url.pathname.includes('//')) findings.errors.push(`${path} must not contain empty path segments ("//")`)
  const segments = url.pathname.split('/').filter(Boolean)
  const keyPrefix = keyPrefixOrEmpty(config.keyPrefix)
  const readers = `readers request {publicBaseUrl}/${keyPrefix ? `${keyPrefix}/` : ''}<0x-versioned-hash>`
  const s3Host = parseAwsS3RestHost(url.hostname)
  if (s3Host) {
    findings.errors.push(...awsS3PublicBaseUrlErrors(config, s3Host, segments, path, readers))
  } else if (keyPrefix && (`/${segments.join('/')}`).endsWith(`/${keyPrefix}`)) {
    findings.warnings.push(`${path} path ends with keyPrefix "${keyPrefix}"; ${readers}, so the prefix would appear twice unless the gateway rewrites it`)
  }

  return findings
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

function keyPrefixOrEmpty(value: string | undefined): string {
  try {
    return normalizeS3ArchiveKeyPrefix(value)
  } catch {
    // The key prefix has its own validation; compare paths only when it is valid.
    return ''
  }
}

function awsS3PublicBaseUrlErrors(
  config: S3ArchiveUrlConfig, s3Host: {bucket?: string; region?: string}, segments: string[], path: string, readers: string,
): string[] {
  const errors: string[] = []
  const bucket = config.bucket?.trim()
  const region = config.region?.trim()
  if (s3Host.region && region && s3Host.region !== region.toLowerCase()) {
    errors.push(`${path} names S3 region ${s3Host.region} but ethereumDa.blobArchive.s3.region is ${region}`)
  }

  // Virtual-hosted URLs carry the bucket in the host; path-style URLs in the first segment.
  const urlBucket = s3Host.bucket ?? segments[0]
  const bucketSegments = s3Host.bucket || !urlBucket ? 0 : 1
  if (!urlBucket) {
    errors.push(`${path} is an S3 endpoint without a bucket; use https://<bucket>.s3.<region>.amazonaws.com`)
  } else if (bucket && urlBucket.toLowerCase() !== bucket.toLowerCase()) {
    errors.push(`${path} names S3 bucket ${urlBucket} but ethereumDa.blobArchive.s3.bucket is ${bucket}`)
  }

  if (segments.length > bucketSegments) {
    errors.push(`${path} must point at the bucket root (${readers}); remove "/${segments.slice(bucketSegments).join('/')}" and keep the prefix in keyPrefix`)
  }

  return errors
}

/** Core enables the blob archive on mainnet: WP and l1_interface rehydrate pruned blobs from it. */
export const DOGECOIN_MAINNET_BLOB_ARCHIVE_REQUIRED = 'Dogecoin mainnet requires ethereumDa.blobArchive.s3.enabled=true with a bucket and region: '
  + 'the Withdrawal Processor and l1-interface read blobs back from the archive after beacon nodes prune them'
