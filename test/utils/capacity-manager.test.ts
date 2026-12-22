/* eslint-disable @typescript-eslint/no-explicit-any -- Public deployment fixtures. */
import * as toml from '@iarna/toml'
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {capacityManagerFromDocument} from '../../src/utils/capacity-document.js'
import {CAPACITY_MANAGER_STATE_PATHS, assertSdkWorkersRetired, buildCapacityManagerValues, capacityManagerDstackUrl, capacityManagerFleets, prepareCapacityManager, prepareCapacityManagerIfSelected, preserveCapacityTuning, resolveCapacityManager} from '../../src/utils/capacity-manager.js'
import {workerLaunch} from '../../src/utils/capacity-manager-worker.js'
import {assertDeploymentSpecFields} from '../../src/utils/deployment-spec-fields.js'
import {generateDstackControllerValues} from '../../src/utils/dstack-controller-values.js'
import {GenerationTransaction} from '../../src/utils/generation-transaction.js'
import {dstackAwsIntent} from '../../src/utils/preparation-dstack-aws.js'
import {writeJson} from '../../src/utils/preparation-io.js'
import {preparationSteps} from '../../src/utils/preparation-plan.js'
import {CommandPreparationRunner} from '../../src/utils/preparation-runner.js'
import {assertCapacityChartVersions, planSpecBootstrap} from '../../src/utils/spec-bootstrap.js'
import {capacityWorkerFixture} from '../helpers/capacity-manager-worker.js'
import {createSdkFixture} from '../helpers/sdk-templates.js'
import {internalTls} from './dstack-internal-tls.test.js'

function fixture() {
  const input = capacityWorkerFixture()
  input.spec.dstackController = {enabled: true}
  input.spec.preparation!.dstack = {mode: 'external'}
  input.spec.proofTopology = {deployment: {}, generation: 'real', mode: 'active'} as any
  input.spec.capacityManager = {fleets: ['aws-l4'], gpu: 'L4', image: {digest: `sha256:${'c'.repeat(64)}`, repository: 'example.invalid/capacity-manager'}, project: 'isolated-aws', provider: 'aws', regions: ['us-east-1']}
  input.imageCheck.cudaArchitectures = ['89']
  return input
}

