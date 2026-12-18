/* eslint-disable @typescript-eslint/no-explicit-any -- TOML exposes dynamic values */
import * as toml from '@iarna/toml'
import { Command, Flags } from '@oclif/core'
import chalk from 'chalk'
import * as yaml from 'js-yaml'
import fs from 'node:fs'
import path from 'node:path'

import type { DogeConfig } from '../../types/doge-config.js'
import type { AttestationSignerDescriptor } from '../../utils/attestation-signer-descriptor.js'

import { getSetupDefaultsPath } from '../../config/constants.js'
import { loadAttestationSignerDescriptor } from '../../utils/attestation-signer-descriptor.js'
import { dogeConfigToToml, loadDogeConfigWithSelection } from '../../utils/doge-config.js'
import { JsonOutputContext } from '../../utils/json-output.js'
import { updateSignerTransport } from '../../utils/signer-transport.js'
import { assertSignerTransportChartVersion } from '../../utils/spec-bootstrap.js'
import { WP_VALUES_FILE } from '../../utils/tso-signer-polls.js'

function csv(value: string | undefined): string[] {
  return value?.split(',').map(item => item.trim()).filter(Boolean) || []
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
  const value = raw === undefined ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
  return value
}

export class AttestationSignerCommand extends Command {
  static description = 'Import signer-init descriptors from partner-operated attestation-signers and select the bootstrap bridge keyset. This command consumes only the attestation and transport (secp256k1 and ML-DSA-65) public keys and never provisions keys, deployments, or network probes. Signers dial out to the TSO, so no signer endpoint is imported. Current dogeos-core runtime preflight occurs after partners install the post-genesis canonical-context bundle.'

  static examples = [
    '$ scrollsdk setup attestation-signer --descriptor partner-a.json --descriptor partner-b.json --descriptor ours.json --threshold 2',
    '$ scrollsdk setup attestation-signer --descriptor-dir descriptors/ --threshold 3 --active-signer-ids partner-a,partner-b,ours-0',
    '$ scrollsdk setup attestation-signer --update-transport --descriptor partner-a.json',
  ]

  static flags = {
    'active-signer-ids': Flags.string({ description: 'Comma-separated signer IDs entering initial bridge setup (default: every imported descriptor)' }),
    config: Flags.string({ char: 'c', description: 'Path to doge-config.toml' }),
    descriptor: Flags.string({ description: 'attestation-signer-descriptor JSON file; repeat per signer', multiple: true }),
    'descriptor-dir': Flags.string({ description: 'Directory whose *.json files are all loaded as descriptors (default: descriptors/ when it exists and no --descriptor is given)' }),
    json: Flags.boolean({ default: false, description: 'Output structured JSON' }),
    threshold: Flags.string({ description: 'Initial bridge attestation threshold (T of the active set)' }),
    'update-transport': Flags.boolean({ default: false, description: `For a deployed bridge: only replace the transport keys of signers already in ${WP_VALUES_FILE}, matched by attestation key. The signer set, the threshold and the initial bridge keyset do not change`, exclusive: ['active-signer-ids', 'threshold'] }),
  }

  // Lower-level setup utility; retain direct access for focused maintenance.
  static override hidden = true

  async run(): Promise<void> {
    const { flags } = await this.parse(AttestationSignerCommand)
    const json = new JsonOutputContext('setup attestation-signer', flags.json)
    try {
      const descriptors = this.loadDescriptors(flags)
      const loaded = await loadDogeConfigWithSelection(flags.config, 'scrollsdk setup doge-config')
      const { config } = loaded

      for (const descriptor of descriptors) {
        if (descriptor.network !== config.network) {
          throw new Error(`descriptor ${descriptor.id} is for network ${descriptor.network}, but doge-config network is ${config.network}`)
        }
      }

      if (flags['update-transport']) {
        const {pending, updated} = this.updateTransport(descriptors, config)
        fs.writeFileSync(loaded.configPath, dogeConfigToToml(config))
        for (const key of pending) json.addWarning(`Signer ${key} still has no ML-DSA-65 transport key; the WP refuses it since dogeos-core #2018`)
        if (flags.json) json.success({pending, updated})
        else this.log(chalk.green(`Updated the transport keys of ${updated.join(', ')} in ${WP_VALUES_FILE}. Install the withdrawal processor after the TSO restarts: a running TSO keeps the old keys.`))
        return
      }

      const byId = new Map(descriptors.map(descriptor => [descriptor.id, descriptor]))
      const requestedActive = csv(flags['active-signer-ids'])
      const activeSignerIds = requestedActive.length > 0 ? requestedActive
        : config.attestationSigner?.activeSignerIds ?? descriptors.map(descriptor => descriptor.id)
      if (new Set(activeSignerIds).size !== activeSignerIds.length || activeSignerIds.some(id => !byId.has(id))) {
        throw new Error('active-signer-ids must be unique members of the imported descriptor set')
      }

      const threshold = positiveInteger(flags.threshold, config.attestationSigner?.threshold || Math.ceil(activeSignerIds.length * 2 / 3), 'threshold')
      if (threshold > activeSignerIds.length) throw new Error('threshold cannot exceed the initial active signer count')

      config.attestationSigner = {
        activeSignerIds,
        external: descriptors.map(descriptor => ({
          id: descriptor.id,
          publicKey: descriptor.publicKey,
          transportMldsaPubkey: descriptor.transportMldsaPubkey,
          transportPubkey: descriptor.transportPubkey,
        })),
        mode: 'external',
        threshold,
      }
      fs.writeFileSync(loaded.configPath, dogeConfigToToml(config))
      this.writeInitialBridgeConfig(descriptors, activeSignerIds, threshold)

      const result = {
        activeSignerIds,
        signerCount: descriptors.length,
        signers: config.attestationSigner.external,
        threshold,
      }
      if (flags.json) json.success(result)
      else this.log(chalk.green(`Imported ${descriptors.length} external signer descriptors; bridge init will use ${activeSignerIds.join(', ')} at threshold ${threshold}.`))
    } catch (error) {
      json.error('E801_ATTESTATION_SIGNER_IMPORT_FAILED', error instanceof Error ? error.message : String(error), 'CONFIGURATION', true)
    }
  }

