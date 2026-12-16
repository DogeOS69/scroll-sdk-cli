/* eslint-disable @typescript-eslint/no-explicit-any -- Dynamic YAML/TOML config operations */
import * as toml from '@iarna/toml'
import { confirm } from '@inquirer/prompts'
import { Command, Flags } from '@oclif/core'
import chalk from 'chalk'
import { isAddress } from 'ethers'
import * as yaml from 'js-yaml'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {isDeepStrictEqual} from 'node:util'

import type {EthereumDaFeeSpikeTier} from '../../types/deployment-spec.js'
import type { DogeConfig } from '../../types/doge-config.js'
import type {DstackControllerConfig} from '../../types/dstack-controller.js'

import {
  L1_INTERFACE_RPC_ENDPOINT,
  L2_RPC_ENDPOINT,
  YAML_DUMP_OPTIONS,
} from '../../config/constants.js'
import {CONTRACTS_DEPLOYMENT_BATCH_SIZE, GENESIS_PREDEPLOYS} from '../../constants/deployment.js'
import { DogeConfig as DogeConfigType } from '../../types/doge-config.js'
import {assertSeparateDaProofBuckets} from '../../utils/artifact-bucket-validation.js'
import {assertTopologyUsesProofArtifactStore, proofArtifactStoreFromDogeConfig} from '../../utils/artifact-stores.js'
import {projectDiscoveredAwsValues} from '../../utils/aws-resource-discovery.js'
import {bindAwsServiceAccount} from '../../utils/aws-workload-identity.js'
import {reconcileBlockscoutFrontend} from '../../utils/blockscout-values.js'
import {applyBootnodePublicP2p, validateBootnodePublicP2p} from '../../utils/bootnode-public-p2p.js'
import {HISTORY_SERVICE, frontendHistoryEnv, historyChainConfig, historyConfig} from '../../utils/bridge-history.js'
import {CAPACITY_MANAGER_STATE_PATHS, prepareCapacityManagerIfSelected} from '../../utils/capacity-manager.js'
import {contractsDeploymentGasPrice} from '../../utils/contracts-deployment-gas.js'
import {cubesignerLiveEvidenceProjection, cubesignerPolicyEnvironment, resolveCubesignerPolicy} from '../../utils/cubesigner-policy-receipts.js'
import {loadDeploymentSpec} from '../../utils/deployment-spec-generator.js'
import { loadDogeConfigWithSelection } from '../../utils/doge-config.js'
import {canonicalDogecoinNetwork} from '../../utils/dogecoin-network.js'
import {DSTACK_CONTROLLER_VALUES_FILE, DSTACK_MONITORING_VALUES_FILE, generateDstackControllerValues, generateDstackMonitoringValues, validateDstackControllerConfig} from '../../utils/dstack-controller-values.js'
import {dstackServerConfigChecksum, readDstackCredentials} from '../../utils/dstack-credentials.js'
import {readDstackControllerConfig} from '../../utils/dstack-database.js'
import {verifyDstackAcmCertificate} from '../../utils/dstack-internal-tls.js'
import {ETH_DA_SUBMITTER_RETIRED_ENV, type EthereumDaRuntimeConfig, RETIRED_CUTOVER_STATE_ROOT_MESSAGE, ethDaCutoverEnvProblems, ethereumDaMainnetPolicyErrors, ethereumDaRuntimeEnv, renderEthereumDaFeeSpikeTiers, resolveEthereumDaSubmitterPolicy, validateEthereumDaFeeSpikeTiers} from '../../utils/ethereum-da-runtime.js'
import {ETHEREUM_RPC_KEYS, proofCoordinatorRpcKeys, readEthereumRpcSecretStore, reconcileEthereumRpcSecrets} from '../../utils/ethereum-rpc-secrets.js'
import {projectExistingAlbDirectory, projectSharedAlbValues, readExistingAlbSpec, suppressExistingAlbIngress, validateExistingAlb} from '../../utils/existing-alb.js'
import {feeOracleLiveCapProblems, feeOracleValuesEnv} from '../../utils/fee-oracle-live-policy.js'
import {frontendDepositEnv, readFrontendDepositIdentity, reconcileFrontendConfig, reconcileFrontendProduction} from '../../utils/frontend-deposit-config.js'
import { GenerationTransaction } from '../../utils/generation-transaction.js'
import {ensureGenesisSequencerTransaction} from '../../utils/genesis-sequencer-transaction.js'
import { JsonOutputContext } from '../../utils/json-output.js'
import {
  resolveDogecoinKubernetesEndpoints,
  resolveDogecoinServiceRpcUrl,
} from '../../utils/kubernetes-endpoints.js'
import {isDogecoinMainnet} from '../../utils/mainnet-proof-posture.js'
import { parseHelmUpgradeRecipes } from '../../utils/makefile-helm.js'
import {reconcileMonitoringSlack} from '../../utils/monitoring-slack.js'
import {reconcileMonitoringStatusPage} from '../../utils/monitoring-status-page.js'
import {type OpeningBridgeCustodyEntry, ensureOpeningBridgeCustody} from '../../utils/opening-bridge-custody.js'
import {readPreparedSequencerKms} from '../../utils/preparation-sequencer-kms.js'
import {readOptionalProofAwsConfig} from '../../utils/proof-aws-config.js'
import {resolveProofReceiptSelection} from '../../utils/proof-deployment-contract.js'
import {
  type ResolvedProofIntent,
  resolveProofIntent,
} from '../../utils/proof-intent.js'
import {
  type ReconcileProofKubernetesResult,
  assertProofAwsMatchesTopology,
  reconcileProofKubernetes,
} from '../../utils/proof-kubernetes-reconciler.js'
import {proofTopologyEthereumDaBlobSource} from '../../utils/proof-topology-compiler.js'
import {reconcileDeploymentIngresses} from '../../utils/public-service-ingress.js'
import {archiveRetiredGethValues} from '../../utils/retired-geth.js'
import {archiveRetiredServiceFiles, stripRetiredServiceConfig} from '../../utils/retired-services.js'
import { DOGECOIN_MAINNET_BLOB_ARCHIVE_REQUIRED, buildS3PublicBaseUrl, buildS3PublicPrefixUrl, s3ArchivePublicBaseUrlFindings } from '../../utils/s3-archive.js'
import {reconcileScrollMonitorAlerts, reconcileScrollMonitorAttestationSigner, reconcileScrollMonitorBalances, reconcileScrollMonitorCubesigner, reconcileScrollMonitorFeeSpikeWait, reconcileScrollMonitorGrafana} from '../../utils/scroll-monitor-values.js'
import {CUBESIGNER_REQUEST_CONTRACT_SEQUENCING_CONSENT_V5, CUBESIGNER_REQUEST_CONTRACT_V3, cubesignerRequestContract, sequencerSeedKind, usesSequencingTwoOfTwo} from '../../utils/sequencing-two-of-two.js'
import {validateServiceNetworkPolicy} from '../../utils/service-network-policy.js'
import {
  getRequiredManagedSignerAddress,
  getRequiredManagedSignerConfig,
  isAwsKmsSigner,
  isLocalSigner,
} from '../../utils/signer-roles.js'
import {writeHelmValues} from '../../utils/spec-helm-values.js'
import {specDstackController} from '../../utils/spec-kubernetes-target.js'
import {reconcileScrollMonitorStatusPage} from '../../utils/status-page-values.js'
import {TSO_ALB_EDGE_RECEIPT, reconcileTsoAlbEdge} from '../../utils/tso-alb-edge.js'
import {
  WITHDRAWAL_NATIVE_CONFIG_RELPATH,
  buildWithdrawalDeploymentFacts,
  ensureWithdrawalChartWiring,
  ensureWithdrawalProofActivationSwitch,
  isWithdrawalProofActivationEnv,
  mergeWithdrawalManagedDeploymentBlock,
  stripMigratedWithdrawalEnv,
  withdrawalMigratesSequencerTwoOfTwo,
} from '../../utils/withdrawal-config.js'
import {reconcileWithdrawalSignerValues, withdrawalFeeKms, withdrawalSequencerKms} from '../../utils/withdrawal-signers.js'
import {
  RETH_BOOTNODE_NODEKEY_ENV,
  type ResolvedBootnodeRethConfig,
  applyBootnodeRethValues,
  deriveBootnodeRethEnodeUrl,
  getBootnodeRethResourceName,
  getBootnodeRethValuesFileName,
} from './l2-bootnode-reth.js'
import {
  RETH_NODEKEY_ENV,
  RETH_SIGNER_PRIVATE_KEY_ENV,
  type ResolvedSequencerRethConfig,
  applySequencerRethValues,
  deriveSequencerRethEnodeUrl,
  getSequencerRethResourceName,
  getSequencerRethValuesFileName,
  normalizeSignerMode,
  signerModeToConfig,
} from './l2-sequencer-reth.js'

/** One TSO signer directory entry (WP tsoSigners -> [[tso_signers]]). */
export interface TsoSignerEntry {
  delivery: 'pull' | 'push'
  network: string
  publicKeyOverride: string
  /** Exactly one role today; a list so one key can later serve two scripts. */
  roles: Array<'Attestation' | 'Correctness'>
  signatureMode: 'ecdsa' | 'shadowfork_sentinel'
  /** ML-DSA-65 transport key; set with transportPubkey (dogeos-core #2018). */
  transportMldsaPubkey?: string
  transportPubkey?: string
  /** Push delivery only. */
  uri?: string
}

interface PrepChartGenerationResult {
  proof?: ReconcileProofKubernetesResult
  skippedBootnodeRethInstances: number
  skippedConfig: number
  skippedInstances: number
  skippedProduction: number
  skippedRethInstances: number
  updatedBootnodeRethInstances: number
  updatedConfig: number
  updatedInstances: number
  updatedProduction: number
  updatedRethInstances: number
}

export function applyFrontendEnvFileValues(
  source: string,
  updates: Record<string, unknown>,
): {changed: boolean; content: string} {
  const cleaned = source.replaceAll(/^\s*(?:REACT_APP_DOGE_BRIDGE_ADDRESS|REACT_APP_BRIDGE_API_URI|REACT_APP_ROLLUPSCAN_API_URI|ADMIN_SYSTEM_DASHBOARD_URI)\s*=.*(?:\r?\n|$)/gm, '')
  const lines = cleaned.replaceAll('\r\n', '\n').split('\n')
  while (lines.at(-1) === '') lines.pop()
  const positions = new Map<string, number>()
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^([A-Z][\dA-Z_]*)\s*=\s*(.*)$/)
    if (match) positions.set(match[1], index)
  }

  let changed = cleaned !== source
  for (const [key, rawValue] of Object.entries(updates)) {
    if (rawValue === undefined || rawValue === null) continue
    const rendered = `${key} = ${String(rawValue)}`
    const position = positions.get(key)
    if (position === undefined) {
      lines.push(rendered)
      positions.set(key, lines.length - 1)
      changed = true
    } else if (lines[position] !== rendered) {
      lines[position] = rendered
      changed = true
    }
  }

  return {changed, content: `${lines.join('\n')}\n`}
}

/** Build the deployment-owned external URLs written to frontend-config. */
export function buildFrontendExternalUrlUpdates(
  getConfigValue: (key: string) => unknown,
): Record<string, unknown> {
  return {
    GRAFANA_URI: getConfigValue('frontend.GRAFANA_URI'),
    REACT_APP_EXTERNAL_EXPLORER_URI_ETH: getConfigValue('frontend.EXTERNAL_EXPLORER_URI_ETH'),
    REACT_APP_EXTERNAL_EXPLORER_URI_L1: getConfigValue('frontend.DOGE_EXTERNAL_EXPLORER_URI_L1') ?? getConfigValue('frontend.EXTERNAL_EXPLORER_URI_L1'),
    REACT_APP_EXTERNAL_EXPLORER_URI_L2: getConfigValue('frontend.EXTERNAL_EXPLORER_URI_L2'),
    REACT_APP_EXTERNAL_RPC_URI_L1: getConfigValue('frontend.DOGE_EXTERNAL_RPC_URI_L1') ?? getConfigValue('frontend.EXTERNAL_RPC_URI_L1'),
    REACT_APP_EXTERNAL_RPC_URI_L2: getConfigValue('frontend.EXTERNAL_RPC_URI_L2'),
  }
}

/**
 * The WP tsoSigners are the only attestation registry once onboarded: rotation
 * registration adds keys there and retirement removes them there, while
 * `attestationSigner.external` keeps the original imported set. So the
 * imported signers seed the attestation entries only while WP values have none
 * (initial onboarding); after that every existing attestation entry is kept
 * with a canonical network name and nothing is re-added, so a retired key
 * stays retired. The Correctness (CubeSigner) entry is always rebuilt.
 */
export function mergeTsoSigners(existing: unknown[], built: TsoSignerEntry[]): TsoSignerEntry[] {
  const builtAttestation = built.filter(item => item.roles.includes('Attestation'))
  // Migration to the hybrid transport suite (dogeos-core #2018): an entry from
  // before it has no ML-DSA key, so take the re-imported descriptor's entry for
  // the same attestation key, which carries the new transport pair. An entry
  // with no re-imported descriptor stays as it is, and the WP chart refuses it.
  const migrate = (entry: TsoSignerEntry) => entry.transportMldsaPubkey ? entry
    : builtAttestation.find(item => item.publicKeyOverride.toLowerCase() === String(entry.publicKeyOverride ?? '').toLowerCase()) ?? entry
  const kept = (existing as TsoSignerEntry[]).filter(entry => entry?.roles?.includes('Attestation')).map(entry => migrate({...entry, network: canonicalDogecoinNetwork(entry.network)}))
  const attestation = kept.length > 0 ? kept : builtAttestation
  return [...built.filter(item => !item.roles.includes('Attestation')), ...attestation]
}

/** Render the configured Reth sequencers as a deduplicated trusted-peers CSV. */
export function buildRethInitialTrustedPeers(rethSequencerPeers: string[]): string {
  return [...new Set(rethSequencerPeers.map(peer => peer.trim()).filter(Boolean))].join(',')
}

/**
 * Build the whole TSO signer directory so a missing/stale values array cannot
 * silently drop a signer. The in-cluster CubeSigner is pushed to over its
 * Service. Every imported external attestation signer (active or not, so
 * upcoming rotation keys are already registered) dials out to the TSO: pull
 * delivery, no URI, with both descriptor keys pinned.
 */
export function buildTsoSigners(config: Pick<DogeConfig, 'attestationSigner' | 'cubesigner' | 'network'>): TsoSignerEntry[] {
  const network = canonicalDogecoinNetwork(config.network)
  const cubesignerRoles = config.cubesigner?.roles || []
  if (cubesignerRoles.length > 1) {
    throw new Error('CubeSigner supports exactly one TEE role and one in-cluster deployment')
  }

  const teeSigners: TsoSignerEntry[] = cubesignerRoles.length === 0 ? [] : (() => {
    const publicKeyOverride = cubesignerRoles[0]?.keys?.[0]?.public_key_compressed
    if (!publicKeyOverride) {
      throw new Error(
        'CubeSigner correctness signer requires roles[0].keys[0].public_key_compressed; '
        + 'refresh CubeSigner roles before preparing charts'
      )
    }

    return [{
      delivery: 'push',
      network,
      publicKeyOverride,
      // TSO's public registration contract calls the TEE signer "Correctness".
      // "Tee" is its internal script role and is intentionally not accepted here.
      roles: ['Correctness'],
      signatureMode: 'ecdsa',
      uri: 'http://cubesigner-signer:3000',
    }]
  })()
  const attestationSigners: TsoSignerEntry[] = (config.attestationSigner?.external || []).map(signer => ({
    delivery: 'pull',
    network,
    publicKeyOverride: signer.publicKey,
    roles: ['Attestation'],
    signatureMode: 'ecdsa',
    transportMldsaPubkey: signer.transportMldsaPubkey,
    transportPubkey: signer.transportPubkey,
  }))
  return [...teeSigners, ...attestationSigners]
}

/**
 * Build the non-secret CubeSigner runtime projection owned by prep-charts.
 * Protocol identity is resolved by the signer from the shared canonical
 * protocol context. Reviewed production-policy evidence is projected only
 * when it exists in doge-config; absent evidence stays blank in the production
 * template so /ready fails closed.
 */
export function buildCubesignerPrepEnv(
  config: Pick<DogeConfig, 'cubesigner' | 'network'>,
  deploymentDir?: string,
): Record<string, string> {
  const env: Record<string, string> = {
    DOGEOS_CUBESIGNER_SIGNER_NETWORK: config.network,
    // CubeSigner runs in the same Kubernetes namespace as the TSO. Keep this
    // service-to-service route independent from the deployment's public DNS.
    DOGEOS_CUBESIGNER_SIGNER_TSO_URL: 'http://tso-service:3000',
    NETWORK: config.network,
  }
  Object.assign(env, cubesignerPolicyEnvironment(resolveCubesignerPolicy({deploymentDir,
    keys: (config.cubesigner?.roles ?? []).flatMap(role => role.keys.map(key => ({keyId: key.key_id, materialId: key.material_id, roleId: role.role_id}))),
    network: config.network, scope: 'preparation',
    selection: config.cubesigner,
  })))

  return env
}

/** Upsert prep-owned scalar env values while preserving unrelated entries. */
export function applyCubesignerPrepEnv(
  productionYaml: any,
  desiredEnv: Record<string, string>,
): PrepChartChange[] {
  productionYaml.env ||= []
  const changes: PrepChartChange[] = []
  for (const [envKey, newValue] of Object.entries(desiredEnv)) {
    const envVar = productionYaml.env.find((item: any) => item.name === envKey)
    if (envVar) {
      if (envVar.value !== newValue || envVar.valueFrom !== undefined) {
        const oldValue = envVar.valueFrom === undefined
          ? String(envVar.value)
          : JSON.stringify(envVar.valueFrom)
        delete envVar.valueFrom
        envVar.value = newValue
        changes.push({key: `env.${envKey}`, newValue, oldValue})
      }
    } else {
      productionYaml.env.push({name: envKey, value: newValue})
      changes.push({key: `env.${envKey}`, newValue, oldValue: 'undefined'})
    }
  }

  return changes
}

/** Bind production-policy evidence to the singleton signer's exact key Secret. */
export function ensureCubesignerPolicyKeyBinding(productionYaml: any): PrepChartChange[] {
  productionYaml.env ||= []
  const name = 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_KEY_IDENTIFIER'
  const valueFrom = {
    secretKeyRef: {
      key: 'DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID',
      name: 'cubesigner-signer-env',
    },
  }
  const envVar = productionYaml.env.find((item: any) => item.name === name)
  const oldValue = envVar
    ? JSON.stringify(envVar.valueFrom ?? envVar.value)
    : 'undefined'
  if (envVar && JSON.stringify(envVar.valueFrom) === JSON.stringify(valueFrom) &&
    envVar.value === undefined) {
    return []
  }

  if (envVar) {
    delete envVar.value
    envVar.valueFrom = valueFrom
  } else {
    productionYaml.env.push({name, valueFrom})
  }

  return [{key: `env.${name}`, newValue: JSON.stringify(valueFrom), oldValue}]
}

/** Select the CubeSigner request contract for where output 0 sits: v5 on the
 * sequencing 2-of-2, v3 on a P2PKH sequencing output. Retired labels and the
 * other production label are replaced; an unknown operator value is left
 * untouched, as is other operator-reviewed production-policy evidence. */
