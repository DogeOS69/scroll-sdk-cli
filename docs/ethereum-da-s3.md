# Ethereum DA S3 Archive Reference

`eth-da-submitter` can archive submitted EIP-4844 blob bytes to S3, and
`l1-interface` / `withdrawal-processor` can later rehydrate those blobs through
an unauthenticated HTTP `aws_s3` blob source. This is useful after Beacon API
blob retention expires.

The canonical configuration lives in
`.data/doge-config.toml` under `[ethereumDa.blobArchive.s3]`. Configure it
directly when the bucket and IAM resources are managed separately, or use
`scrollsdk setup eth-da-submitter` to record the archive configuration and
configure bucket/writer access. Prepare the signer separately with
`scrollsdk setup gen-keystore --service eth-da-submitter`. Archive setup does
not create signing keys or modify the signer identity.

`scrollsdk setup eth-da-submitter` requires an existing bucket. Create the
bucket, its encryption, Public Access Block and policies with the infrastructure
templates; the CLI does **not** create or change AWS resources, including an
anonymous read bucket policy, CloudFront distribution, or other public read transport.
Operators must configure and verify the `publicBaseUrl` transport separately.

On Dogecoin mainnet the archive is required. Core keeps it optional in code,
but the mainnet deployment enables it: `withdrawal-processor` and
`l1-interface` read blobs back from it after beacon nodes prune them. Spec
validation and `setup prep-charts` refuse a Dogecoin mainnet configuration
with `enabled` unset or `false`. Testnets and devnets may leave it disabled.

## Three buckets

Configure the DA archive, proof artifacts and bootstrap snapshots independently.
Each store has its own writer permissions and versioned bucket:

| Bucket | doge-config | Writer | Readers | Checked by (resources come from the infrastructure templates) |
|---|---|---|---|---|
| DA archive | `[ethereumDa.blobArchive.s3]` | eth-da-submitter (put, no delete) | everyone: our services through the S3 VPC endpoint statement, RPC operators through the public statement (the kill switch) | `artifacts access --store da` |
| Proof artifacts | `[proofArtifacts.s3]` | proof-coordinator (put, delete for its recovery path), withdrawal-processor (put), eth-da-submitter (sidecar namespace only) | external Workers and attestation signers by key (public, unadvertised); the only artifact origin in signer and CubeSigner allowlists | `setup aws` |
| Bootstrap snapshots | `[snapshots.s3]` | deploy role (put) | our init containers through the VPC endpoint; public read off unless requested | `artifacts access --store snapshot` |

The CLI selects a **deployment prefix**, not a directory name for each artifact
type. The physical object key is `<keyPrefix>/<core-relative-key>`.
For example, two deployments can use `deployments/testnet-001` and
`deployments/testnet-002` in the same bucket. Core owns the paths below each
prefix; the CLI does not insert `da-blobs/`, rename sidecars or regroup indexes.

For independently configured DA and proof prefixes, core owns these namespaces:

```text
da:    <da-prefix>/0x<versioned-hash>                    raw DA blob
proof: <proof-prefix>/scroll-chunk-segmentation-sidecars/   internal sidecar
proof: <proof-prefix>/scroll-chunk-segmentation-sidecars-by-height/ discovery index
proof: <proof-prefix>/scroll-chunk-bundle-locators/         material locators
proof: <proof-prefix>/input-specs/                         Worker input
proof: <proof-prefix>/prepared-bundles/                    Worker input
proof: <proof-prefix>/witnesses/                           Worker/signer input
proof: <proof-prefix>/public-outputs/                      Worker output
proof: <proof-prefix>/proofs/                              accepted proof bytes
proof: <proof-prefix>/eager-chunk-proofs/                   eager result records
proof: <proof-prefix>/signer-policy-evidence/               signer evidence
proof: <proof-prefix>/staging/                             pending Worker uploads
proof: <proof-prefix>/recovery/                            recovery objects
proof: <proof-prefix>/proof-programs/<bundle-id>/           published program bundle
```

The selected core release/profile determines which objects are produced. This
list is not a public-read allowlist or an instruction to move existing objects.
Existing deployments retain their prefix and native keys. Changing the prefix
selects a different namespace; this command does not migrate historical blobs,
proof references, or publication receipts.

Archive setup normalizes surrounding/repeated slashes in the same way as the
native submitter. Prefix segments may contain ASCII letters, digits, `.`, `_`
and `-`; `.` and `..` segments are rejected. Proof prefixes must already
be non-empty normalized paths. An empty prefix remains supported for DA-only
bucket-root archives.

