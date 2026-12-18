# Prepare a deployment in explicit stages

For supported public applications on AWS, select [existing ALB references](existing-alb.md) in
`infrastructure.aws.alb`. Final preparation requires bindings for exposed
endpoints; Helm installs bindings without owning the ALB lifecycle.

The optional [DogeOS bridge history service](bridge-history.md) uses the Portal's
shared ALB group and requires explicit history and Activity-enabled Portal images.
Enable it with `bridgeHistory.enabled` before generating values and Secrets.

`setup plan` saves a fresh deployment plan. Twelve stage commands execute only their
selected stage, persist completed steps and stop for external inputs. Run the
commands from the private working directory containing your spec and environment
file. A stage checks its prerequisites and never executes another stage for you.
They do not install Helm releases or claim that a running chain has passed acceptance.

`setup plan` creates a new chain. To change a deployment that is already
prepared, see [Changing a prepared deployment](changing-a-prepared-deployment.md).

The initial plan is written in a temporary sibling directory and published only
after all plan records are saved. If writing fails, rerun `setup plan` with the
same output directory. Bootstrap stages its generated files before publishing
them and rolls back if publication fails. An existing Makefile is preserved,
including with `generate-from-spec --bootstrap --force`, so retrying bootstrap
does not discard operator edits.

The CLI does not create or modify `.gitignore` in generated deployment directories
or bundles. Operators manage Git ignore rules; existing `.gitignore` files are
left untouched. `.scrollsdkignore` remains the CLI deployment-sync exclusion file
and is independent of Git.

