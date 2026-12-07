/* eslint-disable @typescript-eslint/no-explicit-any -- Adapters for existing commands and deployment TOML. */
import * as toml from '@iarna/toml'
import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual} from 'node:util'

import type {DeploymentSpec} from '../types/deployment-spec.js'
import type {PreparationPlan, PreparationRunner, PreparationStep} from './preparation-plan.js'

import {CONTRACTS_DOCKER_DEFAULT_TAG} from '../constants/docker.js'
import {discoverAwsResources} from './aws-resource-discovery.js'
import {prepareCapacityManager} from './capacity-manager.js'
import {prepareDstackNetworkForSpec} from './capacity-manager-network.js'
import {createCapacityDocumentAfterPreparation} from './capacity-runtime.js'
import {writeContractsHelmValues} from './contracts-helm-values.js'
import {cubesignerSessionExpiration} from './cubesigner-session-format.js'
import {parseDatabaseUrl} from './dstack-database.js'
import {resolveEnvValue} from './non-interactive.js'
import {prepareAwsRoles} from './preparation-aws-roles.js'
import {prepareCubesignerPolicy} from './preparation-cubesigner-policy.js'
import {awaitDeploymentKitPublication, exportPreparationDeploymentKit} from './preparation-deployment-kit.js'
import {bindPreparedDstackAws, prepareDstackAws} from './preparation-dstack-aws.js'
import {feeWalletKmsIntent, prepareFeeWalletKms, productionFeeWallet} from './preparation-fee-wallet.js'
import {checkPrivateKey, dogecoinRpc, prepareEthereumAnchor, prepareHelperFunding, prepareProductionBridgeFunding, prepareProductionWallets} from './preparation-funding.js'
import {prepareLocalGenesis} from './preparation-genesis.js'
import {prepareGrafanaAdmin} from './preparation-grafana.js'
import {assertHelperFundingImage, checkHelperRecoveryTimelock, prepareManagedHelper, prepareManagedHelperFunding, verifyManagedHelperFunding} from './preparation-helper.js'
import {helperFeeWalletWif, usesManagedHelper} from './preparation-helper-identity.js'
import {AwaitingInput, localPath, privateWrite} from './preparation-io.js'
import {importPreparationPolicyReceipts} from './preparation-policy-receipts.js'
import {bindPreparedProofAws, reuseProofAws} from './preparation-proof-aws.js'
import {prepareSequencerKms, productionSequencer} from './preparation-sequencer-kms.js'
import {checkProofDeployment} from './proof-deployment-check.js'
import {exportCoordinatorMaterializers} from './proof-image-tools.js'
import {readProofMaterials} from './proof-materials.js'
import {readProofSoftwareRelease} from './proof-software-release.js'
import {buildProofTopology} from './proof-topology-init.js'
import {writeHelmValues} from './spec-helm-values.js'
import {specKubernetesTarget} from './spec-kubernetes-target.js'
import {resolveSpecProofStorage} from './spec-proof-storage.js'
import {specAwsSecretPrefix} from './spec-secret-prefix.js'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/run.js')
export type Invoke = (root: string, step: string, args: string[], environment?: Record<string, string>) => Promise<void>

/**
 * Environment for a preparation step child. Children run inside the deployment directory, so a relative
 * `NODE_EXTRA_CA_CERTS` given to the parent (for example an RDS CA bundle under the private repository) is
 * resolved against the parent's working directory before it is handed down; otherwise Node silently ignores it.
 */
export function preparationChildEnvironment(step: string, environment: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {...base, ...environment, SCROLLSDK_PREPARATION_STEP: step}
  if (env.NODE_EXTRA_CA_CERTS && !path.isAbsolute(env.NODE_EXTRA_CA_CERTS)) env.NODE_EXTRA_CA_CERTS = path.resolve(cwd, env.NODE_EXTRA_CA_CERTS)
  return env
}

