import {awsWorkloadIdentity} from './aws-workload-identity.js'
import {validateBootnodePublicP2p} from './bootnode-public-p2p.js'
import {validateBridgeHistory} from './bridge-history.js'
import {isCubesignerPolicyIdentifier} from './cubesigner-policy-name.js'
import {RUNTIME_SESSION_LIFETIME_RANGE, isRuntimeSessionLifetime} from './cubesigner-session-format.js'
import {validateExistingAlb} from './existing-alb.js'
import {existingNlbEntries} from './existing-nlb.js'
import {defaultEthereumExplorer, frontendExplorerUrlProblem} from './frontend-explorer-urls.js'
import {isDogecoinMainnet, mainnetProofPostureProblem} from './mainnet-proof-posture.js'
import {validateMonitoring} from './monitoring-slack.js'
import {validateNetworkPolicyIntent} from './network-policy-preflight.js'
import {specDstackController} from './spec-kubernetes-target.js'
/**
 * DeploymentSpec Generator
 *
 * Generates config.toml, doge-config.toml, setup_defaults.toml,
 * protocol_seed.toml, and
 * other configuration files from a DeploymentSpec.
 */

import * as toml from '@iarna/toml'
import { Wallet } from 'ethers'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type {
  AccountsConfig,
  DeploymentSpec,
  FrontendSubdomains,
  ValidationError,
  ValidationResult,
  ValidationWarning
} from '../types/deployment-spec.js'

import {
  DEFAULT_WALLET_CONNECT_PROJECT_ID,
  L1_INTERFACE_RPC_ENDPOINT,
  L1_INTERFACE_RPC_WEBSOCKET_ENDPOINT,
  L2_RPC_ENDPOINT,
} from '../config/constants.js'
import {GENESIS_PREDEPLOYS, KEY_ROTATION_MIN_GRACE_BLOCKS, L2_BASE_FEE_OVERHEAD_WEI, L2_GENESIS_GAS_LIMIT, PROTOCOL_VERSION} from '../constants/deployment.js'
import {assertSeparateDaProofBuckets} from './artifact-bucket-validation.js'
import {GENESIS_SEQUENCER_AMOUNT_SATS, coreHelperNetwork} from './bridge-constants.js'
import {assertDeploymentSpecFields, validateDeploymentSpecFields} from './deployment-spec-fields.js'
import {validateDstackControllerConfig} from './dstack-controller-values.js'
import {ETHEREUM_DA_RUNTIME_FIELDS, RETIRED_CUTOVER_STATE_ROOT_MESSAGE, ethereumDaMainnetPolicyErrors, resolveEthereumDaSubmitterPolicy, validateEthereumDaFeeSpikeTiers} from './ethereum-da-runtime.js'
import {feeVaultRecipientHash} from './fee-vault-recipient.js'
import {parseRecoverySlotHash, recoveryCommitmentProblems} from './recovery-slots.js'
import {stripRetiredServiceConfig} from './retired-services.js'
import {DOGECOIN_MAINNET_BLOB_ARCHIVE_REQUIRED, buildS3PublicBaseUrl, s3ArchivePublicBaseUrlFindings} from './s3-archive.js'
import { normalizeCompressedSecp256k1PublicKey } from './secp256k1-public-key.js'
import { MANAGED_SIGNER_ROLES, buildLocalSignerConfig } from './signer-roles.js'
import {resolveSpecAttestationSigners} from './spec-attestation-signers.js'
import {resolveSpecIdentities} from './spec-identities.js'
import {resolveSpecProofStorage} from './spec-proof-storage.js'
import {specAwsSecretPrefix, specAwsSecretRegion} from './spec-secret-prefix.js'

const ETHEREUM_DA_DEFAULTS = {
  devnet: {
    beaconRpcUrl: 'http://l1-devnet-lighthouse:5052',
    chainId: 32_382,
    submitterRpcUrl: 'http://l1-devnet:8545',
  },
  mainnet: {
    beaconRpcUrl: 'https://ethereum-beacon-api.publicnode.com',
    chainId: 1,
    submitterRpcUrl: 'https://eth.drpc.org',
  },
  sepolia: {
    beaconRpcUrl: 'https://ethereum-sepolia-beacon-api.publicnode.com',
    chainId: 11_155_111,
    submitterRpcUrl: 'https://gateway.tenderly.co/public/sepolia',
  },
} as const

/** The WP schema changes with Core releases, so callers must select its version. */
export function requireWithdrawalProcessorImageTag(spec: DeploymentSpec): string {
  const tag = spec.images?.services?.withdrawalProcessor?.tag
  if (typeof tag !== 'string' || tag.trim() === '') {
    throw new Error('images.services.withdrawalProcessor.tag must explicitly select a WP image compatible with [transitions]')
  }

  return tag
}

/**
 * Load and parse a DeploymentSpec from a YAML file
 */
export function loadDeploymentSpec(filePath: string): DeploymentSpec {
  const content = fs.readFileSync(filePath, 'utf8')
  const spec = yaml.load(content) as DeploymentSpec

  assertDeploymentSpecFields(stripRetiredServiceConfig(spec))
  if (!spec.version) {
    throw new Error('DeploymentSpec must have a version field')
  }

  return normalizeDeploymentSpec(spec)
}

/**
 * Resolve inline environment variable references within a string.
 * Unlike resolveEnvValue() in non-interactive.ts (which requires the entire
 * value to be a $ENV:VAR reference), this function supports multiple inline
 * references within a single string.
 *
 * Note: Variable names match word characters (a-z, A-Z, 0-9, _), so use a
 * non-word delimiter after the variable name. Examples:
 * - "prefix-$ENV:VAR-suffix" → works (hyphen is non-word)
 * - "prefix/$ENV:VAR/suffix" → works (slash is non-word)
 * - "prefix_$ENV:VAR_suffix" → VAR_suffix is captured (underscore is word char)
 *
 * @throws {Error} if any referenced environment variable is not set
 */
export function resolveInlineEnvRefs(value: string): string {
  if (typeof value !== 'string') return value

  const envPattern = /\$ENV:(\w+)/g
  return value.replaceAll(envPattern, (_match, varName) => {
    const envValue = process.env[varName]
    if (envValue === undefined) {
      throw new Error(`Environment variable ${varName} is not set`)
    }

    return envValue
  })
}

/**
 * Check if a value contains an environment variable reference.
 * Matches $ENV: followed by word characters (alphanumeric plus underscore).
 */
export function hasEnvRef(value: string): boolean {
  if (typeof value !== 'string') return false
  return /\$ENV:\w+/.test(value)
}

export function resolveEnvRefsDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return hasEnvRef(value) ? resolveInlineEnvRefs(value) : value
  }

  if (Array.isArray(value)) {
    return value.map(item => resolveEnvRefsDeep(item))
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveEnvRefsDeep(item)])
    )
  }

  return value
}

