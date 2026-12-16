/* eslint-disable @typescript-eslint/no-explicit-any -- AWS and command fixtures. */
import * as toml from '@iarna/toml'
import {Transaction} from 'bitcoinjs-lib'
import bitcore from 'bitcore-lib-doge'
import {expect} from 'chai'
import {generateKeyPairSync} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {DeploymentSpec} from '../../src/types/deployment-spec.js'

import BridgeInit from '../../src/commands/setup/bridge-init.js'
import SetupGenSecrets from '../../src/commands/setup/gen-secrets.js'
import {deriveCompressedSecp256k1PublicKeyFromSpkiDer} from '../../src/utils/attestation-kms.js'
import {prepareAwsRoles} from '../../src/utils/preparation-aws-roles.js'
import {feeSignerConfig, prepareFeeWalletKms, productionFeeWallet} from '../../src/utils/preparation-fee-wallet.js'
import {prepareProductionWallets, publicKeyAddress} from '../../src/utils/preparation-funding.js'
import {preparationSteps, validatePreparation} from '../../src/utils/preparation-plan.js'
import {prepareSequencerKms, productionSequencer} from '../../src/utils/preparation-sequencer-kms.js'
import {sequencingAddress} from '../../src/utils/sequencing-two-of-two.js'
import {mergeWithdrawalManagedDeploymentBlock} from '../../src/utils/withdrawal-config.js'
import {reconcileWithdrawalSignerValues, withdrawalFeeKms} from '../../src/utils/withdrawal-signers.js'
import {mldsaPublicKey} from '../helpers/transport-keys.js'

const secp256k1Der = () => generateKeyPairSync('ec', {namedCurve: 'secp256k1'}).publicKey.export({format: 'der', type: 'spki'}).toString('base64')