In the proof bucket, never grant anonymous `GetObject` to the entire
`<keyPrefix>/*`: the segmentation-sidecar namespace is internal. List, write,
and delete remain authenticated even for externally readable objects.

The proof bucket's public-read mode separates bucket-policy ownership from
object-key layout. Use `existing-public-s3` when the proof bucket already serves
anonymous S3 reads for other deployments: `setup aws` confirms that this
deployment's prefix-scoped paths are readable and never changes the bucket-wide
Public Access Block settings or other statements. Use `existing-gateway` when S3
remains private behind an HTTPS gateway.

Direct-read and VPC-endpoint-read statements planned by `artifacts access` are
identified per bucket and deployment prefix. Planning for one prefix preserves the
other prefixes' statements. Legacy fixed statement IDs are migrated only when
their resources match the selected deployment. Operator-managed broad VPC
grants and grants for other deployments are preserved, not silently narrowed;
their effective access remains the operator's responsibility.

After configuring the archive, run `scrollsdk setup prep-charts`. It reads
`.data/doge-config.toml` and projects the settings into `eth-da-submitter`,
`l1-interface`, `withdrawal-processor`, and every runtime Reth values file.
`scrollsdk rpc export` independently reads the same canonical
configuration when it generates `L2RETH_BLOB_S3_URL`.

## DA publisher authority

The Ethereum DA inbox is permissionless: any Ethereum account can submit a
type-3 transaction to the inbox address derived from the L2 chain ID. The
Withdrawal Processor therefore uses its `ethereum_da.inbox_worker.expected_batchers`
allowlist as an ingest-time availability guard.

Operators do not configure that allowlist separately. `setup prep-charts`
resolves the `L1_COMMIT_SENDER` selected by `setup gen-keystore --service eth-da-submitter` and writes
the same address to both:

```text
eth-da-submitter KMS/local signer authority
                    │
                    └── withdrawal-processor
                        [ethereum_da.inbox_worker]
                        expected_batchers = ["0x..."]
```

For an AWS KMS signer, the command also requires
`accounts.L1_COMMIT_SENDER_ADDR` and
`signers.l1CommitSender.expectedAddress` to match case-insensitively. A drift
fails before values are installed. After an explicitly planned signer migration, validate the updated identity
with `setup gen-keystore --service eth-da-submitter` and regenerate the values.
The keystore command refuses implicit identity replacement; do not hand-edit
the WP allowlist.

This allowlist is a local, non-normative filter rather than protocol-level
authorization. Blob integrity, decoded L2 state, continuity, finality, and
proof checks remain authoritative. The allowlist prevents unrelated senders
from entering this deployment's candidate feed and causing avoidable
same-height ambiguity or resource consumption.

The resolver performs one anonymous HTTP GET per blob:

```text
GET {publicBaseUrl}/{keyPrefix}/{0x-versioned-hash}
```

When `keyPrefix` is empty, the prefix path segment is omitted.
The response body must be the raw EIP-4844 blob bytes. It is not JSON, and the
expected size is `131072` bytes.

## Configure through the CLI

For an existing bucket whose public read path and IAM policy are managed by the
operator:

```bash
scrollsdk setup gen-keystore --service eth-da-submitter \
  --non-interactive \
  --json \
  --signer-backend aws-kms \
  --aws-region us-east-1 \
  --eks-cluster dogeos-devnet-cluster \
  --namespace default \
  --network-alias devnet

scrollsdk setup eth-da-submitter --non-interactive --json \
  --archive-bucket example-eth-da-archive \
  --archive-region us-west-2 \
  --archive-key-prefix deployments/testnet-001 \
  --archive-public-base-url https://example-eth-da-archive.s3.us-west-2.amazonaws.com
```

`--aws-region` on `gen-keystore` selects the KMS/EKS/IRSA region.
`--archive-region` selects the S3 bucket region; the two regions may differ.
An S3 Gateway endpoint is regional, so proof AWS setup does not associate an
EKS-region gateway endpoint when a bucket is cross-region.

