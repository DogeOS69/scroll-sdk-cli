# Real-proof release handoff workflow

This workflow turns native dogeos-core preparation output into validated,
digest-pinned deployment input and a publicly readable program bundle. It is
designed so a new core image cut changes release inputs, not the operator's
sequence of hand-written paths.

For the spec-based workflow, select `preparation.proofRelease.version`, run
`setup plan`, then follow the staged commands. Plan downloads the official manifest and checksum,
verifies them, and locks the five image digests. The `proof-materials` stage runs the producer, exports
the coordinator materializers, checks the published CUDA Worker commitments,
and generates the compiler identity from the actual bake. Operators do not
construct `compiler-identity.json` or transcribe a release checksum. The commands
below describe the individual stages for inspection or an existing deployment.

The individual image/material commands below do not rent a GPU, start dstack,
deploy a Worker, change Kubernetes, or activate proof enforcement. Among these
individual commands, only the final
`proof-bundle-publish --apply` command writes to S3, and it never changes the
shared bucket policy.

## 1. Bake the deployment with the release producer

dogeos-core's opt-in `proof-release.yml` publishes
`dogeos-proof-release-v1.json` (and its `.sha256`) as the
`proof-release-<tag>` pre-release. It pins five images from one revision by
digest:

```json
{"schema": "dogeos/proof-release/v1", "revision": "<40-hex core commit>",
 "images": {"proof-preparation-producer": "dogeos69/proof-preparation-producer@sha256:…",
            "prover-worker-cuda": "dogeos69/prover-worker-cuda@sha256:…",
            "proof-coordinator": "dogeos69/proof-coordinator@sha256:…",
            "dogeos-proof-topology": "dogeos69/dogeos-proof-topology@sha256:…",
            "proof-bundle-publisher": "dogeos69/proof-bundle-publisher@sha256:…"}}
```

There is no mock Worker image: Proof Coordinator produces mock proofs in
process, and mock generation compiles with the bake's
`bridge/worker-identity-bundle.json` minus `bridge_guest`, which is the release
Worker's own `--print-identity-json`.

`setup proof-materials` runs the preparation chain from the release pinned in the saved plan; `setup proof-publish` owns publication. The lower-level commands below describe internal implementation.
To run only the bake, use:

```bash
scrollsdk setup proof-image-tools --action prepare-real \
  --release dogeos-proof-release-v1.json --release-sha256 <sha256> \
  --protocol-context .data/protocol_context.json \
  --initial-bridge-redeem-script-hex "$(jq -r .redeem_script_hex .data/bridge.json)" \
  --output .data/preparation --json
```

It compares the producer's revision label with `revision` and warns on a
difference, then runs the producer's own entrypoint with the network off:
`docker run --rm --network none <producer> /in/protocol_context.json /out/artifacts <redeem script hex>`.
The output is the Worker `ARTIFACT_ROOT` layout:

```text
.data/preparation/
├── chunk/{app.vmexe,openvm.toml}
├── batch/{app.vmexe,openvm.toml}
├── verifier/aggregate-vk
├── protocol_context.json
├── real-identity.env          # the 11 identity exports
├── proof-release-preparation-v1.json
└── bridge/
    ├── bridge-state.vmexe
    ├── openvm.toml
    ├── bridge-artifact-manifest.json
    ├── worker-identity-bundle.json
    ├── batch-aggregation.vmexe
    └── batch-aggregation-openvm.toml
```

The command refuses symlinks, empty files and a baked protocol context that
differs from the input. A Bridge bake whose `image_revision` is not the release
revision is reported and recorded as `bakeRevision` in the receipt. To capture an output tree that was baked by hand with the
same producer, run:

```bash
scrollsdk setup proof-release-prepare \
  --artifact-root /secure/build/bake \
  --expected-core-revision <full-40-character-core-sha> \
  --output .data/proof-release-preparation-v1.json \
  --json
```

The receipt records absolute paths because it is a local build handoff, not
an artifact to distribute to Workers. The materializers are not part of the
bake: they ship in the release's `proof-coordinator` image, and
`setup proof-image-tools --action export` copies them out of a stopped
container.

## 2. Build and validate the production Worker image

The selected proof release already includes the CUDA image built and checked by
dogeos-core CI. Operators consuming that release validate its pinned image; they
do not dispatch another CUDA build. Building a new release remains a core
maintainer action and is intentionally not dispatched by scrollsdk. The core
release workflow passes the producer's Batch and Aggregation raw commitments
to `prover-worker-cuda-image.yml` before publishing the release manifest.

After the image is published, validate it without a GPU:

```bash
scrollsdk setup proof-worker-image-check \
  --image dogeos69/prover-worker-cuda:<release-tag> \
  --preparation-receipt .data/proof-release-preparation-v1.json \
  --output .data/proof-worker-image-check-v1.json \
  --json
```

The tag is resolved once to an immutable digest. The command pulls that digest
and checks the all-family CUDA component/service labels, compiled Batch
commitment, compiled standalone Aggregation commitment, and advertised CUDA
architectures. An OCI source revision that differs from the release is reported
and recorded as `imageRevision` in the receipt. It does not execute the CUDA binary: a real GPU
smoke and proof are still required on the selected provider.

## Images from more than one revision

An official release pins five images from one commit. A deployment can also use
an approved set built from several commits, such as a Worker rebuilt for another
CUDA architecture. No official release exists for such a set, so write
`dogeos-proof-release-v1.json` yourself with the same schema and select it with
`preparation.proofRelease: {manifest, sha256}`. Set `revision` to the
proof-coordinator's commit.

Revision labels are an audit trail, not program identity. Commitments are
injected at build time, so the same commit can build different programs and
different commits can build the same ones. The CLI therefore reports a label that
differs from `revision` and continues. These receipts record the difference:

| Image or output | Receipt field |
| --- | --- |
| Bridge bake | `bakeRevision` in `proof-release-preparation-v1.json` |
| `prover-worker-cuda` | `imageRevision` in `proof-worker-image-check-v1.json` |
| `proof-bundle-publisher` | `publisherImageRevision` in the publication receipt |

The producer and proof-coordinator labels only produce a warning.

These still fail: a missing or malformed revision label, a Worker whose Batch or
Aggregation commitment differs from the bake, and any other identity mismatch
when materials are imported. Commitments do not cover host code such as the
coordinator-to-Worker API, so review the source differences between the commits
before approving a mixed set.

## 3. Import the complete real materials

The two receipts replace the long list of native file and mutable image flags.
The materializers come from the release coordinator image:

```bash
scrollsdk setup proof-materials \
  --generation real --non-interactive \
  --preparation-receipt .data/proof-release-preparation-v1.json \
  --production-worker-receipt .data/proof-worker-image-check-v1.json \
  --chunk-materializer <export-dir>/materialize-chunk-oneshot \
  --batch-materializer <export-dir>/scroll-runtime-materializer \
  --compiler-image '<approved-topology-compiler-image-or-digest>' \
  --materials-dir .data/proof-materials/<release-name> \
  --output .data/proof-materials-<release-name>.json \
  --json
```

The command rejects a preparation/Worker core-SHA mismatch, then performs the
existing strict software identity, Bridge identity, manifest hash, protocol
context, and file-boundary validation. The resulting
`proof-materials-v1.json` remains the input to the normal topology wizard and
compiler.

## 4. Compile an installable real topology

Select `mode = active`, `generation = real`, and initially
`enforcement = observe`, then run the normal generation flow. The publication
command requires the final installable compiler bundle, not a preflight-only
directory, because the compiler-generated tag-5 manifest is one of the 11
Worker program files.

```bash
scrollsdk setup doge-config --proof-topology
scrollsdk setup proof-topology-compile --deployment-dir . --preflight real
scrollsdk setup prep-charts
scrollsdk setup deployment-preflight --json
```

Review the generated configuration before any cluster apply. In particular,
the production Worker digest in the compiler contract must equal the digest in
the checked materials receipt.

## 5. Plan and publish the 11-file program bundle

First run the read-only plan:

```bash
scrollsdk setup proof-bundle-publish \
  --core-dir /path/to/clean/dogeos-core \
  --materials .data/proof-materials-<release-name>.json \
  --topology-bundle .data/generated/proof-topology \
  --proof-aws-config .data/proof-aws.json \
  --json
```

The clean core checkout must be at the same full SHA recorded in the material
receipt. Scrollsdk reads the authoritative 11-entry `BUNDLE_FILES` mapping from
that revision's `tools/real-proving/publish-real-proving-bundle.sh`. It fails if
the upstream contract changed instead of silently publishing an incomplete
layout.

The release key is content-addressed:

```text
<canonical-da-prefix>/proof-programs/<bundle-id>/...
```

`bundle-id` commits to every relative path, SHA-256, and byte length. A retry
therefore writes the same bytes to the same keys; different content receives a
different prefix.

After reviewing the plan, perform the only S3-writing step:

```bash
scrollsdk setup proof-bundle-publish \
  --core-dir /path/to/clean/dogeos-core \
  --materials .data/proof-materials-<release-name>.json \
  --topology-bundle .data/generated/proof-topology \
  --proof-aws-config .data/proof-aws.json \
  --output .data/proof-program-publication-<release-name>.json \
  --aws-profile <profile> \
  --apply --json
```

Scrollsdk always invokes the core publisher with `--skip-bucket-setup`; it
cannot replace or remove the policy of a shared DA bucket. The core publisher
uploads and performs authenticated S3 readback. Scrollsdk then performs an
unsigned HTTP GET of every emitted URL and verifies its SHA-256 and exact byte
length. The publication receipt is written only after all 11 public reads pass.
The Worker bearer token is removed from the publisher environment and is never
part of the program bundle.

### Upgrade genesis: the snapshot bundle

A bridge reopened from carried state (not a fresh genesis) also needs the
converter's `protocol-snapshot-bundle.json` on every Worker that proves bridge
transitions.

1. Set `proofTopology.deployment.upgradeGenesis: true` and compile. The
   compiled Worker contract then passes
   `--upgrade-genesis-snapshot-bundle-json /dogeos/artifacts/protocol-snapshot-bundle.json`,
   the path where the Worker launcher stages published objects. The compiler
   adds the argument only when bridge material is staged.
2. Check the compiled argument before publishing:

   ```bash
   jq -r '.argv | index("--upgrade-genesis-snapshot-bundle-json") as $i
     | if $i then .[$i + 1] else error("snapshot argument missing: recompile") end' \
     .data/generated/proof-topology/prover-worker-v1.json
   ```

   It must print the path above. Publication follows this compiled argument, not
   the `upgradeGenesis` setting: without the argument it publishes the 11
   fresh-genesis objects and reports no error.
3. Put the converter's `protocol-snapshot-bundle.json` beside the protocol
   context the materials receipt records (`bridge.protocolContextPath`), as the
   converter writes them. Its `genesis_state.state_hash` must equal the
   `bridge.genesisStateHash` in the materials receipt; publication refuses a
   bundle from another conversion.
4. Publish as above. Scrollsdk publishes the bundle as a 12th object with the
   core publisher's `--upgrade-genesis-snapshot-bundle`, reads it back
   anonymously, and binds it into the bundle ID and receipt. It refuses a
   publisher that can't do this: a core checkout without the flag, or an image
   without the `dogeos.proof-bundle.upgrade-genesis-snapshot=opt-in` label.

The capacity-manager Worker command then downloads and SHA-256-checks the
snapshot bundle with the other objects. Leave `upgradeGenesis` unset for a fresh
genesis: nothing changes, and the publication stays at 11 objects.

## 6. What remains explicit

After publication, render the Capacity Manager configuration and install it
after the proof services, dstack and Secrets are ready. Use
`scrollsdk capacity-manager probe --kube-context YOUR_CONTEXT` to check runtime
dependencies. Installing the manager can allocate paid GPUs within its policy.
Successful publication and dependency checks are preparation evidence; actual
proof generation and enabling real enforcement require separate acceptance.

## Real published-image regression

The beta.6 experiment release
`v0.3.0-beta.6-proofexp.20261009.1` was consumed successfully on 2026-10-10.
Its [publication workflow](https://github.com/DogeOS69/dogeos-core/actions/runs/37938858630)
and [release manifest](https://github.com/DogeOS69/dogeos-core/releases/tag/proof-release-v0.3.0-beta.6-proofexp.20261009.1)
pin core revision `5c2e9e05ddf4fe17e471b8a02a0cefa2e7d7dec8`.

From this CLI checkout, after building it, run the consumer rehearsal with an
existing public protocol context and SDK checkout:

```bash
node scripts/test-proof-release-e2e.mjs \
  v0.3.0-beta.6-proofexp.20261009.1 \
  /path/to/deployment/.data/protocol_context.json \
  /path/to/scroll-sdk
```

The script creates a temporary deployment, verifies the official release,
executes the actual offline producer, exports materializers, checks the CUDA
Worker, imports real materials and compiles an installable real/enforce bundle.
It uses nonfunctional RPC endpoints and a public fixture submitter address for
compiler runtime inputs. It neither contacts those endpoints nor provisions a
signer. The generated compiler identity is
`.data/proof-materials/software/identity/worker-identity.json`.

The observed run passed producer, export, Worker and material checks first;
final compilation passed after completing the script's runtime fixture and
reusing those generated artifacts. Its bundle revision was
`a84a79fdcb0e05fb9ac835ba9282c0b941693af3d0f018a538f744de464685f2`.
This is real image/configuration evidence, not GPU proof execution, S3
publication, partner acceptance or complete deployment readiness.