/** Resolve identity inputs while retaining private endpoint references in frozen intent. */
export function resolveDeploymentSpecEnvRefs(spec: DeploymentSpec): DeploymentSpec {
  const resolved = normalizeDeploymentSpec(resolveEnvRefsDeep(spec) as DeploymentSpec)
  // Provider URLs are resolved only for local RPC calls or private Secret export.
  for (const field of ['l1RpcUrl', 'beaconRpcUrl'] as const) {
    const value = spec.ethereumDa?.[field]
    if (value?.includes('$ENV:') && resolved.ethereumDa) resolved.ethereumDa[field] = value
  }

  if (spec.feeOracle?.ethereumRpcUrl?.includes('$ENV:') && resolved.feeOracle) resolved.feeOracle.ethereumRpcUrl = spec.feeOracle.ethereumRpcUrl
  if (spec.database?.admin?.password?.includes('$ENV:') && resolved.database.admin) resolved.database.admin.password = spec.database.admin.password
  return resolved
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

const DEFAULT_FRONTEND_SUBDOMAINS = {
  blockscout: 'blockscout',
  dogecoin: 'dogecoin',
  frontend: 'portal',
  grafana: 'grafana',
  proofCoordinator: 'proof-coordinator',
  rpcGateway: 'rpc',
  rpcGatewayWs: 'ws-rpc',
  tso: 'tso',
} as const

type FrontendHosts = DeploymentSpec['frontend']['hosts']
type FrontendHostKey = keyof FrontendHosts
type FrontendExternalUrls = DeploymentSpec['frontend']['externalUrls']
type PrivateKeyAccountKey =
  | 'deployer'
  | 'l1CommitSender'
  | 'l2GasOracleSender'

const PRIVATE_KEY_ACCOUNT_KEYS = [
  'deployer',
  'l1CommitSender',
  'l2GasOracleSender',
] as const satisfies readonly PrivateKeyAccountKey[]

const EXACT_ENV_REF_PATTERN = /^\$ENV:(\w+)$/

function buildHost(baseDomain: string, subdomainOrHost: string | undefined): string {
  if (!subdomainOrHost || subdomainOrHost === '@') return baseDomain
  if (subdomainOrHost.includes('.') || subdomainOrHost.includes(':')) return subdomainOrHost
  return `${subdomainOrHost}.${baseDomain}`
}

function inferFrontendProtocol(frontend: Partial<DeploymentSpec['frontend']>, baseDomain: string): 'http' | 'https' {
  if (frontend.protocol === 'http' || frontend.protocol === 'https') {
    return frontend.protocol
  }

  const externalUrls = frontend.externalUrls || {}
  for (const value of Object.values(externalUrls)) {
    if (typeof value === 'string' && value.startsWith('http://')) return 'http'
    if (typeof value === 'string' && value.startsWith('https://')) return 'https'
  }

  return baseDomain === 'localhost' || baseDomain.endsWith('.localhost') ? 'http' : 'https'
}

function publicUrl(protocol: 'http' | 'https', host: string, suffix = ''): string {
  return `${protocol}://${host}${suffix}`
}

function normalizePrivateKeyForWallet(privateKey: string): string {
  const trimmed = privateKey.trim()
  return /^[\dA-Fa-f]{64}$/.test(trimmed) ? `0x${trimmed}` : trimmed
}

function privateKeyForAddressDerivation(privateKey: string | undefined): string | undefined {
  if (!privateKey) return undefined

  const exactEnvRef = privateKey.match(EXACT_ENV_REF_PATTERN)
  if (exactEnvRef) {
    const envValue = process.env[exactEnvRef[1]]
    return envValue && envValue.trim() !== '' ? envValue : undefined
  }

  if (hasEnvRef(privateKey)) return undefined
  return privateKey
}

function addressForValidation(address: string | undefined): string | undefined {
  if (!address) return undefined

  const exactEnvRef = address.match(EXACT_ENV_REF_PATTERN)
  if (exactEnvRef) {
    const envValue = process.env[exactEnvRef[1]]
    return envValue && envValue.trim() !== '' ? envValue : undefined
  }

  if (hasEnvRef(address)) return undefined
  return address
}

function deriveAddressFromPrivateKey(privateKey: string | undefined): { address?: string; error?: string } {
  const resolvedPrivateKey = privateKeyForAddressDerivation(privateKey)
  if (!resolvedPrivateKey) return {}

  try {
    return { address: new Wallet(normalizePrivateKeyForWallet(resolvedPrivateKey)).address }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function normalizeAccounts(accounts: AccountsConfig | undefined): AccountsConfig | undefined {
  if (!accounts) return accounts

  const normalized = { ...accounts }

  for (const key of PRIVATE_KEY_ACCOUNT_KEYS) {
    const account = accounts[key]
    if (!account?.privateKey) continue

    const derived = deriveAddressFromPrivateKey(account.privateKey)
    normalized[key] = {
      ...account,
      ...(derived.address ? { address: derived.address } : {}),
    }
  }

  return normalized
}

function optionalAccountAddress(spec: DeploymentSpec, key: PrivateKeyAccountKey): string {
  return spec.accounts[key]?.address || ''
}

function optionalAccountPrivateKey(spec: DeploymentSpec, key: PrivateKeyAccountKey): string {
  return spec.accounts[key]?.privateKey || ''
}

export function getDogecoinIndexerStartHeight(spec: DeploymentSpec): number {
  return spec.dogecoin.indexerStartHeight ?? 0
}

export function getL1GenesisBlock(spec: DeploymentSpec): number {
  return spec.dogecoin.l1GenesisBlock ?? Math.max(0, getDogecoinIndexerStartHeight(spec) + 1)
}

export function getBridgeFeeRateSatsPerKvb(spec: DeploymentSpec): number {
  return spec.bridge.feeRateSatsPerKvb ?? spec.bridge.feeRateSatPerKvb ?? 0
}

function getBridgeTargetAmountsSats(spec: DeploymentSpec): { bridge: number; feeWallet: number; sequencer: number } {
  return spec.bridge.targetAmountsSats ?? spec.bridge.targetAmounts ?? {
    bridge: 0,
    feeWallet: 0,
    sequencer: 0,
  }
}

/** The contracts template default; it also matches the 1 DOGE protocol minimum deposit. */
const DEFAULT_DEPOSIT_FEE_SATS = '100000000'

/** 1 DOGE in L2 wei; matches the contracts template default (dogeos-core#1821). */
const DEFAULT_WITHDRAWAL_FEE_WEI = '1000000000000000000'

function getBridgeFees(spec: DeploymentSpec): { depositFeeWei: string; minWithdrawalAmountWei: string; withdrawalFeeWei: string } {
  const {fees} = spec.bridge
  // The legacy deposit field was copied directly into contracts.DEPOSIT_FEE (wei).
  // Satoshi amounts, including the 1 DOGE default, need conversion to L2's 18 decimals.
  const legacyWei = fees.depositFeeSats === undefined && fees.deposit !== undefined
  const deposit = fees.depositFeeSats ?? fees.deposit ?? DEFAULT_DEPOSIT_FEE_SATS
  if (typeof deposit !== 'string' || !/^\d+$/.test(deposit)) {
    throw new Error('bridge.fees deposit must be a nonnegative decimal integer string')
  }

  const depositFeeWei = BigInt(deposit) * (legacyWei ? 1n : 10_000_000_000n)
  if (depositFeeWei >= 2n ** 256n) {
    throw new Error('bridge.fees deposit exceeds uint256 after conversion to wei')
  }

  return {
    depositFeeWei: depositFeeWei.toString(),
    minWithdrawalAmountWei: fees.minWithdrawalAmountWei ?? fees.minWithdrawalAmount ?? '0',
    withdrawalFeeWei: fees.withdrawalFeeWei ?? fees.withdrawal ?? DEFAULT_WITHDRAWAL_FEE_WEI,
  }
}

function getGenesisValues(spec: DeploymentSpec): { baseFeePerGasWei: number; deployerInitialBalanceWei: string; maxEthSupplyWei: string } {
  return {
    baseFeePerGasWei: spec.genesis.baseFeePerGasWei ?? spec.genesis.baseFeePerGas ?? 0,
    deployerInitialBalanceWei: spec.genesis.deployerInitialBalanceWei ?? spec.genesis.deployerInitialBalance ?? '0',
    maxEthSupplyWei: spec.genesis.maxEthSupplyWei ?? spec.genesis.maxEthSupply ?? '0',
  }
}

/**
 * The genesis deployer allocation in Dogecoin satoshis (1 sat = 10^10 wei), rounded up.
 * The Bridge funding output backs the L2 DOGE minted at genesis, so it must cover this.
 */
export function deployerAllocationSats(spec: DeploymentSpec): number | undefined {
  const wei = spec.genesis?.deployerInitialBalanceWei ?? spec.genesis?.deployerInitialBalance ?? '0'
  if (typeof wei !== 'string' || !/^\d+$/.test(wei)) return undefined
  const sats = (BigInt(wei) + 9_999_999_999n) / 10_000_000_000n
  return sats <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sats) : undefined
}

function getDogecoinExternalRpc(spec: DeploymentSpec): NonNullable<DeploymentSpec['dogecoin']['externalRpc']> {
  return spec.dogecoin.externalRpc ?? {
    password: spec.dogecoin.rpc?.password ?? '',
    url: spec.dogecoin.rpc?.url ?? '',
    username: spec.dogecoin.rpc?.username ?? '',
  }
}

function getDogecoinClusterRpc(spec: DeploymentSpec): NonNullable<DeploymentSpec['dogecoin']['clusterRpc']> {
  return spec.dogecoin.clusterRpc ?? {
    password: spec.dogecoin.rpc?.password ?? '',
    username: spec.dogecoin.rpc?.username ?? '',
  }
}

const DEFAULT_L1_FEE_VAULT_ADDR = '0x0000000000000000000000000000000000000001'

function resolveL1FeeVaultAddress(value?: string): string {
  if (value === undefined) return DEFAULT_L1_FEE_VAULT_ADDR
  if (typeof value !== 'string' || !/^0x[\dA-Fa-f]{40}$/.test(value) || /^0x0{40}$/i.test(value)) {
    throw new Error('contracts.l1FeeVaultAddress must be a nonzero 20-byte hexadecimal address')
  }

  return value
}

const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000'
const PLACEHOLDER_L1_SCROLL_MESSENGER_ADDRESS = '0x0000000000000000000000000000000000000001'
const PLACEHOLDER_L2_MESSENGER_ADDRESS = '0x0000000000000000000000000000000000000002'
const PLACEHOLDER_MOAT_ADDRESS = '0x0000000000000000000000000000000000000003'

function getDbPassword(spec: DeploymentSpec, key: keyof NonNullable<DeploymentSpec['database']['credentials']>): string {
  return spec.database.credentials?.[key] || ''
}

export function resolveDogecoinChainId(network: DeploymentSpec['dogecoin']['network']): number {
  switch (network) {
    case 'mainnet': {
      return 1
    }

    case 'testnet': {
      return 111_111
    }

    case 'regtest': {
      return 5_555_555
    }

    default: {
      throw new Error('dogecoin.network must be mainnet, testnet or regtest')
    }
  }
}

function assertGeneratedDataNetworkConsistency(configs: GeneratedConfigs): void {
  const dogeConfig = toml.parse(configs['doge-config.toml']) as toml.JsonMap
  const setupDefaults = toml.parse(configs['setup_defaults.toml']) as toml.JsonMap
  const protocolSeed = toml.parse(configs['protocol_seed.toml']) as toml.JsonMap

  const dogeNetwork = dogeConfig.network
  const setupNetwork = setupDefaults.network
  if (coreHelperNetwork(String(dogeNetwork)) !== setupNetwork) {
    throw new Error(
      `.data network mismatch: doge-config.toml network=${String(dogeNetwork)} but setup_defaults.toml network=${String(setupNetwork)}`
    )
  }

  if (dogeNetwork !== 'mainnet' && dogeNetwork !== 'testnet' && dogeNetwork !== 'regtest') {
    throw new Error(`.data network mismatch: unsupported doge-config.toml network=${String(dogeNetwork)}`)
  }

  const expectedDogecoinChainId = resolveDogecoinChainId(dogeNetwork as DeploymentSpec['dogecoin']['network'])
  const protocol = protocolSeed.protocol as toml.JsonMap | undefined
  const actualDogecoinChainId = protocol?.dogecoin_chain_id
  if (actualDogecoinChainId !== expectedDogecoinChainId) {
    throw new Error(
      `.data network mismatch: ${dogeNetwork} requires protocol_seed.toml dogecoin_chain_id=${expectedDogecoinChainId}, got ${String(actualDogecoinChainId)}`
    )
  }
}

function getEthereumDaChain(rawSpec: DeploymentSpec): keyof typeof ETHEREUM_DA_DEFAULTS {
  // Controller-only specs reach normalization without metadata.
  return rawSpec.ethereumDa?.chain || (rawSpec.metadata?.environment === 'mainnet' ? 'mainnet' : 'sepolia')
}

function getEthereumDaChainId(rawSpec: DeploymentSpec): number {
  const ethereumDaChain = getEthereumDaChain(rawSpec)
  return rawSpec.ethereumDa?.chainId || ETHEREUM_DA_DEFAULTS[ethereumDaChain].chainId
}

/**
 * Fill fields that are mechanically derived from higher-level DeploymentSpec
 * intent. Explicit non-account values win, so existing fully-expanded specs keep
 * working. Account addresses are derived from resolvable private keys because
 * the private key is the source of truth for those public addresses.
 */
export function normalizeDeploymentSpec(spec: DeploymentSpec): DeploymentSpec {
  spec = stripRetiredServiceConfig(spec)
  assertDeploymentSpecFields(spec)
  resolveSpecIdentities(spec)
  const dstackController = specDstackController(spec)
  const frontend = (spec.frontend ?? {}) as Partial<DeploymentSpec['frontend']>
  const accounts = normalizeAccounts(spec.accounts)
  const baseDomain = frontend.baseDomain || spec.metadata?.name || 'localhost'
  const protocol = inferFrontendProtocol(frontend, baseDomain)
  const existingHosts = (frontend.hosts || {}) as Partial<FrontendHosts>
  const subdomains = {
    ...DEFAULT_FRONTEND_SUBDOMAINS,
    ...frontend.subdomains,
  } as Partial<Record<FrontendHostKey, string>>
  const shouldDeriveOptionalHosts = !frontend.hosts

  const hostFor = (key: FrontendHostKey): string =>
    existingHosts[key] || buildHost(baseDomain, subdomains[key])

  const optionalHostFor = (key: FrontendHostKey): string | undefined => {
    if (existingHosts[key]) return existingHosts[key]
    if ((frontend.subdomains as FrontendSubdomains | undefined)?.[key] || shouldDeriveOptionalHosts) {
      return buildHost(baseDomain, subdomains[key])
    }

    return undefined
  }

  const hosts: FrontendHosts = {
    blockscout: hostFor('blockscout'),
    frontend: hostFor('frontend'),
    grafana: hostFor('grafana'),
    proofCoordinator: hostFor('proofCoordinator'),
    rpcGateway: hostFor('rpcGateway'),
    tso: hostFor('tso'),
  }

  for (const key of [
    'celestia',
    'dogecoin',
    'l1Devnet',
    'rpcGatewayWs',
  ] as FrontendHostKey[]) {
    const host = optionalHostFor(key)
    if (host) {
      hosts[key] = host
    }
  }

  const existingExternalUrls = (frontend.externalUrls || {}) as Partial<FrontendExternalUrls>
  const externalUrls = {
    // An explicit empty explorer is meaningful: a shadowfork's transactions are invisible to public explorers.
    ethExplorer: existingExternalUrls.ethExplorer ?? defaultEthereumExplorer(getEthereumDaChain(spec)),
    grafana: existingExternalUrls.grafana || publicUrl(protocol, hosts.grafana),
    l1Explorer: existingExternalUrls.l1Explorer ?? (spec.dogecoin?.network === 'regtest' ? '' : `https://sochain.com/${spec.dogecoin?.network === 'mainnet' ? 'doge' : 'dogetest'}`),
    l1Rpc: existingExternalUrls.l1Rpc || publicUrl(protocol, hosts.rpcGateway),
    l2Explorer: existingExternalUrls.l2Explorer || publicUrl(protocol, hosts.blockscout),
    l2Rpc: existingExternalUrls.l2Rpc || publicUrl(protocol, hosts.rpcGateway),
  }

  const verification = spec.contracts?.verification
    ? {
      ...spec.contracts.verification,
      l1ExplorerUri: spec.contracts.verification.l1ExplorerUri || externalUrls.l1Explorer,
      l2ExplorerUri: spec.contracts.verification.l2ExplorerUri || externalUrls.l2Explorer,
    }
    : undefined

  return {
    ...spec,
    ...(spec.proofArtifacts?.s3 ? {proofArtifacts: {s3: {
      ...spec.proofArtifacts.s3,
      region: spec.proofArtifacts.s3.region ?? spec.infrastructure?.aws?.region,
    }}} : {}),
    ...(accounts ? { accounts } : {}),
    ...(spec.proofTopology ? {proofTopology: {
      ...spec.proofTopology,
      deployment: {
        ...spec.proofTopology.deployment,
        proverPublicUrl: spec.proofTopology.deployment?.proverPublicUrl ?? publicUrl(protocol, hosts.proofCoordinator!),
      },
    }} : {}),
    ...(dstackController ? {dstackController} : {}),
    ...(spec.dstackController?.enabled !== false && spec.dstackController?.ingress?.enabled === true
      && spec.dstackController.ingress.hosts === undefined ? {dstackController: {
        ...dstackController,
        ingress: {...spec.dstackController.ingress, hosts: [buildHost(baseDomain, 'dstack')]},
      }} : {}),
    contracts: {
      ...spec.contracts,
      ...(verification ? { verification } : {}),
    },
    frontend: {
      ...spec.frontend,
      baseDomain,
      externalUrls,
      hosts,
      protocol,
    },
  }
}

/**
 * Validate a DeploymentSpec
 */
export function validateDeploymentSpec(rawSpec: DeploymentSpec): ValidationResult {
  const fieldErrors = validateDeploymentSpecFields(stripRetiredServiceConfig(rawSpec))
  if (fieldErrors.length > 0) return {errors: fieldErrors, valid: false, warnings: []}
  try { resolveSpecIdentities(rawSpec) } catch (error) {
    return {errors: [{code: 'E017_INVALID_IDENTITY_INTENT', message: error instanceof Error ? error.message : 'Invalid identity intent', path: 'identities'}], valid: false, warnings: []}
  }

  const spec = normalizeDeploymentSpec(rawSpec)
  const errors: ValidationError[] = []
  try {validateNetworkPolicyIntent(spec)} catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: 'infrastructure.networkPolicy'})}
  try {validateExistingAlb(spec)} catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: 'infrastructure.aws.alb'})}
  try {
    if (spec.infrastructure) existingNlbEntries(spec)
    else validateBootnodePublicP2p(spec.bootnodePublicP2p, [], 'aws')
  } catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: 'bootnodePublicP2p'})}

  errors.push(...ethereumDaMainnetPolicyErrors(getEthereumDaChain(spec), spec.ethereumDa, spec.ethereumDa?.publish?.maxPendingBlobTxs)
    .map(error => ({...error, code: 'E012_INVALID_ETHEREUM_DA_CONFIG'})))

  const warnings: ValidationWarning[] = []
  try {specAwsSecretPrefix(spec)} catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: 'preparation.secretUpload.awsPrefix'})}
  try {validateMonitoring(spec.monitoring)} catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: (error as Error).message.split(' ')[0]})}
  for (const key of ['ethExplorer', 'l1Explorer'] as const) {
    const path = `frontend.externalUrls.${key}`
    const message = frontendExplorerUrlProblem(path, spec.frontend?.externalUrls?.[key])
    if (message) errors.push({code: 'E601_INVALID_VALUE', message, path})
  }


  try {resolveSpecAttestationSigners(spec)} catch (error) {
    errors.push({code: 'E601_INVALID_VALUE', message: error instanceof Error ? error.message : 'Invalid attestation signer identities', path: 'bridge.attestation.signers'})
  }

  try {
    assertSeparateDaProofBuckets({ethereumDa: spec.ethereumDa, proofArtifacts: spec.proofArtifacts}, resolveInlineEnvRefs)
  } catch (error) {
    errors.push({code: 'E012_INVALID_ETHEREUM_DA_CONFIG', message: error instanceof Error ? error.message : 'Invalid artifact bucket configuration', path: 'ethereumDa.blobArchive.s3.bucket'})
  }

  const attestation = spec.bridge?.attestation
  if (!Number.isSafeInteger(attestation?.threshold) || attestation.threshold < 1 || attestation.threshold > (attestation.signers?.length ?? 0)) {
    errors.push({code: 'E005_INVALID_THRESHOLD', message: 'Attestation threshold must be between 1 and the signer count', path: 'bridge.attestation.threshold'})
  }

  if (spec.genesis?.gasLimit !== undefined && (!Number.isSafeInteger(spec.genesis.gasLimit) || spec.genesis.gasLimit < 5000)) {
    errors.push({code: 'E015_INVALID_ROLLUP_CONFIG', message: 'genesis.gasLimit must be a safe integer of at least 5000', path: 'genesis.gasLimit'})
  }

  const overhead = spec.contracts?.l2BaseFeeOverheadWei
  if (overhead !== undefined && (typeof overhead !== 'string' || !/^\d+$/.test(overhead) || BigInt(overhead) >= 2n ** 256n)) {
    errors.push({code: 'E015_INVALID_ROLLUP_CONFIG', message: 'contracts.l2BaseFeeOverheadWei must be a decimal uint256 wei string', path: 'contracts.l2BaseFeeOverheadWei'})
  }

  if (spec.feeOracle?.contractWriteMode !== undefined && !['dry_run', 'live'].includes(spec.feeOracle.contractWriteMode)) {
    errors.push({code: 'E015_INVALID_ROLLUP_CONFIG', message: 'feeOracle.contractWriteMode must be dry_run or live', path: 'feeOracle.contractWriteMode'})
  }

  try {validateBridgeHistory(spec)} catch (error) {
    errors.push({code: 'E015_INVALID_ROLLUP_CONFIG', message: (error as Error).message, path: 'bridgeHistory'})
  }

  const pushInvalidEthereumDaConfigError = (path: string, message: string): void => {
    errors.push({
      code: 'E012_INVALID_ETHEREUM_DA_CONFIG',
      message,
      path,
    })
  }

  const validateOptionalHttpUrl = (path: string, value: string | undefined): void => {
    if (value === undefined || value.trim() === '') return
    if (!isHttpUrl(value)) {
      pushInvalidEthereumDaConfigError(path, `${path} must be an http(s) URL`)
    }
  }

  const validateRequiredBytes32Hex = (path: string, value: string | undefined): void => {
    if (!value || !/^0x[\dA-Fa-f]{64}$/.test(value)) {
      pushInvalidEthereumDaConfigError(path, `${path} must be a 32-byte 0x-prefixed hex string`)
    }
  }

  const validateOptionalNonEmptyString = (path: string, value: string | undefined): void => {
    if (value === undefined) return
    if (value.trim() === '') {
      pushInvalidEthereumDaConfigError(path, `${path} must not be empty`)
    }
  }

  const validateOptionalNonNegativeSafeInteger = (path: string, value: number | undefined): void => {
    if (value === undefined) return
    if (!Number.isSafeInteger(value) || value < 0) {
      pushInvalidEthereumDaConfigError(path, `${path} must be a non-negative integer`)
    }
  }

  const validateRequiredNonNegativeSafeInteger = (path: string, value: number | undefined): void => {
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
      pushInvalidEthereumDaConfigError(path, `${path} must be a non-negative integer`)
    }
  }

  const validateOptionalPositiveSafeInteger = (path: string, value: number | undefined): void => {
    if (value === undefined) return
    if (!Number.isSafeInteger(value) || value < 1) {
      pushInvalidEthereumDaConfigError(path, `${path} must be a positive integer`)
    }
  }

  // Version check
  if (spec.version !== '1.0') {
    errors.push({
      code: 'E001_UNSUPPORTED_VERSION',
      message: `Unsupported version: ${spec.version}. Expected: 1.0`,
      path: 'version'
    })
  }

  // Metadata validation
  if (!spec.metadata?.name) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'Deployment name is required',
      path: 'metadata.name'
    })
  }

  if (!spec.metadata?.environment) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'Environment is required (mainnet, testnet, devnet)',
      path: 'metadata.environment'
    })
  }

  // Infrastructure validation
  if (spec.infrastructure?.provider === 'aws') {
    try {awsWorkloadIdentity(spec)} catch (error) {errors.push({code: 'E601_INVALID_VALUE', message: (error as Error).message, path: 'infrastructure.aws.workloadIdentity'})}
  }

  if (!spec.infrastructure?.provider) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'Infrastructure provider is required',
      path: 'infrastructure.provider'
    })
  }

  if (spec.infrastructure?.provider === 'aws' && !spec.infrastructure.aws) {
    errors.push({
      code: 'E003_MISSING_PROVIDER_CONFIG',
      message: 'AWS configuration is required when provider is aws',
      path: 'infrastructure.aws'
    })
  }

  // The Dogecoin L1 chain ID is a protocol constant derived from dogecoin.network.
  if (!spec.network?.l2ChainId) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'L2 chain ID is required',
      path: 'network.l2ChainId',
    })
  }

  if (!['mainnet', 'regtest', 'testnet'].includes(spec.dogecoin?.network)) {
    errors.push({
      code: 'E010_DOGECOIN_NETWORK_MISMATCH',
      message: 'dogecoin.network must be mainnet, testnet or regtest; the L1 chain ID is derived automatically',
      path: 'dogecoin.network',
    })
  }

  // Accounts validation
  if (!spec.accounts?.owner?.address) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'Owner address is required',
      path: 'accounts.owner.address'
    })
  }

  for (const key of PRIVATE_KEY_ACCOUNT_KEYS) {
    const rawAccount = rawSpec.accounts?.[key]
    const normalizedAccount = spec.accounts?.[key]

    if (!rawAccount?.privateKey) {
      warnings.push({
        message: `${key} key is not set in the spec`,
        path: `accounts.${key}`,
        suggestion: 'Follow setup aws to prepare deployment and service identities.'
      })
      continue
    }

    const derived = deriveAddressFromPrivateKey(rawAccount.privateKey)
    if (derived.error) {
      errors.push({
        code: 'E008_INVALID_PRIVATE_KEY',
        message: `Invalid private key for ${key}: ${derived.error}`,
        path: `accounts.${key}.privateKey`
      })
    }

    const explicitAddress = addressForValidation(rawAccount.address)
    if (explicitAddress && derived.address && explicitAddress.toLowerCase() !== derived.address.toLowerCase()) {
      errors.push({
        code: 'E009_ACCOUNT_ADDRESS_MISMATCH',
        message: `${key} address does not match the provided private key`,
        path: `accounts.${key}.address`
      })
    }

    if (!normalizedAccount?.address) {
      warnings.push({
        message: `${key} address cannot be derived yet`,
        path: `accounts.${key}.address`,
        suggestion: 'Set the referenced environment variable or let the staged workflow prepare the account.'
      })
    }
  }

  // Validate Ethereum addresses
  const ethAddressPattern = /^0x[\dA-Fa-f]{40}$/
  const addressFields = [
    { path: 'accounts.deployer.address', value: spec.accounts?.deployer?.address },
    { path: 'accounts.owner.address', value: spec.accounts?.owner?.address },
    { path: 'accounts.l1CommitSender.address', value: spec.accounts?.l1CommitSender?.address },
    { path: 'accounts.l2GasOracleSender.address', value: spec.accounts?.l2GasOracleSender?.address },
  ]

  for (const field of addressFields) {
    const value = addressForValidation(field.value)
    if (value && (!ethAddressPattern.test(value) || (field.path === 'accounts.owner.address' && /^0x0{40}$/i.test(value)))) {
      errors.push({
        code: 'E004_INVALID_ADDRESS',
        message: `Invalid Ethereum address: ${value}`,
        path: field.path
      })
    }
  }

  try {resolveL1FeeVaultAddress(spec.contracts?.l1FeeVaultAddress)} catch {
    errors.push({code: 'E004_INVALID_ADDRESS', message: 'Genesis fee-vault recipient must be a nonzero 20-byte hexadecimal address', path: 'contracts.l1FeeVaultAddress'})
  }

  if (spec.contracts?.feeVaultDogeRecipientAddress === undefined) {
    errors.push({code: 'E002_MISSING_REQUIRED_FIELD', message: 'Set contracts.feeVaultDogeRecipientAddress to a Dogecoin P2PKH withdrawal recipient for the selected network; it is required for contract deployment.', path: 'contracts.feeVaultDogeRecipientAddress'})
  } else {
    try {feeVaultRecipientHash(spec.contracts.feeVaultDogeRecipientAddress, spec.dogecoin.network)} catch {
      errors.push({code: 'E004_INVALID_ADDRESS', message: 'Fee-vault recipient must be a Dogecoin P2PKH address for the selected network', path: 'contracts.feeVaultDogeRecipientAddress'})
    }
  }

  // Dogecoin network validation
  if (spec.bridge?.freshGenesisInit !== undefined && typeof spec.bridge.freshGenesisInit !== 'boolean') {
    errors.push({code: 'E601_INVALID_VALUE', message: 'bridge.freshGenesisInit must be a boolean', path: 'bridge.freshGenesisInit'})
  }

  if (spec.bridge?.freshGenesisInit && spec.ethereumDa?.l2StartBlockNumber !== undefined) {
    errors.push({code: 'E601_INVALID_VALUE', message: 'Fresh genesis initialization cannot be combined with snapshot continuation', path: 'bridge.freshGenesisInit'})
  }

  if (spec.dogecoin?.network && spec.metadata.environment === 'mainnet' && spec.dogecoin.network !== 'mainnet') {
    warnings.push({
      message: 'Deployment environment is mainnet but dogecoin network is not mainnet',
      path: 'dogecoin.network',
      suggestion: 'Ensure this is intentional'
    })
  }

  // Signing validation. CubeSigner provides the TEE key; attestation-signer provides attestation keys.
  if (!spec.bridge?.cubesigner?.roles || spec.bridge.cubesigner.roles.length === 0) {
    warnings.push({
      message: 'CubeSigner TEE role is not set yet',
      path: 'bridge.cubesigner.roles',
      suggestion: 'Set bridge.cubesigner.identity.roleId (and keyId for a multi-key role) to an existing CubeSigner identity before setup plan',
    })
  } else if (spec.bridge.cubesigner.roles.length > 1) {
    errors.push({
      code: 'E601_INVALID_VALUE',
      message: 'CubeSigner supports exactly one TEE role and one deployment instance',
      path: 'bridge.cubesigner.roles',
    })
  }

  const sessionLifetime = spec.bridge?.cubesigner?.runtimeSessionLifetimeSeconds
  if (sessionLifetime !== undefined && !isRuntimeSessionLifetime(sessionLifetime)) {
    errors.push({
      code: 'E601_INVALID_VALUE',
      message: `bridge.cubesigner.runtimeSessionLifetimeSeconds must be ${RUNTIME_SESSION_LIFETIME_RANGE}`,
      path: 'bridge.cubesigner.runtimeSessionLifetimeSeconds',
    })
  }

  const cubesignerPolicy = spec.bridge?.cubesigner?.productionPolicy
  if (cubesignerPolicy) {
    const policyPath = 'bridge.cubesigner.productionPolicy'
    const digestPattern = /^sha256:[\da-f]{64}$/
    const requiredTextFields = [
      ['policyIdentifier', cubesignerPolicy.policyIdentifier],
      ['policyArtifactDigest', cubesignerPolicy.policyArtifactDigest],
      ['verifierIdentityDigest', cubesignerPolicy.verifierIdentityDigest],
      ['programIdentityDigest', cubesignerPolicy.programIdentityDigest],
      ['proofResolverAuthority', cubesignerPolicy.proofResolverAuthority],
    ] as const
    for (const [field, value] of requiredTextFields) {
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push({
          code: 'E002_MISSING_REQUIRED_FIELD',
          message: `${policyPath}.${field} is required when CubeSigner productionPolicy is configured`,
          path: `${policyPath}.${field}`,
        })
      }
    }

    if (cubesignerPolicy.policyIdentifier &&
      !isCubesignerPolicyIdentifier(cubesignerPolicy.policyIdentifier, 1)) {
      errors.push({
        code: 'E601_INVALID_VALUE',
        message: `${policyPath}.policyIdentifier must be an immutable name/vN identifier (v1 or later) with a 3-30 character lowercase ASCII letter/digit/underscore name, starting with a letter or digit and excluding latest`,
        path: `${policyPath}.policyIdentifier`,
      })
    }

    for (const [field, value] of [
      ['policyArtifactDigest', cubesignerPolicy.policyArtifactDigest],
      ['verifierIdentityDigest', cubesignerPolicy.verifierIdentityDigest],
      ['programIdentityDigest', cubesignerPolicy.programIdentityDigest],
      ['liveEvidenceReportDigest', cubesignerPolicy.liveEvidenceReportDigest],
    ] as const) {
      if (value !== undefined && !digestPattern.test(value)) {
        errors.push({
          code: 'E601_INVALID_VALUE',
          message: `${policyPath}.${field} must be sha256:<64 lowercase hex>`,
          path: `${policyPath}.${field}`,
        })
      }
    }

    if (cubesignerPolicy.proofResolverAuthority) {
      try {
        const authority = new URL(cubesignerPolicy.proofResolverAuthority)
        if (authority.protocol !== 'https:' || authority.username || authority.password ||
          authority.pathname !== '/' || authority.search || authority.hash ||
          cubesignerPolicy.proofResolverAuthority.replace(/\/$/, '') !== authority.origin) {
          throw new Error('not an HTTPS authority')
        }
      } catch {
        errors.push({
          code: 'E601_INVALID_VALUE',
          message: `${policyPath}.proofResolverAuthority must be an HTTPS authority with no path, query, fragment, or userinfo`,
          path: `${policyPath}.proofResolverAuthority`,
        })
      }
    }

    const hasLivePath = Boolean(cubesignerPolicy.liveEvidenceReportPath)
    const hasLiveDigest = Boolean(cubesignerPolicy.liveEvidenceReportDigest)
    if (hasLivePath !== hasLiveDigest ||
      (hasLivePath && !cubesignerPolicy.liveEvidenceReportPath!.startsWith('/'))) {
      errors.push({
        code: 'E601_INVALID_VALUE',
        message: `${policyPath}.liveEvidenceReportPath and liveEvidenceReportDigest must be supplied together, and the path must be absolute`,
        path: policyPath,
      })
    }
  }

  const ethereumDaChain = spec.ethereumDa?.chain || (spec.metadata.environment === 'mainnet' ? 'mainnet' : 'sepolia')
  if ((ethereumDaChain === 'mainnet' || ethereumDaChain === 'sepolia') && !spec.ethereumDa?.beaconRpcUrl) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'ethereumDa.beaconRpcUrl is required for mainnet/sepolia deployments',
      path: 'ethereumDa.beaconRpcUrl',
    })
  }

  if ((ethereumDaChain === 'mainnet' || ethereumDaChain === 'sepolia') && !spec.ethereumDa?.l1RpcUrl) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'ethereumDa.l1RpcUrl is required for mainnet/sepolia deployments',
      path: 'ethereumDa.l1RpcUrl',
    })
  }

  const ethereumDaS3Archive = spec.ethereumDa?.blobArchive?.s3
  if (ethereumDaS3Archive?.enabled === true) {
    for (const field of ['bucket', 'region'] as const) {
      if (!ethereumDaS3Archive[field]) {
        errors.push({
          code: 'E002_MISSING_REQUIRED_FIELD',
          message: `ethereumDa.blobArchive.s3.${field} is required when S3 blob archive is enabled`,
          path: `ethereumDa.blobArchive.s3.${field}`,
        })
      }
    }

    validateOptionalHttpUrl('ethereumDa.blobArchive.s3.publicBaseUrl', ethereumDaS3Archive.publicBaseUrl)
    validateOptionalHttpUrl('ethereumDa.blobArchive.s3.endpointUrl', ethereumDaS3Archive.endpointUrl)
    if (ethereumDaS3Archive.endpointUrl && !ethereumDaS3Archive.publicBaseUrl?.trim()) {
      // The derived default is the AWS S3 URL for bucket and region, which an
      // S3-compatible endpoint does not serve.
      pushInvalidEthereumDaConfigError('ethereumDa.blobArchive.s3.publicBaseUrl',
        'ethereumDa.blobArchive.s3.publicBaseUrl is required when endpointUrl is set; the derived default is the AWS S3 URL for bucket and region')
    }

    const publicBaseUrlFindings = s3ArchivePublicBaseUrlFindings(ethereumDaS3Archive)
    for (const message of publicBaseUrlFindings.errors) pushInvalidEthereumDaConfigError('ethereumDa.blobArchive.s3.publicBaseUrl', message)
    for (const message of publicBaseUrlFindings.warnings) warnings.push({message, path: 'ethereumDa.blobArchive.s3.publicBaseUrl'})
  } else if (isDogecoinMainnet(spec.dogecoin?.network)) {
    // Core: the archive is optional in code, but on mainnet the Withdrawal
    // Processor and l1_interface read blobs back from it once beacon nodes
    // prune them, so a mainnet deployment without it cannot replay old batches.
    pushInvalidEthereumDaConfigError('ethereumDa.blobArchive.s3.enabled', DOGECOIN_MAINNET_BLOB_ARCHIVE_REQUIRED)
  }

  if (ethereumDaS3Archive) {
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.timeoutMs', ethereumDaS3Archive.timeoutMs)
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.pollIntervalMs', ethereumDaS3Archive.pollIntervalMs)
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.initialBackoffMs', ethereumDaS3Archive.initialBackoffMs)
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.maxBackoffMs', ethereumDaS3Archive.maxBackoffMs)
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.maxRetries', ethereumDaS3Archive.maxRetries)
    validateOptionalNonNegativeSafeInteger('ethereumDa.blobArchive.s3.uploadingTimeoutMs', ethereumDaS3Archive.uploadingTimeoutMs)
  }

  validateOptionalNonNegativeSafeInteger('ethereumDa.inboxWorker.startBlock', spec.ethereumDa?.inboxWorker?.startBlock)
  validateOptionalNonNegativeSafeInteger('ethereumDa.l2StartBlockNumber', spec.ethereumDa?.l2StartBlockNumber)

  const ethereumDaBatch = spec.ethereumDa?.batch
  const hasEthereumDaCutover = ethereumDaBatch?.cutover !== undefined
  const hasEthereumDaL2StartBlockNumber = spec.ethereumDa?.l2StartBlockNumber !== undefined
  if (hasEthereumDaCutover && !hasEthereumDaL2StartBlockNumber) {
    pushInvalidEthereumDaConfigError('ethereumDa.l2StartBlockNumber', 'ethereumDa.l2StartBlockNumber must be set when ethereumDa.batch.cutover is set')
  }

  if (!hasEthereumDaCutover && hasEthereumDaL2StartBlockNumber) {
    pushInvalidEthereumDaConfigError('ethereumDa.batch.cutover', 'ethereumDa.batch.cutover must be set when ethereumDa.l2StartBlockNumber is set')
  }

  if (ethereumDaBatch) {
    if (ethereumDaBatch.compression !== undefined && !['auto', 'none'].includes(ethereumDaBatch.compression)) {
      pushInvalidEthereumDaConfigError('ethereumDa.batch.compression', 'ethereumDa.batch.compression must be auto or none')
    }

    for (const [field, value] of [
      ['genesisBatchHash', ethereumDaBatch.genesisBatchHash],
      ['genesisNextRelayedDepositIndex', ethereumDaBatch.genesisNextRelayedDepositIndex],
      ['genesisNextWithdrawIndex', ethereumDaBatch.genesisNextWithdrawIndex],
      ['genesisRelayedDepositQueueHash', ethereumDaBatch.genesisRelayedDepositQueueHash],
      ['genesisStateRoot', ethereumDaBatch.genesisStateRoot],
      ['genesisWithdrawRoot', ethereumDaBatch.genesisWithdrawRoot],
      ['minCodecVersion', ethereumDaBatch.minCodecVersion],
    ] as const) {
      if (value !== undefined) {
        pushInvalidEthereumDaConfigError(
          `ethereumDa.batch.${field}`,
          `ethereumDa.batch.${field} has been removed from dogeos-core; remove it and use protocol_context.json plus execution genesis authority`,
        )
      }
    }

    if (ethereumDaBatch.initialBatchSidecarJson !== undefined) {
      pushInvalidEthereumDaConfigError(
        'ethereumDa.batch.initialBatchSidecarJson',
        'ethereumDa.batch.initialBatchSidecarJson has been removed from dogeos-core; remove it and use the persisted cutover frontier instead',
      )
    }

    validateOptionalPositiveSafeInteger('ethereumDa.batch.maxBlocksPerChunk', ethereumDaBatch.maxBlocksPerChunk)
    validateOptionalPositiveSafeInteger('ethereumDa.batch.maxChunksPerBatch', ethereumDaBatch.maxChunksPerBatch)
    validateOptionalPositiveSafeInteger('ethereumDa.batch.maxL2GasPerChunk', ethereumDaBatch.maxL2GasPerChunk)
    validateOptionalPositiveSafeInteger('ethereumDa.batch.maxUncompressedBatchBytesSize', ethereumDaBatch.maxUncompressedBatchBytesSize)
    const { cutover } = ethereumDaBatch
    if (cutover) {
      validateRequiredNonNegativeSafeInteger('ethereumDa.batch.cutover.lastBatchIndex', cutover.lastBatchIndex)
      validateRequiredNonNegativeSafeInteger('ethereumDa.batch.cutover.nextRelayedDepositIndex', cutover.nextRelayedDepositIndex)
      validateRequiredNonNegativeSafeInteger('ethereumDa.batch.cutover.nextWithdrawIndex', cutover.nextWithdrawIndex)
      validateRequiredBytes32Hex('ethereumDa.batch.cutover.lastBatchHash', cutover.lastBatchHash)
      validateRequiredBytes32Hex('ethereumDa.batch.cutover.relayedDepositQueueHash', cutover.relayedDepositQueueHash)
      validateRequiredBytes32Hex('ethereumDa.batch.cutover.endpointBlockHash', cutover.endpointBlockHash)
      if (cutover.stateRoot !== undefined) {
        pushInvalidEthereumDaConfigError('ethereumDa.batch.cutover.stateRoot', `ethereumDa.batch.cutover.stateRoot ${RETIRED_CUTOVER_STATE_ROOT_MESSAGE}`)
      }

      validateRequiredBytes32Hex('ethereumDa.batch.cutover.withdrawRoot', cutover.withdrawRoot)
    }
  }

  const ethereumDaPublish = spec.ethereumDa?.publish
  if (ethereumDaPublish) {
    validateOptionalNonEmptyString('ethereumDa.publish.budgetWindow', ethereumDaPublish.budgetWindow)
    validateEthereumDaFeeSpikeTiers(ethereumDaPublish.feeSpikeTiers, pushInvalidEthereumDaConfigError)
    validateOptionalPositiveSafeInteger('ethereumDa.publish.highBacklogThreshold', ethereumDaPublish.highBacklogThreshold)
    validateOptionalNonEmptyString('ethereumDa.publish.maxBatchWait', ethereumDaPublish.maxBatchWait)
    validateOptionalPositiveSafeInteger('ethereumDa.publish.maxBlobsPerTx', ethereumDaPublish.maxBlobsPerTx)
    validateOptionalNonEmptyString('ethereumDa.publish.maxLivenessDelay', ethereumDaPublish.maxLivenessDelay)
    validateOptionalPositiveSafeInteger('ethereumDa.publish.maxPendingBlobTxs', ethereumDaPublish.maxPendingBlobTxs)
    validateOptionalPositiveSafeInteger('ethereumDa.publish.targetBlobsPerTx', ethereumDaPublish.targetBlobsPerTx)
  }

  if (spec.dogecoin?.indexerStartHeight !== undefined) {
    if (!Number.isSafeInteger(spec.dogecoin.indexerStartHeight) || spec.dogecoin.indexerStartHeight < 0) {
      errors.push({
        code: 'E011_INVALID_DOGECOIN_HEIGHT',
        message: 'dogecoin.indexerStartHeight must be a non-negative integer',
        path: 'dogecoin.indexerStartHeight',
      })
    }

    warnings.push({
      message: 'dogecoin.indexerStartHeight is deprecated',
      path: 'dogecoin.indexerStartHeight',
      suggestion: 'Omit it from the spec; bridge-init derives and writes the start height.',
    })
  }

  if (spec.dogecoin?.l1GenesisBlock !== undefined) {
    if (!Number.isSafeInteger(spec.dogecoin.l1GenesisBlock) || spec.dogecoin.l1GenesisBlock < 0) {
      errors.push({
        code: 'E011_INVALID_DOGECOIN_HEIGHT',
        message: 'dogecoin.l1GenesisBlock must be a non-negative integer',
        path: 'dogecoin.l1GenesisBlock',
      })
    } else if (
      spec.dogecoin.indexerStartHeight !== undefined &&
      spec.dogecoin.l1GenesisBlock > 0 &&
      spec.dogecoin.indexerStartHeight >= spec.dogecoin.l1GenesisBlock
    ) {
      errors.push({
        code: 'E011_INVALID_DOGECOIN_HEIGHT',
        message: 'dogecoin.indexerStartHeight must be lower than dogecoin.l1GenesisBlock because l1-interface starts scanning from start_height + 1',
        path: 'dogecoin.indexerStartHeight',
      })
    }
  }

  if (spec.dogecoin?.rpc !== undefined) {
    warnings.push({
      message: 'dogecoin.rpc is deprecated because it mixed external and K8s-internal RPC semantics',
      path: 'dogecoin.rpc',
      suggestion: 'Use dogecoin.externalRpc for operator-side RPC and dogecoin.clusterRpc for K8s-internal credentials.',
    })
  }

  if (!spec.dogecoin?.externalRpc && !spec.dogecoin?.rpc) {
    errors.push({
      code: 'E002_MISSING_REQUIRED_FIELD',
      message: 'External Dogecoin RPC is required',
      path: 'dogecoin.externalRpc',
    })
  }

  if (spec.bridge?.feeRateSatPerKvb !== undefined) {
    warnings.push({
      message: 'bridge.feeRateSatPerKvb is deprecated',
      path: 'bridge.feeRateSatPerKvb',
      suggestion: 'Use bridge.feeRateSatsPerKvb so the unit is explicit.',
    })
  }

  if (spec.bridge?.targetAmounts) {
    warnings.push({
      message: 'bridge.targetAmounts is deprecated',
      path: 'bridge.targetAmounts',
      suggestion: 'Use bridge.targetAmountsSats so the unit is explicit.',
    })
  }

  if (spec.bridge?.fees) {
    try {
      getBridgeFees(spec)
    } catch (error) {
      errors.push({
        code: 'E015_INVALID_ROLLUP_CONFIG',
        message: (error as Error).message,
        path: 'bridge.fees',
      })
    }
  }

  if (spec.bridge?.fees?.deposit !== undefined || spec.bridge?.fees?.withdrawal !== undefined || spec.bridge?.fees?.minWithdrawalAmount !== undefined) {
    warnings.push({
      message: 'legacy bridge fee fields are deprecated',
      path: 'bridge.fees',
      suggestion: 'Use depositFeeSats (convert legacy deposit wei to sats), withdrawalFeeWei, and minWithdrawalAmountWei.',
    })
  }

  if (getBridgeTargetAmountsSats(spec).sequencer !== GENESIS_SEQUENCER_AMOUNT_SATS) {
    errors.push({
      code: 'E015_INVALID_ROLLUP_CONFIG',
      message: `Bridge sequencer output must be ${GENESIS_SEQUENCER_AMOUNT_SATS} sat (0.42069 DOGE) for the first WF proof`,
      path: 'bridge.targetAmountsSats.sequencer',
    })
  }

  const deployerSats = deployerAllocationSats(spec)
  const bridgeTargetSats = getBridgeTargetAmountsSats(spec).bridge
  if (deployerSats !== undefined && !(bridgeTargetSats >= deployerSats)) {
    errors.push({
      code: 'E015_INVALID_ROLLUP_CONFIG',
      message: `Bridge funding target (${bridgeTargetSats} sat) must cover the genesis deployer allocation (${deployerSats} sat); the Bridge output backs the L2 DOGE minted at genesis`,
      path: 'bridge.targetAmountsSats.bridge',
    })
  }

  const recovery = spec.bridge?.recovery
  if (!recovery || !Array.isArray(recovery.slotHashes) || recovery.slotHashes.length === 0
    || !Number.isSafeInteger(recovery.threshold) || recovery.threshold < 1 || recovery.threshold > recovery.slotHashes.length
    || !Number.isSafeInteger(recovery.timelock) || recovery.timelock < 1 || recovery.timelock >= 500_000_000) {
    errors.push({code: 'E005_INVALID_THRESHOLD', message: 'Recovery requires ordered slotHashes from the holders\' hash cards, a valid threshold and an absolute Dogecoin block-height timelock', path: 'bridge.recovery'})
  } else {
    let attestation: string[] = []
    try {
      const signers = resolveSpecAttestationSigners(spec)
      attestation = signers ? signers.activeSignerIds.map(id => signers.external.find(signer => signer.id === id)?.publicKey).filter((key): key is string => typeof key === 'string') : []
    } catch {/* The attestation checks report their own errors. */}

    for (const message of recoveryCommitmentProblems({attestation, network: spec.dogecoin?.network, slotHashes: recovery.slotHashes, tee: spec.bridge?.cubesigner?.publicKey, threshold: recovery.threshold, timelock: recovery.timelock})) {
      errors.push({code: 'E601_INVALID_VALUE', message, path: 'bridge.recovery.slotHashes'})
    }
  }

  if (spec.bridge?.cubesigner?.publicKey) {
    const teePubkeyPattern = /^(?:0x)?[\dA-Fa-f]{66}$/
    if (!teePubkeyPattern.test(spec.bridge.cubesigner!.publicKey)) {
      errors.push({
        code: 'E007_INVALID_TEE_PUBKEY',
        message: 'TEE public key must be a compressed 33-byte hex string',
        path: 'bridge.cubesigner.publicKey'
      })
    }
  }

  const {proofCoordinator, proofTopology} = resolveSpecProofStorage(spec)
  if (proofCoordinator || proofTopology?.active?.artifactStore.kind === 's3_compatible') {
    for (const field of ['bucket', 'region', 'keyPrefix'] as const) {
      if (!spec.proofArtifacts?.s3?.[field]?.trim()) errors.push({
        code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
        message: `proofArtifacts.s3.${field} is required for the shared proof store`,
        path: `proofArtifacts.s3.${field}`,
      })
    }
  }

  if ((spec as {proofSystem?: unknown} & DeploymentSpec).proofSystem !== undefined) {
    errors.push({
      code: 'E014_INVALID_PROOF_SYSTEM_CONFIG',
      message: 'proofSystem has been removed; use compiler-backed proofTopology',
      path: 'proofSystem',
    })
  }

  if (proofTopology) {
    if (!Number.isSafeInteger(proofTopology.observeRealProofDeadlineMs) || proofTopology.observeRealProofDeadlineMs! <= 0) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'An explicit positive observeRealProofDeadlineMs is required', path: 'proofTopology.observeRealProofDeadlineMs'})
    }

    const imagePattern = /^sha256:[\da-f]{64}$/
    const imageFields = [
      ['proofTopology.compiler.image', proofTopology.compiler?.image],
    ] as const
    for (const [field, image] of imageFields) {
      if (!image?.repository?.trim() || !imagePattern.test(image.digest || '')) {
        errors.push({
          code: 'E014_INVALID_PROOF_SYSTEM_CONFIG',
          message: `${field} must contain a repository and sha256 digest`,
          path: field,
        })
      }
    }

    const productionWorkerImage = proofTopology.deployment?.productionWorkerImage
    if (productionWorkerImage !== undefined && (!productionWorkerImage.repository?.trim() || !imagePattern.test(productionWorkerImage.digest || ''))) {
      errors.push({
        code: 'E014_INVALID_PROOF_SYSTEM_CONFIG',
        message: 'proofTopology.deployment.productionWorkerImage must contain a repository and sha256 digest',
        path: 'proofTopology.deployment.productionWorkerImage',
      })
    }

    if (proofTopology.generation === 'real' && productionWorkerImage === undefined) {
      errors.push({
        code: 'E014_INVALID_PROOF_SYSTEM_CONFIG',
        message: 'proofTopology.deployment.productionWorkerImage is required for real generation',
        path: 'proofTopology.deployment.productionWorkerImage',
      })
    }

    if (!['active', 'disabled'].includes(proofTopology.mode)) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proofTopology.mode must be active or disabled', path: 'proofTopology.mode'})
    }

    if (!['mock', 'real'].includes(proofTopology.generation)) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proofTopology.generation must be mock or real', path: 'proofTopology.generation'})
    }

    if (!['enforce', 'observe'].includes(proofTopology.enforcement)) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proofTopology.enforcement must be observe or enforce', path: 'proofTopology.enforcement'})
    }

    if (proofTopology.enforcement === 'enforce' && (
      proofTopology.mode !== 'active' || proofTopology.generation !== 'real'
    )) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proof enforcement requires active real proving', path: 'proofTopology.enforcement'})
    }

    const mainnetProblem = mainnetProofPostureProblem(spec.dogecoin?.network, proofTopology)
    if (mainnetProblem) errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: mainnetProblem, path: 'proofTopology'})

    if (!proofTopology.active) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proofTopology.active must be staged even while disabled', path: 'proofTopology.active'})
    }

    if (proofTopology.generation === 'real' && proofTopology.active?.workerLaunch !== 'external') {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'Real proof workers must be external and managed by Capacity Manager', path: 'proofTopology.active.workerLaunch'})
    }

    if (!proofTopology.deployment?.artifactKeyPrefix?.trim()) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'proofTopology.deployment.artifactKeyPrefix is required', path: 'proofTopology.deployment.artifactKeyPrefix'})
    }

    if (proofTopology.mode === 'active' && (!proofCoordinator || proofCoordinator.enabled === false)) {
      errors.push({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', message: 'active proof topology requires proofCoordinator infrastructure', path: 'proofCoordinator'})
    }
  }

  if (!proofTopology && isDogecoinMainnet(spec.dogecoin?.network)) {
    warnings.push({
      message: 'Dogecoin mainnet needs a proof topology with mode=active, generation=real and enforcement=enforce; prep-charts refuses a mainnet deployment without one',
      path: 'proofTopology',
      suggestion: 'Stage proofTopology here, or run scrollsdk setup doge-config --proof-topology before prep-charts.',
    })
  }

  if (!proofTopology && proofCoordinator && proofCoordinator.enabled !== false) {
    warnings.push({
      message: 'proofCoordinator is configured without proofTopology; proof commands require one explicit compiler-backed topology',
      path: 'proofTopology',
      suggestion: 'Stage proofTopology with explicit mode, generation, and enforcement switches.'
    })
  }

  if (proofCoordinator && proofCoordinator.enabled !== false) {
    const { artifactStore } = proofCoordinator

    if (!['ambient', 'irsa'].includes(proofCoordinator.s3AuthMode)) {
      errors.push({
        code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
        message: 'proofCoordinator.s3AuthMode must be explicitly set to ambient or irsa',
        path: 'proofCoordinator.s3AuthMode'
      })
    }

    if (proofCoordinator.proofWorkBaseUrl && !isHttpUrl(proofCoordinator.proofWorkBaseUrl)) {
      errors.push({
        code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
        message: 'proofCoordinator.proofWorkBaseUrl must be an http(s) URL',
        path: 'proofCoordinator.proofWorkBaseUrl'
      })
    }

    if (!artifactStore?.bucket) {
      errors.push({
        code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
        message: 'proofArtifacts.s3.bucket is required when proofCoordinator is enabled',
        path: 'proofArtifacts.s3.bucket'
      })
    }

    if (!artifactStore?.region) {
      errors.push({
        code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
        message: 'proofArtifacts.s3.region or infrastructure.aws.region is required when proofCoordinator is enabled',
        path: 'proofArtifacts.s3.region'
      })
    }

    if (proofCoordinator.s3AuthMode === 'irsa' && !['create', 'reuse'].includes(spec.preparation?.proofAws?.action ?? '')) {
      for (const [path, annotations] of [
        ['proofCoordinator.serviceAccount.annotations', proofCoordinator.serviceAccount?.annotations],
        [
          'proofCoordinator.withdrawalProcessorServiceAccount.annotations',
          proofCoordinator.withdrawalProcessorServiceAccount?.annotations,
        ],
      ] as Array<[string, Record<string, string> | undefined]>) {
        if (!annotations?.['eks.amazonaws.com/role-arn']) {
          errors.push({
            code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
            message: `${path}.eks.amazonaws.com/role-arn is required when proofCoordinator.s3AuthMode is irsa`,
            path: `${path}.eks.amazonaws.com/role-arn`
          })
        }
      }
    }

    for (const [path, value] of [
      ['proofCoordinator.artifactStore.endpointUrl', artifactStore?.endpointUrl],
      ['proofCoordinator.artifactStore.publicS3EndpointUrl', artifactStore?.publicS3EndpointUrl],
    ] as Array<[string, string | undefined]>) {
      if (value && !isHttpUrl(value)) {
        errors.push({
          code: 'E013_INVALID_PROOF_COORDINATOR_CONFIG',
          message: `${path} must be an http(s) URL`,
          path
        })
      }
    }
  }

  // Images validation
  try {
    requireWithdrawalProcessorImageTag(spec)
  } catch (error) {
    errors.push({
      code: 'E006_INVALID_IMAGE_CONFIG',
      message: error instanceof Error ? error.message : String(error),
      path: 'images.services.withdrawalProcessor.tag',
    })
  }

  if (spec.images) {
    const validPullPolicies = ['Always', 'IfNotPresent', 'Never']

    // Validate default pullPolicy if specified
    if (spec.images.defaults?.pullPolicy && !validPullPolicies.includes(spec.images.defaults.pullPolicy)) {
      errors.push({
        code: 'E006_INVALID_IMAGE_CONFIG',
        message: `Invalid default pullPolicy: ${spec.images.defaults.pullPolicy}. Must be one of: ${validPullPolicies.join(', ')}`,
        path: 'images.defaults.pullPolicy'
      })
    }

    // Validate per-service image configs
    if (spec.images.services) {
      const serviceNames = Object.keys(spec.images.services) as Array<keyof typeof spec.images.services>

      for (const serviceName of serviceNames) {
        const imageConfig = spec.images.services[serviceName]
        if (!imageConfig) continue

        // Validate pullPolicy if specified
        if (imageConfig.pullPolicy && !validPullPolicies.includes(imageConfig.pullPolicy)) {
          errors.push({
            code: 'E006_INVALID_IMAGE_CONFIG',
            message: `Invalid pullPolicy: ${imageConfig.pullPolicy}. Must be one of: ${validPullPolicies.join(', ')}`,
            path: `images.services.${serviceName}.pullPolicy`
          })
        }

        // Validate tag format (should not contain spaces or invalid characters)
        if (imageConfig.tag && !hasEnvRef(imageConfig.tag)) {
          // A tag may carry a digest pin (`v1.2.3@sha256:<64 hex>`), as the SDK examples do.
          const tagPattern = /^[\w.-]+(?:@sha256:[\da-f]{64})?$/
          if (!tagPattern.test(imageConfig.tag)) {
            errors.push({
              code: 'E006_INVALID_IMAGE_CONFIG',
              message: `Invalid image tag format: ${imageConfig.tag}. Tags should contain only alphanumeric characters, dots, underscores, and hyphens, optionally followed by @sha256:<64 hex digest>`,
              path: `images.services.${serviceName}.tag`
            })
          }
        }

        // Validate repository format (basic check for container image reference)
        if (imageConfig.repository) {
          const repoPattern = /^[\da-z][\d./_a-z-]*$/
          if (!repoPattern.test(imageConfig.repository)) {
            errors.push({
              code: 'E006_INVALID_IMAGE_CONFIG',
              message: `Invalid repository format: ${imageConfig.repository}`,
              path: `images.services.${serviceName}.repository`
            })
          }
        }

        // Warn if only tag is specified without repository (might be intentional to just override tag)
        if (imageConfig.tag && !imageConfig.repository) {
          warnings.push({
            message: `Image tag specified without repository for ${serviceName}`,
            path: `images.services.${serviceName}`,
            suggestion: 'This will only override the tag while keeping the default repository'
          })
        }
      }
    }
  }

  try {
    validateDstackControllerConfig(specDstackController(spec))
  } catch (error) {
    errors.push({
      code: 'E015_INVALID_DSTACK_CONTROLLER_CONFIG',
      message: error instanceof Error ? error.message : 'Invalid dstack controller configuration',
      path: 'dstackController',
    })
  }

  return {
    errors,
    valid: errors.length === 0,
    warnings
  }
}

