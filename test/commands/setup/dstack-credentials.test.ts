/* eslint-disable @typescript-eslint/no-explicit-any -- Inspect serialized CLI artifacts and simulated API responses. */
import * as toml from '@iarna/toml'
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {spawnSync} from 'node:child_process'
import {generateKeyPairSync} from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {fileURLToPath} from 'node:url'

import {DSTACK_CREDENTIALS_FILE, configureDstackCredentialRefs, dstackServerConfigChecksum, readDstackCredentials, renderDstackSecrets, renderDstackServerConfig, writePrivateFile} from '../../../src/utils/dstack-credentials.js'
import {readDstackControllerConfig} from '../../../src/utils/dstack-database.js'
import {dstackBackendRemovalWarning, loadDstackSecretPublication, publishDstackSecrets, runSecretKubectl} from '../../../src/utils/dstack-secret-publisher.js'
import {writeGrafanaAdminSecret} from '../../../src/utils/grafana-admin.js'
import {reconcileScrollMonitorGrafana} from '../../../src/utils/scroll-monitor-values.js'

const cli = fileURLToPath(new URL('../../../bin/run.js', import.meta.url))
const privateKey = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({format: 'pem', type: 'pkcs8'}).toString()
const account = JSON.stringify({client_email: 'test@example.iam.gserviceaccount.com', private_key: privateKey, project_id: 'test-project', type: 'service_account'})