export const invokePreparationCommand: Invoke = async (root, step, args, environment = {}) => {
  const logs = localPath(root, '.scrollsdk/logs')
  fs.mkdirSync(logs, {mode: 0o700, recursive: true})
  const fd = fs.openSync(path.join(logs, `${step}.log`), 'a', 0o600)
  try {
    await new Promise<void>((resolve, reject) => {
      const commandArgs = args[0] === 'cubesigner' ? args : ['setup', ...args]
      const child = spawn(process.execPath, [CLI, ...commandArgs, '--json'], {cwd: root, env: preparationChildEnvironment(step, environment), stdio: ['ignore', fd, fd]})
      child.once('error', () => reject(new Error(`Unable to start ${step}`)))
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Step ${step} failed; inspect .scrollsdk/logs/${step}.log privately`)))
    })
  } finally {fs.closeSync(fd)}
}

function requiredFile(root: string, input: string | undefined, label: string): string {
  if (!input) throw new AwaitingInput({message: `${label} is required`})
  const file = path.resolve(root, input)
  if (!fs.existsSync(file)) throw new AwaitingInput({file, message: `Supply ${label}, then rerun the same preparation command`})
  if (!fs.statSync(file).isFile()) throw new Error(`${label} must be a regular file`)
  return file
}

const optional = (name: string, value: string | undefined): string[] => value ? [`--${name}`, value] : []

export class CommandPreparationRunner implements PreparationRunner {
  constructor(private readonly invoke: Invoke = invokePreparationCommand, private readonly exportMaterializers = exportCoordinatorMaterializers) {}
  async run(step: PreparationStep, spec: DeploymentSpec, root: string, plan: PreparationPlan): Promise<void> {
    const p = spec.preparation!
    const command = (args: string[], environment?: Record<string, string>) => this.invoke(root, step.id, args, {
      ...(usesManagedHelper(spec) && !feeWalletKmsIntent(spec) && fs.existsSync(path.join(root, '.data/bridge-helper-seed')) && !process.env.DOGECOIN_FEE_WALLET_KEY ? {DOGECOIN_FEE_WALLET_KEY: helperFeeWalletWif(root, spec)} : {}),
      ...environment,
    })
    const bridgeArgs = ['-N', '--image', p.bridge.image, '--ethereum-da-probe', 'direct', ...(p.bridge.mode === 'production' ? ['--production'] : [])]
    switch (step.id) {
      case 'dstack-network': {prepareDstackNetworkForSpec(root, spec); break}

      case 'capacity-manager': {
        prepareCapacityManager(root)
        // From here on, capacity.yaml is the source for capacity changes (scrollsdk capacity deploy).
        for (const warning of createCapacityDocumentAfterPreparation(root)) process.stderr.write(`Warning: ${warning}\n`)
        break
      }

      case 'bootstrap': {
        await command(['generate-from-spec', '--spec', '.scrollsdk/intent.json', '--output', '.', '--bootstrap', '--sdk-dir', plan.sdkDirectory, '--force'])
        break
      }

      case 'genesis-local': {await prepareLocalGenesis(root, spec, this.invoke); break}

      case 'identities': {
        await command(['gen-keystore', '-N', ...optional('aws-profile', p.awsIam?.awsProfile)]); break
      }

      case 'bridge-sequencer-kms': {prepareSequencerKms(root, spec); break}

      case 'bridge-fee-wallet-kms': {prepareFeeWalletKms(root, spec); break}

      case 'aws-roles': {prepareAwsRoles(root, spec); break}

      case 'bridge-fee-wallet': {productionFeeWallet(root, spec); break}

      case 'aws-resources': {discoverAwsResources(root, spec); break}

      case 'proof-aws': {reuseProofAws(root, spec); break}

      case 'dstack-aws': {prepareDstackAws(root, spec); break}

      case 'dstack': {
        bindPreparedDstackAws(root, spec)
        const d = p.dstack
        if (d?.databaseUrlEnv) {
          const url = process.env[d.databaseUrlEnv]
          if (!url) throw new AwaitingInput({message: `Set ${d.databaseUrlEnv} to the existing dstack database URL`})
          const parsed = parseDatabaseUrl(url)
          if (parsed.protocol !== 'postgresql+asyncpg:' || parsed.searchParams.has('sslmode')) throw new Error('Dstack database URL requires postgresql+asyncpg and ssl, not sslmode')
          const file = path.join(root, 'config.toml')
          const config = toml.parse(fs.readFileSync(file, 'utf8')) as any
          config.db ??= {}; config.db.DSTACK_DB_CONNECTION_STRING = `$ENV:${d.databaseUrlEnv}`
          privateWrite(file, toml.stringify(config))
        }

        if (d?.mode === 'external') break
        const args = ['dstack-config', '-N', ...(d?.providers ?? []).flatMap(provider => ['--provider', provider]), ...optional('project', spec.capacityManager?.project ?? d?.project), ...optional('gcp-project-id', d?.gcpProjectId)]
        if (d?.aws) {
          const awsConfig = path.join(root, '.data/dstack/aws-backend.json')
          privateWrite(awsConfig, JSON.stringify({iamInstanceProfile: d.aws.iamInstanceProfile, publicIps: d.aws.publicIps, vpcIds: d.aws.vpcIds}, null, 2) + '\n')
          args.push('--aws-backend-config', awsConfig)
        }

        if (d?.vastaiApiKeyEnv) {
          if (!process.env[d.vastaiApiKeyEnv]?.trim()) throw new AwaitingInput({message: `Set ${d.vastaiApiKeyEnv} to the Vast.ai API key, then rerun the same preparation command`})
          args.push('--vastai-api-key-env', d.vastaiApiKeyEnv)
        }

        if (d?.vastaiApiKeyFile) args.push('--vastai-api-key-file', requiredFile(root, d.vastaiApiKeyFile, 'Vast.ai key file'))
        if (d?.gcpServiceAccountFile) args.push('--gcp-service-account', requiredFile(root, d.gcpServiceAccountFile, 'GCP service account file'))
        await command(args); break
      }

      case 'dstack-db': case 'blockscout-db': {
        const {admin} = spec.database
        if (!admin) throw new Error('Database preparation requires database.admin')
        const password = resolveEnvValue(admin.password)
        if (!password) throw new AwaitingInput({message: 'Supply the database administrator password through its configured environment reference'})
        const file = localPath(root, 'config.toml')
        const config = toml.parse(fs.readFileSync(file, 'utf8')) as any
        config.db ??= {}
        const previous = config.db.admin
        config.db.admin = {DATABASE: admin.database, PASSWORD: '$ENV:SCROLLSDK_DB_ADMIN_PASSWORD', PUBLIC_HOST: admin.host, PUBLIC_PORT: String(admin.port), USERNAME: admin.username, VPC_HOST: admin.vpcHost ?? admin.host, VPC_PORT: String(admin.vpcPort ?? admin.port)}
        // Preserve the operator's explicit TLS policy while supplying temporary credentials.
        for (const key of ['SSL_CA', 'SSL_MODE']) if (previous?.[key] !== undefined) config.db.admin[key] = previous[key]
        privateWrite(file, toml.stringify(config))
        try {
          await command(['db-init', '-N', '--databases', step.id === 'dstack-db' ? 'dstack' : 'blockscout'], {SCROLLSDK_DB_ADMIN_PASSWORD: password})
        } finally {
          // Preserve newly created application DSNs while removing temporary admin input.
          const latest = toml.parse(fs.readFileSync(file, 'utf8')) as any
          latest.db ??= {}
          if (previous === undefined) delete latest.db.admin
          else latest.db.admin = previous
          privateWrite(file, toml.stringify(latest))
        }

        break
      }

      case 'genesis': {
        await command(['gen-l2-artifacts', '-N', '--skip-deployment-salt-update', ...(p.genesis?.contractsSource ? ['--contracts-source', path.resolve(root, p.genesis.contractsSource)] : ['--image-tag', CONTRACTS_DOCKER_DEFAULT_TAG])]); break
      }

      case 'bridge-prepare': {
        await command(['bridge-init', '--step', '1-prepare', ...bridgeArgs, ...(p.bridge.mode === 'helper' ? ['--seed-env', 'SCROLLSDK_PREPARATION_HELPER_SEED'] : [])], p.bridge.mode === 'helper' ? {SCROLLSDK_PREPARATION_HELPER_SEED: spec.bridge.seedString!} : undefined); break
      }

      case 'ethereum-anchor': {await prepareEthereumAnchor(root, spec); break}
      case 'managed-helper-prepare': {assertHelperFundingImage(p.bridge.image); prepareManagedHelper(root, spec); break}
      case 'managed-helper-funding': {await prepareManagedHelperFunding(root, spec, dogecoinRpc(root)); break}
      case 'managed-helper-setup':
      case 'managed-helper-fund': {
        if (step.id === 'managed-helper-setup') await checkHelperRecoveryTimelock(spec, dogecoinRpc(root))
        await command(['bridge-init', '--step', step.id === 'managed-helper-setup' ? '2-setup' : '4-fund', ...bridgeArgs.filter(arg => arg !== '--production'), '--managed-helper-wallets'])
        break
      }

      case 'managed-helper-verify': {await verifyManagedHelperFunding(root, spec, dogecoinRpc(root)); break}
      case 'production-wallets': {await prepareProductionWallets(root, spec, dogecoinRpc(root)); break}
      case 'production-funding': {await prepareProductionBridgeFunding(root, spec, dogecoinRpc(root)); break}
      case 'helper-funding': {await prepareHelperFunding(root, spec, dogecoinRpc(root)); break}
      case 'helper-setup': {await command(['bridge-init', '--step', '2-setup', ...bridgeArgs]); break}
      case 'helper-fund': {await command(['bridge-init', '--step', '4-fund', ...bridgeArgs]); break}
      case 'bridge-info': {await command(['bridge-init', '--step', '3-bridge-info', ...bridgeArgs]); break}
      case 'protocol-context': {await command(['bridge-init', '--step', '5-protocol-context', ...bridgeArgs]); break}
      case 'external-inputs': {
        for (const item of p.inputs ?? []) {
          const source = requiredFile(root, item.source, 'external runtime input')
          privateWrite(localPath(root, item.destination), fs.readFileSync(source))
        }

        break
      }

      case 'cubesigner-policy-build': {await prepareCubesignerPolicy(root, command); break}

      case 'proof-release-bake': {
        const release = p.proofRelease!
        await command(['proof-image-tools', '--action', 'prepare-real', '--release', requiredFile(root, release.manifest, 'approved proof release manifest'), '--release-sha256', release.sha256!, '--protocol-context', '.data/protocol_context.json', '--output', '.data/proof-release-preparation', '--initial-bridge-redeem-script-hex', bridgeRedeemScriptHex(root)]); break
      }

      case 'proof-materializer-export': {
        const release = p.proofRelease!
        const selected = readProofSoftwareRelease(requiredFile(root, release.manifest, 'approved proof release manifest'), release.sha256!)
        this.exportMaterializers({expectedRevision: selected.manifest.revision, image: selected.manifest.images['proof-coordinator'], outputDir: localPath(root, '.data/proof-release-materializers')}); break
      }

      case 'proof-worker-image-check': {
        const release = p.proofRelease!
        const selected = readProofSoftwareRelease(requiredFile(root, release.manifest, 'approved proof release manifest'), release.sha256!)
        await command(['proof-worker-image-check', '--image', selected.manifest.images['prover-worker-cuda'], '--preparation-receipt', '.data/proof-release-preparation/proof-release-preparation-v1.json', '--output', '.data/proof-worker-image-check-v1.json']); break
      }

      case 'proof-materials': {
        const m = p.proofRelease ? {...p.proofMaterials,
          batchMaterializer: '.data/proof-release-materializers/scroll-runtime-materializer',
          chunkMaterializer: '.data/proof-release-materializers/materialize-chunk-oneshot',
          preparationReceipt: '.data/proof-release-preparation/proof-release-preparation-v1.json',
          productionWorkerReceipt: '.data/proof-worker-image-check-v1.json',
        } : p.proofMaterials
        const receipt = m.receipt ?? '.data/proof-materials-v1.json'
        localPath(root, receipt)
        if (m.mode === 'existing' && !m.receipt) {
          requiredFile(root, spec.proofTopology!.compiler.identityFilePath, 'compiler identity input')
          break
        }

        if (m.mode !== 'existing') {
          const compiler = spec.proofTopology!.compiler.image
          const args = ['proof-materials', '-N', '--generation', m.mode, '--compiler-image', `${compiler.repository}@${compiler.digest}`, '--output', receipt, ...optional('mock-worker-image', m.mockWorkerImage)]
          for (const [name, value] of [['preparation-receipt', m.preparationReceipt], ['production-worker-receipt', m.productionWorkerReceipt], ['chunk-materializer', m.chunkMaterializer], ['batch-materializer', m.batchMaterializer]] as const) if (value) args.push(`--${name}`, requiredFile(root, value, name))
          await command(args)
        }

        const materials = readProofMaterials(requiredFile(root, receipt, 'proof materials receipt'), root)
        const previous = resolveSpecProofStorage(spec).proofTopology!
        const topology = buildProofTopology({artifactStore: previous.active!.artifactStore, deploymentName: spec.metadata.name, enforcement: previous.enforcement, generation: previous.generation, materials, mode: previous.mode, runtime: {
          artifactKeyPrefix: previous.deployment.artifactKeyPrefix, blockWitnessDir: previous.active!.realScroll.chunkBlockWitnessDir, observeRealProofDeadlineMs: previous.observeRealProofDeadlineMs,
          proofCoordinatorPublicUrl: previous.deployment.proverPublicUrl!, publicS3EndpointUrl: previous.deployment.publicS3EndpointUrl,
          rpcWitnessUrl: previous.active!.realScroll.chunkWitnessRpcUrl, witnessSource: previous.active!.realScroll.chunkWitnessSource,
          workerLaunch: previous.active!.workerLaunch,
        }})
        const file = path.join(root, '.data/doge-config.toml')
        const config = toml.parse(fs.readFileSync(file, 'utf8')) as any
        config.proof_topology = topology
        privateWrite(file, toml.stringify(config))
        break
      }

      case 'charts': case 'charts-published': case 'render-final': {
        if (spec.bridge?.cubesigner?.mode === 'production_verifier_key_policy') importPreparationPolicyReceipts(root)
        if (step.id === 'charts' && spec.identities?.bootnodes?.length) {
          const file = localPath(root, '.data/doge-config.toml')
          const before = toml.parse(fs.readFileSync(file, 'utf8')) as any
          const existing = before.bootnodeReth?.instances ?? []
          if (spec.identities.bootnodes.some(node => !existing.some((saved: {index: number}) => saved.index === node.index))) {
            // Recover old per-instance preparation that accidentally dropped earlier
            // bootnodes. These are local P2P keys, never transaction-signing keys.
            await command(['gen-keystore', '-N', '--service', 'bootnode-reth', '--no-accounts'])
            const after = (toml.parse(fs.readFileSync(file, 'utf8')) as any).bootnodeReth?.instances ?? []
            if (existing.some((saved: {index: number}) => !isDeepStrictEqual(after.find((node: {index: number}) => node.index === saved.index), saved))
              || spec.identities.bootnodes.some(node => !after.some((saved: {index: number}) => saved.index === node.index))) throw new Error('Bootnode recovery did not preserve existing identities and restore the declared node set')
          }
        }

        bindPreparedProofAws(root)
        bindPreparedDstackAws(root, spec)
        // Proof contracts bind the complete doge-config file. Prepare credentials
        // before compiling that binding, never between compilation and export.
        await prepareGrafanaAdmin(root)
        const args = ['prep-charts', '-N', '--skip-auth-check', '--skip-l2-contract-deployment-block']
        // Proof preparation needs compiled service configuration, not a ready
        // HTTPS edge. The final render still validates deployment ingress.
        if (step.id !== 'render-final' && step.stage) args.push('--proof-preparation')
        const receipt = p.proofMaterials.receipt ?? '.data/proof-materials-v1.json'
        if (fs.existsSync(path.resolve(root, receipt))) args.push('--proof-materials-receipt', receipt)
        if (p.proofPublication && step.id !== 'charts') args.push('--proof-publication-receipt', '.data/proof-program-publication-v1.json')
        await command(args)
        if (step.id === 'render-final') writeContractsHelmValues(root)
        writeHelmValues(root, spec, {deferIngressValidation: step.id !== 'render-final' && Boolean(step.stage)})
        break
      }

      case 'proof-publish': {
        const publication = p.proofPublication!
        await command(['proof-bundle-publish', '--apply', '--release', requiredFile(root, publication.release ?? p.proofRelease?.manifest, 'proof release manifest'), '--release-sha256', (publication.releaseSha256 ?? p.proofRelease?.sha256)!, '--materials', p.proofMaterials.receipt ?? '.data/proof-materials-v1.json', ...optional('aws-profile', publication.awsProfile)]); break
      }

      case 'secrets': {
        const policy = p.bridge.production
        if (p.bridge.mode === 'production' && policy) {
          const sequencer = productionSequencer(root, spec)
          if (!sequencer.kms) checkPrivateKey(sequencer.publicKey, policy.sequencerKeyEnv!)
          productionFeeWallet(root, spec)
        }

        await command(['gen-secrets', '-N']); break
      }

      case 'cubesigner-session': {
        const config = toml.parse(fs.readFileSync(localPath(root, '.data/doge-config.toml'), 'utf8')) as any
        if (config.cubesigner?.mode === 'production_verifier_key_policy' || config.cubesigner?.expectedPolicy || fs.existsSync(localPath(root, '.scrollsdk/inputs/cubesigner-policy/governance.json'))) {
          await command(['cubesigner-policy', 'prepare-session', '--dir', '.'])
        } else {
          // Keep completed deployments' explicit legacy flow. Never rotate a complete seed on resume.
          const files = ['secrets/cubesigner-signer-session.json', 'secrets/cubesigner-signer.env']
          if (files.every(file => fs.existsSync(localPath(root, file)) && fs.statSync(localPath(root, file)).size > 0)) {
            let session: any
            try {session = JSON.parse(fs.readFileSync(localPath(root, files[0]), 'utf8'))} catch {throw new AwaitingInput({message: 'Existing runtime session is invalid; explicit recovery is required, no session was rotated'})}
            const role = config.cubesigner?.roles?.[0]
            if (!role || session.role_id !== role.role_id || !((cubesignerSessionExpiration(session) ?? 0) > Date.now() / 1000) || !(session.session_info?.refresh_token_exp > Date.now() / 1000)
              || fs.readFileSync(localPath(root, files[1]), 'utf8').trim() !== `DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID="${role.keys[0].key_id}"`) throw new AwaitingInput({message: 'Existing runtime session/key/expiry mismatch; explicit recovery is required, no session was rotated'})
          }

          if (!files.every(file => fs.existsSync(localPath(root, file)) && fs.statSync(localPath(root, file)).size > 0)) {
            if (files.some(file => fs.existsSync(localPath(root, file)))) throw new AwaitingInput({message: 'Partial CubeSigner session files require explicit recovery; no session was rotated'})
            await command(['cubesigner', 'refresh-session', '-N', '--doge-config', '.data/doge-config.toml'])
          }
        }

        break
      }

      case 'deployment-kit': {await exportPreparationDeploymentKit(root); break}
      case 'deployment-kit-published': {
        await (p.deploymentKitPublication?.mode === 's3' ? command(['publish-deployment-kit', '--apply', ...optional('aws-profile', p.deploymentKitPublication.awsProfile)]) : awaitDeploymentKitPublication(root, 'scrollsdk setup signer-kit-publish'));
        break
      }

      case 'proof-check': {await checkProofDeployment({deploymentDir: root, scope: step.stage ? 'preparation' : 'activation'}); break}
      case 'secret-upload': case 'cubesigner-secret-upload': {
        const signerOnly = step.id === 'cubesigner-secret-upload'
        if (spec.bridge?.cubesigner && (signerOnly || !step.stage)) {
          for (const name of ['cubesigner-signer-session.json', 'cubesigner-signer.env']) {
            const file = localPath(root, `secrets/${name}`)
            if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) throw new AwaitingInput({file, message: 'Required CubeSigner runtime Secret input is missing or empty. Run scrollsdk setup cubesigner-policy prepare-session --dir . for the prepared production workflow, or explicitly recover legacy credentials, then rerun setup upload-secrets. Uploading other available files does not satisfy this prerequisite.'})
          }
        }

        const upload = p.secretUpload ?? (spec.infrastructure.provider === 'aws' ? {provider: 'aws' as const} : undefined)
        if (!upload) throw new Error('Configure preparation.secretUpload for the external Secret store before uploading')
        const {kubeContext, namespace} = specKubernetesTarget(spec)
        if (spec.monitoring?.slack?.enabled && !kubeContext) throw new AwaitingInput({message: 'Set infrastructure.kubeContext to upload monitoring Secrets'})
        await command(['push-secrets', '-N', ...(step.stage ? [signerOnly ? '--cubesigner-only' : '--exclude-cubesigner'] : []), '--provider', upload.provider, ...optional('aws-region', upload.awsRegion ?? spec.infrastructure.aws?.region), ...optional('aws-prefix', upload.provider === 'aws' ? specAwsSecretPrefix(spec) : undefined), ...optional('kube-context', kubeContext), ...optional('namespace', namespace)])
        if (kubeContext && !signerOnly) await command(['monitoring-secrets', '--apply', '--kube-context', kubeContext, '--namespace', namespace])
        break
      }

      default: {throw new Error(`Unsupported preparation step: ${step.id}`)}
    }
  }
}

/** The genesis Bridge redeem script that bridge-funding derived; Core's real bake checks it against the protocol context. */
function bridgeRedeemScriptHex(root: string): string {
  let script: unknown
  try {script = (JSON.parse(fs.readFileSync(path.join(root, '.data/bridge.json'), 'utf8')) as {redeem_script_hex?: unknown}).redeem_script_hex} catch {script = undefined}
  if (typeof script !== 'string' || !/^(?:[\da-f]{2})+$/i.test(script)) throw new Error('.data/bridge.json has no valid hex redeem_script_hex; complete bridge-funding first')
  return script.toLowerCase()
}