/**
 * Generate config.toml content from DeploymentSpec
 */
export function generateConfigToml(rawSpec: DeploymentSpec): string {
  const spec = normalizeDeploymentSpec(rawSpec)
  const bridgeFees = getBridgeFees(spec)
  const genesis = getGenesisValues(spec)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Dynamic config building
  const config: Record<string, any> = {}

  // [general] section
  config.general = {
    CHAIN_ID_L1: resolveDogecoinChainId(spec.dogecoin.network),
    CHAIN_ID_L2: spec.network.l2ChainId,
    CHAIN_NAME_L1: spec.network.l1ChainName,
    CHAIN_NAME_L2: spec.network.l2ChainName,
    L1_CONTRACT_DEPLOYMENT_BLOCK: spec.contracts.l1DeploymentBlock || 0,
    L1_RPC_ENDPOINT: L1_INTERFACE_RPC_ENDPOINT,
    L1_RPC_ENDPOINT_WEBSOCKET: L1_INTERFACE_RPC_WEBSOCKET_ENDPOINT,
    L2_RPC_ENDPOINT,
  }

  if (spec.rollup?.verifierDigests) {
    config.general.VERIFIER_DIGEST_1 = spec.rollup.verifierDigests.digest1
    config.general.VERIFIER_DIGEST_2 = spec.rollup.verifierDigests.digest2
  }

  // [accounts] section
  config.accounts = {
    DEPLOYER_ADDR: optionalAccountAddress(spec, 'deployer'),
    DEPLOYER_PRIVATE_KEY: optionalAccountPrivateKey(spec, 'deployer'),
    L1_COMMIT_SENDER_ADDR: optionalAccountAddress(spec, 'l1CommitSender'),
    L1_COMMIT_SENDER_PRIVATE_KEY: optionalAccountPrivateKey(spec, 'l1CommitSender'),
    L2_GAS_ORACLE_SENDER_ADDR: optionalAccountAddress(spec, 'l2GasOracleSender'),
    L2_GAS_ORACLE_SENDER_PRIVATE_KEY: optionalAccountPrivateKey(spec, 'l2GasOracleSender'),
    OWNER_ADDR: spec.accounts.owner.address,
  }

  config.signers = {
    l1CommitSender: buildLocalSignerConfig(MANAGED_SIGNER_ROLES.l1CommitSender),
    l2GasOracleSender: buildLocalSignerConfig(MANAGED_SIGNER_ROLES.l2GasOracleSender),
  }

  // [db] section
  const dbAdmin = spec.database.admin
  const dbHost = dbAdmin?.vpcHost || dbAdmin?.host || 'localhost'
  const dbPort = dbAdmin?.vpcPort || dbAdmin?.port || 5432

  config.db = {
    BLOCKSCOUT_DB_CONNECTION_STRING: buildDbConnectionString(
      dbHost, dbPort, 'blockscout', 'blockscout', getDbPassword(spec, 'blockscoutPassword')
    ),
  }


  // [frontend] section
  config.frontend = {
    BASE_CHAIN: spec.network.tokenSymbol,
    CONNECT_WALLET_PROJECT_ID: spec.frontend.walletConnectProjectId || DEFAULT_WALLET_CONNECT_PROJECT_ID,
    ETH_SYMBOL: spec.network.tokenSymbol,
    EXTERNAL_EXPLORER_URI_ETH: spec.frontend.externalUrls.ethExplorer,
    EXTERNAL_EXPLORER_URI_L1: spec.frontend.externalUrls.l1Explorer,
    EXTERNAL_EXPLORER_URI_L2: spec.frontend.externalUrls.l2Explorer,
    EXTERNAL_RPC_URI_L1: spec.frontend.externalUrls.l1Rpc,
    EXTERNAL_RPC_URI_L2: spec.frontend.externalUrls.l2Rpc,
    GRAFANA_URI: spec.frontend.externalUrls.grafana || '',
  }

  // [genesis] section
  config.genesis = {
    BASE_FEE_PER_GAS: genesis.baseFeePerGasWei,
    GAS_LIMIT: spec.genesis.gasLimit ?? L2_GENESIS_GAS_LIMIT,
    L2_DEPLOYER_INITIAL_BALANCE: genesis.deployerInitialBalanceWei,
    L2_MAX_NATIVE_DOGE_SUPPLY: genesis.maxEthSupplyWei,
    TIMESTAMP: 0,
  }

  // [contracts] section
  config.contracts = {
    BLOB_SCALAR: spec.contracts.gasOracle.blobScalar,
    COMMIT_SCALAR: spec.contracts.gasOracle.commitScalar ?? 600_000_000,
    DEPLOYMENT_SALT: spec.contracts.deploymentSalt,
    DEPOSIT_FEE: bridgeFees.depositFeeWei,
    FEE_VAULT_DOGE_RECIPIENT_ADDR: spec.contracts.feeVaultDogeRecipientAddress
      ? feeVaultRecipientHash(spec.contracts.feeVaultDogeRecipientAddress, spec.dogecoin.network)
      : '0x0000000000000000000000000000000000000000',
    L1_FEE_VAULT_ADDR: resolveL1FeeVaultAddress(spec.contracts.l1FeeVaultAddress),
    L2_BASE_FEE_OVERHEAD: spec.contracts.l2BaseFeeOverheadWei ?? L2_BASE_FEE_OVERHEAD_WEI,
    L2_BRIDGE_FEE_RECIPIENT_ADDR: spec.bridge.feeRecipient,
    MIN_WITHDRAWAL_AMOUNT: bridgeFees.minWithdrawalAmountWei,
    PENALTY_FACTOR: spec.contracts.gasOracle.penaltyFactor,
    SCALAR: spec.contracts.gasOracle.scalar,
    WITHDRAWAL_FEE: bridgeFees.withdrawalFeeWei,
  }

  // Omitting an override makes the contracts generator omit that predeploy entirely.
  config.contracts.overrides = {...GENESIS_PREDEPLOYS}
  if (spec.contracts.overrides) {
    if (spec.contracts.overrides.l2MessageQueue) {
      config.contracts.overrides.L2_MESSAGE_QUEUE = spec.contracts.overrides.l2MessageQueue
    }

    if (spec.contracts.overrides.l1GasPriceOracle) {
      config.contracts.overrides.L1_GAS_PRICE_ORACLE = spec.contracts.overrides.l1GasPriceOracle
    }

    if (spec.contracts.overrides.l2Whitelist) {
      config.contracts.overrides.L2_WHITELIST = spec.contracts.overrides.l2Whitelist
    }

    if (spec.contracts.overrides.l2Wdoge) {
      config.contracts.overrides.L2_WDOGE = spec.contracts.overrides.l2Wdoge
    }

    if (spec.contracts.overrides.l2TxFeeVault) {
      config.contracts.overrides.L2_TX_FEE_VAULT = spec.contracts.overrides.l2TxFeeVault
    }
  }

  if (spec.contracts.verification) {
    config.contracts.verification = {
      EXPLORER_API_KEY_L1: spec.contracts.verification.l1ApiKey || '',
      EXPLORER_API_KEY_L2: spec.contracts.verification.l2ApiKey || '',
      EXPLORER_URI_L1: spec.contracts.verification.l1ExplorerUri,
      EXPLORER_URI_L2: spec.contracts.verification.l2ExplorerUri,
      RPC_URI_L1: spec.frontend.externalUrls.l1Rpc,
      RPC_URI_L2: spec.frontend.externalUrls.l2Rpc,
      VERIFIER_TYPE_L1: spec.contracts.verification.l1VerifierType,
      VERIFIER_TYPE_L2: spec.contracts.verification.l2VerifierType,
    }
  }

  // [ingress] section
  config.ingress = {
    BLOCKSCOUT_HOST: spec.frontend.hosts.blockscout,
    FRONTEND_HOST: spec.frontend.hosts.frontend,
    GRAFANA_HOST: spec.frontend.hosts.grafana,
    RPC_GATEWAY_HOST: spec.frontend.hosts.rpcGateway,
  }

  if (spec.frontend.hosts.rpcGatewayWs) {
    config.ingress.RPC_GATEWAY_WS_HOST = spec.frontend.hosts.rpcGatewayWs
  }

  if (spec.frontend.hosts.l1Devnet) {
    config.ingress.L1_DEVNET_HOST = spec.frontend.hosts.l1Devnet
  }

  if (spec.frontend.hosts.tso) {
    config.ingress.TSO_HOST = spec.frontend.hosts.tso
  }

  // Keep the native prover host independent of the legacy top-level service settings.
  if (spec.frontend.hosts.proofCoordinator) {
    config.ingress.PROOF_COORDINATOR_HOST = spec.frontend.hosts.proofCoordinator
  }

  if (spec.frontend.hosts.dogecoin) {
    config.ingress.DOGECOIN_HOST = spec.frontend.hosts.dogecoin
  }


  return toml.stringify(resolveEnvRefsDeep(config) as toml.JsonMap)
}