describe('Core capacity manager', () => {
  it('preserves operator tuning while updating spec budgets and honoring explicit tuning', () => {
    const input = fixture()
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    values.initialization = {fleets: capacityManagerFleets(input.spec).configurations}
    const original = structuredClone(values)
    const tuning = toml.parse(original.manager.policy) as any
    tuning.families.scroll_chunk.runtime_seconds = 321
    tuning.global.target_drain_seconds = 123
    tuning.global.max_workers = 999
    original.manager.policy = toml.stringify(tuning)
    original.initialization.fleets[0].resources = {cpu: '24..', disk: {size: '400GB..'}, gpu: {name: ['L4']}, memory: '96GB..'}
    const changedGpus = structuredClone(values)
    preserveCapacityTuning(input.spec, values, original)
    const result = toml.parse(values.manager.policy) as any
    expect(result.families.scroll_chunk.runtime_seconds).eq(321)
    expect(result.global.target_drain_seconds).eq(123)
    expect(result.global.max_workers).eq(2)
    expect(values.initialization.fleets[0].resources).include({cpu: '24..', memory: '96GB..'})
    // A changed GPU list keeps the spec's GPUs and takes the memory default for them.
    original.initialization.fleets[0].resources.gpu.name = ['WRONG']
    preserveCapacityTuning(input.spec, changedGpus, original)
    expect(changedGpus.initialization.fleets[0].resources).include({cpu: '24..', memory: '64GB..'})
    expect(changedGpus.initialization.fleets[0].resources.gpu.name).deep.eq(['L4'])
    input.spec.capacityManager!.runtimeEstimates = {scrollChunkSeconds: 111}
    const explicit = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    preserveCapacityTuning(input.spec, explicit, original)
    expect((toml.parse(explicit.manager.policy) as any).families.scroll_chunk.runtime_seconds).eq(111)
  })

  it('prepares a separate priced Vast fallback fleet without widening primary selectors', () => {
    const input = fixture()
    input.spec.capacityManager!.fallback = {fleet: 'vast-rtx3090', gpu: 'RTX3090', maxPricePerHourUsd: 0.8, provider: 'vastai', regions: ['us-east']}
    assertDeploymentSpecFields({capacityManager: input.spec.capacityManager})
    input.imageCheck.cudaArchitectures = ['89', '86']
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    expect(values.manager.dstack.fallbackFleet).equal('vast-rtx3090')
    expect(values.manager.dstack.fleets).deep.equal(['aws-l4'])
    expect(values.manager.workerCommand).include("'89'|'86'")
    const fleets = capacityManagerFleets(input.spec).configurations
    expect(fleets).length(2)
    expect(fleets[0].backends).deep.equal(['aws'])
    expect(fleets[1]).include({max_price: 0.8, name: 'vast-rtx3090'})
    expect(fleets[1].backends).deep.equal(['vastai'])
    expect(fleets[1].regions).deep.equal(['us-east'])
    expect(fleets[1].resources.gpu.name).deep.equal(['RTX3090'])
    expect(fleets[1].nodes).deep.equal({max: 2, min: 0, target: 0})
    expect(fleets[1]).not.have.property('instance_types')
    expect(fleets[1].backend_options[0].min_reliability).equal(0.95)
    input.imageCheck.cudaArchitectures = ['89']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).throw('Selected GPU/image')
  })

  it('inherits resolved AWS resource and budget defaults for the Vast fleet', () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    config.gpu = 'L40S'
    config.minWorkers = 2
    delete config.fleet
    delete config.maxHourlyCostUsd
    delete config.maxPricePerHourUsd
    config.fallback = {fleet: 'vast-a6000', gpu: 'A6000', maxPricePerHourUsd: 1.4, provider: 'vastai', regions: ['us-east']}
    const fleets = capacityManagerFleets(input.spec).configurations
    expect(fleets[0].resources.memory).equal('128GB..')
    expect(fleets[1].resources.memory).equal('128GB..')
    expect(fleets[1].nodes).deep.equal({max: 2, min: 0, target: 0})
  })

  it('accepts a cheap Vast primary with a reliable AWS fallback and a separate worker budget', () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    Object.assign(config, {fleets: ['vast-ampere'], gpu: 'RTX3090', maxHourlyCostUsd: 1.6, maxPricePerHourUsd: 0.8, maxWorkers: 1, minWorkers: 0, provider: 'vastai', regions: ['us-texas']})
    config.fallback = {fleet: 'aws-l4', gpu: 'L4', instanceTypes: ['g6.4xlarge'], maxPricePerHourUsd: 1.5, provider: 'aws', regions: ['us-east-1']}
    assertDeploymentSpecFields({capacityManager: config})
    input.imageCheck.cudaArchitectures = ['86', '89']
    // The fallback price may exceed the primary price; the default estimate covers both.
    expect(resolveCapacityManager(input.spec).workerBudgetUsdPerHour).equal(1.5)
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    const policy = toml.parse(values.manager.policy) as any
    // Fallback runs keep the pool VRAM floor, so it must admit the 22 GiB L4.
    expect(policy.pool).to.include({gpu_class: 'RTX3090', hourly_cost_usd_per_worker: 1.5, provider: 'vastai', vram_gib: 22})
    expect(values.manager.dstack).to.include({fallbackFleet: 'aws-l4', maxPricePerHourUsd: 0.8})
    expect(values.manager.workerCommand).include("'86'|'89'")
    const [primary, fallback] = capacityManagerFleets(input.spec).configurations
    expect(primary).to.include({max_price: 0.8, name: 'vast-ampere'})
    expect(primary.backends).deep.equal(['vastai'])
    expect(fallback).to.include({max_price: 1.5, name: 'aws-l4'})
    expect(fallback.backends).deep.equal(['aws'])
    expect(fallback.instance_types).deep.equal(['g6.4xlarge'])
    expect(fallback).not.have.property('backend_options')
    expect(fallback.nodes).deep.equal({max: 1, min: 0, target: 0})
    config.workerBudgetUsdPerHour = 1.6
    expect((toml.parse(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager.policy) as any).pool.hourly_cost_usd_per_worker).equal(1.6)
    // Fleet prices stay their own.
    expect(capacityManagerFleets(input.spec).configurations.map(fleet => fleet.max_price)).deep.equal([0.8, 1.5])
    config.workerBudgetUsdPerHour = 1.2
    expect(() => resolveCapacityManager(input.spec)).throw('cover the fallback')
    config.workerBudgetUsdPerHour = 0.5
    expect(() => resolveCapacityManager(input.spec)).throw('cover the primary')
    config.workerBudgetUsdPerHour = 1.5
    config.minWorkers = 2
    config.maxWorkers = 2
    expect(() => resolveCapacityManager(input.spec)).throw('per-worker budget estimate')
  })

  it('requires the AWS backend and VPCs for an imported AWS fallback', () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    Object.assign(config, {fleets: ['vast-ampere'], gpu: 'RTX3090', provider: 'vastai', regions: ['us-texas']})
    config.fallback = {fleet: 'aws-l4', gpu: 'L4', maxPricePerHourUsd: 1.5, provider: 'aws', regions: ['us-east-1']}
    input.spec.dstackController!.defaultCredentialsEnabled = true
    input.spec.preparation!.dstack = {mode: 'import', providers: ['vastai'], vastaiApiKeyEnv: 'VASTAI_API_KEY'}
    input.spec.infrastructure = {...input.spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-east-1', roles: {dstackController: 'arn:aws:iam::000000000000:role/external-dstack'}}, provider: 'aws'}
    expect(() => resolveCapacityManager(input.spec)).throw('providers must include')
    input.spec.preparation!.dstack = {aws: {vpcIds: {'us-west-2': 'vpc-0123456789abcdef0'}}, mode: 'import', providers: ['vastai', 'aws'], vastaiApiKeyEnv: 'VASTAI_API_KEY'}
    expect(() => resolveCapacityManager(input.spec)).throw('explicit dstack VPC ID')
    input.spec.preparation!.dstack.aws!.vpcIds = {'us-east-1': 'vpc-0123456789abcdef0'}
    expect(resolveCapacityManager(input.spec).fallback!.provider).equal('aws')
  })

  for (const failure of ['duplicate-fleet', 'price', 'missing-price', 'region', 'gpu', 'provider', 'reliability']) it(`rejects incompatible fallback ${failure}`, () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    config.fallback = {fleet: 'vast-fallback', gpu: 'RTX4090', maxPricePerHourUsd: 0.8, provider: 'vastai', regions: ['us-east']}
    if (failure === 'duplicate-fleet') config.fallback.fleet = config.fleets[0]
    if (failure === 'price') Object.assign(config, {maxHourlyCostUsd: 20, workerBudgetUsdPerHour: 1.5}, {fallback: {...config.fallback, maxPricePerHourUsd: 10}})
    if (failure === 'missing-price') delete (config.fallback as any).maxPricePerHourUsd
    if (failure === 'region') config.fallback.regions = []
    if (failure === 'gpu') (config.fallback as any).gpu = 'unknown'
    if (failure === 'reliability') config.fallback.minReliability = 0.5
    if (failure === 'provider') (config.fallback as any).provider = 'unknown-cloud'

    expect(() => resolveCapacityManager(input.spec)).throw()
  })

  it('requires both imported backends for fallback and clears its generated binding when disabled', () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    config.fallback = {fleet: 'vast-fallback', gpu: 'RTX4090', maxPricePerHourUsd: 0.8, provider: 'vastai', regions: ['us-east']}
    input.spec.dstackController!.defaultCredentialsEnabled = true
    input.spec.preparation!.dstack = {aws: {vpcIds: {'us-east-1': 'vpc-0123456789abcdef0'}}, mode: 'import', providers: ['aws']}
    input.spec.infrastructure = {...input.spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-east-1', roles: {dstackController: 'arn:aws:iam::000000000000:role/external-dstack'}}, provider: 'aws'}
    expect(() => resolveCapacityManager(input.spec)).throw('providers must include')
    input.spec.preparation!.dstack.providers!.push('vastai')
    expect(resolveCapacityManager(input.spec).fallback!.fleet).equal('vast-fallback')
    delete config.fallback
    expect(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager.dstack.fallbackFleet).equal('')
  })

  it('rejects a separate saved capacity selection before reading proof artifacts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-saved-selection-'))
    try {
      writeJson(path.join(root, '.scrollsdk/intent.json'), fixture().spec)
      writeJson(path.join(root, '.scrollsdk/capacity-manager/config.json'), {capacityManager: fixture().spec.capacityManager})
      expect(() => prepareCapacityManager(root, () => {throw new Error('Unexpected proof read')})).to.throw('Separate capacity-manager config')
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })

  it('projects the exact worker startup environment alongside its command', () => {
    const input = fixture()
    const launch = workerLaunch(input.worker, input.publication, '{worker_id}', '89')
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    expect(values.manager.workerEnv).to.deep.equal(launch.env)
    expect(values.manager.workerCommand).to.equal(launch.command)
    expect(values.manager.workerEnv).not.to.have.property('DOGEOS_PROVER_WORKER_TOKEN')
    expect(Object.keys(values.manager.workerEnv)).to.have.length(22)
  })

  it('stages the upgrade-genesis snapshot bundle only when the Worker contract passes it', () => {
    const input = fixture()
    expect(workerLaunch(input.worker, input.publication, '{worker_id}', '89').command).not.to.include('protocol-snapshot-bundle.json')
    const worker = {...input.worker, argv: [...input.worker.argv, '--upgrade-genesis-snapshot-bundle-json', '/app/v2/protocol-snapshot-bundle.json']}
    expect(() => workerLaunch(worker, input.publication, '{worker_id}', '89')).to.throw('Published Worker resource missing: protocol-snapshot-bundle.json')
    const snapshot = {key: 'p/protocol-snapshot-bundle.json', sha256: 'c'.repeat(64), sizeBytes: 9, url: 'https://s3.example.invalid/b/p/protocol-snapshot-bundle.json'}
    const publication = {...input.publication, files: {...input.publication.files, 'protocol-snapshot-bundle.json': snapshot}}
    const launch = workerLaunch(worker, publication, '{worker_id}', '89')
    expect(launch.env.DOGEOS_UPGRADE_SNAPSHOT_BUNDLE_URL).to.equal(snapshot.url)
    expect(launch.env.DOGEOS_UPGRADE_SNAPSHOT_BUNDLE_SHA256).to.equal(snapshot.sha256)
    expect(launch.command).to.include(`-o '/dogeos/artifacts/protocol-snapshot-bundle.json'`)
    expect(launch.command).to.include(`'--upgrade-genesis-snapshot-bundle-json' '/dogeos/artifacts/protocol-snapshot-bundle.json'`)
    expect(launch.command).not.to.include('/app/v2/')
  })

  it('does not start the Worker when only the snapshot bundle is corrupted in transit', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-snapshot-checksum-'))
    try {
      const input = fixture()
      const name = 'protocol-snapshot-bundle.json'
      const bin = path.join(root, 'bin')
      const served = path.join(root, 'served')
      const started = path.join(root, 'started')
      fs.mkdirSync(bin)
      const stub = (file: string, body: string) => fs.writeFileSync(path.join(bin, file), `#!/bin/sh\n${body}\n`, {mode: 0o755})
      stub('nvidia-smi', 'echo 8.9')
      // The launcher passes the URL, then -o and the target, as the last three arguments.
      stub('curl', `while [ $# -gt 3 ]; do shift; done; cp "${served}/\${1#https://s3.example.invalid/}" "$3"`)
      stub('prover-worker', `: > '${started}'`)
      const files: typeof input.publication.files = {}
      for (const relative of [...Object.keys(input.publication.files), name]) {
        const file = path.join(served, relative)
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, relative)
        files[relative] = {key: relative, sha256: createHash('sha256').update(relative).digest('hex'), sizeBytes: relative.length, url: `https://s3.example.invalid/${relative}`}
      }

      const worker = {...input.worker, argv: [...input.worker.argv, '--upgrade-genesis-snapshot-bundle-json', `/dogeos/artifacts/${name}`]}
      const launch = workerLaunch(worker, {...input.publication, files}, 'worker', '89')
      const command = launch.command
        .replaceAll('/dogeos/artifacts', path.join(root, 'artifacts'))
        .replaceAll('/tmp/scrollsdk-worker.token', path.join(root, 'worker.token'))
        .replaceAll('/usr/local/bin/prover-worker', path.join(bin, 'prover-worker'))
      const start = () => spawnSync('sh', ['-c', command], {encoding: 'utf8', env: {...launch.env, DOGEOS_PROVER_WORKER_TOKEN: 'fake-token', PATH: `${bin}:${process.env.PATH}`}})

      const intact = start()
      expect(intact.status, intact.stderr).to.equal(0)
      expect(fs.existsSync(started)).to.equal(true)
      fs.rmSync(started)

      fs.writeFileSync(path.join(served, name), 'corrupted')
      expect(start().status).not.to.equal(0)
      expect(fs.readFileSync(path.join(root, 'artifacts', name), 'utf8')).to.equal('corrupted')
      expect(fs.existsSync(started)).to.equal(false)
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })

  it('requires Core-compatible controller transport without disclosing rejected URLs', () => {
    for (const url of ['https://controller.example.invalid', 'https://controller.example.invalid:8443/api/', 'http://127.0.0.1:3000', 'http://127.1.2.3:3000', 'http://[::1]:3000']) expect(capacityManagerDstackUrl(url)).to.equal(url)
    for (const url of [undefined, '', 'http://dstack-controller.chain.svc:3000', 'http://localhost:3000', 'http://192.0.2.1:3000', 'ftp://controller.example.invalid', 'https://user:FAKE_PASSWORD@controller.example.invalid', 'https://controller.example.invalid/?token=FAKE_TOKEN', 'https://controller.example.invalid/#fragment', 'https://<TODO>', 'https://controller.example.invalid?']) {
      expect(() => capacityManagerDstackUrl(url)).to.throw('verified HTTPS controller endpoint')
      try {capacityManagerDstackUrl(url)} catch (error) {expect((error as Error).message).not.to.include('FAKE_')}
    }
  })

  it('projects the Vast reliability floor without adding Vast options to AWS fleets', () => {
    const {spec} = fixture()
    expect(capacityManagerFleets(spec).configurations[0]).not.to.have.property('backend_options')
    spec.capacityManager!.provider = 'vastai'
    expect(capacityManagerFleets(spec).configurations[0].backend_options).to.deep.equal([{min_reliability: 0.95, offer_order: 'price', type: 'vastai'}])
    spec.capacityManager!.minReliability = 0.99
    expect(() => assertDeploymentSpecFields({capacityManager: spec.capacityManager})).not.to.throw()
    expect(capacityManagerFleets(spec).configurations[0].backend_options[0].min_reliability).to.equal(0.99)
    for (const invalid of [0.94, 1.01, Number.NaN]) {
      spec.capacityManager!.minReliability = invalid
      expect(() => resolveCapacityManager(spec)).to.throw('minReliability')
    }
  })

  it('does not silently skip selected capacity when workflow files are ignored by chart generation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hook-'))
    try {
      writeJson(path.join(root, '.scrollsdk/intent.json'), fixture().spec)
      fs.writeFileSync(path.join(root, '.scrollsdkignore'), '.scrollsdk/\n')
      // Incomplete proof input must be diagnosed, never reported as a successful skip.
      writeJson(path.join(root, '.data/proof-deployment.json'), {inputs: {publication: {}}, schemaVersion: 8})
      const transaction = GenerationTransaction.begin(root, CAPACITY_MANAGER_STATE_PATHS)
      try {expect(() => prepareCapacityManagerIfSelected(transaction.stagingRoot)).to.throw()}
      finally {transaction.rollback()}

      expect(fs.existsSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'))).to.equal(false)
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })

  it('binds imported controller project/backend to capacity intent without extra operator commands', async () => {
    const {spec} = fixture()
    spec.preparation!.bridge = {image: 'example.invalid/bridge:offline', mode: 'production'}
    spec.preparation!.dstack = {aws: {vpcIds: {'us-east-1': 'vpc-00000000000000000'}}, mode: 'import', providers: ['aws']}
    spec.infrastructure = {...spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-east-1', roles: {dstackController: 'arn:aws:iam::000000000000:role/external-dstack'}}, provider: 'aws'}
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-import-'))
    const calls: string[][] = []
    try {
      // The aws stage has already prepared the controller role.
      const intent = dstackAwsIntent(spec)!
      writeJson(path.join(root, '.data/dstack-aws.json'), {account: '000000000000', cluster: 'fixture-cluster', controllerRoleArn: `arn:aws:iam::000000000000:role/${intent.roleName}`, namespace: intent.namespace, region: 'us-east-1', serviceAccount: intent.serviceAccount})
      fs.writeFileSync(path.join(root, '.data/doge-config.toml'), '[dstackController]\nenabled = true\n')
      await new CommandPreparationRunner(async (_root, _step, args) => {calls.push(args)}).run({effect: 'local', id: 'dstack', retry: 'safe', title: 'Import'}, spec, root, {} as any)
      expect(calls).to.have.length(1)
      expect(calls[0]).to.include.members(['dstack-config', '--provider', 'aws', '--project', 'isolated-aws', '--aws-backend-config'])
      expect(JSON.parse(fs.readFileSync(path.join(root, '.data/dstack/aws-backend.json'), 'utf8'))).to.deep.equal(spec.preparation!.dstack!.aws)
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })

  it('generates empty bounded fleets and validates imported project/backend bindings', () => {
    const {spec} = fixture()
    const fleets = capacityManagerFleets(spec)
    expect(fleets.action).to.equal('create')
    expect(fleets.configurations[0]).to.include({idle_duration: '600s', max_price: 1.5, name: 'aws-l4'})
    expect(fleets.configurations[0].nodes).to.deep.equal({max: 2, min: 0, target: 0})
    expect(fleets.configurations[0].resources).to.deep.equal({cpu: '16..', disk: {size: '200GB..'}, gpu: {count: 1, name: ['L4'], vendor: 'nvidia'}, memory: '64GB..'})
    spec.capacityManager!.fleet = {action: 'reuse', idleDurationSeconds: 1200}
    expect(capacityManagerFleets(spec)).to.include({action: 'reuse'})
    spec.preparation = {dstack: {mode: 'import', project: 'wrong-project', providers: ['aws']}} as any
    expect(() => resolveCapacityManager(spec)).to.throw('must match capacityManager.project')
    delete spec.preparation!.dstack!.project
    expect(() => resolveCapacityManager(spec)).to.throw('VPC IDs')
    spec.preparation!.dstack!.aws = {vpcIds: {'us-east-1': 'vpc-00000000000000000'}}
    expect(() => resolveCapacityManager(spec)).to.throw('EKS cluster')
    spec.infrastructure = {...spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-east-1', roles: {dstackController: 'arn:aws:iam::000000000000:role/external-dstack'}}, provider: 'aws'}
    expect(() => resolveCapacityManager(spec)).not.to.throw()
    spec.capacityManager!.regions = ['us-west-2']
    expect(() => resolveCapacityManager(spec)).to.throw('explicit dstack VPC ID')
    spec.preparation!.dstack!.providers = ['vastai']
    expect(() => resolveCapacityManager(spec)).to.throw('must include')
  })

  it('plans private endpoint preparation in AWS and rejects an old binding chart before rendering', () => {
    const {spec} = fixture()
    spec.preparation = {bridge: {image: `example.invalid/bridge@sha256:${'a'.repeat(64)}`, mode: 'helper'}, proofMaterials: {mode: 'existing'}}
    spec.capacityManager!.connection = {existingAlb: {listenerArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/dstack/0000/0000', loadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/dstack/0000', targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/test/0000'}, mode: 'existing-alb', serverUrl: 'https://controller.example.invalid'}
    const steps = preparationSteps(spec, true)
    expect(steps.find(step => step.id === 'dstack-network')).include({effect: 'read', stage: 'aws'})
    expect(steps.find(step => step.id === 'capacity-manager')).include({effect: 'local', stage: 'render'})
    expect(() => assertCapacityChartVersions('CAPACITY_MANAGER_CHART_VERSION ?= 0.1.6\nDSTACK_CONTROLLER_CHART_VERSION ?= 0.1.5\n', spec)).throw('DSTACK_CONTROLLER requires chart >= 0.1.6')
    expect(() => assertCapacityChartVersions('CAPACITY_MANAGER_CHART_VERSION ?= 0.1.6\nDSTACK_CONTROLLER_CHART_VERSION ?= 0.1.6\n', spec)).not.throw()
  })

  it('requires capacity-manager chart 0.1.9 for an AWS fallback and for in-place fleet updates', () => {
    const {spec} = fixture()
    const pin = (version: string) => `CAPACITY_MANAGER_CHART_VERSION ?= ${version}\n`
    expect(() => assertCapacityChartVersions(pin('0.1.8'), spec)).not.throw()
    expect(() => assertCapacityChartVersions(pin('0.1.8'), spec, {fleetUpdate: true})).throw('capacity deploy and render require capacity-manager chart >= 0.1.9')
    spec.capacityManager!.fallback = {fleet: 'aws-l4', gpu: 'L4', maxPricePerHourUsd: 1.5, provider: 'aws', regions: ['us-east-1']}
    expect(() => assertCapacityChartVersions(pin('0.1.8'), spec)).throw('An AWS fallback requires capacity-manager chart >= 0.1.9')
    expect(() => assertCapacityChartVersions(pin('0.1.9'), spec, {fleetUpdate: true})).not.throw()
  })

  it('passes the prover gateway URL only when set and requires capacity-manager chart 0.1.12 for it', () => {
    const input = fixture()
    const pin = (version: string) => `CAPACITY_MANAGER_CHART_VERSION ?= ${version}\n`
    expect(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager).not.have.property('proverGatewayBaseUrl')
    expect(() => assertCapacityChartVersions(pin('0.1.11'), input.spec)).not.throw()
    input.spec.capacityManager!.proverGatewayBaseUrl = 'http://proof-coordinator:7788'
    assertDeploymentSpecFields({capacityManager: input.spec.capacityManager})
    expect(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager.proverGatewayBaseUrl).equal('http://proof-coordinator:7788')
    expect(() => assertCapacityChartVersions(pin('0.1.11'), input.spec)).throw('capacityManager.proverGatewayBaseUrl requires capacity-manager chart >= 0.1.12')
    expect(() => assertCapacityChartVersions(pin('0.1.12'), input.spec)).not.throw()
    const document = {apiVersion: 'scrollsdk.dogeos/capacity/v1', primary: {fleet: 'aws-l4', gpu: 'L4', maxPricePerHourUsd: 1.5, provider: 'aws', regions: ['us-east-1']}, project: 'isolated-aws', providers: {aws: {vpcIds: {'us-east-1': 'vpc-0'}}}} as any
    expect(capacityManagerFromDocument(document, input.spec.capacityManager!).proverGatewayBaseUrl).equal('http://proof-coordinator:7788')
    for (const url of ['proof-coordinator:7788', 'ftp://proof-coordinator', 'http://user:secret@proof-coordinator:7788', 'http://proof-coordinator:7788?x=1']) {
      input.spec.capacityManager!.proverGatewayBaseUrl = url
      expect(() => resolveCapacityManager(input.spec)).throw('capacityManager.proverGatewayBaseUrl must be a credential-free http(s) URL')
    }
  })

  it('prepares a GCP fleet and policy, as primary or fallback, with the imported backend and chart 0.1.10', () => {
    const input = fixture()
    const config = input.spec.capacityManager!
    Object.assign(config, {fleets: ['gcp-l4'], instanceTypes: ['g2-standard-16'], project: 'isolated-gcp', provider: 'gcp', regions: ['us-central1']})
    assertDeploymentSpecFields({capacityManager: config})
    expect(resolveCapacityManager(input.spec)).include({maxHourlyCostUsd: 3, maxPricePerHourUsd: 1.5})
    const [fleet] = capacityManagerFleets(input.spec).configurations
    expect(fleet).deep.include({backends: ['gcp'], instance_types: ['g2-standard-16'], max_price: 1.5, name: 'gcp-l4', regions: ['us-central1'], spot_policy: 'on-demand'})
    expect(fleet).not.have.property('backend_options')
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    expect(toml.parse(values.manager.policy) as any).nested.include({'pool.gpu_class': 'L4', 'pool.provider': 'gcp', 'pool.vram_gib': 22})
    expect(values.manager.dstack).deep.include({instanceTypes: ['g2-standard-16'], regions: ['us-central1']})

    // An imported controller project must carry the backend of every selected provider.
    input.spec.preparation!.dstack = {mode: 'import', providers: ['vastai'], vastaiApiKeyEnv: 'TEST_VASTAI_KEY'}
    expect(() => resolveCapacityManager(input.spec)).throw('preparation.dstack.providers must include the capacityManager provider')
    input.spec.preparation!.dstack = {gcpServiceAccountFile: 'service-account.json', mode: 'import', providers: ['gcp']}
    expect(() => resolveCapacityManager(input.spec)).not.throw()

    const pin = (version: string) => `CAPACITY_MANAGER_CHART_VERSION ?= ${version}\n`
    expect(() => assertCapacityChartVersions(pin('0.1.9'), input.spec)).throw('A GCP provider requires capacity-manager chart >= 0.1.10')
    expect(() => assertCapacityChartVersions(pin('0.1.10'), input.spec, {fleetUpdate: true})).not.throw()
    const fallback = fixture().spec
    fallback.capacityManager!.fallback = {fleet: 'gcp-l4', gpu: 'L4', maxPricePerHourUsd: 1.5, provider: 'gcp', regions: ['us-central1']}
    expect(capacityManagerFleets(fallback).configurations.map(item => item.backends)).deep.equal([['aws'], ['gcp']])
    expect(() => assertCapacityChartVersions(pin('0.1.9'), fallback)).throw('A GCP provider requires capacity-manager chart >= 0.1.10')
    expect(() => assertCapacityChartVersions(pin('0.1.10'), fallback)).not.throw()
  })

  it('uses an explicit dstack role reference', () => {
    const {spec} = fixture()
    spec.infrastructure = {...spec.infrastructure, aws: {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-east-1', roles: {dstackController: 'arn:aws:iam::000000000000:role/external-dstack'}}, provider: 'aws'}
    spec.preparation!.dstack = {aws: {vpcIds: {'us-east-1': 'vpc-00000000000000000'}}, mode: 'import', providers: ['aws']}
    expect(() => resolveCapacityManager(spec)).not.to.throw()
    spec.dstackController!.defaultCredentialsEnabled = false
    expect(() => resolveCapacityManager(spec)).to.throw('default credentials')
  })

  it('rejects missing SDK templates and excludes deployment-specific DevNet profiles', () => {
    const {spec} = fixture()
    const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-sdk-'))
    try {
      createSdkFixture(sdk)
      spec.infrastructure = {bootnodeCount: 0, provider: 'local', sequencerCount: 0}
      spec.identities = {} as any
      spec.images = {services: {l2Rpc: {tag: 'nonfunctional-test'}}}
      delete spec.templates
      expect(() => planSpecBootstrap(spec, sdk)).to.throw('lacks capacity-manager templates')
      fs.appendFileSync(path.join(sdk, 'examples/Makefile.example'), '\nCAPACITY_MANAGER_CHART ?= oci://example.invalid/helm/capacity-manager\nCAPACITY_MANAGER_CHART_VERSION ?= 0.1.6\n.PHONY: install-capacity-manager\ninstall-capacity-manager:\n\t@true\n')
      fs.writeFileSync(path.join(sdk, 'examples/values/capacity-manager-production.yaml'), 'prepared: false\n')
      fs.writeFileSync(path.join(sdk, 'examples/values/capacity-manager-devnet-aws-l40s.yaml'), 'devnetOnly: true\n')
      execFileSync('git', ['-C', sdk, 'add', 'examples'])
      execFileSync('git', ['-C', sdk, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add nonfunctional capacity templates'], {stdio: 'pipe'})
      const files = planSpecBootstrap(spec, sdk)
      expect(files.Makefile).to.include('CAPACITY_MANAGER_CHART ?= oci://example.invalid/helm/capacity-manager\n')
      expect(files.Makefile).to.include('CAPACITY_MANAGER_CHART_VERSION ?= 0.1.6\n')
      expect(files.Makefile).to.include('.PHONY: install-capacity-manager\n')
      expect(files['values/capacity-manager-production.yaml']).to.equal('prepared: false\n')
      expect(files).not.to.have.property('values/capacity-manager-devnet-aws-l40s.yaml')
      delete spec.capacityManager
      expect(planSpecBootstrap(spec, sdk)).not.to.have.property('values/capacity-manager-production.yaml')
    } finally {fs.rmSync(sdk, {force: true, recursive: true})}
  })


  it('places capacity preparation after final rendering and before checks, without a cloud action', () => {
    const {spec} = fixture()
    spec.preparation = {bridge: {image: `example.invalid/bridge@sha256:${'a'.repeat(64)}`, mode: 'helper'}, proofMaterials: {mode: 'existing'}}
    const steps = preparationSteps(spec, true)
    const index = steps.findIndex(step => step.id === 'capacity-manager')
    expect(steps[index]).to.include({effect: 'local', stage: 'render'})
    expect(index).to.be.greaterThan(steps.findIndex(step => step.id === 'render-final'))
    expect(index).to.be.lessThan(steps.findIndex(step => step.id === 'proof-check'))
  })

  it('supports the SDK L40S profile and checks its CUDA architecture', () => {
    const input = fixture()
    input.spec.capacityManager!.gpu = 'L40S'
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    expect((toml.parse(values.manager.policy) as any).pool).to.include({gpu_class: 'L40S', vram_gib: 44})
    input.imageCheck.cudaArchitectures = ['86']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('GPU/image')
  })

  it('lets a fleet accept additional GPUs without naming a policy gpu_class', () => {
    const input = fixture()
    Object.assign(input.spec.capacityManager!, {additionalGpus: ['L40S'], instanceTypes: ['g6.4xlarge', 'g6e.4xlarge'], maxHourlyCostUsd: 6.2, maxPricePerHourUsd: 3.1})
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    const {pool} = toml.parse(values.manager.policy) as any
    expect(pool).to.not.have.property('gpu_class')
    expect(pool).to.include({hourly_cost_usd_per_worker: 3.1, vram_gib: 22})
    const [fleet] = capacityManagerFleets(input.spec).configurations
    expect(fleet.resources.gpu.name).to.deep.equal(['L4', 'L40S'])
    // A mixed list keeps the smaller host memory default, so L4 instances still match.
    expect(fleet.resources.memory).to.equal('64GB..')
    expect(fleet.instance_types).to.deep.equal(['g6.4xlarge', 'g6e.4xlarge'])

    input.spec.capacityManager!.fallback = {additionalGpus: ['RTX4090'], fleet: 'vast-3090', gpu: 'RTX3090', maxPricePerHourUsd: 0.8, provider: 'vastai', regions: ['us-texas']}
    input.spec.preparation!.dstack = {mode: 'external'}
    input.imageCheck.cudaArchitectures = ['89']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('GPU/image')
    input.imageCheck.cudaArchitectures = ['86', '89']
    const fallbackFleet = capacityManagerFleets(input.spec).configurations[1]
    expect(fallbackFleet.resources.gpu.name).to.deep.equal(['RTX3090', 'RTX4090'])
    expect(toml.parse(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager.policy) as any).to.have.nested.property('pool.vram_gib', 22)

    for (const additionalGpus of [['L4'], ['L40S', 'L40S'], ['H100'], 5, {L40S: true}]) {
      expect(() => resolveCapacityManager({...input.spec, capacityManager: {...input.spec.capacityManager!, additionalGpus} as any})).to.throw('capacityManager.additionalGpus must list distinct supported GPUs')
    }

    expect(() => resolveCapacityManager({...input.spec, capacityManager: {...input.spec.capacityManager!, fallback: {...input.spec.capacityManager!.fallback!, additionalGpus: ['RTX3090']}}})).to.throw('capacityManager.fallback.additionalGpus')
    const fromDocument = capacityManagerFromDocument({apiVersion: 'scrollsdk.dogeos/capacity/v1', primary: {additionalGpus: ['L40S'], fleet: 'aws-l4', gpu: 'L4', maxPricePerHourUsd: 3.1, provider: 'aws', regions: ['us-east-1']}, project: 'isolated-aws', providers: {aws: {vpcIds: {'us-east-1': 'vpc-1'}}}}, input.spec.capacityManager!)
    expect(fromDocument.additionalGpus).to.deep.equal(['L40S'])
  })

  it('binds AWS A10G fleets to sm86 workers without weakening the image check', () => {
    const input = fixture()
    Object.assign(input.spec.capacityManager!, {gpu: 'A10G', instanceTypes: ['g5.4xlarge']})
    input.imageCheck.cudaArchitectures = ['86']
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    expect((toml.parse(values.manager.policy) as any).pool).to.include({gpu_class: 'A10G', vram_gib: 22})
    const {configurations} = capacityManagerFleets(input.spec)
    expect(configurations[0].resources.gpu.name).to.deep.equal(['A10G'])
    expect(configurations[0].instance_types).to.deep.equal(['g5.4xlarge'])
    input.imageCheck.cudaArchitectures = ['89']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('GPU/image')
  })


  for (const [managedTls, fallback] of [[false, false], [true, false], [false, true]]) it(`prepares reproducible values and a WP-only peer without allocating (managed TLS: ${managedTls}, fallback: ${fallback})`, () => {
    const input = fixture()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-prepare-'))
    if (fallback) input.spec.capacityManager!.fallback = {fleet: 'vast-fallback', gpu: 'RTX4090', maxPricePerHourUsd: 0.8, provider: 'vastai', regions: ['us-east']}
    input.spec.infrastructure = {kubeContext: 'saved-cluster-context', namespace: 'chain'} as any
    if (managedTls) {
      input.spec.infrastructure.aws = {region: 'us-east-1'} as any
      input.spec.dstackController = {internalTls}
    }

    try {
      writeJson(path.join(root, '.scrollsdk/intent.json'), input.spec)
      fs.writeFileSync(path.join(root, '.scrollsdkignore'), '.scrollsdk/\n')
      writeJson(path.join(root, '.data/worker.json'), input.worker)
      writeJson(path.join(root, '.data/publication.json'), input.publication)
      writeJson(path.join(root, '.data/proof-worker-image-check-v1.json'), input.imageCheck)
      fs.mkdirSync(path.join(root, 'values'))
      const save = (service: string, value: any) => fs.writeFileSync(path.join(root, `values/${service}-production.yaml`), yaml.dump(value))
      // Older generated values carry the retired shared-token binding.
      save('capacity-manager', {dstackAuth: {existingSecret: 'capacity-manager-dstack-auth'}, fullnameOverride: 'capacity-manager', manager: {dstack: {serverUrl: 'https://controller.example.invalid'}, scaleDownOnShutdown: false, workerTokenSecret: 'cm_worker_legacy'}, persistence: {size: '4Gi'}})
      save('proof-coordinator', {persistence: {secrets: {name: 'deployment-proof-secrets'}}})
      save('dstack-controller', {auth: {existingSecret: 'controller-auth', key: 'admin-token'}, fullnameOverride: 'dstack-controller', service: {port: 3000}})
      if (managedTls) save('dstack-controller', yaml.load(generateDstackControllerValues({auth: {existingSecret: 'controller-auth', key: 'admin-token'}, internalTls})!))
      save('withdrawal-processor', {networkPolicy: {allowFrom: {proofCoordinator: [{podSelector: {matchLabels: {app: 'coordinator'}}}]}, enabled: true}})
      const contract: any = {components: {proofCoordinator: {valuesFile: 'values/proof-coordinator-production.yaml'}, withdrawalProcessor: {valuesFile: 'values/withdrawal-processor-production.yaml'}}, generation: 'real', generationId: 'test-generation', inputs: {publication: {path: '.data/publication.json'}}, mode: 'active', worker: {contractFile: '.data/worker.json'}}
      const managerPath = path.join(root, 'values/capacity-manager-production.yaml')
      const original = fs.readFileSync(managerPath, 'utf8')
      const wpPath = path.join(root, 'values/withdrawal-processor-production.yaml')
      const originalWp = fs.readFileSync(wpPath, 'utf8')
      const invalid = original.replace('https://controller.example.invalid', 'http://dstack-controller.chain.svc:3000')
      if (!managedTls) {
        fs.writeFileSync(managerPath, invalid)
      expect(() => prepareCapacityManager(root, () => contract)).to.throw('verified HTTPS controller endpoint')
      expect(fs.readFileSync(managerPath, 'utf8')).to.equal(invalid)
      expect(fs.readFileSync(wpPath, 'utf8')).to.equal(originalWp)
      expect(fs.existsSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'))).to.equal(false)
      fs.writeFileSync(managerPath, original)
      }

      for (const service of ['dstack-controller', 'proof-coordinator', 'capacity-manager', 'withdrawal-processor']) {
        const file = path.join(root, `values/${service}-production.yaml`)
        const saved = fs.readFileSync(file, 'utf8')
        const malformed = 'config: [\npassword: NONFUNCTIONAL_PRIVATE_MARKER\n'
        fs.writeFileSync(file, malformed)
        try {
          let failure: unknown
          try {prepareCapacityManager(root, () => contract)} catch (error) {failure = error}
          expect(failure).to.be.instanceOf(Error)
          expect((failure as Error).message).to.include('contents omitted').and.not.to.include('NONFUNCTIONAL_PRIVATE_MARKER')
          expect(fs.readFileSync(file, 'utf8')).to.equal(malformed)
          expect(fs.existsSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'))).to.equal(false)
        } finally {fs.writeFileSync(file, saved)}
      }

      fs.writeFileSync(path.join(root, 'Makefile'), '# operator note\ninstall-capacity-manager:\n\thelm upgrade --install capacity-manager example/chart\n')
      const installMakefile = fs.readFileSync(path.join(root, 'Makefile'), 'utf8')
      for (const version of ['0.1.3', '0.0.9', '0.1.4-rc.1', '0.1.4', '0.1.5']) {
        fs.writeFileSync(path.join(root, 'Makefile'), `CAPACITY_MANAGER_CHART_VERSION ?= ${version}\n${installMakefile}`)
        expect(() => prepareCapacityManager(root, () => contract)).to.throw('chart >= 0.1.6')
        expect(fs.readFileSync(managerPath, 'utf8')).to.equal(original)
        expect(fs.readFileSync(wpPath, 'utf8')).to.equal(originalWp)
        expect(fs.existsSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'))).to.equal(false)
      }

      fs.writeFileSync(path.join(root, 'Makefile'), `CAPACITY_MANAGER_CHART_VERSION ?= 0.1.6\n${installMakefile}`)
      const result = prepareCapacityManager(root, () => contract)
      const makefile = fs.readFileSync(path.join(root, 'Makefile'), 'utf8')
      expect(makefile).to.include('# operator note')
      expect(makefile).not.to.include('setup capacity-manager')
      const first = fs.readFileSync(result.valuesFile, 'utf8')
      const fleet = yaml.load(fs.readFileSync(path.join(root, '.scrollsdk/capacity-manager/fleets/aws-l4.yaml'), 'utf8')) as any
      expect(fleet.nodes).to.deep.equal({max: 2, min: 0, target: 0})
      const values = yaml.load(first) as any
      expect(values.initialization.enabled).equal(true)
      expect(values.initialization.fleetAction).equal('create')
      expect(values.initialization.fleets[0].nodes).deep.equal({max: 2, min: 0, target: 0})
      expect(values.manager.dstack.fallbackFleet).equal(fallback ? 'vast-fallback' : '')
      const savedPlan = JSON.parse(fs.readFileSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'), 'utf8'))
      expect(savedPlan.fleets.files).length(fallback ? 2 : 1)
      expect(savedPlan).not.have.any.keys('fingerprint', 'valuesSha256')
      for (const file of savedPlan.fleets.files) expect(file).have.all.keys('path')
      expect(savedPlan.fallbackProvider).equal(fallback ? 'vastai' : undefined)
      expect(result.namespace).to.equal('chain')
      expect(JSON.parse(fs.readFileSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'), 'utf8')).kubeContext).to.equal('saved-cluster-context')
      expect(values.persistence.size).to.equal('4Gi')
      expect(values.dstackAuth).to.deep.equal({existingSecret: 'controller-auth', key: 'admin-token'})
      expect(values.wpAuth.existingSecret).to.equal('deployment-proof-secrets')
      // The master comes from the coordinator's Secret, never the worker Secret.
      expect(values.workerCredentialMaster).to.deep.equal({existingSecret: 'deployment-proof-secrets', key: 'prover-worker-token'})
      expect(values.manager.workerTokenSecret).to.equal('')
      expect(JSON.parse(fs.readFileSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'), 'utf8')).workerCredentialMaster).to.deep.equal(values.workerCredentialMaster)
      expect(values.manager.dstack.serverUrl).to.equal(managedTls ? `https://${internalTls.hostname}` : 'https://controller.example.invalid')
      const wp = yaml.load(fs.readFileSync(path.join(root, 'values/withdrawal-processor-production.yaml'), 'utf8')) as any
      expect(wp.networkPolicy.allowFrom.proofCoordinator).to.have.length(1)
      expect(wp.networkPolicy.allowFrom.capacityManager[0].podSelector.matchLabels).to.deep.equal({'app.kubernetes.io/name': 'capacity-manager'})
      prepareCapacityManager(root, () => contract)
      expect(fs.readFileSync(result.valuesFile, 'utf8')).to.equal(first)
      if (!managedTls) {
        const connection = {existingAlb: {listenerArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/dstack/0000/0000', loadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/dstack/0000', targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/test/0000'}, mode: 'existing-alb', serverUrl: 'https://controller.example.invalid'} as const
        const binding = {networking: {ingress: [{from: [{securityGroup: {groupID: 'sg-00000000'}}], ports: [{port: 3000, protocol: 'TCP'}]}]}, targetGroupARN: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/test/0000'}
        writeJson(path.join(root, '.scrollsdk/intent.json'), {...input.spec, capacityManager: {...input.spec.capacityManager, connection}})
        writeJson(path.join(root, '.scrollsdk/capacity-manager/network.json'), {connection, schema: 'scrollsdk-capacity-network-v3', serverUrl: 'https://controller.example.invalid', status: 'ready'})
        writeJson(path.join(root, '.scrollsdk/capacity-manager/dstack-targetgroupbinding.json'), {spec: binding})
        prepareCapacityManager(root, () => contract)
        const controller = yaml.load(fs.readFileSync(path.join(root, 'values/dstack-controller-production.yaml'), 'utf8')) as any
        expect(controller.targetGroupBinding).deep.equal(binding)
        expect((yaml.load(fs.readFileSync(result.valuesFile, 'utf8')) as any).initialization.privateDns).equal(true)
      }

      input.spec.capacityManager!.workerIdPrefix = 'replacement'
      writeJson(path.join(root, '.scrollsdk/intent.json'), input.spec)
      // Old local fingerprints do not prevent preparing an updated selection.
      writeJson(path.join(root, '.scrollsdk/capacity-manager/plan.json'), {...savedPlan, fingerprint: 'legacy-fingerprint', valuesSha256: 'legacy-values-hash'})
      prepareCapacityManager(root, () => contract)
      expect((yaml.load(fs.readFileSync(result.valuesFile, 'utf8')) as any).manager.workerIdPrefix).equal('replacement')
      expect(JSON.parse(fs.readFileSync(path.join(root, '.scrollsdk/capacity-manager/plan.json'), 'utf8'))).not.have.any.keys('fingerprint', 'valuesSha256')

      const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-handoff-sdk-'))
      try {
        createSdkFixture(sdk)
        fs.writeFileSync(path.join(sdk, 'examples/values/capacity-manager-production.yaml'), original)
        execFileSync('git', ['-C', sdk, 'add', 'examples/values/capacity-manager-production.yaml'])
        execFileSync('git', ['-C', sdk, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Nonfunctional capacity template'], {stdio: 'pipe'})
        const revision = execFileSync('git', ['-C', sdk, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim()
        fs.writeFileSync(path.join(sdk, 'examples/values/capacity-manager-production.yaml'), 'invalid uncommitted template\n')
        const frozen = structuredClone(input.spec)
        frozen.templates = {sdkRevision: revision}
        writeJson(path.join(root, '.scrollsdk/intent.json'), frozen)
        writeJson(path.join(root, '.scrollsdk/plan.json'), {id: 'original-plan', sdkDirectory: sdk})
        writeJson(path.join(root, '.scrollsdk/state.json'), {bridgeFunding: 'completed'})
        writeJson(path.join(root, '.scrollsdk/proof-workers/plan.json'), {})
        writeJson(path.join(root, '.scrollsdk/proof-workers/state.json'), {status: 'submitted'})
        fs.rmSync(path.join(root, '.scrollsdk/capacity-manager'), {recursive: true})
        fs.rmSync(managerPath)
        expect(() => prepareCapacityManager(root, () => contract)).to.throw('legacy manual worker session')
        writeJson(path.join(root, '.scrollsdk/proof-workers/state.json'), {status: 'destroyed'})
        const before = ['.scrollsdk/intent.json', '.scrollsdk/plan.json', '.scrollsdk/state.json', '.data/worker.json', '.data/publication.json'].map(file => fs.readFileSync(path.join(root, file), 'utf8'))
        const handoff = prepareCapacityManager(root, () => contract)
        expect(handoff.namespace).to.equal('chain')
        expect(fs.existsSync(path.join(root, '.scrollsdk/capacity-manager/config.json'))).equal(false)
        expect(['.scrollsdk/intent.json', '.scrollsdk/plan.json', '.scrollsdk/state.json', '.data/worker.json', '.data/publication.json'].map(file => fs.readFileSync(path.join(root, file), 'utf8'))).to.deep.equal(before)
        const generated = fs.readFileSync(managerPath, 'utf8')
        prepareCapacityManager(root, () => contract)
        expect(fs.readFileSync(managerPath, 'utf8')).to.equal(generated)
        // The saved revision wins over edits to the SDK working tree.
        expect(generated).to.include('4Gi')
      } finally {fs.rmSync(sdk, {force: true, recursive: true})}
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })

  it('projects configurable per-family runtime estimates and rejects invalid durations', () => {
    const input = fixture()
    input.spec.capacityManager!.runtimeEstimates = {scrollChunkSeconds: 900}
    expect(() => assertDeploymentSpecFields({capacityManager: input.spec.capacityManager})).not.to.throw()
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    const policy = toml.parse(values.manager.policy) as any
    expect(policy.families.scroll_chunk.runtime_seconds).to.equal(900)
    expect(policy.families.scroll_batch.runtime_seconds).to.equal(300)
    for (const seconds of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      input.spec.capacityManager!.runtimeEstimates.scrollChunkSeconds = seconds
      expect(() => resolveCapacityManager(input.spec)).to.throw('positive integer seconds')
    }
  })

  it('generates a bounded AWS policy and preserves the compiler worker contract', () => {
    const input = fixture()
    const values = buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)
    const policy = toml.parse(values.manager.policy) as any
    expect(policy.global).to.include({liveness_floor: 1, max_workers: 2, target_drain_seconds: 600})
    expect(policy.pool).to.include({gpu_class: 'L4', hourly_cost_usd_per_worker: 1.5, max_hourly_cost_usd: 3, provider: 'aws'})
    expect(Object.keys(policy.families)).to.have.members(['scroll_chunk', 'scroll_batch', 'l2_range_aggregation', 'bridge_state'])
    expect(values.manager.workerCommand).to.include("'--worker-id' '{worker_id}'")
    expect(values.manager.workerCommand).to.include('--enable-prove-scroll-chunk')
    expect(values.manager.workerCommand).to.include('sha256sum --check --status')
    expect(values.manager.workerImage).to.equal(`${input.worker.image.repository}@${input.worker.image.digest}`)
    expect(values.manager).not.to.have.property('workerTokenSecret')
    expect(values.prepared).to.equal(true)
    expect(input.worker.argv[1]).to.equal('original')
  })

  it('supports manual Vast placement and rejects incompatible images, mutable manager tags and invalid budgets', () => {
    const input = fixture()
    Object.assign(input.spec.capacityManager!, {gpu: 'RTX4090', provider: 'vastai'})
    expect(resolveCapacityManager(input.spec).maxPricePerHourUsd).to.equal(0.8)
    expect(buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck).manager.dstack.project).to.equal('isolated-aws')
    input.imageCheck.cudaArchitectures = ['86']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('GPU/image')
    for (const change of [{maxWorkers: 0}, {minWorkers: 3}, {maxHourlyCostUsd: 0.1}, {regions: []}, {gpu: 'toString'}, {workerIdPrefix: '../escape'}, {image: {digest: 'latest', repository: 'example.invalid/manager'}}]) {
      const changed = structuredClone(input.spec)
      Object.assign(changed.capacityManager!, change)
      expect(() => resolveCapacityManager(changed)).to.throw()
    }

    input.spec.proofTopology!.deployment.proofWorkPublicUrl = 'https://user:NONFUNCTIONAL_PASSWORD@example.invalid'
    expect(() => resolveCapacityManager(input.spec)).to.throw('credential-free')
  })

  it('rejects unverified publication and incomplete program bundles', () => {
    const input = fixture()
    input.publication.verification.anonymousHttpReadback = 'failed' as any
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('Publish and verify')
    input.publication.verification.anonymousHttpReadback = 'passed'
    delete input.publication.files['protocol_context.json']
    expect(() => buildCapacityManagerValues(input.spec, input.worker, input.publication, input.imageCheck)).to.throw('resource missing')
  })

  it('rejects retired manual intent and refuses to adopt an unretired legacy session', () => {
    const input = fixture()
    Object.assign(input.spec, {proofWorkers: {}})
    expect(() => resolveCapacityManager(input.spec)).to.throw('proofWorkers has been removed')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-owner-'))
    try {
      writeJson(path.join(root, '.scrollsdk/proof-workers/plan.json'), {})
      expect(() => assertSdkWorkersRetired(root)).to.throw('legacy manual worker session')
      writeJson(path.join(root, '.scrollsdk/proof-workers/state.json'), {status: 'submitted'})
      expect(() => assertSdkWorkersRetired(root)).to.throw('legacy manual worker session')
      writeJson(path.join(root, '.scrollsdk/proof-workers/state.json'), {status: 'destroyed'})
      expect(() => assertSdkWorkersRetired(root)).not.to.throw()
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })
})