export function migrateCubesignerRequestContract(productionYaml: any, sequencingTwoOfTwo = false): PrepChartChange[] {
  const envVar = Array.isArray(productionYaml?.env)
    ? productionYaml.env.find((item: any) =>
        item?.name === 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT')
    : undefined
  const retired = new Set([
    'dogeos-cubesigner-compact-psbt-no-metadata-sign-all-scripts-false-unprefixed-hex-v1',
    'dogeos-cubesigner-psbt-no-metadata-sign-all-scripts-false-unprefixed-hex-v1',
    'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-v2',
  ])
  const current = cubesignerRequestContract(sequencingTwoOfTwo)
  const replaceable = new Set([...retired, CUBESIGNER_REQUEST_CONTRACT_SEQUENCING_CONSENT_V5, CUBESIGNER_REQUEST_CONTRACT_V3])
  if (!envVar || envVar.value === current || !replaceable.has(envVar.value)) return []

  const oldValue = envVar.value
  envVar.value = current
  delete envVar.valueFrom
  return [{
    key: 'env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT',
    newValue: current,
    oldValue,
  }]
}

/** Move known pre-beta.2 CubeSigner SDK evidence to the exact SDK bundled by
 * the beta.2 image. Unknown operator values are left untouched and fail closed
 * at runtime instead of being silently rewritten. */
export function migrateCubesignerPolicySdkVersion(productionYaml: any): PrepChartChange[] {
  const name = 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_SDK_VERSION'
  const envVar = Array.isArray(productionYaml?.env)
    ? productionYaml.env.find((item: any) => item?.name === name)
    : undefined
  const current = '0.4.281'
  if (!envVar || envVar.value !== '0.4.152-0') return []

  const oldValue = envVar.value
  envVar.value = current
  delete envVar.valueFrom
  return [{key: `env.${name}`, newValue: current, oldValue}]
}

/**
 * Strip port from hostname for Kubernetes Ingress
 * Kubernetes Ingress hosts cannot contain port numbers
 * e.g., "localhost:8545" -> "localhost"
 */
function stripPortFromHost(host: string): string {
  if (!host) return host
  // Handle IPv6 addresses like [::1]:8545
  if (host.includes('[')) {
    const bracketEnd = host.indexOf(']')
    if (bracketEnd !== -1 && host[bracketEnd + 1] === ':') {
      return host.slice(0, Math.max(0, bracketEnd + 1))
    }

    return host
  }

  // Handle regular hostname:port
  const colonIndex = host.lastIndexOf(':')
  if (colonIndex !== -1) {
    // Check if what's after the colon is a number (port)
    const potentialPort = host.slice(Math.max(0, colonIndex + 1))
    if (/^\d+$/.test(potentialPort)) {
      return host.slice(0, Math.max(0, colonIndex))
    }
  }

  return host
}

export function shouldSkipL2ContractDeploymentBlockUpdate(
  chartName: string,
  key: string,
  skipL2ContractDeploymentBlock: boolean
): boolean {
  return skipL2ContractDeploymentBlock &&
    key === 'L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK' &&
    (
      chartName.startsWith('l2-bootnode') ||
      chartName.startsWith('l2-rpc') ||
      chartName.startsWith('l2-sequencer')
    )
}

export interface PrepChartChange {
  key: string
  newValue: string
  oldValue: string
}

/** Reconcile the direct Grafana chart ingress shape, including TLS even when
 * the primary hosts list was already correct. */
export function reconcileGrafanaIngressHost(
  ingress: any,
  desiredHost: string | undefined,
): PrepChartChange[] {
  if (!ingress || typeof ingress !== 'object' || !desiredHost) return []
  const sanitizedHost = stripPortFromHost(desiredHost)
  const changes: PrepChartChange[] = []
  if (Array.isArray(ingress.hosts)) {
    for (let index = 0; index < ingress.hosts.length; index++) {
      if (typeof ingress.hosts[index] !== 'string' || ingress.hosts[index] === sanitizedHost) continue
      changes.push({
        key: `grafana.ingress.hosts[${index}]`,
        newValue: sanitizedHost,
        oldValue: ingress.hosts[index],
      })
      ingress.hosts[index] = sanitizedHost
    }
  }

  if (Array.isArray(ingress.tls)) {
    const desiredTlsHosts = [sanitizedHost]
    for (let index = 0; index < ingress.tls.length; index++) {
      const tlsEntry = ingress.tls[index]
      if (!tlsEntry || typeof tlsEntry !== 'object' || !Array.isArray(tlsEntry.hosts)) continue
      if (JSON.stringify(tlsEntry.hosts) === JSON.stringify(desiredTlsHosts)) continue
      changes.push({
        key: `grafana.ingress.tls[${index}].hosts`,
        newValue: JSON.stringify(desiredTlsHosts),
        oldValue: JSON.stringify(tlsEntry.hosts),
      })
      tlsEntry.hosts = desiredTlsHosts
    }
  }

  return changes
}

/** Remove values files for the retired in-cluster attestation-signer chart. */
export function removeRetiredAttestationSignerValues(valuesDir: string): string[] {
  if (!fs.existsSync(valuesDir)) return []
  const removed: string[] = []
  for (const file of fs.readdirSync(valuesDir)) {
    if (!/^attestation-signer-production(?:-\d+)?\.yaml$/.test(file)) continue
    fs.rmSync(path.join(valuesDir, file))
    removed.push(file)
  }

  return removed.sort()
}

/** Remove obsolete multi-instance CubeSigner values generated by older CLIs. */
export function removeRetiredCubesignerInstanceValues(valuesDir: string): string[] {
  if (!fs.existsSync(valuesDir)) return []
  const removed: string[] = []
  for (const file of fs.readdirSync(valuesDir)) {
    if (!/^cube(?:signer-){2}production-\d+\.yaml$/.test(file)) continue
    fs.rmSync(path.join(valuesDir, file))
    removed.push(file)
  }

  return removed.sort()
}

const FEE_ORACLE_LEGACY_CONFIGMAP_PREFIXES = [
  'DOGEOS_FEE_ORACLE_DOGECOIN__',
  'DOGEOS_FEE_ORACLE_CELESTIA__',
  'DOGEOS_FEE_ORACLE_THRESHOLDS__',
  'DOGEOS_FEE_ORACLE_DEPLOYMENT__',
]

const FEE_ORACLE_LEGACY_CONFIGMAP_KEYS = new Set([
  // Historical typo: the service prefix has one trailing underscore; the
  // additional underscore leaves an unknown top-level Figment key.
  'DOGEOS_FEE_ORACLE__ETHEREUM_DA__CONTRACT_WRITE_MODE',
  'DOGEOS_FEE_ORACLE_PRICE_ORACLE__UPDATE_ON_EACH_CYCLE',
])

function ensureNamedSecretRef(productionYaml: any, secretName: string, changes: PrepChartChange[]): void {
  productionYaml.envFrom ||= []
  if (!Array.isArray(productionYaml.envFrom)) return
  if (productionYaml.envFrom.some((item: any) => item?.secretRef?.name === secretName)) return

  productionYaml.envFrom.push({ secretRef: { name: secretName } })
  changes.push({ key: `envFrom.${secretName}`, newValue: 'present', oldValue: 'missing' })
}

export function scrubFeeOracleLegacyValues(productionYaml: any): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const envData = productionYaml.configMaps?.env?.data

  if (envData && typeof envData === 'object') {
    for (const key of Object.keys(envData)) {
      if (
        FEE_ORACLE_LEGACY_CONFIGMAP_KEYS.has(key) ||
        FEE_ORACLE_LEGACY_CONFIGMAP_PREFIXES.some(prefix => key.startsWith(prefix))
      ) {
        const oldValue = envData[key]
        delete envData[key]
        changes.push({
          key: `configMaps.env.data.${key}`,
          newValue: 'removed',
          oldValue: String(oldValue ?? 'undefined'),
        })
      }
    }
  }

  if (Array.isArray(productionYaml.env)) {
    const nextEnv = productionYaml.env.filter((item: any) => typeof item?.name !== 'string' || !item.name.startsWith('FEE_ORACLE_'))
    if (nextEnv.length !== productionYaml.env.length) {
      for (const item of productionYaml.env) {
        if (typeof item?.name === 'string' && item.name.startsWith('FEE_ORACLE_')) {
          changes.push({
            key: `env.${item.name}`,
            newValue: 'removed',
            oldValue: String(item.value ?? 'undefined'),
          })
        }
      }

      productionYaml.env = nextEnv
    }
  }

  return changes
}

/** Pass deploy.sh controls through its environment, including existing SDK values. */
export function applyContractsDeploymentEnv(productionYaml: any, overhead: unknown): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const env = productionYaml.configMaps?.['contracts-deployment-env']?.data
  const price = contractsDeploymentGasPrice(overhead)
  if (!env) return changes

  for (const [key, value] of Object.entries({BATCH_SIZE: CONTRACTS_DEPLOYMENT_BATCH_SIZE, ETH_GAS_PRICE: price})) {
    if (env[key] === value) continue
    changes.push({key: `contracts ${key}`, newValue: value ?? 'automatic', oldValue: String(env[key] ?? 'automatic')})
    if (value === undefined) delete env[key]
    else env[key] = value
  }

  return changes
}

export function applyConfigMapEnvValues(
  productionYaml: any,
  envValues: Record<string, string | undefined>
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const envData = productionYaml.configMaps?.env?.data
  if (!envData || typeof envData !== 'object') return changes

  for (const [envKey, newValue] of Object.entries(envValues)) {
    if (newValue === undefined || newValue === null || String(newValue).trim() === '') continue

    const oldValue = envData[envKey]
    if (oldValue !== newValue) {
      envData[envKey] = newValue
      changes.push({
        key: `configMaps.env.data.${envKey}`,
        newValue,
        oldValue: String(oldValue ?? 'undefined'),
      })
    }
  }

  return changes
}

export function applyFeeOracleCurrentEnv(
  productionYaml: any,
  envValues: Record<string, string | undefined>
): PrepChartChange[] {
  return applyConfigMapEnvValues(productionYaml, envValues)
}

export function buildFeeOraclePrepEnv(input: {
  ethereumDaRpcUrl: string | undefined
  gasOracleContract: string | undefined
  l2ChainId: number | string | undefined
  l2RpcUrl: string | undefined
}): Record<string, string | undefined> {
  return {
    DOGEOS_FEE_ORACLE_ETHEREUM_DA__ETH_RPC_URL: input.ethereumDaRpcUrl,
    DOGEOS_FEE_ORACLE_L2__CHAIN_ID: input.l2ChainId === undefined ? undefined : String(input.l2ChainId),
    DOGEOS_FEE_ORACLE_L2__GAS_ORACLE_CONTRACT: input.gasOracleContract,
    DOGEOS_FEE_ORACLE_L2__RPC_URL: input.l2RpcUrl,
  }
}

export function buildEthDaSubmitterPrepEnv(input: {
  batch?: Pick<NonNullable<NonNullable<DogeConfig['ethereumDa']>['batch']>, 'cutover'> | undefined
  chain?: NonNullable<DogeConfig['ethereumDa']>['chain']
  ethereumRpcUrl: string | undefined
  feeSpikeTiers?: readonly EthereumDaFeeSpikeTier[]
  l2RpcUrl: string | undefined
  l2StartBlockNumber?: number | string | undefined
  maxPendingBlobTxs?: number | string
  runtime?: EthereumDaRuntimeConfig
  s3Bucket?: string | undefined
  s3Enabled?: boolean | string | undefined
  s3EndpointUrl?: string | undefined
  s3ForcePathStyle?: boolean | string | undefined
  s3KeyPrefix?: string | undefined
  s3Region?: string | undefined
}): Record<string, string | undefined> {
  const policy = resolveEthereumDaSubmitterPolicy(input.chain === 'mainnet' ? 'mainnet' : undefined, input.runtime, input.maxPendingBlobTxs)
  const env: Record<string, string | undefined> = {
    DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_JSON_PATH: '/app/genesis/genesis.json',
    DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL: input.ethereumRpcUrl,
    DOGEOS_ETH_DA_SUBMITTER_L2__RPC_URL: input.l2RpcUrl,
    DOGEOS_ETH_DA_SUBMITTER_L2__START_BLOCK_NUMBER: optionalConfigString(input.l2StartBlockNumber),
    DOGEOS_ETH_DA_SUBMITTER_PROTOCOL_CONTEXT_JSON: '/app/protocol_context.json',
    DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS: optionalConfigString(policy.maxPendingBlobTxs),
    ...ethereumDaRuntimeEnv(policy.runtime),
  }
  if (input.feeSpikeTiers !== undefined) {
    env.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__FEE_SPIKE_TIERS = renderEthereumDaFeeSpikeTiers(input.feeSpikeTiers)
  }

  const {batch} = input
  if (batch) {
    const {cutover} = batch

    if (cutover) {
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__ENDPOINT_BLOCK_HASH = optionalConfigString(cutover.endpointBlockHash)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_HASH = optionalConfigString(cutover.lastBatchHash)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX = optionalConfigString(cutover.lastBatchIndex)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__NEXT_RELAYED_DEPOSIT_INDEX = optionalConfigString(cutover.nextRelayedDepositIndex)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__NEXT_WITHDRAW_INDEX = optionalConfigString(cutover.nextWithdrawIndex)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__RELAYED_DEPOSIT_QUEUE_HASH = optionalConfigString(cutover.relayedDepositQueueHash)
      env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__WITHDRAW_ROOT = optionalConfigString(cutover.withdrawRoot)
    }
  }

  if (input.s3Enabled !== undefined) {
    const s3Enabled = truthyConfigValue(input.s3Enabled)
    env.DOGEOS_ETH_DA_SUBMITTER_S3__ENABLED = s3Enabled ? 'true' : 'false'

    if (s3Enabled) {
      env.DOGEOS_ETH_DA_SUBMITTER_S3__BUCKET = optionalConfigString(input.s3Bucket)
      env.DOGEOS_ETH_DA_SUBMITTER_S3__REGION = optionalConfigString(input.s3Region)
      env.DOGEOS_ETH_DA_SUBMITTER_S3__KEY_PREFIX = optionalConfigString(input.s3KeyPrefix)
      env.DOGEOS_ETH_DA_SUBMITTER_S3__ENDPOINT_URL = optionalConfigString(input.s3EndpointUrl)
      env.DOGEOS_ETH_DA_SUBMITTER_S3__FORCE_PATH_STYLE = optionalConfigString(input.s3ForcePathStyle)
    }
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete env[key]
    }
  }

  return env
}

export function applyEthDaSubmitterInitialBatchSidecar(
  productionYaml: any,
  _initialBatchSidecarJson?: string
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const envData = productionYaml.configMaps?.env?.data
  if (envData?.DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON !== undefined) {
    const oldValue = envData.DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON
    delete envData.DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON
    changes.push({
      key: 'configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON',
      newValue: 'removed',
      oldValue: String(oldValue),
    })
  }

  if (productionYaml.configMaps?.['initial-batch'] !== undefined) {
    const oldValue = JSON.stringify(productionYaml.configMaps['initial-batch'])
    delete productionYaml.configMaps['initial-batch']
    changes.push({ key: 'configMaps.initial-batch', newValue: 'removed', oldValue })
  }

  if (productionYaml.persistence?.['initial-batch'] !== undefined) {
    const oldValue = JSON.stringify(productionYaml.persistence['initial-batch'])
    delete productionYaml.persistence['initial-batch']
    changes.push({ key: 'persistence.initial-batch', newValue: 'removed', oldValue })
  }

  return changes
}

function truthyConfigValue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true')
}

function isConfiguredValue(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== ''
}

function optionalConfigString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const stringValue = String(value)
  return stringValue.trim() === '' ? undefined : stringValue
}

function pushConfigValidationError(errors: string[], path: string, message: string): void {
  errors.push(`${path}: ${message}`)
}

function validateRequiredBytes32Config(errors: string[], path: string, value: unknown): void {
  if (!isConfiguredValue(value) || !/^0x[\dA-Fa-f]{64}$/.test(String(value))) {
    pushConfigValidationError(errors, path, 'must be a 32-byte 0x-prefixed hex string')
  }
}

function validateOptionalIntegerConfig(
  errors: string[],
  path: string,
  value: unknown,
  minimum: number,
  description: string
): void {
  if (value === undefined || value === null) return
  if (String(value).trim() === '') {
    pushConfigValidationError(errors, path, `must be ${description}`)
    return
  }

  const parsedValue = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsedValue) || parsedValue < minimum) {
    pushConfigValidationError(errors, path, `must be ${description}`)
  }
}

function validateRequiredIntegerConfig(
  errors: string[],
  path: string,
  value: unknown,
  minimum: number,
  description: string
): void {
  if (!isConfiguredValue(value)) {
    pushConfigValidationError(errors, path, `must be ${description}`)
    return
  }

  validateOptionalIntegerConfig(errors, path, value, minimum, description)
}

function validateOptionalNonEmptyStringConfig(errors: string[], path: string, value: unknown): void {
  if (value === undefined || value === null) return
  if (String(value).trim() === '') {
    pushConfigValidationError(errors, path, 'must not be empty')
  }
}

export function validateDogeConfigEthereumDaForPrep(ethereumDa: DogeConfig['ethereumDa'] | undefined, dogecoinNetwork?: unknown): void {
  const errors = ethereumDaMainnetPolicyErrors(
    ethereumDa?.chain ?? (String(ethereumDa?.chainId) === '1' ? 'mainnet' : undefined),
    ethereumDa, ethereumDa?.publish?.maxPendingBlobTxs,
  ).map(error => error.message)
  const batch = ethereumDa?.batch
  const cutover = batch?.cutover
  const hasCutover = cutover !== undefined
  const hasL2StartBlockNumber = isConfiguredValue(ethereumDa?.l2StartBlockNumber)

  validateOptionalIntegerConfig(errors, 'ethereumDa.l2StartBlockNumber', ethereumDa?.l2StartBlockNumber, 0, 'a non-negative integer')
  if (hasCutover && !hasL2StartBlockNumber) {
    pushConfigValidationError(errors, 'ethereumDa.l2StartBlockNumber', 'must be set when ethereumDa.batch.cutover is set')
  }

  if (!hasCutover && hasL2StartBlockNumber) {
    pushConfigValidationError(errors, 'ethereumDa.batch.cutover', 'must be set when ethereumDa.l2StartBlockNumber is set')
  }

  if (batch) {
    if (batch.compression !== undefined && !['auto', 'none'].includes(String(batch.compression))) {
      pushConfigValidationError(errors, 'ethereumDa.batch.compression', 'must be auto or none')
    }

    for (const [field, value] of [
      ['genesisBatchHash', batch.genesisBatchHash],
      ['genesisNextRelayedDepositIndex', batch.genesisNextRelayedDepositIndex],
      ['genesisNextWithdrawIndex', batch.genesisNextWithdrawIndex],
      ['genesisRelayedDepositQueueHash', batch.genesisRelayedDepositQueueHash],
      ['genesisStateRoot', batch.genesisStateRoot],
      ['genesisWithdrawRoot', batch.genesisWithdrawRoot],
      ['minCodecVersion', batch.minCodecVersion],
    ] as const) {
      if (value !== undefined) {
        pushConfigValidationError(
          errors,
          `ethereumDa.batch.${field}`,
          'has been removed from dogeos-core; remove this field and use protocol_context.json plus execution genesis authority',
        )
      }
    }

    if (batch.initialBatchSidecarJson !== undefined) {
      pushConfigValidationError(
        errors,
        'ethereumDa.batch.initialBatchSidecarJson',
        'has been removed from dogeos-core; remove this field and use the persisted cutover frontier instead',
      )
    }

    validateOptionalIntegerConfig(errors, 'ethereumDa.batch.maxBlocksPerChunk', batch.maxBlocksPerChunk, 1, 'a positive integer')
    validateOptionalIntegerConfig(errors, 'ethereumDa.batch.maxChunksPerBatch', batch.maxChunksPerBatch, 1, 'a positive integer')
    validateOptionalIntegerConfig(errors, 'ethereumDa.batch.maxL2GasPerChunk', batch.maxL2GasPerChunk, 1, 'a positive integer')
    validateOptionalIntegerConfig(errors, 'ethereumDa.batch.maxUncompressedBatchBytesSize', batch.maxUncompressedBatchBytesSize, 1, 'a positive integer')
    if (cutover) {
      validateRequiredIntegerConfig(errors, 'ethereumDa.batch.cutover.lastBatchIndex', cutover.lastBatchIndex, 0, 'a non-negative integer')
      validateRequiredIntegerConfig(errors, 'ethereumDa.batch.cutover.nextRelayedDepositIndex', cutover.nextRelayedDepositIndex, 0, 'a non-negative integer')
      validateRequiredIntegerConfig(errors, 'ethereumDa.batch.cutover.nextWithdrawIndex', cutover.nextWithdrawIndex, 0, 'a non-negative integer')
      validateRequiredBytes32Config(errors, 'ethereumDa.batch.cutover.lastBatchHash', cutover.lastBatchHash)
      validateRequiredBytes32Config(errors, 'ethereumDa.batch.cutover.relayedDepositQueueHash', cutover.relayedDepositQueueHash)
      validateRequiredBytes32Config(errors, 'ethereumDa.batch.cutover.endpointBlockHash', cutover.endpointBlockHash)
      if (cutover.stateRoot !== undefined) {
        pushConfigValidationError(errors, 'ethereumDa.batch.cutover.stateRoot', RETIRED_CUTOVER_STATE_ROOT_MESSAGE)
      }

      validateRequiredBytes32Config(errors, 'ethereumDa.batch.cutover.withdrawRoot', cutover.withdrawRoot)
    }
  }

  const publish = ethereumDa?.publish
  if (publish) {
    validateOptionalNonEmptyStringConfig(errors, 'ethereumDa.publish.budgetWindow', publish.budgetWindow)
    validateEthereumDaFeeSpikeTiers(publish.feeSpikeTiers, (_path, message) => errors.push(message))
    validateOptionalIntegerConfig(errors, 'ethereumDa.publish.highBacklogThreshold', publish.highBacklogThreshold, 1, 'a positive integer')
    validateOptionalNonEmptyStringConfig(errors, 'ethereumDa.publish.maxBatchWait', publish.maxBatchWait)
    validateOptionalIntegerConfig(errors, 'ethereumDa.publish.maxBlobsPerTx', publish.maxBlobsPerTx, 1, 'a positive integer')
    validateOptionalNonEmptyStringConfig(errors, 'ethereumDa.publish.maxLivenessDelay', publish.maxLivenessDelay)
    validateOptionalIntegerConfig(errors, 'ethereumDa.publish.maxPendingBlobTxs', publish.maxPendingBlobTxs, 1, 'a positive integer')
    validateOptionalIntegerConfig(errors, 'ethereumDa.publish.targetBlobsPerTx', publish.targetBlobsPerTx, 1, 'a positive integer')
  }

  const s3Archive = ethereumDa?.blobArchive?.s3
  if (truthyConfigValue(s3Archive?.enabled)) {
    validateOptionalNonEmptyStringConfig(errors, 'ethereumDa.blobArchive.s3.bucket', s3Archive?.bucket)
    validateOptionalNonEmptyStringConfig(errors, 'ethereumDa.blobArchive.s3.region', s3Archive?.region)
    if (!isConfiguredValue(s3Archive?.bucket)) {
      pushConfigValidationError(errors, 'ethereumDa.blobArchive.s3.bucket', 'must be set when S3 blob archive is enabled')
    }

    if (!isConfiguredValue(s3Archive?.region)) {
      pushConfigValidationError(errors, 'ethereumDa.blobArchive.s3.region', 'must be set when S3 blob archive is enabled')
    }

    errors.push(...s3ArchivePublicBaseUrlFindings({
      bucket: optionalConfigString(s3Archive?.bucket),
      keyPrefix: optionalConfigString(s3Archive?.keyPrefix),
      publicBaseUrl: optionalConfigString(s3Archive?.publicBaseUrl),
      region: optionalConfigString(s3Archive?.region),
    }).errors)
  } else if (isDogecoinMainnet(dogecoinNetwork)) {
    pushConfigValidationError(errors, 'ethereumDa.blobArchive.s3.enabled', DOGECOIN_MAINNET_BLOB_ARCHIVE_REQUIRED)
  }

  if (errors.length > 0) {
    throw new Error(`Invalid doge-config Ethereum DA config:\n- ${errors.join('\n- ')}`)
  }
}

export function buildL1InterfaceBlobSourcePrepEnv(input: {
  beaconRpcUrl: string | undefined
  s3KeyPrefix?: string | undefined
  s3PublicBaseUrl?: string | undefined
}): Record<string, string | undefined> {
  return {
    DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX: optionalConfigString(input.s3KeyPrefix),
    DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL: optionalConfigString(input.s3PublicBaseUrl),
    DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL: input.beaconRpcUrl,
  }
}

