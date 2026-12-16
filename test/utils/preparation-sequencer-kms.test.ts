/* eslint-disable @typescript-eslint/no-explicit-any -- AWS and command fixtures. */
import * as toml from '@iarna/toml'
import {Config} from '@oclif/core'
import {Transaction} from 'bitcoinjs-lib'
import bitcore from 'bitcore-lib-doge'
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {generateKeyPairSync} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

import type {DeploymentSpec} from '../../src/types/deployment-spec.js'

import BridgeInit from '../../src/commands/setup/bridge-init.js'
import SetupGenSecrets from '../../src/commands/setup/gen-secrets.js'
import PrepCharts from '../../src/commands/setup/prep-charts.js'
import {generateAllConfigs, normalizeDeploymentSpec} from '../../src/utils/deployment-spec-generator.js'
import {prepareAwsRoles} from '../../src/utils/preparation-aws-roles.js'
import {prepareProductionWallets, publicKeyAddress} from '../../src/utils/preparation-funding.js'
import {AwaitingInput} from '../../src/utils/preparation-io.js'
import {preparationSteps, validatePreparation} from '../../src/utils/preparation-plan.js'
import {prepareSequencerKms as prepareResources, productionSequencer} from '../../src/utils/preparation-sequencer-kms.js'
import {sequencingAddress} from '../../src/utils/sequencing-two-of-two.js'
import {generateValuesFiles} from '../../src/utils/values-generator.js'
import {mergeWithdrawalManagedDeploymentBlock} from '../../src/utils/withdrawal-config.js'
import {reconcileWithdrawalSignerValues, withdrawalSequencerKms} from '../../src/utils/withdrawal-signers.js'
import {mldsaPublicKey} from '../helpers/transport-keys.js'

function prepareSequencerKms(root: string, spec: DeploymentSpec, aws: any): void {
  prepareResources(root, spec, aws)
  prepareAwsRoles(root, spec, aws, () => {})
}

