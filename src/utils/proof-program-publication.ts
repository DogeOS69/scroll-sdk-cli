import {spawnSync} from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type {ProofMaterialsV1} from '../types/proof-materials.js'
import type {ProofProgramPublicationV1} from '../types/proof-program-publication.js'
import type {ProofDeploymentContract} from './proof-deployment-contract.js'
import type {ValidatedProofTopologyBundle} from './proof-topology-compiler.js'

import {PROOF_PROGRAM_PUBLICATION_SCHEMA} from '../types/proof-program-publication.js'
import {readProofArtifactStore} from './artifact-stores.js'
import {readProofAwsConfig} from './proof-aws-config.js'
import {proofArtifactS3Endpoint} from './proof-aws-provisioner.js'
import {resolveContractFile} from './proof-deployment-contract.js'
import {immutableProofImage, readProofMaterials} from './proof-materials.js'
import {
  PROOF_PUBLICATION_FILES,
  UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE,
  UPGRADE_GENESIS_SNAPSHOT_WORKER_OPTION,
  UPGRADE_GENESIS_SNAPSHOT_WORKER_PATH,
  proofFileHash,
  proofImageRevisionWarning,
  proofRegularFile,
  readProofSoftwareRelease,
} from './proof-software-release.js'
import {validateProofTopologyBundle} from './proof-topology-compiler.js'

export const DEFAULT_PROOF_PROGRAM_PUBLICATION_RECEIPT = '.data/proof-program-publication-v1.json'

interface BundleFile {
  prefix: string
  relativePath: string
  sha256: string
  sizeBytes: number
  source: string
}

export interface ProofProgramPublicationPlan {
  artifactStore: ProofProgramPublicationV1['artifactStore']
  bundleId: string
  coreRevision: string
  files: BundleFile[]
  proofTopologyBundleRevision: string
  publicEndpointUrl: string
  publisherImage?: string
  publisherScript?: string
  releaseSha256?: string
  uploadEndpointUrl: string
}

export type ProofProgramCommandRunner = (
  command: string,
  args: string[],
  options?: {env?: NodeJS.ProcessEnv},
) => string

export type AnonymousObjectReader = (url: string) => Promise<{sha256: string; sizeBytes: number}>

export interface PlanProofProgramPublicationOptions {
  artifactSource?: 'doge-config' | 'proof-aws'
  coreDir?: string
  deploymentDir: string
  dogeConfig?: string
  materialsReceipt: string
  proofAwsConfig: string
  release?: string
  releaseSha256?: string
  run?: ProofProgramCommandRunner
  topologyBundle: string
}

export interface PublishProofProgramOptions extends PlanProofProgramPublicationOptions {
  anonymousRead?: AnonymousObjectReader
  awsProfile?: string
  expectedPlan?: ProofProgramPublicationPlan
  output: string
  warn?: (message: string) => void
}

const EXPECTED_BUNDLE_PATHS = new Set([
  'batch/app.vmexe',
  'batch/openvm.toml',
  'bridge/batch-aggregation-openvm.toml',
  'bridge/batch-aggregation.vmexe',
  'bridge/bridge-artifact-manifest.json',
  'bridge/bridge-state.vmexe',
  'bridge/l2-range-aggregation-topology-program.json',
  'bridge/openvm.toml',
  'chunk/app.vmexe',
  'chunk/openvm.toml',
  'protocol_context.json',
])

function command(command: string, args: string[], options: {env?: NodeJS.ProcessEnv} = {}): string {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options.env,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 1_800_000,
  })
  if (result.error) throw new Error(`${command} failed: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${command} failed: ${(result.stderr || result.stdout).trim()}`)
  return result.stdout
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function regularFile(file: string, label: string): string {
  const resolved = path.resolve(file)
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(resolved)
  } catch {
    throw new Error(`${label} does not exist: ${resolved}`)
  }

  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
    throw new Error(`${label} must be a nonempty regular, non-symlink file: ${resolved}`)
  }

  return resolved
}

