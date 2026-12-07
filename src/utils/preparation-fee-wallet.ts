import bitcore from 'bitcore-lib-doge'
import fs from 'node:fs'

import type {DeploymentSpec} from '../types/deployment-spec.js'

import {deriveCompressedSecp256k1PublicKeyFromSpkiDer} from './attestation-kms.js'
import {AwsCliRunner} from './aws-cli.js'
import {readAwsResource} from './aws-resource-reader.js'
import {helperFeeWalletWif, usesManagedHelper} from './preparation-helper-identity.js'
import {AwaitingInput, digest, localPath, writeJson} from './preparation-io.js'

export const FEE_WALLET_KEY_ENV = 'DOGECOIN_FEE_WALLET_KEY'
const FEE_WALLET_RECORD = '.data/bridge-fee-wallet.json'
const FEE_WALLET_KMS_RECORD = '.data/bridge-fee-wallet-kms.json'

/** Native withdrawal-processor `[fee_signer_kms]` block. */
export type FeeWalletKms = {
  expected_pubkey: string
  key_id: string
  region: string
}

export interface FeeWalletIdentity {
  address: string
  /** Present when the fee key is held in AWS KMS instead of a local WIF. */
  kms?: FeeWalletKms
  publicKey: string
}

interface FeeWalletKmsRecord {
  intentHash: string
  keyArn: string
  publicKey: string
  region: string
  schema: 'dogeos/bridge-fee-wallet-kms/v1'
}

function dogecoinNetwork(network: DeploymentSpec['dogecoin']['network']) {
  return network === 'mainnet' ? bitcore.Networks.livenet : network === 'testnet' ? bitcore.Networks.testnet : bitcore.Networks.regtest
}

export function feeWalletKmsIntent(spec: DeploymentSpec): NonNullable<NonNullable<NonNullable<DeploymentSpec['preparation']>['bridge']['production']>['feeWalletKms']> | undefined {
  return spec.preparation?.bridge.mode === 'production' ? spec.preparation.bridge.production?.feeWalletKms : undefined
}

export const feeWalletKmsIntentHash = (spec: DeploymentSpec) => {
  const intent = feeWalletKmsIntent(spec)!
  return digest(JSON.stringify({aws: {accountId: spec.infrastructure.aws?.accountId, region: spec.infrastructure.aws?.region}, keyId: intent.keyId, name: spec.metadata.name, region: intent.region}))
}

/** The fee wallet identity is immutable once prepared: funds may already sit at its address. */
function pinFeeWallet(root: string, spec: DeploymentSpec, identity: FeeWalletIdentity, replaceHint: string): void {
  const {network} = spec.dogecoin
  const file = localPath(root, FEE_WALLET_RECORD)
  const record = {address: identity.address, network, publicKey: identity.publicKey, schema: 'dogeos/bridge-fee-wallet/v1'}
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (saved.schema !== record.schema || saved.network !== network || saved.publicKey !== record.publicKey || saved.address !== record.address) throw new Error(`Fee-wallet identity differs from the prepared deployment; ${replaceHint}. Do not replace a funded wallet on resume.`)
  } else writeJson(file, record)
}

function readPreparedFeeWalletKms(root: string, spec: DeploymentSpec): FeeWalletKmsRecord {
  const file = localPath(root, FEE_WALLET_KMS_RECORD)
  if (!fs.existsSync(file)) throw new Error('Fee-wallet KMS identity is not prepared; run setup aws')
  const record = JSON.parse(fs.readFileSync(file, 'utf8')) as FeeWalletKmsRecord
  if (record.schema !== 'dogeos/bridge-fee-wallet-kms/v1' || !record.keyArn || !record.region || !/^(02|03)[\da-f]{64}$/.test(record.publicKey)) throw new Error('Fee-wallet KMS record is incomplete')
  if (record.intentHash !== feeWalletKmsIntentHash(spec)) throw new Error('Fee-wallet KMS identity is not prepared for this spec')
  return record
}

