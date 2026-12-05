# Deployment signing identities

Staged preparation prepares local keys, or reads existing AWS KMS identities, for
`sequencer-reth`, `bootnode-reth`, `fee-oracle` and `eth-da-submitter`. It also
prepares the deployment accounts. Declare them in the spec's `identities` and
`accounts` blocks; `setup aws` prepares them in its identity step:

```bash
scrollsdk setup plan --spec deployment-spec.yaml --output deployment
scrollsdk setup aws --dir deployment
```

The step writes canonical service identities to `.data/doge-config.toml` and the
account addresses to `config.toml`. It does not generate Geth keystores, deploy
services, upload Secrets, create AWS resources or configure S3 archives. Later
stages, including `setup genesis`, reuse the saved identities.

`setup gen-keystore`, `setup l2-sequencer-reth`, `setup fee-oracle` and
`setup eth-da-submitter` are internal preparation steps. Run on their own, they
fail with an error that points to the staged commands.

## Declare identities

See the [identity intent reference](spec-projection.md#declare-identity-operations-separately-from-configuration)
for the full schema. In short:

- A sequencer has two separate identities: its P2P nodekey and its block-signing
  key. A bootnode only needs a P2P nodekey. P2P nodekeys remain local Secret
  material, including when the sequencer's block signer uses KMS.
- Local signers and nodekeys support `create`, `import` and `reuse`. `create`
  keeps an existing saved identity on reruns; it never rotates. `import` reads
  the private key from the environment variable named by `privateKeyEnv` when
  `setup aws` runs, and refuses a key that would replace an existing identity.
- AWS KMS identities support `reuse` only. Prepare the key and its workload role
  with the infrastructure templates, set `kms.keyId`, and select the role under
  `infrastructure.aws.roles`. `setup aws` reads the key, then pins its resolved
  ARN and public key, so retargeting an alias cannot silently rotate a prepared
  identity. It never creates a key, alias or role.

## Deployment accounts

Without `accounts.deployer.privateKey`, `setup aws` generates a random deployer
and reuses it on reruns. To import an existing deployer instead, set
`accounts.deployer.privateKey: "$ENV:DEPLOYER_PRIVATE_KEY"` before `setup plan`
and supply the variable privately; see
[spec preparation](spec-preparation.md#optionally-supply-an-existing-deployer-key).

An empty `OWNER_ADDR` defaults to the deployer, whose private key is already
available. An explicit owner is never replaced. Zero or invalid addresses and
mismatched owner/deployer keys are rejected. If an explicit owner has no
matching local owner or deployer key, the CLI warns that external wallet or
multisig access must be confirmed before deployment. No separate owner key is
generated. `setup genesis` and `deployment-preflight` repeat the check. These
checks cannot establish access to an external wallet, and editing `OWNER_ADDR`
never transfers an existing contract's on-chain ownership.

## Reruns and failures

Rerunning `setup aws` reuses existing keys and checks derived addresses. An
existing address without its required private key or KMS reference is an error.
Changing an established signing identity or P2P key is not an implicit operation;
plan identity migrations separately, including genesis and contract authorities.

The step validates local identities before writing and saves each completed
service. If a later operation fails, correct the failure and rerun `setup aws`:
earlier identities remain available for reuse. This is not an atomic transaction
across AWS and local files.

Private keys are never printed. Keep the private deployment directory out of
version control.

## Archive configuration

The DA archive is configured in the spec under `ethereumDa.blobArchive.s3`, not
through a signer command. `setup aws` reads the existing bucket's region; the
bucket, its retention and the submitter's writer policy come from the
infrastructure templates. See [the archive guide](ethereum-da-s3.md).

## Existing deployments

The old Geth `gen-keystore` behavior and its regeneration and keystore-password
flags are retired. Existing key files are not deleted. A deployment prepared
before the staged flow keeps its saved identities; preserve its directory and
use its original CLI for recovery.
