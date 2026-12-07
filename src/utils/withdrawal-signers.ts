/* eslint-disable @typescript-eslint/no-explicit-any -- Native TOML and Helm values documents. */
import bitcore from 'bitcore-lib-doge'

export const WITHDRAWAL_SEQUENCER_KEY_ENV = 'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY'
export const WITHDRAWAL_FEE_KEY_ENV = 'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'

type WithdrawalKms = {endpoint_url?: string; expected_pubkey: string; key_id: string; region: string}

/** Validate one native `[*_kms]` block; its WIF field must be absent (Core refuses both). */
function withdrawalKms(config: any, field: 'fee_signer_kms' | 'sequencer_signer_kms', keyField: 'fee_signer_key' | 'sequencer_signer_key', label: string): WithdrawalKms | undefined {
  const kms = config[field]
  if (kms === undefined) return undefined
  if (config[keyField] !== undefined) throw new Error(`Withdrawal ${label} local key and KMS backend are mutually exclusive`)
  if (!kms || typeof kms !== 'object' || Array.isArray(kms) || Object.keys(kms).some(key => !['endpoint_url', 'expected_pubkey', 'key_id', 'region'].includes(key))) throw new Error(`Invalid withdrawal ${label} KMS configuration`)
  for (const name of ['key_id', 'region', 'expected_pubkey']) if (typeof kms[name] !== 'string' || !kms[name].trim()) throw new Error(`Withdrawal ${label} KMS requires ${name}`)
  if (!/^(02|03)[\da-f]{64}$/.test(kms.expected_pubkey)) throw new Error(`Withdrawal ${label} KMS requires a pinned compressed public key`)
  bitcore.PublicKey.fromString(kms.expected_pubkey)
  if (kms.endpoint_url !== undefined && (typeof kms.endpoint_url !== 'string' || !kms.endpoint_url.trim())) throw new Error(`Invalid withdrawal ${label} KMS endpoint`)
  return {...kms}
}

export function withdrawalSequencerKms(config: any): WithdrawalKms | undefined {
  return withdrawalKms(config, 'sequencer_signer_kms', 'sequencer_signer_key', 'sequencer')
}

export function withdrawalFeeKms(config: any): WithdrawalKms | undefined {
  const kms = withdrawalKms(config, 'fee_signer_kms', 'fee_signer_key', 'fee')
  if (kms && typeof config.fee_signer_address !== 'string') throw new Error('Withdrawal fee KMS requires fee_signer_address')
  const sequencer = withdrawalSequencerKms(config)
  if (kms && sequencer && (kms.key_id === sequencer.key_id || kms.expected_pubkey === sequencer.expected_pubkey)) throw new Error('Withdrawal fee and sequencer KMS keys must differ')
  return kms
}

/** KMS metadata lives in native TOML, never in an env override or a WIF Secret. */
export function reconcileWithdrawalSignerValues(values: any, config: any): boolean {
  const sequencerKms = withdrawalSequencerKms(config)
  const feeKms = withdrawalFeeKms(config)
  const before = JSON.stringify(values)
  const removedKeys = new Set([...(sequencerKms ? [WITHDRAWAL_SEQUENCER_KEY_ENV] : []), ...(feeKms ? [WITHDRAWAL_FEE_KEY_ENV] : [])])
  const stale = (name: string) => name.startsWith('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KMS__') || name.startsWith('DOGEOS_WITHDRAWAL_FEE_SIGNER_KMS__') || removedKeys.has(name)
  if (Array.isArray(values.env)) values.env = values.env.filter((entry: any) => !stale(entry.name ?? ''))
  for (const key of Object.keys(values.configMaps?.env?.data ?? {})) if (stale(key)) delete values.configMaps.env.data[key]
  if (removedKeys.size > 0) {
    for (const secret of Object.values(values.externalSecrets ?? {}) as any[]) {
      if (Array.isArray(secret.data)) secret.data = secret.data.filter((entry: any) => !removedKeys.has(entry.secretKey))
    }
  }

  return before !== JSON.stringify(values)
}