describe('dstack provider credential lifecycle', function () {
  this.timeout(60_000)
  let directory: string
  let originalCwd: string
  let originalPath: string | undefined
  const key = 'fake-vastai-private-key'
  const execute = (...args: string[]) => spawnSync(process.execPath, [cli, 'setup', ...args], {cwd: directory, encoding: 'utf8'})
  const run = (...args: string[]) => {
    const result = execute(...args, '--json', '-N')
    expect(result.status, result.stderr + result.stdout).to.equal(0)
    expect(result.stdout + result.stderr).not.to.include(key)
    expect(result.stdout + result.stderr).not.to.include(privateKey)
    return JSON.parse(result.stdout).data
  }

  const importBoth = () => run('dstack-config', '--vastai-api-key-file', 'vast-key', '--gcp-service-account', 'account.json')
  const installUploadStubs = () => {
    fs.mkdirSync('bin', {recursive: true})
    const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stdin = tool === 'kubectl' && args.includes('apply') ? fs.readFileSync(0, 'utf8') : '';
const names = stdin ? JSON.parse(stdin).items.map(item => item.metadata.name) : [];
fs.appendFileSync('uploads.jsonl', JSON.stringify({tool, args, names}) + '\\n', {mode: 0o600});
if (args.includes('--dry-run=server') && fs.existsSync('reject-admission')) process.exit(1);
if (args.includes('get') && args.includes('secret')) console.log('{"items":[]}');
else if (args.includes('secrets') && args.includes('list')) console.log('{"scroll/":{}}');
else console.log('{}');
`
    for (const name of ['aws', 'kubectl']) fs.writeFileSync(`bin/${name}`, script, {mode: 0o700})
    process.env.PATH = `${path.resolve('bin')}:${originalPath}`
  }

  const uploads = () => fs.existsSync('uploads.jsonl') ? fs.readFileSync('uploads.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const legacyService = () => {
    fs.mkdirSync('secrets', {recursive: true})
    fs.mkdirSync('values', {recursive: true})
    fs.writeFileSync('secrets/blockscout.env', 'DATABASE_URL="fake-legacy-value"\n')
    fs.writeFileSync('values/blockscout-production.yaml', yaml.dump({externalSecrets: {
      'blockscout-env': {data: [{remoteRef: {key: 'old/blockscout-env', property: 'DATABASE_URL'}, secretKey: 'DATABASE_URL'}], provider: 'aws'},
    }}))
  }

  const generate = () => {
    run('gen-secrets', '--dstack-only')
    run('prep-charts', '--dstack-only')
  }

  const publication = (runner: (args: string[], stdin?: string) => Promise<string>, dryRun = false) => publishDstackSecrets({
    config: readDstackControllerConfig()!, context: 'isolated-e2e', dryRun, namespace: 'default', runner, valuesFile: 'values/dstack-controller-production.yaml',
  })
  const rejects = async (operation: () => Promise<unknown>, message: string) => {
    try {await operation(); expect.fail('expected rejection')} catch (error) {expect((error as Error).message).to.include(message)}
  }

  beforeEach(() => {
    originalCwd = process.cwd()
    originalPath = process.env.PATH
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dstack-provider-test-'))
    process.chdir(directory)
    fs.mkdirSync('.data')
    fs.writeFileSync('.data/doge-config.toml', toml.stringify({dstackController: {database: {type: 'sqlite'}}, untouched: {value: 'keep'}}))
    fs.writeFileSync('vast-key', key)
    fs.writeFileSync('account.json', account)
  })
  afterEach(() => {
    process.env.PATH = originalPath
    process.chdir(originalCwd)
    fs.rmSync(directory, {force: true, recursive: true})
  })

  it('imports an AWS workload-role backend into the selected project without static AWS keys', () => {
    fs.writeFileSync('aws-backend.json', JSON.stringify({vpcIds: {'us-east-1': 'vpc-00000000000000000'}}))
    fs.writeFileSync('aws-spec.yaml', yaml.dump({dstackController: {database: {type: 'sqlite'}, defaultCredentialsEnabled: true, enabled: true, serviceAccount: {annotations: {'eks.amazonaws.com/role-arn': 'arn:aws:iam::000000000000:role/example-dstack'}}}}))
    run('dstack-config', '--spec', 'aws-spec.yaml', '--provider', 'aws', '--project', 'dedicated-provers', '--aws-backend-config', 'aws-backend.json')
    const state = readDstackCredentials()!
    const config = (yaml.load(fs.readFileSync('aws-spec.yaml', 'utf8')) as any).dstackController
    const server = yaml.load(renderDstackSecrets(config, state)[0].stringData['config.yml']) as any
    expect(server.projects[0].name).to.equal('dedicated-provers')
    expect(server.projects[0].backends).to.deep.equal([{creds: {type: 'default'}, default_vpcs: false, public_ips: false, regions: ['us-east-1'], type: 'aws', vpc_ids: {'us-east-1': 'vpc-00000000000000000'}}])
    expect(JSON.stringify(state)).not.to.include('access_key')
    config.defaultCredentialsEnabled = false
    expect(() => configureDstackCredentialRefs(config, state)).to.throw('IRSA')
  })

  it('imports a Vast.ai key from an environment variable without exposing it', () => {
    const variable = 'DSTACK_TEST_VASTAI_KEY'
    process.env[variable] = key
    try {
      run('dstack-config', '--vastai-api-key-env', variable)
      expect(readDstackCredentials()!.vastaiApiKey).to.equal(key)
      expect(fs.readFileSync('.data/doge-config.toml', 'utf8')).not.to.include(key)
      expect(fs.statSync(DSTACK_CREDENTIALS_FILE).mode % 0o1000).to.equal(0o600)
      const conflicting = execute('dstack-config', '--vastai-api-key-env', variable, '--vastai-api-key-file', 'vast-key', '-N', '--json')
      expect(conflicting.status).not.to.equal(0)
      expect(conflicting.stdout + conflicting.stderr).not.to.include(key)
      delete process.env[variable]
      const absent = execute('dstack-config', '--vastai-api-key-env', variable, '-N', '--json')
      expect(absent.status).not.to.equal(0)
    } finally {delete process.env[variable]}
  })

  it('imports both providers, wires values and generates Secrets without bridge/database initialization', () => {
    importBoth()
    generate()
    const state = readDstackCredentials()!
    const config = readDstackControllerConfig()!
    const publicContent = fs.readFileSync('.data/doge-config.toml', 'utf8')
    expect(publicContent).to.include('keep').and.not.to.include(key).and.not.to.include('private_key')
    expect(state.providers).to.deep.equal(['vastai', 'gcp'])
    expect(config.credentialSecrets).to.deep.equal([{name: 'gcp', secretName: 'dstack-gcp-credentials'}])
    const secrets = loadDstackSecretPublication(config, 'values/dstack-controller-production.yaml', 'default')
    const server = yaml.load(secrets[0].stringData['config.yml']) as any
    expect(server.projects[0].backends.map((backend: any) => backend.type)).to.deep.equal(['vastai', 'gcp'])
    expect(server.projects[0].backends[1].creds.filename).to.equal('/etc/dstack/credentials/gcp/service-account.json')
    expect(secrets.find(secret => secret.metadata.name === 'dstack-gcp-credentials')!.stringData['service-account.json']).to.equal(account)
    for (const file of [DSTACK_CREDENTIALS_FILE, ...secrets.map(secret => `secrets/${secret.metadata.name}.yaml`)]) {
      expect(fs.statSync(file).mode % 0o1000).to.equal(0o600)
    }

    expect(fs.existsSync('.gitignore')).to.equal(false)
  })

  it('retains admin/AES identity across reruns and key updates, requiring Secret regeneration', async () => {
    const ignore = '# Operator-owned rules\n/local-only/\n'
    fs.writeFileSync('.gitignore', ignore)
    importBoth()
    generate()
    const before = readDstackCredentials()!
    run('dstack-config')
    expect(readDstackCredentials()).to.deep.equal(before)
    fs.writeFileSync('vast-key', 'replacement-key')
    run('dstack-config', '--vastai-api-key-file', 'vast-key')
    const after = readDstackCredentials()!
    expect(fs.readFileSync('.gitignore', 'utf8')).to.equal(ignore)
    expect(after.adminToken).to.equal(before.adminToken)
    expect(after.encryptionKey).to.equal(before.encryptionKey)
    expect(after.gcp).to.deep.equal(before.gcp)
    await rejects(() => publication(async () => {throw new Error('must not contact cluster')}), 'Stale dstack Secret file')
    generate()
    run('push-secrets', '--provider', 'kubernetes', '--dstack-only', '--dry-run', '--kube-context', 'isolated-e2e', '--namespace', 'default')
  })

  it('updates an explicit spec, preserves custom refs and keeps public config free of secrets', () => {
    fs.writeFileSync('spec.yaml', yaml.dump({dstackController: {
      auth: {existingSecret: 'custom-auth', key: 'token'}, credentialSecrets: [{name: 'gcp', secretName: 'custom-gcp'}],
      database: {type: 'sqlite'}, serverConfig: {existingSecret: 'custom-server', key: 'server.yaml'},
    }, name: 'keep'}))
    run('dstack-config', '--spec', 'spec.yaml', '--gcp-service-account', 'account.json')
    run('gen-secrets', '--dstack-only', '--spec', 'spec.yaml')
    expect(fs.readdirSync('secrets').sort()).to.deep.equal(['custom-auth.yaml', 'custom-gcp.yaml', 'custom-server.yaml', 'dstack-controller-monitoring.yaml'])
    expect(fs.readFileSync('spec.yaml', 'utf8')).not.to.include('private_key')
    expect(readDstackControllerConfig()!.enabled).to.equal(undefined)
  })

  it('publishes only current selected providers, ignoring stale and unrelated files', async () => {
    importBoth()
    generate()
    run('dstack-config', '--provider', 'vastai')
    generate()
    fs.writeFileSync('secrets/unrelated.yaml', 'kind: Deployment')
    const calls: Array<{args: string[]; stdin?: string}> = []
    const result = await publication(async (args, stdin) => {
      calls.push({args, stdin})
      return args.includes('get') ? '{"items":[]}' : ''
    })
    expect(result.secrets).to.deep.equal(['dstack-controller-config', 'dstack-controller-auth', 'dstack-controller-monitoring'])
    expect(calls).to.have.length(3)
    expect(calls[1].args).to.include('--dry-run=server')
    expect(calls[2].args).not.to.include('--dry-run=server')
    const payload = JSON.parse(calls[2].stdin!)
    expect(payload.items).to.have.length(3)
    expect(payload.items[0].data['config.yml']).to.be.a('string')
    expect(payload.items[0]).not.to.have.property('stringData')
    for (const call of calls) {
      expect(call.args).to.include('isolated-e2e').and.to.include('default')
      expect(call.args.join(' ')).not.to.include(key)
    }
  })

  it('bootstraps when kubectl returns empty stdout for absent Secrets', async () => {
    importBoth()
    generate()
    const calls: string[][] = []
    await publication(async args => {calls.push(args); return '\n'})
    expect(calls).to.have.length(3)
    expect(calls[0]).to.include('--ignore-not-found')
    expect(calls[1]).to.include('--dry-run=server')
    expect(calls[2]).to.include('apply').and.not.to.include('--dry-run=server')
  })

  it('does not treat failed or malformed Secret reads as a fresh cluster', async () => {
    importBoth()
    generate()
    for (const output of ['not-json', '{}', '{"items":null}']) {
      let calls = 0
      await rejects(() => publication(async () => {calls++; return output}), 'Invalid Kubernetes Secret readback')
      expect(calls).to.equal(1)
    }

    await rejects(() => publication(async () => {throw new Error('read denied')}), 'read denied')
  })

  it('does not contact Kubernetes in local dry-run and rejects missing explicit destination', async () => {
    importBoth()
    generate()
    const result = await publication(async () => {throw new Error('unexpected Kubernetes request')}, true)
    expect(result.dryRun).to.equal(true)
    const missing = execute('push-secrets', '--provider', 'kubernetes', '--dstack-only', '--json', '-N')
    expect(missing.status).not.to.equal(0)
    expect(JSON.parse(missing.stdout).error.message).to.include('--kube-context and --namespace')
  })

  it('uploads all configured services by default: AWS/Vault files plus dstack Kubernetes Secrets', () => {
    importBoth()
    generate()
    legacyService()
    installUploadStubs()
    for (const provider of ['aws', 'vault']) {
      fs.rmSync('uploads.jsonl', {force: true})
      const result = run('push-secrets', '--provider', provider, '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '--kube-context', 'isolated-e2e', '--namespace', 'default')
      expect(result.secretsPushed).to.deep.equal(['blockscout-env'])
      expect(result.dstack.secrets).to.have.length(4)
      const calls = uploads()
      const firstMutation = calls.findIndex(call => call.tool === 'aws' ? call.args.includes('put-secret-value') : call.args.includes('put'))
      expect(firstMutation).to.be.greaterThan(1)
      expect(calls.slice(0, firstMutation).some(call => call.args.includes('--dry-run=server'))).to.equal(true)
      const applies = calls.filter(call => call.args.includes('apply') && !call.args.includes('--dry-run=server'))
      expect(applies).to.have.length(1)
      expect(applies[0].names).to.have.length(4)
      expect(applies[0].args).to.include('isolated-e2e').and.to.include('default')
      const values = yaml.load(fs.readFileSync('values/blockscout-production.yaml', 'utf8')) as any
      expect(values.externalSecrets['blockscout-env'].provider).to.equal(provider)
    }
  })

  it('treats --dstack-only as a scope filter and does not require --provider kubernetes', () => {
    importBoth()
    generate()
    legacyService()
    installUploadStubs()
    const result = run('push-secrets', '--dstack-only', '--kube-context', 'isolated-e2e', '--namespace', 'default')
    expect(result.secrets).to.have.length(4)
    expect(uploads().every(call => call.tool === 'kubectl')).to.equal(true)
    expect(uploads().some(call => call.args.includes('put'))).to.equal(false)
  })

  it('validates the entire default scope before remote changes, with a fully local dry-run', () => {
    importBoth()
    generate()
    legacyService()
    installUploadStubs()
    const missing = execute('push-secrets', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '-N', '--json')
    expect(missing.status).not.to.equal(0)
    expect(uploads()).to.have.length(0)
    const plan = run('push-secrets', '--dry-run', '--kube-context', 'isolated-e2e', '--namespace', 'default')
    expect(plan.legacyFiles).to.have.length(1)
    expect(plan.secrets).to.have.length(4)
    expect(uploads()).to.have.length(0)
    fs.writeFileSync('reject-admission', '')
    const denied = execute('push-secrets', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '--kube-context', 'isolated-e2e', '--namespace', 'default', '-N', '--json')
    expect(denied.status).not.to.equal(0)
    expect(uploads()).to.have.length(2)
    expect(uploads().every(call => call.tool === 'kubectl' && (!call.args.includes('apply') || call.args.includes('--dry-run=server')))).to.equal(true)
    fs.unlinkSync('reject-admission')
    fs.unlinkSync('uploads.jsonl')
    fs.unlinkSync('secrets/dstack-controller-auth.yaml')
    const incomplete = execute('push-secrets', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '--kube-context', 'isolated-e2e', '--namespace', 'default', '-N', '--json')
    expect(incomplete.status).not.to.equal(0)
    expect(uploads()).to.have.length(0)
  })

  it('uploads Grafana through AWS/Vault and reconciles ExternalSecret references like Dogecoin', () => {
    const password = 'nonfunctional-grafana-store-fixture'
    writeGrafanaAdminSecret({adminPassword: password})
    const values = {grafana: {ingress: {enabled: true}}}
    reconcileScrollMonitorGrafana(values, {adminPassword: password})
    fs.mkdirSync('values', {recursive: true})
    fs.writeFileSync('values/scroll-monitor-production.yaml', yaml.dump(values))
    installUploadStubs()
    for (const provider of ['aws', 'vault']) {
      const result = run('push-secrets', '--provider', provider, '--secret-file', 'secrets/grafana-admin.env', '--values-file', 'values/scroll-monitor-production.yaml', '--aws-region', 'us-east-1', '--aws-prefix', 'operator-instance')
      expect(result.secretsPushed).to.deep.equal(['grafana-admin-env'])
      expect(JSON.stringify(result)).not.to.include(password)
      const rendered = yaml.load(fs.readFileSync('values/scroll-monitor-production.yaml', 'utf8')) as any
      const external = rendered.externalSecrets['grafana-admin']
      expect(external.provider).to.equal(provider)
      expect(external.data.map((item: any) => item.remoteRef.property)).to.deep.equal(['admin-user', 'admin-password'])
      expect(external.data.every((item: any) => item.remoteRef.key.endsWith('/grafana-admin-env'))).to.equal(true)
      expect(rendered.grafana.admin.existingSecret).to.equal('grafana-admin')
      expect(rendered.grafana.ingress.enabled).to.equal(true)
      expect(JSON.stringify(rendered)).not.to.include(password)
    }

    expect(uploads().some(call => call.tool === 'kubectl' && call.args.includes('apply'))).to.equal(false)
  })

  it('preserves --secret-file and --cubesigner-only scopes even with invalid unrelated dstack config', () => {
    legacyService()
    fs.writeFileSync('.data/doge-config.toml', 'invalid TOML')
    fs.writeFileSync('secrets/cubesigner-signer.env', 'KEY_ID=fake-id\n')
    installUploadStubs()
    const single = run('push-secrets', '--secret-file', 'secrets/blockscout.env', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '--skip-yaml-update')
    expect(single.secretsPushed).to.deep.equal(['blockscout-env'])
    const cube = run('push-secrets', '--cubesigner-only', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge', '--skip-yaml-update')
    expect(cube.secretsPushed).to.deep.equal(['cubesigner-signer-env'])
    expect(uploads().every(call => call.tool === 'aws')).to.equal(true)
  })

  it('refuses an unscoped AWS upload, then reads the frozen deployment prefix', () => {
    legacyService()
    fs.writeFileSync('.data/doge-config.toml', '')
    installUploadStubs()
    const missing = execute('push-secrets', '--aws-region', 'us-east-1', '-N', '--json')
    expect(missing.status).not.to.equal(0)
    expect(missing.stdout + missing.stderr).to.include('refusing a shared default prefix')
    expect(uploads()).to.have.length(0)
    fs.writeFileSync('.data/doge-config.toml', '[ethereumRpcSecretStore]\nprovider="aws"\nprefix="dogeos/cluster-a/default/bridge"\n')
    const uploaded = run('push-secrets', '--aws-region', 'us-east-1')
    expect(uploaded.credentials.prefixName).to.equal('dogeos/cluster-a/default/bridge')
    expect(uploads().some(call => call.args.includes('dogeos/cluster-a/default/bridge/blockscout-env'))).to.equal(true)
    const values = yaml.load(fs.readFileSync('values/blockscout-production.yaml', 'utf8')) as any
    expect(values.externalSecrets['blockscout-env'].data[0].remoteRef.key).to.equal('dogeos/cluster-a/default/bridge/blockscout-env')
  })

  it('skips disabled/absent dstack and never treats stale generated files as enabled services', () => {
    legacyService()
    installUploadStubs()
    for (const content of ['', '[dstackController]\nenabled = false\n']) {
      fs.writeFileSync('.data/doge-config.toml', content)
      fs.writeFileSync('secrets/dstack-controller-config.yaml', 'invalid stale file')
      const result = run('push-secrets', '--aws-region', 'us-east-1', '--aws-prefix', 'isolated-test/cluster/default/bridge')
      expect(result).not.to.have.property('dstack')
      expect(result.secretsPushed).to.deep.equal(['blockscout-env'])
    }

    expect(uploads().every(call => call.tool === 'aws')).to.equal(true)
  })

  it('does not silently omit legacy services when kubernetes is selected for a mixed scope', () => {
    importBoth()
    generate()
    legacyService()
    installUploadStubs()
    const result = execute('push-secrets', '--provider', 'kubernetes', '--kube-context', 'isolated-e2e', '--namespace', 'default', '-N', '--json')
    expect(result.status).not.to.equal(0)
    expect(JSON.parse(result.stdout).error.message).to.include('--provider aws or vault')
    expect(uploads()).to.have.length(0)
  })

  it('refuses mismatching deployed encryption keys/admin identity before any apply', async () => {
    importBoth()
    generate()
    for (const entry of [
      {data: {'admin-token': Buffer.from('other-admin').toString('base64')}, metadata: {name: 'dstack-controller-auth'}},
      {data: {'config.yml': Buffer.from('encryption: {}').toString('base64')}, metadata: {name: 'dstack-controller-config'}},
    ]) {
      let count = 0
      await rejects(() => publication(async () => {count++; return JSON.stringify({items: [entry]})}), 'local state')
      expect(count).to.equal(1)
    }
  })

  it('annotates controller values with the config.yml checksum so helm upgrade restarts dstack', async () => {
    importBoth()
    generate()
    const annotation = () => (yaml.load(fs.readFileSync('values/dstack-controller-production.yaml', 'utf8')) as any).podAnnotations?.['checksum/server-config']
    const first = annotation()
    expect(first).to.equal(dstackServerConfigChecksum(readDstackCredentials()!)).and.match(/^[\da-f]{64}$/)
    fs.writeFileSync('vast-key', 'replacement-key')
    run('dstack-config', '--vastai-api-key-file', 'vast-key')
    run('gen-secrets', '--dstack-only')
    // Secrets are current but the values would not restart the controller.
    await rejects(() => publication(async () => {throw new Error('must not contact cluster')}), 'checksum/server-config')
    run('prep-charts', '--dstack-only')
    expect(annotation()).to.match(/^[\da-f]{64}$/).and.not.equal(first)
    expect(fs.readFileSync('values/dstack-controller-production.yaml', 'utf8')).not.to.include('replacement-key')
    fs.writeFileSync('.data/doge-config.toml', toml.stringify({dstackController: {...readDstackControllerConfig(), podAnnotations: {'checksum/server-config': 'operator'}}}))
    expect(execute('prep-charts', '--dstack-only', '-N', '--json').status).not.to.equal(0)
  })

  it('publishes values that predate the checksum annotation, warning that helm upgrade will not restart dstack', async () => {
    importBoth()
    generate()
    const file = 'values/dstack-controller-production.yaml'
    const values = yaml.load(fs.readFileSync(file, 'utf8')) as any
    delete values.podAnnotations
    fs.writeFileSync(file, yaml.dump(values))
    expect((await publication(async () => {throw new Error('must not contact cluster')}, true)).checksumMissing).to.equal(true)
    installUploadStubs()
    const result = execute('push-secrets', '--dstack-only', '--kube-context', 'isolated-e2e', '--namespace', 'default', '--json', '-N')
    expect(result.status, result.stderr + result.stdout).to.equal(0)
    expect(result.stdout + result.stderr).to.include('no checksum/server-config annotation')
    expect(uploads().some(call => call.args.includes('apply') && !call.args.includes('--dry-run=server'))).to.equal(true)
  })

  it('leaves provider changes to capacity deploy once capacity.yaml exists', () => {
    fs.writeFileSync('capacity.yaml', 'apiVersion: scrollsdk.dogeos/capacity/v1\n')
    const result = execute('dstack-config', '--vastai-api-key-file', 'vast-key', '--json', '-N')
    expect(result.status).not.to.equal(0)
    expect(result.stdout + result.stderr).to.include('scrollsdk capacity deploy')
    expect(fs.existsSync(DSTACK_CREDENTIALS_FILE)).to.equal(false)
  })

  it('reports backends that the controller restart will delete before writing', async () => {
    importBoth()
    generate()
    const state = readDstackCredentials()!
    const live = yaml.load(renderDstackServerConfig(state)) as any
    live.projects[0].backends.push({creds: {type: 'default'}, regions: ['us-east-1'], type: 'aws'})
    live.projects.push({backends: [{type: 'vastai'}], name: 'unlisted-project'})
    const calls: string[][] = []
    const runner = async (args: string[]) => {
      calls.push(args)
      return args.includes('get') ? JSON.stringify({items: [{data: {'config.yml': Buffer.from(yaml.dump(live)).toString('base64')}, metadata: {name: 'dstack-controller-config'}}]}) : ''
    }

    const seen: unknown[] = []
    const result = await publishDstackSecrets({
      config: readDstackControllerConfig()!, context: 'isolated-e2e', namespace: 'default',
      onBackendRemovals(removals) {seen.push({calls: calls.length, removals})},
      runner, valuesFile: 'values/dstack-controller-production.yaml',
    })
    // Only the listed project loses backends; reported after the read and before any apply.
    expect(seen).to.deep.equal([{calls: 1, removals: [{backends: ['aws'], project: state.project}]}])
    expect(result).to.include({serverConfigChanged: true})
    expect(dstackBackendRemovalWarning(result.backendRemovals![0])).to.include('[aws]').and.not.include(key)
    const cancelled = calls.length
    await rejects(() => publishDstackSecrets({
      config: readDstackControllerConfig()!, context: 'isolated-e2e', namespace: 'default',
      onBackendRemovals() {throw new Error('cancelled by operator')},
      runner, valuesFile: 'values/dstack-controller-production.yaml',
    }), 'cancelled by operator')
    expect(calls.slice(cancelled).some(args => args.includes('apply'))).to.equal(false)
    const current = await publishDstackSecrets({
      config: readDstackControllerConfig()!, context: 'isolated-e2e', namespace: 'default',
      async runner(args) {
        return args.includes('get') ? JSON.stringify({items: [{data: {'config.yml': Buffer.from(renderDstackServerConfig(state)).toString('base64')}, metadata: {name: 'dstack-controller-config'}}]}) : ''
      },
      valuesFile: 'values/dstack-controller-production.yaml',
    })
    expect(current).to.deep.include({backendRemovals: [], serverConfigChanged: false})
  })

  it('names leftover Secrets only when the live encryption key differs, and applies nothing', async () => {
    importBoth()
    generate()
    const state = readDstackCredentials()!
    const secret = (name: string, key: string, value: string) => ({data: {[key]: Buffer.from(value).toString('base64')}, metadata: {name}})
    const foreignKey = Buffer.alloc(32, 7).toString('base64')
    const server = secret('dstack-controller-config', 'config.yml', renderDstackServerConfig(state))
    const foreignServer = secret('dstack-controller-config', 'config.yml', renderDstackServerConfig({...state, encryptionKey: foreignKey}))
    const foreignAuth = secret('dstack-controller-auth', 'admin-token', 'DO-NOT-PRINT-THIS')
    const failure = async (items: unknown[]) => {
      const calls: string[][] = []
      let message = ''
      try {
        await publication(async args => {calls.push(args); return JSON.stringify({items})})
      } catch (error) {message = (error as Error).message}

      expect(calls.some(args => args.includes('apply'))).to.equal(false)
      expect(message).to.not.include('DO-NOT-PRINT-THIS').and.not.include(foreignKey)
      return message
    }

    expect(await failure([foreignServer, foreignAuth])).to.include('encryption keys differ')
      .and.include('Secrets [dstack-controller-config, dstack-controller-auth] in context isolated-e2e, namespace default')
      .and.include('helm uninstall also keeps the SQLite volume')
    // A matching key means the same controller, so its Secrets are not leftovers.
    expect(await failure([server, foreignAuth])).to.include('admin token differs').and.not.include('leftovers')
  })

  it('rejects conflicting Secret names and mismatched production values', async () => {
    const config = {auth: {existingSecret: 'same'}, database: {type: 'sqlite'}, serverConfig: {existingSecret: 'same'}}
    fs.writeFileSync('.data/doge-config.toml', toml.stringify({dstackController: config}))
    const bad = execute('dstack-config', '--vastai-api-key-file', 'vast-key', '-N', '--json')
    expect(bad.status).not.to.equal(0)
    expect(fs.existsSync(DSTACK_CREDENTIALS_FILE)).to.equal(false)
    fs.writeFileSync('.data/doge-config.toml', toml.stringify({dstackController: {database: {type: 'sqlite'}}}))
    importBoth()
    generate()
    const values = yaml.load(fs.readFileSync('values/dstack-controller-production.yaml', 'utf8')) as any
    values.auth.existingSecret = 'wrong-auth'
    fs.writeFileSync('values/dstack-controller-production.yaml', yaml.dump(values))
    await rejects(() => publication(async () => {throw new Error('unexpected')}), 'references differ')
  })

  it('fails closed on corrupt state, malformed credentials and lost identity state', () => {
    fs.writeFileSync('bad.json', '{"private_key":"DO-NOT-PRINT-THIS"')
    const malformed = execute('dstack-config', '--gcp-service-account', 'bad.json', '-N', '--json')
    expect(malformed.status).not.to.equal(0)
    expect(malformed.stdout + malformed.stderr).not.to.include('DO-NOT-PRINT-THIS')
    importBoth()
    generate()
    fs.writeFileSync(DSTACK_CREDENTIALS_FILE, '{}')
    expect(execute('dstack-config', '-N').status).not.to.equal(0)
    fs.unlinkSync(DSTACK_CREDENTIALS_FILE)
    const missing = execute('dstack-config', '--vastai-api-key-file', 'vast-key', '-N')
    expect(missing.status).not.to.equal(0)
    expect(missing.stderr).to.include('Restore .data/dstack/credentials.json')
  })

  it('includes the initialized PostgreSQL Secret with custom key and no retired services', () => {
    fs.writeFileSync('.data/doge-config.toml', toml.stringify({dstackController: {database: {existingSecret: 'custom-db', key: 'dsn'}}}))
    fs.writeFileSync('config.toml', toml.stringify({db: {DSTACK_DB_CONNECTION_STRING: 'postgresql+asyncpg://user:fake-password@db:5432/dstack?ssl=require'}}))
    importBoth()
    generate()
    const secrets = loadDstackSecretPublication(readDstackControllerConfig()!, 'values/dstack-controller-production.yaml', 'default')
    expect(secrets.map(secret => secret.metadata.name)).to.include('custom-db').and.have.length(5)
    expect(secrets.at(-1)!.stringData.dsn).to.include('postgresql+asyncpg:')
  })

  it('refuses private output symlinks and suppresses subprocess errors containing secrets', async () => {
    fs.writeFileSync('untouched', 'keep')
    fs.symlinkSync(path.resolve('untouched'), 'link')
    expect(() => writePrivateFile('link', 'secret')).to.throw('symbolic links')
    expect(fs.readFileSync('untouched', 'utf8')).to.equal('keep')
    fs.mkdirSync('bin')
    fs.writeFileSync('bin/kubectl', '#!/bin/sh\necho DO-NOT-PRINT-THIS >&2\nexit 1\n', {mode: 0o700})
    const previousPath = process.env.PATH
    process.env.PATH = `${path.resolve('bin')}:${previousPath}`
    try {
      await rejects(() => runSecretKubectl(['apply'], 'secret'), 'response suppressed')
    } finally {process.env.PATH = previousPath}
  })
})