`setup eth-da-submitter` checks the bucket with `HeadBucket` and refuses another
enabled lifecycle rule that would expire, permanently delete or archive blobs
under the prefix; see [deployment preflight](deployment-preflight.md). The
submitter's workload role receives the inline policy `eth-da-submitter-s3-archive`
from the infrastructure templates: `s3:GetObject` and `s3:PutObject` on the
archive prefix and, when `[proofArtifacts.s3]` is configured, on the proof store's
`scroll-chunk-segmentation-sidecars/` and
`scroll-chunk-segmentation-sidecars-by-height/` namespaces. `artifacts access --store
da` plans and checks the same policy. The proof workload roles grant
`s3:GetObject` and `s3:PutObject` on the proof prefix. The Proof Coordinator role additionally receives prefix-conditioned `s3:ListBucket` and `s3:DeleteObject` on
that prefix so it can retire stale locator objects after an operator-requested
global proof identity regeneration; the Withdrawal Processor role does not.
The archive-setup writer policy grants neither ListBucket nor DeleteObject.
With an empty DA-only prefix, its GetObject/PutObject grant covers the bucket
root. Existing unrelated IAM policies and legacy provisioning grants are not
removed; the CLI inventories inline and attached policies and rejects excess
S3 grants when planning or checking the role. Resource policies and other
AWS controls still require a runtime access check. When an
existing role ARN is supplied or reused, verify its effective permissions
independently.

The command writes the resolved values back to `.data/doge-config.toml`; it
does not directly update Helm values. Run:

```bash
scrollsdk setup prep-charts --non-interactive --json
```

afterward. Use `--disable-archive` only when the archive is intentionally
disabled; a later `prep-charts`/`gen-rpc-package` run will then remove managed
S3 read configuration.

## AWS S3 direct bucket

Create a dedicated bucket for one environment, for example:

```text
dogeos-eth-da-archive-testnet
```

Use the real bucket region and direct virtual-hosted S3 URL:

```toml
[ethereumDa.blobArchive.s3]
enabled = true
bucket = "dogeos-eth-da-archive-testnet"
region = "us-west-2"
publicBaseUrl = "https://dogeos-eth-da-archive-testnet.s3.us-west-2.amazonaws.com/"
keyPrefix = "testnet/eth-da/blobs/v1"
timeoutMs = 15000
treatForbiddenAsMissing = false
```

`bucket` and `region` are used by `eth-da-submitter` for `PutObject`.
`publicBaseUrl` is used by `l1-interface`, `withdrawal-processor`, and Reth blob
consumers for HTTP reads. `keyPrefix` is applied to both upload and read paths.
These values must point at the same object namespace. With the example above,
an object is stored and read as
`testnet/eth-da/blobs/v1/<0x-versioned-hash>`.

Grant the submitter's AWS identity, such as its IRSA role, write and read-back
access for conflict checks:

```json
{
  "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:GetObject"],
  "Resource": "arn:aws:s3:::dogeos-eth-da-archive-testnet/testnet/eth-da/blobs/v1/*"
}
```