/**
 * Generate doge-config.toml content from DeploymentSpec
 */
export function generateDogeConfigToml(rawSpec: DeploymentSpec): string {
  const spec = normalizeDeploymentSpec(rawSpec)
  const externalRpc = getDogecoinExternalRpc(spec)
  const clusterRpc = getDogecoinClusterRpc(spec)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Dynamic config building
  const config: Record<string, any> = {}
  const ethereumDaChain = getEthereumDaChain(spec)
  const ethereumDaDefaults = ETHEREUM_DA_DEFAULTS[ethereumDaChain]

  validateMonitoring(spec.monitoring)
  if (spec.monitoring) config.monitoring = {...structuredClone(spec.monitoring), ...(spec.monitoring.statusPage ? {environment: spec.metadata.environment} : {})}
  // A devnet seeds far less than the 100 DOGE production floor, which would fire from the first minute.
  const feeWalletSeedSats = spec.metadata.environment === 'devnet' && spec.bridge ? getBridgeTargetAmountsSats(spec).feeWallet : 0
  if (feeWalletSeedSats > 0 && spec.monitoring?.alerts?.feeWalletMinimumDoge === undefined) {
    config.monitoring = {...config.monitoring, alerts: {...config.monitoring?.alerts, feeWalletMinimumDoge: feeWalletSeedSats / 2 / 100_000_000}}
  }

  validateBootnodePublicP2p(spec.bootnodePublicP2p, Array.from({length: spec.infrastructure.bootnodeCount}, (_, index) => index), spec.infrastructure.provider)
  if (spec.bootnodePublicP2p !== undefined) config.bootnodePublicP2p = structuredClone(spec.bootnodePublicP2p)
  if (spec.infrastructure.provider === 'aws') config.awsWorkloadIdentity = awsWorkloadIdentity(spec)
  config.network = spec.dogecoin.network
  const identityIntent = resolveSpecIdentities(spec)
  if (identityIntent) config.identityIntent = identityIntent
  if (spec.proofTopology) {
    const resolvedProof = resolveSpecProofStorage(spec)
    config.proof_topology = structuredClone(resolvedProof.proofTopology)
    const host = spec.frontend.hosts.proofCoordinator
    config.proofDeployment = {
      name: spec.metadata.name,
      ...(resolvedProof.proofCoordinator ? {coordinator: structuredClone(resolvedProof.proofCoordinator)} : {}),
      ...((host || spec.proofTopology.deployment.proverPublicUrl) ? {
        proverPublicUrl: spec.proofTopology.deployment.proverPublicUrl ?? `${spec.frontend.protocol ?? 'https'}://${host}`,
      } : {}),
    }
  }

  if (spec.dogecoin.kubernetes) config.kubernetes = structuredClone(spec.dogecoin.kubernetes)
  const attestation = resolveSpecAttestationSigners(spec)
  config.attestationSigner = attestation


  const secretProvider = spec.infrastructure.provider === 'local' ? (spec.infrastructure.local?.useK8sSecrets === false ? 'aws' : 'kubernetes') : spec.infrastructure.provider
  const secretRegion = specAwsSecretRegion(spec) || (spec.infrastructure.provider === 'aws' ? 'us-west-2' : undefined)
  config.ethereumRpcSecretStore = {
    prefix: spec.infrastructure.provider === 'gcp' ? (spec.infrastructure.gcp?.secretsProject ?? spec.infrastructure.gcp?.project ?? 'default-project') : specAwsSecretPrefix(spec),
    provider: secretProvider,
    ...(secretProvider === 'aws' && secretRegion ? {awsRegion: secretRegion} : {}),
    ...(spec.infrastructure.provider === 'gcp' ? {gcpProject: spec.infrastructure.gcp?.project} : {}),
  }
  config.feeOracle = {contractWriteMode: spec.feeOracle?.contractWriteMode ?? 'live', ethereumRpcUrl: spec.feeOracle?.ethereumRpcUrl ?? 'https://ethereum-rpc.publicnode.com'}
  if (spec.bridgeHistory !== undefined) config.bridgeHistory = spec.bridgeHistory

  validateDstackControllerConfig(specDstackController(spec))
  if (spec.dstackController !== undefined) config.dstackController = specDstackController(spec)

  config.rpc = {
    password: externalRpc.password || '',
    url: externalRpc.url,
    username: externalRpc.username || '',
  }

  config.dogecoinClusterRpc = {
    password: clusterRpc.password,
    username: clusterRpc.username,
  }

  config.ethereumDa = {
    beaconRpcUrl: spec.ethereumDa?.beaconRpcUrl || ethereumDaDefaults.beaconRpcUrl,
    chain: ethereumDaChain,
    chainId: spec.ethereumDa?.chainId || ethereumDaDefaults.chainId,
    submitterRpcUrl: spec.ethereumDa?.l1RpcUrl || ethereumDaDefaults.submitterRpcUrl,
  }

  if (spec.ethereumDa?.l2StartBlockNumber !== undefined) {
    config.ethereumDa.l2StartBlockNumber = spec.ethereumDa.l2StartBlockNumber
  }

  const submitterPolicy = resolveEthereumDaSubmitterPolicy(ethereumDaChain, spec.ethereumDa, spec.ethereumDa?.publish?.maxPendingBlobTxs)
  for (const field of ETHEREUM_DA_RUNTIME_FIELDS) {
    if (submitterPolicy.runtime[field] !== undefined) config.ethereumDa[field] = submitterPolicy.runtime[field]
  }

  if (spec.ethereumDa?.batch) {
    config.ethereumDa.batch = Object.fromEntries(
      Object.entries(spec.ethereumDa.batch).filter(([, value]) => value !== undefined)
    )
  }

  config.ethereumDa.publish = {
    ...Object.fromEntries(Object.entries(spec.ethereumDa?.publish ?? {}).filter(([, value]) => value !== undefined)),
    maxPendingBlobTxs: submitterPolicy.maxPendingBlobTxs,
  }

  const ethereumDaS3Archive = spec.ethereumDa?.blobArchive?.s3
  if (ethereumDaS3Archive) {
    config.ethereumDa.blobArchive = {
      s3: Object.fromEntries(
        Object.entries({...ethereumDaS3Archive, ...(ethereumDaS3Archive.enabled === true
          ? {publicBaseUrl: buildS3PublicBaseUrl(ethereumDaS3Archive)} : {})}).filter(([, value]) => value !== undefined)
      ),
    }
  }

  for (const key of ['proofArtifacts', 'snapshots'] as const) {
    const s3 = spec[key]?.s3
    if (s3) config[key] = {s3: Object.fromEntries(Object.entries(s3).filter(([, value]) => value !== undefined))}
  }

  config.wallet = {
    path: spec.dogecoin.walletPath,
  }

  config.defaults = {
    dogecoinIndexerStartHeight: String(getDogecoinIndexerStartHeight(spec)),
    l1GenesisBlock: String(getL1GenesisBlock(spec)),
    ...(spec.bridge.freshGenesisInit === undefined ? {} : {freshGenesisInit: spec.bridge.freshGenesisInit}),
  }

  if (spec.ethereumDa?.inboxWorker?.startBlock !== undefined) {
    config.defaults.ethereumDaEmbeddedIndexerStartBlock = String(spec.ethereumDa.inboxWorker.startBlock)
  }

  if (spec.ethereumDa?.l2StartBlockNumber !== undefined) {
    config.defaults.l2BootstrapNextStartingBlockHeight = String(spec.ethereumDa.l2StartBlockNumber)
  }

  config.frontend = {
    bridgeUrl: publicUrl(spec.frontend.protocol || 'https', spec.frontend.hosts.frontend),
    l2Explorer: spec.frontend.externalUrls.l2Explorer,
    l2Url: spec.frontend.externalUrls.l2Rpc,
  }

  // Add signing configuration
  if (spec.bridge.cubesigner) {
    config.cubesigner = {
      ...(spec.bridge.cubesigner.mode ? {mode: spec.bridge.cubesigner.mode} : {}),
      ...(spec.bridge.cubesigner.expectedPolicy ? {expectedPolicy: spec.bridge.cubesigner.expectedPolicy} : {}),
      ...(spec.bridge.cubesigner.policyReceipts ? {policyReceipts: spec.bridge.cubesigner.policyReceipts} : {}),
      ...(spec.bridge.cubesigner.productionPolicy
        ? {productionPolicy: spec.bridge.cubesigner.productionPolicy}
        : {}),
      roles: (spec.bridge.cubesigner.roles || []).map(role => ({
        keys: role.keys.map(key => ({
          key_id: key.keyId,
          key_type: key.keyType,
          material_id: key.materialId,
          public_key: key.publicKey,
          public_key_compressed: normalizeCompressedSecp256k1PublicKey(
            key.publicKey,
            `bridge.cubesigner role ${role.name} key ${key.keyId} publicKey`
          ),
        })),
        name: role.name,
        role_id: role.roleId
      })),
      ...(spec.bridge.cubesigner.runtimeSessionLifetimeSeconds === undefined
        ? {}
        : {runtimeSessionLifetimeSeconds: spec.bridge.cubesigner.runtimeSessionLifetimeSeconds}),
    }
  }

  const resolved = resolveEnvRefsDeep(config) as toml.JsonMap
  // Keep the three provider references refreshable through deployment.env.
  for (const [field, source] of [['submitterRpcUrl', spec.ethereumDa?.l1RpcUrl], ['beaconRpcUrl', spec.ethereumDa?.beaconRpcUrl]] as const) {
    if (source?.includes('$ENV:')) (resolved.ethereumDa as toml.JsonMap)[field] = source
  }

  if (spec.feeOracle?.ethereumRpcUrl?.includes('$ENV:')) (resolved.feeOracle as toml.JsonMap).ethereumRpcUrl = spec.feeOracle.ethereumRpcUrl
  return toml.stringify(resolved)
}