function publisherContract(script: string): Array<{prefix: string; relativePath: string}> {
  const body = fs.readFileSync(regularFile(script, 'dogeos-core real-proof publisher'), 'utf8')
  const found = [...body.matchAll(/^\s*"(DOGEOS_[\dA-Z_]+):([^\n\r"]+)"\s*$/gm)]
    .map(match => ({prefix: match[1], relativePath: match[2]}))
  if (found.length !== 11 || new Set(found.map(item => item.prefix)).size !== 11
    || new Set(found.map(item => item.relativePath)).size !== 11) {
    throw new Error('dogeos-core publisher must expose exactly 11 unique BUNDLE_FILES entries')
  }

  const paths = new Set(found.map(item => item.relativePath))
  if ([...EXPECTED_BUNDLE_PATHS].some(item => !paths.has(item)) || [...paths].some(item => !EXPECTED_BUNDLE_PATHS.has(item))) {
    throw new Error('dogeos-core publisher bundle contract changed; update scrollsdk before publishing')
  }

  return found
}

/**
 * Upgrade genesis only. The compiled Worker contract passes the snapshot bundle
 * when the deployment context declares one (`proofTopology.deployment.upgradeGenesis`);
 * it must then point at the staged copy every Worker launcher downloads.
 */
function workerNeedsUpgradeSnapshot(topology: ValidatedProofTopologyBundle): boolean {
  const argv = topology.worker?.argv ?? []
  const index = argv.indexOf(UPGRADE_GENESIS_SNAPSHOT_WORKER_OPTION)
  if (index === -1) return false
  if (argv[index + 1] !== UPGRADE_GENESIS_SNAPSHOT_WORKER_PATH) {
    throw new Error(`Worker contract passes ${UPGRADE_GENESIS_SNAPSHOT_WORKER_OPTION} ${argv[index + 1] ?? '(no value)'}; recompile with proofTopology.deployment.upgradeGenesis so it reads the staged ${UPGRADE_GENESIS_SNAPSHOT_WORKER_PATH}`)
  }

  return true
}

/**
 * The converter writes the snapshot bundle beside the protocol context. The
 * bridge program commits to the bundle's genesis state, so a bundle from another
 * conversion is refused here instead of by every Worker at start-up.
 */
function upgradeSnapshotSource(protocolContext: string, bridgeGenesisStateHash: string): string {
  const name = UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE[1]
  const file = regularFile(path.join(path.dirname(protocolContext), name), 'Upgrade-genesis snapshot bundle beside the protocol context')
  let stateHash: unknown
  try {
    stateHash = JSON.parse(fs.readFileSync(file, 'utf8'))?.genesis_state?.state_hash
  } catch {
    throw new Error(`Upgrade-genesis snapshot bundle is not valid JSON: ${file}`)
  }

  if (typeof stateHash !== 'string' || !/^0x[\da-f]{64}$/.test(stateHash)) throw new Error(`Upgrade-genesis snapshot bundle has no genesis_state.state_hash: ${file}`)
  if (stateHash !== bridgeGenesisStateHash) {
    throw new Error(`Upgrade-genesis snapshot bundle genesis state ${stateHash} does not match the Bridge bake ${bridgeGenesisStateHash}; use the ${name} the Bridge was baked from`)
  }

  return file
}

function materialPath(deploymentDir: string, file: {path: string}, label: string): string {
  return regularFile(path.resolve(deploymentDir, file.path), label)
}