describe('production fee wallet in AWS KMS', () => {
  let root: string
  let spec: DeploymentSpec
  let calls: string[][]
  let keys: Record<string, {der: string; metadata: Record<string, string>}>
  let originalFeeKey: string | undefined
  const account = '123456789012'
  const region = 'us-west-2'
  const sequencerArn = `arn:aws:kms:${region}:${account}:key/sequencer-fixture`
  const feeArn = `arn:aws:kms:${region}:${account}:key/fee-wallet-fixture`
  const metadata = (Arn: string) => ({Arn, KeySpec: 'ECC_SECG_P256K1', KeyState: 'Enabled', KeyUsage: 'SIGN_VERIFY'})
  function response(args: string[]): any {
    calls.push(args)
    switch (args[1]) {
      case 'describe-key': {
        const key = keys[args[3]]
        if (!key) throw new Error('NotFoundException')
        return {KeyMetadata: key.metadata}
      }

      case 'get-public-key': { return {KeySpec: 'ECC_SECG_P256K1', KeyUsage: 'SIGN_VERIFY', PublicKey: keys[args[3]].der, SigningAlgorithms: ['ECDSA_SHA_256']}
      }

      case 'get-role': { return {Role: {Arn: `arn:aws:iam::${account}:role/${args[3]}`}}
      }

      default: { throw new Error(`Unexpected AWS operation ${args[1]}`)
      }
    }
  }

  const runner = () => ({json: response}) as any
  const feeKms = () => spec.preparation!.bridge.production!.feeWalletKms!
  const prepareKeys = () => {
    prepareSequencerKms(root, spec, runner())
    prepareFeeWalletKms(root, spec, runner())
    prepareAwsRoles(root, spec, runner(), () => {})
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fee-wallet-kms-test-'))
    calls = []
    keys = {[feeArn]: {der: secp256k1Der(), metadata: metadata(feeArn)}, [sequencerArn]: {der: secp256k1Der(), metadata: metadata(sequencerArn)}}
    originalFeeKey = process.env.DOGECOIN_FEE_WALLET_KEY
    delete process.env.DOGECOIN_FEE_WALLET_KEY
    const publicKey = new bitcore.PrivateKey().toPublicKey().toString()
    spec = {bridge: {attestation: {signers: [{attestationPubkey: new bitcore.PrivateKey().toPublicKey().toString(), name: 'partner-a', transportMldsaPubkey: mldsaPublicKey(), transportPubkey: new bitcore.PrivateKey().toPublicKey().toString()}], threshold: 1}, confirmationsRequired: 6, cubesigner: {publicKey}, recovery: {publicKeys: [publicKey, new bitcore.PrivateKey().toPublicKey().toString()], threshold: 2, timelock: 300_000}}, contracts: {feeVaultDogeRecipientAddress: new bitcore.Address(Buffer.alloc(20, 1), bitcore.Networks.testnet, 'pubkeyhash').toString()}, dogecoin: {network: 'testnet'}, images: {services: {withdrawalProcessor: {tag: 'v0.3.0-beta.10'}}}, infrastructure: {aws: {accountId: account, eksClusterName: 'cluster', region, roles: {withdrawalProcessor: `arn:aws:iam::${account}:role/external-wp`}, workloadIdentity: 'irsa'}, namespace: 'test', provider: 'aws'}, metadata: {name: 'test'}, preparation: {bridge: {image: `dogeos69/bridge-genesis-tools@sha256:${'a'.repeat(64)}`, mode: 'production', production: {ethereumAnchor: {blockTag: 'finalized'}, feeWalletKms: {action: 'reuse', keyId: feeArn}, funding: 'external', sequencerKms: {action: 'reuse', keyId: sequencerArn}}}, proofMaterials: {mode: 'existing'}}} as DeploymentSpec
  })
  afterEach(() => {
    fs.rmSync(root, {force: true, recursive: true})
    if (originalFeeKey === undefined) delete process.env.DOGECOIN_FEE_WALLET_KEY
    else process.env.DOGECOIN_FEE_WALLET_KEY = originalFeeKey
  })

  it('plans a read-only key step in the aws stage and validates the intent without AWS calls', () => {
    validatePreparation(spec)
    const steps = preparationSteps(spec, true)
    const step = steps.find(item => item.id === 'bridge-fee-wallet-kms')
    expect(step).to.deep.include({effect: 'read', stage: 'aws'})
    expect(steps.find(item => item.id === 'bridge-fee-wallet')?.title).to.include('KMS')
    expect(steps.findIndex(item => item.id === 'bridge-fee-wallet-kms')).to.be.lessThan(steps.findIndex(item => item.id === 'bridge-fee-wallet'))
    expect(calls).to.have.length(0)
    for (const [change, message] of [
      [(kms: any) => {kms.action = 'create'}, 'must be reuse'],
      [(kms: any) => {delete kms.keyId}, 'requires keyId'],
      [(kms: any) => {kms.region = ' '}, 'must not be empty'],
      [(kms: any) => {kms.expectedPublicKey = '02'}, 'accepts only'],
      [(kms: any) => {kms.keyId = sequencerArn}, 'different KMS keys'],
    ] as const) {
      const invalid = structuredClone(spec)
      change(invalid.preparation!.bridge.production!.feeWalletKms)
      expect(() => validatePreparation(invalid)).to.throw(message)
    }

    const withoutRole = structuredClone(spec)
    const policy = withoutRole.preparation!.bridge.production!
    delete policy.sequencerKms
    Object.assign(policy, {sequencerKeyEnv: 'DOGECOIN_SEQUENCER_KEY', sequencerPublicKey: new bitcore.PrivateKey().toPublicKey().toString()})
    expect(() => validatePreparation(withoutRole)).to.throw('withdrawal-processor workload role')
  })

  it('reads the key without changing AWS, pins its identity and derives the P2PKH funding address', () => {
    expect(() => productionFeeWallet(root, spec)).to.throw('not prepared')
    prepareKeys()
    expect(calls.every(args => /^(describe|get|list)-/.test(args[1]))).to.equal(true)
    const expected = deriveCompressedSecp256k1PublicKeyFromSpkiDer(keys[feeArn].der)
    const fee = productionFeeWallet(root, spec)
    expect(fee).to.deep.equal({address: publicKeyAddress(expected, 'testnet'), kms: {expected_pubkey: expected, key_id: feeArn, region}, publicKey: expected})
    expect(productionFeeWallet(root, spec)).to.deep.equal(fee)
    expect(JSON.parse(fs.readFileSync(path.join(root, '.data/bridge-fee-wallet.json'), 'utf8'))).to.deep.equal({address: fee.address, network: 'testnet', publicKey: expected, schema: 'dogeos/bridge-fee-wallet/v1'})
    expect(fee.publicKey).not.to.equal(productionSequencer(root, spec).publicKey)
    expect(feeSignerConfig(fee)).to.deep.equal({fee_signer_address: fee.address, fee_signer_kms: fee.kms})
  })

  it('refuses a local WIF alongside the KMS key, a changed public key and a key that cannot sign Dogecoin', () => {
    prepareKeys()
    productionFeeWallet(root, spec)
    process.env.DOGECOIN_FEE_WALLET_KEY = new bitcore.PrivateKey(undefined, bitcore.Networks.testnet).toWIF()
    expect(() => productionFeeWallet(root, spec)).to.throw('replaces DOGECOIN_FEE_WALLET_KEY')
    delete process.env.DOGECOIN_FEE_WALLET_KEY
    keys[feeArn].der = secp256k1Der()
    expect(() => prepareFeeWalletKms(root, spec, runner())).to.throw('public identity changed')
    fs.rmSync(path.join(root, '.data/bridge-fee-wallet-kms.json'))
    prepareFeeWalletKms(root, spec, runner())
    expect(() => productionFeeWallet(root, spec)).to.throw('identity differs')
    for (const field of ['KeySpec', 'KeyUsage', 'KeyState'] as const) {
      const original = keys[feeArn].metadata[field]
      keys[feeArn].metadata[field] = field === 'KeyState' ? 'Disabled' : 'SYMMETRIC_DEFAULT'
      expect(() => prepareFeeWalletKms(root, spec, runner())).to.throw(field === 'KeyState' ? 'not enabled' : 'ECC_SECG_P256K1')
      keys[feeArn].metadata[field] = original
    }
  })

  it('rejects a record prepared for another key reference', () => {
    prepareKeys()
    feeKms().keyId = 'alias/other-fee-wallet'
    expect(() => productionFeeWallet(root, spec)).to.throw('not prepared for this spec')
    expect(() => prepareFeeWalletKms(root, spec, runner())).to.throw('different intent')
  })

  it('writes [fee_signer_kms] and the pinned address, never a fee WIF reference, into the funded manifest', async () => {
    prepareKeys()
    const fee = productionFeeWallet(root, spec)
    fs.mkdirSync(path.join(root, '.scrollsdk/inputs'), {recursive: true})
    const sequencing = sequencingAddress(spec.bridge.cubesigner!.publicKey, productionSequencer(root, spec).publicKey, 'testnet')
    const transaction = new Transaction()
    transaction.addInput(Buffer.alloc(32, 1), 0)
    transaction.addOutput(Buffer.from(bitcore.Script.fromAddress(sequencing).toHex(), 'hex'), 42_069_000n)
    transaction.addOutput(Buffer.from(bitcore.Script.fromAddress(fee.address).toHex(), 'hex'), 100_000_000n)
    const txid = transaction.getId()
    fs.writeFileSync(path.join(root, '.scrollsdk/inputs/bridge-funding.json'), JSON.stringify({feeWallet: {txid, vout: 1}, sequencer: {txid, vout: 0}}))
    fs.writeFileSync(path.join(root, '.data/setup_defaults.toml'), toml.stringify({attestation_pubkeys: [new bitcore.PrivateKey().toPublicKey().toString()], attestation_threshold: 1, fee_wallet_target_amount: 100_000_000}))
    await prepareProductionWallets(root, spec, async (method: string, params: unknown[]) => {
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
    })
    const outputPath = path.join(root, '.data/output-withdrawal-processor.toml')
    const output = toml.parse(fs.readFileSync(outputPath, 'utf8')) as any
    expect(output.fee_signer_kms).to.deep.equal(fee.kms)
    expect(output.fee_signer_address).to.equal(fee.address)
    expect(output).not.to.have.property('fee_signer_key')
    expect(withdrawalFeeKms(output)).to.deep.equal(fee.kms)
    expect(fs.readFileSync(outputPath, 'utf8')).not.to.include('DOGECOIN_FEE_WALLET_KEY')

    const secretPath = path.join(root, '.data/withdrawal-processor-secret.env')
    fs.writeFileSync(secretPath, 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY=NONFUNCTIONAL_OLD_KEY\nKEEP=NONFUNCTIONAL\n')
    const command = Object.create(BridgeInit.prototype) as any
    command.jsonCtx = {info() {}}
    command.materializeWithdrawalProcessorSecrets({withdrawalProcessorSecretPath: secretPath, withdrawalProcessorTomlPath: outputPath})
    const secret = fs.readFileSync(secretPath, 'utf8')
    expect(secret).to.include('KEEP=NONFUNCTIONAL')
    expect(secret).not.to.include('DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY')
    expect(secret).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
  })

  it('omits the fee WIF from generated Secrets, env overrides and the ExternalSecret', () => {
    prepareKeys()
    const fee = productionFeeWallet(root, spec)
    const config = {...feeSignerConfig(fee), sequencer_signer_kms: productionSequencer(root, spec).kms}
    fs.writeFileSync(path.join(root, '.data/output-withdrawal-processor.toml'), toml.stringify(config as any))
    const command = Object.create(SetupGenSecrets.prototype) as any
    command.dogeConfig = {dogecoinClusterRpc: {password: 'NONFUNCTIONAL_PASSWORD', username: 'NONFUNCTIONAL_USER'}}
    const previous = process.cwd()
    try {
      process.chdir(root)
      const generated = command.generateEnvContent('withdrawal-processor', {})['withdrawal-processor-secret.env']
      expect(generated).to.include('DOGEOS_WITHDRAWAL_DOGECOIN_RPC_USER')
      expect(generated).not.to.include('DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY')
      expect(generated).not.to.include('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY')
    } finally {process.chdir(previous)}

    const values: any = {env: [{name: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY', value: 'NONFUNCTIONAL'}, {name: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KMS__KEY_ID', value: 'stale'}, {name: 'KEEP', value: 'yes'}], externalSecrets: {wp: {data: [{secretKey: 'DOGEOS_WITHDRAWAL_DOGECOIN_RPC_USER'}, {secretKey: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'}, {secretKey: 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY'}]}}}
    expect(reconcileWithdrawalSignerValues(values, config)).to.equal(true)
    expect(values.env).to.deep.equal([{name: 'KEEP', value: 'yes'}])
    expect(values.externalSecrets.wp.data).to.deep.equal([{secretKey: 'DOGEOS_WITHDRAWAL_DOGECOIN_RPC_USER'}])
    expect(reconcileWithdrawalSignerValues(values, config)).to.equal(false)

    const rendered = toml.parse(mergeWithdrawalManagedDeploymentBlock('fee_signer_key="NONFUNCTIONAL"\n', {fee_signer_address: fee.address, fee_signer_kms: fee.kms!}, {deletePaths: [['fee_signer_key']]})) as any
    expect(rendered.fee_signer_kms).to.deep.equal(fee.kms)
    expect(rendered).not.to.have.property('fee_signer_key')
  })

  it('validates the native fee KMS block like Core does', () => {
    prepareKeys()
    const fee = productionFeeWallet(root, spec)
    const sequencer = productionSequencer(root, spec).kms!
    expect(withdrawalFeeKms({fee_signer_key: 'NONFUNCTIONAL'})).to.equal(undefined)
    expect(() => withdrawalFeeKms({fee_signer_address: fee.address, fee_signer_key: 'NONFUNCTIONAL', fee_signer_kms: fee.kms})).to.throw('mutually exclusive')
    expect(() => withdrawalFeeKms({fee_signer_kms: fee.kms})).to.throw('fee_signer_address')
    expect(() => withdrawalFeeKms({fee_signer_address: fee.address, fee_signer_kms: {...fee.kms, expected_pubkey: '02'}})).to.throw('compressed public key')
    expect(() => withdrawalFeeKms({fee_signer_address: fee.address, fee_signer_kms: sequencer, sequencer_signer_kms: sequencer})).to.throw('must differ')
    // A local fee key keeps its WIF Secret.
    const local: any = {externalSecrets: {wp: {data: [{secretKey: 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'}]}}}
    expect(reconcileWithdrawalSignerValues(local, {fee_signer_key: '$ENV:DOGECOIN_FEE_WALLET_KEY'})).to.equal(false)
  })
})