/** Derive public funding identity locally; never copy WIF into workflow records. */
export function productionFeeWallet(root: string, spec: DeploymentSpec): FeeWalletIdentity {
  const selectedNetwork = dogecoinNetwork(spec.dogecoin.network)
  if (feeWalletKmsIntent(spec)) {
    if (process.env[FEE_WALLET_KEY_ENV]) throw new Error(`preparation.bridge.production.feeWalletKms replaces ${FEE_WALLET_KEY_ENV}; remove it from the private deployment.env`)
    const record = readPreparedFeeWalletKms(root, spec)
    const key = bitcore.PublicKey.fromString(record.publicKey)
    const identity = {address: key.toAddress(selectedNetwork).toString(), kms: {expected_pubkey: record.publicKey, key_id: record.keyArn, region: record.region}, publicKey: record.publicKey}
    pinFeeWallet(root, spec, identity, 'restore the original preparation.bridge.production.feeWalletKms key')
    return identity
  }

  const value = process.env[FEE_WALLET_KEY_ENV] || (usesManagedHelper(spec) ? helperFeeWalletWif(root, spec) : undefined)
  const {network} = spec.dogecoin
  let publicKey: string
  let address: string
  try {
    if (!value) throw new Error('Missing key')
    const key = bitcore.PrivateKey.fromWIF(value)
    publicKey = key.toPublicKey().toString()
    if (!/^(02|03)[\da-f]{64}$/.test(publicKey) || new bitcore.PrivateKey(key.toString(), selectedNetwork).toWIF() !== value) throw new Error('Invalid key network or compression')
    address = key.toPublicKey().toAddress(selectedNetwork).toString()
  } catch {
    throw new AwaitingInput({message: `Set ${FEE_WALLET_KEY_ENV} in the private deployment.env to a valid compressed ${network} Dogecoin WIF, or select an existing AWS KMS key with preparation.bridge.production.feeWalletKms, then rerun the same preparation command. Its public key and funding address are derived automatically.`})
  }

  const identity = {address, publicKey}
  pinFeeWallet(root, spec, identity, `restore its original ${FEE_WALLET_KEY_ENV}`)
  return identity
}

/**
 * Read the external fee-wallet KMS key and pin its ARN and public key. Read-only: the key and the
 * withdrawal-processor role's kms:Sign / kms:GetPublicKey grant belong to the infrastructure templates.
 */
export function prepareFeeWalletKms(root: string, spec: DeploymentSpec, runner?: AwsCliRunner): void {
  const intent = feeWalletKmsIntent(spec)
  if (intent?.action !== 'reuse' || !intent.keyId) throw new Error('Prepare the fee-wallet KMS key externally and select reuse with keyId')
  const aws = runner ?? new AwsCliRunner(intent.awsProfile)
  const region = intent.region ?? spec.infrastructure.aws!.region
  const file = localPath(root, FEE_WALLET_KMS_RECORD)
  const saved: FeeWalletKmsRecord | undefined = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined
  if (saved && (saved.schema !== 'dogeos/bridge-fee-wallet-kms/v1' || saved.intentHash !== feeWalletKmsIntentHash(spec))) throw new Error('Existing fee-wallet KMS record belongs to a different intent; do not replace a funded wallet')
  const metadata = readAwsResource(aws, ['kms', 'describe-key', '--key-id', intent.keyId], region).KeyMetadata
  if (!metadata?.Arn) throw new Error('KMS metadata is missing its ARN')
  if (metadata.KeySpec !== 'ECC_SECG_P256K1' || metadata.KeyUsage !== 'SIGN_VERIFY') throw new Error('The fee-wallet KMS key must be an ECC_SECG_P256K1 SIGN_VERIFY key')
  if (metadata.KeyState !== undefined && metadata.KeyState !== 'Enabled') throw new Error('The fee-wallet KMS key is not enabled')
  const key = readAwsResource(aws, ['kms', 'get-public-key', '--key-id', metadata.Arn], region)
  const publicKey = deriveCompressedSecp256k1PublicKeyFromSpkiDer(key.PublicKey)
  bitcore.PublicKey.fromString(publicKey)
  if (saved && (saved.keyArn !== metadata.Arn || saved.publicKey !== publicKey)) throw new Error('Fee-wallet KMS public identity changed')
  writeJson(file, {intentHash: feeWalletKmsIntentHash(spec), keyArn: metadata.Arn, publicKey, region, schema: 'dogeos/bridge-fee-wallet-kms/v1'})
}

/** Native fee signer fields for output-withdrawal-processor.toml; exactly one backend. */
export function feeSignerConfig(fee: FeeWalletIdentity): {fee_signer_address?: string; fee_signer_key?: string; fee_signer_kms?: FeeWalletKms} {
  return fee.kms ? {fee_signer_address: fee.address, fee_signer_kms: fee.kms} : {fee_signer_key: `$ENV:${FEE_WALLET_KEY_ENV}`}
}