function sourceMap(
  deploymentDir: string,
  materials: ProofMaterialsV1,
  topology: ValidatedProofTopologyBundle,
): Map<string, string> {
  const software = materials.software.artifacts
  const {bridge} = materials
  if (!software || !bridge?.artifacts.workerIdentityBundle || !materials.images.productionWorker) {
    throw new Error('Program publication requires complete real proof materials, Bridge bake, and a production Worker image')
  }

  if (!topology.manifest.generated_materials) throw new Error('Real topology bundle does not contain compiler-generated materials')
  const tag5 = regularFile(
    path.join(topology.bundleDir, topology.manifest.generated_materials, 'program-manifests/l2-range-aggregation-topology-program.json'),
    'Compiler-generated tag-5 program manifest',
  )
  const protocol = regularFile(path.resolve(deploymentDir, bridge.protocolContextPath), 'Deployment protocol context')
  if (sha256(protocol) !== bridge.protocolContextSha256) throw new Error('Deployment protocol context changed after Bridge bake')
  const snapshot: Array<[string, string]> = workerNeedsUpgradeSnapshot(topology)
    ? [[UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE[1], upgradeSnapshotSource(protocol, bridge.genesisStateHash)]]
    : []
  return new Map([
    ['batch/app.vmexe', materialPath(deploymentDir, software.batchAppExe, 'Batch vmexe')],
    ['batch/openvm.toml', materialPath(deploymentDir, software.batchAppConfig, 'Batch OpenVM config')],
    ['bridge/batch-aggregation.vmexe', materialPath(deploymentDir, bridge.artifacts.l2RangeAppExe, 'L2-range vmexe')],
    ['bridge/batch-aggregation-openvm.toml', materialPath(deploymentDir, bridge.artifacts.l2RangeAppConfig, 'L2-range OpenVM config')],
    ['bridge/bridge-artifact-manifest.json', materialPath(deploymentDir, bridge.artifacts.nativeManifest, 'Bridge manifest')],
    ['bridge/bridge-state.vmexe', materialPath(deploymentDir, bridge.artifacts.appExe, 'Bridge vmexe')],
    ['bridge/l2-range-aggregation-topology-program.json', tag5],
    ['bridge/openvm.toml', materialPath(deploymentDir, bridge.artifacts.appConfig, 'Bridge OpenVM config')],
    ['chunk/app.vmexe', materialPath(deploymentDir, software.chunkAppExe, 'Chunk vmexe')],
    ['chunk/openvm.toml', materialPath(deploymentDir, software.chunkAppConfig, 'Chunk OpenVM config')],
    ['protocol_context.json', protocol],
    ...snapshot,
  ])
}

function bundleId(files: Array<Pick<BundleFile, 'relativePath' | 'sha256' | 'sizeBytes'>>): string {
  const hash = crypto.createHash('sha256')
  for (const file of [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
    hash.update(`${file.relativePath}\0${file.sha256}\0${file.sizeBytes}\n`)
  }

  return hash.digest('hex')
}

/** Compare only the published program/protocol objects (eleven, twelve for an upgrade genesis), never runtime revision. */
export function assertProofPublicationContent(root: string, contract: ProofDeploymentContract, materials: ProofMaterialsV1, publication: ProofProgramPublicationV1): void {
  if (!publication.files || typeof publication.files !== 'object' || Array.isArray(publication.files)) throw new Error('Publication content must bind exactly the canonical program/protocol files')
  const topology = validateProofTopologyBundle(resolveContractFile(root, contract.topology.bundleDir), {preflightOnly: false})
  const sources = sourceMap(root, materials, topology)
  if (Object.keys(publication.files).length !== sources.size
    || Object.keys(publication.files).some(name => !sources.has(name))) throw new Error(`Publication content must bind exactly the ${sources.size} canonical program/protocol files`)
  const files = [...sources].map(([relativePath, source]) => {
    const file = proofRegularFile(source)
    const sha256 = proofFileHash(file)
    const sizeBytes = fs.statSync(file).size
    const published = publication.files[relativePath]
    if (!published || published.sha256 !== sha256 || published.sizeBytes !== sizeBytes
      || published.key !== `${publication.artifactStore?.keyPrefix}/${relativePath}`) throw new Error(`Publication content differs from selected material: ${relativePath}; republish the current program bundle`)
    return {relativePath, sha256, sizeBytes}
  })
  if (publication.bundleId !== bundleId(files)) throw new Error('Publication content bundle ID does not match its program/protocol files')
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/u, '')
}

function checkCoreRevision(coreDir: string, expected: string, run: ProofProgramCommandRunner): void {
  const actual = run('git', ['-C', coreDir, 'rev-parse', 'HEAD']).trim()
  if (actual !== expected) throw new Error(`dogeos-core checkout revision ${actual} does not match materials revision ${expected}`)
  const dirty = run('git', ['-C', coreDir, 'status', '--porcelain', '--untracked-files=no']).trim()
  if (dirty) throw new Error('dogeos-core checkout has tracked changes; use the exact clean release source')
}