export function buildWithdrawalBlobSourcePrepEnv(input: {
  beaconRpcUrl: string | undefined
  s3KeyPrefix?: string | undefined
  s3PublicBaseUrl?: string | undefined
}): Record<string, string | undefined> {
  return {
    DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX: optionalConfigString(input.s3KeyPrefix),
    DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL: optionalConfigString(input.s3PublicBaseUrl),
    DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL: input.beaconRpcUrl,
  }
}

export function getEthereumDaS3PublicBaseUrl(s3Archive: NonNullable<NonNullable<NonNullable<DogeConfig['ethereumDa']>['blobArchive']>['s3']> | undefined): string | undefined {
  if (!truthyConfigValue(s3Archive?.enabled)) return undefined
  return buildS3PublicBaseUrl(s3Archive ?? {})
}

export function getEthereumDaS3PublicBlobUrl(s3Archive: NonNullable<NonNullable<NonNullable<DogeConfig['ethereumDa']>['blobArchive']>['s3']> | undefined): string | undefined {
  if (!truthyConfigValue(s3Archive?.enabled)) return undefined
  return buildS3PublicPrefixUrl(s3Archive ?? {})
}

export function applyRethBlobS3Url(
  productionYaml: any,
  blobS3Url: string | undefined = ''
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  productionYaml.reth ||= {}
  const nextValue = blobS3Url
  const oldValue = productionYaml.reth.blobS3Url
  if (oldValue !== nextValue) {
    productionYaml.reth.blobS3Url = nextValue
    changes.push({
      key: 'reth.blobS3Url',
      newValue: nextValue,
      oldValue: String(oldValue ?? 'undefined'),
    })
  }

  return changes
}

export function applyRethFeeRecipient(productionYaml: any, feeVaultAddress: unknown): PrepChartChange[] {
  if (typeof feeVaultAddress !== 'string' || !isAddress(feeVaultAddress) || /^0x0{40}$/i.test(feeVaultAddress)) {
    throw new Error('contracts.overrides.L2_TX_FEE_VAULT must be a valid nonzero address for Reth')
  }

  productionYaml.reth ||= {}
  productionYaml.reth.sequencer ||= {}
  const oldValue = productionYaml.reth.sequencer.feeRecipient
  if (oldValue === feeVaultAddress) return []
  productionYaml.reth.sequencer.feeRecipient = feeVaultAddress
  return [{key: 'reth.sequencer.feeRecipient', newValue: feeVaultAddress, oldValue: String(oldValue ?? 'undefined')}]
}

export function applyRethNetworkId(
  productionYaml: any,
  networkId: string | undefined,
): PrepChartChange[] {
  if (networkId === undefined) return []

  productionYaml.reth ||= {}
  const oldValue = productionYaml.reth.networkId
  if (oldValue === networkId) return []

  productionYaml.reth.networkId = networkId
  return [{
    key: 'reth.networkId',
    newValue: networkId,
    oldValue: String(oldValue ?? 'undefined'),
  }]
}

export interface RethExtraArgsSnapshot {
  present: boolean
  value?: unknown
}

/**
 * Reth extraArgs are an operator-owned escape hatch, not prep-charts input.
 * Snapshot them before reconciling generated runtime fields so current and
 * future helpers cannot accidentally add, replace, or remove the value.
 */
export function snapshotRethExtraArgs(productionYaml: any): RethExtraArgsSnapshot {
  const reth = productionYaml?.reth
  const present = Boolean(reth && typeof reth === 'object' && Object.hasOwn(reth, 'extraArgs'))
  return {
    present,
    ...(present ? {value: structuredClone(reth.extraArgs)} : {}),
  }
}

export function restoreRethExtraArgs(
  productionYaml: any,
  snapshot: RethExtraArgsSnapshot,
): void {
  if (snapshot.present) {
    productionYaml.reth ||= {}
    productionYaml.reth.extraArgs = structuredClone(snapshot.value)
    return
  }

  if (productionYaml?.reth && typeof productionYaml.reth === 'object') {
    delete productionYaml.reth.extraArgs
  }
}

export function resolveRethP2PNetworkId(
  dogeConfig: Pick<DogeConfig, 'reth'>,
  configuredL2ChainId: unknown,
): string | undefined {
  const configuredNetworkId = dogeConfig.reth?.networkId ?? configuredL2ChainId
  if (configuredNetworkId === undefined || configuredNetworkId === null) return undefined

  const networkId = String(configuredNetworkId).trim()
  if (!/^\d+$/.test(networkId)) {
    throw new Error(`reth.networkId must be a decimal integer, got: ${JSON.stringify(configuredNetworkId)}`)
  }

  return networkId
}

export function isL2RethRpcChart(chartName: string): boolean {
  return chartName === 'l2-reth-rpc' || chartName === 'l2-reth-rpc-public'
}

export function isL2RethBlobS3Chart(chartName: string): boolean {
  return chartName === 'l2-reth-bootnode' ||
    chartName === 'l2-reth-sequencer' ||
    isL2RethRpcChart(chartName)
}

export function getProductionChartName(fileName: string): string {
  return fileName.replace(/-production(-\d+)?\.yaml$/, '')
}

export function getL2RethRpcIngressConfigKey(
  chartName: string,
  ingressKey: string
): string | undefined {
  if (!isL2RethRpcChart(chartName)) return undefined
  return ingressKey === 'websocket' ? 'RPC_GATEWAY_WS_HOST' : 'RPC_GATEWAY_HOST'
}

export function applyL2RethRpcRuntimeValues(
  productionYaml: any,
  values: {
    blobS3Url: string | undefined
    l1Url: string
    networkId: string | undefined
    trustedPeers: string
  }
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  productionYaml.reth ||= {}

  for (const [key, newValue] of Object.entries({
    l1Url: values.l1Url,
    trustedPeers: values.trustedPeers,
  })) {
    if (newValue === undefined || productionYaml.reth[key] === newValue) continue
    const oldValue = productionYaml.reth[key]
    productionYaml.reth[key] = newValue
    changes.push({
      key: `reth.${key}`,
      newValue,
      oldValue: String(oldValue ?? 'undefined'),
    })
  }

  changes.push(
    ...applyRethNetworkId(productionYaml, values.networkId),
    ...applyRethBlobS3Url(productionYaml, values.blobS3Url),
  )
  return changes
}

/** The TSO's only public routes: health and the transport-signed signer routes. */
export const TSO_PUBLIC_INGRESS_PATHS = [
  {path: '/health', pathType: 'Exact'},
  {path: '/signer', pathType: 'Prefix'},
] as const

/**
 * Reconcile every enabled TSO ingress host to the public-edge allowlist.
 * Existing values arrays override the chart default, so an older `/` route
 * would otherwise keep /propose, /register-*, /status and the unprefixed
 * callbacks public. Hosts, TLS and controller annotations are preserved.
 */
export function applyTsoPublicEdgePaths(productionYaml: any): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const ingresses = productionYaml.ingress
  if (!ingresses || typeof ingresses !== 'object') return changes
  for (const [ingressKey, ingress] of Object.entries(ingresses as Record<string, any>)) {
    if (!ingress || typeof ingress !== 'object' || ingress.enabled === false || !Array.isArray(ingress.hosts)) continue
    for (const [index, host] of ingress.hosts.entries()) {
      if (!host || typeof host !== 'object') continue
      const desired = TSO_PUBLIC_INGRESS_PATHS.map(entry => ({...entry}))
      if (JSON.stringify(host.paths) === JSON.stringify(desired)) continue
      changes.push({key: `ingress.${ingressKey}.hosts[${index}].paths`, newValue: JSON.stringify(desired), oldValue: JSON.stringify(host.paths ?? null)})
      host.paths = desired
    }
  }

  return changes
}

export function applyL2RethRpcPublicIngressPolicy(productionYaml: any): PrepChartChange[] {
  const previous = JSON.stringify(productionYaml.ingress)
  reconcileDeploymentIngresses(productionYaml, 'l2-reth-rpc-public', false)
  return previous === JSON.stringify(productionYaml.ingress) ? [] : [{key: 'ingress', newValue: 'ALB', oldValue: 'previous controller settings'}]
}

export function removeL2GethBlobS3ExtraParams(productionYaml: any): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const envData = productionYaml.configMaps?.env?.data
  if (!envData || typeof envData !== 'object') return changes

  if ('L2GETH_EXTRA_PARAMS' in envData) {
    const oldValue = envData.L2GETH_EXTRA_PARAMS
    delete envData.L2GETH_EXTRA_PARAMS
    changes.push({
      key: 'configMaps.env.data.L2GETH_EXTRA_PARAMS',
      newValue: 'removed',
      oldValue: String(oldValue),
    })
  }

  return changes
}

export function removeConfigMapEnvKeys(
  productionYaml: any,
  envKeys: string[]
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  const envData = productionYaml.configMaps?.env?.data
  if (!envData || typeof envData !== 'object') return changes

  for (const envKey of envKeys) {
    if (!(envKey in envData)) continue

    const oldValue = envData[envKey]
    delete envData[envKey]
    changes.push({
      key: `configMaps.env.data.${envKey}`,
      newValue: 'removed',
      oldValue: String(oldValue ?? 'undefined'),
    })
  }

  return changes
}

export function scrubL1InterfaceRetiredEnv(productionYaml: any): PrepChartChange[] {
  return removeConfigMapEnvKeys(productionYaml, [
    'DOGEOS_L1_INTERFACE_CHAIN_ID',
    'DOGEOS_L1_INTERFACE_ETHEREUM_DA__ETH_CHAIN_ID',
    'DOGEOS_L1_INTERFACE_ETHEREUM_DA__L2_CHAIN_ID',
    'DOGEOS_L1_INTERFACE_INITIAL_SYSTEM_SIGNER',
    'DOGEOS_L1_INTERFACE_L1_CHAIN_ID',
    'DOGEOS_L1_INTERFACE_L1_MESSAGE_QUEUE_ADDRESS',
    'DOGEOS_L1_INTERFACE_L1_MESSAGE_QUEUE_V2_ADDRESS',
    'DOGEOS_L1_INTERFACE_L2_MESSENGER_ADDRESS',
    'DOGEOS_L1_INTERFACE_L2_MOAT_CONTRACT_ADDRESS',
    'DOGEOS_L1_INTERFACE_REPLAY_READ__P2PKH_VERSIONED_ENVELOPE_START_WITHDRAW_INDEX',
    'DOGEOS_L1_INTERFACE_SCROLL_CHAIN_ADDRESS',
    'DOGEOS_L1_INTERFACE_SCROLL_MESSENGER_ADDRESS',
    'DOGEOS_L1_INTERFACE_SYSTEM_CONFIG_ADDRESS',
  ])
}

export function scrubEthDaSubmitterRetiredEnv(productionYaml: any): PrepChartChange[] {
  return removeConfigMapEnvKeys(productionYaml, [...ETH_DA_SUBMITTER_RETIRED_ENV])
}

export function removeEnvArrayKeys(
  productionYaml: any,
  envKeys: string[]
): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  if (!Array.isArray(productionYaml.env)) return changes

  const envKeySet = new Set(envKeys)
  const nextEnv = []
  for (const item of productionYaml.env) {
    if (typeof item?.name === 'string' && envKeySet.has(item.name)) {
      changes.push({
        key: `env.${item.name}`,
        newValue: 'removed',
        oldValue: String(item.value ?? 'undefined'),
      })
      continue
    }

    nextEnv.push(item)
  }

  if (nextEnv.length !== productionYaml.env.length) {
    productionYaml.env = nextEnv
  }

  return changes
}

export function ensureConfigMapFileMount(
  productionYaml: any,
  key: string,
  mountPath: string,
  name: string,
): PrepChartChange[] {
  productionYaml.persistence ||= {}
  const expected = {
    enabled: true,
    mountPath,
    name,
    readOnly: true,
    subPath: path.basename(mountPath),
    type: 'configMap',
  }
  const oldValue = productionYaml.persistence[key]
  if (JSON.stringify(oldValue) === JSON.stringify(expected)) return []

  productionYaml.persistence[key] = expected
  return [{
    key: `persistence.${key}`,
    newValue: JSON.stringify(expected),
    oldValue: JSON.stringify(oldValue ?? 'undefined'),
  }]
}

const WITHDRAWAL_LEGACY_PROOF_ENV_KEYS = new Set([
  'DOGEOS_WITHDRAWAL_COORDINATOR_POLL_INTERVAL_SECS',
  'DOGEOS_WITHDRAWAL_PROVING_MODE',
  'DOGEOS_WITHDRAWAL_SCROLL_PROOF_INPUT_POLICY',
  'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__PROOF_MODE',
  'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__VERIFICATION_POLICY',
  'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__VERIFIER_IMPORT_MODE',
])

const WITHDRAWAL_LEGACY_PROOF_ENV_PREFIXES = [
  'DOGEOS_WITHDRAWAL_PROOF_ARTIFACT_TRANSPORT__',
  'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__',
  'DOGEOS_WITHDRAWAL_PROOF_TASK_POLICY__',
  'DOGEOS_WITHDRAWAL_PROOF_EXECUTION_WORKER__',
  'DOGEOS_WITHDRAWAL_PROOF_SYSTEM__',
  'DOGEOS_WITHDRAWAL_PROOF_WORK_API__',
  'DOGEOS_WITHDRAWAL_LOCAL_BRIDGE_PROOF_RUNTIME__',
  'DOGEOS_WITHDRAWAL_SCROLL_WORKER_API__',
]

/** Remove retired fields and proof settings now owned by WithdrawalProcessor.toml. */
export function scrubWithdrawalLegacyProofEnv(productionYaml: any): PrepChartChange[] {
  const changes: PrepChartChange[] = []
  if (!Array.isArray(productionYaml.env)) return changes

  const nextEnv = []
  for (const item of productionYaml.env) {
    const name = typeof item?.name === 'string' ? item.name : ''
    const retired = !isWithdrawalProofActivationEnv(name) && (
      WITHDRAWAL_LEGACY_PROOF_ENV_KEYS.has(name)
      || WITHDRAWAL_LEGACY_PROOF_ENV_PREFIXES.some(prefix => name.startsWith(prefix))
    )
    if (retired) {
      changes.push({
        key: `env.${name}`,
        newValue: 'removed',
        oldValue: String(item.value ?? 'undefined'),
      })
      continue
    }

    nextEnv.push(item)
  }

  if (nextEnv.length !== productionYaml.env.length) productionYaml.env = nextEnv
  return changes
}

export default class SetupPrepCharts extends Command {
  static override description = 'Validate Makefile and prepare Helm charts for Scroll SDK'