If using direct public S3 reads, configure the bucket policy to allow anonymous
`s3:GetObject` on archive objects while keeping writes private. A bucket
created by the CLI has `BlockPublicPolicy=true`, so enabling direct anonymous
S3 reads also requires an explicit, security-reviewed Public Access Block
change. Prefer CloudFront or another authenticated/private-origin read
transport when public S3 access is not acceptable.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PublicReadEthDaBlobArchive",
      "Effect": "Allow",
      "Principal": "*",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::dogeos-eth-da-archive-testnet/testnet/eth-da/blobs/v1/*"
    }
  ]
}
```

## CloudFront or custom public read URL

You can keep the bucket private and expose reads through CloudFront or another
HTTP proxy. `bucket` and `region` still describe the S3 upload target, while
`publicBaseUrl` is the public read endpoint:

```toml
[ethereumDa.blobArchive.s3]
enabled = true
bucket = "dogeos-eth-da-archive-testnet"
region = "us-west-2"
publicBaseUrl = "https://da-archive.example.com/"
keyPrefix = "testnet/eth-da/blobs/v1"
timeoutMs = 15000
treatForbiddenAsMissing = false
```

The URL
`https://da-archive.example.com/testnet/eth-da/blobs/v1/0xabc...` must return
the object stored at
`s3://dogeos-eth-da-archive-testnet/testnet/eth-da/blobs/v1/0xabc...`.

### Rules for `publicBaseUrl`

Core's `aws_s3` blob source, used by `withdrawal-processor`, `l1-interface` and
the Proof Coordinator's materializers, appends the normalized `keyPrefix` and
the versioned hash to `publicBaseUrl` as path segments. The CLI builds the Reth
`blobS3Url` the same way. `publicBaseUrl` therefore names the bucket root as it
is served over HTTP, never the key prefix. Spec validation and `setup
prep-charts` enforce the rules that can be checked without network access:

- It is an `http` or `https` URL with no userinfo, query string or fragment.
- When it is a direct AWS S3 REST endpoint
  (`https://<bucket>.s3.<region>.amazonaws.com` or the path-style
  `https://s3.<region>.amazonaws.com/<bucket>`), the bucket and region it names
  must equal `bucket` and `region`, and it must have no path beyond the bucket.
- For any other host the CLI cannot tie the URL to the bucket. Spec validation
  warns when its path already ends with `keyPrefix`, because readers would then
  request the prefix twice.

Whether a custom host actually serves the submitter's objects is a runtime
property: check it with the `curl` commands under
[Verify the public URL](#verify-the-public-url) after the first upload.

## S3-compatible endpoints

For MinIO or another S3-compatible service, configure the upload endpoint and
path-style addressing when required:

```toml
[ethereumDa.blobArchive.s3]
enabled = true
bucket = "dogeos-da"
region = "us-east-1"
endpointUrl = "http://minio.default.svc.cluster.local:9000"
forcePathStyle = true
publicBaseUrl = "http://minio.default.svc.cluster.local:9000/dogeos-da"
timeoutMs = 15000
treatForbiddenAsMissing = false
```

The resolver requests
`http://minio.default.svc.cluster.local:9000/dogeos-da/0xabc...`.

## Field reference

| Field | Required | Used by | Description |
|---|---|---|---|
| `enabled` | yes | submitter, l1-interface, withdrawal-processor, Reth | Enables S3 upload and readback when `true`. |
| `bucket` | yes when enabled | eth-da-submitter | Name of an existing bucket; create it with the infrastructure templates. |
| `region` | yes when enabled | eth-da-submitter | Bucket region. Must match the real bucket region. |
| `publicBaseUrl` | yes when `endpointUrl` is set; otherwise derived from `bucket` and `region` when omitted | l1-interface, withdrawal-processor, Proof Coordinator, Reth | HTTP base URL used for `GET {base}/{keyPrefix}/{0x-versioned-hash}`. See [Rules for `publicBaseUrl`](#rules-for-publicbaseurl). |
| `keyPrefix` | no | submitter and readers | Shared object-key prefix appended between the base URL/bucket and the versioned hash. |
| `timeoutMs` | no | l1-interface, withdrawal-processor | HTTP GET timeout. `15000` is a reasonable starting point. |
| `treatForbiddenAsMissing` | no | l1-interface, withdrawal-processor | Keep `false` unless the endpoint intentionally uses 403 for absent objects. |
| `endpointUrl` | no | eth-da-submitter | Custom S3-compatible upload endpoint. Usually omitted for AWS S3. |
| `forcePathStyle` | no | eth-da-submitter | Set `true` for endpoints that require path-style URLs. |
| `pollIntervalMs`, `initialBackoffMs`, `maxBackoffMs`, `maxRetries`, `uploadingTimeoutMs` | no | eth-da-submitter | Upload retry and timeout tuning. Defaults are normally sufficient. |

## Verify the public URL

After `eth-da-submitter` uploads an object, verify the read URL from a network
that can reach `l1-interface` and `withdrawal-processor`:

```bash
curl -I "https://dogeos-eth-da-archive-testnet.s3.us-west-2.amazonaws.com/testnet/eth-da/blobs/v1/0x..."
curl -s "https://dogeos-eth-da-archive-testnet.s3.us-west-2.amazonaws.com/testnet/eth-da/blobs/v1/0x..." | wc -c
```

Expected results:

- existing object: HTTP `200`;
- existing object body size: `131072`;
- missing object: ideally HTTP `404`; some deny policies return `403`.

Keep `treatForbiddenAsMissing = false` first so ACL or public-read mistakes are
visible. Set it to `true` only after confirming that 403 is the intended
missing-object behavior.

Run `scrollsdk setup prep-charts` after updating `.data/doge-config.toml` to
sync S3 settings into `eth-da-submitter`, `l1-interface`,
`withdrawal-processor`, and runtime Reth values. Run
`scrollsdk rpc export` after that when producing an external RPC
package.

Public read of the DA archive is one bucket-policy statement,
`ScrollSdkDaArchivePublicRead<scope>`, managed with `artifacts access --store da
--public-read` / `--no-public-read`. Removing it cuts anonymous egress while
our services keep reading through `ScrollSdkDaArchiveReadViaVpcEndpoint<scope>`
(same-region buckets only).

Read-policy statement ids include a deterministic bucket/prefix hash. Updating
one deployment or disabling its public reads preserves sibling deployments.
A fixed legacy Sid is migrated only when its complete grant matches the selected
prefix; other grants remain unchanged and overlapping unmanaged public grants
require operator review. The TLS-only statement applies to the entire bucket.