describe('production Bridge sequencer KMS', () => {
  let root: string
  let spec: DeploymentSpec
  let calls: string[][]
  let publicDer: string
  let keyExists: boolean
  let aliasExists: boolean
  let failPolicy: boolean
  let keyTags: Array<{TagKey: string; TagValue: string}>
  let keyPolicy: any
  let originalFeeKey: string | undefined
  const account = '123456789012'
  const region = 'us-west-2'
  const keyArn = `arn:aws:kms:${region}:${account}:key/disposable-fixture`
  const issuer = `oidc.eks.${region}.amazonaws.com/id/FIXTURE`
  const feeKey = () => new bitcore.PrivateKey(undefined, bitcore.Networks.testnet)
  const metadata = () => ({Arn: keyArn, KeySpec: 'ECC_SECG_P256K1', KeyState: 'Enabled', KeyUsage: 'SIGN_VERIFY'})
  function response(args: string[]): any {
    calls.push(args)
    switch (args[1]) {
      case 'list-role-policies': { return {PolicyNames: []}
      }

      case 'list-attached-role-policies': { return {AttachedPolicies: []}
      }

      case 'get-caller-identity': { return {Account: account}
      }

      case 'describe-key': {
        if (!keyExists || args[3].startsWith('alias/') && !aliasExists) throw new Error('NotFoundException')
        return {KeyMetadata: metadata()}
      }

      case 'create-key': { keyExists = true; keyTags = JSON.parse(args[args.indexOf('--tags') + 1]); return {KeyMetadata: metadata()}
      }

      case 'list-resource-tags': { return {Tags: keyTags}
      }

      case 'get-key-policy': { return {Policy: JSON.stringify(keyPolicy)}
      }

      case 'tag-role': { return {}
      }

      case 'create-alias': { aliasExists = true; return {}
      }

      case 'get-public-key': { return {KeySpec: 'ECC_SECG_P256K1', KeyUsage: 'SIGN_VERIFY', PublicKey: publicDer, SigningAlgorithms: ['ECDSA_SHA_256']}
      }

      case 'describe-cluster': { return {cluster: {identity: {oidc: {issuer: `https://${issuer}`}}}}
      }

      case 'get-open-id-connect-provider': { return {ClientIDList: ['sts.amazonaws.com']}
      }

      case 'get-role': { if (failPolicy) throw new Error('Read failed'); return {Role: {Arn: `arn:aws:iam::${account}:role/${args[3]}`, AssumeRolePolicyDocument: {Statement: [{Action: 'sts:AssumeRoleWithWebIdentity', Condition: {StringEquals: {[`${issuer}:aud`]: 'sts.amazonaws.com', [`${issuer}:sub`]: `system:serviceaccount:test:${args[3].endsWith('proof-coordinator') ? 'proof-coordinator' : 'withdrawal-processor'}`}}, Effect: 'Allow', Principal: {Federated: `arn:aws:iam::${account}:oidc-provider/${issuer}`}}]}}}
      }

      case 'simulate-principal-policy': {
        if (failPolicy) throw new Error('Injected simulation failure')
        const actions = args.slice(args.indexOf('--action-names') + 1, args.indexOf('--resource-arns'))
        const resources = args.slice(args.indexOf('--resource-arns') + 1, args.indexOf('--context-entries'))
        return {EvaluationResults: actions.flatMap(EvalActionName => resources.map(EvalResourceName => ({EvalActionName, EvalDecision: 'allowed', EvalResourceName})))}
      }

      default: { throw new Error(`Unexpected AWS operation ${args[1]}`)
      }
    }
  }

  const runner = () => ({json: response}) as any
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-kms-test-'))
    calls = []; keyExists = true; aliasExists = true; failPolicy = false; keyTags = []
    keyPolicy = {Statement: [{Action: 'kms:*', Effect: 'Allow', Principal: {AWS: `arn:aws:iam::${account}:root`}, Resource: '*', Sid: 'Enable IAM User Permissions'}], Version: '2012-10-17'}
    publicDer = generateKeyPairSync('ec', {namedCurve: 'secp256k1'}).publicKey.export({format: 'der', type: 'spki'}).toString('base64')
    originalFeeKey = process.env.DOGECOIN_FEE_WALLET_KEY
    const fee = feeKey()
    process.env.DOGECOIN_FEE_WALLET_KEY = fee.toWIF()
    const publicKey = fee.toPublicKey().toString()
    spec = {bridge: {attestation: {signers: [{attestationPubkey: new bitcore.PrivateKey().toPublicKey().toString(), name: 'partner-a', transportMldsaPubkey: mldsaPublicKey(), transportPubkey: new bitcore.PrivateKey().toPublicKey().toString()}], threshold: 1}, confirmationsRequired: 6, cubesigner: {publicKey}, recovery: {publicKeys: [publicKey, feeKey().toPublicKey().toString()], threshold: 2, timelock: 300_000}}, contracts: {feeVaultDogeRecipientAddress: new bitcore.Address(Buffer.alloc(20, 1), bitcore.Networks.testnet, 'pubkeyhash').toString()}, dogecoin: {network: 'testnet'}, images: {services: {withdrawalProcessor: {tag: 'v0.3.0-beta.6-kms'}}}, infrastructure: {aws: {accountId: account, eksClusterName: 'cluster', region, roles: {proofCoordinator: `arn:aws:iam::${account}:role/external-proof-coordinator`, withdrawalProcessor: `arn:aws:iam::${account}:role/external-wp`}}, namespace: 'test', provider: 'aws'}, metadata: {name: 'test'}, preparation: {bridge: {image: `dogeos69/bridge-genesis-tools@sha256:${'a'.repeat(64)}`, mode: 'production', production: {ethereumAnchor: {blockTag: 'finalized'}, sequencerKms: {action: 'reuse', keyId: keyArn}}}, proofMaterials: {mode: 'existing'}}} as DeploymentSpec
  })
  afterEach(() => {
    fs.rmSync(root, {force: true, recursive: true})
    if (originalFeeKey === undefined) delete process.env.DOGECOIN_FEE_WALLET_KEY
    else process.env.DOGECOIN_FEE_WALLET_KEY = originalFeeKey
  })

  it('refuses key creation before AWS access', () => {
    spec.preparation!.bridge.production!.sequencerKms = {action: 'create'}
    expect(() => prepareResources(root, spec, runner())).throw('externally')
    expect(calls).empty
  })

  it('plans external key reuse without a sequencer private key, public key or AWS call', () => {
    validatePreparation(spec)
    const steps = preparationSteps(spec)
    expect(steps.find(s => s.id === 'bridge-sequencer-kms')?.effect).to.equal('read')
    expect(steps.findIndex(s => s.id === 'bridge-sequencer-kms')).to.be.lessThan(steps.findIndex(s => s.id === 'production-wallets'))
    expect(calls).to.have.length(0)
    const policy = spec.preparation!.bridge.production!
    policy.sequencerKeyEnv = 'UNUSED_KEY'
    expect(() => validatePreparation(spec)).to.throw('replaces')
    delete policy.sequencerKeyEnv
    spec.images!.services!.withdrawalProcessor!.tag = 'v0.3.0-beta.6'
    expect(() => validatePreparation(spec)).to.throw('KMS-enabled image')
  })

  it('keeps the signing identity when unrelated AWS routing changes, but rejects cluster identity drift', () => {
    prepareSequencerKms(root, spec, runner())
    const identity = productionSequencer(root, spec)
    spec.infrastructure.aws!.secretsPrefix = 'another-prefix'
    spec.infrastructure.aws!.sharedAlb = {enabled: true} as any
    prepareSequencerKms(root, spec, runner())
    expect(productionSequencer(root, spec)).deep.eq(identity)
    expect(calls.filter(args => args[1] === 'create-key')).length(0)
    for (const field of ['accountId', 'eksClusterName', 'region'] as const) {
      const original = spec.infrastructure.aws![field]
      spec.infrastructure.aws![field] = 'different'
      expect(() => productionSequencer(root, spec)).to.throw('not prepared')
      spec.infrastructure.aws![field] = original!
    }
  })

  it('reads an existing key, pins the immutable ARN/public key and resumes after an IAM failure', () => {
    failPolicy = true
    expect(() => prepareSequencerKms(root, spec, runner())).to.throw('Cannot read AWS resource')
    expect(() => productionSequencer(root, spec)).to.throw('incomplete')
    failPolicy = false
    prepareSequencerKms(root, spec, runner())
    const first = productionSequencer(root, spec)
    expect(first.kms?.key_id).to.equal(keyArn)
    expect(first.publicKey).to.match(/^(02|03)[\da-f]{64}$/)
    prepareSequencerKms(root, spec, runner())
    expect(productionSequencer(root, spec)).to.deep.equal(first)
    expect(calls.filter(args => args[1] === 'create-key')).to.have.length(0)
    expect(calls.filter(args => args[1] === 'create-alias')).to.have.length(0)
    expect(JSON.stringify(fs.readFileSync(path.join(root, '.data/bridge-sequencer-kms.json'), 'utf8'))).not.to.include('privateKey')
  })

  it('reuses an existing key read-only, validates the external WP role and rejects a changed public identity', () => {
    keyExists = true
    spec.preparation!.bridge.production!.sequencerKms = {action: 'reuse', keyId: keyArn}
    validatePreparation(spec)
    prepareSequencerKms(root, spec, runner())
    expect(calls.some(args => /^(create|update|delete)/.test(args[1]))).to.equal(false)
    expect(calls.some(args => args[1] === 'put-role-policy')).false
    expect(preparationSteps(spec).find(s => s.id === 'bridge-sequencer-kms')?.effect).to.equal('read')
    publicDer = generateKeyPairSync('ec', {namedCurve: 'secp256k1'}).publicKey.export({format: 'der', type: 'spki'}).toString('base64')
    expect(() => prepareSequencerKms(root, spec, runner())).to.throw('identity changed')
  })









  for (const sequencerVout of [0, 1]) it(`validates KMS wallet funding at vout ${sequencerVout} without an opt-in flag`, async () => {
    const fee = feeKey()
    process.env.DOGECOIN_FEE_WALLET_KEY = fee.toWIF()
    prepareSequencerKms(root, spec, runner())
    fs.writeFileSync(path.join(root, '.data/setup_defaults.toml'), 'fee_wallet_target_amount=100000000\n')
    // No sequencer output is recorded yet, so its anchor is at least the next block (1001): a timelock
    // below 1001 + 259_200 can never fit and no funding request is handed out.
    let early: unknown
    try {await prepareProductionWallets(root, {...spec, bridge: {...spec.bridge, recovery: {...spec.bridge.recovery, timelock: 260_200}}}, async method => {
      if (method === 'getblockchaininfo') return {chain: 'test'}
      if (method === 'getblockcount') return 1000
      throw new Error(`Unexpected RPC ${method}`)
    })} catch (error) {early = error}

    expect(early).to.be.instanceOf(AwaitingInput)
    expect(String(early)).to.include('at least 260201')
    expect((early as AwaitingInput).details.fundingRequests).to.equal(undefined)
    // The input template pasted unchanged records nothing usable either.
    fs.mkdirSync(path.join(root, '.scrollsdk/inputs'), {recursive: true})
    fs.writeFileSync(path.join(root, '.scrollsdk/inputs/bridge-funding.json'), JSON.stringify({sequencer: {txid: 'REPLACE_WITH_SEQUENCER_TXID', vout: 'REPLACE_WITH_OUTPUT_INDEX'}}))
    let placeholder: unknown
    try {await prepareProductionWallets(root, {...spec, bridge: {...spec.bridge, recovery: {...spec.bridge.recovery, timelock: 260_200}}}, async method => {
      if (method === 'getblockchaininfo') return {chain: 'test'}
      if (method === 'getblockcount') return 1000
      throw new Error(`Unexpected RPC ${method}`)
    })} catch (error) {placeholder = error}

    expect(String(placeholder)).to.include('at least 260201')
    expect((placeholder as AwaitingInput).details.fundingRequests).to.equal(undefined)
    fs.writeFileSync(path.join(root, '.scrollsdk/inputs/bridge-funding.json'), '{}')
    let waiting: unknown
    try {await prepareProductionWallets(root, spec, async method => {
      if (method === 'getblockchaininfo') return {chain: 'test'}
      if (method === 'getblockcount') return 1000
      throw new Error(`Unexpected RPC ${method}`)
    })} catch (error) {waiting = error}

    expect(waiting).to.be.instanceOf(AwaitingInput)
    // The seed pays the sequencing 2-of-2 of the TEE and the proposer key, never the proposer's own P2PKH.
    const sequencing = sequencingAddress(spec.bridge.cubesigner!.publicKey, productionSequencer(root, spec).publicKey, 'testnet')
    expect((waiting as AwaitingInput).details.fundingRequests?.[0].address).to.equal(sequencing)
    expect(sequencing).not.to.equal(publicKeyAddress(productionSequencer(root, spec).publicKey, 'testnet'))
    expect(bitcore.Script.fromAddress(sequencing).toHex()).to.match(/^a914[\da-f]{40}87$/)
    expect((waiting as AwaitingInput).details.fundingRequests?.[0].amountSats).to.equal(42_069_000)

    expect((waiting as AwaitingInput).details.fundingRequests?.[0]).not.to.have.property('vout')
    expect((waiting as AwaitingInput).details.inputTemplate?.sequencer).to.deep.include({vout: 'REPLACE_WITH_OUTPUT_INDEX'})

    const requests = [...(waiting as AwaitingInput).details.fundingRequests!]
    if (sequencerVout !== 0) requests.reverse()
    const transaction = new Transaction()
    transaction.addInput(Buffer.alloc(32, 1), 0)
    for (const request of requests) transaction.addOutput(Buffer.from(bitcore.Script.fromAddress(request.address).toHex(), 'hex'), BigInt(request.amountSats))
    const txid = transaction.getId()
    fs.writeFileSync(path.join(root, '.scrollsdk/inputs/bridge-funding.json'), JSON.stringify({feeWallet: {txid, vout: 1 - sequencerVout}, sequencer: {txid: `0x${txid}`, vout: String(sequencerVout)}}))
    fs.writeFileSync(path.join(root, '.data/setup_defaults.toml'), toml.stringify({attestation_pubkeys: [feeKey().toPublicKey().toString()], attestation_threshold: 1, fee_wallet_target_amount: 100_000_000}))
    const rpc = async (method: string, params: unknown[]) => {
      switch (method) {
        case 'getblockchaininfo': { return {chain: 'test'}
        }

        case 'getblockcount': { return 1000
        }

        case 'getrawtransaction': { return {blockhash: 'a'.repeat(64), hex: transaction.toHex()}
        }

        case 'gettxout': {
          const output = transaction.outs[params[1] as number]
          return {confirmations: 6, scriptPubKey: {hex: Buffer.from(output.script).toString('hex')}, value: Number(output.value) / 100_000_000}
        }

        case 'getblockheader': { return {confirmations: 6, height: 900}
        }

        case 'getblockhash': { return 'a'.repeat(64)
        }

        default: { throw new Error(`Unexpected RPC ${method}`)
        }
      }
    }

    if (sequencerVout !== 0) {
      const input = path.join(root, '.scrollsdk/inputs/bridge-funding.json')
      const correct = fs.readFileSync(input, 'utf8')
      fs.writeFileSync(input, JSON.stringify({sequencer: {txid, vout: 0}}))
      let mismatch: unknown
      try {await prepareProductionWallets(root, spec, rpc)} catch (error) {mismatch = error}
      expect(String(mismatch)).to.include('Funding output pays a different address')
      expect(fs.existsSync(path.join(root, '.data/production-wallet-funding.json'))).to.equal(false)
      fs.writeFileSync(input, correct)
    }

    // Core bounds the recovery timelock by the genesis anchor (the sequencer funding block, 900 here).
    for (const [timelock, expected] of [[526_602, 'at most 526601'], [526_501, 'between 260100 and 526500'], [260_099, 'between 260100 and 526500']] as const) {
      let outOfRange: unknown
      try {await prepareProductionWallets(root, {...spec, bridge: {...spec.bridge, recovery: {...spec.bridge.recovery, timelock}}}, rpc)} catch (error) {outOfRange = error}
      expect(String(outOfRange)).to.include(expected)
      expect(fs.existsSync(path.join(root, '.data/production-wallet-funding.json'))).to.equal(false)
    }

    // A recorded output confirmed at 900 keeps its own anchor: 260_150 fits it although it is below 1001 + 259_200.
    await prepareProductionWallets(root, {...spec, bridge: {...spec.bridge, recovery: {...spec.bridge.recovery, timelock: 260_150}}}, rpc)
    expect((toml.parse(fs.readFileSync(path.join(root, '.data/GenerateBridgeInfo.toml'), 'utf8')) as any).default.timelock).to.equal(260_150)
    fs.rmSync(path.join(root, '.data/production-wallet-funding.json'))
    await prepareProductionWallets(root, spec, rpc)
    expect(JSON.parse(fs.readFileSync(path.join(root, '.data/production-wallet-funding.json'), 'utf8')).sequencer.vout).to.equal(sequencerVout)
    expect((toml.parse(fs.readFileSync(path.join(root, '.data/GenerateBridgeInfo.toml'), 'utf8')) as any).default.initial_confirmed_block_number).to.equal(900)
    expect(JSON.parse(fs.readFileSync(path.join(root, '.data/output-test-data.json'), 'utf8')).sequencer_address).to.equal(sequencing)
    const outputPath = path.join(root, '.data/output-withdrawal-processor.toml')
    const output = toml.parse(fs.readFileSync(outputPath, 'utf8'))
    expect(output.genesis_sequencer_vout).to.equal(sequencerVout)
    expect(output.sequencer_signer_kms).to.deep.equal(productionSequencer(root, spec).kms)
    expect(output).not.to.have.property('sequencer_signer_key')
    expect(output.fee_signer_key).to.equal('$ENV:DOGECOIN_FEE_WALLET_KEY')

    const secretPath = path.join(root, '.data/withdrawal-processor-secret.env')
    fs.writeFileSync(secretPath, 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY=NONFUNCTIONAL_OLD_KEY\nKEEP=NONFUNCTIONAL\n')
    const command = Object.create(BridgeInit.prototype) as any
    command.jsonCtx = {info() {}}
    command.materializeWithdrawalProcessorSecrets({withdrawalProcessorSecretPath: secretPath, withdrawalProcessorTomlPath: outputPath})
    const secret = fs.readFileSync(secretPath, 'utf8')
    expect(secret).to.include('KEEP=NONFUNCTIONAL')
    expect(secret).to.include('DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY=')
    expect(secret).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
  })

  it('renders native KMS config and removes stale WIF/environment/ExternalSecret references', () => {
    prepareSequencerKms(root, spec, runner())
    const kms = productionSequencer(root, spec).kms!
    const config = {sequencer_signer_kms: kms}
    const values: any = {env: [{name: 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY', value: 'NONFUNCTIONAL'}, {name: 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KMS__KEY_ID', value: 'stale'}], externalSecrets: {wp: {data: [{secretKey: 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY'}, {secretKey: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'}]}}}
    expect(reconcileWithdrawalSignerValues(values, config)).to.equal(true)
    expect(values.env).to.have.length(0)
    expect(values.externalSecrets.wp.data).to.deep.equal([{secretKey: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'}])
    const rendered = mergeWithdrawalManagedDeploymentBlock('sequencer_signer_key="NONFUNCTIONAL"\n', {sequencer_signer_kms: kms}, {deletePaths: [['sequencer_signer_key']]})
    expect(toml.parse(rendered).sequencer_signer_kms).to.deep.equal(kms)
    expect(toml.parse(rendered)).not.to.have.property('sequencer_signer_key')
    expect(() => withdrawalSequencerKms({...config, sequencer_signer_key: 'NONFUNCTIONAL'})).to.throw('mutually exclusive')
  })

  it('generates only the fee-wallet WIF secret for KMS sequencing', () => {
    prepareSequencerKms(root, spec, runner())
    fs.writeFileSync(path.join(root, '.data/output-withdrawal-processor.toml'), toml.stringify({fee_signer_key: 'NONFUNCTIONAL_FEE_WIF', sequencer_signer_kms: productionSequencer(root, spec).kms!}))
    const command = Object.create(SetupGenSecrets.prototype) as any
    command.dogeConfig = {dogecoinClusterRpc: {password: 'NONFUNCTIONAL_PASSWORD', username: 'NONFUNCTIONAL_USER'}}
    const previous = process.cwd()
    try {
      process.chdir(root)
      const generated = command.generateEnvContent('withdrawal-processor', {})['withdrawal-processor-secret.env']
      expect(generated).to.include('DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY')
      expect(generated).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
      expect(generated).not.to.include('KMS__')
    } finally {process.chdir(previous)}
  })

  it('keeps native KMS configuration and IRSA through repeated chart preparation', async () => {
    const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const minimal = normalizeDeploymentSpec(yaml.load(fs.readFileSync(path.join(cliRoot, 'test/fixtures/deployment-spec/minimal.yaml'), 'utf8')
      .replaceAll('$ENV:OWNER_ADDRESS', '0x0000000000000000000000000000000000000001')
      .replaceAll(/\$ENV:[A-Z_a-z]\w*/g, 'NONFUNCTIONAL_TEST_PLACEHOLDER')) as DeploymentSpec)
    spec = {...minimal, ...spec, bridge: {...minimal.bridge, ...spec.bridge}, contracts: {...minimal.contracts, ...spec.contracts}, dogecoin: {...minimal.dogecoin, ...spec.dogecoin}}
    spec.bridge.attestation.threshold = 1
    prepareSequencerKms(root, spec, runner())
    const sequencer = productionSequencer(root, spec)
    spec.contracts.feeVaultDogeRecipientAddress = publicKeyAddress(feeKey().toPublicKey().toString(), 'testnet')
    const configs = generateAllConfigs(spec)
    const main = toml.parse(configs['config.toml']) as any
    const doge = toml.parse(configs['doge-config.toml']) as any
    doge.signers = main.signers
    doge.accounts = {L1_COMMIT_SENDER_ADDR: '0x0000000000000000000000000000000000000001'}
    doge.defaults.dogecoinIndexerStartHeight = 100
    const valuesDir = path.join(root, 'values')
    const nativeFile = path.join(root, 'withdrawal-processor/WithdrawalProcessor.toml')
    fs.mkdirSync(valuesDir)
    fs.mkdirSync(path.dirname(nativeFile))
    fs.writeFileSync(nativeFile, 'sequencer_signer_key="NONFUNCTIONAL_OLD_KEY"\n[operator_tuning]\nkeep=true\n')
    const valuesFile = path.join(valuesDir, 'withdrawal-processor-production.yaml')
    const generated = generateValuesFiles(spec)['withdrawal-processor-production.yaml']
    expect(generated).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
    delete spec.images
    expect(() => generateValuesFiles(spec)).to.throw('images.services.withdrawalProcessor.tag')
    const installable = yaml.load(generated) as any
    installable.networkPolicy = {allowFrom: {proofCoordinator: [{podSelector: {matchLabels: {app: 'proof-coordinator'}}}], tso: [{podSelector: {matchLabels: {app: 'tso'}}}]}, enabled: true}
    fs.writeFileSync(valuesFile, yaml.dump(installable))
    const command: any = new PrepCharts([], await Config.load({root: cliRoot}))
    Object.assign(command, {
      bridgeConfig: {redeem_script_hex: '51'}, configData: {...main, ethereumDa: doge.ethereumDa},
      contractsConfig: {L2_DOGEOS_MESSENGER_PROXY_ADDR: '0x0000000000000000000000000000000000000001', L2_MESSAGE_QUEUE_ADDR: '0x0000000000000000000000000000000000000002'},
      dogeConfig: doge, flags: {}, jsonCtx: {addWarning() {}, info() {}, logSuccess() {}},
      jsonMode: true, log() {}, nonInteractive: true,
      withdrawalProcessorConfig: {genesis_sequencer_tx_hex: '01000000', network_str: 'testnet', sequencer_signer_kms: sequencer.kms},
    })
    const previous = process.cwd()
    try {
      process.chdir(root)
      await command.processProductionYaml(valuesDir)
      const native = toml.parse(fs.readFileSync(nativeFile, 'utf8'))
      const values = yaml.load(fs.readFileSync(valuesFile, 'utf8')) as any
      expect(native.sequencer_signer_kms).to.deep.equal(sequencer.kms)
      expect(native).not.to.have.property('sequencer_signer_key')
      expect(native.operator_tuning).to.deep.equal({keep: true})
      expect(values.serviceAccount.annotations['eks.amazonaws.com/role-arn']).to.equal(sequencer.roleArn)
      expect(values.serviceAccount.name).to.equal(sequencer.serviceAccount)
      expect(fs.readFileSync(valuesFile, 'utf8')).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
      const first = [fs.readFileSync(nativeFile, 'utf8'), fs.readFileSync(valuesFile, 'utf8')]
      await command.processProductionYaml(valuesDir)
      expect([fs.readFileSync(nativeFile, 'utf8'), fs.readFileSync(valuesFile, 'utf8')]).to.deep.equal(first)
    } finally {process.chdir(previous)}
  })
})
