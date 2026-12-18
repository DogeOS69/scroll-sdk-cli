/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values integration fixtures. */
import bitcore from 'bitcore-lib-doge'
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import sinon from 'sinon'

import type {DeploymentSpec} from '../../src/types/deployment-spec.js'

import Generate from '../../src/commands/setup/generate-from-spec.js'
import {ALB_SERVICES} from '../../src/utils/existing-alb.js'
import {reconcileDeploymentIngresses} from '../../src/utils/public-service-ingress.js'
import {mergeBootstrapValues} from '../../src/utils/spec-bootstrap.js'
import {createSdkFixture} from '../helpers/sdk-templates.js'

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const feeMode = 'DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE'
const read = (directory: string, name: string): any => yaml.load(fs.readFileSync(path.join(directory, 'values', `${name}-production.yaml`), 'utf8'))

describe('spec values runtime policy across entry points', () => {
  let root: string
  let sdk: string
  let cwd: string
  let revision: string
  let spec: DeploymentSpec
  beforeEach(() => {
    cwd = process.cwd()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-values-policy-'))
    sdk = path.join(root, 'scroll-sdk')
    revision = createSdkFixture(sdk)
    fs.mkdirSync(path.join(root, 'operator'))
    process.chdir(path.join(root, 'operator'))
    spec = yaml.load(fs.readFileSync(path.join(cli, 'test/fixtures/deployment-spec/minimal.yaml'), 'utf8')
      .replaceAll('$ENV:OWNER_ADDRESS', '0x0000000000000000000000000000000000000001')
      .replaceAll(/\$ENV:[A-Z_a-z]\w*/g, 'NONFUNCTIONAL_TEST_PLACEHOLDER')) as DeploymentSpec
    delete spec.feeOracle
    spec.contracts.feeVaultDogeRecipientAddress = new bitcore.PrivateKey(null, bitcore.Networks.testnet).toAddress().toString()
    spec.identities = {bootnodes: [{index: 0, nodekey: {action: 'create'}}], ethDaSubmitter: {action: 'create', backend: 'local'}, feeOracle: {action: 'create', backend: 'local'}, sequencers: [{index: 0, nodekey: {action: 'create'}, signer: {action: 'create', backend: 'local'}}]}
    spec.proofTopology = {active: {artifactStore: {kind: 'local_fs'}, profile: 'withdrawal_mock_prover', realScroll: {} as any, workerLaunch: 'local_cpu'}, compiler: {identityFilePath: '.data/compiler.json', image: {digest: `sha256:${'a'.repeat(64)}`, repository: 'example.invalid/compiler'}}, deployment: {proverPublicUrl: 'https://proof.example.invalid'}, enforcement: 'observe', generation: 'mock', mode: 'disabled', observeRealProofDeadlineMs: 1000}
    spec.images = {services: Object.fromEntries(['l2Rpc', 'l2Sequencer', 'l2Bootnode', 'withdrawalProcessor'].map(key => [key, {tag: 'explicit-test-release'}]))}
    sinon.stub(console, 'log')
  })
  afterEach(() => {
    sinon.restore()
    process.chdir(cwd)
    fs.rmSync(root, {force: true, recursive: true})
  })
  const run = async (mode: string, directory: string, ...args: string[]): Promise<void> => {
    fs.writeFileSync('deployment-spec.yaml', yaml.dump(spec))
    await Generate.run([mode, '--output', directory, '--json', ...args], cli)
  }

  it('regenerates shared public ingress settings without losing Portal paths', async () => {
    spec.infrastructure.aws!.sharedAlb = {
      certificateArn: `arn:aws:acm:${spec.infrastructure.aws!.region}:${spec.infrastructure.aws!.accountId}:certificate/00000000-0000-0000-0000-000000000000`,
      groupName: 'public-example', services: ['frontends', 'l2-reth-rpc-public'],
    }
    const directory = path.join(root, 'deployment')
    await run('--bootstrap', directory, '--sdk-dir', sdk, '--force')
    const portal = read(directory, 'frontends')
    expect(portal.ingress.main.annotations['alb.ingress.kubernetes.io/group.name']).eq('public-example')
    const routes = [{path: '/', pathType: 'Prefix'}, {path: '/api', pathType: 'Prefix', service: {name: 'example-api', port: 80}}]
    portal.ingress.main.hosts[0].paths = routes
    fs.writeFileSync(path.join(directory, 'values/frontends-production.yaml'), yaml.dump(portal))
    spec.frontend.hosts = {...spec.frontend.hosts, frontend: 'renamed.example.invalid'}
    await run('--with-values', directory, '--sdk-dir', sdk, '--force')
    const regenerated = read(directory, 'frontends')
    expect(regenerated.ingress.main.hosts[0]).deep.eq({host: 'renamed.example.invalid', paths: routes})
    expect(regenerated.ingress.main.enabled).eq(true)
    expect(read(directory, 'l2-reth-rpc-public').ingress.websocket.enabled).eq(false)
  })

  it("refuses a kept Makefile whose withdrawal-processor chart drops the signers' ML-DSA-65 transport keys", async () => {
    const directory = path.join(root, 'deployment')
    await run('--bootstrap', directory, '--sdk-dir', sdk, '--force')
    fs.writeFileSync(path.join(directory, 'Makefile'), 'WITHDRAWAL_PROCESSOR_CHART_VERSION ?= 0.1.29\n')
    const values = path.join(directory, 'values/withdrawal-processor-production.yaml')
    const before = fs.readFileSync(values, 'utf8')
    for (const mode of ['--bootstrap', '--with-values', '--values-only']) {
      let error: unknown
      try {await run(mode, directory, '--sdk-dir', sdk, '--force')} catch (error_) {error = error_}
      expect(String(error)).to.include('withdrawal-processor chart >= 0.1.30')
      expect(fs.readFileSync(values, 'utf8')).to.equal(before)
    }
  })

  it('rolls back a failed bootstrap and preserves an operator Makefile on retry', async () => {
    const directory = path.join(root, 'deployment')
    const obstruction = path.join(directory, '.data/protocol_seed.toml')
    fs.mkdirSync(obstruction, {recursive: true})
    fs.writeFileSync(path.join(directory, '.scrollsdkignore'), '.scrollsdk/\n')
    fs.mkdirSync(path.join(directory, '.scrollsdk'))
    fs.writeFileSync(path.join(directory, '.scrollsdk/state.json'), 'private workflow state')
    let error: unknown
    try {await run('--bootstrap', directory, '--sdk-dir', sdk, '--force')} catch (error_) {error = error_}
    expect(error).to.be.instanceOf(Error)
    expect(fs.existsSync(path.join(directory, 'Makefile'))).false
    expect(fs.existsSync(path.join(directory, 'config.toml'))).false
    expect(fs.existsSync(path.join(directory, 'values'))).false
    expect(fs.readFileSync(path.join(directory, '.scrollsdk/state.json'), 'utf8')).eq('private workflow state')
    fs.rmdirSync(obstruction)
    const makefile = '# operator-owned Makefile\nNAMESPACE ?= reviewed-test\n'
    fs.writeFileSync(path.join(directory, 'Makefile'), makefile)
    await run('--bootstrap', directory, '--sdk-dir', sdk, '--force')
    expect(fs.readFileSync(path.join(directory, 'Makefile'), 'utf8')).eq(makefile)
    expect(fs.existsSync(path.join(directory, 'config.toml'))).true
    expect(fs.existsSync(path.join(directory, 'values/frontends-config.yaml'))).true
    expect(fs.readdirSync(root).filter(name => name.includes('.scrollsdk-generation-'))).empty
  })

  for (const network of ['mainnet', 'testnet'] as const) {
    it(`bootstraps ${network} before policy receipts exist without downgrading enforcement`, async () => {
      spec.dogecoin.network = network
      spec.contracts.feeVaultDogeRecipientAddress = new bitcore.PrivateKey(null, network === 'mainnet' ? bitcore.Networks.livenet : bitcore.Networks.testnet).toAddress().toString()
      spec.bridge.cubesigner = {mode: 'production_verifier_key_policy'}
      // Mainnet accepts only active/real/enforce, so the fixture's disabled/mock/observe topology is replaced.
      if (network === 'mainnet') {
        spec.proofTopology = {
          ...spec.proofTopology!,
          active: {...spec.proofTopology!.active!, profile: 'real_scroll_prover', workerLaunch: 'external'},
          deployment: {...spec.proofTopology!.deployment, productionWorkerImage: {digest: `sha256:${'b'.repeat(64)}`, repository: 'example.invalid/prover-worker'}},
          enforcement: 'enforce',
          generation: 'real',
          mode: 'active',
        }

        spec.proofCoordinator = {s3AuthMode: 'ambient'}
        spec.proofArtifacts = {s3: {bucket: 'fixture-proof-artifacts', keyPrefix: 'proofs', region: 'us-east-2'}}
        // Mainnet requires the Ethereum DA blob archive, and at least 3 recovery slots with a threshold of at least 2.
        spec.bridge.recovery = {...spec.bridge.recovery, slotHashes: ['aa', 'bb', 'cc'].map(byte => byte.repeat(20)), threshold: 2}
        spec.ethereumDa = {...spec.ethereumDa, blobArchive: {s3: {bucket: 'fixture-da-archive', enabled: true, keyPrefix: 'blobs', region: 'us-east-2'}}}
      }

      const directory = path.join(root, 'deployment')
      await run('--bootstrap', directory, '--sdk-dir', sdk)
      expect(fs.existsSync(path.join(directory, 'config.toml'))).to.equal(true)
      const values = read(directory, 'cubesigner-signer')
      const env = Object.fromEntries(values.env.map((item: any) => [item.name, item.value]))
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE).to.equal('production_verifier_key_policy')
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_IDENTIFIER).to.equal('')
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_ARTIFACT_DIGEST).to.equal('')
      expect(values.probes.readiness.spec.httpGet.path).to.equal('/ready')
      expect(fs.readFileSync(path.join(directory, '.data/doge-config.toml'), 'utf8')).to.include('production_verifier_key_policy')

      // Reusing bootstrap output must not let runtime rendering bypass receipts.
      const before = fs.readFileSync(path.join(directory, 'values/cubesigner-signer-production.yaml'), 'utf8')
      for (const mode of ['--with-values', '--values-only']) {
        let error: unknown
        try {await run(mode, directory, '--sdk-dir', sdk, '--force')} catch (error_) {error = error_}
        expect(String(error)).to.include('requires release and attachment receipts')
        expect(fs.readFileSync(path.join(directory, 'values/cubesigner-signer-production.yaml'), 'utf8')).to.equal(before)
      }
    })
  }

  it('does not ignore supplied invalid policy receipts during bootstrap', async () => {
    spec.bridge.cubesigner = {
      mode: 'production_verifier_key_policy',
      policyReceipts: {} as any,
      roles: [{keys: [{keyId: 'fixture-key', keyType: 'SecpDogeTestAddr', materialId: 'fixture-material', publicKey: new bitcore.PrivateKey().toPublicKey().toString()}], name: 'fixture-role', roleId: 'fixture-role'}],
    }
    let error: unknown
    const directory = path.join(root, 'deployment')
    try {await run('--bootstrap', directory, '--sdk-dir', sdk)} catch (error_) {error = error_}
    expect(String(error)).to.include('Policy input requires a pinned SHA-256')
    expect(fs.existsSync(directory)).to.equal(false)
  })

  for (const rpcSelection of ['both', 'http', 'ws', 'none'])
    for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`projects existing ALB bindings through ${mode} with ${rpcSelection} RPC endpoints on fresh generation and regeneration`, async () => {
    spec.infrastructure = {...spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture', region: 'us-east-1'}, provider: 'aws'}
    // Exercise the stacked bootstrap fix together with existing ALB projection.
    if (mode === '--bootstrap') spec.bridge.cubesigner = {mode: 'production_verifier_key_policy'}
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    const prefix = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:'
    spec.infrastructure.aws!.alb = {bindings: {}, endpoints: {public: {listenerArn: `${prefix}listener/app/example/0000000000000000/1111111111111111`, loadBalancerArn: `${prefix}loadbalancer/app/example/0000000000000000`}}, mode: 'existing'}
    let index = 0
    for (const [name, entry] of Object.entries(ALB_SERVICES)) {
      const file = path.join(directory, 'values', entry.file)
      if (!fs.existsSync(file)) continue
      const document = yaml.load(fs.readFileSync(file, 'utf8')) as any
      const ingress = entry.ingress.reduce((value, key) => value?.[key], document)
      if (!ingress || ingress.enabled === false) continue
      spec.infrastructure.aws!.alb.bindings[name] = {endpoint: 'public', serviceRef: {name: `service-${index}`, port: 3000}, targetGroupArn: `${prefix}targetgroup/example-${index}/${String(++index).padStart(16, '0')}`}
    }

    // Native proof topology uses an SDK template before its later chart
    // preparation stage; direct values generation must include that template.
    spec.infrastructure.aws!.alb.endpoints.proof = {listenerArn: `${prefix}listener/app/proof/3333333333333333/4444444444444444`, loadBalancerArn: `${prefix}loadbalancer/app/proof/3333333333333333`}
    spec.infrastructure.aws!.alb.bindings['proof-coordinator'] = {endpoint: 'proof', serviceRef: {name: 'proof-coordinator', port: 7788}, targetGroupArn: `${prefix}targetgroup/proof/${String(++index).padStart(16, '0')}`}

    if (!['both', 'http'].includes(rpcSelection)) delete spec.infrastructure.aws!.alb.bindings['l2-reth-rpc-public']
    if (!['both', 'ws'].includes(rpcSelection)) delete spec.infrastructure.aws!.alb.bindings['l2-reth-rpc-public-ws']
    // Prove no operator overlay from an earlier generation is required.
    fs.rmSync(directory, {force: true, recursive: true})
    for (let repeat = 0; repeat < 2; repeat++) {
      await run(mode, directory, '--sdk-dir', sdk, '--force')
      const rpc = read(directory, 'l2-reth-rpc-public')
      expect(rpc.ingress.main.enabled).to.equal(false)
      expect(rpc.ingress.websocket.enabled).to.equal(false)
      for (const name of ['l2-reth-rpc-public', 'l2-reth-rpc-public-ws']) {
        expect(Object.hasOwn(rpc.targetGroupBindings ?? {}, name)).to.equal(Object.hasOwn(spec.infrastructure.aws!.alb.bindings, name))
      }

      if (mode === '--bootstrap') {
        const env = Object.fromEntries(read(directory, 'cubesigner-signer').env.map((item: any) => [item.name, item.value]))
        expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE).to.equal('production_verifier_key_policy')
        expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_IDENTIFIER).to.equal('')
      }

      expect(fs.existsSync(path.join(directory, 'values/alb-bindings-production.yaml'))).to.equal(false)
      for (const name of Object.keys(spec.infrastructure.aws!.alb.bindings)) {
        const entry = ALB_SERVICES[name]
        const document = yaml.load(fs.readFileSync(path.join(directory, 'values', entry.file), 'utf8')) as any
        expect(entry.ingress.reduce((value, key) => value[key], document)).to.include({enabled: false, existingAlbBinding: name})
        const binding = spec.infrastructure.aws!.alb.bindings[name]
        expect(document.targetGroupBindings[name]).to.deep.equal({serviceRef: binding.serviceRef, targetGroupARN: binding.targetGroupArn, targetType: 'ip'})
      }
    }
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`projects bootnode source restrictions through ${mode} and retains them on regeneration`, async () => {
    spec.infrastructure = {...spec.infrastructure, aws: {accountId: '123456789012', eksClusterName: 'fixture-cluster', region: 'us-east-1'}, bootnodeCount: 2, provider: 'aws'}
    spec.identities!.bootnodes.push({index: 1, nodekey: {action: 'create'}})
    spec.bootnodePublicP2p = [{eipAllocations: ['eipalloc-0123456789abcdef0'], enabled: true, index: 1, sourceRanges: ['203.0.113.10/32'], subnets: ['subnet-0123456789abcdef0']}]
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    const file = path.join(directory, 'values/l2-reth-bootnode-production-1.yaml')
    const selected = yaml.load(fs.readFileSync(file, 'utf8')) as any
    expect(selected.reth.p2pExternal.sourceRanges).to.deep.equal(['203.0.113.10/32'])
    expect((yaml.load(fs.readFileSync(path.join(directory, 'values/l2-reth-bootnode-production-0.yaml'), 'utf8')) as any).reth.p2pExternal.enabled).to.equal(false)
    selected.resources = {requests: {cpu: '42m'}}
    fs.writeFileSync(file, yaml.dump(selected))
    await run(mode, directory, '--sdk-dir', sdk, '--force')
    expect((yaml.load(fs.readFileSync(file, 'utf8')) as any).resources).to.deep.equal(selected.resources)
    spec.bootnodePublicP2p = []
    await run(mode, directory, '--sdk-dir', sdk, '--force')
    expect((yaml.load(fs.readFileSync(file, 'utf8')) as any).reth.p2pExternal.enabled).to.equal(false)
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`excludes L1 devnet from external Ethereum deployments through ${mode}`, async () => {
    spec.ethereumDa = {...spec.ethereumDa, chain: 'sepolia'}
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    expect(fs.existsSync(path.join(directory, 'values/l1-devnet-production.yaml'))).to.equal(false)
    spec.ethereumDa.chain = 'mainnet'
    spec.ethereumDa.confirmationDepth = 8
    spec.ethereumDa.finalizationDepth = 8
    await run(mode, directory, '--sdk-dir', sdk, '--force')
    expect(fs.existsSync(path.join(directory, 'values/l1-devnet-production.yaml'))).to.equal(false)
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`generates L1 devnet only on explicit selection through ${mode}`, async () => {
    spec.ethereumDa = {...spec.ethereumDa, chain: 'devnet'}
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    const values = read(directory, 'l1-devnet')
    expect(values.ingress.main.enabled).to.equal(false)
    expect(() => reconcileDeploymentIngresses(values, 'l1-devnet')).not.to.throw()

    // An operator can opt in, and regeneration must retain that choice.
    values.ingress.main.enabled = true
    fs.writeFileSync(path.join(directory, 'values/l1-devnet-production.yaml'), yaml.dump(values))
    await run(mode, directory, '--sdk-dir', sdk, '--force')
    const enabled = read(directory, 'l1-devnet')
    expect(enabled.ingress.main.enabled).to.equal(true)
    expect(() => reconcileDeploymentIngresses(enabled, 'l1-devnet')).to.throw('certificate-arn')
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`keeps public edge controller policy in templates and operator values through ${mode}`, async () => {
    spec.proofTopology!.mode = 'active'
    spec.frontend.hosts = {...spec.frontend.hosts, proofCoordinator: 'proof.example.invalid'}
    spec.proofCoordinator = {s3AuthMode: 'ambient'}
    spec.proofArtifacts = {s3: {bucket: 'example-proof-bucket', keyPrefix: 'proofs', region: 'us-east-1'}}
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    for (const service of ['tso-service', 'proof-coordinator']) {
      const values = read(directory, service)
      expect(values.ingress.main.ingressClassName).to.equal('alb')
      expect(values.ingress.main.tls).to.equal(undefined)
      expect(values.ingress.main.annotations['alb.ingress.kubernetes.io/certificate-arn']).to.equal('<TODO>')
      values.ingress.main.ingressClassName = 'alb'
      values.ingress.main.annotations['alb.ingress.kubernetes.io/certificate-arn'] = 'operator-certificate'
      values.ingress.main.tls = [{secretName: 'operator-tls'}]
      fs.writeFileSync(path.join(directory, 'values', `${service}-production.yaml`), yaml.dump(values))
    }

    await run(mode, directory, '--sdk-dir', sdk, '--force')
    for (const service of ['tso-service', 'proof-coordinator']) {
      const {main} = read(directory, service).ingress
      expect(main.ingressClassName).to.equal('alb')
      expect(Object.keys(main.annotations).some(key => key.startsWith('nginx.'))).to.equal(false)
      expect(main.annotations['alb.ingress.kubernetes.io/certificate-arn']).to.equal('operator-certificate')
      expect(main.tls).to.equal(undefined)
    }
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`reconciles the Ethereum DA chain pending blob cap through ${mode}`, async () => {
    const key = 'DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS'
    const template = path.join(sdk, 'examples/values/eth-da-submitter-production.yaml')
    const values = yaml.load(fs.readFileSync(template, 'utf8')) as any
    values.configMaps.env.data[key] = '4' // An older SDK must not override spec defaults.
    fs.writeFileSync(template, yaml.dump(values))
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    expect(read(directory, 'eth-da-submitter').configMaps.env.data[key]).to.equal('10')
    spec.metadata.environment = 'mainnet'
    await run(mode, directory, '--force')
    expect(read(directory, 'eth-da-submitter').configMaps.env.data[key]).to.equal('10')
    spec.metadata.environment = 'devnet'
    spec.ethereumDa!.chain = 'mainnet'
    delete spec.ethereumDa!.confirmationDepth
    delete spec.ethereumDa!.finalizationDepth
    spec.ethereumDa!.chainId = 1
    await run(mode, directory, '--force')
    const mainnetEnv = read(directory, 'eth-da-submitter').configMaps.env.data
    expect(mainnetEnv).to.include({
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__CONFIRMATION_DEPTH: '8',
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__FINALIZATION_DEPTH: '8',
      [key]: '10',
    })
    for (const field of ['maxPendingBlobTxs', 'confirmationDepth', 'finalizationDepth'] as const) {
      if (field === 'maxPendingBlobTxs') spec.ethereumDa!.publish = {maxPendingBlobTxs: 12}
      else spec.ethereumDa![field] = 1
      let error: unknown
      try {await run(mode, directory, '--force')} catch (error_) {error = error_}
      expect(String(error)).to.include('DeploymentSpec validation failed')
      expect(read(directory, 'eth-da-submitter').configMaps.env.data).to.deep.equal(mainnetEnv)
      delete spec.ethereumDa!.publish
      delete spec.ethereumDa!.confirmationDepth
      delete spec.ethereumDa!.finalizationDepth
    }
  })

  it('migrates an older cutover values file from the retired state root to the endpoint block hash', async () => {
    const prefix = 'DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__'
    const hash = (digit: string) => `0x${digit.repeat(64)}`
    const cutover = {endpointBlockHash: hash('3'), lastBatchHash: hash('1'), lastBatchIndex: 4379, nextRelayedDepositIndex: 24_922, nextWithdrawIndex: 13_047, relayedDepositQueueHash: hash('2'), withdrawRoot: hash('4')}
    const directory = path.join(root, 'deployment')
    await run('--values-only', directory, '--sdk-dir', sdk)
    // Values written by an older CLI: every cutover key, with the retired STATE_ROOT.
    const file = path.join(directory, 'values/eth-da-submitter-production.yaml')
    const values = yaml.load(fs.readFileSync(file, 'utf8')) as any
    Object.assign(values.configMaps.env.data, {
      [`${prefix}LAST_BATCH_HASH`]: hash('1'), [`${prefix}LAST_BATCH_INDEX`]: '4379', [`${prefix}NEXT_RELAYED_DEPOSIT_INDEX`]: '24922',
      [`${prefix}NEXT_WITHDRAW_INDEX`]: '13047', [`${prefix}RELAYED_DEPOSIT_QUEUE_HASH`]: hash('2'), [`${prefix}STATE_ROOT`]: hash('9'), [`${prefix}WITHDRAW_ROOT`]: hash('4'),
    })
    fs.writeFileSync(file, yaml.dump(values))
    spec.ethereumDa!.batch = {...spec.ethereumDa!.batch, cutover} as any
    spec.ethereumDa!.l2StartBlockNumber = 2_898_792
    await run('--values-only', directory, '--force')
    const env = read(directory, 'eth-da-submitter').configMaps.env.data
    expect(env[`${prefix}ENDPOINT_BLOCK_HASH`]).to.equal(hash('3'))
    expect(env).not.to.have.property(`${prefix}STATE_ROOT`)
  })

  it('uses identical committed policy in bootstrap, with-values and values-only using the conventional SDK path', async () => {
    fs.writeFileSync(path.join(sdk, 'examples/values/l2-reth-rpc-production.yaml'), 'reth: {extraArgs: []}\n')
    const outputs = []
    for (const mode of ['--bootstrap', '--with-values', '--values-only']) {
      const directory = path.join(root, mode.slice(2))
      await run(mode, directory)
      const rpc = read(directory, 'l2-reth-rpc')
      expect(rpc.reth.extraArgs).to.deep.equal(['--consensus.exit-on-signer-rotation', '--gpo.maxprice', '420000000000000'])
      expect(rpc.reth.networkId).to.equal(String(spec.network.l2ChainId))
      expect(rpc.image.tag).to.equal('explicit-test-release')
      expect(rpc.resources.requests.cpu).to.equal('3')
      const {sequencer} = read(directory, 'l2-reth-sequencer').reth
      expect(sequencer).to.include({allowEmptyBlocks: false, blockTimeMs: '2000', payloadBuildingDurationMs: '1400'})
      const da = read(directory, 'eth-da-submitter').configMaps.env.data
      expect(da.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_UNCOMPRESSED_CHUNK_BYTES_SIZE).to.equal('123011')
      expect(da.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_OPEN_L2_TIME).to.equal('2h')
      expect(da.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL).to.equal(undefined)
      const fee = read(directory, 'fee-oracle').configMaps.env.data
      expect(fee.DOGEOS_FEE_ORACLE_ETHEREUM_DA__MIN_PRIORITY_FEE_PER_GAS_WEI).to.equal('100000000')
      expect(fee.DOGEOS_FEE_ORACLE_ETHEREUM_DA__ADVANCE_L2_ACCOUNTING__ENABLED).to.equal('false')
      expect(fee.DOGEOS_FEE_ORACLE_PRICE_ORACLE__CACHE_DURATION).to.equal('17')
      expect(fs.existsSync(path.join(directory, 'Makefile'))).to.equal(mode === '--bootstrap')
      expect(fs.existsSync(path.join(directory, 'config.toml'))).to.equal(mode !== '--values-only')
      if (mode === '--bootstrap') expect(JSON.parse(fs.readFileSync(path.join(directory, '.data/spec-bootstrap.json'), 'utf8')).sdkRevision).to.equal(revision)
      outputs.push({da, fee, rpc, sequencer})
    }

    expect(outputs[1]).to.deep.equal(outputs[0])
    expect(outputs[2]).to.deep.equal(outputs[0])
  })

  for (const mode of ['--bootstrap', '--with-values', '--values-only']) it(`preserves operator policy and applies explicit spec changes on repeated ${mode}`, async () => {
    const directory = path.join(root, 'deployment')
    await run(mode, directory, '--sdk-dir', sdk)
    const edit = (service: string, update: (values: any) => void): void => {
      const values = read(directory, service)
      update(values)
      fs.writeFileSync(path.join(directory, 'values', `${service}-production.yaml`), yaml.dump(values))
    }

    edit('l2-reth-sequencer', values => {
      values.reth.extraArgs = ['--gpo.maxprice', '420000000000001']
      Object.assign(values.reth.sequencer, {allowEmptyBlocks: true, blockTimeMs: '3000', payloadBuildingDurationMs: '1800'})
      values.reth.data.size = '2Ti'
      values.resources.requests.cpu = '5'
    })
    edit('l2-reth-rpc', values => {values.reth.extraArgs = []})
    edit('eth-da-submitter', values => {values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_OPEN_L2_TIME = '3h'})
    edit('fee-oracle', values => {values.configMaps.env.data[feeMode] = 'dry_run'})
    edit('frontends', values => {
      values.env.L1_INTERFACE_UPSTREAM = 'reviewed-proxy.namespace.svc:9090'
      values.command = ['/operator-reviewed-entrypoint.sh']
    })
    fs.writeFileSync(path.join(directory, 'values/scroll-monitor-production.yaml'), 'grafana: {enabled: true}\n')
    spec.network.l2ChainId = 123_456
    spec.genesis.gasLimit = 40_000_000
    spec.ethereumDa!.minPriorityFeeWei = '123456789'
    spec.ethereumDa!.l1RpcUrl = 'https://operator-selected.example.invalid'
    await run(mode, directory, '--force')
    const values = read(directory, 'l2-reth-sequencer')
    expect(values.reth.extraArgs).to.deep.equal(['--gpo.maxprice', '420000000000001'])
    expect(values.reth.sequencer).to.include({allowEmptyBlocks: true, blockTimeMs: '3000', payloadBuildingDurationMs: '1800'})
    expect(values.reth.data.size).to.equal('2Ti')
    expect(values.resources.requests.cpu).to.equal('5')
    expect(values.reth).to.include({builderGasLimit: '40000000', networkId: '123456'})
    expect(read(directory, 'l2-reth-rpc').reth.extraArgs).to.deep.equal([])
    const da = read(directory, 'eth-da-submitter').configMaps.env.data
    expect(da.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_OPEN_L2_TIME).to.equal('3h')
    expect(da.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__MIN_PRIORITY_FEE_WEI).to.equal('123456789')
    expect(da.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL).to.equal(undefined)
    expect(read(directory, 'fee-oracle').configMaps.env.data[feeMode]).to.equal('dry_run')
    expect(read(directory, 'scroll-monitor').grafana.enabled).to.equal(true)
    expect(read(directory, 'frontends').env.L1_INTERFACE_UPSTREAM).to.equal('reviewed-proxy.namespace.svc:9090')
    expect(read(directory, 'frontends').command).to.deep.equal(['/operator-reviewed-entrypoint.sh'])
    const before = fs.readFileSync(path.join(directory, 'values/l2-reth-sequencer-production.yaml'), 'utf8')
    spec.feeOracle = {contractWriteMode: 'live'}
    await run(mode, directory, '--force')
    expect(fs.readFileSync(path.join(directory, 'values/l2-reth-sequencer-production.yaml'), 'utf8')).to.equal(before)
    expect(read(directory, 'fee-oracle').configMaps.env.data[feeMode]).to.equal('live')
  })

  it('keeps explicit dstack resource intent authoritative on regeneration', async () => {
    const output = path.join(root, 'deployment')
    spec.dstackController = {database: {type: 'sqlite'}, enabled: true, resources: {requests: {cpu: '2'}}}
    await run('--values-only', output)
    expect(read(output, 'dstack-controller').resources.requests.cpu).to.equal('2')
    spec.dstackController.resources = {requests: {cpu: '4'}}
    await run('--values-only', output, '--force')
    expect(read(output, 'dstack-controller').resources.requests.cpu).to.equal('4')
  })

  it('honors the explicit pinned revision even when SDK HEAD changes', async () => {
    const file = path.join(sdk, 'examples/values/l2-reth-rpc-production.yaml')
    fs.writeFileSync(file, 'reth: {extraArgs: []}\n')
    const git = (...args: string[]) => execFileSync('git', ['-C', sdk, ...args], {stdio: 'pipe'})
    git('add', 'examples'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Change fixture policy')
    spec.templates = {sdkRevision: revision}
    const output = path.join(root, 'pinned')
    await run('--values-only', output)
    expect(read(output, 'l2-reth-rpc').reth.extraArgs).to.include('--gpo.maxprice')
  })

  it('rejects unavailable or incomplete SDK policy templates before writing outputs', async () => {
    const output = path.join(root, 'must-not-exist')
    let error: unknown
    try {await run('--with-values', output, '--sdk-dir', path.join(root, 'absent'))} catch (error_) {error = error_}
    expect(String(error)).to.include('Cannot resolve SDK commit')
    expect(fs.existsSync(output)).to.equal(false)
    fs.unlinkSync(path.join(sdk, 'examples/values/fee-oracle-production.yaml'))
    const git = (...args: string[]) => execFileSync('git', ['-C', sdk, ...args], {stdio: 'pipe'})
    git('add', 'examples'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Incomplete fixture')
    try {await run('--values-only', output)} catch (error_) {error = error_}
    expect(String(error)).to.include('Pinned SDK revision lacks required templates')
    expect(String(error)).to.include('values/fee-oracle-production.yaml')
    expect(fs.existsSync(output)).to.equal(false)
  })

  it('keeps the bridge history opening kind an operator set, and fills it in when unset', () => {
    const generated = 'config: {network: testnet, opening_kind: fresh_genesis}'
    const opening = (template: string, existing?: string) => (yaml.load(mergeBootstrapValues(template, generated, existing)) as any).config.opening_kind
    expect(opening('config: {}')).to.equal('fresh_genesis')
    expect(opening('config: {}', 'config: {network: testnet, opening_kind: upgrade_genesis}')).to.equal('upgrade_genesis')
  })

  it('preserves named environment entries and allows explicit resource intent to override policy', () => {
    const merged = yaml.load(mergeBootstrapValues('env: [{name: A, value: a}]\nresources: {requests: {cpu: 1}}',
      'env: [{name: B, value: b}]\nresources: {requests: {cpu: 3}}',
      'env: [{name: A, value: edited}]\nresources: {requests: {cpu: 2}}', ['resources'])) as any
    expect(merged.env).to.deep.equal([{name: 'A', value: 'edited'}, {name: 'B', value: 'b'}])
    expect(merged.resources.requests.cpu).to.equal(3)
  })
})
