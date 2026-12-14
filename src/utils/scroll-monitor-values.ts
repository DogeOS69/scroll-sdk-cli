/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values are dynamic YAML mappings. */
import {isDeepStrictEqual} from 'node:util'

import type {EthereumDaFeeSpikeTier} from '../types/deployment-spec.js'
import type {DogeConfig} from '../types/doge-config.js'
import type {MonitoringConfig} from './monitoring-slack.js'

import {ETHEREUM_DA_DEFAULT_FEE_SPIKE_MAX_WAIT_SECONDS, parseEthereumDaDurationSeconds} from './ethereum-da-runtime.js'
import {resolveEthereumRpc} from './ethereum-rpc-secrets.js'
import {grafanaAdminReference} from './grafana-admin.js'
import {withScrapeJob} from './scrape-jobs.js'
import {getRequiredManagedSignerAddress} from './signer-roles.js'

/** Default FeeOracleAccountBalanceLow threshold, in native L2 units. */
export const FEE_ORACLE_MINIMUM_BALANCE = 5

const ATTESTATION_SIGNER_JOB = 'attestation-signer'

interface MonitorChange {
  key: string
  newValue: string
  oldValue: string
}

interface MonitorInputs {
  dogeConfig: Pick<DogeConfig, 'accounts' | 'ethereumDa' | 'signers'>
  l2ChainId: unknown
  l2RpcUrl: unknown
}

/** Only verifier-policy deployments promise a Permitted explain-tree observation. */
export function reconcileScrollMonitorCubesigner(values: any, resolved = 'production_verifier_key_policy'): MonitorChange[] {
  if (!['production_verifier_key_policy', 'transport_only'].includes(resolved)) throw new Error('Invalid CubeSigner monitoring policy mode')
  values.serviceAlerts ??= {}
  if (values.serviceAlerts.cubesignerPolicyMode === resolved) return []
  const change = {key: 'serviceAlerts.cubesignerPolicyMode', newValue: resolved, oldValue: String(values.serviceAlerts.cubesignerPolicyMode)}
  values.serviceAlerts.cubesignerPolicyMode = resolved
  return [change]
}

/** Bootstrap credentials belong in a Secret, never in Helm values or change previews. */
export function reconcileScrollMonitorGrafana(values: any, config?: DogeConfig['grafana']): MonitorChange[] {
  if (!config) return []
  const grafana = structuredClone(mapping(values.grafana, 'grafana'))
  const admin = mapping(grafana.admin, 'grafana.admin')
  const changes: MonitorChange[] = []
  for (const [key, value] of Object.entries(grafanaAdminReference(config))) {
    if (admin[key] === value) continue
    changes.push({key: `grafana.admin.${key}`, newValue: value, oldValue: String(admin[key])})
    admin[key] = value
  }

  for (const key of ['adminUser', 'adminPassword']) {
    if (!(key in grafana)) continue
    delete grafana[key]
    changes.push({key: `grafana.${key}`, newValue: '[stored in Secret]', oldValue: '[redacted]'})
  }

  const reference = grafanaAdminReference(config)
  const externalSecrets = mapping(values.externalSecrets, 'externalSecrets')
  const previous = externalSecrets[reference.existingSecret]
  const external = structuredClone(mapping(previous, `externalSecrets.${reference.existingSecret}`))
  external.provider ??= 'aws'
  external.serviceAccount ??= 'external-secrets'
  external.refreshInterval ??= '2m'
  const data = Array.isArray(external.data) ? external.data : []
  // Keep provider, path, region and unrelated keys selected by the operator.
  for (const secretKey of [reference.userKey, reference.passwordKey]) {
    const item = data.find((entry: any) => entry.secretKey === secretKey)
    if (item) {
      item.remoteRef = {...item.remoteRef, property: secretKey}
    } else {
      data.push({remoteRef: {key: `${reference.existingSecret}-env`, property: secretKey}, secretKey})
    }
  }

  external.data = data
  if (JSON.stringify(previous) !== JSON.stringify(external)) {
    externalSecrets[reference.existingSecret] = external
    values.externalSecrets = externalSecrets
    changes.push({key: `externalSecrets.${reference.existingSecret}`, newValue: '[external admin Secret reference]', oldValue: '[reference]'})
  }

  grafana.admin = admin
  if (changes.length > 0) values.grafana = grafana
  return changes
}