  private loadDescriptors(flags: { descriptor?: string[]; 'descriptor-dir'?: string }): AttestationSignerDescriptor[] {
    const files = (flags.descriptor || []).map(item => path.resolve(item))
    // Conventional working-directory layout: collected descriptors live in
    // descriptors/, so an explicit flag is only needed for other layouts.
    const defaultDir = path.resolve('descriptors')
    const descriptorDir = flags['descriptor-dir']
      ?? (files.length === 0 && fs.existsSync(defaultDir) && fs.statSync(defaultDir).isDirectory() ? defaultDir : undefined)
    if (descriptorDir) {
      const dir = path.resolve(descriptorDir)
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`--descriptor-dir ${dir} is not a directory`)
      files.push(...fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => path.join(dir, name)))
    }

    if (files.length === 0) {
      throw new Error(descriptorDir
        ? `no descriptor *.json files found in ${descriptorDir}`
        : 'Provide at least one signer via --descriptor or --descriptor-dir (no descriptors/ directory found in the working directory)')
    }

    const descriptors = files.map(file => loadAttestationSignerDescriptor(file))
    const ids = new Set<string>()
    // Attestation and transport keys share one namespace: no key may appear
    // twice in any role, so every signer holds its own keys.
    const pubkeys = new Set<string>()
    for (const descriptor of descriptors) {
      if (ids.has(descriptor.id)) throw new Error(`duplicate signer id across descriptors: ${descriptor.id}`)
      for (const key of [descriptor.publicKey, descriptor.transportPubkey, descriptor.transportMldsaPubkey]) {
        if (pubkeys.has(key)) throw new Error(`duplicate public key across descriptors (${descriptor.id}); every signer must hold its own attestation and transport keys`)
        pubkeys.add(key)
      }

      ids.add(descriptor.id)
    }

    return descriptors
  }

  /** Updates the WP values file, and the same signers where doge-config still lists them. */
  private updateTransport(descriptors: AttestationSignerDescriptor[], config: DogeConfig): {pending: string[]; updated: string[]} {
    const file = path.resolve(WP_VALUES_FILE)
    if (!fs.existsSync(file)) throw new Error(`${WP_VALUES_FILE} not found; run this from the deployment directory`)
    const values = yaml.load(fs.readFileSync(file, 'utf8')) as any
    const {pending, signers} = updateSignerTransport(values?.tsoSigners, descriptors)
    if (fs.existsSync('Makefile')) assertSignerTransportChartVersion(fs.readFileSync('Makefile', 'utf8'), signers)
    const temporary = `${file}.tmp-${process.pid}`
    // eslint-disable-next-line no-bitwise -- keep the values file permissions
    fs.writeFileSync(temporary, yaml.dump({...values, tsoSigners: signers}, {lineWidth: -1, noRefs: true}), {flag: 'wx', mode: fs.statSync(file).mode & 0o777})
    fs.renameSync(temporary, file)
    for (const signer of config.attestationSigner?.external ?? []) {
      const descriptor = descriptors.find(item => item.publicKey === signer.publicKey.toLowerCase())
      if (descriptor) Object.assign(signer, {transportMldsaPubkey: descriptor.transportMldsaPubkey, transportPubkey: descriptor.transportPubkey})
    }

    return {pending, updated: descriptors.map(descriptor => descriptor.id)}
  }

  private writeInitialBridgeConfig(descriptors: AttestationSignerDescriptor[], activeIds: string[], threshold: number): void {
    const file = getSetupDefaultsPath()
    if (!fs.existsSync(file)) throw new Error('setup_defaults.toml not found; run scrollsdk setup doge-config first')
    const data = toml.parse(fs.readFileSync(file, 'utf8')) as any
    const byId = new Map(descriptors.map(descriptor => [descriptor.id, descriptor]))
    const pubkeys = activeIds.map(id => byId.get(id)!.publicKey)
    data.attestation_pubkeys = pubkeys
    data.attestation_key_count = pubkeys.length
    data.attestation_threshold = threshold
    fs.writeFileSync(file, toml.stringify(data))
  }
}

export default AttestationSignerCommand