  static override examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --spec deployment-spec.yaml',
    '<%= config.bin %> <%= command.id %> --dstack-only --non-interactive',
    '<%= config.bin %> <%= command.id %> --dogecoin-only --non-interactive',
    '<%= config.bin %> <%= command.id %> --github-username=your-username --github-token=your-token',
    '<%= config.bin %> <%= command.id %> --values-dir=./custom-values',
    '<%= config.bin %> <%= command.id %> --skip-auth-check',
    '<%= config.bin %> <%= command.id %> --skip-l2-contract-deployment-block',
  ]

  static override flags = {
    'doge-config': Flags.string({ description: 'Path to Dogecoin config file' }),
    'dogecoin-only': Flags.boolean({
      default: false,
      description: 'Prepare only Dogecoin production values without bridge initialization or registry checks',
      exclusive: ['dstack-only', 'spec', 'proof-materials-receipt', 'proof-publication-receipt', 'proof-topology-compiler-binary', 'proof-topology-compiler-image'],
    }),
    'dstack-only': Flags.boolean({default: false, description: 'Generate only dstack controller production values without chain initialization or registry checks'}),
    'github-token': Flags.string({ description: 'GitHub Personal Access Token', required: false }),
    'github-username': Flags.string({ description: 'GitHub username', required: false }),
    json: Flags.boolean({
      default: false,
      description: 'Output in JSON format (stdout for data, stderr for logs)',
    }),
    'non-interactive': Flags.boolean({
      char: 'N',
      default: false,
      description: 'Run without prompts. Auto-applies all detected changes.',
    }),
    'proof-materials-receipt': Flags.string({description: 'Selected real proof-materials receipt to bind into the deployment contract'}),
    'proof-preparation': Flags.boolean({default: false, description: 'Prepare intermediate proof configuration; defer ingress and status-page deployment inputs to setup render', hidden: true}),
    'proof-publication-receipt': Flags.string({description: 'Selected program-publication receipt to bind into the deployment contract'}),
    'proof-topology-compiler-binary': Flags.string({
      description: 'Development-only local dogeos-proof-topology binary; production uses the digest-pinned configured image',
      exclusive: ['proof-topology-compiler-image'],
    }),
    'proof-topology-compiler-image': Flags.string({
      description: 'Override the digest-pinned proof-topology compiler image',
      exclusive: ['proof-topology-compiler-binary'],
    }),
    'skip-auth-check': Flags.boolean({ default: false, description: 'Skip authentication check for individual charts' }),
    'skip-l2-contract-deployment-block': Flags.boolean({
      default: false,
      description: 'Do not overwrite L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK in L2 production values files',
    }),
    spec: Flags.string({
      description: 'Optional DeploymentSpec for proof topology and dstack controller values; proof topology conflicts with doge-config [proof_topology]',
    }),
    'values-dir': Flags.string({ default: './values', description: 'Directory containing values files; must be inside the deployment root for transactional generation' }),
  }

  // Lower-level setup utility; retain direct access for focused maintenance.
  static override hidden = true

  private albSpec?: ReturnType<typeof readExistingAlbSpec>

  private bridgeConfig: any = {}

  private configData: any = {}

  private configMapping: Record<string, ((chartName: string, productionNumber: string) => string) | string> = {
    'BLOCKSCOUT_HOST': 'ingress.BLOCKSCOUT_HOST',
    'CHAIN_ID': 'general.CHAIN_ID_L2',
    'CHAIN_ID_L1': 'general.CHAIN_ID_L1',
    'CHAIN_ID_L2': 'general.CHAIN_ID_L2',
    'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL': 'ethereumDa.submitterRpcUrl',
    'DOGEOS_ETH_DA_SUBMITTER_L2__RPC_URL': () => this.dogeConfig.ethereumDa?.l2RpcUrl ? 'ethereumDa.l2RpcUrl' : 'general.L2_RPC_ENDPOINT',
    'DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__EXPECTED_BATCHERS': 'signers.l1CommitSender.expectedAddress',
    'DOGEOS_WITHDRAWAL_ETHEREUM_DA__L1_RPC_URL': 'ethereumDa.submitterRpcUrl',
    // Add ingress host mappings
    'FRONTEND_HOST': 'ingress.FRONTEND_HOST',
    'GRAFANA_HOST': 'ingress.GRAFANA_HOST',
    'L1_DEVNET_HOST': 'ingress.L1_DEVNET_HOST',
    'L1_RPC_ENDPOINT': 'general.L1_RPC_ENDPOINT',
    'L1_SCROLL_CHAIN_PROXY_ADDR': 'contractsFile.L1_SCROLL_CHAIN_PROXY_ADDR',
    'L2_RPC_ENDPOINT': 'general.L2_RPC_ENDPOINT',
    'RPC_GATEWAY_HOST': 'ingress.RPC_GATEWAY_HOST',
    'RPC_GATEWAY_WS_HOST': 'ingress.RPC_GATEWAY_WS_HOST',
    'SCROLL_L1_RPC': 'general.L1_RPC_ENDPOINT',
    'SCROLL_L2_RPC': 'general.L2_RPC_ENDPOINT',

    // Add more mappings as needed
  }

  private contractsConfig: any = {}

  private dogeConfig: DogeConfig = {} as DogeConfig
  private dstackController?: DstackControllerConfig
  private flags: any
  private jsonCtx!: JsonOutputContext
  private jsonMode: boolean = false
  private migrateSequencerTwoOfTwo: boolean = false
  private nonInteractive: boolean = false
  private openingBridgeCustody: OpeningBridgeCustodyEntry[] = []
  private outputTestData: Record<string, any> = {}
  // Resolve pinned governance inputs at the source: governance receipts remain excluded from staging.
  private policyInputRoot?: string
  private proofIntent?: ResolvedProofIntent
  /** Output 0 pays the sequencing 2-of-2: a P2SH genesis seed, or a chain migrating off a P2PKH seed. */
  private sequencingTwoOfTwo: boolean = false
  private skipL2ContractDeploymentBlock: boolean = false
  private withdrawalProcessorConfig: toml.JsonMap = {}

  public async run(): Promise<void> {
    const { flags } = await this.parse(SetupPrepCharts)
    this.flags = flags
    this.policyInputRoot = process.cwd()
    this.albSpec = readExistingAlbSpec(process.cwd(), flags.spec)
    if (this.albSpec) validateExistingAlb(this.albSpec)

    // Setup non-interactive/JSON mode
    this.nonInteractive = flags['non-interactive']
    this.jsonMode = flags.json
    this.skipL2ContractDeploymentBlock = flags['skip-l2-contract-deployment-block']
    this.jsonCtx = new JsonOutputContext('setup prep-charts', this.jsonMode)

    if (flags['dogecoin-only']) {
      await this.prepareDogecoinOnly(flags)
      return
    }

    if (flags['dstack-only']) {
      this.dstackController = readDstackControllerConfig(flags['doge-config'], flags.spec)
      if (!this.dstackController || this.dstackController.enabled === false) throw new Error('An enabled dstackController configuration is required')
      const root = process.cwd()
      const valuesDir = path.resolve(root, flags['values-dir'])
      const transaction = GenerationTransaction.begin(root)
      try {
        const generation = await this.processDstackControllerValues(transaction.toStagingPath(valuesDir))
        const {changedFiles} = transaction.commit()
        if (this.jsonMode) this.jsonCtx.success({changedFiles, ...generation, valuesDir})
      } catch (error) {
        transaction.rollback()
        throw error
      }

      return
    }

    this.jsonCtx.info('Starting chart preparation...')

    // Load configs before processing yaml files
    await this.loadConfigs(flags)

    if (this.proofIntent?.intent.generation === 'real') {
      const receipts = resolveProofReceiptSelection(process.cwd(), {
        materialsReceipt: flags['proof-materials-receipt'],
        publicationReceipt: flags['proof-publication-receipt'],
      })
      this.flags['proof-materials-receipt'] = receipts.materialsReceipt
      this.flags['proof-publication-receipt'] = receipts.publicationReceipt
    }

    if (flags['github-username'] && flags['github-token']) {
      try {
        await this.authenticateGHCR(flags['github-username'], flags['github-token'])
      } catch {
        this.jsonCtx.addWarning('Failed to authenticate with GitHub Container Registry')
      }
    }

    let skipAuthCheck = flags['skip-auth-check']
    if (!skipAuthCheck && !this.nonInteractive) {
      skipAuthCheck = !(await confirm({ message: 'Do you want to perform authentication checks for individual charts?' }))
    } else if (this.nonInteractive && !skipAuthCheck) {
      // In non-interactive mode, default to skipping auth check unless explicitly configured
      skipAuthCheck = true
      this.jsonCtx.info('Non-interactive mode: Skipping authentication checks')
    }

    // Validate Makefile
    await this.validateMakefile(skipAuthCheck)

    const deploymentRoot = process.cwd()
    const originalValuesDir = path.resolve(deploymentRoot, flags['values-dir'])
    const transaction = GenerationTransaction.begin(deploymentRoot, this.flags['proof-preparation'] ? [] : [...CAPACITY_MANAGER_STATE_PATHS, TSO_ALB_EDGE_RECEIPT])
    let generation: PrepChartGenerationResult
    let changedFiles: string[] = []
    try {
      const stagedValuesDir = transaction.toStagingPath(originalValuesDir)
      if (this.proofIntent) {
        this.proofIntent = this.rebaseProofIntentForStaging(
          transaction,
          this.proofIntent,
        )
      }

      process.chdir(transaction.stagingRoot)
      if (!this.flags['proof-preparation']) reconcileTsoAlbEdge(transaction.stagingRoot, undefined, path.relative(transaction.stagingRoot, stagedValuesDir))
      generation = await this.generateCharts(stagedValuesDir)
      if (this.albSpec) projectExistingAlbDirectory(stagedValuesDir, this.albSpec, !this.flags['proof-preparation'])
      if (this.albSpec) projectDiscoveredAwsValues(process.cwd(), stagedValuesDir, this.albSpec)
      if (!this.flags['proof-preparation']) {
        const deferred = prepareCapacityManagerIfSelected(transaction.stagingRoot)
        if (deferred) this.jsonCtx.addWarning(deferred)
      }

      writeHelmValues(transaction.stagingRoot, this.albSpec ?? {dogecoin: {network: this.dogeConfig.network} as any}, {deferIngressValidation: this.flags['proof-preparation']}, path.relative(transaction.stagingRoot, stagedValuesDir))
      process.chdir(deploymentRoot)
      changedFiles = transaction.commit().changedFiles
    } catch (error) {
      process.chdir(deploymentRoot)
      transaction.rollback()
      throw error
    }

    const {
      proof: stagedProof,
      skippedBootnodeRethInstances,
      skippedConfig,
      skippedInstances,
      skippedProduction,
      skippedRethInstances,
      updatedBootnodeRethInstances,
      updatedConfig,
      updatedInstances,
      updatedProduction,
      updatedRethInstances,
    } = generation
    const proof = stagedProof
      ? this.rebaseProofResultFromStaging(transaction, stagedProof)
      : undefined
    const valuesDir = originalValuesDir

    this.jsonCtx.logSuccess(`Updated instance-specific YAML files for ${updatedInstances + updatedBootnodeRethInstances + updatedRethInstances} chart(s).`);
    this.jsonCtx.info(`Skipped ${skippedInstances + skippedBootnodeRethInstances + skippedRethInstances} instance-specific chart(s).`);

    this.jsonCtx.logSuccess(`Updated production YAML files for ${updatedProduction} chart(s).`)
    this.jsonCtx.info(`Skipped ${skippedProduction} chart(s).`)

    this.jsonCtx.logSuccess(`Updated config YAML files for ${updatedConfig} chart(s).`);
    this.jsonCtx.info(`Skipped ${skippedConfig} chart(s).`);

    this.jsonCtx.logSuccess('Chart preparation completed.')

    // JSON output
    if (this.jsonMode) {
      this.jsonCtx.success({
        configCharts: { skipped: skippedConfig, updated: updatedConfig },
        generation: {
          changedFiles,
          committed: true,
        },
        instanceCharts: {
          skipped: skippedInstances + skippedBootnodeRethInstances + skippedRethInstances,
          updated: updatedInstances + updatedBootnodeRethInstances + updatedRethInstances,
        },
        productionCharts: { skipped: skippedProduction, updated: updatedProduction },
        proof: proof
          ? {
              contract: proof.contract,
              files: proof.files,
              mode: proof.mode,
            }
          : {configured: false},
        totalSkipped: skippedInstances + skippedBootnodeRethInstances + skippedRethInstances + skippedProduction + skippedConfig,
        totalUpdated: updatedInstances + updatedBootnodeRethInstances + updatedRethInstances + updatedProduction + updatedConfig,
        valuesDir,
      })
    }
  }

  private async authenticateGHCR(username: string, token: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['login', 'ghcr.io', '-u', username, '--password-stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      child.stdin.write(token)
      child.stdin.end()
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`docker login exited with code ${code}`))
      })
      child.on('error', reject)
    })
    this.log('Authenticated with GitHub Container Registry')
  }

  private buildBootnodeRethResolvedConfig(index: number): ResolvedBootnodeRethConfig {
    const instance = this.dogeConfig.bootnodeReth?.instances?.find(item => item.index === index)
    if (!instance) {
      this.error(`bootnodeReth.instances does not contain index ${index}. Run scrollsdk setup gen-keystore --service bootnode-reth first.`)
    }

    const nodekey = instance.nodekey?.privateKey
    if (!nodekey) {
      this.error(`bootnodeReth.instances[index=${index}].nodekey.privateKey is missing. Run scrollsdk setup gen-keystore --service bootnode-reth first.`)
    }

    return {
      enodeUrl: instance.enodeUrl || deriveBootnodeRethEnodeUrl(nodekey, index),
      index,
      nodekey,
      secretMode: instance.nodekey?.secretMode || 'external-secret',
      secretName: `${getBootnodeRethResourceName(index)}-secret-env`,
    }
  }

  private buildFreshRethTrustedPeers(): string {
    return buildRethInitialTrustedPeers(this.getRethSequencerPeers())
  }

  private buildSequencerRethResolvedConfig(index: number): ResolvedSequencerRethConfig {
    const instance = this.dogeConfig.sequencerReth?.instances?.find(item => item.index === index)
    if (!instance) {
      this.error(`sequencerReth.instances does not contain index ${index}. Run scrollsdk setup gen-keystore --service sequencer-reth --index ${index} first.`)
    }

    const nodekey = instance.nodekey?.privateKey
    if (!nodekey) {
      this.error(`sequencerReth.instances[index=${index}].nodekey.privateKey is missing. Run scrollsdk setup gen-keystore --service sequencer-reth --index ${index} first.`)
    }

    const {signer} = instance
    if (!signer?.mode) {
      this.error(`sequencerReth.instances[index=${index}].signer.mode is missing. Run scrollsdk setup gen-keystore --service sequencer-reth --index ${index} first.`)
    }

    const signerMode = signerModeToConfig(normalizeSignerMode(signer.mode))

    if (signerMode.signerBackend === 'local' && !signer.privateKey) {
      this.error(`sequencerReth.instances[index=${index}].signer.privateKey is missing for local signer backend.`)
    }

    if (signerMode.signerBackend === 'aws_kms' && !signer.kmsKeyId) {
      this.error(`sequencerReth.instances[index=${index}].signer.kmsKeyId is missing for AWS KMS signer backend.`)
    }

    return {
      index,
      nodekey,
      secretMode: instance.nodekey?.secretMode || signerMode.secretMode,
      secretName: `${getSequencerRethResourceName(index)}-secret-env`,
      signer: {
        address: signer.address,
        awsWorkloadIdentity: this.dogeConfig.awsWorkloadIdentity,
        backend: signerMode.signerBackend,
        kmsKeyArn: signer.kmsKeyArn,
        kmsKeyId: signer.kmsKeyId,
        kmsRegion: signer.kmsRegion,
        privateKey: signer.privateKey,
        serviceAccountName: signer.serviceAccountName,
        serviceAccountRoleArn: signer.serviceAccountRoleArn,
      },
      signerMode: signerMode.mode,
    }
  }


  private formatUrl(baseUrl: string, path: string = ''): string {
    // Remove trailing slash from baseUrl
    const cleanBase = baseUrl.replace(/\/+$/, '');
    // Remove leading slash from path and ensure it starts with a single slash if not empty
    const cleanPath = path ? '/' + path.replace(/^\/+/, '') : '';
    return cleanBase + cleanPath;
  }

  private async generateCharts(valuesDir: string): Promise<PrepChartGenerationResult> {
    const {skipped: skippedInstances, updated: updatedInstances} =
      await this.processMutipleInstance(valuesDir)
    const {
      skipped: skippedBootnodeRethInstances,
      updated: updatedBootnodeRethInstances,
    } = await this.processBootnodeRethInstanceFiles(valuesDir)
    const {skipped: skippedRethInstances, updated: updatedRethInstances} =
      await this.processSequencerRethInstanceFiles(valuesDir)
    // Monitoring reads frontend API configuration during the production pass.
    // Publish those inputs first so a single preparation uses the current API.
    const {skipped: skippedConfig, updated: updatedConfig} =
      await this.processConfigYaml(valuesDir)
    const {skipped: skippedProduction, updated: updatedProduction} =
      await this.processProductionYaml(valuesDir)
    const dstack = await this.processDstackControllerValues(valuesDir)
    const proof = this.proofIntent
      ? this.reconcileProofKubernetes(valuesDir)
      : undefined
    return {
      proof,
      skippedBootnodeRethInstances,
      skippedConfig,
      skippedInstances,
      skippedProduction: skippedProduction + dstack.skipped,
      skippedRethInstances,
      updatedBootnodeRethInstances,
      updatedConfig,
      updatedInstances,
      updatedProduction: updatedProduction + dstack.updated,
      updatedRethInstances,
    }
  }

  private getBaseUrl(url?: string) {
    if (!url) return url;
    try {
      const urlObj = new URL(url);
      if (urlObj.pathname.endsWith('/api/v2')) {
        urlObj.pathname = urlObj.pathname.slice(0, -7) + '/api';
      }

      let urlString = urlObj.toString();
      // Remove trailing slash if it exists
      if (urlString.endsWith('/')) {
        urlString = urlString.slice(0, -1);
      }

      return urlString;
    } catch {
      return url;
    }
  }

  private getConfigValue(key: string): any {
    const [configType, ...rest] = key.split('.')
    const configKey = rest.join('.')

    if (configType === 'contractsFile') {
      return this.getNestedValue(this.contractsConfig, configKey)
    }
 
      return this.getNestedValue(this.configData, key)
    
  }

  private getIngressHostConfigValue(chartName: string, ingressKey: string): string | undefined {
    const rethRpcConfigKey = getL2RethRpcIngressConfigKey(chartName, ingressKey)
    if (rethRpcConfigKey) {
      return this.getConfigValue(`ingress.${rethRpcConfigKey}`)
    }

    if ((chartName === 'l2-rpc' || chartName === 'l2-rpc-reth' || chartName === 'l2-reth-rpc') && ingressKey === 'websocket') {
      return this.getConfigValue('ingress.RPC_GATEWAY_WS_HOST')
    }

    const directMappingKey = `ingress.${chartName.toUpperCase().replaceAll('-', '_')}_HOST`
    const directValue = this.getConfigValue(directMappingKey)
    this.log(chalk.yellow(`${chartName}: ${directMappingKey} -> ${directValue}`))
    if (directValue) return directValue

    const alternativeMappings: Record<string, string> = {
      blockscout: 'BLOCKSCOUT_HOST',
      dogecoin: 'DOGECOIN_HOST',
      'dogeos-bridge-history': 'FRONTEND_HOST',
      frontends: 'FRONTEND_HOST',
      'l1-devnet': 'L1_DEVNET_HOST',
      'l2-reth-rpc': 'RPC_GATEWAY_HOST',
      'l2-rpc': 'RPC_GATEWAY_HOST',
      'l2-rpc-reth': 'RPC_GATEWAY_HOST',
      'proof-coordinator': 'PROOF_COORDINATOR_HOST',
      'tso-service': 'TSO_HOST',
    }
    const alternativeKey = alternativeMappings[chartName]
    if (!alternativeKey) {
      this.jsonCtx.addWarning(`${chartName}: no ingress host mapping for ${directMappingKey}; leaving ingress host unchanged.`)
      return undefined
    }

    const alternativeValue = this.getConfigValue(`ingress.${alternativeKey}`)
    if (!alternativeValue) {
      this.jsonCtx.addWarning(`${chartName}: ingress.${alternativeKey} is not configured; leaving ingress host unchanged.`)
    }

    return alternativeValue
  }

  private getNestedValue(obj: any, path: string): any {
    return path.split('.').reduce((prev, curr) => prev && prev[curr], obj)
  }

  private getRethSequencerPeers(): string[] {
    const rethSequencerPeers: string[] = []
    for (const instance of this.dogeConfig.sequencerReth?.instances ?? []) {
      if (instance.nodekey?.privateKey) {
        rethSequencerPeers.push(deriveSequencerRethEnodeUrl(instance.nodekey.privateKey, instance.index))
        continue
      }

      if (instance.enodeUrl) {
        rethSequencerPeers.push(instance.enodeUrl)
      }
    }

    return rethSequencerPeers
  }

  private isL2GethNode(chartName: string): boolean {
    return chartName === 'l2-bootnode' || chartName === 'l2-rpc' || chartName === 'l2-sequencer'
  }

  private isL2Node(chartName: string): boolean {
    return chartName.startsWith("l2-bootnode") || chartName.startsWith("l2-rpc") || chartName.startsWith("l2-sequencer") || chartName.startsWith("l2-reth");
  }

  private async loadConfigs(flags: any): Promise<void> {
    const configPath = path.join(process.cwd(), 'config.toml')
    const contractsConfigPath = path.join(process.cwd(), 'config-contracts.toml')

    if (fs.existsSync(configPath)) {
      const configContent = fs.readFileSync(configPath, 'utf8')
      this.configData = toml.parse(configContent)
    } else {
      this.warn('config.toml not found. Some values may not be populated correctly.')
    }

    if (fs.existsSync(contractsConfigPath)) {
      const contractsConfigContent = fs.readFileSync(contractsConfigPath, 'utf8')
      this.contractsConfig = toml.parse(contractsConfigContent)
    } else {
      this.warn('config-contracts.toml not found. Some values may not be populated correctly.')
    }

    const { config, configPath: dogeConfigPath } = await loadDogeConfigWithSelection(
      flags['doge-config'],
      'scrollsdk setup doge-config',
    )
    this.dogeConfig = config as DogeConfigType;
    assertSeparateDaProofBuckets(this.dogeConfig)
    const deploymentSpec = flags.spec ? loadDeploymentSpec(path.resolve(flags.spec)) : undefined
    this.dstackController = deploymentSpec ? specDstackController(deploymentSpec) : this.dogeConfig.dstackController
    validateDstackControllerConfig(this.dstackController)
    this.proofIntent = resolveProofIntent({
      deploymentDir: process.cwd(),
      dogeConfig: this.dogeConfig,
      dogeConfigPath,
      required: false,
      // A spec selected only for controller deployment must not require a
      // proofTopology or replace the existing doge-config proof source.
      specPath: deploymentSpec?.dstackController !== undefined && !deploymentSpec.proofTopology
        ? undefined : flags.spec,
    })
    const priorProofState = fs.existsSync(path.join(process.cwd(), '.data/proof-deployment.json'))
      || fs.existsSync(path.join(process.cwd(), '.data/generated/proof-topology'))
    if (!this.proofIntent && priorProofState) {
      throw new Error(
        'proof topology source is missing while generated proof state exists; restore '
        + '.data/doge-config.toml [proof_topology] or DeploymentSpec proofTopology before prep-charts',
      )
    }

    if (!this.proofIntent && isDogecoinMainnet(this.dogeConfig.network)) {
      // Without a topology the Withdrawal Processor keeps the template's
      // disabled/observe proof block, which it refuses to start with on mainnet.
      throw new Error(
        'Dogecoin mainnet requires a proof topology with mode=active, generation=real and enforcement=enforce; '
        + 'run scrollsdk setup doge-config --proof-topology before prep-charts',
      )
    }

    if (this.proofIntent) {
      const proofArtifactStore = proofArtifactStoreFromDogeConfig(this.dogeConfig)
      const topologyArtifactStore = this.proofIntent.proofTopology.active?.artifactStore
      if (topologyArtifactStore?.kind === 's3_compatible') {
        assertTopologyUsesProofArtifactStore({
          bucket: topologyArtifactStore.bucket,
          keyPrefix: this.proofIntent.proofTopology.deployment.artifactKeyPrefix,
          region: topologyArtifactStore.region,
        }, proofArtifactStore)
      }

      const proofAws = readOptionalProofAwsConfig(process.cwd())
      if (proofAws) {
        try {
          assertProofAwsMatchesTopology(this.proofIntent.proofTopology, proofAws.config)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          if (this.proofIntent.source.kind === 'doge-config') {
            throw new Error(
              `${detail}; run scrollsdk setup doge-config --proof-topology to bind the `
              + 'provisioned AWS facts before rerunning prep-charts',
            )
          }

          throw new Error(
            `${detail}; update DeploymentSpec proofTopology to match the provisioned AWS facts `
            + 'before rerunning prep-charts',
          )
        }
      }

      for (const warning of this.proofIntent.warnings) this.jsonCtx.addWarning(warning)
      this.jsonCtx.info(
        `Proof intent: ${this.proofIntent.intent.mode} (${this.proofIntent.source.kind}: ${this.proofIntent.source.path})`,
      )
    } else {
      this.jsonCtx.info('Proof topology is not configured; proof compiler reconciliation is skipped')
    }

    this.configData.ethereumDa = this.dogeConfig.ethereumDa


    const withdrawalProcessorConfigPath = path.join(process.cwd(), ".data/output-withdrawal-processor.toml")
    if (!fs.existsSync(withdrawalProcessorConfigPath)) {
      this.error("run scrollsdk setup bridge-init first");
      return
    }

    const genesisTransaction = await ensureGenesisSequencerTransaction({
      protocolContextPath: path.join(process.cwd(), '.data/protocol_context.json'),
      setupDefaultsPath: path.join(process.cwd(), '.data/setup_defaults.toml'),
      withdrawalProcessorOutputPath: withdrawalProcessorConfigPath,
    })
    this.jsonCtx.info(
      `Genesis sequencer transaction material: ${genesisTransaction.txid}:${genesisTransaction.vout} (validated)`,
    )
    const seedKind = sequencerSeedKind(genesisTransaction.txHex, genesisTransaction.vout)
    // The switch is sticky: a Withdrawal Processor configuration that already has it keeps the chain on the
    // 2-of-2 even if doge-config.toml was regenerated from a spec without the declaration.
    const nativeWithdrawalConfigPath = path.resolve(path.dirname(path.resolve(flags['values-dir'] ?? './values')), WITHDRAWAL_NATIVE_CONFIG_RELPATH)
    this.migrateSequencerTwoOfTwo = this.dogeConfig.defaults?.migrateSequencerTwoOfTwo === true
      || (fs.existsSync(nativeWithdrawalConfigPath) && withdrawalMigratesSequencerTwoOfTwo(fs.readFileSync(nativeWithdrawalConfigPath, 'utf8')))
    this.sequencingTwoOfTwo = usesSequencingTwoOfTwo(seedKind, this.migrateSequencerTwoOfTwo)
    if (this.sequencingTwoOfTwo) {
      this.jsonCtx.info(`Sequencing output: 2-of-2 of the TEE and the proposer key (${seedKind === 'two-of-two' ? 'genesis seed' : 'migrating from the P2PKH genesis seed'})`)
    } else {
      this.jsonCtx.addWarning(
        'The genesis sequencer seed does not pay the sequencing 2-of-2 and defaults.migrateSequencerTwoOfTwo is not set, so the Withdrawal Processor keeps a P2PKH sequencing output. '
        + 'A CubeSigner policy that enforces the sequencing 2-of-2 refuses those transactions. A chain that has not built its opening WF yet can set the value in .data/doge-config.toml now; a live chain moves with the Core sequencing 2-of-2 runbook, which ends with that setting.',
      )
    }

    const withdrawalProcessorConfigContent = fs.readFileSync(withdrawalProcessorConfigPath, 'utf8');
    this.withdrawalProcessorConfig = toml.parse(withdrawalProcessorConfigContent);

    const bridgeConfigPath = path.join(process.cwd(), ".data/bridge.json")
    if (!fs.existsSync(bridgeConfigPath)) {
      this.error("run scrollsdk setup bridge-init --step 3-bridge-info first");
      return
    }

    this.bridgeConfig = JSON.parse(fs.readFileSync(bridgeConfigPath, 'utf8'));
    if (!this.bridgeConfig.redeem_script_hex) {
      this.error(`${bridgeConfigPath} missing redeem_script_hex. Run scrollsdk setup bridge-init --step 3-bridge-info first`);
    }

    this.openingBridgeCustody = ensureOpeningBridgeCustody({
      bridgeFundingReceiptPath: path.join(process.cwd(), '.data/production-bridge-funding.json'),
      bridgeJsonPath: bridgeConfigPath,
      withdrawalProcessorOutputPath: withdrawalProcessorConfigPath,
    })
    this.jsonCtx.info(`Opening Bridge custody: ${this.openingBridgeCustody.length} funding output(s) (validated)`)

    const outputTestDataPath = path.join(process.cwd(), ".data/output-test-data.json")
    if (!fs.existsSync(outputTestDataPath)) {
      this.error("run scrollsdk setup bridge-init --step 2-setup first");
      return
    }

    this.outputTestData = JSON.parse(fs.readFileSync(outputTestDataPath, 'utf8'));
    for (const key of ['fee_wallet_address', 'sequencer_address']) {
      if (typeof this.outputTestData[key] !== 'string' || this.outputTestData[key].trim() === '') {
        this.error(`${outputTestDataPath} missing ${key}. Run scrollsdk setup bridge-init --step 2-setup first`);
      }
    }

  }

  private parsePeerList(value: unknown): string[] {
    if (Array.isArray(value)) return value.map(String).filter(item => item.trim() !== '')
    if (typeof value !== 'string' || value.trim() === '') return []

    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String).filter(item => item.trim() !== '')
      } catch {
        return [trimmed]
      }
    }

    return trimmed.split(',').map(item => item.trim()).filter(Boolean)
  }

  private async prepareDogecoinOnly(flags: Record<string, any>): Promise<void> {
    const root = process.cwd()
    const result = await loadDogeConfigWithSelection(flags['doge-config'], 'scrollsdk setup doge-config')
    this.dogeConfig = result.config
    // Only the optional ingress hostname comes from config.toml at bootstrap.
    const configPath = path.join(root, 'config.toml')
    if (fs.existsSync(configPath)) this.configData = toml.parse(fs.readFileSync(configPath, 'utf8'))
    const valuesDir = path.resolve(root, flags['values-dir'])
    const filename = 'dogecoin-production.yaml'
    const transaction = GenerationTransaction.begin(root)
    try {
      const target = path.join(transaction.toStagingPath(valuesDir), filename)
      if (!fs.existsSync(target)) throw new Error(`${path.join(valuesDir, filename)} not found. Copy the Dogecoin production values template before preparing charts.`)
      const productionYaml = yaml.load(fs.readFileSync(target, 'utf8'))
      if (!productionYaml || typeof productionYaml !== 'object' || Array.isArray(productionYaml)) {
        throw new Error(`${filename} must contain a YAML mapping`)
      }

      const changes = this.reconcileDogecoinValues(productionYaml)
      const apply = changes.length > 0 && (this.nonInteractive || await confirm({message: `Apply Dogecoin configuration changes to ${filename}?`}))
      if (apply) fs.writeFileSync(target, yaml.dump(productionYaml, YAML_DUMP_OPTIONS))
      const {changedFiles} = transaction.commit()
      this.jsonCtx.logSuccess(apply ? `Updated ${filename}` : `No changes applied to ${filename}`)
      if (this.jsonMode) this.jsonCtx.success({
        generation: {changedFiles, committed: true},
        productionCharts: {skipped: apply ? 0 : 1, updated: apply ? 1 : 0},
        valuesDir,
      })
    } catch (error) {
      transaction.rollback()
      throw error
    }
  }

  private async processBootnodeRethInstanceFiles(valuesDir: string): Promise<{ skipped: number; updated: number }> {
    const instances = this.dogeConfig.bootnodeReth?.instances ?? []
    validateBootnodePublicP2p(this.dogeConfig.bootnodePublicP2p, instances.map(instance => instance.index))
    if (instances.length === 0) return { skipped: 0, updated: 0 }

    let updatedCharts = 0
    let skippedCharts = 0
    const templateFilePath = path.join(valuesDir, 'l2-reth-bootnode-production.yaml')

    for (const instance of instances) {
      const destFilePath = path.join(valuesDir, getBootnodeRethValuesFileName(instance.index))
      if (fs.existsSync(destFilePath)) {
        skippedCharts++
        continue
      }

      if (!fs.existsSync(templateFilePath)) {
        this.error(
          `${getBootnodeRethValuesFileName(instance.index)} not found and reth template ${templateFilePath} is missing. ` +
          `Create l2-reth-bootnode-production.yaml or ${getBootnodeRethValuesFileName(instance.index)}; prep-charts will not reuse old l2-bootnode values.`
        )
      }

      const templateContent = fs.readFileSync(templateFilePath, 'utf8')
      const newYamlContent = templateContent.replaceAll('__INSTANCE_INDEX__', instance.index.toString())
      fs.writeFileSync(destFilePath, newYamlContent)
      this.jsonCtx.logSuccess(`Created ${path.relative(process.cwd(), destFilePath) || destFilePath}`)
      updatedCharts++
    }

    return { skipped: skippedCharts, updated: updatedCharts }
  }

  private async processConfigYaml(valuesDir: string): Promise<{ skipped: number, updated: number }> {
    let updatedCharts = 0
    let skippedCharts = 0
    const configFiles = fs.readdirSync(valuesDir)
      .filter(file => file.endsWith('-config.yaml'))

    for (const file of configFiles) {
      const yamlPath = path.join(valuesDir, file)
      this.log(chalk.cyan(`Processing ${yamlPath}`));
      const chartName = file.replace(/-config\.yaml$/, '');
      const yamlData = yaml.load(fs.readFileSync(yamlPath, "utf8")) as any;
      const changes: Array<{ key: string; newValue: string; oldValue: string }> = [];

      if (chartName === "rollup-relayer") {
        let updated = false;
        // Parse the JSON string from scrollConfig
        let scrollConfigJson: any = {};
        try {
          scrollConfigJson = JSON.parse(yamlData.scrollConfig);
        } catch (error: any) {
          this.error(chalk.red(`Failed to parse scrollConfig JSON in ${file}: ` + error.message));
        }

        const currentL1Endpoint = scrollConfigJson.l1_config.endpoint;
        if (currentL1Endpoint !== "") {
          scrollConfigJson.l1_config.endpoint = "";
          updated = true;
          changes.push({ key: `l1_config.endpoint`, newValue: "", oldValue: currentL1Endpoint });
        }

        // Remove celestia_submit_endpoint if it exists
        if (scrollConfigJson.l2_config?.relayer_config?.celestia_submit_endpoint !== undefined) {
          const currentCelestiaEndpoint = scrollConfigJson.l2_config.relayer_config.celestia_submit_endpoint;
          delete scrollConfigJson.l2_config.relayer_config.celestia_submit_endpoint;
          updated = true;
          changes.push({ key: `l2_config.relayer_config.celestia_submit_endpoint`, newValue: "removed", oldValue: currentCelestiaEndpoint });
        }


        if (updated) {
          if (!this.jsonMode) {
            this.log(`\nFor ${chalk.cyan(file)}:`)
            this.log(chalk.green('Changes:'))
            for (const change of changes) {
              this.log(`  ${chalk.yellow(change.key)}: ${change.oldValue} -> ${change.newValue}`)
            }
          }

          let shouldUpdate = this.nonInteractive
          if (!this.nonInteractive) {
            shouldUpdate = await confirm({ message: `Do you want to apply these changes to ${file}?` })
          }

          if (shouldUpdate) {
            // Preserve the literal block scalar format for scrollConfig
            const jsonConfigString = JSON.stringify(scrollConfigJson, null, 2);

            // Manually construct to get exact "scrollConfig: |" format
            const indentedJson = jsonConfigString
              .trim()
              .split('\n')
              .map(line => `  ${line}`)
              .join('\n');

            const yamlContent = `scrollConfig: |\n${indentedJson}\n`;

            fs.writeFileSync(yamlPath, yamlContent);
            this.jsonCtx.logSuccess(`Updated ${file}`)
            updatedCharts++;
          } else {
            this.jsonCtx.info(`Skipped updating ${file}`);
            skippedCharts++;
          }
        }
      } else if (chartName !== 'frontends') {
        this.jsonCtx.info(`No changes needed in ${file}`);
        skippedCharts++;
      }

      if (chartName === "frontends") {
        const identity = readFrontendDepositIdentity(process.cwd(), {
          dogecoinChainId: Number(this.getConfigValue('general.CHAIN_ID_L1')) || undefined,
          l2ChainId: Number(this.getConfigValue('general.CHAIN_ID_L2')) || undefined,
          materialsReceipt: this.flags?.['proof-materials-receipt'],
          required: this.proofIntent?.intent.generation === 'real',
        })
        if (!identity) this.jsonCtx.addWarning('Frontend deposits are disabled: prepare Bridge proof materials and rerun prep-charts to populate deployment identity.')

        let sharedHost = this.getConfigValue("ingress.FRONTEND_HOST")
        if (sharedHost && sharedHost.startsWith("portal.")) {
          sharedHost = sharedHost.slice(7)
        }

        const configUpdates = {
          ...(this.dogeConfig.bridgeHistory?.enabled ? frontendHistoryEnv() : {}),
          ...buildFrontendExternalUrlUpdates(key => this.getConfigValue(key)),
          REACT_APP_BASE_CHAIN: this.getConfigValue("general.CHAIN_NAME_L1"),
          REACT_APP_CHAIN_ID_L1: this.getConfigValue('general.CHAIN_ID_L1'),
          REACT_APP_CHAIN_ID_L2: this.getConfigValue('general.CHAIN_ID_L2'),
          REACT_APP_CONNECT_WALLET_PROJECT_ID: this.getConfigValue("frontend.CONNECT_WALLET_PROJECT_ID"),
          ...frontendDepositEnv(identity),
          REACT_APP_DOGE_NETWORK: this.dogeConfig.network,
          REACT_APP_ETH_SYMBOL: this.getConfigValue("frontend.ETH_SYMBOL"),
          REACT_APP_EXTERNAL_DOCS_URI: this.formatUrl("https://docs." + sharedHost, "/en/home"),
          REACT_APP_FAUCET_URI: this.formatUrl("https://faucet." + sharedHost),
          REACT_APP_L1_CUSTOM_ERC20_GATEWAY_PROXY_ADDR: "",
          REACT_APP_L1_GAS_PRICE_ORACLE: this.getConfigValue("contractsFile.L1_GAS_PRICE_ORACLE_ADDR"),
          REACT_APP_L1_STANDARD_ERC20_GATEWAY_PROXY_ADDR: "",
          REACT_APP_L2_CUSTOM_ERC20_GATEWAY_PROXY_ADDR: "",
          REACT_APP_MOAT_ADDRESS: this.getConfigValue("contractsFile.L2_MOAT_PROXY_ADDR"),
          REACT_APP_ROLLUP: this.getConfigValue("general.CHAIN_NAME_L2"),
        };

        const before = JSON.stringify(yamlData)
        reconcileFrontendConfig(yamlData, configUpdates)
        if (JSON.stringify(yamlData) === before) {
          skippedCharts++
        } else if (this.nonInteractive || await confirm({message: `Apply frontend configuration changes to ${file}?`})) {
          fs.writeFileSync(yamlPath, yaml.dump(yamlData, YAML_DUMP_OPTIONS))
          this.jsonCtx.logSuccess(`Updated ${file}`)
          updatedCharts++
        } else {
          skippedCharts++
        }
      }
    }

    return { skipped: skippedCharts, updated: updatedCharts };
  }

  private async processDstackControllerValues(valuesDir: string): Promise<{skipped: number; updated: number}> {
    verifyDstackAcmCertificate(this.dstackController)
    // Imported credentials define config.yml. External credential management has no local state.
    const credentials = this.dstackController && this.dstackController.enabled !== false ? readDstackCredentials() : undefined
    const files = [
      [DSTACK_CONTROLLER_VALUES_FILE, generateDstackControllerValues(this.dstackController, {serverConfigChecksum: credentials && dstackServerConfigChecksum(credentials)})],
      [DSTACK_MONITORING_VALUES_FILE, generateDstackMonitoringValues(this.dstackController)],
    ] as const
    const result = {skipped: 0, updated: 0}
    for (const [name, generated] of files) {
      if (generated === undefined) continue
      let content = generated
      const target = path.join(valuesDir, name)
      if (name === DSTACK_CONTROLLER_VALUES_FILE) {
        const values = yaml.load(content) as any
        const existing = fs.existsSync(target) ? yaml.load(fs.readFileSync(target, 'utf8')) as any : undefined
        if (existing?.ingress && !this.dstackController?.internalTls && !this.dstackController?.privateTls) {
          values.ingress.annotations = {...values.ingress.annotations, ...existing.ingress.annotations}
          values.ingress.className = existing.ingress.className ?? values.ingress.className
        }

        reconcileDeploymentIngresses(values, 'dstack-controller', !this.flags['proof-preparation'])
        // Keep the generated header and byte stability when no operator overlay applies.
        if (!isDeepStrictEqual(values, yaml.load(content))) content = yaml.dump(values, {lineWidth: -1, noRefs: true, sortKeys: true})
      }

      if ((fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content)
        || (!this.nonInteractive && !await confirm({message: `Generate ${name} from dstackController configuration?`}))) {
        result.skipped++
        continue
      }

      fs.mkdirSync(valuesDir, {recursive: true})
      fs.writeFileSync(target, content)
      this.jsonCtx.logSuccess(`Generated ${name}`)
      result.updated++
    }

    return result
  }

  // Generic ingress processing function
  private processIngressHosts(
    ingressConfig: any,
    hostConfigValue: string,
    changes: Array<{ key: string; newValue: string; oldValue: string }>,
    keyPrefix: string = 'ingress'
  ): boolean {
    let ingressUpdated = false;

    if (ingressConfig && typeof ingressConfig === 'object' && 'hosts' in ingressConfig) {
      const hosts = ingressConfig.hosts as Array<{ host: string; paths?: any[] }>;
      if (Array.isArray(hosts)) {
        // Strip port from hostname - Kubernetes Ingress hosts cannot contain ports
        const sanitizedHost = hostConfigValue ? stripPortFromHost(hostConfigValue) : hostConfigValue;
        for (const [i, host] of hosts.entries()) {
          if (typeof host === 'object' && 'host' in host && sanitizedHost && sanitizedHost !== host.host) {
              changes.push({
                key: `${keyPrefix}.hosts[${i}].host`,
                newValue: sanitizedHost,
                oldValue: host.host
              });
              host.host = sanitizedHost;
              ingressUpdated = true;
            }
        }
      }

      // Update TLS section if it exists and ingress was updated
      if (ingressUpdated && ingressConfig.tls) {
        const tlsEntries = ingressConfig.tls as Array<{ hosts: string[] }>;
        if (Array.isArray(tlsEntries)) {
          for (const tlsEntry of tlsEntries) {
            if (Array.isArray(tlsEntry.hosts)) {
              tlsEntry.hosts = hosts.map((host) => host.host);
            }
          }
        }
      }
    }

    return ingressUpdated;
  }

  private async processMutipleInstance(valuesDir: string): Promise<{ skipped: number; updated: number }> {
    let updatedCharts = 0;
    const skippedCharts = 0;

    for (const file of [...archiveRetiredGethValues(valuesDir), ...archiveRetiredServiceFiles(valuesDir)]) {
      this.jsonCtx.info(`Archived retired values: ${file}`)
      updatedCharts++
    }

    // attestation-signer is partner-operated through docker-compose. Remove
    // values left by older CLI releases so later Helm installations cannot
    // accidentally resurrect the retired in-cluster deployment shape.
    for (const file of removeRetiredAttestationSignerValues(valuesDir)) {
      this.jsonCtx.info(`Removed retired in-cluster attestation signer values: ${file}`)
      updatedCharts++
    }

    for (const file of removeRetiredCubesignerInstanceValues(valuesDir)) {
      this.jsonCtx.info(`Removed obsolete multi-instance CubeSigner values: ${file}`)
      updatedCharts++
    }

    return { skipped: skippedCharts, updated: updatedCharts };
  }

  private async processProductionYaml(
    valuesDir: string
  ): Promise<{ skipped: number; updated: number }> {
    const productionFiles = fs.readdirSync(valuesDir)
      .filter(file => file.endsWith('-production.yaml') || file.match(/-production-\d+\.yaml$/))
      // Status-page endpoints must reflect the source values generated in this pass.
      .sort((a, b) => Number(getProductionChartName(a) === 'scroll-monitor') - Number(getProductionChartName(b) === 'scroll-monitor'))

    let updatedCharts = 0
    let skippedCharts = 0
    const dogecoinEndpoints = resolveDogecoinKubernetesEndpoints(this.dogeConfig)
    const dogecoinInternalUrl = dogecoinEndpoints.rpcUrl
    const s3Archive = this.dogeConfig.ethereumDa?.blobArchive?.s3
    const s3PublicBaseUrl = getEthereumDaS3PublicBaseUrl(s3Archive)
    const s3PublicBlobUrl = getEthereumDaS3PublicBlobUrl(s3Archive)
    const configuredL2ChainId = this.getConfigValue('general.CHAIN_ID_L2')
    const l2P2PNetworkId = resolveRethP2PNetworkId(this.dogeConfig, configuredL2ChainId)

    for (const file of productionFiles) {
      // This standalone chart has its own source-driven generator below.
      if (file === DSTACK_CONTROLLER_VALUES_FILE) continue
      if (file === 'l2-reth-bootnode-production.yaml') {
        this.jsonCtx.info(`Skipping reth bootnode template ${file}`)
        skippedCharts++
        continue
      }

      if (file === 'l2-reth-sequencer-production.yaml') {
        this.jsonCtx.info(`Skipping reth sequencer template ${file}`)
        skippedCharts++
        continue
      }

      const yamlPath = path.join(valuesDir, file)
      const chartName = getProductionChartName(file)
      if (chartName === HISTORY_SERVICE && !this.dogeConfig.bridgeHistory?.enabled) {
        skippedCharts++
        continue
      }

      if (chartName === 'l1-devnet' && this.dogeConfig.ethereumDa?.chain !== 'devnet') {
        this.jsonCtx.info(`Skipping development-only chart ${file}; Ethereum DA is not a private devnet.`)
        skippedCharts++
        continue
      }

      if (this.isL2GethNode(chartName)) {
        this.jsonCtx.info(`Skipping retired geth chart ${file}; use the Reth values files.`)
        skippedCharts++
        continue
      }

      const productionNumber = file.match(/-production-(\d+)\.yaml$/)?.[1] || '0'

      this.log(`Processing ${file} for chart ${chartName}...`)

      const productionYamlContent = fs.readFileSync(yamlPath, 'utf8')
      const originalProductionYaml = yaml.load(productionYamlContent) as any
      const productionYaml = stripRetiredServiceConfig(originalProductionYaml)
      const rethExtraArgsSnapshot = isL2RethBlobS3Chart(chartName)
        ? snapshotRethExtraArgs(productionYaml)
        : undefined

      let updated = JSON.stringify(productionYaml) !== JSON.stringify(originalProductionYaml)
      const changes: Array<{ key: string; newValue: string; oldValue: string }> = []
      if (updated) changes.push({key: 'retired indexer settings', newValue: 'removed', oldValue: 'present'})

      if (chartName === 'frontends') {
        const before = JSON.stringify(productionYaml)
        reconcileFrontendProduction(productionYaml)
        if (JSON.stringify(productionYaml) !== before) {
          updated = true
          changes.push({key: 'frontend deposit proxy', newValue: 'configured internal upstream and runtime loader', oldValue: 'previous configuration'})
        }
      }

      if (chartName === 'contracts') {
        const deploymentChanges = applyContractsDeploymentEnv(productionYaml, this.getConfigValue('contracts.L2_BASE_FEE_OVERHEAD'))
        changes.push(...deploymentChanges)
        if (deploymentChanges.length > 0) updated = true
      }

      // In the normal deployment flow every concrete Reth node uses the L2
      // chain ID as its P2P network ID. A shadowfork may intentionally override
      // these values afterward to isolate the dev P2P network from production.
      // Numbered bootnode/sequencer files normalize to their base chart names.
      if (isL2RethBlobS3Chart(chartName)) {
        const genesisGasLimit = this.getConfigValue('genesis.GAS_LIMIT')
        if (genesisGasLimit !== undefined) {
          const gasLimit = Number(genesisGasLimit)
          if (!Number.isSafeInteger(gasLimit) || gasLimit < 5000) throw new Error('genesis.GAS_LIMIT must be a safe integer of at least 5000')
          productionYaml.reth ||= {}
          if (productionYaml.reth.builderGasLimit !== String(gasLimit)) {
            changes.push({key: 'reth.builderGasLimit', newValue: String(gasLimit), oldValue: String(productionYaml.reth.builderGasLimit)})
            productionYaml.reth.builderGasLimit = String(gasLimit)
            updated = true
          }
        }

        const sharedRethChanges = [
          ...applyRethNetworkId(productionYaml, l2P2PNetworkId),
          ...applyRethBlobS3Url(productionYaml, s3PublicBlobUrl),
          ...applyRethFeeRecipient(productionYaml, this.getConfigValue('contracts.overrides.L2_TX_FEE_VAULT')),
        ]
        if (sharedRethChanges.length > 0) {
          changes.push(...sharedRethChanges)
          updated = true
        }
      }

      // Process configMaps
      if (productionYaml.configMaps) {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        for (const [_configMapName, configMapData] of Object.entries(productionYaml.configMaps)) {
          if (configMapData && typeof configMapData === 'object' && 'data' in configMapData) {
            const envData = (configMapData as any).data
            for (const [key, oldValue] of Object.entries(envData)) {
              if (shouldSkipL2ContractDeploymentBlockUpdate(chartName, key, this.skipL2ContractDeploymentBlock)) {
                continue
              }

              const configPathOrResolver = this.configMapping[key]
              if (configPathOrResolver) {
                let configKey: string
                configKey = typeof configPathOrResolver === 'function' ? configPathOrResolver(chartName, productionNumber) : configPathOrResolver;
                if (chartName === "l1-devnet" && key === "CHAIN_ID") {
                  configKey = "ethereumDa.chainId";
                }

                let configValue = this.getConfigValue(configKey)
                if (this.isL2Node(chartName) && key === "L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK") {
                  configValue = this.dogeConfig.defaults?.dogecoinIndexerStartHeight;
                }

                if (configValue !== undefined && configValue !== null) {
                  const newValue: string | string[] = Array.isArray(configValue) ? JSON.stringify(configValue) : String(configValue);
                  if (newValue !== oldValue) {
                    changes.push({ key, newValue, oldValue: JSON.stringify(oldValue) })
                    envData[key] = newValue
                    updated = true
                  }
                } else {
                  this.log(chalk.yellow(`${chartName}: No value found for ${configKey}`))
                }
              }
            }
          }
        }
      }

      if (chartName.startsWith('l2-bootnode')) {
        const l2GethS3Changes = removeL2GethBlobS3ExtraParams(productionYaml)
        if (l2GethS3Changes.length > 0) {
          changes.push(...l2GethS3Changes)
          updated = true
        }
      }

      if (chartName === 'l2-reth-bootnode') {
        const previousRethValues = JSON.stringify(productionYaml)
        const resolved = this.buildBootnodeRethResolvedConfig(Number(productionNumber))
        applyBootnodeRethValues(productionYaml, resolved)
        applyBootnodePublicP2p(productionYaml, Number(productionNumber), this.dogeConfig.bootnodePublicP2p)
        productionYaml.reth ||= {}
        const trustedPeers = this.buildFreshRethTrustedPeers()
        if (productionYaml.reth.trustedPeers !== trustedPeers) {
          productionYaml.reth.trustedPeers = trustedPeers
        }

        this.removeLegacyRethTrustedPeersEnv(productionYaml)

        const nextRethValues = JSON.stringify(productionYaml)
        if (previousRethValues !== nextRethValues) {
          changes.push({
            key: 'bootnodeReth',
            newValue: 'applied from doge-config.toml',
            oldValue: 'previous values',
          })
          updated = true
          if (resolved.secretMode === 'external-secret') {
            this.jsonCtx.info(`Push ${resolved.secretName} with ${RETH_BOOTNODE_NODEKEY_ENV} before deploying.`)
          } else {
            this.jsonCtx.addWarning(`${file}: plain reth bootnode key material will be written into values YAML. Use only for development.`)
          }
        }
      }

      if (chartName === 'l2-reth-sequencer') {
        const previousRethValues = JSON.stringify(productionYaml)
        const resolved = this.buildSequencerRethResolvedConfig(Number(productionNumber))
        applySequencerRethValues(productionYaml, resolved)
        productionYaml.reth ||= {}
        const trustedPeers = this.buildFreshRethTrustedPeers()
        if (productionYaml.reth.trustedPeers !== trustedPeers) {
          productionYaml.reth.trustedPeers = trustedPeers
        }

        this.removeLegacyRethTrustedPeersEnv(productionYaml)

        const nextRethValues = JSON.stringify(productionYaml)
        if (previousRethValues !== nextRethValues) {
          changes.push({
            key: 'sequencerReth',
            newValue: 'applied from doge-config.toml',
            oldValue: 'previous values',
          })
          updated = true
          if (resolved.secretMode === 'external-secret') {
            this.jsonCtx.info(`Push ${resolved.secretName} with ${RETH_NODEKEY_ENV}${resolved.signer.backend === 'local' ? ` and ${RETH_SIGNER_PRIVATE_KEY_ENV}` : ''} before deploying.`)
          } else {
            this.jsonCtx.addWarning(`${file}: plain reth key material will be written into values YAML. Use only for development.`)
          }
        }
      }

      if (isL2RethRpcChart(chartName)) {
        const trustedPeers = this.buildFreshRethTrustedPeers()
        const runtimeChanges = applyL2RethRpcRuntimeValues(productionYaml, {
          blobS3Url: s3PublicBlobUrl,
          l1Url: L1_INTERFACE_RPC_ENDPOINT,
          networkId: l2P2PNetworkId,
          trustedPeers,
        })
        if (runtimeChanges.length > 0) {
          changes.push(...runtimeChanges)
          updated = true
        }

        if (chartName === 'l2-reth-rpc-public') {
          const ingressPolicyChanges = applyL2RethRpcPublicIngressPolicy(productionYaml)
          if (ingressPolicyChanges.length > 0) {
            changes.push(...ingressPolicyChanges)
            updated = true
          }
        }

        if (this.removeLegacyRethTrustedPeersEnv(productionYaml)) {
          changes.push({
            key: 'configMaps.env.data.RETH_TRUSTED_PEERS',
            newValue: 'removed',
            oldValue: 'present',
          })
          updated = true
        }
      }

      // Process ingress
      if (productionYaml.ingress) {
        let ingressUpdated = false;
        for (const [ingressKey, ingressValue] of Object.entries(productionYaml.ingress)) {
          if (ingressValue && typeof ingressValue === 'object' && 'hosts' in ingressValue) {
            const hosts = ingressValue.hosts as Array<{ host: string }>;
            if (Array.isArray(hosts)) {
              for (const [i, host] of hosts.entries()) {
                if (typeof host === 'object' && 'host' in host) {
                  const configValue = this.getIngressHostConfigValue(chartName, ingressKey)

                  if (configValue) {
                    // Strip port from hostname - Kubernetes Ingress hosts cannot contain ports
                    const sanitizedHost = stripPortFromHost(configValue);
                    if (sanitizedHost !== host.host) {
                      changes.push({ key: `ingress.${ingressKey}.hosts[${i}].host`, newValue: sanitizedHost, oldValue: host.host });
                      host.host = sanitizedHost;
                      ingressUpdated = true;
                    }
                  }
                }
              }
            }
          }
        }

        if (ingressUpdated) {
          updated = true;
          // Update the tls section if it exists
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          for (const [_ingressKey, ingressValue] of Object.entries(productionYaml.ingress)) {
            if (ingressValue && typeof ingressValue === 'object' && 'tls' in ingressValue && 'hosts' in ingressValue) {
              const tlsEntries = ingressValue.tls as Array<{ hosts: string[] }>;
              const hosts = ingressValue.hosts as Array<{ host: string }>;
              if (Array.isArray(tlsEntries) && Array.isArray(hosts)) {
                for (const tlsEntry of tlsEntries) {
                  if (Array.isArray(tlsEntry.hosts)) {
                    tlsEntry.hosts = hosts.map((host) => host.host);
                  }
                }
              }
            }
          }
        }
      }



      if (productionYaml["blockscout-stack"]) {
        let ingressUpdated = false;
        const {blockscout} = productionYaml["blockscout-stack"];
        const {frontend} = productionYaml["blockscout-stack"];
        const blockscout_host = this.getConfigValue("ingress.BLOCKSCOUT_HOST");
        const blockscout_url = this.getConfigValue("frontend.EXTERNAL_EXPLORER_URI_L2");


        if (blockscout?.ingress?.hostname) {
          const oldValue = blockscout.ingress.hostname;
          if (oldValue !== blockscout_host) {
            changes.push({ key: `ingress.blockscout.hostname`, newValue: blockscout_host, oldValue });
            blockscout.ingress.hostname = blockscout_host;
            ingressUpdated = true;
          }
        }

        if (frontend?.env?.NEXT_PUBLIC_API_HOST) {
          const oldValue = frontend.env.NEXT_PUBLIC_API_HOST;
          if (oldValue !== blockscout_host) {
            changes.push({ key: `frontend.env.NEXT_PUBLIC_API_HOST`, newValue: blockscout_host, oldValue });
            frontend.env.NEXT_PUBLIC_API_HOST = blockscout_host;
            ingressUpdated = true;
          }
        }

        const protocol = blockscout_url.startsWith("https") ? "https" : "http";
        if (frontend?.env?.NEXT_PUBLIC_API_PROTOCOL) {
          const oldValue = frontend.env.NEXT_PUBLIC_API_PROTOCOL;
          if (oldValue !== protocol) {
            changes.push({
              key: `frontend.env.NEXT_PUBLIC_API_PROTOCOL`,
              newValue: protocol,
              oldValue
            });
            frontend.env.NEXT_PUBLIC_API_PROTOCOL = protocol;
            ingressUpdated = true;
          }
        }

        if (frontend?.env?.NEXT_PUBLIC_APP_PROTOCOL) {
          const oldValue = frontend.env.NEXT_PUBLIC_APP_PROTOCOL;
          if (oldValue !== protocol) {
            changes.push({
              key: `frontend.env.NEXT_PUBLIC_APP_PROTOCOL`,
              newValue: protocol,
              oldValue
            });
            frontend.env.NEXT_PUBLIC_APP_PROTOCOL = protocol;
            ingressUpdated = true;
          }
        }


        if (frontend?.ingress?.hostname) {
          const oldValue = frontend.ingress.hostname;
          if (oldValue !== blockscout_host) {
            changes.push({ key: `frontend.ingress.hostname`, newValue: blockscout_host, oldValue });
            frontend.ingress.hostname = blockscout_host;
            ingressUpdated = true;
          }
        }

        interface BlockscoutEnvMapping {
          configKey: string;
          defaultValue?: string;
          key: string;
        }

        const BLOCKSCOUT_ENV_MAPPINGS: BlockscoutEnvMapping[] = [
          {
            configKey: '',
            defaultValue: '0',
            key: 'INDEXER_SCROLL_L1_BATCH_START_BLOCK'
          },
          {
            configKey: '',
            defaultValue: '0',
            key: 'INDEXER_SCROLL_L1_MESSENGER_START_BLOCK'
          },
          {
            configKey: 'contractsFile.L1_SCROLL_CHAIN_PROXY_ADDR',
            key: 'INDEXER_SCROLL_L1_CHAIN_CONTRACT'
          },
          {
            configKey: 'L1_SCROLL_MESSENGER_PROXY_ADDR',
            key: 'INDEXER_SCROLL_L1_MESSENGER_CONTRACT'
          },
          {
            configKey: 'L2_DOGEOS_MESSENGER_PROXY_ADDR',
            key: 'INDEXER_SCROLL_L2_MESSENGER_CONTRACT'
          },
          {
            configKey: 'L1_GAS_PRICE_ORACLE_ADDR',
            key: 'INDEXER_SCROLL_L2_GAS_ORACLE_CONTRACT'
          },
          {
            configKey: 'general.L1_RPC_ENDPOINT',
            key: 'INDEXER_SCROLL_L1_RPC'
          }


        ];
        const benv = productionYaml["blockscout-stack"].blockscout.env;

        for (const mapping of BLOCKSCOUT_ENV_MAPPINGS) {
          const { configKey, defaultValue, key } = mapping;

          let newValue = this.getConfigValue(configKey);
          if (!newValue) {
            newValue = configKey ? this.contractsConfig[configKey] : defaultValue;
          }

          const oldValue = benv[key];

          if (newValue === oldValue) {
            this.log(chalk.yellow(`No value found for ${key}`));
          } else {
            changes.push({
              key: `blockscout.env.${key}`,
              newValue,
              oldValue: benv[key]
            });
            benv[key] = newValue;
            updated = true;
          }
        }

        if (ingressUpdated) {
          updated = true;
        }
      }

      if (chartName === 'scroll-monitor') {
        const policyChanges = reconcileScrollMonitorCubesigner(productionYaml, this.dogeConfig.cubesigner?.mode)
        changes.push(...policyChanges)
        if (policyChanges.length > 0) updated = true
        const grafanaChanges = [...reconcileScrollMonitorGrafana(productionYaml, this.dogeConfig.grafana), ...reconcileMonitoringSlack(productionYaml, this.dogeConfig.monitoring)]
        changes.push(...grafanaChanges)
        if (grafanaChanges.length > 0) updated = true
        // Also checked here because the eth-da-submitter values file, which checks them first, may be absent.
        const feeSpikeTierErrors: string[] = []
        validateEthereumDaFeeSpikeTiers(this.dogeConfig.ethereumDa?.publish?.feeSpikeTiers, (_path, message) => feeSpikeTierErrors.push(message))
        if (feeSpikeTierErrors.length > 0) this.error(feeSpikeTierErrors.join('\n'))
        const monitorChanges = reconcileMonitoringStatusPage(productionYaml, this.dogeConfig.monitoring)
        monitorChanges.push(...reconcileScrollMonitorAlerts(productionYaml, this.dogeConfig.monitoring?.alerts), ...reconcileScrollMonitorFeeSpikeWait(productionYaml, this.dogeConfig.ethereumDa?.publish?.feeSpikeTiers), ...reconcileScrollMonitorAttestationSigner(productionYaml, this.dogeConfig.monitoring?.attestationSigner), ...reconcileScrollMonitorBalances(productionYaml, {
          dogeConfig: this.dogeConfig,
          l2ChainId: configuredL2ChainId,
          l2RpcUrl: this.getConfigValue('general.L2_RPC_ENDPOINT'),
        }))
        if (!this.flags['proof-preparation']) monitorChanges.push(...reconcileScrollMonitorStatusPage(productionYaml, {
          chainId: configuredL2ChainId,
          environment: productionYaml.statusPage?.environment,
          networkName: this.getConfigValue('general.CHAIN_NAME_L2'),
          valuesDir,
        }))
        if (monitorChanges.length > 0) {
          changes.push(...monitorChanges)
          updated = true
        }
      }

      if (productionYaml.grafana) {
        /*
          grafana.ini:
            server:
              domain: grafana.scrollsdk
              root_url: "https://grafana.scrollsdk""
        */
        if (!productionYaml.grafana["grafana.ini"]) {
          productionYaml.grafana["grafana.ini"] = { server: {} };
        }

        if (!productionYaml.grafana["grafana.ini"].server) {
          productionYaml.grafana["grafana.ini"].server = {};
        }

        const existingDomain = productionYaml.grafana?.["grafana.ini"]?.server?.domain ?? null;
        const existingRootUrl = productionYaml.grafana?.["grafana.ini"]?.server?.root_url ?? null;

        const newDomain = this.getConfigValue("ingress.GRAFANA_HOST");
        if (existingDomain !== newDomain) {
          changes.push({ key: `grafana["grafana.ini"].server.domain`, newValue: newDomain, oldValue: existingDomain });
          productionYaml.grafana["grafana.ini"].server.domain = newDomain;
          updated = true;
        }

        const newRootUrl = this.getConfigValue("frontend.GRAFANA_URI");
        if (existingRootUrl !== newRootUrl) {
          changes.push({ key: `grafana["grafana.ini"].server.root_url`, newValue: newRootUrl, oldValue: existingRootUrl });
          productionYaml.grafana["grafana.ini"].server.root_url = newRootUrl;
          updated = true;
        }



        const ingressChanges = reconcileGrafanaIngressHost(
          productionYaml.grafana.ingress,
          this.getConfigValue('ingress.GRAFANA_HOST'),
        )
        if (ingressChanges.length > 0) {
          changes.push(...ingressChanges)
          updated = true
        }
      }

      // eslint-disable-next-line unicorn/prefer-switch
      if (chartName === "l1-devnet") {
        if (!productionYaml.network || typeof productionYaml.network !== 'object') {
          productionYaml.network = {}
        }

        const ethereumDaChainId = Number(this.getConfigValue("ethereumDa.chainId"))
        if (!Number.isInteger(ethereumDaChainId) || ethereumDaChainId <= 0) {
          this.error('ethereumDa.chainId must be set to the real Ethereum DA execution chain ID before preparing the l1-devnet chart.')
        }

        const networkConfig = productionYaml.network
        if (networkConfig.chainId !== ethereumDaChainId) {
          changes.push({ key: 'network.chainId', newValue: String(ethereumDaChainId), oldValue: String(networkConfig.chainId || 'undefined') })
          networkConfig.chainId = ethereumDaChainId
          updated = true
        }

        if (networkConfig.networkId !== ethereumDaChainId) {
          changes.push({ key: 'network.networkId', newValue: String(ethereumDaChainId), oldValue: String(networkConfig.networkId || 'undefined') })
          networkConfig.networkId = ethereumDaChainId
          updated = true
        }
      }

      else if (chartName === 'fee-oracle') {
        if (!productionYaml.configMaps?.env?.data) {
          this.error(`${chartName}: configMaps.env.data not found in config`);
        }

        const todoMappings = buildFeeOraclePrepEnv({
          ethereumDaRpcUrl: this.getConfigValue("ethereumDa.submitterRpcUrl"),
          gasOracleContract: this.getConfigValue("contractsFile.L1_GAS_PRICE_ORACLE_ADDR"),
          l2ChainId: this.getConfigValue("general.CHAIN_ID_L2"),
          l2RpcUrl: this.getConfigValue("general.L2_RPC_ENDPOINT"),
        })

        if (this.dogeConfig.feeOracle?.contractWriteMode !== undefined) {
          todoMappings.DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE = this.dogeConfig.feeOracle.contractWriteMode
        }

        const signerConfig = this.requireSigner('l2GasOracleSender')
        if (isAwsKmsSigner(signerConfig)) {
          Object.assign(todoMappings, {
            DOGEOS_FEE_ORACLE_WALLET__KMS_EXPECTED_ADDRESS: signerConfig.expectedAddress,
            DOGEOS_FEE_ORACLE_WALLET__KMS_KEY_ID: signerConfig.kmsKeyId,
            DOGEOS_FEE_ORACLE_WALLET__KMS_REGION: signerConfig.kmsRegion,
            DOGEOS_FEE_ORACLE_WALLET__SIGNER_BACKEND: 'aws_kms',
          })
        } else {
          Object.assign(todoMappings, {
            DOGEOS_FEE_ORACLE_WALLET__PRIVATE_KEY_ENV: 'DOGEOS_FEE_ORACLE_PRIVATE_KEY',
            DOGEOS_FEE_ORACLE_WALLET__SIGNER_BACKEND: 'local',
          })
        }

        const feeOracleChanges = [
          ...scrubFeeOracleLegacyValues(productionYaml),
          ...applyFeeOracleCurrentEnv(productionYaml, todoMappings),
        ]

        if (isAwsKmsSigner(signerConfig)) {
          feeOracleChanges.push(...removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_FEE_ORACLE_WALLET__PRIVATE_KEY_ENV',
          ]))

          productionYaml.serviceAccount ||= {}
          const previousServiceAccount = JSON.stringify(productionYaml.serviceAccount)
          bindAwsServiceAccount(productionYaml, signerConfig.serviceAccountName || 'fee-oracle', signerConfig.serviceAccountRoleArn, this.dogeConfig.awsWorkloadIdentity)

          const nextServiceAccount = JSON.stringify(productionYaml.serviceAccount)
          if (previousServiceAccount !== nextServiceAccount) {
            feeOracleChanges.push({ key: 'serviceAccount', newValue: nextServiceAccount, oldValue: previousServiceAccount })
          }
        } else if (isLocalSigner(signerConfig)) {
          feeOracleChanges.push(...removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_FEE_ORACLE_WALLET__KMS_EXPECTED_ADDRESS',
            'DOGEOS_FEE_ORACLE_WALLET__KMS_KEY_ID',
            'DOGEOS_FEE_ORACLE_WALLET__KMS_REGION',
          ]))
          ensureNamedSecretRef(productionYaml, 'fee-oracle-secret-env', feeOracleChanges)
        }

        const capProblems = feeOracleLiveCapProblems(feeOracleValuesEnv(productionYaml))
        if (capProblems.length > 0) this.error(capProblems.join('\n'))

        if (feeOracleChanges.length > 0) {
          changes.push(...feeOracleChanges)
          updated = true
        }
      }

      else if (chartName === HISTORY_SERVICE) {
        const before = JSON.stringify(productionYaml)
        const config = historyConfig(this.dogeConfig.network, Number(this.dogeConfig.defaults?.dogecoinIndexerStartHeight))
        // The withdrawal processor's sources; operator tuning of the other keys survives.
        const chain = historyChainConfig({
          expectedBatcher: this.requireSignerAddress('l1CommitSender'),
          // Unset or empty keeps the values' start_block, as the WP keeps its template's.
          inboxStartBlock: String(this.dogeConfig.defaults?.ethereumDaEmbeddedIndexerStartBlock ?? '').trim() === ''
            ? undefined : Number(this.dogeConfig.defaults?.ethereumDaEmbeddedIndexerStartBlock),
          l2MessageQueue: this.getConfigValue('contractsFile.L2_MESSAGE_QUEUE_ADDR') || GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE,
          l2RpcUrl: this.getConfigValue('general.L2_RPC_ENDPOINT') || L2_RPC_ENDPOINT,
        })
        productionYaml.config = {
          ...productionYaml.config, dogecoin_indexer: {...productionYaml.config?.dogecoin_indexer, ...config.dogecoin_indexer},
          ethereum: {...productionYaml.config?.ethereum, ...chain.ethereum},
          // start_block stays operator-owned after the first run, as the WP's indexer start is.
          l2: {start_block: chain.l2.start_block, ...productionYaml.config?.l2, message_queue_address: chain.l2.message_queue_address, rpc_url: chain.l2.rpc_url},
          network: config.network,
          // An operator's upgrade_genesis declaration for a reopening survives.
          opening_kind: productionYaml.config?.opening_kind || config.opening_kind,
        }
        productionYaml.enableServiceLinks = false
        ensureNamedSecretRef(productionYaml, `${HISTORY_SERVICE}-secret-env`, changes)
        if (before !== JSON.stringify(productionYaml)) {
          updated = true
          changes.push({key: 'history config', newValue: 'deployment network, opening kind, indexer boundary, Ethereum inbox and L2 indexer', oldValue: 'previous configuration'})
        }
      }
      else if (chartName === 'l1-interface') {
        if (!productionYaml.configMaps?.env?.data) {
          this.error(`${chartName}: configMaps.env.data not found in config`);
        }

        const dogecoinIndexerStartHeight = Number(this.dogeConfig.defaults?.dogecoinIndexerStartHeight)
        if (!Number.isSafeInteger(dogecoinIndexerStartHeight) || dogecoinIndexerStartHeight < 0) {
          this.error(`${chartName}: dogeConfig.defaults.dogecoinIndexerStartHeight must be a non-negative integer before preparing charts`);
        }

        const configuredL1GenesisBlock = this.dogeConfig.defaults?.l1GenesisBlock
        const l1GenesisBlock = configuredL1GenesisBlock === undefined
          ? Math.max(0, dogecoinIndexerStartHeight + 1)
          : Number(configuredL1GenesisBlock)
        if (!Number.isSafeInteger(l1GenesisBlock) || l1GenesisBlock < 0) {
          this.error(`${chartName}: dogeConfig.defaults.l1GenesisBlock must be a non-negative integer`);
        }

        if (l1GenesisBlock > 0 && dogecoinIndexerStartHeight >= l1GenesisBlock) {
          this.log(chalk.yellow(`${chartName}: dogecoinIndexerStartHeight should be lower than l1GenesisBlock because l1-interface starts scanning from start_height + 1`))
        }

        const todoMappings = {
          "DOGEOS_L1_INTERFACE_DOGECOIN_INDEXER__BRIDGE_ADDRESS": this.withdrawalProcessorConfig.bridge_address,
          "DOGEOS_L1_INTERFACE_DOGECOIN_INDEXER__FEE_WALLET_ADDRESS": this.outputTestData.fee_wallet_address,
          "DOGEOS_L1_INTERFACE_DOGECOIN_INDEXER__SEQUENCER_ADDRESS": this.outputTestData.sequencer_address,
          "DOGEOS_L1_INTERFACE_DOGECOIN_INDEXER__START_HEIGHT": String(Math.max(0, dogecoinIndexerStartHeight)),
          "DOGEOS_L1_INTERFACE_DOGECOIN_RPC__URL": dogecoinInternalUrl,
          "DOGEOS_L1_INTERFACE_ETHEREUM_DA__L1_RPC_URL": this.getConfigValue("ethereumDa.submitterRpcUrl"),
          "DOGEOS_L1_INTERFACE_GENESIS_JSON_PATH": "/app/genesis/genesis.json",
          "DOGEOS_L1_INTERFACE_L1_BASE_FEE_PER_GAS": this.getConfigValue("genesis.BASE_FEE_PER_GAS").toString(),
          "DOGEOS_L1_INTERFACE_L1_GAS_LIMIT": "30000000",
          "DOGEOS_L1_INTERFACE_L1_GENESIS_BLOCK": String(Math.max(0, l1GenesisBlock)),
          "DOGEOS_L1_INTERFACE_NETWORK_STR": this.withdrawalProcessorConfig.network_str,
          "DOGEOS_L1_INTERFACE_REPLAY_READ__FRESH_GENESIS_INIT": String(this.dogeConfig.defaults?.freshGenesisInit ?? false),
          "DOGEOS_L1_INTERFACE_REPLAY_READ__L2_BOOTSTRAP_NEXT_STARTING_BLOCK_HEIGHT": this.dogeConfig.defaults?.l2BootstrapNextStartingBlockHeight,
          "DOGEOS_L1_INTERFACE_REPLAY_READ__PROTOCOL_CONTEXT_JSON": "/app/protocol_context.json",
          "DOGEOS_L1_INTERFACE_REPLAY_READ__REQUIRE_FULL_VALIDATION": "true",
        }

        const l1InterfaceCleanupChanges = [
          ...scrubL1InterfaceRetiredEnv(productionYaml),
          ...removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND',
          ]),
          ...ensureConfigMapFileMount(
            productionYaml,
            'genesis',
            '/app/genesis/genesis.json',
            'genesis-config',
          ),
          ...ensureConfigMapFileMount(
            productionYaml,
            'protocol-context',
            '/app/protocol_context.json',
            'protocol-context-config',
          ),
        ]
        if (l1InterfaceCleanupChanges.length > 0) {
          changes.push(...l1InterfaceCleanupChanges)
          updated = true
        }

        const s3Archive = this.dogeConfig.ethereumDa?.blobArchive?.s3
        const s3ArchiveEnabled = truthyConfigValue(s3Archive?.enabled)
        if (!s3ArchiveEnabled) {
          const staleS3Changes = removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX',
            'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TIMEOUT_MS',
            'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TREAT_FORBIDDEN_AS_MISSING',
            'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL',
          ])
          if (staleS3Changes.length > 0) {
            changes.push(...staleS3Changes)
            updated = true
          }
        }

        const currentMappings = {
          ...todoMappings,
          ...buildL1InterfaceBlobSourcePrepEnv({
            beaconRpcUrl: this.getConfigValue("ethereumDa.beaconRpcUrl"),
            s3KeyPrefix: s3ArchiveEnabled ? s3Archive?.keyPrefix : undefined,
            s3PublicBaseUrl: s3ArchiveEnabled ? s3PublicBaseUrl : undefined,
          }),
        }

        for (const [envKey, newVal] of Object.entries(currentMappings)) {
          if (newVal === undefined || newVal === null || String(newVal).trim() === '') continue

          const oldValue = productionYaml.configMaps.env.data[envKey];
          if (oldValue !== newVal) {
            productionYaml.configMaps.env.data[envKey] = newVal;
            updated = true;
            changes.push({ key: `configMaps.env.data.${envKey}`, newValue: newVal, oldValue: oldValue || 'undefined' });
          }
        }
      }

      else if (chartName === 'withdrawal-processor') {
        if (!productionYaml.env) {
          this.error(`${chartName}: env not found in config`);
        }

        const dogecoinIndexerStartHeight = Number(this.dogeConfig.defaults?.dogecoinIndexerStartHeight)
        if (!Number.isFinite(dogecoinIndexerStartHeight)) {
          this.error(`${chartName}: dogeConfig.defaults.dogecoinIndexerStartHeight must be configured before preparing charts`);
        }

        const s3Archive = this.dogeConfig.ethereumDa?.blobArchive?.s3
        const s3ArchiveEnabled = truthyConfigValue(s3Archive?.enabled)

        // Deployment configuration is TOML-owned: merge the derived facts into
        // the managed deployment block of the native WithdrawalProcessor.toml.
        // Operator tuning of other keys inside that block survives the merge.
        const l1CommitSenderAddress = this.requireSignerAddress('l1CommitSender')

        const { deletePaths, facts } = buildWithdrawalDeploymentFacts({
          dogecoinIndexerStartHeight,
          dogecoinRpcUrl: dogecoinInternalUrl,
          ethereumDa: {
            beaconRpcUrl: this.getConfigValue('ethereumDa.beaconRpcUrl'),
            // The same resolved signer address is projected into
            // eth-da-submitter below. Never make operators transcribe a
            // second DA-publisher authority into WP configuration.
            expectedBatcherAddress: l1CommitSenderAddress,
            inboxWorkerStartBlock: this.dogeConfig.defaults?.ethereumDaEmbeddedIndexerStartBlock,
            l1RpcUrl: this.getConfigValue('ethereumDa.submitterRpcUrl'),
            s3: {
              enabled: s3ArchiveEnabled,
              keyPrefix: s3Archive?.keyPrefix,
              publicBaseUrl: s3PublicBaseUrl,
            },
          },
          freshGenesisInit: this.dogeConfig.defaults?.freshGenesisInit,
          genesisSequencerTxHex: this.withdrawalProcessorConfig.genesis_sequencer_tx_hex,
          initialBridgeRedeemScriptHex: this.bridgeConfig.redeem_script_hex,
          l2BootstrapNextStartingBlockHeight: this.dogeConfig.defaults?.l2BootstrapNextStartingBlockHeight,
          l2MessageQueueAddress: this.getConfigValue('contractsFile.L2_MESSAGE_QUEUE_ADDR'),
          l2MessengerAddress: this.getConfigValue('contractsFile.L2_DOGEOS_MESSENGER_PROXY_ADDR'),
          l2RpcUrl: this.getConfigValue('general.L2_RPC_ENDPOINT'),
          migrateSequencerTwoOfTwo: this.migrateSequencerTwoOfTwo,
          networkStr: this.withdrawalProcessorConfig.network_str,
          openingBridgeCustody: this.openingBridgeCustody,
          productionVerifierKeyPolicy: this.dogeConfig.cubesigner?.mode === 'production_verifier_key_policy',
        })

        const nativeConfigPath = path.resolve(path.dirname(path.resolve(valuesDir)), WITHDRAWAL_NATIVE_CONFIG_RELPATH)
        const nativeConfigExisted = fs.existsSync(nativeConfigPath)
        if (!nativeConfigExisted) {
          this.error(
            `withdrawal-processor native TOML template is missing: ${nativeConfigPath}. `
            + 'Copy withdrawal-processor/WithdrawalProcessor.toml from the scroll-sdk examples layout; '
            + 'prep-charts updates that file but never creates or embeds application TOML in values YAML.'
          )
        }

        const previousSource = fs.readFileSync(nativeConfigPath, 'utf8')
        const sequencerKms = withdrawalSequencerKms(this.withdrawalProcessorConfig)
        if (sequencerKms) {
          facts.sequencer_signer_kms = sequencerKms
          deletePaths.push(['sequencer_signer_key'])
          const prepared = readPreparedSequencerKms(process.cwd())
          if (prepared) {
            if (prepared.keyArn !== sequencerKms.key_id || prepared.publicKey !== sequencerKms.expected_pubkey || prepared.region !== sequencerKms.region) throw new Error('Withdrawal KMS config differs from the prepared Bridge identity')
            const proofRole = readOptionalProofAwsConfig(process.cwd())?.config.serviceAccounts.withdrawalProcessor
            if (proofRole && (proofRole.roleArn !== prepared.roleArn || proofRole.name !== prepared.serviceAccount)) throw new Error('Withdrawal KMS and proof access must share one service account and IAM role')
            productionYaml.serviceAccount ??= {}
            bindAwsServiceAccount(productionYaml, prepared.serviceAccount!, prepared.roleArn, this.dogeConfig.awsWorkloadIdentity)
            updated = true
          }
        } else deletePaths.push(['sequencer_signer_kms'])
        // The fee key in KMS signs through the same workload role; its WIF override must not survive.
        const feeKms = withdrawalFeeKms(this.withdrawalProcessorConfig)
        if (feeKms) {
          facts.fee_signer_kms = feeKms
          facts.fee_signer_address = this.withdrawalProcessorConfig.fee_signer_address
          deletePaths.push(['fee_signer_key'])
        } else deletePaths.push(['fee_signer_kms'])
        if (reconcileWithdrawalSignerValues(productionYaml, this.withdrawalProcessorConfig)) updated = true
        const mergedSource = mergeWithdrawalManagedDeploymentBlock(previousSource, facts, {
          deletePaths,
          migrateTransitions: true,
        })
        if (mergedSource !== previousSource) {
          fs.writeFileSync(nativeConfigPath, mergedSource)
          this.jsonCtx.info(`withdrawal-processor: updated ${nativeConfigPath}`)
        }

        const wiringBefore = JSON.stringify([
          productionYaml.args,
          productionYaml.configMaps?.config,
          productionYaml.odAnnotations,
          productionYaml.persistence?.['withdrawal-processor-config'],
          productionYaml.podAnnotations,
        ])
        ensureWithdrawalChartWiring(productionYaml)
        if (wiringBefore !== JSON.stringify([
          productionYaml.args,
          productionYaml.configMaps?.config,
          productionYaml.odAnnotations,
          productionYaml.persistence?.['withdrawal-processor-config'],
          productionYaml.podAnnotations,
        ])) {
          changes.push({ key: 'withdrawal-processor config wiring', newValue: 'canonical --config arg, ConfigMap, mount, and TSO checksum annotation', oldValue: 'non-canonical' })
          updated = true
        }

        const migratedEnvChanges = stripMigratedWithdrawalEnv(productionYaml, this.dogeConfig.defaults?.freshGenesisInit)
        if (migratedEnvChanges.length > 0) {
          changes.push(...migratedEnvChanges)
          updated = true
        }

        const withdrawalContextMountChanges = ensureConfigMapFileMount(
          productionYaml,
          'protocol-context',
          '/app/protocol_context.json',
          'protocol-context-config',
        )
        if (withdrawalContextMountChanges.length > 0) {
          changes.push(...withdrawalContextMountChanges)
          updated = true
        }

        const topologyMode = this.proofIntent?.intent.mode || 'disabled'
        if (ensureWithdrawalProofActivationSwitch(productionYaml, topologyMode)) {
          changes.push({
            key: 'withdrawalProof.enabled',
            newValue: productionYaml.withdrawalProof.enabled,
            oldValue: 'missing or non-canonical activation projection',
          })
          updated = true
        }

        // Rebuild the Correctness entry but keep registered attestation keys
        // (rotation registration adds them here, retirement removes them).
        // Create the array when absent: the imported signers seed it once.
        const existingSigners = Array.isArray(productionYaml.tsoSigners) ? productionYaml.tsoSigners : []
        const newSigners = mergeTsoSigners(existingSigners, buildTsoSigners(this.dogeConfig))
        if (JSON.stringify(existingSigners) !== JSON.stringify(newSigners)) {
          productionYaml.tsoSigners = newSigners
          updated = true;
          changes.push({
            key: 'tsoSigners',
            newValue: JSON.stringify(newSigners),
            oldValue: JSON.stringify(existingSigners),
          });
        }
      }

      else if (chartName === "cubesigner-signer") {
        if (!productionYaml.env) {
          this.error(`${chartName}: env not found in config`);
        }

        const policyResolution = resolveCubesignerPolicy({deploymentDir: this.policyInputRoot, keys: (this.dogeConfig.cubesigner?.roles ?? []).flatMap(role => role.keys.map(key => ({keyId: key.key_id, materialId: key.material_id, roleId: role.role_id}))), network: this.dogeConfig.network, scope: 'preparation', selection: this.dogeConfig.cubesigner})
        for (const warning of policyResolution.warnings) this.jsonCtx.addWarning(warning)
        // A v3 policy refuses the 2-of-2 consent fields and a v5 policy refuses a P2PKH output 0:
        // either mismatch stops every WF at the signer, so stop here instead.
        if (policyResolution.requestContract && policyResolution.requestContract !== cubesignerRequestContract(this.sequencingTwoOfTwo)) {
          this.error(this.sequencingTwoOfTwo
            ? 'The selected CubeSigner policy release uses the v3 request contract, but this chain pays output 0 to the sequencing 2-of-2. Build and attach a policy with the sequencing pins (CURRENT, OUTPUT0_TEE), and import its receipts with the sequencing-consent-v5 request contract.'
            : 'The selected CubeSigner policy release uses the sequencing-consent-v5 request contract, but this chain still has a P2PKH sequencing output. Set defaults.migrateSequencerTwoOfTwo = true in .data/doge-config.toml (on a live chain, as the last step of the Core migration runbook), or select the v3 policy release.')
        }

        const projection = cubesignerLiveEvidenceProjection(policyResolution)
        productionYaml.configMaps ||= {}
        productionYaml.persistence ||= {}
        const oldProjection = JSON.stringify([productionYaml.configMaps['proof-policy-live-evidence'], productionYaml.persistence['proof-policy-live-evidence']])
        delete productionYaml.configMaps['proof-policy-live-evidence']
        delete productionYaml.persistence['proof-policy-live-evidence']
        Object.assign(productionYaml.configMaps, projection.configMaps)
        Object.assign(productionYaml.persistence, projection.persistence)
        if (oldProjection !== JSON.stringify([productionYaml.configMaps['proof-policy-live-evidence'], productionYaml.persistence['proof-policy-live-evidence']])) updated = true
        const cubesignerChanges = [
          ...removeEnvArrayKeys(productionYaml, [
            // Retired compatibility/configuration surfaces. The signer now has
            // one correctness/TEE role, and the PSBT base64 cap is a fixed
            // constant in the signer (dogeos-core #1192); no env var sets it.
            'CUBESIGNER_MAX_PSBT_BASE64_LEN',
            'DOGEOS_CUBESIGNER_SIGNER_MAX_PSBT_BASE64_LEN',
            'DOGEOS_CUBESIGNER_SIGNER_BRIDGE_NAMESPACE_ID',
            'DOGEOS_CUBESIGNER_SIGNER_SIGNER_ROLE',
          ]),
          ...applyCubesignerPrepEnv(
            productionYaml,
            buildCubesignerPrepEnv(this.dogeConfig, this.policyInputRoot),
          ),
          ...migrateCubesignerPolicySdkVersion(productionYaml),
          ...migrateCubesignerRequestContract(productionYaml, this.sequencingTwoOfTwo),
          ...ensureCubesignerPolicyKeyBinding(productionYaml),
          ...ensureConfigMapFileMount(
            productionYaml,
            'protocol-context',
            '/app/protocol_context.json',
            'protocol-context-config',
          ),
        ]
        if (cubesignerChanges.length > 0) {
          updated = true
          changes.push(...cubesignerChanges)
        }
      }
      else if (chartName === "eth-da-submitter") {
        if (!productionYaml.configMaps?.env?.data) {
          this.error(`${chartName}: configMaps.env.data not found in config`);
        }

        try {
          validateDogeConfigEthereumDaForPrep(this.dogeConfig.ethereumDa, this.dogeConfig.network)
        } catch (error: any) {
          this.error(error.message)
        }

        const s3Archive = this.dogeConfig.ethereumDa?.blobArchive?.s3
        const todoMappings = buildEthDaSubmitterPrepEnv({
          batch: this.dogeConfig.ethereumDa?.batch,
          chain: this.dogeConfig.ethereumDa?.chain ?? (String(this.dogeConfig.ethereumDa?.chainId) === '1' ? 'mainnet' : undefined),
          ethereumRpcUrl: this.getConfigValue("ethereumDa.submitterRpcUrl"),
          feeSpikeTiers: this.dogeConfig.ethereumDa?.publish?.feeSpikeTiers,
          l2RpcUrl: this.getConfigValue("general.L2_RPC_ENDPOINT"),
          l2StartBlockNumber: this.dogeConfig.ethereumDa?.l2StartBlockNumber,
          maxPendingBlobTxs: this.dogeConfig.ethereumDa?.publish?.maxPendingBlobTxs,
          runtime: this.dogeConfig.ethereumDa,
          s3Bucket: s3Archive?.bucket,
          s3Enabled: s3Archive?.enabled,
          s3EndpointUrl: s3Archive?.endpointUrl,
          s3ForcePathStyle: s3Archive?.forcePathStyle,
          s3KeyPrefix: s3Archive?.keyPrefix,
          s3Region: s3Archive?.region,
        })

        const retiredSubmitterChanges = [
          ...scrubEthDaSubmitterRetiredEnv(productionYaml),
          ...ensureConfigMapFileMount(
            productionYaml,
            'genesis',
            '/app/genesis/genesis.json',
            'genesis-config',
          ),
          ...ensureConfigMapFileMount(
            productionYaml,
            'protocol-context',
            '/app/protocol_context.json',
            'protocol-context-config',
          ),
        ]
        if (retiredSubmitterChanges.length > 0) {
          changes.push(...retiredSubmitterChanges)
          updated = true
        }

        const signerConfig = this.requireSigner('l1CommitSender')
        const l1CommitSenderAddress = this.requireSignerAddress('l1CommitSender')

        if (signerConfig?.backend === 'aws_kms') {
          Object.assign(todoMappings, {
            "DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_EXPECTED_ADDRESS": l1CommitSenderAddress,
            "DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_KEY_ID": signerConfig.kmsKeyId,
            "DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_REGION": signerConfig.kmsRegion,
            "DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SIGNER_BACKEND": "aws_kms",
          })
        } else {
          Object.assign(todoMappings, {
            "DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SIGNER_BACKEND": "local",
          })
        }

        const envData = productionYaml.configMaps.env.data;
        for (const [envKey, newValue] of Object.entries(todoMappings)) {
          if (newValue === undefined || newValue === null || String(newValue).trim() === '') continue

          if (envData[envKey] !== newValue) {
            const oldValue = envData[envKey];
            envData[envKey] = newValue;
            updated = true;
            changes.push({ key: `configMaps.env.data.${envKey}`, newValue: String(newValue), oldValue: String(oldValue || 'undefined') });
          }
        }

        // After doge-config's cutover values are written, so a migration from the retired
        // stateRoot to endpointBlockHash in doge-config passes.
        const cutoverProblems = ethDaCutoverEnvProblems(productionYaml)
        if (cutoverProblems.length > 0) this.error(cutoverProblems.join('\n'))

        const initialBatchChanges = applyEthDaSubmitterInitialBatchSidecar(
          productionYaml,
          this.dogeConfig.ethereumDa?.batch?.initialBatchSidecarJson
        )
        if (initialBatchChanges.length > 0) {
          changes.push(...initialBatchChanges)
          updated = true
        }

        if (signerConfig?.backend === 'aws_kms') {
          const kmsSignerChanges = removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SUBMITTER_PRIVATE_KEY',
          ])
          if (kmsSignerChanges.length > 0) {
            changes.push(...kmsSignerChanges)
            updated = true
          }

          productionYaml.serviceAccount ||= {}
          const previousServiceAccount = JSON.stringify(productionYaml.serviceAccount)
          bindAwsServiceAccount(productionYaml, signerConfig.serviceAccountName || 'eth-da-submitter', signerConfig.serviceAccountRoleArn, this.dogeConfig.awsWorkloadIdentity)

          const nextServiceAccount = JSON.stringify(productionYaml.serviceAccount)
          if (previousServiceAccount !== nextServiceAccount) {
            updated = true
            changes.push({ key: 'serviceAccount', newValue: nextServiceAccount, oldValue: previousServiceAccount })
          }
        } else {
          const localSignerChanges = removeConfigMapEnvKeys(productionYaml, [
            'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_EXPECTED_ADDRESS',
            'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_KEY_ID',
            'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__KMS_REGION',
          ])
          ensureNamedSecretRef(productionYaml, 'eth-da-submitter-secret-env', localSignerChanges)
          if (localSignerChanges.length > 0) {
            changes.push(...localSignerChanges)
            updated = true
          }
        }
      }
      else if (chartName === "tso-service") {
        const edgeChanges = applyTsoPublicEdgePaths(productionYaml)
        if (edgeChanges.length > 0) {
          changes.push(...edgeChanges)
          updated = true
        }

        // TSO no longer reads these PSBT caps; its cap is a fixed constant
        // (dogeos-core #1192).
        const retiredTsoEnvChanges = removeEnvArrayKeys(productionYaml, [
          'TSO_CORRECTNESS_MAX_PSBT_BASE64_LEN',
          'TSO_CUBESIGNER_MAX_PSBT_BASE64_LEN',
        ])
        if (retiredTsoEnvChanges.length > 0) {
          changes.push(...retiredTsoEnvChanges)
          updated = true
        }

        if (!productionYaml.env) {
          this.error(`${chartName}: env not found in config`);
        }

        const todoMappings = {
          "DOGE_NETWORK": this.dogeConfig.network,
        }

        for (const [envKey, newValue] of Object.entries(todoMappings)) {
          const envVar = productionYaml.env.find((item: any) => item.name === envKey);
          if (envVar) {
            if (envVar.value !== newValue) {
              const oldValue = envVar.value;
              envVar.value = newValue;
              updated = true;
              changes.push({ key: `env.${envKey}`, newValue, oldValue });
            }
          } else {
            productionYaml.env.push({ name: envKey, value: newValue });
            updated = true;
            changes.push({ key: `env.${envKey}`, newValue, oldValue: 'undefined' });
          }
        }
      }
      else if (chartName === "metrics-exporter") {

        const l2RpcEndpoint = this.getConfigValue("general.L2_RPC_ENDPOINT");
        const l2TxFeeVaultAddr = this.getConfigValue("contracts.overrides.L2_TX_FEE_VAULT");
        const l2BridgeFeeRecipientAddr = this.getConfigValue("contracts.L2_BRIDGE_FEE_RECIPIENT_ADDR");
        const isDogeos = this.getConfigValue("general.L1_RPC_ENDPOINT") === L1_INTERFACE_RPC_ENDPOINT;
        const l1MessageQueueProxyAddr = isDogeos ? "" : this.getConfigValue("contractsFile.L1_MESSAGE_QUEUE_V2_PROXY_ADDR");
        const l1RpcEndpoint = this.getConfigValue("general.L1_RPC_ENDPOINT");

        if (productionYaml.metricsConfig) {
          if (productionYaml.metricsConfig.rollup !== undefined) {
            updated = true;
            changes.push({
              key: 'metricsConfig.rollup', newValue: 'removed',
              oldValue: JSON.stringify(productionYaml.metricsConfig.rollup)
            });
            delete productionYaml.metricsConfig.rollup;
          }

          productionYaml.metricsConfig.l1Network ||= {};
          productionYaml.metricsConfig.dogecoin ||= {};
          productionYaml.metricsConfig.dogeos ||= {};

          if (productionYaml.metricsConfig.l1Network.url !== l1RpcEndpoint) {
            updated = true;
            changes.push({
              key: `metricsConfig.l1Network.url`, newValue: l1RpcEndpoint,
              oldValue: productionYaml.metricsConfig.l1Network.url
            });
            productionYaml.metricsConfig.l1Network.url = l1RpcEndpoint;
          }

          if (productionYaml.metricsConfig.l1Network.L1_MESSAGE_QUEUE_PROXY_ADDR !== l1MessageQueueProxyAddr) {
            updated = true;
            changes.push({
              key: `metricsConfig.l1Network.L1_MESSAGE_QUEUE_PROXY_ADDR`, newValue: l1MessageQueueProxyAddr,
              oldValue: productionYaml.metricsConfig.l1Network.L1_MESSAGE_QUEUE_PROXY_ADDR
            });
            productionYaml.metricsConfig.l1Network.L1_MESSAGE_QUEUE_PROXY_ADDR = l1MessageQueueProxyAddr;
          }

          if (productionYaml.metricsConfig.dogecoin.url !== dogecoinInternalUrl) {
            updated = true;
            changes.push({
              key: `metricsConfig.dogecoin.url`, newValue: dogecoinInternalUrl,
              oldValue: productionYaml.metricsConfig.dogecoin.url
            });
            productionYaml.metricsConfig.dogecoin.url = dogecoinInternalUrl;
          }

          if (productionYaml.metricsConfig.dogeos.url !== l2RpcEndpoint) {
            updated = true;
            changes.push({
              key: `metricsConfig.dogeos.url`, newValue: l2RpcEndpoint,
              oldValue: productionYaml.metricsConfig.dogeos.url
            });
            productionYaml.metricsConfig.dogeos.url = l2RpcEndpoint;
          }

          if (productionYaml.metricsConfig.dogeos.L2_TX_FEE_VAULT_ADDR !== l2TxFeeVaultAddr) {
            updated = true;
            changes.push({
              key: `metricsConfig.dogeos.L2_TX_FEE_VAULT_ADDR`, newValue: l2TxFeeVaultAddr,
              oldValue: productionYaml.metricsConfig.dogeos.L2_TX_FEE_VAULT_ADDR
            });
            productionYaml.metricsConfig.dogeos.L2_TX_FEE_VAULT_ADDR = l2TxFeeVaultAddr;
          }

          if (productionYaml.metricsConfig.dogeos.L2_BRIDGE_FEE_RECIPIENT_ADDR !== l2BridgeFeeRecipientAddr) {
            updated = true;
            changes.push({
              key: `metricsConfig.dogeos.L2_BRIDGE_FEE_RECIPIENT_ADDR`, newValue: l2BridgeFeeRecipientAddr,
              oldValue: productionYaml.metricsConfig.dogeos.L2_BRIDGE_FEE_RECIPIENT_ADDR
            });
            productionYaml.metricsConfig.dogeos.L2_BRIDGE_FEE_RECIPIENT_ADDR = l2BridgeFeeRecipientAddr;
          }
        } else {
          productionYaml.metricsConfig = {
            dogecoin: {
              url: dogecoinInternalUrl
            },
            dogeos: {
              L2_BRIDGE_FEE_RECIPIENT_ADDR: l2BridgeFeeRecipientAddr,
              L2_TX_FEE_VAULT_ADDR: l2TxFeeVaultAddr,
              url: this.getConfigValue("general.L2_RPC_ENDPOINT")
            },
            l1Network: {
              L1_MESSAGE_QUEUE_PROXY_ADDR: l1MessageQueueProxyAddr,
              url: l1RpcEndpoint
            }
          };
          updated = true;
          changes.push({
            key: `metricsConfig`, newValue: JSON.stringify(productionYaml.metricsConfig),
            oldValue: "undefined"
          });
        }
      }
      else if (chartName === "dogecoin") {
        const dogecoinChanges = this.reconcileDogecoinValues(productionYaml)
        changes.push(...dogecoinChanges)
        if (dogecoinChanges.length > 0) updated = true
      }
      else if (chartName === "testnet-activity-helper") {
        const l2RpcEndpoint = this.getConfigValue("general.L2_RPC_ENDPOINT");
        if (productionYaml.config?.externalRpcUriL2 !== l2RpcEndpoint) {
          productionYaml.config.externalRpcUriL2 = l2RpcEndpoint;
          updated = true;
          changes.push({ key: `config.externalRpcUriL2`, newValue: l2RpcEndpoint, oldValue: productionYaml.config?.externalRpcUriL2 });
        }
      }

      {
        const previous = JSON.stringify(productionYaml)
        projectSharedAlbValues(productionYaml, `${chartName}-production.yaml`, this.albSpec)
        suppressExistingAlbIngress(productionYaml, `${chartName}-production.yaml`, this.albSpec)
        reconcileDeploymentIngresses(productionYaml, chartName, !this.flags['proof-preparation'])
        validateServiceNetworkPolicy(productionYaml, chartName, this.flags['proof-preparation'])
        if (previous !== JSON.stringify(productionYaml)) {
          changes.push({key: 'ingress', newValue: 'reconciled controller settings', oldValue: 'previous controller settings'})
          updated = true
        }
      }

      // Existing ALB projection above may disable Ingress, so choose the host
      // environment only after the effective ingress state is known.
      if (chartName === 'blockscout' && reconcileBlockscoutFrontend(productionYaml['blockscout-stack'],
        this.getConfigValue('ingress.BLOCKSCOUT_HOST'), this.getConfigValue('general.CHAIN_NAME_L2'), this.getConfigValue('general.CHAIN_ID_L2'))) {
        changes.push({key: 'blockscout-stack.frontend', newValue: 'canonical network config and unique environment', oldValue: 'legacy environment'})
        updated = true
      }

      const pcRpcFile = path.resolve(path.dirname(path.resolve(valuesDir)), 'proof-coordinator/ProofCoordinator.toml')
      const selectedRpcKeys = chartName === 'proof-coordinator' && fs.existsSync(pcRpcFile) ? proofCoordinatorRpcKeys(fs.readFileSync(pcRpcFile, 'utf8')) : undefined
      if (reconcileEthereumRpcSecrets(productionYaml, chartName, this.dogeConfig.ethereumRpcSecretStore ?? readEthereumRpcSecretStore(), selectedRpcKeys)) {
        updated = true
        changes.push({key: 'ethereumRpcSecrets', newValue: 'Secret references', oldValue: '[previous configuration]'})
      }

      if (['eth-da-submitter', 'fee-oracle'].includes(chartName)) {
        const signerKey = chartName === 'fee-oracle' ? 'l2GasOracleSender' : 'l1CommitSender'
        if (this.dogeConfig.signers?.[signerKey]?.backend === 'aws_kms') {
          const secret = productionYaml.externalSecrets?.[`${chartName}-secret-env`]
          const privateKey = chartName === 'fee-oracle' ? 'DOGEOS_FEE_ORACLE_PRIVATE_KEY' : 'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SUBMITTER_PRIVATE_KEY'
          if (secret?.data?.some((item: any) => item.secretKey === privateKey)) {
            secret.data = secret.data.filter((item: any) => item.secretKey !== privateKey)
            updated = true
            changes.push({key: 'externalSecrets.signer', newValue: 'KMS; RPC Secret retained', oldValue: '[previous configuration]'})
          }
        }
      }

      if (ETHEREUM_RPC_KEYS[chartName]) {
        for (const change of changes) {
          change.oldValue = '[redacted]'; change.newValue = '[reconciled]'
        }
      }

      // reth.extraArgs is deliberately outside prep-charts ownership. Restore
      // both its value and its presence/absence after every Reth reconciliation.
      if (rethExtraArgsSnapshot) {
        restoreRethExtraArgs(productionYaml, rethExtraArgsSnapshot)
      }

      if (updated) {
        if (!this.jsonMode) {
          this.log(`\nFor ${chalk.cyan(file)}:`)
          this.log(chalk.green('Changes:'))
          for (const change of changes) {
            this.log(`  ${chalk.yellow(change.key)}: ${change.oldValue} -> ${change.newValue}`)
          }
        }

        let shouldUpdate = this.nonInteractive
        if (!this.nonInteractive) {
          shouldUpdate = await confirm({ message: `Do you want to apply these changes to ${file}?` })
        }

        if (shouldUpdate) {
          const yamlString = yaml.dump(productionYaml, YAML_DUMP_OPTIONS)

          fs.writeFileSync(yamlPath, yamlString)
          this.jsonCtx.logSuccess(`Updated ${file}`)
          updatedCharts++
        } else {
          this.jsonCtx.info(`Skipped updating ${file}`)
          skippedCharts++
        }
      } else {
        this.jsonCtx.info(`No changes needed in ${file}`)
        skippedCharts++
      }
    }


    return { skipped: skippedCharts, updated: updatedCharts }
  }

  private async processSequencerRethInstanceFiles(valuesDir: string): Promise<{ skipped: number; updated: number }> {
    const instances = this.dogeConfig.sequencerReth?.instances ?? []
    if (instances.length === 0) return { skipped: 0, updated: 0 }

    let updatedCharts = 0
    let skippedCharts = 0
    const templateFilePath = path.join(valuesDir, 'l2-reth-sequencer-production.yaml')

    for (const instance of instances) {
      const destFilePath = path.join(valuesDir, getSequencerRethValuesFileName(instance.index))
      if (fs.existsSync(destFilePath)) {
        skippedCharts++
        continue
      }

      if (!fs.existsSync(templateFilePath)) {
        this.error(
          `${getSequencerRethValuesFileName(instance.index)} not found and reth template ${templateFilePath} is missing. ` +
          `Create l2-reth-sequencer-production.yaml or ${getSequencerRethValuesFileName(instance.index)}; prep-charts will not reuse old l2-sequencer values.`
        )
      }

      const templateContent = fs.readFileSync(templateFilePath, 'utf8')
      const newYamlContent = templateContent.replaceAll('__INSTANCE_INDEX__', instance.index.toString())
      fs.writeFileSync(destFilePath, newYamlContent)
      this.jsonCtx.logSuccess(`Created ${path.relative(process.cwd(), destFilePath) || destFilePath}`)
      updatedCharts++
    }

    return { skipped: skippedCharts, updated: updatedCharts }
  }

  private rebaseProofIntentForStaging(
    transaction: GenerationTransaction,
    resolved: ResolvedProofIntent,
  ): ResolvedProofIntent {
    let sourcePath = resolved.source.path
    try {
      sourcePath = transaction.toStagingPath(sourcePath)
    } catch {
      // An explicitly selected source outside the deployment root remains
      // read-only and is recorded as an absolute contract path.
    }

    return {
      deploymentName: resolved.deploymentName,
      intent: resolved.intent,
      network: resolved.network,
      proofCoordinator: resolved.proofCoordinator,
      proofTopology: resolved.proofTopology,
      proverPublicUrl: resolved.proverPublicUrl,
      source: {
        ...resolved.source,
        path: sourcePath,
      },
      warnings: resolved.warnings,
    }
  }

  private rebaseProofResultFromStaging(
    transaction: GenerationTransaction,
    result: ReconcileProofKubernetesResult,
  ): ReconcileProofKubernetesResult {
    return {
      ...result,
      files: result.files.map(file => transaction.toOriginalPath(file)),
    }
  }

  /** Dogecoin bootstrap shares the same reconciliation as full chart preparation. */
  private reconcileDogecoinValues(productionYaml: any): Array<{key: string; newValue: string; oldValue: string}> {
    const changes: Array<{key: string; newValue: string; oldValue: string}> = []
    const oldIngress = JSON.stringify(productionYaml.ingress)
    reconcileDeploymentIngresses(productionYaml, 'dogecoin', !this.flags['proof-preparation'])
    if (oldIngress !== JSON.stringify(productionYaml.ingress)) changes.push({key: 'ingress', newValue: 'ALB', oldValue: 'previous controller settings'})
    const dogecoinEndpoints = resolveDogecoinKubernetesEndpoints(this.dogeConfig)
    const isRegtest = this.dogeConfig.network === "regtest";
    const isTestnet = this.dogeConfig.network === "testnet";
    if (!productionYaml.dogecoinConf || typeof productionYaml.dogecoinConf !== 'object') {
      productionYaml.dogecoinConf = {}
    }

    if (!productionYaml.service || typeof productionYaml.service !== 'object') {
      productionYaml.service = {}
    }

    if (productionYaml.fullnameOverride !== dogecoinEndpoints.serviceName) {
      const oldValue = productionYaml.fullnameOverride;
      productionYaml.fullnameOverride = dogecoinEndpoints.serviceName;
      changes.push({ key: `fullnameOverride`, newValue: dogecoinEndpoints.serviceName, oldValue: String(oldValue || 'undefined') });
    }

    const dogecoinConf_regtest = productionYaml.dogecoinConf?.regtest;
    const expected_regtest = isRegtest ? 1 : 0;
    if (dogecoinConf_regtest !== expected_regtest) {
      productionYaml.dogecoinConf.regtest = expected_regtest;
      changes.push({ key: `dogecoinConf.regtest`, newValue: String(expected_regtest), oldValue: String(dogecoinConf_regtest) });
    }

    const dogecoinConf_testnet = productionYaml.dogecoinConf?.testnet;
    const expected_testnet = isTestnet ? 1 : 0;
    if (dogecoinConf_testnet !== expected_testnet) {
      productionYaml.dogecoinConf.testnet = expected_testnet;
      changes.push({ key: `dogecoinConf.testnet`, newValue: String(expected_testnet), oldValue: String(dogecoinConf_testnet) });
    }

    const service_port = productionYaml.service?.port;
    const expected_service_port = dogecoinEndpoints.p2pPort;
    if (service_port !== expected_service_port) {
      productionYaml.service.port = expected_service_port;
      changes.push({ key: `service.port`, newValue: String(expected_service_port), oldValue: String(service_port) });
    }

    const service_rpcPort = productionYaml.service?.rpcPort;
    const expected_service_rpcPort = dogecoinEndpoints.rpcPort;
    if (service_rpcPort !== expected_service_rpcPort) {
      productionYaml.service.rpcPort = expected_service_rpcPort;
      changes.push({ key: `service.rpcPort`, newValue: String(expected_service_rpcPort), oldValue: String(service_rpcPort) });
    }

    // Storage settings belong to the deployment values; never infer or resize them here.
    const rpcUser = productionYaml.dogecoinConf?.rpcuser;
    const expectedRpcUser = this.dogeConfig.dogecoinClusterRpc?.username;
    if (rpcUser !== expectedRpcUser) {
      productionYaml.dogecoinConf.rpcuser = expectedRpcUser;
      changes.push({ key: `dogecoinConf.rpcuser`, newValue: String(expectedRpcUser), oldValue: String(rpcUser) });
    }

    // Process dogecoin ingress.
    if (productionYaml.ingress) {
      const configValue = this.getConfigValue('ingress.DOGECOIN_HOST');
      this.processIngressHosts(productionYaml.ingress, configValue, changes);
    }

    return changes
  }

  private reconcileProofKubernetes(valuesDir: string): ReconcileProofKubernetesResult {
    if (!this.proofIntent) throw new Error('proof topology is not configured')
    const coordinatorIngressHost = this.getConfigValue('ingress.PROOF_COORDINATOR_HOST')
    const proofDogecoinRpcUrl = resolveDogecoinServiceRpcUrl({
      kubernetes: this.dogeConfig.kubernetes,
      network: this.dogeConfig.network,
    })
    const coordinatorConfigPath = path.resolve('proof-coordinator/ProofCoordinator.toml')
    const result = reconcileProofKubernetes({
      coordinatorConfigPath,
      coordinatorIngressHost: typeof coordinatorIngressHost === 'string'
        ? coordinatorIngressHost
        : undefined,
      deferIngressValidation: this.flags['proof-preparation'],
      deploymentDir: process.cwd(),
      ethereumDaBlobSource: proofTopologyEthereumDaBlobSource(this.dogeConfig.ethereumDa),
      ethereumL1RpcUrl: this.dogeConfig.ethereumDa?.submitterRpcUrl,
      ethereumRpcSecretStore: this.dogeConfig.ethereumRpcSecretStore,
      intent: this.proofIntent,
      materialsReceipt: this.flags['proof-materials-receipt'],
      network: this.dogeConfig.network,
      proofTopologyBridge: {
        dogecoinNetwork: this.dogeConfig.network,
        dogecoinRpcPassword: String(this.dogeConfig.dogecoinClusterRpc?.password || ''),
        dogecoinRpcUrl: proofDogecoinRpcUrl,
        dogecoinRpcUser: String(this.dogeConfig.dogecoinClusterRpc?.username || ''),
      },
      proofTopologyCompilerBinary: this.flags['proof-topology-compiler-binary'],
      proofTopologyCompilerImage: this.flags['proof-topology-compiler-image'],
      publicationReceipt: this.flags['proof-publication-receipt'],
      valuesDir,
    })
    this.jsonCtx.logSuccess(
      `Reconciled ${result.mode} proof K8s configuration; contract ${result.contract.generationId}`,
    )

    return result
  }

  private removeLegacyRethTrustedPeersEnv(productionYaml: any): boolean {
    if (!productionYaml.configMaps?.env?.data || !('RETH_TRUSTED_PEERS' in productionYaml.configMaps.env.data)) {
      return false
    }

    delete productionYaml.configMaps.env.data.RETH_TRUSTED_PEERS
    return true
  }

  private requireSigner(signerKey: 'l1CommitSender' | 'l2GasOracleSender') {
    try {
      return getRequiredManagedSignerConfig(this.dogeConfig, signerKey)
    } catch (error) {
      this.jsonCtx.error(
        'E610_SIGNER_CONFIG_MISSING',
        error instanceof Error ? error.message : String(error),
        'CONFIGURATION',
        true,
        { signer: signerKey }
      )
    }
  }

  private requireSignerAddress(signerKey: 'l1CommitSender' | 'l2GasOracleSender'): string {
    try {
      return getRequiredManagedSignerAddress(this.dogeConfig, signerKey)
    } catch (error) {
      this.jsonCtx.error(
        'E610_SIGNER_CONFIG_MISSING',
        error instanceof Error ? error.message : String(error),
        'CONFIGURATION',
        true,
        {signer: signerKey},
      )
    }
  }

  private async validateMakefile(skipAuthCheck: boolean): Promise<void> {
    this.log(chalk.blue('Validating Makefile...'))
    const makefilePath = path.join(process.cwd(), 'Makefile')
    if (!fs.existsSync(makefilePath)) {
      this.error('Makefile not found in the current directory.')
    }

    const makefileContent = fs.readFileSync(makefilePath, 'utf8')
    const installCommands = parseHelmUpgradeRecipes(makefileContent)

    if (installCommands.length === 0) {
      this.warn('No Helm upgrade commands found in the Makefile.')
      return
    }

    for (const command of installCommands) {
      const chartName = command.release
      if (command.chart.startsWith('oci://')) {
        const ociUrl = command.chart
        const ociVersion = command.version || ''

        if (!skipAuthCheck) {
          const hasAccess = this.validateOCIAccess(ociUrl, ociVersion)

          if (hasAccess) {
            this.log(chalk.green(`Access verified for chart: ${chartName}`))
          } else {
            this.log(chalk.red(`Unable to access chart: ${chartName}`))
            this.log('This might be due to authentication issues.')
            this.log('To authenticate, run the command with the following flags:')
            this.log('--github-username=your-username --github-token=your-personal-access-token')
            this.log('You can create a Personal Access Token at: https://github.com/settings/tokens')
            this.log('Ensure the token has the necessary permissions to access the required repositories.')
          }
        }

      }

      for (const valuesFile of command.valuesFiles) {
        if (fs.existsSync(valuesFile)) {
          this.log(chalk.green(`Values file verified: ${valuesFile}`))
        } else {
          this.log(chalk.red(`Values file not found: ${valuesFile}`))
        }
      }
    }
  }

  private validateOCIAccess(ociUrl: string, ociVersion: string): boolean {
    try {
      const args = ['show', 'chart', ociUrl]
      if (ociVersion) {
        args.push('--version', ociVersion)
      }

      execFileSync('helm', args, { stdio: 'pipe' })
      return true
    } catch {
      return false
    }
  }
}

export {ethDaCutoverEnvProblems} from '../../utils/ethereum-da-runtime.js'