export function planProofProgramPublication(options: PlanProofProgramPublicationOptions): ProofProgramPublicationPlan {
  const deploymentDir = path.resolve(options.deploymentDir)
  const run = options.run ?? command
  const materials = readProofMaterials(path.resolve(deploymentDir, options.materialsReceipt), deploymentDir)
  const coreRevision = materials.software.sourceRevisions?.dogeosCore
  if (!coreRevision) throw new Error('Proof materials do not record a dogeos-core source revision')
  if (options.release && options.coreDir) throw new Error('release and legacy core-dir are mutually exclusive')
  const release = options.release
    ? readProofSoftwareRelease(path.resolve(deploymentDir, options.release), options.releaseSha256 ?? '')
    : undefined
  let publisherScript: string | undefined
  if (release) {
    if (release.manifest.revision !== coreRevision) throw new Error('Release and materials core revisions differ')
    for (const [key, name] of [['topologyCompiler', 'dogeos-proof-topology'], ['productionWorker', 'prover-worker-cuda']] as const) {
      const materialImage = materials.images[key]
      if (!materialImage || immutableProofImage(materialImage) !== release.manifest.images[name]) throw new Error(`Release ${name} image differs from materials`)
    }

    if (!materials.software.artifacts) throw new Error('Release publication requires complete software artifacts')
  } else {
    if (!options.coreDir) throw new Error('Publication requires a digest-verified release manifest; core-dir is legacy compatibility only')
    const coreDir = path.resolve(options.coreDir)
    checkCoreRevision(coreDir, coreRevision, run)
    publisherScript = path.join(coreDir, 'tools/real-proving/publish-real-proving-bundle.sh')
  }

  const contract = release ? PROOF_PUBLICATION_FILES.map(([prefix, relativePath]) => ({prefix, relativePath})) : publisherContract(publisherScript!)
  const topology = validateProofTopologyBundle(path.resolve(deploymentDir, options.topologyBundle), {preflightOnly: false})
  if (topology.mode !== 'active' || topology.generation !== 'real' || !topology.worker) {
    throw new Error('Program publication requires an installable active/real topology bundle with a Worker contract')
  }

  if (workerNeedsUpgradeSnapshot(topology)) {
    if (publisherScript && !fs.readFileSync(publisherScript, 'utf8').includes('--upgrade-genesis-snapshot-bundle)')) {
      throw new Error('dogeos-core publisher cannot publish the upgrade-genesis snapshot bundle; use a release that supports --upgrade-genesis-snapshot-bundle')
    }

    contract.push({prefix: UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE[0], relativePath: UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE[1]})
  }

  const productionImage = immutableProofImage(materials.images.productionWorker!)
  if (immutableProofImage(topology.worker.image) !== productionImage) {
    throw new Error('Topology Worker image does not match the validated real proof materials')
  }

  const sources = sourceMap(deploymentDir, materials, topology)
  const files = contract.map(({prefix, relativePath}) => {
    const source = sources.get(relativePath)
    if (!source) throw new Error(`No scrollsdk source mapping for publisher artifact ${relativePath}`)
    return {prefix, relativePath, sha256: sha256(source), sizeBytes: fs.statSync(source).size, source}
  })
  const id = bundleId(files)
  let store: {bucket: string; keyPrefix: string; region: string}
  let publicEndpointUrl: string
  if (options.artifactSource === 'doge-config') {
    const shared = readProofArtifactStore(deploymentDir, options.dogeConfig).store
    const endpoint = proofArtifactS3Endpoint(shared.region)
    if (shared.endpointUrl && trimSlash(shared.endpointUrl) !== endpoint) throw new Error('doge-config publication requires the regional AWS S3 endpoint; use proof-aws for an explicitly configured public gateway')
    store = shared
    publicEndpointUrl = endpoint
  } else {
    const {config: aws} = readProofAwsConfig(deploymentDir, options.proofAwsConfig)
    store = aws.artifactStore
    publicEndpointUrl = aws.artifactReadTransport.publicEndpointUrl
  }

  return {
    artifactStore: {
      bucket: store.bucket,
      keyPrefix: `${store.keyPrefix}/proof-programs/${id}`,
      region: store.region,
    },
    bundleId: id,
    coreRevision,
    files,
    proofTopologyBundleRevision: topology.manifest.bundle_revision,
    publicEndpointUrl: trimSlash(publicEndpointUrl),
    ...(publisherScript ? {publisherScript} : {publisherImage: release!.manifest.images['proof-bundle-publisher'], releaseSha256: release!.sha256}),
    uploadEndpointUrl: proofArtifactS3Endpoint(store.region),
  }
}

function parsePublisherOutput(body: string, expectedPairs: number): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of body.trim().split(/\r?\n/u)) {
    const match = /^(DOGEOS_[\dA-Z_]+_(?:URL|SHA256))=(\S+)$/.exec(line)
    if (!match || result.has(match[1])) throw new Error('dogeos-core publisher returned malformed or duplicate output')
    result.set(match[1], match[2])
  }

  if (result.size !== expectedPairs) throw new Error(`dogeos-core publisher returned ${result.size} env pairs; expected ${expectedPairs}`)
  return result
}