/**
 * Generate setup_defaults.toml content from DeploymentSpec
 */
export function generateSetupDefaultsToml(rawSpec: DeploymentSpec): string {
  const spec = normalizeDeploymentSpec(rawSpec)
  const attestation = resolveSpecAttestationSigners(spec)
  const externalRpc = getDogecoinExternalRpc(spec)
  const targetAmountsSats = getBridgeTargetAmountsSats(spec)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Dynamic config building
  const config: Record<string, any> = {
    attestation_key_count: attestation.activeSignerIds.length,
    attestation_threshold: spec.bridge.attestation.threshold,
    ...(attestation ? {attestation_pubkeys: attestation.activeSignerIds.map(id => attestation.external.find(signer => signer.id === id)!.publicKey)} : {}),
    // One marked Bridge funding output is the opening WF's custody; deposit-shaped seeds cannot back it.
    bridge_funding_target_amount: targetAmountsSats.bridge,
    bridge_funding_tx_count: 1,
    bridge_target_amount: targetAmountsSats.bridge,
    confirmations_required: spec.bridge.confirmationsRequired,
    deposit_eth_recipient_address_hex: optionalAccountAddress(spec, 'deployer'),
    dogecoin_rpc_pass: externalRpc.password || '',
    dogecoin_rpc_url: externalRpc.url,
    dogecoin_rpc_user: externalRpc.username || '',
    enable_deposit_seed_txs: false,
    fee_rate_sat_per_kvb: getBridgeFeeRateSatsPerKvb(spec),
    fee_wallet_target_amount: targetAmountsSats.feeWallet,
    network: coreHelperNetwork(spec.dogecoin.network),
    recovery_slot_count: spec.bridge.recovery.slotHashes.length,
    recovery_slot_hashes: spec.bridge.recovery.slotHashes.map((hash, index) => parseRecoverySlotHash(hash, `bridge.recovery.slotHashes[${index}]`)),
    recovery_threshold: spec.bridge.recovery.threshold,
    ...(spec.preparation?.bridge.mode !== 'production' && spec.bridge.seedString ? {seed_string: spec.bridge.seedString} : {}),
    sequencer_target_amount: targetAmountsSats.sequencer,
    timelock: spec.bridge.recovery.timelock,
  }

  if (spec.bridge.cubesigner?.publicKey) {
    config.tee_pubkey = normalizeCompressedSecp256k1PublicKey(spec.bridge.cubesigner!.publicKey, 'bridge.cubesigner.publicKey')
  } else if (spec.bridge.cubesigner?.roles?.length) {
    const key = spec.bridge.cubesigner.roles[0].keys[0]
    const teePubkey = key?.publicKey
    if (teePubkey) {
      config.tee_pubkey = normalizeCompressedSecp256k1PublicKey(teePubkey, 'bridge.cubesigner.roles[0].keys[0].publicKey')
    }
  }

  if (spec.preparation?.bridge.mode === 'production') return toml.stringify(resolveEnvRefsDeep(config) as toml.JsonMap)

  return `${toml.stringify(resolveEnvRefsDeep(config) as toml.JsonMap)}
[[base_funding_utxos]]
txid = "<txid of the DOGE sent to the helper address>"
vout = 0
amount_sats = 7_000_000_000
prev_tx_hex = "<raw tx hex of the funding tx>"
`
}

