# Prepare CubeSigner configuration, then verify activation

Prepare complete production configuration before Council approval. Install the
signer only after execution of the exact attachment and fresh activation checks.
Preparation, activation and real signing acceptance are separate outcomes.

This workflow uses Core's [governance tool](https://github.com/DogeOS69/dogeos-core/blob/7bf8fcefb34bfeb1fd835193b1b8500cd0f48549/tools/cubesigner/governance/README.md)
and [TEE key runbook](https://github.com/DogeOS69/dogeos-core/blob/7bf8fcefb34bfeb1fd835193b1b8500cd0f48549/docs/runbooks/cubesigner-tee-key-operations.md)
at commit `7bf8fcefb34bfeb1fd835193b1b8500cd0f48549`. That runbook is a draft,
conditional on its production decisions and disposable-organization acceptance.
CLI validation does not certify those decisions or organization export/history
controls. The CLI implements an evidence adapter and verifier, not Council voting.

### Responsibilities follow the Core runbook

The authoritative procedure is dogeos-core's
`docs/runbooks/cubesigner-tee-key-operations.md`. The CLI does not add
preconditions beyond it:

- **Governance side.** Publishing, the attachment proposal, Council approval,
  execution and the post-attach `verify --expect-sha256 --expect-version`
  readback belong to the org admin, custody account, publisher/proposer and the
  Council (sections "1. Approved change" and "5. Change the verifier version on
  a live key", steps 1-3). Council members run their own checks (section
  "12. Council verification (any time)"). Evidence archiving is section
  "11. Evidence".
- **Signer side.** The signer operator creates one role session per signer
  instance with scope `sign:btc:psbt:doge`, the default auth (300 seconds) and
  refresh (86400 seconds) lifetimes and a bounded session lifetime (section
  "6. Sessions"), updates the signer's production evidence and rolls the signer
  (section 5, step 4), and confirms that `WasmPolicyExecuted` carries the new
  hash (section 5, step 5).

Core does not require the signer operator to receive the governance config,
state, operation log or approval snapshots. In the CLI, the session lifetime
therefore comes from the deployment spec
(`bridge.cubesigner.runtimeSessionLifetimeSeconds`, see
[spec preparation](spec-preparation.md)), and the
`setup cubesigner-policy handoff` archive is optional evidence. Neither
`prepare-session` nor `verify-activation` requires it.

## Prerequisites and private workspace

Use a private deployment directory outside Git. Keep evidence files mode 0600
and directories mode 0700. Use one writer at a time. The authenticated management
session defaults to the `cs` session file; `CUBESIGNER_MANAGEMENT_TOKEN_FILE` or
`--session-file` selects another file. Never put a session token on the command
line or in expected-policy inputs.

The release owner supplies the actual deployment-specific policy source/script
commits (or approved compiler image), independently reproduced Wasm hash, test
report, program/verifier identity digests, and full resolver URL. The reviewed
maximum runtime-session lifetime is a deployment setting,
`bridge.cubesigner.runtimeSessionLifetimeSeconds` (default 2592000 seconds,
30 days; from 300 to 7776000, 90 days). The governance owner keeps the Core config/state; the
signer operator does not need them. Council members cannot also be the configured owner, operator,
publisher or proposer. Use the reviewed quorum; there is no default 2-of-2 policy.

The governance side builds the pinned Core tool in a separate checkout; keep its
package pins. The signer operator needs it only to archive optional evidence:

```bash
git -C "$CORE_REPO" worktree add --detach "$GOVERNANCE_CHECKOUT" \
  7bf8fcefb34bfeb1fd835193b1b8500cd0f48549
cd "$GOVERNANCE_CHECKOUT/tools/cubesigner/governance"
npm install
npm test
node dist/src/main.js --help
```

In subsequent commands, `GOV` is the absolute path to that `dist/src/main.js`;
`GOV_CONFIG`, `GOV_STATE` and `GOV_LOG` are absolute private paths. Mutation
commands default to dry run. Review each preview before its explicit `--apply`.
If a remote operation times out, read its current object/version and existing
log before retrying. A missing local checkpoint never means a mutation failed.

## 1. Context, proof materials and reviewed policy build

From the directory containing the selected spec and environment inputs:

```bash
scrollsdk setup plan
scrollsdk setup genesis
scrollsdk setup aws
scrollsdk setup bridge-funding
# Complete the reported funding handoff; resume this same stage as needed.
scrollsdk setup protocol-context
scrollsdk setup proof-materials
scrollsdk setup policy-prepare
```

`proof-materials` now only imports, bakes, exports and checks proof material.
It does not publish artifacts, attach policy, create sessions or publish a kit.
`policy-prepare` independently follows protocol context; it can run before the
proof bake. Actual program/VK artifacts are required when preparing the expected
policy below. `--non-interactive` alone does not select standalone or mock mode.
Standalone use requires `--generation` or `--preparation-receipt` explicitly.

For an external reproducible build, follow the
[external build/import commands](cubesigner-external-policy.md#1-prepare-the-public-protocol-inputs-and-build),
then `cubesigner-policy import` and resume `policy-prepare`. An image export is
an alternative only if the reviewed release selects it. Imports verify hashes
and declared provenance; independent reproduction remains the builders' task.

Share only reviewed public context bytes, public Bridge redeem script, resolver
URL and release artifacts. Do not distribute `.data/bridge.json` wholesale,
wallet inputs, management sessions, or the entire deployment directory.
Preserve the context/genesis/selected key. Never replace a deployment commitment
with a canonical test fixture or infer an identity digest from an executable hash.

## 2. Publish once and prepare expected inputs

The publisher first reads the existing version. If this artifact is already
published, reuse its returned version; do not publish again to repair local state.

```bash
node "$GOV" publish --config "$GOV_CONFIG" --state "$GOV_STATE" \
  --log "$GOV_LOG" --wasm "$WASM_FILE" --sha256 "$REVIEWED_WASM_SHA256"
# After reviewing the preview, the authorized publisher executes that same command with --apply.
```

Set `POLICY_NAME` and `POLICY_VERSION` from the returned provider identity, with
`POLICY_VERSION=v1` or later. `v0`, `latest`, unknown hashes and placeholder
resolver paths cannot produce complete expected production values.

Now enter the generated directory; all following CLI examples use `--dir .`:

```bash
cd "$DEPLOYMENT"
scrollsdk setup cubesigner-policy prepare-input --dir . \
  --environment "$CUBESIGNER_ENVIRONMENT" --organization "$CUBESIGNER_ORG_ID" \
  --policy "$POLICY_NAME/$POLICY_VERSION" \
  --program-identity-digest "$REVIEWED_PROGRAM_IDENTITY_DIGEST" \
  --verifier-identity-digest "$REVIEWED_VERIFIER_IDENTITY_DIGEST" \
  --resolver-base-url "$REVIEWED_PROOF_ARTIFACT_BASE_URL" \
  --tests "$REVIEWED_TEST_REPORT" --requires-live-evidence
scrollsdk setup cubesigner-policy prepare --dir . \
  --input .scrollsdk/inputs/cubesigner-policy/preparation.json --json
scrollsdk setup proof-publish --dir .
scrollsdk setup signer-kit --dir .
```

Use `--no-requires-live-evidence` **only when that is the reviewed release's
requirement**. It is never a workaround for missing acceptance. If already
available, supply `--live-evidence` to `prepare-input` with the reviewed report.
`--tests` is optional. Without it, the release records no report, `prepare` returns
`testEvidence: not-provided`, and later validation warns. The other release checks
still apply: Wasm hash, verifier provenance, protocol context and any required live
evidence.

A report that is supplied must contain its real `result`, `coreRevision`,
`wasmSha256` and `protocolContextSha256`, and all of them must match this build. It
may also carry compiled `bindings`, which are then compared with the
`proofArtifactBaseUrl`, `namespaceId`, `teePublicKey`, `bridgeKeyHash`,
`bridgeProgramCommitment` and `aggregateVkIdentity` compiled here. Obtain a report
from the release's real tests; neither CLI command creates passing test evidence.

`prepare-input` derives the known fields from current artifacts. `prepare` checks
all references and the remotely published immutable version and archives them
under `.data/cubesigner-policy-prepared/`; its selection is
`.scrollsdk/inputs/cubesigner-policy/expected.json`. No attachment receipt is
created. Interrupted local archive publication resumes through readback.
The configuration compiler imports this selection without changing frozen intent.

`proof-publish` is an explicit cloud publication boundary. `signer-kit` is local;
`signer-kit-publish` separately publishes under saved S3 intent or waits for the
existing reviewed publication record. Run it when ready:

```bash
scrollsdk setup signer-kit-publish --dir .
```

Its pending handoff does not prevent unrelated render or Secret upload. Other
services may be installed, but dependencies requiring TEE signatures can remain
blocked. This is not a claim the whole chain is operational.

## 3. Prepare runtime credentials now, or defer them

This follows the Core runbook's section "6. Sessions". No governance handoff and
no attachment approval are required to prepare a session for an already
authorized role. Review `bridge.cubesigner.runtimeSessionLifetimeSeconds` in the
deployment spec first; when it is omitted the session lifetime is 2592000
seconds (30 days).

```bash
scrollsdk setup render --dir .
scrollsdk setup signer-session --dir .
scrollsdk setup upload-secrets --dir .
```

The explicit `signer-session` stage calls `cubesigner-policy prepare-session`;
rendering alone creates no remote session. The runtime step checks the single
production key and role in `.data/doge-config.toml`, the session's
environment/organization, that the role and key are enabled and the key's
material ID, independently of the attachment. It reuses a valid local seed after
checking remote session metadata; otherwise it explicitly creates a session with
exactly `sign:btc:psbt:doge`, auth 300 seconds, refresh 86400 seconds and the
lifetime from `bridge.cubesigner.runtimeSessionLifetimeSeconds`. Session creation
is a provider mutation. It does not change key policy, vote, upload the seed or
restart pods.

To replace the session before it expires, run `scrollsdk cubesigner
refresh-session` from the deployment directory. It creates the replacement with
the same scope and lifetimes, overwrites the local seed, and reports the previous
session ID. The previous session stays valid until you revoke it. Follow the
rotation steps in [staged preparation](spec-preparation.md): upload, replace the
signer's active session file, activate, then revoke the previous session.

If an older governance handoff exists at
`.scrollsdk/inputs/cubesigner-policy/governance.json`, it is not required but is
still checked: its config and state must bind this organization, environment,
role and key, and a session lifetime recorded in it must equal the deployment
setting. A different recorded lifetime fails; the CLI never silently uses either
value in place of the other. Set the spec field to the reviewed value and
regenerate configuration, or archive a new handoff.

Runtime activation and session reuse accept both the `cs` CLI's `expiration`
and the TypeScript SDK's `session_exp` fields (Unix seconds). Conflicting or
nonnumeric values are rejected. Legacy SDK files without local expiration
metadata require a live provider lookup confirming that the matching session
exists and is unexpired. Refresh-token expiration, role, scope and Secret
delivery checks still apply. Validation preserves the original session bytes;
no field rename or session rotation is needed. Offline checkpoint export/import
still requires local expiration metadata because it cannot check the provider.

To defer only the signer credentials:

```bash
scrollsdk setup render --dir .
scrollsdk setup signer-session --dir . --defer-cubesigner
scrollsdk setup upload-secrets --dir . --defer-cubesigner
```

Deferred steps stay incomplete. Stale signer files are excluded from unrelated
upload. Later, rerun signer-session and upload without the flag; completed unrelated
steps are not repeated. A valid seed is reused, never automatically rotated.

Deferring the signer also defers the withdrawal processor. Other services may be
installed, up to and including the TSO, but do not install the withdrawal
processor until `make install-cubesigner-signer` has passed and the signer is
ready. A withdrawal processor started without the signer proposes a WF
transaction that the TSO cannot complete, and the withdrawal processor does not
retry an AdvanceL2 with a proposal on record until another WF transaction moves
its replay head. The SDK Makefile's
`install-withdrawal-processor` refuses to run in that state.

An interrupted creation leaves `.scrollsdk/cubesigner-session-creation.json`.
If the provider may have created a session but the seed was not saved, recover
the private seed or explicitly revoke that session before archiving the journal
and retrying. File existence alone does not establish a usable session. Expired,
revoked or overly broad sessions require explicit operator recovery/rotation.
Each instance needs its own seed and writable refresh cache; do not share caches.

## 4. Propose, approve, execute the identical request

This section is the governance side's procedure (Core runbook sections
"1. Approved change" and "5. Change the verifier version on a live key").
It is shown for completeness; the signer operator waits for its outcome and
then runs `verify-activation`. The proposer previews and executes the exact attachment while retaining
`RequireRoleSession` and the concrete `NamedPolicy#…/vN` entry. An unexpected
additional policy requires review; it must not be silently removed.

```bash
node "$GOV" attach --config "$GOV_CONFIG" --state "$GOV_STATE" \
  --log "$GOV_LOG" --version "$POLICY_VERSION"
node "$GOV" attach --config "$GOV_CONFIG" --state "$GOV_STATE" \
  --log "$GOV_LOG" --version "$POLICY_VERSION" --apply
node "$GOV" mfa "$MFA_ID" --config "$GOV_CONFIG" > "$APPROVAL_SNAPSHOT"
```

Exit 10 or an MFA ID means pending, not executed. Council members independently
review the exact method, path, complete body, environment/org/key/role, immutable
version and reproduced Wasm hash. Each authorized Council member uses their own
session, according to the selected MFA policy:

```bash
cs mfa get --mfa-id "$MFA_ID"
cs mfa approve-fido --mfa-id "$MFA_ID"
# A rejection is explicit: cs mfa reject-fido --mfa-id "$MFA_ID"
```

**Approval does not execute.** Capture each completed approval snapshot before
execution; the request can disappear afterward. The proposer resubmits the
identical config/state/version with all required `--mfa` IDs:

```bash
node "$GOV" mfa "$MFA_ID" --config "$GOV_CONFIG" > "$APPROVAL_SNAPSHOT"
node "$GOV" attach --config "$GOV_CONFIG" --state "$GOV_STATE" \
  --log "$GOV_LOG" --version "$POLICY_VERSION" --apply --mfa "$MFA_ID"
scrollsdk setup cubesigner-policy verify-activation --dir . --policy-only --json
```

Repeat `--mfa` for multiple IDs.

### Optional: archive governance evidence

When the governance side shares its config, state, operation log and approval
snapshots, the operator can archive them as evidence. This is optional; Core
keeps that evidence with the governance side (section "11. Evidence").

```bash
scrollsdk setup cubesigner-policy handoff --dir . --kind sealed-upgrade \
  --config "$GOV_CONFIG" --state "$GOV_STATE" --operations "$GOV_LOG" \
  --approval "$APPROVAL_SNAPSHOT" --json
```

`--session-lifetime` is optional; when given it must equal
`bridge.cubesigner.runtimeSessionLifetimeSeconds`. Repeat `--approval` for
multiple IDs. The adapter accepts the pinned
Core `mfa` output including its final `RESULT:` line and JSONL operation log.
It pins private copies and refuses a silently changed request/Council/lifetime.
Upgrading from a CLI that required `--session-lifetime`: when the deployment does
not set `bridge.cubesigner.runtimeSessionLifetimeSeconds`, the lifetime recorded in
the archived handoff applies (a prepared deployment cannot change its spec). When
the deployment sets it, the recorded value must be equal, or `prepare-session` and
`verify-activation` fail. Refresh such a handoff with the same `--session-lifetime`;
to drop the recorded value, remove
`.scrollsdk/inputs/cubesigner-policy/governance.json` and archive a new handoff
without the flag.
A rejection deletes the request; missing snapshots are reported unknown, never
assumed approved. Expired/partial/mismatched approvals fail. After timeout, inspect
current attachment and preserve the successful operation record; do not republish,
reattach or change genesis solely to repair a local checkpoint.

Policy-only verification still exits nonzero because credentials/delivery have
not been checked. Its private report distinguishes those missing checks.
With or without a handoff, the verifier reads the immutable policy version and
its Wasm hash, the key through its role, and requires the exact policy list
`[{RequireRoleSession: [role]}, NamedPolicy#.../vN]`. It also checks a fresh
signed **Full role attestation** against provider-trusted JWKS: the attested
role, its only key, that key's signed record and its exact policy list. Role
members can fetch this attestation; owner-only key attestation is not required.

Without a handoff, the result and `.scrollsdk/cubesigner-activation.json`
record `governance: not-provided`, because Core assigns attachment approval and
Council verification to the governance side. When a handoff is present (at the
default location or named with `--governance`), it is verified as well and a
failure blocks activation: Council seals, quorum/members/MFA, ACLs, owner/type,
attested role users, exact request and execution. Approval snapshots and
operation logs are reviewed Core evidence, not independently signed provider
audit history; that limitation is reported separately from fresh
binding/attestation checks. A file named with `--governance` must exist.

For an existing approved attachment, optionally import the original
config/state/log and approval evidence, and read back its version. For older receipts lacking complete
material bindings, run `prepare-input` and `prepare` for that same published
version; the original verified receipts remain intact. Do not initiate a fresh approval
round. Legacy `cubesigner-policy reconcile` remains available for verified
release/attachment receipts; `expected.json` never substitutes for those receipts.

## Initial provisioning differs from a sealed upgrade

Use the pinned Core setup sequence: check, create-role, create-policy, create-key,
add-key, add-operator, optional set-key-acl, publish/attach v1 or later, seal, verify.
Preview mutations, then apply them with the correct owner/operator identities.
The new key must remain unregistered and unfunded until sealing and verification;
finish this external provisioning before relying on it in production funding.
Do not use the sealed-upgrade approval sequence for every unsealed setup operation.

To archive optional evidence after reviewing that history, use an initial
handoff instead:

```bash
scrollsdk setup cubesigner-policy handoff --dir . --kind initial-provisioning \
  --config "$GOV_CONFIG" --state "$GOV_STATE" --operations "$GOV_LOG" \
  --initial-seal-last-reviewed --json
```

That explicit flag records the operator's reviewed unregistered/unfunded and
seal-before-registration declaration; it is not an on-chain proof. An existing
reviewed report can instead be supplied with `--provisioning`. When this
handoff is present, activation also requires fresh sealed object state, exact
execution and signed attestation.
Organization export/history controls and initial chain history remain explicit
external acceptance checks; a boolean declaration does not independently verify them.

## 5. Deliver Secrets and use the guarded installation target

Finish any deferred signer-session/upload first. If ExternalSecrets has not yet been
installed for the signer, apply **only** its SecretStore/ExternalSecret resources
so the controller can deliver the uploaded seed before any signer pod exists.
For example, with Helm and `yq` v4, from the deployment directory:

```bash
helm template cubesigner-signer oci://ghcr.io/dogeos69/scroll-sdk/helm/cubesigner-signer \
  --version 0.1.11 --namespace "$NAMESPACE" \
  --values values/cubesigner-signer-production.yaml \
  | yq 'select(.kind == "SecretStore" or .kind == "ExternalSecret")' \
  | kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" apply -f -
```

Review the rendered destination resources before applying them. This command is
an explicit Kubernetes mutation and creates no signer workload. Apply the prepared `protocol-context-config` ConfigMap using
`make install-scroll-common KUBE_CONTEXT="$KUBE_CONTEXT" NAMESPACE="$NAMESPACE"`, and wait for both
`cubesigner-signer-env` and `cubesigner-signer-session` to be delivered. Avoid
printing Secret data; activation compares their contents in memory.

```bash
scrollsdk setup cubesigner-policy prepare-runtime-secrets --dir . \
  --kube-context "$KUBE_CONTEXT" --namespace "$NAMESPACE"
scrollsdk setup cubesigner-policy verify-activation --dir . \
  --kube-context "$KUBE_CONTEXT" --namespace "$NAMESPACE" --json
make install-cubesigner-signer KUBE_CONTEXT="$KUBE_CONTEXT" NAMESPACE="$NAMESPACE"
```

On a fresh cluster the signer chart has not created its ExternalSecrets yet, so
`verify-activation` has no Secrets to compare. `prepare-runtime-secrets` delivers
them without creating a signer workload. If they are missing, `verify-activation`
fails with an `E744` message that names this command.

The companion **scroll-sdk** `examples/Makefile.example` change delivers the Secrets
only when either one is missing, so upgrades and manually delivered Secrets are left
alone. It then runs activation again immediately before Helm, with the same
context/namespace/chart/version/values. It checks effective rendered env entries, key Secret indirection,
read-only seed mount, one replica/private cache, current provider bindings and
the actual delivered seed. A cached success report never authorizes installation.
A read-only preflight cannot eliminate a provider change between check and install;
the Core signer retains its static runtime readiness checks.

Existing operator Makefiles are preserved. Update only their
`install-cubesigner-signer` recipe by adding these lines immediately before the
existing Helm command (with a real tab):

```make
	kubectl --context "$(KUBE_CONTEXT)" -n "$(NAMESPACE)" get secret cubesigner-signer-env cubesigner-signer-session >/dev/null 2>&1 || scrollsdk setup cubesigner-policy prepare-runtime-secrets --dir . --kube-context "$(KUBE_CONTEXT)" --values values/cubesigner-signer-production.yaml --chart oci://ghcr.io/dogeos69/scroll-sdk/helm/cubesigner-signer --chart-version 0.1.11 --namespace "$(NAMESPACE)"
	scrollsdk setup cubesigner-policy verify-activation --dir . --kube-context "$(KUBE_CONTEXT)" --values values/cubesigner-signer-production.yaml --chart oci://ghcr.io/dogeos69/scroll-sdk/helm/cubesigner-signer --chart-version 0.1.11 --namespace "$(NAMESPACE)"
```

Pinned older SDK revisions do not inherit this template change. Ship/select the
companion revision before claiming generated installs are guarded. Raw `helm`
can bypass the Make target; this is not Kubernetes admission enforcement.
The verifier itself never installs, restarts, signs, approves or rotates.

## 6. Keep live acceptance separate

The activation report at `.scrollsdk/cubesigner-activation.json` never claims an
installation occurred. After explicit installation, verify running WP transport
`bridge_proof_ref_v1`, gateway production mode, immutable identifier and digest,
and the actual mounted protocol context. Run the existing
`setup deployment-preflight --proof-live` for its documented topology checks; those alone
are not a signing/denial test.

Use the release's controlled acceptance harness and archive real positive proof
retrieval/signing and tampered or mismatched proof rejection **before native
signing**. Record proof/store readback evidence, running pins, policy/key/context,
request/response hashes and the positive/negative results. An empty-request
rejection, unit fixture, testnet fallback or import check does not establish this.
Do not broadcast real withdrawals to test CLI orchestration.

When the release requires live evidence before production activation, use the
pinned runbook's separately governed, unregistered/unfunded mainnet-type canary
and approved real proof/PSBT fixtures first. The canary must use the reviewed
context/resolver/program policy; an unrelated testnet result cannot qualify the
production release. Preserve its scoped evidence and the release owner's explicit
production binding. Do not disable the requirement to break a dependency cycle.

Import the actual reviewed exercise report without rebaking or rewriting unrelated values:

```bash
scrollsdk setup cubesigner-policy import-acceptance --dir . --report "$REVIEWED_LIVE_REPORT" --json
scrollsdk setup cubesigner-policy verify-activation --dir . --kube-context "$KUBE_CONTEXT" --namespace "$NAMESPACE" --json
```

The imported report contract extends the existing bound live evidence with
`schema: scrollsdk/cubesigner-live-acceptance/v1`, `result: passed`,
`policyIdentifier`, `keyId`, `protocolContextSha256`, `policyArtifactDigest`,
`realProofSigned`, `tamperedProofDeniedBeforeNativeSigning`, `artifactStoreReadback`,
`wpTransport: bridge_proof_ref_v1`, and
`gatewayMode: production_verifier_key_policy`. It also requires `proofArtifactUrl`, `proofSha256`, `signingResponseSha256` and
`denialResponseSha256` identifying the archived real exercise. These fields must come from the
reviewed real exercise, never be invented to satisfy a gate. CLI validation of a
reviewed report is not independent reproduction of that exercise. A canary report explicitly sets `scope: canary`, preserves the actual canary
`keyId`, and adds `targetKeyId`, `canaryKeyType: SecpDogeAddr`,
`canaryUnregisteredAndUnfunded`, `canaryGovernanceVerified` and
`productionBindingReviewed`. The release owner must review that binding; the
immutable policy, Wasm, context and resolver remain exact. The CLI does not
replace the canary key ID with the production key. Its status is
`canary-evidence-validated-production-not-verified`, not production acceptance.
Legacy verified receipt consumers retain their original same-key requirement.
No report means acceptance remains `not-verified`.

## Resume and status

Only plans with the current workflow steps can resume. Older workflow layouts
are not migrated: a mismatch fails before any step runs or saved state changes.
Within the current workflow, completed steps and valid sessions are reused;
deferred session preparation/upload resumes independently. Never delete state
or rerun genesis to resume a governance wait.

The build handoff, expected-policy selection, optional governance handoff and
activation report have distinct meanings. Handoff outcomes separately show build, published
version, proposal, per-ID approval state, recorded execution, binding verification,
governance and live acceptance. Recorded is not verified. Preparation success
always leaves signer activation pending until the fresh guard succeeds.