async function anonymousObjectRead(url: string): Promise<{sha256: string; sizeBytes: number}> {
  const response = await fetch(url, {redirect: 'follow'})
  if (!response.ok) throw new Error(`Anonymous artifact GET returned HTTP ${response.status}: ${url}`)
  const body = Buffer.from(await response.arrayBuffer())
  return {sha256: crypto.createHash('sha256').update(body).digest('hex'), sizeBytes: body.length}
}

function stageBundle(files: BundleFile[], root: string): void {
  for (const file of files) {
    const destination = path.join(root, file.relativePath)
    fs.mkdirSync(path.dirname(destination), {recursive: true})
    fs.copyFileSync(file.source, destination, fs.constants.COPYFILE_EXCL)
    if (sha256(destination) !== file.sha256 || fs.statSync(destination).size !== file.sizeBytes) {
      throw new Error(`Staged proof artifact changed during copy: ${file.relativePath}`)
    }
  }
}

export async function publishProofProgramBundle(options: PublishProofProgramOptions): Promise<{
  receipt: ProofProgramPublicationV1
  receiptPath: string
}> {
  const plan = planProofProgramPublication(options)
  if (options.expectedPlan && JSON.stringify(plan) !== JSON.stringify(options.expectedPlan)) throw new Error('Publication plan changed after review')
  const receiptPath = path.resolve(options.deploymentDir, options.output)
  if (fs.existsSync(receiptPath)) throw new Error(`Refusing to overwrite proof publication receipt: ${receiptPath}`)
  fs.mkdirSync(path.dirname(receiptPath), {recursive: true})
  const staged = fs.mkdtempSync(path.join(path.dirname(receiptPath), '.proof-program-publication-'))
  const cidFile = staged + '.cid'
  try {
    stageBundle(plan.files, staged)
    const run = options.run ?? command
    const env: NodeJS.ProcessEnv = {...process.env, AWS_REGION: plan.artifactStore.region}
    if (options.awsProfile) env.AWS_PROFILE = options.awsProfile
    delete env.DOGEOS_PROVER_WORKER_TOKEN
    const args = [
      '--bundle-dir', plan.publisherImage ? '/bundle' : staged,
      '--bucket', plan.artifactStore.bucket,
      '--key-prefix', plan.artifactStore.keyPrefix,
      '--endpoint-url', plan.uploadEndpointUrl,
      '--public-endpoint-url', plan.publicEndpointUrl,
      '--skip-bucket-setup',
    ]
    const upgradeSnapshot = plan.files.some(file => file.relativePath === UPGRADE_GENESIS_SNAPSHOT_PUBLICATION_FILE[1])
    if (upgradeSnapshot) args.push('--upgrade-genesis-snapshot-bundle')
    let body: string
    let publisherImageRevision: string | undefined
    if (plan.publisherImage) {
      if (/[\n\r,]/.test(staged)) throw new Error('Unsupported publisher mount path')
      run('docker', ['pull', plan.publisherImage])
      const revision = run('docker', ['image', 'inspect', plan.publisherImage, '--format', '{{ index .Config.Labels "org.opencontainers.image.revision" }}']).trim()
      const revisionWarning = proofImageRevisionWarning('proof-bundle-publisher image', revision, plan.coreRevision)
      if (revisionWarning) {
        publisherImageRevision = revision
        ;(options.warn ?? console.warn)(revisionWarning)
      }

      const mapping = run('docker', ['image', 'inspect', plan.publisherImage, '--format', '{{ index .Config.Labels "dogeos.proof-bundle.mapping" }}']).trim()
      if (mapping !== 'v1-11-files') throw new Error('Publisher image mapping contract differs from release')
      if (upgradeSnapshot && run('docker', ['image', 'inspect', plan.publisherImage, '--format', '{{ index .Config.Labels "dogeos.proof-bundle.upgrade-genesis-snapshot" }}']).trim() !== 'opt-in') {
        throw new Error('Publisher image cannot publish the upgrade-genesis snapshot bundle; use a release that supports --upgrade-genesis-snapshot-bundle')
      }

      const profile = options.awsProfile ? ['--profile', options.awsProfile] : []
      let credentials = JSON.parse(run('aws', ['configure', 'export-credentials', '--format', 'process', ...profile], {env})) as {AccessKeyId?: string; Expiration?: string; SecretAccessKey?: string; SessionToken?: string}
      if (credentials.AccessKeyId && credentials.SecretAccessKey && !credentials.SessionToken && !credentials.Expiration) {
        // An IAM-user profile is valid operator authentication. Exchange it
        // on the host; the publisher container only receives temporary keys.
        const session = JSON.parse(run('aws', ['sts', 'get-session-token', '--duration-seconds', '3600', '--output', 'json', ...profile], {env}))
        credentials = session.Credentials ?? {}
      }

      if (!credentials.AccessKeyId || !credentials.SecretAccessKey || !credentials.SessionToken || !credentials.Expiration || Date.parse(credentials.Expiration) <= Date.now() || !Number.isFinite(Date.parse(credentials.Expiration))) throw new Error('Publisher requires unexpired temporary AWS credentials')
      const dockerEnv = {...process.env, AWS_ACCESS_KEY_ID: credentials.AccessKeyId, AWS_REGION: plan.artifactStore.region, AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey, AWS_SESSION_TOKEN: credentials.SessionToken}
      body = run('docker', [
        'run', '--rm', '--cidfile', cidFile, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
        '--mount', `type=bind,src=${staged},dst=/bundle,readonly`,
        '-e', 'AWS_ACCESS_KEY_ID', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'AWS_SESSION_TOKEN', '-e', 'AWS_REGION',
        '-e', 'AWS_EC2_METADATA_DISABLED=true', plan.publisherImage, ...args,
      ], {env: dockerEnv})
    } else {
      body = run(plan.publisherScript!, args, {env})
    }

    const published = parsePublisherOutput(body, plan.files.length * 2)
    const read = options.anonymousRead ?? anonymousObjectRead
    const files: ProofProgramPublicationV1['files'] = {}
    for (const file of plan.files) {
      const url = published.get(`${file.prefix}_URL`)
      const publishedSha = published.get(`${file.prefix}_SHA256`)
      const expectedUrl = `${plan.publicEndpointUrl}/${plan.artifactStore.bucket}/${plan.artifactStore.keyPrefix}/${file.relativePath}`
      if (url !== expectedUrl || publishedSha !== file.sha256) {
        throw new Error(`Publisher output does not bind the staged ${file.relativePath}`)
      }

      const anonymous = await read(url)
      if (anonymous.sha256 !== file.sha256 || anonymous.sizeBytes !== file.sizeBytes) {
        throw new Error(`Anonymous artifact readback mismatch: ${file.relativePath}`)
      }

      files[file.relativePath] = {
        key: `${plan.artifactStore.keyPrefix}/${file.relativePath}`,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        url,
      }
    }

    const receipt: ProofProgramPublicationV1 = {
      artifactStore: plan.artifactStore,
      bundleId: plan.bundleId,
      coreRevision: plan.coreRevision,
      files,
      proofTopologyBundleRevision: plan.proofTopologyBundleRevision,
      publishedAt: new Date().toISOString(),
      ...(plan.releaseSha256 ? {publisherImage: plan.publisherImage, releaseSha256: plan.releaseSha256} : {}),
      ...(publisherImageRevision ? {publisherImageRevision} : {}),
      schema: PROOF_PROGRAM_PUBLICATION_SCHEMA,
      schemaVersion: 1,
      verification: {anonymousHttpReadback: 'passed', authenticatedS3Readback: 'passed'},
    }
    fs.mkdirSync(path.dirname(receiptPath), {recursive: true})
    const temporaryReceipt = path.join(staged, 'publication-receipt.json')
    fs.writeFileSync(temporaryReceipt, `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx', mode: 0o600})
    fs.linkSync(temporaryReceipt, receiptPath)
    return {receipt, receiptPath}
  } finally {
    if (fs.existsSync(cidFile)) {
      const id = fs.readFileSync(cidFile, 'utf8').trim()
      if (/^[\da-f]{64}$/.test(id)) {
        try { (options.run ?? command)('docker', ['rm', '--force', id]) } catch { /* --rm may already have removed it. */ }
      }

      fs.rmSync(cidFile, {force: true})
    }

    fs.rmSync(staged, {force: true, recursive: true})
  }
}