/**
 * Generate protocol_seed.toml content from DeploymentSpec
 */
export function generateProtocolSeedToml(rawSpec: DeploymentSpec): string {
  const spec = normalizeDeploymentSpec(rawSpec)
  const ethChainId = getEthereumDaChainId(spec)

  const protocol: toml.JsonMap = {}
  protocol.protocol_version = PROTOCOL_VERSION
  protocol.dogecoin_chain_id = resolveDogecoinChainId(spec.dogecoin.network)
  protocol.l2_chain_id = spec.network.l2ChainId
  protocol.eth_chain_id = ethChainId

  const chainAnchors: toml.JsonMap = {}
  chainAnchors.initial_ethereum_block_hash = ZERO_BYTES32
  chainAnchors.initial_tx_index = 0
  chainAnchors.genesis_batch_hash = ZERO_BYTES32
  chainAnchors.genesis_block_hash = ZERO_BYTES32

  const depositQueueTransform: toml.JsonMap = {}
  depositQueueTransform.l1_scroll_messenger_address = PLACEHOLDER_L1_SCROLL_MESSENGER_ADDRESS
  depositQueueTransform.l2_messenger_address = PLACEHOLDER_L2_MESSENGER_ADDRESS
  depositQueueTransform.moat_address = PLACEHOLDER_MOAT_ADDRESS
  depositQueueTransform.message_queue_gas_limit = 200_000

  const protocolConfig: toml.JsonMap = {}
  protocolConfig.l2_chain_id = spec.network.l2ChainId
  protocolConfig.eth_chain_id = ethChainId
  protocolConfig.key_rotation_min_grace_blocks = KEY_ROTATION_MIN_GRACE_BLOCKS
  protocolConfig.min_deposit_sats = 100_000_000
  protocolConfig.deposit_queue_transform = depositQueueTransform

  const protocolConfigSeed: toml.JsonMap = {}
  protocolConfigSeed.protocol_config = protocolConfig

  const config: toml.JsonMap = {}
  config.protocol = protocol
  config.chain_anchors = chainAnchors
  config.protocol_config_seed = protocolConfigSeed

  return toml.stringify(resolveEnvRefsDeep(config) as toml.JsonMap)
}