After preparation, install the frontend and monitoring releases from the generated
directory with `make install-frontends` and `make install-scroll-monitor`, passing
explicit `KUBE_CONTEXT` and `NAMESPACE`. Monitoring belongs early in the Helm
deployment sequence because it supplies Prometheus Operator CRDs. Proof preparation
initializes the bundled Grafana admin credentials once before binding proof
configuration and preserves them on resume. The `render` stage exports the private
Secret files. `secrets/grafana-admin.env` is uploaded by `setup push-secrets` to AWS
Secrets Manager or Vault, like Dogecoin RPC credentials. The monitor chart's
ExternalSecret synchronizes the referenced Kubernetes Secret; do not upload a
standalone Grafana admin YAML.
See the SDK's `examples/deployment-spec.md` for the two releases' values and
verification. Use the individual installation targets and verify each release
before proceeding.
Once the L2 chain is running, fund the fee-oracle L2 sender named in the stage
report's `feeOracleFunding` entry. It starts with no balance, and no setup step
funds it. See [initial funding](monitoring-balances.md#initial-funding), which
also covers sizing and topping up the Withdrawal Processor fee wallet.

The SDK templates disable Grafana and Dogecoin ingress by default. The CLI
preserves the ingress switches in deployment values; generating domains does
not enable public access. Use local port forwarding, or explicitly configure
and enable ingress in the relevant values file. Existing operator choices are
preserved on regeneration. Blockscout values may be generated for later use,
and installation is explicit. Prepare its database and values, then install
Blockscout and its contract verifier with `make install-blockscout`.
Before final `setup render`, fill the enabled ingress certificate references and
TSO edge network-policy CIDRs in the deployment values. Intermediate chart
compilation inside `setup proof-publish` defers these edge inputs and status-page
reconciliation, while still validating internal callers and enabled isolation.
Local configuration may be edited between stages. Changes to recorded TOML,
genesis or other generated files produce warnings and do not block preparation.
Values YAML and Makefile are checked for existence; their content remains operator-owned.
These defaults come from the committed SDK revision selected by plan/bootstrap;
an older checkout or an existing deployment retains its own settings.

For Reth RPC and bootnode followers, review
[restart on signer rotation](reth-only-peers.md#follower-restart-on-signer-rotation)
when selecting SDK templates and checking generated values. The
`--consensus.exit-on-signer-rotation` flag must not be enabled on sequencers.

The canonical operator spec and environment templates live in the scroll-sdk
repository: [deployment-spec.testnet.example.yaml](https://github.com/DogeOS69/scroll-sdk/blob/v0.3.0-develop/examples/deployment-spec.testnet.example.yaml)
and [deployment.env.example](https://github.com/DogeOS69/scroll-sdk/blob/v0.3.0-develop/examples/deployment.env.example),
with the companion guide `examples/deployment-spec.md`. The CLI keeps test inputs
under `test/fixtures/deployment-spec/`; those are not operator templates.

The SDK example selects testnet production Bridge preparation and active/real/enforce
proofs; it generates real identities from an approved proof release after the protocol
context exists. `setup signer-kit` exports the signer deployment kit; `setup signer-kit-publish` waits
for its publication record. `setup render` regenerates configuration and Secrets
before the final enforcing check; no partner policy receipts are collected.

## Import infrastructure references before planning

After external infrastructure creation, use [`setup import-aws`](import-aws.md)
with an explicit source manifest to fill KMS, role and load-balancer references
from CloudFormation stacks or saved outputs. Preview first; `--write` saves a
private backup and updates the operator spec. This is independent of
`setup aws`, which reads the referenced resources after the plan is saved.

## Prepare the private environment file

Copy `examples/deployment.env.example` from the same scroll-sdk checkout used
for your spec and Helm templates. Copy it to your private directory outside either
checkout, then edit the copy before running plan. For example, with an existing
`/private` directory:

```bash
install -m 600 /path/to/scroll-sdk/examples/deployment.env.example /private/deployment.env
```

Secret assignments are intentionally unusable placeholders; Ethereum RPC entries
start with public provider defaults. Replace them with your production provider
URLs, including any API keys, in this private file. Fill the entries
referenced by your selected spec, and remove unused entries. The full spec
example references the provider variables below; if a configuration branch is
unused, remove its environment references from the spec as well. Planning resolves
the spec's environment references even when a later step would not use them.

| Variables | Where they are used | What the operator supplies |
| --- | --- | --- |
| `ETHEREUM_RPC_URL`, `ETHEREUM_BEACON_RPC_URL` | `ethereumDa.l1RpcUrl`, `ethereumDa.beaconRpcUrl` | Private execution and beacon endpoint URLs for the selected DA network. |
| `FEE_ORACLE_ETHEREUM_RPC_URL` | `feeOracle.ethereumRpcUrl` | Independent Ethereum fee-sampling endpoint; defaults to Ethereum mainnet even for devnet DA. |
| `DB_ADMIN_PASSWORD` | `database.admin.password` | Existing PostgreSQL administrator password. |
| `OWNER_ADDRESS` | `accounts.owner.address` | Public Ethereum/L2 owner or multisig address; no private key. |
| `DEPLOYER_PRIVATE_KEY` | Optional `accounts.deployer.privateKey` import | EVM private key: `0x` followed by 64 hexadecimal characters. The CLI derives the deployer address. |
| `DOGECOIN_EXTERNAL_RPC_USERNAME`, `DOGECOIN_EXTERNAL_RPC_PASSWORD` | `dogecoin.externalRpc` | Credentials for the RPC reached by the operator. |
| `DOGECOIN_CLUSTER_RPC_USERNAME`, `DOGECOIN_CLUSTER_RPC_PASSWORD` | `dogecoin.clusterRpc` | Credentials used by deployed services. |
| `DOGECOIN_FEE_WALLET_KEY` | Optional with helper funding; required with external funding unless `feeWalletKms` is selected | Compressed Dogecoin WIF for the selected network. Omit for a helper-derived local fee wallet, and always omit it with `preparation.bridge.production.feeWalletKms`. |
| `DOGECOIN_SEQUENCER_KEY` | Optional local Bridge `sequencerKeyEnv` | Omit when selecting `sequencerKms`; local mode requires the matching `sequencerPublicKey`. |
| `SEQUENCER_SIGNING_KEY` | Optional `identities.sequencers[0].signer.privateKeyEnv` import | L2 Reth signer private key, distinct from the Dogecoin sequencer key. Omit for create/KMS. |
| `VASTAI_API_KEY` | `preparation.dstack.vastaiApiKeyEnv` | Vast.ai key string; no separate credential file is needed. |
| `DSTACK_DATABASE_URL` | Optional `preparation.dstack.databaseUrlEnv` | Existing `postgresql+asyncpg` connection URL using `ssl`, not `sslmode`. Omit for SQLite or database initialization. |

Environment variable names are selected by the spec; these are the names used
by the shipped examples and this guide. Add an entry for every custom reference.
Adding a variable alone does not select an import operation or override a spec
field: the spec must explicitly reference it. Keep each value on one line, place
comments on separate lines, and do not use shell substitutions. AWS credentials
use the normal provider chain; GCP credential files
and Bridge funding outpoints use their separately declared files.

### Verify database administrator TLS

Database preparation verifies the administrator endpoint certificate and hostname.
For AWS RDS or another private CA, obtain the provider's trusted CA bundle and
make it available to the staged command, for example:

```bash
NODE_EXTRA_CA_CERTS=/private/provider-ca.pem scrollsdk setup aws
```

This extends Node's trust store without disabling verification. Standalone
`setup db-init` also accepts `--ssl-ca <file>` or `[db.admin].SSL_CA`. Do not use
`NODE_TLS_REJECT_UNAUTHORIZED=0` to work around a missing CA. Before using an
existing database for a new chain, back up its application data and reconcile
the explorer database with the intended chain before starting its indexer.

### Optionally supply an existing deployer key

Before the first `setup plan`, uncomment the optional
`accounts.deployer.privateKey: "$ENV:DEPLOYER_PRIVATE_KEY"` entry in your copy of
the SDK spec, and the matching `DEPLOYER_PRIVATE_KEY` entry in your private
`deployment.env`. Replace the environment placeholder with your EVM private key;
Dogecoin WIF and KMS key IDs are not accepted here. Keep the key in the private
environment file, and let the CLI derive its address.

Leave both entries commented to have `setup aws` generate a random deployer identity;
later stages, including `setup genesis`, reuse the saved identity, and a rerun keeps
it. Setting the environment variable alone does not enable import. This choice is
for a fresh deployment; changing it after `setup aws` has prepared the deployer is
not a deployer rotation procedure.

## Ethereum provider Secrets and deployment isolation

Provider URLs remain environment references in the frozen intent and private
Doge config. Local preparation resolves them only when making an RPC request;
`setup gen-secrets` exports resolved URLs to mode-600 files under `secrets/`.
`setup push-secrets` uploads those files and the existing chart ExternalSecrets
supply runtime environment variables. This covers eth-da-submitter, fee-oracle,
l1-interface, withdrawal-processor, proof-coordinator and DA balance monitoring.
Attestation signer configuration is managed separately. Frontend public URLs
never inherit the server provider credentials.

The default AWS prefix is
`dogeos/<eksClusterName>/<namespace>/<metadata.name>` (`namespace` defaults to
`default`). Values generation, `setup upload-secrets` and standalone uploads from the deployment
directory use the same destination persisted in `.data/doge-config.toml`.
Without that file, standalone uploads can read `deployment-spec.yaml`; without
sufficient deployment context or an explicit `--aws-prefix`, they refuse to use
a shared fallback. An explicit `infrastructure.aws.secretsPrefix` is preserved.
If `preparation.secretUpload.awsPrefix` is also set, it must match. Use distinct
explicit prefixes for independent deployments: choosing the same explicit prefix
still authorizes updating the same Secrets. No existing cloud Secrets are renamed
or migrated by changing these defaults.

After editing a provider URL in `deployment.env`, rerun `setup gen-secrets` and
`setup push-secrets` from the deployment directory, then restart the consumers to
load the changed Secret environment. Fee-oracle balance monitoring still uses
the L2 RPC; its fee sampling RPC is independent of that balance check and of DA.

## Commands

The complete bridge-operator sequence (inputs, funding, external Secrets,
installation order, partner handoff, GPU startup and runtime acceptance) is in
[`scroll-sdk/examples/bridge-operator-deployment.md`](https://github.com/DogeOS69/scroll-sdk/blob/v0.3.0-develop/examples/bridge-operator-deployment.md).
`plan` and the twelve stage commands are preparation entrypoints; they do not replace Helm installation
or automatically rent a GPU.


```bash
# From the private working directory containing the edited inputs:
scrollsdk setup plan
scrollsdk setup aws
scrollsdk setup genesis
scrollsdk setup bridge-funding
# Fund the displayed helper address and record helper.txid/vout, then rerun.
# Core distributes to the wallets and funds the final Bridge automatically.
scrollsdk setup bridge-funding
scrollsdk setup protocol-context
# Hand off the context before selecting the approved policy build route.
scrollsdk setup proof-materials
scrollsdk setup policy-prepare
# Import the published expected policy: see cubesigner-preparation.md.
scrollsdk setup proof-publish
scrollsdk setup signer-kit
# Separate explicit publication/handoff; this does not block unrelated render.
scrollsdk setup signer-kit-publish
scrollsdk setup render
scrollsdk setup signer-session  # only when CubeSigner is configured
scrollsdk setup upload-secrets
# Review deployment/Makefile and install releases manually.
```

| Path | Convention | Optional override |
| --- | --- | --- |
| Spec | `./deployment-spec.yaml` | `plan --spec <file>` |
| Private environment | `./deployment.env` when present | `plan --env-file <file>` |
| SDK checkout | `../scroll-sdk` | `plan --sdk-dir <directory>` |
| Output | `./deployment/` | `plan --output <directory>` |
| Saved plan | `./deployment/` | Any stage: `--dir <directory>` (alias `--deployment-dir`) |

Paths are relative to the working directory; keep running plan and stage commands there.
A custom plan output requires the matching `--dir` on each stage. Plan prints that command.
The lower-level `generate-from-spec` command uses the same spec and environment
conventions, writes to `.` by default, and uses `../scroll-sdk` for `--bootstrap`.
It does not search `.env` or `.env.local`; select another filename explicitly.
After entering the generated deployment or its runtime copy, `deployment-preflight` and `monitoring-secrets` use `.` for `--deployment-dir`.
Monitoring reuses the plan's environment-file reference, falling back to
`deployment.env` in the deployment directory only if no reference was saved.

`--env-file` is optional. An absent conventional file permits process-environment
inputs; an explicitly selected missing file is an error. The file is parsed as
`NAME=value` data, never sourced as a shell script. Existing process environment
variables take precedence. The file reference is retained for the later stage commands. Keep it private and
available until preparation completes. Planning resolves spec environment references into a
private intent snapshot; wallet import references still identify environment
variable names resolved at execution time.

Each command returns naturally when its stage is complete or waiting. A successful
`genesis` produces `deployment/genesis.json`, `deployment/genesis.yaml` and their
runtime copies, then stops. It creates no AWS resources and does not prepare KMS
or service signing identities. It reuses the deployer that `setup aws` imported
or generated, so a retry uses the same identity.

| Command | Work performed | Boundary |
| --- | --- | --- |
| `setup aws` | Bootstrap pinned templates, prepare local identities and the deployer (random unless imported), read existing KMS/bucket/Secret/network metadata, resolve external IAM role references, and record bindings. | Runs before genesis; AWS calls are read-only. No resource creation, policy changes, database initialization or GPU allocation. |
| `setup genesis` | Pin the deployer saved by `setup aws`; generate local genesis and contract addresses after AWS resource discovery. | No AWS calls, funding or service identity creation. |
| `setup bridge-funding` | Bind genesis/DA anchor; verify helper funding; invoke Core setup and marked funding; verify all resulting outpoints. | One operator wallet handoff. Setup and Bridge funding broadcast transactions and require manual reconciliation after ambiguous failures. |
| `setup protocol-context` | Generate canonical `.data/protocol_context.json` and its runtime YAML from completed Bridge funding. | Stops before CubeSigner policy builds, proof baking, publication and governance. No funding is replayed. |
| `setup proof-materials` | Import, bake, export and check proof materials. | No policy attachment, artifact publication or session creation. |
| `setup policy-prepare` | Build/import the reviewed policy and emit its handoff. | Independent of proof baking after protocol context; no provider mutation. |
| `setup proof-publish` | Compile expected configuration and publish the selected proof bundle. | Explicit cloud boundary; requires complete material identities and concrete published policy. |
| `setup signer-kit` | Export the canonical signer deployment kit. | Local export only. |
| `setup signer-kit-publish` | Publish the kit or consume its reviewed publication record. | Separate cloud/human handoff; unrelated render/upload can proceed while pending. |
| `setup render` | Render production values and generate private Secrets. | No remote session creation or Helm installation. |
| `setup signer-session` | Validate/reuse or create the role session using the selected mode. | Explicit provider mutation when absent. `--defer-cubesigner` records this work as deferred. |
| `setup upload-secrets` | Upload using the saved destination. Signer Secrets have a separate checkpoint. | `--defer-cubesigner` excludes signer files even if stale files exist locally. |

Follow [CubeSigner preparation and activation](cubesigner-preparation.md) for the
complete workflow. Expected policy preparation does not require attachment approval.
The session step uses role authorization independently of the new attachment;
valid scoped sessions are reused and invalid sessions require explicit recovery.
Production mode delegates to `cubesigner-policy prepare-session`, preserving its
lifetime limits, remote validation and interrupted-creation journal. The maximum
session lifetime is `bridge.cubesigner.runtimeSessionLifetimeSeconds` (below);
no governance handoff is required.
Non-mainnet transport mode reuses existing local role/key/expiry-matching files
or calls `cubesigner refresh-session` when both files are absent; activation verifies
remote session state before installation. Completed session steps are skipped
on retry. An ambiguous transport-mode creation failure requires provider
inspection before retrying.
For session recovery, verify runtime authentication in addition to remote metadata
and expiry. Refreshing a session can advance its state beyond a saved seed, so
preserve the latest private session cache before replacing or deleting its PVC.
Treat startup `sessionKeys` authentication as a separate acceptance check;
rerunning `signer-session` skips a completed step.

When a replacement session is required, in either mode, create an instance
session with `cubesigner refresh-session -N --doge-config .data/doge-config.toml`.
It follows the Core runbook's section "6. Sessions": scope `sign:btc:psbt:doge`,
auth lifetime 300 s, refresh lifetime 86400 s, and the session lifetime in
`bridge.cubesigner.runtimeSessionLifetimeSeconds` (30 days by default). Then upload
only its Secrets with `setup push-secrets --cubesigner-only -N` using the
deployment's saved destination. Stop that signer before privately archiving
`/app/.sessions/main_cs_session.json`, wait for the replacement Secret to
synchronize, rerun activation, and restart the signer. Verify startup and readiness
before completing recovery. Preserve private backups and other instances' sessions.
The command reports the previous session ID; revoke that session once the signer
is ready and signing with the replacement.
Use `signer-session --defer-cubesigner` and `upload-secrets --defer-cubesigner` to proceed
with unrelated services. Deferred steps are recorded as deferred, never completed.
Rerun signer-session and upload without the flag to finish only those steps.

`proof-materials --generation ...` or `--preparation-receipt ...` explicitly selects
the standalone utility. `--non-interactive` alone still resumes the saved stage;
other material flags without an explicit standalone selector are rejected.

Only `scrollsdk/preparation/v8` plans are supported. Older plans must be replaced
by a new plan from the current spec; they are not converted or resumed. `setup apply` is retired;
use the explicit stage commands. Old schemas and incompatible step layouts fail
before resource operations, without modifying the saved plan or state. Preserve
old deployment directories and use their original CLI for recovery; start a new
plan in a separate empty directory for a new deployment.

`setup protocol-context` is an independent handoff boundary. It requires all
Bridge funding prerequisites to be completed and runs only the existing context
generation step. Rerunning a completed stage does not regenerate its artifacts.
The command accepts the same `--dir` / `--deployment-dir` options as other stages.

Saved plans must match the current workflow steps. Older step layouts are not
migrated; incompatible plans fail before execution without modifying the saved
plan or state. Completed steps are skipped on resume except in `setup aws`, which
rechecks every AWS step on every invocation.

For a release requiring an external reproducible policy build (for example,
`tools/cubesigner/build-verifier.sh <commit>`), stop after this context stage and
follow that release's build and governance instructions. Import the reviewed
artifact with `setup cubesigner-policy import` as described in the
[external policy runbook](cubesigner-external-policy.md). That command selects
the external build for the existing `cubesigner-policy-build` preparation step;
it does not mark any workflow step complete or grant approval. On resume, the
step revalidates the imported artifact and current context instead of exporting
a compiler image. Do not use an incompatible compiler to advance a checkpoint.


Planning validates the spec and pinned SDK templates, writes the private plan,
and lists local, read-only, cloud and chain steps. It does not provision resources
or send transactions. Running a stage authorizes its operations listed
in that saved plan, including expressly selected runtime publication and test-helper
broadcasts. In the default managed-helper production path, the operator funds the helper
once; the CLI verifies that payment and invokes Core to broadcast distribution
and marked Bridge funding. The explicit external path only verifies payments
made by the operator.

The output directory must be empty. Keep it outside a source checkout. Plans,
resolved intent, state and logs live under `.scrollsdk/`; these may contain
credentials and must not be published. The workflow uses private directory/file permissions; operators must exclude
the directory from Git themselves. The terminal/JSON summary excludes credentials.

## Additional spec intent

The existing `identities`, `proofTopology`, image pins and service configuration
remain required. `templates` is optional: plan locks the committed HEAD of
`--sdk-dir`; `templates.sdkRevision` is an explicit full-commit override. Preparation
uses that frozen revision even after the checkout changes. Add `preparation`, with explicit operations and
external file references. Paths are relative to the deployment directory unless
absolute; they are not relative to the source spec. Material files may arrive
after planning. Signer identities belong in the `bridge.attestation.signers`
list and must be filled before plan. Copy the paired attestation/transport public
keys from approved Governance records; no descriptor file handoff is required.
Governance API synchronization is not part of this workflow: the operator copies
approved public identities into the spec. Names must be unique stable identifiers;
both keys must be distinct compressed secp256k1 public keys. The network is
inherited from `dogecoin.network`.

`bridge.attestation.signers` is the initial member list. Every entry participates,
and list order fixes the Bridge public-key order. `bridge.attestation.threshold`
defines the required signature count; the member count is derived from the list.
There is no separate `initialKeyset` or `signerIds` selection in the spec.
Plan freezes these public identities along with the rest of the intent.
Preparation writes the Bridge keyset and TSO signer directory from the same
ordered list without waiting for descriptor files. Later rotations are chain
state, not changes to this bootstrap list.
User-supplied artifacts are inputs, not generated facts.

A production Bridge example (replace public-key placeholders before planning):

```yaml
bridge:
  attestation:
    signers:
      - name: partner-a
        attestationPubkey: REPLACE_WITH_PARTNER_A_ATTESTATION_PUBLIC_KEY
        transportPubkey: REPLACE_WITH_PARTNER_A_TRANSPORT_PUBLIC_KEY
        transportMldsaPubkey: REPLACE_WITH_PARTNER_A_ML_DSA_65_TRANSPORT_PUBLIC_KEY
      # Add one entry per approved signer.
    threshold: 1
  cubesigner:
    identity: {roleId: REPLACE_WITH_EXISTING_CUBESIGNER_ROLE_ID}
    # Optional. Reviewed maximum signer session lifetime in seconds (default 2592000).
    # runtimeSessionLifetimeSeconds: 2592000
  recovery:
    # HASH160 slot hashes from the holders' hash cards, in slot order; never public keys.
    slotHashes:
      - REPLACE_WITH_RECOVERY_SLOT_HASH_1
      - REPLACE_WITH_RECOVERY_SLOT_HASH_2
      - REPLACE_WITH_RECOVERY_SLOT_HASH_3
    threshold: 2
    timelock: 10000000 # Replace with the reviewed absolute Dogecoin block height.

preparation:
  bridge:
    mode: production
    image: dogeos69/bridge-genesis-tools@sha256:1de7db81356ea733fe4194e3813dd05b29b6028e27941272d2c3f1f1848b06fb
    fundingFile: .scrollsdk/inputs/bridge-funding.json
    production:
      funding: helper # Default for new plans; requires a reviewed fixed Core helper image.
      sequencerKms: {action: reuse, keyId: alias/dogeos/ENV/bridge-sequencer}
      # Optional: hold the fee wallet in KMS (Core v0.3.0-beta.10 or later).
      # feeWalletKms: {action: reuse, keyId: alias/dogeos/ENV/fee-wallet}
      # Without it, DOGECOIN_FEE_WALLET_KEY in deployment.env preserves an existing wallet;
      # otherwise Core derives it from a private, deployment-specific helper seed.
      ethereumAnchor:
        blockTag: finalized
  proofMaterials:
    mode: existing
    receipt: .data/proof-materials-v1.json
```

The image digest above is the temporary amd64 build `test-pr1573-3ca0cf16f`,
verified against a disposable regtest node after the Core #1573 marker fix.
The old `v0.3.0-beta.6` helper emits a 71-byte funding payload instead of the
required 73 bytes and must not be used for this path. Select and review the
intended release for your environment; this example does not change an existing
plan's frozen image or funded outpoints. Select
`bridge.cubesigner.identity: {roleId: ...}` (plus `keyId` for multi-key roles);
plan uses the authenticated `cs` CLI to query membership and normalize/freeze the
TEE public key. An explicit `bridge.cubesigner.publicKey` remains supported.
`bridge.cubesigner.runtimeSessionLifetimeSeconds` is the reviewed maximum lifetime,
in seconds, of the signer's role session created by `setup signer-session`
(`cubesigner-policy prepare-session`), following the Core runbook's section
"6. Sessions". It is optional, must be an integer from 300 to 7776000 (90 days), and defaults to
2592000 (30 days); `setup signer-session` reports when the default is used. It is copied to `[cubesigner]` in `.data/doge-config.toml` when
set, and `verify-activation` rejects a runtime session whose total lifetime exceeds
it. The auth (300 seconds) and refresh (86400 seconds) lifetimes are fixed. The recovery
threshold and future block-height `bridge.recovery.timelock` must also be explicit.

From Core `v0.3.0-beta.11` (#2051) the bridge script's recovery branch holds
only `bridge.recovery.slotHashes`: the `HASH160` of each holder's compressed
public key, 40 lowercase hex, in slot order. Each holder creates their key
offline and hands over only its hash card (`scrollsdk helper recovery-key`
writes `recovery-slot-hash.json`); recovery public keys are never collected or
configured, and a key-shaped value is refused. The plan refuses what Core would
refuse at genesis: duplicate slots, a threshold outside 1 to the slot count,
more than 13 attestation keys and slots together, a recovery scriptSig above
1,650 bytes, and a slot that is the hash of an attestation, TEE or proposer key
or of its negation. A mainnet Bridge needs at least 3 slots and a threshold of
at least 2. Replacing a recovery holder needs a new genesis. A spec that still
sets `bridge.recovery.publicKeys` is refused. Attestation public keys and their order come from
`bridge.attestation.signers` and the selected initial keyset. Recovery and TEE keys are never
derived from `bridge.seedString` in production mode. Omit that test-helper field
from a production spec. Helper funding uses a random seed saved privately in
`.data/bridge-helper-seed`, separate from the independently managed Bridge keys.

Core accepts a genesis recovery timelock only between the genesis anchor height
plus 259,200 blocks and the anchor plus 525,600 blocks, inclusive. The anchor is
the block that confirms the genesis sequencer output. A saved plan cannot change
the timelock, so a new production `setup plan` first checks the network of
`dogecoin.externalRpc` (or `dogecoin.rpc`), reads its height and refuses a
timelock outside the window for the earliest possible anchor, the next block.
With `funding: external` it checks only the upper bound and a future height,
because a sequencer output already in a block keeps its own anchor. Planning a
production Bridge therefore needs a reachable Dogecoin RPC; rerunning `setup plan`
on a saved plan does not repeat the check. `setup bridge-funding` checks the
timelock against the earliest possible anchor again before it asks for a payment
or lets the helper broadcast, and against the actual anchor once the sequencer
output is confirmed. Leave margin for funding delays: the anchor only moves later
while the timelock stays fixed.

The two Dogecoin wallet identities are distinct from the L2 Reth signer and the
Ethereum DA/fee-oracle identities. With
`images.services.withdrawalProcessor: {repository: dogeos69/withdrawal-processor, tag: v0.3.0-beta.6-kms}`,
select `sequencerKms: {action: reuse, keyId: <key ARN or alias>}`. `setup aws`
reads and pins the existing key ARN and compressed public key locally. It does
not create a key, assign an alias or grant permissions. The externally supplied
`infrastructure.aws.roles.withdrawalProcessor` must already allow the required
KMS signing operations and any selected proof-store access. Region defaults to
`infrastructure.aws.region`; `awsProfile` is optional. No sequencer private key
is exported or requested. See [external workload roles](#external-workload-iam-roles-and-signing-keys).

`sequencerKms` is mutually exclusive with `sequencerPublicKey` and
`sequencerKeyEnv`. Local sequencing still accepts that pair. For the fee wallet,
optionally set `DOGECOIN_FEE_WALLET_KEY` in the private environment file when using
helper funding; external funding requires it. If omitted with helper funding,
the wallet is deterministically derived from the saved helper seed. Spec fields
`feeWalletPublicKey` and `feeWalletKeyEnv` are not accepted. `setup bridge-funding` validates its
compressed WIF and Dogecoin network, derives the public key and funding address,
and pins that public identity in `.data/bridge-fee-wallet.json` at the start of
`bridge-funding`. No private key is written to that record. Resume rejects a changed
fee-wallet key so funding cannot silently switch to another wallet.
Runtime native TOML receives `[sequencer_signer_kms]` with `key_id`, `region` and
`expected_pubkey`; the sequencer WIF entry is absent from Secrets/ExternalSecrets.
Core may rewrite its construction manifest during funding; the CLI restores the
pinned KMS backend after both helper actions and never invents a sequencer WIF.

### Fee wallet in KMS

Core v0.3.0-beta.10 and later sign fee inputs with an AWS KMS key
(`[fee_signer_kms]`). Select it with
`feeWalletKms: {action: reuse, keyId: <key ARN or alias>}` (optional `region`,
`awsProfile`), next to `sequencerKms` or `preparation.proofAws`, which bind the
withdrawal-processor workload role. Create the key with the pack's
`signing-key.yaml` and pass its ARN to `application-roles.yaml` as
`FeeWalletKeyArn`, which grants that role `kms:Sign` and `kms:GetPublicKey` on
it. The key must differ from the Bridge sequencer key.

`setup aws` reads the key once (`ECC_SECG_P256K1`, `SIGN_VERIFY`, enabled) and
pins its ARN and compressed public key in `.data/bridge-fee-wallet-kms.json`;
`bridge-funding` derives the funding address from that public key and pins it
in `.data/bridge-fee-wallet.json` like a local wallet, so resume still refuses a
different wallet. Do not set `DOGECOIN_FEE_WALLET_KEY` at the same time. Helper
funding pays the ten fee-wallet outputs to the KMS address instead of a
seed-derived key. Native TOML receives `[fee_signer_kms]` and
`fee_signer_address`; the fee WIF is absent from generated Secrets and the
ExternalSecret. Withdrawal-processor startup signs one throwaway spend, so a
missing grant fails at startup rather than at the first withdrawal.

Moving a running deployment from a local fee key to KMS is a fee-wallet
replacement with a sweep (Core `docs/runbooks/fee-wallet-replacement.md`), not a
spec edit on resume.

Plan makes no KMS calls; `setup aws` reads and pins the declared KMS keys. AWS
access and runtime signing require a live deployment test in addition to the
local adapter tests.

## Production funding and resume

New `setup plan` plans default to `preparation.bridge.production.funding: helper`.
The choice is frozen into the plan. Existing plans without that field retain
external funding; they are not silently migrated after outpoints or bridge
addresses have been fixed. Use a new deployment directory for a different
funding path. This creates a different sequencer outpoint, namespace and bridge.

**Release prerequisite:** the old beta.6 image emits the obsolete
71-byte marker (`6a4701` + 70 zero bytes), but its protocol decoder requires
73 bytes (`6a4901` + 72 zero bytes). The CLI blocks that known image before
helper funding. Select a reviewed fixed Core release before using this path.
The isolated Docker test reproduces the bug with the old image and passes the
full funding verification with the fixed temporary image shown above. Run it
against a candidate digest with `RUN_HELPER_DOCKER_TESTS=1
HELPER_DOCKER_IMAGE=dogeos69/bridge-genesis-tools@sha256:... yarn mocha
test/utils/preparation-helper.test.ts`. Confirmation alone is insufficient;
the generated marker and all funding outputs must also pass validation.

With a compatible image, the operator sequence is:

1. Run `scrollsdk setup bridge-funding`. The CLI keeps the KMS/local sequencer,
   TEE, attestation and recovery identities selected by the spec. It supplies
   their public keys to Core. For the fee wallet, a `feeWalletKms` key or an
   existing `DOGECOIN_FEE_WALLET_KEY` is preserved; otherwise Core derives a
   local key from the saved helper seed. No private Bridge keys are generated by helper.
2. Send the displayed amount to the displayed helper P2PKH address. This is an
   ordinary payment; the operator does not construct an OP_RETURN. The requested
   amount includes sequencer funding, ten fee-wallet outputs, bridge funding and
   both transaction fees. Fees for the operator's payment are additional.
3. In `deployment/.scrollsdk/inputs/bridge-funding.json`, supply only:

   ```json
   {
     "helper": {
       "txid": "REPLACE_WITH_HELPER_FUNDING_TXID",
       "vout": "REPLACE_WITH_OUTPUT_INDEX"
     }
   }
   ```

   Replace `vout` with the actual numeric output index paying the helper.
   A decimal string such as `"0"` is also accepted. Transaction IDs may include
   a `0x` prefix; the CLI normalizes the input before querying RPC or saving facts.
   The helper input itself does not need to be vout 0.
4. Rerun `scrollsdk setup bridge-funding`. After confirmation checks, Core
   broadcasts its setup transaction: sequencer at **vout 0**, ten fee-wallet
   outputs, and helper-controlled funds reserved for Bridge funding. The CLI
   derives the final bridge address, invokes Core `fund-bridge`, and verifies
   the marked Bridge output. Test deposit-seed transactions are disabled.
5. Continue with `scrollsdk setup proof-materials`. No additional funding
   txid/vout needs to be entered. All child outpoints are recorded by Core.
   Core's helper pays the sequencer output to the sequencing key's P2PKH. The
   CLI therefore records `defaults.migrateSequencerTwoOfTwo = true` in
   `.data/doge-config.toml`, and `setup prep-charts` sets the Withdrawal
   Processor's `migrate_sequencer_two_of_two`: the opening WF spends the P2PKH
   seed and pays output 0 to the sequencing 2-of-2. Until that WF confirms, the
   sequencing key alone can spend the seed. External funding has no such
   window, because its seed is the 2-of-2 from the start.

Keep `.data/bridge-helper-seed` private and backed up: it controls helper change
and, when no external or KMS fee key was supplied, the fee wallet. Generated
runtime Secrets contain the fee-wallet WIF, unless it is in KMS, and follow the
normal `upload-secrets` path;
the helper seed is not uploaded as a runtime Secret. Changing or removing the
original wallet identity on resume is rejected.

Core setup/funding are broadcasts, not safe-to-repeat rendering commands.
Completed steps are skipped. An interrupted/failed broadcast becomes
`recovery-required`; inspect the private logs and on-chain results before
reconciliation. Do not delete workflow state or blindly repeat `setup`.

### Explicit external-wallet funding

Set `preparation.bridge.production.funding: external` to retain the manual
sequencer/fee-wallet and marked Bridge funding handoffs below.

Supply the actual sequencer output index; the CLI accepts zero and nonzero
indices without an opt-in flag. Address, amount, confirmations, unspent status
and canonical-chain checks remain enabled. Never relabel an existing output.

Some beta.6 WP builds compare the genesis output index against a compiled
circuit default of zero. Accepting an input here does not establish compatibility
with the selected WP/proof release. Helper distribution avoids this mismatch by
constructing its sequencer output at vout 0.

The beta.6 production order is defined in
[core's pinned production guide](https://github.com/DogeOS69/dogeos-core/blob/56007d3c413ad07f33d0e08b272004089c911f78/docs/bridge-genesis-deployment.md).
The workflow:

1. Projects the declared public signer identities and prepares service identities,
   actual L2 genesis and protocol seed.
2. Checks the Ethereum RPC chain ID, selects the finalized DA boundary once
   (transaction index 0), and persists its exact height/hash. Explicit historical
   block/index overrides remain available; an unavailable finalized tag never
   falls back to latest. Resumes reuse the saved boundary.
3. Displays the independently managed sequencer and fee-wallet addresses and
   required amounts. The genesis sequencer output must be exactly **42,069,000
   satoshis (0.42069 DOGE)**. Fund them using the deployment wallet.
4. Reads the operator's outpoints, checks the live unspent outputs, raw transaction
   IDs, exact scripts, amounts, confirmation depth and active-chain block anchors.
5. Runs the core namespace and bridge-artifact tools against that verified
   sequencer outpoint. No placeholder namespace is presented as a funding target.
6. Displays the final Bridge address and the required funding marker. Waits for
   a confirmed marked funding output, verifies it, then completes the funding stage. The next explicit command,
   `setup protocol-context`, exports protocol context; subsequent proof stages prepare and publish configuration.

The default funding input is `.scrollsdk/inputs/bridge-funding.json`; omit
`fundingFile` unless a custom location is needed. No file is required at plan
time. `setup bridge-funding` creates it at the funding wait and prints both wallet addresses,
amounts and a JSON template. Fill only real outpoints, then rerun `scrollsdk setup bridge-funding`:

```json
{
  "sequencer": {"txid": "REPLACE_WITH_SEQUENCER_FUNDING_TXID", "vout": 0},
  "feeWallet": {"txid": "REPLACE_WITH_FEE_WALLET_FUNDING_TXID", "vout": 1}
}
```

The `sequencer` address in that report is not the sequencing key's own
address. It is the sequencing 2-of-2,
`P2SH(OP_2 <TEE key> <sequencing key> OP_2 OP_CHECKMULTISIG)`, built from the
TEE public key and the sequencing (proposer) public key, so neither key can
spend the genesis sequencer output alone. Pay exactly 42,069,000 satoshis to it.
The CLI rejects an output that pays the sequencing key's P2PKH. The sequencing
key must be compressed and must not also be the TEE key or an attestation,
recovery or fee-wallet key.

After the final Bridge address has been generated, add a `bridge` entry with its
funding `txid` and `vout`. The CLI obtains amounts, raw transactions and block
facts from the RPC; users do not hand-edit generated TOML. The RPC must support
`gettxout`, historical `getrawtransaction`, `getblockheader` and `getblockhash`.
Use an appropriately indexed Dogecoin node.

Bridge funding must contain exactly one zero-value OP_RETURN output with the
recommended core marker: script `6a4901` followed by 72 zero bytes. The pause
report includes the full script. An ordinary payment to the Bridge address or a
deposit transaction is not accepted as initial Bridge inventory. This adapter
requires the recommended marker rather than accepting arbitrary WF-shaped
payloads. It also rechecks the sequencer anchor, fee-wallet funding and future recovery
timelock before accepting Bridge funding.

The verified funding output is the opening WF's custody. The CLI records its raw
transaction and output index as `opening_bridge_custody` in
`.data/output-withdrawal-processor.toml`, and `setup prep-charts` writes that
list into the Withdrawal Processor configuration. The Withdrawal Processor
refuses to start a genesis deployment without it; every later WF spends its
parent's single custody output, its deposits and a rotation's liveness input, so
put the full initial Bridge balance into this funding output.

A chain that already runs with a P2PKH sequencing output keeps it until an
operator moves it: `setup prep-charts` warns and changes nothing. To move it,
follow Core's sequencing 2-of-2 runbook (new releases first, then the policy
attach with the Withdrawal Processor paused), and for its last step set
`defaults.migrateSequencerTwoOfTwo = true` in `.data/doge-config.toml` and run
`setup prep-charts`. Leave the setting in place afterwards. The Withdrawal
Processor configuration keeps `migrate_sequencer_two_of_two` once it is written,
and `setup prep-charts` reads it back, so a doge-config.toml regenerated from a
spec does not move the chain off the 2-of-2.

A deployment that an earlier CLI release prepared with a P2PKH sequencer output
and that has not built its opening WF yet needs no runbook: set
`defaults.migrateSequencerTwoOfTwo = true` before the first start, and the
opening WF pays output 0 to the 2-of-2. This applies to helper funding. In
external funding mode `setup bridge-funding` accepts only a sequencer output
that pays the 2-of-2: a P2PKH output recorded by an earlier release is refused
with a new funding request, so record a new sequencer output that pays the
2-of-2 address it names.

No automatic wallet scan or wallet signing/broadcast is performed in external
funding mode. The external wallet constructs and sends the payments. Confirmation waits
return a resumable result instead of holding an interactive prompt open.

## Test-helper compatibility

Choose `preparation.bridge.mode: helper` only for testnet/regtest experiments.
Mainnet network/environment selection rejects this mode. The existing
`generate_test_keys` helper still requires funding its seed-derived P2PKH helper
address, followed by configured `base_funding_utxos`; beta.6 does not remove that
requirement. It is explicitly described as test scaffolding in core.

Supply `helper: [{"txid": "...", "vout": 0}]` in the same funding input file.
The adapter validates the UTXOs and writes `[[base_funding_utxos]]` into
`.data/setup_defaults.toml`, including the verified amount and raw transaction.
It then invokes the existing setup/fund phases. The seed is passed through a
private environment variable, not a command-line argument.

These helper phases broadcast transactions and cannot safely be replayed after
an ambiguous failure. Such a failure returns `recovery-required`; rerunning the
stage does not send another transaction. Inspect on-chain results and partial
artifacts before performing an explicit recovery outside the normal fresh-flow
interface. There is deliberately no force-retry switch for broadcasts.

## Optional preparation operations

For AWS deployments, the infrastructure owner prepares separate DA and proof
buckets, versioning, retention and delivery policies. `setup aws` reads bucket
regions and derives the corresponding local endpoints. It does not audit or
change public-read policy. External signers still need reachable artifact URLs.
`preparation.archive.action: configure` remains accepted as a declaration of
external ownership; its legacy publicRead hint does not provision permissions.

### External workload IAM roles and signing keys

Prepare resources independently using the [CloudFormation templates](../infrastructure/aws/cloudformation/README.md)
or an established infrastructure workflow. Copy stable resource references into
the spec. `infrastructure.aws.roles` accepts `ethDaSubmitter`, `feeOracle`,
`sequencers` (an index-to-ARN map), `proofCoordinator`, `withdrawalProcessor`, and
`dstackController` when those workloads are selected. `externalSecrets` is optional
and records the separately installed reader reference.

`setup aws` reads resource metadata and binds it to local configuration. It does
not audit IAM trust, simulate permissions, inspect bucket policies/retention, or
validate AWS network routing/certificates. Resource creation and permissions
belong to the external infrastructure templates. Format/required-field checks,
provider read errors and preservation of a previously pinned public identity
remain CLI responsibilities. Historical roles are referenced without takeover.

Use `action: reuse` and `kms.keyId` for AWS signing identities, and `keyId` for the Bridge key and the optional fee-wallet key.
An ARN, key ID or existing alias may identify the key; the resolved ARN/public key
is pinned and an alias retargeting cannot silently rotate a prepared identity.
Local nodekeys and local accounts may still be generated during this stage.
Only `awsProfile` remains applicable under `preparation.awsIam`; name/path/tag and
permissions-boundary management belong to infrastructure templates.

Bucket policy, versioning, retention and proof credential initialization belong
to the infrastructure owner. The CLI reads bucket regions and Secret metadata;
render does not inspect Secret contents or require an AWSCURRENT metadata gate.
Controller credential imports and database initialization remain later stages.

| Spec field | Effect |
| --- | --- |
| `archive.action: configure` | Read the existing bucket region. Never create or change the bucket. Optional `awsProfile`. |
| `proofAws.action: reuse` | Read the existing bucket and Secret metadata and generate `.data/proof-aws.json`. Select `existing-public-s3` or `existing-gateway`; configure delivery externally. Optional `secretName` selects an existing Secret. |
| `proofMaterials.mode: mock` | Invoke the material tool using the topology compiler pin and explicit `mockWorkerImage`, then derive topology identities from the receipt. |
| `proofRelease` | Select a version. Plan downloads the official manifest/checksum and freezes compiler/Worker pins; `setup proof-materials` runs the context-bound producer, exports materializers and checks the CUDA image before importing real materials. |
| `proofMaterials.mode: real` | With `proofRelease`, consume the generated receipts and materializers. Without it, import explicitly supplied `preparationReceipt`, materializers and Worker receipt. |
| `proofMaterials.mode: existing` | Consume the specified receipt; without a receipt, consume the explicitly staged compiler identity and existing topology. Production acceptance still depends on final proof checks. |
| `proofPublication` | Publish the manifest selected by `release` and `releaseSha256`, then reconcile values again with the publication receipt. Uses proof AWS resource facts. An empty object selects publication from `proofRelease`; an explicit release/hash pair remains supported. |
| `dstack.mode: import` | Import the selected `providers` and credential file/environment references; optional project/GCP project; does not rent GPUs. |
| `dstack.mode: external` | Use externally managed controller credential Secrets; does not import provider credentials. |
| `dstack.databaseUrlEnv` | Import an existing PostgreSQL asyncpg URL through an environment variable; mutually exclusive with `initializeDatabase`. |
| `dstack.initializeDatabase` | Initialize dstack on the existing PostgreSQL server; does not create a cloud database service. |
| `databases: [blockscout]` | Initialize Blockscout on the configured existing PostgreSQL server. |
| `inputs` | Import explicitly declared external runtime files as `source`/`destination` pairs; cannot replace managed Bridge or deployment state. |
| `secretUpload` | Upload generated Secrets using the selected existing provider; AWS region is required (or inherited from infrastructure); dstack upload requires an explicit Kubernetes context. |

For example, enabling dstack in the spec also requires declaring its preparation
mode. For an imported Vast.ai credential:

```yaml
preparation:
  # ...bridge and proof inputs as above; public signer identities belong in bridge.attestation.signers...
  dstack:
    mode: import
    providers: [vastai]
    vastaiApiKeyEnv: VASTAI_API_KEY
    initializeDatabase: true
```

PostgreSQL mode requires either `initializeDatabase: true` or `databaseUrlEnv`.
SQLite mode needs neither. External credential mode still requires an actionable
database configuration; it only delegates controller credentials to existing Secrets.

Receipt-derived topology currently requires an S3 proof artifact store. For a
local-filesystem proof store, supply an existing explicit topology and compiler
identity without a material receipt.

Real proof baking is performed by `setup proof-materials` using the selected producer image.
CubeSigner account/session authorization remains an owner operation. CubeSigner
policy Wasm building is a separate `setup cubesigner-policy build` command using
a pinned private GHCR compiler image. The compiler takes only an output directory;
the CLI verifies the exported Wasm and its SHA-256 and writes a v2 build receipt.
See [the CubeSigner setup guide](setup-order.md#cubesigner-wasm-preparation-and-attachment)
for registry authentication and the implemented interface. For staged deployments
with `bridge.cubesigner` configured (except explicit `mode: transport_only`),
`setup policy-prepare` prepares the policy Wasm using the selected build
source. The default is `setup cubesigner-policy build`; an explicit
`setup cubesigner-policy import` selection reuses a verified external artifact.
Neither preparation route publishes or attaches a policy.

The proof release manifest does not select the private policy compiler. On the
first run, the stage writes `.scrollsdk/inputs/cubesigner-policy/compiler.json`
under the deployment directory and waits. Replace its placeholders with the
immutable compiler image reference and full Core commit supplied by the approved
Core release owner:

```json
{
  "compilerImage": "ghcr.io/dogeos69/cubesigner-policy-compiler@sha256:REPLACE_WITH_RELEASE_IMAGE_DIGEST",
  "expectedCoreRevision": "REPLACE_WITH_RELEASE_CORE_COMMIT",
  "sourceRepo": "REPLACE_WITH_LOCAL_CORE_CHECKOUT_CONTAINING_THAT_COMMIT"
}
```

`sourceRepo` is a local Core checkout, absolute or relative to the deployment
directory. The stage uses it only to check that the commit contains core #1712
(the policy reader fix). It checks again before reusing an earlier export, so a
pre-#1712 policy must be rebuilt in a new output directory.

These are release provenance, not values an operator invents or the proof
producer's image digest. Authenticate Docker to private GHCR with a token granting
`read:packages`; keep the token out of this file. Rerun `scrollsdk setup policy-prepare`.
The compiler exports offline, checks the image revision and Wasm checksum, and
writes `.data/cubesigner-policy/{cubesigner_verifier_policy.wasm,cubesigner_verifier_policy.wasm.sha256,build-receipt.json}`.
An interrupted step reuses a matching verified export; conflicting output is never
overwritten. Earlier staged plans acquire this local step without replaying
genesis, AWS resource discovery or funding. No spec structure change is needed.

`.data/cubesigner-policy-governance-handoff.json` records build provenance only.
After the authorized publisher returns a concrete version, use
`cubesigner-policy prepare-input` and `prepare` from the
[linked workflow](cubesigner-preparation.md). This derives and validates expected
inputs without fabricating an attachment receipt. `proof-publish` imports them
into managed configuration without changing frozen intent or genesis.

Existing verified `receipts.json` remains supported by `reconcile` and retains its
strict meaning. Do not rename operation records or populate an attachment with
an unexecuted approval. Council review, identical-request execution and fresh
activation verification gate signer installation, not configuration generation.

The workflow does not create an EKS cluster, rent GPU capacity or install releases.

## State and outcomes

JSON output returns `stage`, `status`, `currentStep`, `completed`, `nextCommand`
and optional `waiting` instructions; the response's `warnings` lists detected
local file changes. Exit codes: `0` for `stage-complete` or
`prepared`, `2` for `waiting`, and `1` for failure or `recovery-required`.
`stage-complete` means only the selected stage is complete. `prepared` means all
selected stages are complete; running-service acceptance remains separate. A wait or
failure reports the same stage as the next command. A successfully printed JSON result with
`status: waiting` is not a completed deployment.

Each completed step and artifact fingerprints are saved before proceeding.
Missing recorded artifacts stop the workflow with `recovery-required`; restore
them from a backup before retrying. Completed steps are not replayed to recreate
lost credentials, transactions or generated files. Content changes remain advisory:
warnings name files without printing their contents. Operator-owned
`values/*.yaml` (including nested YAML files) and `Makefile` are tracked for
existence, while edits to their content remain permitted.
External funding and governance inputs remain editable under `.scrollsdk/inputs/`.

The saved `plan.json` and `intent.json` are immutable. Changes to either stop
execution before resource operations. Resume reads the saved intent, not the
original source spec. Changing deployment intent requires a separate plan in a
new directory; it is not an in-place upgrade or key rotation.

`setup aws` always repeats resource reads and local role binding,
even after a successful run. It reuses saved signing keys and credentials and
refreshes externally managed role references without inspecting their policies. It does not replay genesis, funding or signer
sessions. Starting a new AWS attempt invalidates the previous AWS completion;
if this attempt fails, dependent stages remain blocked until AWS succeeds.
Missing recorded identity files still require recovery from backup. Runtime
configuration pins the existing key ARN rather than following a mutable alias;
resource discovery never creates a replacement key or alias.

An apply lock excludes concurrent stage execution. After an abrupt termination,
inspect the lock's host/PID and child/provider activity before removing a stale
lock; interrupted broadcasts remain blocked regardless. Runtime deployment
acceptance remains separate. The retired `setup apply --refresh-runtime` path
and automatic plan migration are not supported.

## Contracts configuration source

Final `setup render` packages the current `config.public.toml` and
`config-contracts.toml` into `values/scroll-common-config.yaml` and
`values/scroll-common-config-contracts.yaml`. These are the two TOML wrappers
consumed by the contracts Helm release. Packaging validates both sources before
replacing either wrapper and does not regenerate genesis or read private
`config.toml` into Helm values. The legacy `setup gen-l2-artifacts` path uses
the same packaging helper, including when a custom values directory is selected.

The contracts portion of generated `config.toml` follows
[`docker/templates/config.toml` at contracts rc.5](https://github.com/DogeOS69/scroll-contracts/blob/be94674ec64383c1cea61770e64d3b1586bd298e/docker/templates/config.toml),
checked against that revision's `Configuration.sol`, `GenerateGenesis.s.sol` and
`DeployScroll.s.sol`. The generator supplies the following values; operators
should not have to copy protocol addresses into the spec:

| Input | Generated configuration |
| --- | --- |
| Canonical protocol defaults | All six `contracts.overrides` predeploy addresses, including the message queue and gas oracle |
| Stable genesis timestamp | `genesis.TIMESTAMP = 0`, never the generation time |
| Spec supply intent | `genesis.L2_MAX_NATIVE_DOGE_SUPPLY`, using the existing `genesis.maxEthSupplyWei` input name |
| Gas policy | Explicit genesis gas limit and base fee; Galileo scalars and penalty factor; L2 system-config base fee overhead |
| Prepared identities | Genesis uses deployer/owner inputs. The isolated generator config uses the deployer for the shared reader's mandatory Fee Oracle address; this does not become the runtime Fee Oracle identity. The AWS stage prepares the actual service identity |
| Fee-vault withdrawal destination | Required: `contracts.feeVaultDogeRecipientAddress` is a Dogecoin P2PKH address. Plan rejects a missing or invalid recipient before SDK resolution, CubeSigner lookup or proof-release downloads; each stage also rejects saved plans missing it before running any step. The CLI validates the network and derives its hash160 for `FEE_VAULT_DOGE_RECIPIENT_ADDR`. This is not an EVM account or an automatic choice of the Bridge fee-wallet. |
| Fee-vault genesis/bootstrap recipient | Optional: `contracts.l1FeeVaultAddress` projects to `L1_FEE_VAULT_ADDR`; defaults to `0x0000000000000000000000000000000000000001`. Use a nonzero 20-byte hex address only when deliberately preserving a previous genesis input. It is temporary: contract initialization replaces the vault recipient with `FEE_VAULT_DOGE_RECIPIENT_ADDR` before routing withdrawals through the adapter. Changing it changes genesis; create a new preparation plan and regenerate all artifacts consistently. Do not patch genesis storage directly. |
| Optional components | Blockscout database, explorer verification, Ethereum devnet and public service hostnames are configured only for the selected components |

Keep the fee-vault recipient key under separate custody. The spec needs only its
public receiving address; services and attestation signers do not need that key.
An omitted recipient retains the upstream template's zero placeholder and emits
a warning: it must be selected before deploying L2 contracts.

`setup gen-l2-artifacts` passes `config.toml` to
`dogeos69/scroll-stack-contracts:gen-configs-dogeos-v0.3.0-rc.12`. The contracts
image produces `genesis.yaml`; the CLI checks mandatory predeploy code before
copying the result to `values/genesis.yaml`, and requires the rc.11+
hash-chain `L2MessageQueue` runtime (1,215 bytes) at `0x5300…0000`. It never synthesizes or patches
contract bytecode or genesis storage. A regression fixture records every field
and predeploy address from the pinned contracts template, with explicit
exceptions for optional components. The rc.6 release introduced omission of
zero-valued storage allocations. The rc.7 upstream template changes its default
deployer balance to 10 DOGE; the CLI continues to pass the deployment's explicit
`genesis.deployerInitialBalanceWei` instead of silently changing that intent.
The Bridge funding output backs the L2 DOGE minted to the deployer, so spec
validation requires `bridge.targetAmountsSats.bridge` to cover that allocation
in satoshis (wei / 10^10, rounded up), and Bridge funding checks the confirmed
output against the larger of the two.
Review and refresh the fixture when the contracts template changes.

Do not replace genesis in an already prepared deployment without regenerating
its protocol context, proof materials and signer handoff. Use a new preparation
directory and preserve existing identities and funding records for review.

## Container integration verification

The integration driver uses a mock/observe test spec and the matching public
compiler identity as fixture inputs. It generates disposable wallet and public
signer identities and uses a local synthetic Dogecoin/Ethereum RPC;
it never broadcasts or provisions cloud resources. Use fixtures for the pinned
SDK/core versions and SQLite dstack configuration, not a live deployment spec.

```bash
npm run build
node scripts/test-preparation-e2e.mjs /path/to/scroll-sdk \
  /private/test-spec.yaml /private/compiler-identity.json
```

It runs the default contracts genesis and beta.6 Bridge/compiler containers, verifies both
funding pauses, explicitly completes proof preparation and rendering, then
reruns render to verify completion is stable. It stops before `upload-secrets`;
that cloud mutation is covered with a mocked destination-handoff test.
Private generated files and child logs remain in the reported temporary directory;
only sanitized step outcomes and RPC method names are printed. Docker must be
available. This verifies orchestration and artifact compatibility, not real chain
confirmation, AWS permissions, real proofs or cluster deployment acceptance.

## Generated proof identities and external completion evidence

Signer-kit publication runs explicitly in `setup signer-kit-publish` for
new plans with `preparation.deploymentKitPublication: {mode: s3}` (optional
`awsProfile`). The plan marks this as a cloud operation. The selected
`proofArtifacts.s3` bucket, region and key prefix determine the destination;
each kit uses `<keyPrefix>/deployment-kits/<version>/`, one of the deployment's
public external-consumer namespaces. The publisher validates the canonical five
files, creates a deterministic `.tar.gz`, uploads only missing objects with a
no-overwrite condition, and rejects conflicting existing bytes. Infrastructure
must already grant HTTPS reads for the deployment-kits namespace. Publication
never changes bucket policy or public-access settings. It refuses buckets served
through an `existing-gateway`.
The publishing host needs GNU tar and an AWS CLI supporting S3 `IfNoneMatch`.

All six objects must pass authenticated and anonymous HTTPS byte comparisons
before the CLI records `published.json` and the doge-config publication entry.
The result prints the version, archive URL and manifest SHA-256 for Governance;
it does not post to Governance. Interrupted publication can be retried without
changing resource permissions.

Omission or `mode: manual` preserves existing plans and their manual publication
inbox. For an already planned deployment, run
`scrollsdk setup publish-deployment-kit --dir <generated directory>` (or run it
from that directory) to inspect the local kit/destination, then add `--apply` to
publish it explicitly. A subsequent stage resume consumes the saved
receipt. Both modes use the same canonical kit and readiness checks.

The SDK starter uses `preparation.proofRelease: {version: v0.3.0-beta.6}` plus
`proofMaterials: {mode: real}`. Plan obtains the manifest and checksum from the official core GitHub release and
pins all five proof images. Missing releases/assets fail before resource changes;
the release owner must publish them. The operator does not locate or compute a
digest. Private GitHub access uses `GH_TOKEN`, then `GITHUB_TOKEN`, then the
existing `gh auth login` session for github.com. Credentials are not stored in
the plan or downloaded release files.
For an offline approved release, use `{manifest, sha256}` instead of `version`. For a set built from several commits, see [Images from more than one revision](proof-release-workflow.md#images-from-more-than-one-revision). `setup proof-materials` generates `.data/proof-release-preparation/` from the
canonical protocol context, including `bridge/worker-identity-bundle.json`;
exports the coordinator materializers; checks the production CUDA image; and
imports `.data/proof-materials-v1.json`. Operators do not invent identity hashes
or copy a generic compiler identity from another deployment. Image/receipt
mismatches fail validation. These image checks do not execute a GPU proof.

For enforce, `setup signer-kit` exports the signer deployment kit (`deployment-kit`, the
same writer as `setup export-deployment-kit`). `setup signer-kit-publish` pauses at
`deployment-kit-published`. `.scrollsdk/inputs/deployment-kit/request.json`
names the kit directory, version and manifest SHA-256. Publish that directory
unchanged at an immutable https URL, put the URL and manifest SHA-256 on the
deployment's governance record, then save
`{"url": "<https URL>", "manifest_sha256": "<sha>"}` as
`.scrollsdk/inputs/deployment-kit/published.json` and rerun `setup signer-kit-publish`. It
records the publication in `[attestationSigner.deploymentKit]` and completes
that stage. Then run `setup render` to regenerate values and Secrets and run the
final check. The kit version is derived from the signer-relevant inputs, so a
rerun with unchanged inputs reuses the same kit and
publication. Observe and mock deployments have no kit. After rollout, run `setup deployment-preflight --proof-live` as the final
acceptance check.

The contracts deployment environment uses rc.5's `DEPLOYER_PRIVATE_KEY`,
`L1_RPC_ENDPOINT`, and `L2_RPC_ENDPOINT` names. Both spec generation and
`setup prep-charts` set Foundry's `ETH_GAS_PRICE` to twice the configured
`L2_BASE_FEE_OVERHEAD`. The deployment activates this fee floor before its final
transactions, so an estimate taken against the initial genesis state can leave
those transactions underpriced. A zero configured floor leaves Foundry's
automatic estimation enabled. This does not require enabling empty blocks.
This also satisfies the newer `check-deploy-gas.js` preflight, which requires an integer wei `ETH_GAS_PRICE`
of at least `2 * L2_BASE_FEE_OVERHEAD`: the default overhead of `420000000000`
therefore produces `ETH_GAS_PRICE="840000000000"`. Both generation paths also
set `BATCH_SIZE="10"` in the `contracts-deployment-env` ConfigMap, consumed through
the deployment pod's `envFrom`. `deploy.sh` passes that environment value to
Forge as `--batch-size "$BATCH_SIZE"`; it is not a positional script argument.
Regenerate values or run `setup prep-charts` to update existing files before
installing the contracts chart.
After an interrupted broadcast, reconcile saved transactions and on-chain
receipts before retrying; the full rc.5 script is not a read-only verification
command and may fail after ownership has already moved to the configured owner.

## Real release consumer verification

Once the core release workflow has published all five images and the manifest,
run this separate rehearsal with a canonical public protocol-context fixture:

```bash
npm run build
node scripts/test-proof-release-e2e.mjs v0.3.0-beta.6-proofexp.20261009.1 \
  /path/to/dogeos-core/crates/dogeos_protocol/test-data/protocol-context-corpus/valid-canonical.json \
  /path/to/scroll-sdk
```

It creates a private temporary deployment, resolves the actual release by version,
bakes real Bridge identities with the producer, exports release materializers,
checks the CUDA image, imports real materials and compiles the active/real/enforce
topology. The output directory contains private step logs and `validation.json`
only after success. Docker needs enough free image storage. `DOCKER_HOST` may
select a dedicated test daemon; its bind mounts must see the temporary paths.
This rehearsal does not publish S3 objects, run a GPU proof or validate a partner's
runtime policy. A queued/running core build is not a passing rehearsal result.


## Status-page monitoring

Set `monitoring.statusPage.enabled: true` in the saved spec to generate status-page
configuration during `setup render`. The environment is derived from
`metadata.environment`; the Dogecoin network does not select the public page group.
Component policy, health inputs and provider metadata remain in monitor values or
`helmValues` overlays. An overlay must not override the spec-owned enablement or
environment. Repeated render preserves provider bindings and publication policy.

Render generates configuration and Secret references locally. Initialize or
maintain Instatus page/component/webhook bindings with
`monitoring status-page --plan` and explicit `--apply`; the command no longer has
a local-generation mode. Install the generated private Secrets through the
existing deployment workflow. After Helm installation, `scroll-monitor` evaluates
health and updates Instatus continuously. See [status-page configuration](status-page.md).

Automatic publication with Alloy probes requires a heartbeat with Instatus alert IDs.
The SDK monitor template selects automatic components and Alloy probes but no
heartbeat, so render projects those components to `observe` while
`publication.heartbeat.enabled` is not true, and lists them in its changes. To
publish automatically, set `statusPage.publication.heartbeat` (and the component
modes) in a `helmValues` overlay for `scroll-monitor-production.yaml`.

`scroll-monitor` refuses to install while the heartbeat or an automatic component
has no Instatus binding recorded in `statusPage.generated`. Render cannot create
these bindings. Until they exist, every stage report after render includes a
`statusPage` entry with the pending bindings and the command to run before
`make install-scroll-monitor`:
`scrollsdk monitoring status-page --deployment-dir DIR --apply --create-webhook`.
A new deployment directory starts without the bindings recorded by an earlier one.

Rendering into a new deployment directory starts from the SDK templates, so values
edited by hand are not carried over. To keep bindings and deadlines across renders,
declare them in the spec. A value set here wins over the values file; anything left
out stays with the values file:

```yaml
monitoring:
  alerts:
    feeWalletMinimumDoge: 50 # Devnet defaults to half of bridge.targetAmountsSats.feeWallet.
    l2BatchStallSeconds: 14400
  attestationSigner:
    enabled: true
    targets:
      - signer-1.internal.invalid:9100
  statusPage:
    enabled: true
    health:
      batchPublicationDeadlineSeconds: 7200
      depositDeadlineSeconds: 3600
      wfStallSeconds: 3600
      withdrawalDeadlineSeconds: 7200
    instatus:
      componentIds:
        withdrawals: example-component-id
      groupId: example-group-id
      pageId: example-page-id
```

`statusPage.enabled: true` in a values file without this spec block has no
environment to use, and render stops with a message naming these fields. A deadline
of 0 leaves that builtin health rule unconfigured, so a long queue never degrades the
component. `wfStallSeconds` has no such option and must be positive. Choose deadlines that match the deployment's normal processing time.

`monitoring.attestationSigner` controls whether this cluster's Prometheus collects
attestation signer metrics. Partner-run signers usually expose no metrics to the
cluster, so leave it unset or `enabled: false` for them; the chart's signer metrics
alerts then stay off, and TSO alerts still report signers. With `enabled: true`, render
turns those alerts on and writes one `attestation-signer` job with these `host:port`
targets to `additionalScrapeConfigs`, replacing any job of that name. With
`enabled: false`, it removes that job. When the block is unset, the values file keeps
its setting. Keep real addresses in the private deployment spec only.

A devnet that is idle or running on a shadowfork usually also wants these chart
switches, set through a `helmValues` overlay for `scroll-monitor-production.yaml`:

```yaml
businessAlerts:
  l2BatchRequirePendingWork: true
  proofQueueRequireNoProgress: true
recoveryRunwayAlerts:
  observationStaleEnabled: false # A shadowfork's getblockchaininfo reports chain "shadowfork".
```

## Frontend external URLs

`frontend.externalUrls.l1Explorer` and `ethExplorer` are base URLs. The portal links
to `<base>/tx/<txid>` and uses the base itself as a menu link. Validation rejects
query strings, fragments, embedded credentials, a trailing slash and placeholder hosts
such as `*.invalid`, `example.com` or `localhost`.

| Field | Default |
| --- | --- |
| `l1Explorer` | `https://sochain.com/doge` on mainnet, `https://sochain.com/dogetest` on testnet, empty on regtest |
| `ethExplorer` | From `ethereumDa.chain`: `https://etherscan.io`, `https://sepolia.etherscan.io`, or empty on `devnet` |

An empty value shows the transaction hash as plain text. Set `l1Explorer: ""` on a
shadowfork, because public explorers cannot see its transactions. The portal's header
menu is built from the same value, so review that item when leaving it empty.

## Slack notifications

`monitoring.slack.enabled: true` enables the spec-owned Grafana `slack-alerts`
integration. Supply the fixed `SLACK_WEBHOOK_URL` in private `deployment.env`.
Generation emits Secret references only; `gen-secrets` writes the private Slack
Secret and rejects missing/placeholder values without exposing them. Preparation
with `secretUpload.kubeContext` also runs `setup monitoring-secrets --apply` for
Grafana/Slack Secrets; an AWS JSON/env upload by itself does not create them.
For manual upload, run `setup monitoring-secrets --apply --kube-context CONTEXT --namespace NAMESPACE` from the generated directory,
then `make install-scroll-monitor`. Webhook rotation requires restarting Grafana
after Secret upload. Explicitly disabling Slack removes only the spec-owned
receiver; no test message is sent by this command. The existing monitor YAML selects Grafana or Prometheus/Alertmanager; generation
only patches notification wiring and preserves other template values. See the SDK operator guide for the
full examples and delivery behavior.


## Grafana admin secret storage

Fresh spec preparation generates a random admin password once, preserves it on
resume, and writes `secrets/grafana-admin.env` (0600). The ordinary `setup
push-secrets` uploads it to AWS Secrets Manager or Vault exactly like Dogecoin
RPC credentials. The default remote name is `<prefix>/grafana-admin-env`.
`values/scroll-monitor-production.yaml` contains only ExternalSecret references;
scroll-monitor 0.1.44-dogeos synchronizes `grafana-admin` for the Grafana chart.
Custom Secret names and data keys follow the existing values template.
`setup monitoring-secrets --apply` applies only Slack to Kubernetes; it does not
bypass the external store for Grafana. Keep the private deployment directory in
backup, and use Grafana's supported admin-password workflow for an existing
Grafana database; changing a bootstrap Secret is not password rotation.

## GPU capacity after service deployment

Select `capacityManager` in the spec and follow the preparation stages. After
installing the coordinator and dstack, install the Capacity Manager Helm release.
Its initialization Job prepares empty fleets; Core then manages GPU workers and
per-run credentials. There is no manual rental session or standalone worker bundle.

Runtime diagnostics are outside setup:

```bash
scrollsdk capacity-manager status --deployment-dir . --kube-context <context>
scrollsdk capacity-manager probe --deployment-dir . --kube-context <context>
```

Status is read-only. Probe creates and removes a temporary Pod to check selected
dependencies; neither command creates fleets or submits worker runs. See the
SDK's `examples/capacity-manager.md` for installation and operating boundaries.

## ALB edges, internal isolation and workload permissions

For the supported public applications, use [existing ALB mode](existing-alb.md). Their charts
own their bindings, while ALBs, certificates and forwarding rules remain
externally managed. The managed-Ingress annotation workflow below applies to
legacy deployments; it does not configure external ALBs.

The current SDK examples require AWS Load Balancer Controller for HTTPS;
ingress-nginx and cert-manager are not required. Set issued ACM certificate
ARNs on enabled ingress values, or run `setup tls --certificate-arn
"$ACM_CERTIFICATE_ARN" -N` for a certificate covering all enabled hosts.
Explicit nginx selections now fail with a migration instruction. This changes
local configuration only; migrate live DNS/controllers separately.
L1 devnet is excluded from production preparation. Its values are generated
only for `ethereumDa.chain: devnet`; `prep-charts` skips leftover L1 devnet
values when using external Ethereum. Private devnet clients use the internal
Service with ingress disabled by default. Public development access requires
an explicit ingress opt-in and a hostname/certificate.

Production TSO/WP NetworkPolicy is enabled. `setup aws` discovers the selected
TSO ALB subnet CIDRs for final rendering; review same-namespace caller selectors before proof
preparation. Standalone `prep-charts` validates all of these inputs by default.
Empty selectors, unrestricted CIDRs and disabled isolation are rejected. Verify
the cluster CNI enforces the rendered rules before launch. Metrics/API share a
port, so monitoring peers also have management-port reachability.

The external application-role template grants scoped S3 and KMS permissions.
Coordinator additionally receives prefix-scoped list/delete for recovery.
The CLI reads selected role ARNs without inspecting inline/attached policy,
simulating permissions, or modifying trust and key policies. The infrastructure
owner validates permissions; actual workload sessions need runtime acceptance.

See the SDK's `examples/network-and-iam.md` for the permission matrix, optional
Blockscout ALB group configuration and pre-launch network checks. Anonymous
proof reads required by signers/workers remain supported. For a declared
`snapshots.s3` bucket, the infrastructure owner prepares access and retention on the existing
bucket. Bucket creation, snapshot contents and writer-role provisioning remain
separate operator responsibilities. Bucket policy and IAM maintenance belong to
external infrastructure tooling; deployment-preflight performs application checks.

## Core capacity-manager with staged preparation

SDK PR #145 supplies the independent chart, production template and Makefile
installation target. Use an SDK checkout/revision containing that PR; planning
rejects a missing capacity-manager template before provisioning resources. The
CLI reuses the capacity preparation from CLI PR #80.

Declare `capacityManager` in the spec. Manual `proofWorkers` intent is no longer supported. Keep
`dstackController.enabled: true` and active real proving. For example (merge into
the spec, replacing the image and fleet references with approved values):

```yaml
capacityManager:
  image:
    repository: ghcr.io/dogeos69/capacity-manager
    digest: REPLACE_WITH_PUBLISHED_SHA256_DIGEST
  provider: aws
  gpu: L4
  project: dogeos-aws-provers
  fleets: [dogeos-aws-l4]
  fleet:
    action: create
    cpus: 16
    memoryGiB: 64
    diskSizeGiB: 200
    idleDurationSeconds: 600
  regions: [us-east-1]
  instanceTypes: [g6.4xlarge]
  minWorkers: 1
  maxWorkers: 2
  maxPricePerHourUsd: 1.50
  maxHourlyCostUsd: 3.00
```

These prices are example ceilings, not provider quotations. `L40S` is also
supported with a compatible checked Worker image (CUDA architecture 89); select
its fleet, instance type and price ceilings explicitly using the SDK's qualified
AWS profile guidance. SDK DevNet profiles are not copied into a new deployment.
For a checked Worker image built for CUDA architecture 86, AWS `A10G` is
supported (for example, `g5.4xlarge`). Select `gpu: A10G` and the instance type
explicitly; fleet selectors retain the AWS/dstack name `A10G`, and the planner
uses 22 GiB of usable VRAM. Verify the regional price and capacity before rental.
The manager image must be a compatible, separately published immutable image;
this workflow neither builds nor publishes it. Generated `manager.workerEnv`
contains public artifact URLs and SHA-256 digests; `manager.workerCommand` uses
quoted environment references. This requires capacity-manager chart **0.1.6+**
and a committed `templates.sdkRevision` with the updated Makefile pin. Update
existing deployment pins before generating these values; older charts ignore
`workerEnv`. The Capacity Manager launcher supplies the artifact
environment in its dstack task. Worker credentials remain runtime inputs.

- `setup aws` prepares a declared `capacityManager.connection.existingAlb` network binding.
  A pending CloudFormation stack keeps the stage awaiting input; rerun the stage
  until it is ready. Repeated runs reuse an equivalent owned stack.
- `setup proof-materials` verifies Worker programs; `setup proof-publish` publishes them.
- `setup render` generates manager values, policy, Worker command/environment,
  zero-initial-node fleet definitions and the same-namespace WP NetworkPolicy peer.
  It projects any prepared private TargetGroupBinding into dstack values.
- `setup upload-secrets` uses the normal secret destination. It does not connect
  to dstack or rent GPU workers.
- Install supporting releases, including dstack, WP and Proof Coordinator, and
  wait for their existing Secrets to synchronize.
- Review the generated values, then run `make install-capacity-manager` from the
  deployment directory. This invokes Helm; the chart initialization Job checks
  dependencies and creates/reuses matching empty fleets before installing/upgrading
  the manager. **Starting the manager can rent paid workers.**

Capacity Manager is selected only through the saved deployment spec. There is no
separate setup command, `--spec` overlay or endpoint override. Old plans and saved
capacity-only configuration are unsupported. Rendering refuses an unretired SDK
Worker session. Moving a funded deployment from bounded Workers requires a reviewed
migration preserving chain identities and proof receipts, not replaying genesis.

### Shared namespace, installation and diagnostics

All spec-managed releases, including dstack and capacity-manager, use
`infrastructure.namespace` (default `default`). The controller's auth, proof-work
and coordinator-only Worker master Secrets are reused by reference. Credential
preparation/upload does not need a running dstack server. No additional
capacity-manager admin token is generated, and no shared Worker secret is copied
to dstack.

Capacity-manager chart **0.1.6+** supplies a `pre-install,pre-upgrade` Job with no
Kubernetes API token. It probes DNS, TLS, project/backends, WP API access and Secret
availability, then creates missing empty fleets (`fleet.action: create`, default)
or requires existing fleets (`reuse`). Both modes compare effective configurations
and reject differences without updating/deleting existing fleets. Initial/minimum
nodes stay zero. A failed Job blocks installation/upgrade; the previous manager
may continue running during upgrade. Repeating Helm safely rechecks fleets.

For `connection.mode: existing-alb`, use dstack-controller chart **0.1.6+**; its
Helm release owns the TargetGroupBinding, while CloudFormation owns the private
AWS network. Do not also enable the Ingress-based `dstackController.internalTls`.

Use `capacity-manager status` for read-only replicas
and recent reconcile evidence, or `capacity-manager probe` for an opt-in temporary
Pod connectivity check. Both require `--kube-context`; supply the deployment's
`--namespace` and `--deployment-dir`. Neither establishes GPU or real proof
acceptance. See [activation and diagnostics](capacity-manager-activation.md).

Namespace changes require regenerating values because service DNS and Secret
references are namespace-bound. Pausing/uninstalling the manager alone does not
prove remote billing has stopped; follow the SDK drain/retirement instructions.

### Optional fallback fleet

`capacityManager.fallback` configures a separate fallback fleet on any provider,
for example a Vast primary with an AWS fallback or the reverse. Its price is its
own fleet `max_price`; the planner's per-worker estimate is
`capacityManager.workerBudgetUsdPerHour`, which must cover both prices. See
[the fallback configuration and migration procedure](capacity-manager-activation.md#optional-fallback-fleet)
for the complete example, required Core image/chart versions, price/VRAM/CUDA
checks, backend preparation and failure triggers. Both fleet definitions are
prepared with zero initial instances; installation remains the allocation step.

### Project, backend and empty fleet preparation

With `preparation.dstack.mode: import`, the generated controller configuration
creates the project named by `capacityManager.project` at server startup. Omit
`preparation.dstack.project`; if supplied it must match. The imported providers
must include `capacityManager.provider`. External mode keeps project/backend
configuration operator-owned and the install preflight verifies that it exists.

For Vast, retain `providers: [vastai]` and `vastaiApiKeyEnv: VASTAI_API_KEY` in
`preparation.dstack`; the value stays in `deployment.env` and generated Secrets.
`capacityManager.minReliability` defaults to `0.95` and accepts values from `0.95`
to `1`. It is projected to Vast fleet `backend_options.min_reliability`, with
`offer_order: price`. Explicitly carry over any stricter reliability floor when
switching from bounded Workers. AWS and GCP fleets do not receive Vast backend options.

For GCP, set `providers: [gcp]` and `gcpServiceAccountFile` in
`preparation.dstack`; `gcpProjectId` selects a project other than the key's own.
The key is imported into the private credential state and the
`dstack-gcp-credentials` Secret, which the generated controller values mount.
`capacityManager.regions` are GCP regions such as `us-central1`. The backend
keeps dstack's defaults: public instance addresses in the `default` VPC network,
with a dstack firewall rule that allows SSH from any address to its instances.
The service account's permissions and the GPU quota are managed outside the CLI.
This needs capacity-manager chart 0.1.10 or later.
For AWS, import the provider with explicit existing VPCs; the controller role and its permissions are prepared externally.
See [AWS preparation and manual prerequisites](dstack-aws-preparation.md) for
create/reuse behavior, operator permissions and network checks:

```yaml
dstackController:
  enabled: true
  serviceAccount:
    name: dstack-controller
preparation:
  dstack:
    mode: import
    providers: [aws]
    aws:
      vpcIds:
        us-east-1: vpc-REPLACE_WITH_EXISTING_VPC_ID
      publicIps: false
```

Merge these into the existing blocks rather than duplicating YAML keys. Every
selected AWS region needs a VPC mapping. Private networking requires suitable
private subnets, outbound access and controller-to-worker reachability. Optional
`iamInstanceProfile` is an existing worker instance profile name. The AWS stage
reads `infrastructure.aws.roles.dstackController` and binds its ARN. Networks,
worker profiles and quotas remain operator-owned. A conflicting native
ServiceAccount annotation is rejected; the central role reference is authoritative.

`setup render` saves reviewable definitions in
`.scrollsdk/capacity-manager/fleets/*.yaml`. Provider, GPU, regions, instance types,
price ceiling and maximum node count come from `capacityManager`. Each fleet starts with `min: 0, target: 0`;
creating it does not rent an initial instance. Fleet defaults are 16 CPUs,
64 GiB RAM (128 GiB when every GPU is an L40S), 200 GiB disk and 600 seconds
of idle time, all configurable under `capacityManager.fleet`; a re-render keeps
the deployed CPU, memory and disk unless set, and memory only while the fleet's
GPU list is unchanged. `capacityManager.additionalGpus` (and
`fallback.additionalGpus`) let a fleet accept more GPU types than `gpu`; with
primary `additionalGpus` the policy names no `gpu_class` and the fleet's GPU
list selects the GPU. List matching `instanceTypes` and a price that covers them. The idle timer releases unused
instances; it does not limit worker runtime. Core's `minWorkers` independently
controls warm workers after the manager starts. Existing fleets are reused only
when their effective configuration matches, including limits and idle policy.
Use the capacity-manager configuration workflow when changing fleet intent.

When upgrading an existing controller's server-config Secret, restart/redeploy
that controller so it loads the new project/backend configuration before running
the install preflight. Initial installations load it automatically. No provider
API calls or GPU allocation occur during local render or offline tests. Live
acceptance still needs provider availability, a real proof, restart adoption and
confirmed instance cleanup.

Before final render, set `manager.dstack.serverUrl` in
`values/capacity-manager-production.yaml` to the controller's verified HTTPS
endpoint. Rendering preserves this operator-owned URL and rejects the old HTTP
ClusterIP default, which Core rejects outside IP loopback addresses. HTTP
`localhost` is also rejected. Intermediate proof preparation defers this runtime
input until final render. A private HTTPS proxy or internal ingress must have
working routing and a trusted certificate, including a renewal mechanism. The
optional `dstackController.internalTls` integration below generates an internal
ALB using ACM-managed renewal; existing operator-managed proxies remain supported.
Verify connectivity from the manager
Pod before accepting capacity readiness. Changing a previously prepared endpoint
still requires draining the old manager and archiving its local capacity plan.

### Proof publication content comparison

Operator decision (2026-10-15): do not compare the publication receipt's whole
topology bundle revision with the current runtime topology. Service configuration
edits must not require republishing unchanged proof programs. The deferred follow-up
now compares the eleven canonical published program/protocol files by SHA-256,
size, object key, and content-addressed bundle ID against the selected local
materials and compiler-generated tag-5 program manifest. Service endpoints,
credentials, and runtime topology revision do not participate in this comparison.
Changing a program, OpenVM config, Bridge manifest or protocol context requires
republishing that bundle. A legacy receipt without the complete file map must be
replaced by a verified publication receipt. Receipt digest, release, selected
artifact store and authenticated/anonymous readback evidence checks remain in place.
This is an offline integrity gate; it does not re-fetch remote objects or claim
that a GPU worker is operational.

## Internal dstack HTTPS with managed certificate renewal

For AWS deployments, `dstackController.internalTls` generates an internal ALB
Ingress and binds capacity-manager to its HTTPS hostname. This is an opt-in
alternative to an operator-managed HTTPS endpoint. It is mutually exclusive with
`dstackController.ingress` and owns the generated controller ingress, including
replacing stale annotations in existing values.

```yaml
dstackController:
  internalTls:
    hostname: dstack.example.invalid
    certificateArn: arn:aws:acm:us-east-1:000000000000:certificate/00000000-0000-0000-0000-000000000000
    subnets: [subnet-aaaaaaaa, subnet-bbbbbbbb]
    inboundCidrs: [10.20.0.0/16] # Replace with the manager callers' restricted CIDRs.
```

Replace all example identifiers with your own public references. Select subnets
in at least two availability zones of the EKS VPC; ensure the controller can
create an internal ALB and its backend security-group rules. The certificate must
be in `infrastructure.aws.region`. `prep-charts` calls only ACM DescribeCertificate
to require an issued, unexpired Amazon-managed certificate covering the hostname,
with successful DNS validation for every domain. Imported certificates and email
validation are rejected for this mode. Optional `internalTls.awsProfile` selects
the read profile. Pure `generate-from-spec` remains offline; perform `prep-charts`
before installing the controller.

Install with the generated `make install-dstack-controller`, then bind the
hostname to the internal ALB's DNS name in DNS visible to the manager. This does
not require a public controller endpoint. The ALB terminates TLS and forwards
HTTP within the VPC to dstack; it is not end-to-end pod TLS. AWS ALB charges apply
when installed. No certificate private key is copied to Kubernetes. ACM manages
renewal and ALB certificate replacement while the certificate remains attached
and its public DNS validation CNAMEs remain present. Keep those validation records
and monitor ACM renewal events; a local render cannot prove future renewal or
live reachability. See [ACM DNS renewal requirements](https://docs.aws.amazon.com/acm/latest/userguide/dns-renewal-validation.html).

The manager retains normal certificate verification. Final preparation rejects
controller values that disagree with the selected internal edge. Existing plans
without `internalTls` continue to preserve their operator-supplied HTTPS endpoint.
Moving an already prepared manager to a different endpoint still requires draining
it and archiving its local capacity plan before preparing its replacement. This
feature does not migrate the existing devnet proxy, install resources, modify DNS,
or allocate workers during preparation.

## In-cluster dstack HTTPS with a private CA

`dstackController.privateTls` serves the controller API over HTTPS inside the
cluster, with no ALB, public hostname or ACM certificate. It needs
dstack-controller chart **0.1.7+**, capacity-manager chart **0.1.8+**, a manager
image with dogeos-core #1786 (`--dstack-ca-file`), and cert-manager in the
cluster.

```yaml
dstackController:
  privateTls: {} # Optional: port (default 8443), clusterDomain (default cluster.local)
```

The generated controller values set the chart's `tls` block. cert-manager issues a
private CA and a certificate for the Service names, an nginx sidecar terminates TLS,
and dstack listens only on `127.0.0.1`. Port 3000 is no longer reachable from the
Pod network. `privateTls` is mutually exclusive with `dstackController.ingress`,
`dstackController.internalTls` and `capacityManager.connection`.

Preparing capacity-manager sets `manager.dstack.serverUrl` to
`https://<controller>.<namespace>.svc:<port>`. It reads `ca.crt` from the
controller's `<controller>-tls` Secret with `infrastructure.kubeContext`, and writes
the certificate into `manager.dstack.caBundle`, where the values file records it for
review. kubectl fetches that Secret but only `ca.crt` is printed; the key is never
written. The capacity-manager step always reads the CA from the cluster: it waits
for input until cert-manager has issued the Secret, and fails while Kubernetes
cannot be reached. `prep-charts` does not fail in either case. If the values
already record a CA for the same server URL and kube context, it keeps that CA,
regenerates the rest of the capacity-manager values and warns. Otherwise it keeps
the capacity-manager values from the earlier generation, marks them unprepared so
that the chart refuses to install them, and warns. It still admits the manager in
the WP NetworkPolicy, so the new controller values can be installed. A `ca.crt`
that is not a CA certificate still fails. The order is therefore:

1. Render, then install the controller with `make install-dstack-controller`.
   In staged preparation the render stage waits here. cert-manager issues the
   certificate even while the controller Pod waits for Secrets that the later
   upload stage provides, so install without `--wait`.
2. After cert-manager issues the certificate, rerun the same render command.
3. Install capacity-manager.

Switching an existing manager to or from `privateTls` changes its server URL and
closes the controller's port 3000. Drain the manager and finish cleanup through
the old URL first, then install the controller and manager in the same window.
Removing `privateTls` requires selecting `capacityManager.connection` or
`internalTls`; preparation refuses to keep the closed Service URL.
Certificates are issued once per controller installation and then renewed by
cert-manager. Server certificate renewals need no rerun. The CA keeps its key when
cert-manager renews it (after about two thirds of 10 years), but rerun the render
before the original CA certificate expires: OpenSSL-based clients, such as the
initialization Job, reject an expired CA. Replacing the CA, for example by
deleting the controller's `<controller>-ca` Secret, issues a new CA, but
cert-manager does not reissue the server certificate when its CA changes. Force
that with `cmctl renew <controller>-tls` (or delete the `<controller>-tls`
Secret); its `ca.crt` then holds the new CA. Then rerun the render and reinstall
capacity-manager. The manager fails TLS between the reissue and its reinstall, so
plan a short maintenance window.

## TSO ALB subnet discovery

Set `preparation.tsoAlbEdge.enabled: true` to reconcile the TSO edge peers during
final `prep-charts`. This requires an explicit `infrastructure.aws.region`,
`infrastructure.aws.eksClusterName` and Kubernetes context. Optional `awsProfile`
and `ingressName` select the AWS profile and nonstandard Ingress resource name.
Proof preparation does not perform this discovery.

The CLI verifies that the context addresses the selected EKS cluster. For an
existing ALB it reads its actual subnets. Before ALB creation, it selects one
eligible role-tagged subnet per availability zone and pins those exact subnet IDs
in `alb.ingress.kubernetes.io/subnets`; it does not treat all public VPC subnets as
the load balancer's source. Explicit subnet annotations take precedence. Subnets
must belong to the selected VPC and span at least two availability zones.

Generated CIDRs and subnet ownership are recorded in `.scrollsdk/tso-alb-edge.json`.
On regeneration, a changed live ALB updates the previous generated annotation;
operator-edited annotations remain intentional subnet selections. During a pending
subnet migration, both current and desired subnet CIDRs remain allowed until AWS
reports the move. Only previously
generated peers are replaced. Additional edge peers and internal service peers
are preserved, including an operator CIDR overlapping an ALB subnet. Values and
the receipt participate in the same generation transaction. Discovery uses only
AWS describe calls and Kubernetes reads. Applying the rendered NetworkPolicy and
verifying CNI enforcement remain deployment acceptance steps.

## Reproducible Helm tuning and runtime checks

The starter specs omit `helmValues`. The normal workflow is to run
`setup render`, then review and adjust `values/*.yaml` before installing Helm
releases. Resource sizing, storage capacity and monitoring retention can be
chosen at that point; they need not be duplicated in the spec. Review the final
values again after any subsequent render: deployment-owned projections still
come from the saved intent.

Use the optional overlay below only when those overrides should be frozen with
the plan and reapplied automatically. CLI support for this field remains part of
the spec contract.

Optional `helmValues` maps a generated values filename to a YAML overlay. The
plan freezes the overlay text. Bootstrap and each chart-preparation pass merge
it into the standard `values/*.yaml` files consumed by the normal Make targets;
no private helper script or extra Helm arguments are needed. Existing operator
Makefiles are preserved. Use externally managed Secret references in overlays;
never place passwords, tokens or keys in this field. Arrays replace except
named `env` entries, which merge by name. Unknown filenames and invalid mappings
fail rather than silently producing unused files. Removing an override does not
undo existing operator edits; review/reset those fields explicitly.
For bootnodes, a shared `l2-reth-bootnode-production.yaml` overlay supplies
defaults when creating indexed values. Existing indexed files retain their own
operator tuning; adjust those files explicitly when resizing installed nodes.
Before installation, check the indexed values consumed by the Makefile and
validate workload resource requests against the intended node-pool capacity.

```yaml
helmValues:
  l2-reth-rpc-production.yaml: |
    resources:
      requests: {cpu: 500m, memory: 2Gi}
      limits: {cpu: "2", memory: 4Gi}
  scroll-monitor-production.yaml: |
    loki:
      persistence: {size: 20Gi}
```

Missing recorded artifacts, including values and the Makefile, now stop preparation
with `recovery-required`. Restore the files from the deployment backup and retry;
completed funding or identity steps are never replayed to repair a missing file.
Edits to values/Makefile remain operator-owned. Other changed files remain advisory.
The sequencer KMS fingerprint binds AWS account, EKS cluster, region, namespace,
deployment name, service account and explicit KMS intent, not ALB/Secret routing.
Old KMS fingerprints are not automatically reinterpreted: use the original CLI for
those saved plans or perform a separately reviewed migration.

A plan schema defines its execution contract rather than a particular CLI commit.
A matching schema and step contract can resume across CLI builds. Other schemas
or step layouts are rejected; the CLI never adopts a different step list into a
saved plan or reinterprets completed funding records.

When `cubesigner-signer-env` or `cubesigner-signer-session` is missing, the
generated SDK `install-cubesigner-signer` target first invokes
`setup cubesigner-policy prepare-runtime-secrets`. After the cloud Secret upload,
this renders the selected chart, applies only its two namespaced SecretStores and
two ExternalSecrets, and waits for delivery. It refuses resources owned by another
release and labels the prepared objects for the signer Helm release to adopt.
It creates no signer workload and leaves activation unverified. This ordering is
required on a fresh installation: uploading to AWS/Vault alone does not create the
Kubernetes Secrets that activation verifies. For an older generated Makefile, run
the preparation command explicitly with the same chart, values, context and namespace
before invoking its install target:

```bash
scrollsdk setup cubesigner-policy prepare-runtime-secrets --dir deployment \
  --kube-context example-context --namespace default
```

The target then invokes `setup cubesigner-policy verify-activation` before Helm.
This branch supports
explicit non-mainnet `transport_only` and governed production selection.
The check renders the selected chart, verifies singleton session mounts, reads
current remote key/role/policy/session state and compares delivered Kubernetes
Secrets and protocol context. Unknown attached policies fail closed even in
transport mode. The result does not claim real-proof acceptance, inspection of
an existing Pod's refresh cache, or completion of installation. Production
expected material bindings, the executed attachment read back from the provider,
a fresh signed role attestation and the configured session lifetime remain
mandatory; release-required acceptance evidence is also checked. A governance
handoff is optional evidence: without one, governance is reported `not-provided`;
when present, it must verify. `--policy-only` leaves activation pending and cannot
authorize installation. No governance action is performed by this check.

`setup deployment-preflight` keeps network/container probes explicit:

```bash
scrollsdk setup deployment-preflight --deployment-dir deployment --json \
  --kube-context example-context --rendered-manifest rendered/reth.yaml \
  --rendered-manifest rendered/ingress.yaml \
  --ethereum-rpc-env SEPOLIA_RPC_A --ethereum-rpc-env SEPOLIA_RPC_B \
  --ethereum-rpc-quorum 2 --ethereum-chain-id 11155111 \
  --signer-container local-attestation-signer --dogecoin-rpc-env DOGECOIN_RPC_URL \
  --reth-image example.invalid/approved-rollup-node:reviewed-tag
```

Prepare the manifest files with `helm template` using the same chart/version,
namespace and values as installation. The cluster check reads ready nodes and,
when ALB resources are present, the Load Balancer Controller and TargetGroupBinding
CRD. Per-Pod CPU/memory fit is a necessary condition only; it excludes existing
utilization, affinity, taints, storage topology and aggregate capacity.
The Ethereum probe sends `eth_chainId` and `latest`/`safe`/`finalized` block lookups
in one four-call batch, then checks quorum at a shared finalized height. It does
not establish Beacon availability or long-term provider reliability.
The signer probe runs disposable curl in the existing container's network
namespace and calls `getblockchaininfo`; credentials travel on stdin, not argv.
The Reth probe uses two disposable containers sharing a network-disabled namespace, with a readable temporary copy of public
genesis mounted read-only, a disposable public consensus signer address, a local deterministic L1 fixture
(`node:22-alpine`), mock blob input, bounded resources and ephemeral storage. It confirms
startup through the HTTP-server startup event and a three-second stability window; it does not establish sync or
full application acceptance. Both probes create only local disposable containers.
Omitted checks are explicitly `not-checked`, never implied to have passed.

Contract source submission and final verification are separate:

```bash
scrollsdk contracts verify --config-dir deployment --preinstalls --require-verified --wait-seconds 120
scrollsdk contracts verify --config-dir deployment --preinstalls --status-only
```

Without a status flag, the runner reports final status as `not-checked`.
`--status-only` performs no Docker invocation or submission. Blockscout results
are reported per target as `verified`, `partial`, `pending`, or `unavailable`;
only full verification of every selected target exits successfully. Block-hash
history has no Solidity source and remains a bytecode check. Optional preinstalls
are outside the required source-verification set.

## AWS resource coverage

See [the AWS resource preparation inventory](aws-resource-preparation.md) for
service-level automation, manual prerequisites and remaining documentation gaps.
NLB and ALB resources remain manually prepared.


## Operations outside setup

Setup exposes the saved-spec preparation stages and deployment preflight. These
operations have separate entrypoints:

| Operation | Command |
| --- | --- |
| Replace a signer session | `scrollsdk cubesigner refresh-session` |
| Export an external RPC node package | `scrollsdk rpc export` |
| Generate status-page configuration | `scrollsdk setup render` |
| Initialize or maintain Instatus bindings | `scrollsdk monitoring status-page --plan / --apply` |
| Submit/check contract source verification | `scrollsdk contracts verify` |

The former setup entrypoints are removed without aliases. The session stage
continues to invoke the same session creation implementation for transport mode;
production policy mode still uses its scoped preparation workflow. Status-page
generation shares the renderer used by `setup render`; Instatus changes remain
explicit operations.

The obsolete `setup dogecoin-wallet-import` wrapper is removed. It imported a
fixed three-address list from `.data/output-test-data.json` into Dogecoin wallets.
Current Core indexing supports full block scanning when required watch-only
imports are absent, and L1 Interface imports new bridge addresses on rotation.
Operators intentionally maintaining wallet-assisted indexing can still use the
separate Core wallet-import tool; this CLI does not recreate that workflow.

### Existing dstack ALB and operator tuning

Use `capacityManager.connection.mode: existing-alb` with `serverUrl` and
`existingAlb.loadBalancerArn`, `listenerArn`, and `targetGroupArn`. The CLI reads
the selected ALB security group IDs and target group port/type, then renders a
TargetGroupBinding. TLS, routing and access are owned by infrastructure templates. The removed
`internal-alb` mode does not create or adopt a CloudFormation stack.
`existing-https` remains available for an independently managed endpoint.

Adjust runtime estimates, target drain time, scale-down TTL and fleet CPU/memory/
disk in `values/capacity-manager-production.yaml` before installation. Render
preserves these tuning fields by fleet name when omitted from the spec. Explicit
spec fields override them; GPU, project, worker/budget limits and bindings remain
spec-owned. The values template supplies initial runtime and drain defaults.

## EKS Pod Identity

New AWS deployments select `infrastructure.aws.workloadIdentity: pod-identity`.
Prepare the cluster Agent and workload roles/associations using the external
[CloudFormation templates](../infrastructure/aws/cloudformation/README.md).
`setup aws` reads the selected role and association metadata. Rendering pins the
ServiceAccount name and removes its IRSA role annotation; it does not write IAM
policies or create an association. Proof consumers use ambient SDK credentials.
Shared ESO retains its separate IRSA reader. An omitted field keeps legacy IRSA
behavior; migrating existing Pods requires the normal Helm rollout after render.