function mapping(value: any, label: string): Record<string, any> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a YAML mapping`)
  }

  return value
}

function chainId(value: unknown, label: string): string {
  const text = String(value ?? '').trim()
  if ((typeof value === 'number' && !Number.isSafeInteger(value))
    || !/^(?:\d+|0x[\dA-Fa-f]+)$/.test(text) || BigInt(text) <= 0n) {
    throw new Error(`${label} must be a positive decimal or hexadecimal chain ID for scroll-monitor`)
  }

  return BigInt(text).toString()
}

function rpcUrl(value: unknown, label: string): string {
  try {
    const text = resolveEthereumRpc(value, label)
    const parsed = new URL(text)
    if (['http:', 'https:'].includes(parsed.protocol) && !text.includes('<TODO>')) return text
  } catch {
    // Report the config key without exposing credentials embedded in a URL.
  }

  throw new Error(`${label} must be an HTTP(S) RPC URL for scroll-monitor`)
}

/** Spec thresholds win when set; otherwise the values file keeps its setting. */
export function reconcileScrollMonitorAlerts(values: any, alerts?: MonitoringConfig['alerts']): MonitorChange[] {
  const changes: MonitorChange[] = []
  const stall = alerts?.l2BatchStallSeconds
  const business = mapping(values.businessAlerts, 'businessAlerts')
  if (stall !== undefined && business.l2BatchStallSeconds !== stall) {
    changes.push({key: 'businessAlerts.l2BatchStallSeconds', newValue: String(stall), oldValue: String(business.l2BatchStallSeconds)})
    values.businessAlerts = {...business, l2BatchStallSeconds: stall}
  }

  const minimum = alerts?.feeWalletMinimumDoge
  const balance = mapping(values.balanceMonitoring, 'balanceMonitoring')
  const feeWallet = mapping(balance.feeWallet, 'balanceMonitoring.feeWallet')
  if (minimum !== undefined && feeWallet.minimumDoge !== minimum) {
    changes.push({key: 'balanceMonitoring.feeWallet.minimumDoge', newValue: String(minimum), oldValue: String(feeWallet.minimumDoge)})
    values.balanceMonitoring = {...balance, feeWallet: {...feeWallet, minimumDoge: minimum}}
  }

  return changes
}

const FEE_SPIKE_ALERT = 'EthDAPublishBacklogStalled'

/**
 * EthDAPublishBacklogStalled stays quiet during a deliberate fee-spike wait no longer than
 * feeSpikeMaxWaitSeconds, which must equal the longest submitter max_wait. Spec tiers set it;
 * unset or empty tiers leave the values file alone (with no wait there is nothing to exempt).
 */
export function reconcileScrollMonitorFeeSpikeWait(
  values: any,
  tiers?: ReadonlyArray<Pick<EthereumDaFeeSpikeTier, 'maxWait'>>,
): MonitorChange[] {
  if (!tiers || tiers.length === 0) return []
  const seconds = Math.ceil(Math.max(...tiers.map(tier => {
    const parsed = parseEthereumDaDurationSeconds(String(tier.maxWait))
    if (parsed === undefined) throw new Error(`ethereumDa.publish.feeSpikeTiers maxWait ${JSON.stringify(tier.maxWait)} is not a submitter duration`)
    return parsed
  })))
  const timing = mapping(values.alertTiming, 'alertTiming')
  const rules = mapping(timing.rules, 'alertTiming.rules')
  const rule = mapping(rules[FEE_SPIKE_ALERT], `alertTiming.rules.${FEE_SPIKE_ALERT}`)
  const current = rule.feeSpikeMaxWaitSeconds ?? ETHEREUM_DA_DEFAULT_FEE_SPIKE_MAX_WAIT_SECONDS
  if (current === seconds) return []
  values.alertTiming = {...timing, rules: {...rules, [FEE_SPIKE_ALERT]: {...rule, feeSpikeMaxWaitSeconds: seconds}}}
  return [{key: `alertTiming.rules.${FEE_SPIKE_ALERT}.feeSpikeMaxWaitSeconds`, newValue: String(seconds), oldValue: String(current)}]
}

/**
 * The spec owns the attestation-signer switch and scrape job when it sets them.
 * The change preview leaves out the host addresses.
 */
export function reconcileScrollMonitorAttestationSigner(values: any, config?: MonitoringConfig['attestationSigner']): MonitorChange[] {
  if (!config) return []
  const changes: MonitorChange[] = []
  const current = mapping(values.attestationSignerMonitoring, 'attestationSignerMonitoring')
  if (current.enabled !== config.enabled) {
    changes.push({key: 'attestationSignerMonitoring.enabled', newValue: String(config.enabled), oldValue: String(current.enabled)})
    values.attestationSignerMonitoring = {...current, enabled: config.enabled}
  }

  const stack = structuredClone(mapping(values['kube-prometheus-stack'], 'kube-prometheus-stack'))
  const previous = stack.prometheus?.prometheusSpec?.additionalScrapeConfigs ?? []
  if (!Array.isArray(previous)) throw new TypeError('Attestation signer scrape generation requires array additionalScrapeConfigs')
  const targets = [...new Set(config.targets ?? [])].sort()
  const scrape = {job_name: ATTESTATION_SIGNER_JOB, metrics_path: '/metrics', static_configs: [{targets}]}
  const jobs = withScrapeJob(previous, ATTESTATION_SIGNER_JOB, config.enabled ? scrape : undefined)
  if (isDeepStrictEqual(previous, jobs)) return changes
  stack.prometheus ??= {}
  stack.prometheus.prometheusSpec ??= {}
  stack.prometheus.prometheusSpec.additionalScrapeConfigs = jobs
  values['kube-prometheus-stack'] = stack
  changes.push({key: 'kube-prometheus-stack.prometheus.prometheusSpec.additionalScrapeConfigs', newValue: config.enabled ? `${ATTESTATION_SIGNER_JOB} job with ${targets.length} target(s)` : `${ATTESTATION_SIGNER_JOB} job removed`, oldValue: '[previous scrape jobs]'})
  return changes
}

/** Reconcile public service identities; retain operator thresholds and Secret-owned RPC URLs. */
export function reconcileScrollMonitorBalances(values: any, inputs: MonitorInputs): MonitorChange[] {
  const current = mapping(values.balanceMonitoring, 'balanceMonitoring')
  if (current.enabled === false) return []

  // Validate and build on a copy so a bad second account cannot leave a partial update.
  const balance = structuredClone(current)
  balance.exporter = mapping(balance.exporter, 'balanceMonitoring.exporter')
  balance.feeWallet = mapping(balance.feeWallet, 'balanceMonitoring.feeWallet')
  balance.ethereum = mapping(balance.ethereum, 'balanceMonitoring.ethereum')
  const changes: MonitorChange[] = []
  const set = (target: Record<string, any>, key: string, value: unknown, prefix: string) => {
    if (target[key] === value) return
    changes.push({
      key: `balanceMonitoring.${prefix}${key}`,
      newValue: key === 'rpcUrl' ? '[redacted]' : String(value),
      oldValue: key === 'rpcUrl' ? '[redacted]' : String(target[key]),
    })
    target[key] = value
  }

  const threshold = (target: Record<string, any>, key: string, fallback: number, prefix: string) => {
    const value = target[key]
    if (value === undefined || value === null || value === '' || value === '<TODO>') {
      set(target, key, fallback, prefix)
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`balanceMonitoring.${prefix}${key} must be a nonnegative number`)
    }
  }

  set(balance, 'enabled', true, '')
  if (balance.exporter.enabled === undefined) set(balance.exporter, 'enabled', true, 'exporter.')
  if (balance.feeWallet.enabled === undefined) set(balance.feeWallet, 'enabled', true, 'feeWallet.')
  threshold(balance.feeWallet, 'minimumDoge', 100, 'feeWallet.')

  for (const [account, minimumEth] of [['feeOracle', FEE_ORACLE_MINIMUM_BALANCE], ['ethDaSubmitter', 0.1]] as const) {
    const prefix = `ethereum.${account}.`
    const target = mapping(balance.ethereum[account], `balanceMonitoring.ethereum.${account}`)
    balance.ethereum[account] = target
    threshold(target, 'minimumEth', minimumEth, prefix)

    // External exporters own their connection settings and supply the same metrics.
    if (balance.exporter.enabled === false) continue

    const feeOracle = account === 'feeOracle'
    const address = getRequiredManagedSignerAddress(
      inputs.dogeConfig, feeOracle ? 'l2GasOracleSender' : 'l1CommitSender',
    )
    const expectedChainId = chainId(
      feeOracle ? inputs.l2ChainId : inputs.dogeConfig.ethereumDa?.chainId,
      feeOracle ? 'general.CHAIN_ID_L2' : 'ethereumDa.chainId',
    )
    set(target, 'address', address, prefix)
    set(target, 'expectedChainId', expectedChainId, prefix)

    // An explicit empty URL delegates this field to an existing Kubernetes Secret.
    const secretOwnsRpc = typeof balance.exporter.envFromSecret === 'string'
      && balance.exporter.envFromSecret.trim() !== '' && target.rpcUrl === ''
    if (!secretOwnsRpc) {
      set(target, 'rpcUrl', rpcUrl(
        feeOracle ? inputs.l2RpcUrl : inputs.dogeConfig.ethereumDa?.submitterRpcUrl,
        feeOracle ? 'general.L2_RPC_ENDPOINT' : 'ethereumDa.submitterRpcUrl',
      ), prefix)
    }
  }

  if (changes.length > 0) values.balanceMonitoring = balance
  return changes
}