/**
 * Helper to build PostgreSQL connection string
 */
function buildDbConnectionString(
  host: string,
  port: number,
  database: string,
  username: string,
  password: string
): string {
  // If password contains $ENV: reference, keep it as-is for later resolution
  if (hasEnvRef(password)) {
    return `postgres://${username}:${password}@${host}:${port}/${database}?sslmode=disable`
  }

  return `postgres://${username}:${encodeURIComponent(password)}@${host}:${port}/${database}?sslmode=disable`
}

/**
 * Generate all configuration files from a DeploymentSpec
 */
export interface GeneratedConfigs {
  'config.toml': string
  'doge-config.toml': string
  'protocol_seed.toml': string
  'setup_defaults.toml': string
}

export function generateAllConfigs(spec: DeploymentSpec): GeneratedConfigs {
  const configs = {
    'config.toml': generateConfigToml(spec),
    'doge-config.toml': generateDogeConfigToml(spec),
    'protocol_seed.toml': generateProtocolSeedToml(spec),
    'setup_defaults.toml': generateSetupDefaultsToml(spec),
  }

  assertGeneratedDataNetworkConsistency(configs)
  return configs
}

/**
 * Write all generated configs to disk
 */
export function writeGeneratedConfigs(
  configs: GeneratedConfigs,
  outputDir: string,
  dogeConfigPath?: string
): void {
  // Ensure output directory exists
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true })
  }

  // Write config.toml to output directory
  fs.writeFileSync(path.join(outputDir, 'config.toml'), configs['config.toml'])

  // Write doge-config to .data directory or specified path
  const dogeConfigDir = dogeConfigPath || path.join(outputDir, '.data')
  if (!fs.existsSync(dogeConfigDir)) {
    fs.mkdirSync(dogeConfigDir, { recursive: true })
  }

  fs.writeFileSync(path.join(dogeConfigDir, 'doge-config.toml'), configs['doge-config.toml'])

  // Write setup_defaults.toml to .data directory
  fs.writeFileSync(path.join(dogeConfigDir, 'setup_defaults.toml'), configs['setup_defaults.toml'])

  // Write protocol_seed.toml to .data directory
  fs.writeFileSync(path.join(dogeConfigDir, 'protocol_seed.toml'), configs['protocol_seed.toml'])
}
