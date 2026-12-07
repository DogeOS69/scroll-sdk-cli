/* eslint-disable @typescript-eslint/no-explicit-any -- Dynamic TOML config operations */
import * as toml from '@iarna/toml'
import { input, select } from '@inquirer/prompts'
import { Command, Flags } from '@oclif/core'
import bitcore from 'bitcore-lib-doge'
import Docker from 'dockerode'
import * as yaml from 'js-yaml'
import { execFileSync } from 'node:child_process'
import {createHash} from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { getSetupDefaultsPath } from '../../config/constants.js'
import {KEY_ROTATION_MAX_GRACE_BLOCKS, KEY_ROTATION_MIN_GRACE_BLOCKS, PROTOCOL_VERSION} from '../../constants/deployment.js'
import {MAX_RECOVERY_DELAY_BLOCKS, MIN_RECOVERY_DELAY_BLOCKS, assertGenesisSequencerAmount, assertMinDepositSats, assertOpeningBridgeFunding, coreHelperNetwork, recoveryTimelockBounds} from '../../utils/bridge-constants.js'
import { hasEnvRef, resolveInlineEnvRefs } from '../../utils/deployment-spec-generator.js'
import { loadDogeNetworkFromDogeConfig } from '../../utils/doge-config.js'
import {resolveEthereumRpc} from '../../utils/ethereum-rpc-secrets.js'
import {validateGenesisForkSchedule} from '../../utils/genesis-predeploys.js'
import {ensureGenesisSequencerTransaction} from '../../utils/genesis-sequencer-transaction.js'
import { CliExitError, JsonOutputContext } from '../../utils/json-output.js'
import {assertHelperFundingImage, bindManagedHelperWallets} from '../../utils/preparation-helper.js'
import {privateWrite} from '../../utils/preparation-io.js'
import { protocolIdSidecarPath } from '../../utils/signer-policy-derivation.js'
import {withdrawalFeeKms, withdrawalSequencerKms} from '../../utils/withdrawal-signers.js'

type BridgeInitStep = '1-prepare' | '2-setup' | '3-bridge-info' | '4-fund' | '5-protocol-context' | 'all'

interface BridgeInitPaths {
  dataDir: string
  generateBridgeInfoPath: string
  genesisJsonPath: string
  protocolContextPath: string
  protocolContextYamlPath: string
  protocolSeedPath: string
  secretsDir: string
  setupDefaultsPath: string
  valuesDir: string
  withdrawalProcessorSecretPath: string
  withdrawalProcessorTomlPath: string
}

interface BridgeInitPostprocessResult {
  confirmedBlockHash?: string
  confirmedBlockHeight?: number
  outputFiles: string[]
}

export const BRIDGE_TIMELOCK_PLACEHOLDER = 100
export const BRIDGE_TIMELOCK_RELATIVE_BLOCKS = MIN_RECOVERY_DELAY_BLOCKS
export const BRIDGE_TIMELOCK_MARGIN_BLOCKS = 100
export const BRIDGE_TIMELOCK_MAX_BLOCK_HEIGHT = 500_000_000

export {GENESIS_SEQUENCER_AMOUNT_SATS, assertGenesisSequencerAmount} from '../../utils/bridge-constants.js'

/** Preserve immutable CI references; legacy tags still use the official repository. */
export function resolveBridgeGenesisImage(reference: string): string {
  if (reference.includes('@')) {
    if (!/^(?:docker\.io\/)?dogeos69\/bridge-genesis-tools@sha256:[\da-f]{64}$/.test(reference)) {
      throw new Error('Expected dogeos69/bridge-genesis-tools pinned by SHA-256 digest')
    }

    return reference
  }

  if (!/^\w[\w.-]{0,127}$/.test(reference)) throw new Error('Invalid bridge-genesis-tools image tag')
  return `docker.io/dogeos69/bridge-genesis-tools:${reference}`
}

/** Matches generate_test_keys: SHA-256(seed), compressed SEC1 public key, P2PKH. */
export function bridgeSetupHelperAddress(seed: string, network: string): string {
  if (!['mainnet', 'regtest', 'testnet'].includes(network)) throw new Error('Unsupported Dogecoin network')
  const selected = network === 'regtest' ? bitcore.Networks.regtest
    : network === 'mainnet' ? bitcore.Networks.livenet : bitcore.Networks.testnet
  // bitcore's Buffer constructor selects an uncompressed key. Hex selects the
  // compressed representation used by dogeos-core's PrivateKey::from_slice.
  const key = new bitcore.PrivateKey(createHash('sha256').update(seed).digest('hex'), selected)
  return key.toAddress().toString()
}

export interface BridgeTimelockResolution {
  reason?: 'expired' | 'invalid' | 'missing' | 'placeholder'
  shouldUpdate: boolean
  timelock: number
}

export interface ProtocolSeedConfigInputs {
  configToml: any
  contractsConfig: any
  existingProtocolSeedConfig?: any
  initialSystemSigner?: string
  network: string
}

export type InitialSystemSignerChoice = 'custom' | 'existing' | 'primary-sequencer'

export function resolveBridgeTimelock(
  existingTimelock: unknown,
  currentHeight: number
): BridgeTimelockResolution {
  const desiredTimelock = currentHeight + BRIDGE_TIMELOCK_RELATIVE_BLOCKS + BRIDGE_TIMELOCK_MARGIN_BLOCKS

  if (desiredTimelock >= BRIDGE_TIMELOCK_MAX_BLOCK_HEIGHT) {
    throw new Error(
      `Calculated timelock ${desiredTimelock} is not a Dogecoin block-height CLTV value; it must be < ${BRIDGE_TIMELOCK_MAX_BLOCK_HEIGHT}.`
    )
  }

  const normalizedTimelock = typeof existingTimelock === 'string' && /^\d+$/.test(existingTimelock)
    ? Number(existingTimelock)
    : existingTimelock

  if (normalizedTimelock === undefined || normalizedTimelock === null || normalizedTimelock === '') {
    return { reason: 'missing', shouldUpdate: true, timelock: desiredTimelock }
  }

  if (!Number.isInteger(normalizedTimelock)) {
    return { reason: 'invalid', shouldUpdate: true, timelock: desiredTimelock }
  }

  const timelock = normalizedTimelock as number

  if (timelock === BRIDGE_TIMELOCK_PLACEHOLDER) {
    return { reason: 'placeholder', shouldUpdate: true, timelock: desiredTimelock }
  }

  if (timelock <= currentHeight) {
    return { reason: 'expired', shouldUpdate: true, timelock: desiredTimelock }
  }

  if (timelock >= BRIDGE_TIMELOCK_MAX_BLOCK_HEIGHT) {
    throw new Error(
      `Existing timelock ${timelock} is not a Dogecoin block-height CLTV value; it must be < ${BRIDGE_TIMELOCK_MAX_BLOCK_HEIGHT}.`
    )
  }

  // The setup transaction anchors genesis at the next block or later. Core then
  // rejects a timelock outside the anchor's delay window, after that
  // transaction was already sent, so stop here instead.
  const { maximum, minimum } = recoveryTimelockBounds(currentHeight + 1)
  if (timelock < minimum || timelock > maximum) {
    throw new Error(
      `Existing timelock ${timelock} must be between ${minimum} and ${maximum}: the next possible genesis anchor ` +
      `${currentHeight + 1} plus ${MIN_RECOVERY_DELAY_BLOCKS} to ${MAX_RECOVERY_DELAY_BLOCKS} blocks. Set a height in that range, ` +
      `or the placeholder ${BRIDGE_TIMELOCK_PLACEHOLDER} to have one chosen. No setup transaction was sent.`
    )
  }

  return { shouldUpdate: false, timelock }
}

/** The seed default of the retired `key_rotation_min_grace_wf_txs`. */
const RETIRED_MIN_GRACE_WF_TXS_DEFAULT = 300

/**
 * Replace the retired WF-count `key_rotation_min_grace_wf_txs` with `key_rotation_min_grace_blocks`,
 * which defaults to {@link KEY_ROTATION_MIN_GRACE_BLOCKS} and must be in 1..{@link KEY_ROTATION_MAX_GRACE_BLOCKS}. The WF count has no block equivalent, and core
 * refuses the unknown key. It is dropped when it holds the old default 300 or a block grace is
 * already set; any other value throws, so the operator restates it in blocks. The warning about the
 * drop comes from {@link updateEthereumDaProtocolSeedConfig}.
 */
function normalizeMinGrace(protocolConfig: any): void {
  const retiredGrace = protocolConfig.key_rotation_min_grace_wf_txs
  if (retiredGrace !== undefined && retiredGrace !== RETIRED_MIN_GRACE_WF_TXS_DEFAULT && protocolConfig.key_rotation_min_grace_blocks === undefined) {
    throw new Error(
      `The protocol seed sets key_rotation_min_grace_wf_txs = ${String(retiredGrace)}, a WF-count grace core no longer reads. `
        + 'Set key_rotation_min_grace_blocks (Dogecoin blocks) in the seed; the old key is then dropped'
    )
  }

  delete protocolConfig.key_rotation_min_grace_wf_txs
  protocolConfig.key_rotation_min_grace_blocks ??= KEY_ROTATION_MIN_GRACE_BLOCKS
  const minGrace = protocolConfig.key_rotation_min_grace_blocks
  if (!Number.isSafeInteger(minGrace) || minGrace < 1 || minGrace > KEY_ROTATION_MAX_GRACE_BLOCKS) {
    throw new Error(`key_rotation_min_grace_blocks must be an integer in 1..${KEY_ROTATION_MAX_GRACE_BLOCKS}, got ${String(minGrace)}`)
  }
}

/**
 * The warning `bridge-init` prints when the existing seed held the retired grace key, which
 * {@link buildEthereumDaProtocolSeedConfig} drops; undefined when there was none.
 */
export function retiredMinGraceNotice(retiredGrace: unknown, minGraceBlocks: unknown): string | undefined {
  if (retiredGrace === undefined) return undefined
  return `Dropped the retired key_rotation_min_grace_wf_txs = ${String(retiredGrace)} (a WF count) from the protocol seed; `
    + `key_rotation_min_grace_blocks is now ${String(minGraceBlocks)} Dogecoin blocks. Edit it in the seed to choose another grace`
}

/**
 * {@link buildEthereumDaProtocolSeedConfig} plus the warnings `bridge-init` prints for it. The
 * retired grace key is read before the build, which drops it from the seed in place.
 */
export function updateEthereumDaProtocolSeedConfig(
  inputs: ProtocolSeedConfigInputs,
  helpers: {
    getContractAddress: (contractsConfig: any, contractName: string) => string
    getNumberValue: (source: any, key: string) => number
    resolveDogecoinChainId: (network: string) => number
  }
): {config: any; warnings: string[]} {
  const retiredGrace = inputs.existingProtocolSeedConfig?.protocol_config_seed?.protocol_config?.key_rotation_min_grace_wf_txs
  const config = buildEthereumDaProtocolSeedConfig(inputs, helpers)
  const notice = retiredMinGraceNotice(retiredGrace, config.protocol_config_seed.protocol_config.key_rotation_min_grace_blocks)
  return {config, warnings: notice ? [notice] : []}
}

export function buildEthereumDaProtocolSeedConfig(
  inputs: ProtocolSeedConfigInputs,
  helpers: {
    getContractAddress: (contractsConfig: any, contractName: string) => string
    getNumberValue: (source: any, key: string) => number
    resolveDogecoinChainId: (network: string) => number
  }
): any {
  const protocolSeedConfig = inputs.existingProtocolSeedConfig ?? {}
  const dogecoinChainId = helpers.resolveDogecoinChainId(inputs.network)
  const ethChainId = helpers.getNumberValue(inputs.configToml?.ethereumDa, 'chainId')
  const l2ChainId = helpers.getNumberValue(inputs.configToml?.general, 'CHAIN_ID_L2')

  protocolSeedConfig.protocol ??= {}
  delete protocolSeedConfig.protocol.celestia_namespace
  protocolSeedConfig.protocol.protocol_version = PROTOCOL_VERSION
  protocolSeedConfig.protocol.dogecoin_chain_id = dogecoinChainId
  protocolSeedConfig.protocol.l2_chain_id = l2ChainId
  protocolSeedConfig.protocol.eth_chain_id = ethChainId

  protocolSeedConfig.chain_anchors ??= {}
  delete protocolSeedConfig.chain_anchors.initial_celestia_height
  // Core dropped initial_tx_blob_index and renamed genesis_state_root to genesis_block_hash
  // (the block-0 header hash, not the state root), so neither old value carries over.
  delete protocolSeedConfig.chain_anchors.initial_tx_blob_index
  delete protocolSeedConfig.chain_anchors.genesis_state_root
  protocolSeedConfig.chain_anchors.initial_ethereum_block_hash ??=
    '0x0000000000000000000000000000000000000000000000000000000000000000'
  protocolSeedConfig.chain_anchors.initial_tx_index ??= 0
  protocolSeedConfig.chain_anchors.genesis_batch_hash ??=
    '0x0000000000000000000000000000000000000000000000000000000000000000'
  protocolSeedConfig.chain_anchors.genesis_block_hash ??=
    '0x0000000000000000000000000000000000000000000000000000000000000000'
  if (inputs.initialSystemSigner) {
    protocolSeedConfig.chain_anchors.initial_system_signer = inputs.initialSystemSigner
  }

  protocolSeedConfig.protocol_config_seed ??= {}
  protocolSeedConfig.protocol_config_seed.protocol_config ??= {}
  const protocolConfig = protocolSeedConfig.protocol_config_seed.protocol_config
  delete protocolConfig.celestia_namespace
  protocolConfig.l2_chain_id = l2ChainId
  protocolConfig.eth_chain_id = ethChainId
  normalizeMinGrace(protocolConfig)
  protocolConfig.min_deposit_sats ??= 100_000_000
  assertMinDepositSats(protocolConfig.min_deposit_sats)
  protocolConfig.deposit_queue_transform ??= {}
  protocolConfig.deposit_queue_transform.l1_scroll_messenger_address = helpers.getContractAddress(
    inputs.contractsConfig,
    'L1_SCROLL_MESSENGER_PROXY_ADDR'
  ).toLowerCase()
  protocolConfig.deposit_queue_transform.l2_messenger_address = helpers.getContractAddress(
    inputs.contractsConfig,
    'L2_DOGEOS_MESSENGER_PROXY_ADDR'
  ).toLowerCase()
  protocolConfig.deposit_queue_transform.moat_address = helpers.getContractAddress(
    inputs.contractsConfig,
    'L2_MOAT_PROXY_ADDR'
  ).toLowerCase()
  protocolConfig.deposit_queue_transform.message_queue_gas_limit ??= 200_000

  return protocolSeedConfig
}

export function resolveInitialSystemSignerFromDogeConfig(dogeConfig: any): string | undefined {
  const instances = dogeConfig?.sequencerReth?.instances
  if (!Array.isArray(instances) || instances.length === 0) return undefined

  const sequencers = instances
    .filter(instance => instance && typeof instance === 'object')
    .sort((a, b) => Number(a.index) - Number(b.index))
  const primarySequencer = sequencers.find(sequencer => Number(sequencer.index) === 0) || sequencers[0]
  const signerAddress = primarySequencer?.signer?.address

  return typeof signerAddress === 'string' && signerAddress.trim() !== ''
    ? signerAddress.trim()
    : undefined
}

function isValidEvmAddress(address: string): boolean {
  return /^0x[\dA-Fa-f]{40}$/.test(address)
}

export function buildInitialSystemSignerChoices(
  existingSigner: string | undefined,
  primarySequencerSigner: string
): Array<{ name: string; value: InitialSystemSignerChoice }> {
  const choices: Array<{ name: string; value: InitialSystemSignerChoice }> = []

  if (existingSigner) {
    choices.push({
      name: `Keep existing Protocol Seed value: ${existingSigner}`,
      value: 'existing',
    })
  }

  choices.push(
    {
      name: `Use primary Sequencer signer: ${primarySequencerSigner}`,
      value: 'primary-sequencer',
    },
    {
      name: 'Enter a different EVM address',
      value: 'custom',
    }
  )

  return choices
}

function isValidSecp256k1PublicKey(publicKey: string): boolean {
  const normalized = publicKey.replace(/^0x/, '')
  return /^[\dA-Fa-f]{66}$/.test(normalized) || /^04[\dA-Fa-f]{128}$/.test(normalized)
}

function resolveEnvRefs(value: unknown): unknown {
  if (typeof value === 'string') {
    return hasEnvRef(value) ? resolveInlineEnvRefs(value) : value
  }

  if (Array.isArray(value)) {
    return value.map(item => resolveEnvRefs(item))
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveEnvRefs(item)])
    )
  }

  return value
}

export class BridgeInitCommand extends Command {
  static description = 'Initialize DogeOS bridge after L2 artifacts and CubeSigner keys are ready'

  static examples = [
    '$ scrollsdk setup bridge-init',
    '$ scrollsdk setup bridge-init --step 1-prepare',
    '$ scrollsdk setup bridge-init --step 2-setup',
    '$ scrollsdk setup bridge-init --step 3-bridge-info',
    '$ scrollsdk setup bridge-init --step 4-fund',
    '$ scrollsdk setup bridge-init --step 5-protocol-context',
    '$ scrollsdk setup bridge-init --step 2',
    '$ scrollsdk setup bridge-init -s 123456',
    '$ scrollsdk setup bridge-init --seed 123456',
    '$ scrollsdk setup bridge-init --image-tag dev-20260707-043e7f3',
    '$ scrollsdk setup bridge-init --non-interactive --seed 123456 --image-tag dev-20260707-043e7f3',
    '$ scrollsdk setup bridge-init --non-interactive --seed 123456 --image-tag dev-20260707-043e7f3 --docker-platform linux/amd64',
    '$ scrollsdk setup bridge-init --non-interactive --json --seed 123456',
  ]

  static flags = {
    'docker-platform': Flags.string({
      default: 'linux/amd64',
      description: 'Docker platform for bridge-genesis-tools image.',
    }),
    'ethereum-da-probe': Flags.string({
      default: 'cluster',
      description: 'Where to query the Ethereum DA start height: cluster pod or direct RPC from this machine.',
      options: ['cluster', 'direct'],
    }),
    image: Flags.string({
      description: 'Immutable bridge-genesis-tools image reference (dogeos69/bridge-genesis-tools@sha256:...).',
      exclusive: ['image-tag'],
    }),
    'image-tag': Flags.string({
      description: 'Specify the Docker image tag to use (defaults to dev-20260707-043e7f3)',
      required: false,
    }),
    'json': Flags.boolean({
      default: false,
      description: 'Output in JSON format (stdout for data, stderr for logs)',
    }),
    'kube-context': Flags.string({
      description: 'Explicit Kubernetes context for the Ethereum DA RPC probe (defaults to KUBE_CONTEXT).',
      env: 'KUBE_CONTEXT',
    }),
    'managed-helper-wallets': Flags.boolean({default: false, description: 'Bind helper outputs to the frozen preparation plan and its external wallet backends', exclusive: ['production']}),
    'non-interactive': Flags.boolean({
      char: 'N',
      default: false,
      description: 'Run without prompts. Requires --seed for --step all or --step 1-prepare.',
    }),
    production: Flags.boolean({default: false, description: 'Use only public artifact stages (1, 3, 5); never run deterministic helper setup or funding.'}),
    seed: Flags.string({
      char: 's',
      description: 'seed which will regenerate the sequencer and fee wallet',
    }),
    'seed-env': Flags.string({description: 'Environment variable containing the helper seed; avoids passing its value in argv.', exclusive: ['seed']}),
    step: Flags.string({
      default: 'all',
      description: [
        'Bridge init step to run.',
        'all runs 1-prepare, 2-setup, 3-bridge-info, 4-fund, and 5-protocol-context.',
        '1-prepare requires values/genesis.yaml, extracts .data/genesis.json, and prepares protocol_seed.toml.',
        '2-setup is NOT idempotent: generate test keys and broadcast the setup transaction.',
        '3-bridge-info is idempotent: generate namespace and bridge.json.',
        '4-fund is NOT idempotent: broadcast the configured bridge-funding and/or deposit-seed transactions.',
        '5-protocol-context is idempotent: generate protocol_context.json.',
        'Numeric aliases 1, 2, 3, 4, and 5 are accepted.',
      ].join(' '),
    }),
  }

  // Lower-level setup utility; retain direct access for focused maintenance.
  static override hidden = true

  private dockerPlatform: string = 'linux/amd64'
  private ethereumDaProbe: string = 'cluster'
  private jsonCtx!: JsonOutputContext
  private jsonMode: boolean = false
  private kubeContext?: string
  private managedHelperWallets: boolean = false
  private nonInteractive: boolean = false
  private selectedInitialSystemSigner?: string

  async run(): Promise<void> {
    const { flags } = await this.parse(BridgeInitCommand)

    this.nonInteractive = flags['non-interactive']
    this.managedHelperWallets = flags['managed-helper-wallets']
    this.jsonMode = flags.json
    this.dockerPlatform = flags['docker-platform']
    this.ethereumDaProbe = flags['ethereum-da-probe']
    this.kubeContext = flags['kube-context']
    this.jsonCtx = new JsonOutputContext('setup bridge-init', this.jsonMode)

    let seed = flags.seed ?? (flags['seed-env'] ? process.env[flags['seed-env']] : undefined)
    let imageTag = flags['image-tag']
    const step = this.normalizeStep(flags.step)
    if (flags.production && !['1-prepare', '3-bridge-info', '5-protocol-context'].includes(step)) throw new Error('Production mode permits only artifact stages 1, 3 and 5; fund outpoints with the deployment wallet')
    const needsPrepare = step === 'all' || step === '1-prepare'
    const dataDir = path.join(process.cwd(), '.data')
    const secretsDir = path.join(process.cwd(), 'secrets')
    const valuesDir = path.join(process.cwd(), 'values')
    const paths: BridgeInitPaths = {
      dataDir,
      generateBridgeInfoPath: path.join(dataDir, 'GenerateBridgeInfo.toml'),
      genesisJsonPath: path.join(dataDir, 'genesis.json'),
      protocolContextPath: path.join(dataDir, 'protocol_context.json'),
      protocolContextYamlPath: path.join(valuesDir, 'protocol_context.yaml'),
      protocolSeedPath: path.join(dataDir, 'protocol_seed.toml'),
      secretsDir,
      setupDefaultsPath: getSetupDefaultsPath(),
      valuesDir,
      withdrawalProcessorSecretPath: path.join(secretsDir, 'withdrawal-processor-secret.env'),
      withdrawalProcessorTomlPath: path.join(dataDir, 'output-withdrawal-processor.toml'),
    }

    // In non-interactive mode, require seed only for steps that prepare setup_defaults.toml.
    if (this.nonInteractive && needsPrepare && !flags.production && !seed) {
      this.jsonCtx.error(
        'E601_MISSING_FIELD',
        '--seed flag is required in non-interactive mode for --step all or --step 1-prepare',
        'CONFIGURATION',
        true,
        { flag: '--seed', step }
      )
    }

    if (flags.image && !flags.image.includes('@')) throw new Error('--image requires an immutable SHA-256 reference; use --image-tag for tags')
    imageTag = flags.image ?? await this.getDockerImageTag(imageTag)
    if (this.managedHelperWallets) assertHelperFundingImage(resolveBridgeGenesisImage(imageTag))
    this.jsonCtx.info(`Using Docker image: ${resolveBridgeGenesisImage(imageTag)}`)
    this.jsonCtx.info(`Using Docker platform: ${this.dockerPlatform}`)

    if (needsPrepare) {
      if (flags.production) {
        this.copyGenesisYamlToData(paths.dataDir)
        this.assertAttestationPubkeysReady(paths.setupDefaultsPath)
        await this.updateProtocolSeed(paths.dataDir, this.getConfiguredDogeNetwork(), path.join(process.cwd(), 'config.toml'))
      } else seed = await this.prepareBridgeInit(seed, paths)
    }

    let postprocessResult: BridgeInitPostprocessResult = { outputFiles: [] }
    const helperAddress = seed && !flags.production ? bridgeSetupHelperAddress(seed, this.getConfiguredDogeNetwork()) : undefined
    if (helperAddress) this.jsonCtx.info(`Fund the setup helper P2PKH address and record its confirmed UTXOs in setup_defaults.toml: ${helperAddress}`)

    switch (step) {
      case 'all': {
        await this.runPrepareStep(imageTag, paths)
        await this.runSetupStep(imageTag, paths)
        postprocessResult = this.postprocessBridgeInit(paths)
        await this.runBridgeInfoStep(imageTag, paths)
        await this.runFundStep(imageTag, paths)
        await this.runProtocolContextStep(imageTag, paths)
        postprocessResult = this.postprocessBridgeInit(paths)
        break
      }

      case '1-prepare': {
        await this.runPrepareStep(imageTag, paths)
        break
      }

      case '2-setup': {
        await this.runSetupStep(imageTag, paths)
        postprocessResult = this.postprocessBridgeInit(paths)
        break
      }

      case '3-bridge-info': {
        await this.runBridgeInfoStep(imageTag, paths)
        break
      }

      case '4-fund': {
        await this.runFundStep(imageTag, paths)
        postprocessResult = this.postprocessBridgeInit(paths)
        break
      }

      case '5-protocol-context': {
        await this.runProtocolContextStep(imageTag, paths)
        break
      }
    }

    // JSON success output
    this.jsonCtx.success({
      confirmedBlockHash: postprocessResult.confirmedBlockHash,
      confirmedBlockHeight: postprocessResult.confirmedBlockHeight,
      genesisJsonPath: paths.genesisJsonPath,
      helperAddress,
      imageTag,
      outputFiles: postprocessResult.outputFiles,
      protocolContextPath: paths.protocolContextPath,
      protocolContextYamlPath: paths.protocolContextYamlPath,
      protocolSeedPath: paths.protocolSeedPath,
      setupDefaultsPath: paths.setupDefaultsPath,
      step,
      withdrawalProcessorSecretPath: paths.withdrawalProcessorSecretPath,
    })
  }

  async runDockerCommand(imageTag: string, command: string[]): Promise<void> {
    const docker = new Docker();
    const image = resolveBridgeGenesisImage(imageTag);
    const hostUser =
      typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? `${process.getuid()}:${process.getgid()}`
        : undefined
    try {
      try {
        const imageInfo = await docker.getImage(image).inspect()
        const localPlatform = `${imageInfo.Os}/${imageInfo.Architecture}`
        if (localPlatform === this.dockerPlatform) {
          this.jsonCtx.info(`Docker image found locally for ${this.dockerPlatform}, skipping pull: ${image}`)
        } else {
          this.jsonCtx.info(`Docker image found locally for ${localPlatform}; pulling ${this.dockerPlatform}: ${image}`)
          const pullStream = await docker.pull(image, { platform: this.dockerPlatform })
          await new Promise((resolve, reject) => {
            docker.modem.followProgress(pullStream, (err, res) => {
              if (err) {
                reject(err)
              } else {
                this.jsonCtx.info('Image pulled successfully')
                resolve(res)
              }
            })
          })
        }
      } catch (inspectError: any) {
        const statusCode = inspectError?.statusCode
        if (statusCode && statusCode !== 404) {
          throw inspectError
        }

        this.jsonCtx.info(`Docker image not found locally. Pulling Docker Image: ${image} (${this.dockerPlatform})`)
        const pullStream = await docker.pull(image, { platform: this.dockerPlatform })
        await new Promise((resolve, reject) => {
          docker.modem.followProgress(pullStream, (err, res) => {
            if (err) {
              reject(err)
            } else {
              this.jsonCtx.info('Image pulled successfully')
              resolve(res)
            }
          })
        })
      }

      this.jsonCtx.info('Creating Docker Container...')
      // Create and run the container
      const container = await docker.createContainer({
        Cmd: command,
        HostConfig: {
          Binds: [`${process.cwd()}:/app`],
          // Match host-side RPC preflight access, including loopback port-forwards.
          NetworkMode: 'host',
        },
        Image: image,
        User: hostUser,
        WorkingDir: '/app',
        platform: this.dockerPlatform,
      })

      this.jsonCtx.info('Starting Container')
      await container.start()

      // Wait for the container to finish and get the logs
      const stream = await container.logs({
        follow: true,
        stderr: true,
        stdout: true,
      })

      const logTarget = this.jsonMode ? process.stderr : process.stdout
      docker.modem.demuxStream(stream, logTarget, logTarget)

      try {
        // Wait for the container to finish
        const { StatusCode } = await new Promise<{ StatusCode: number }>((resolve, reject) => {
          container.wait((err: Error | null, data: { StatusCode: number }) => {
            if (err) reject(err)
            else resolve(data)
          })
        })

        if (StatusCode !== 0) {
          this.jsonCtx.error(
            'E401_DOCKER_CONTAINER_FAILED',
            `Container exited with status code: ${StatusCode}`,
            'DOCKER',
            false,
            { statusCode: StatusCode }
          )
        }
      } finally {
        // Clean up stream to prevent process hang
        stream.unpipe(logTarget)
        if ('destroy' in stream && typeof stream.destroy === 'function') {
          stream.destroy()
        }

        // Remove container (suppress 404/409 if already removed or in use)
        try {
          await container.remove()
        } catch (removeError: any) {
          const statusCode = removeError?.statusCode
          if (statusCode !== 404 && statusCode !== 409) {
            this.jsonCtx.addWarning(`Failed to remove container: ${removeError}`)
          }
        }
      }
    } catch (error) {
      if (error instanceof CliExitError) throw error
      this.jsonCtx.error(
        'E401_DOCKER_CONTAINER_FAILED',
        `Failed to run Docker command: ${error}`,
        'DOCKER',
        false,
        { error: String(error) }
      )
    } finally {
      // Close Docker HTTP agent to release event loop
      const { agent } = docker.modem as any
      if (agent && typeof agent.destroy === 'function') {
        agent.destroy()
      }
    }
  }

  private assertAttestationPubkeysReady(setupDefaultsPath: string): void {
    this.assertFileExists(
      setupDefaultsPath,
      'E103_DOGE_CONFIG_MISSING',
      'Run `scrollsdk setup doge-config`, then `scrollsdk setup attestation-signer` first.'
    )

    const setupDefaults = toml.parse(fs.readFileSync(setupDefaultsPath, 'utf8')) as any
    const attestationPubkeys = setupDefaults.attestation_pubkeys
    const attestationKeyCount = Number(setupDefaults.attestation_key_count)
    const attestationThreshold = Number(setupDefaults.attestation_threshold)

    if (!Array.isArray(attestationPubkeys) || attestationPubkeys.length === 0) {
      this.jsonCtx.error(
        'E103_ATTESTATION_PUBKEYS_MISSING',
        'Attestation public keys are missing from .data/setup_defaults.toml. Run `scrollsdk setup attestation-signer` before `scrollsdk setup bridge-init`.',
        'CONFIGURATION',
        true,
        { path: setupDefaultsPath }
      )
    }

    const invalidPubkey = attestationPubkeys.find((pubkey: unknown) =>
      typeof pubkey !== 'string' || !isValidSecp256k1PublicKey(pubkey)
    )
    if (invalidPubkey) {
      this.jsonCtx.error(
        'E602_INVALID_ATTESTATION_PUBKEY',
        'attestation_pubkeys must contain secp256k1 public keys encoded as compressed 33-byte hex or uncompressed 65-byte hex.',
        'CONFIGURATION',
        true,
        { invalidPubkey, path: setupDefaultsPath }
      )
    }

    if (!Number.isInteger(attestationKeyCount) || attestationKeyCount !== attestationPubkeys.length) {
      this.jsonCtx.error(
        'E602_INVALID_ATTESTATION_PUBKEYS',
        `attestation_key_count (${setupDefaults.attestation_key_count}) must match attestation_pubkeys length (${attestationPubkeys.length}). Run \`scrollsdk setup attestation-signer\` again.`,
        'CONFIGURATION',
        true,
        {
          attestationKeyCount: setupDefaults.attestation_key_count,
          pubkeyCount: attestationPubkeys.length,
        }
      )
    }

    if (
      !Number.isInteger(attestationThreshold) ||
      attestationThreshold < 1 ||
      attestationThreshold > attestationPubkeys.length
    ) {
      this.jsonCtx.error(
        'E602_INVALID_ATTESTATION_THRESHOLD',
        `attestation_threshold must be between 1 and ${attestationPubkeys.length}. Run \`scrollsdk setup attestation-signer\` again.`,
        'CONFIGURATION',
        true,
        {
          attestationThreshold: setupDefaults.attestation_threshold,
          pubkeyCount: attestationPubkeys.length,
        }
      )
    }
  }

  private assertFileExists(filePath: string, code: string, hint: string): void {
    if (fs.existsSync(filePath)) {
      return
    }

    this.jsonCtx.error(
      code,
      `Required file does not exist: ${filePath}. ${hint}`,
      'CONFIGURATION',
      true,
      { path: filePath }
    )
  }

  private copyGenesisYamlToData(dataDir: string): string {
    const genesisYamlPath = path.join(process.cwd(), 'values', 'genesis.yaml')
    const genesisJsonPath = path.join(dataDir, 'genesis.json')

    if (!fs.existsSync(genesisYamlPath)) {
      this.jsonCtx.error(
        'E103_GENESIS_CONFIG_MISSING',
        `genesis.yaml not found at: ${genesisYamlPath}. Run \`scrollsdk setup gen-l2-artifacts\` before \`scrollsdk setup bridge-init\`.`,
        'CONFIGURATION',
        true,
        { path: genesisYamlPath }
      )
    }

    try {
      const genesisYamlContent = fs.readFileSync(genesisYamlPath, 'utf8')
      const parsedGenesisYaml = yaml.load(genesisYamlContent) as any

      if (!parsedGenesisYaml || parsedGenesisYaml.scrollConfig === undefined) {
        this.jsonCtx.error(
          'E602_INVALID_GENESIS_CONFIG',
          'values/genesis.yaml must contain scrollConfig',
          'CONFIGURATION',
          true,
          { path: genesisYamlPath }
        )
      }

      let genesisJson: any
      if (typeof parsedGenesisYaml.scrollConfig === 'string') {
        genesisJson = JSON.parse(parsedGenesisYaml.scrollConfig)
      } else if (typeof parsedGenesisYaml.scrollConfig === 'object' && parsedGenesisYaml.scrollConfig !== null) {
        genesisJson = parsedGenesisYaml.scrollConfig
      } else {
        this.jsonCtx.error(
          'E602_INVALID_GENESIS_CONFIG',
          'values/genesis.yaml scrollConfig must be a JSON string or object',
          'CONFIGURATION',
          true,
          { path: genesisYamlPath, type: typeof parsedGenesisYaml.scrollConfig }
        )
      }

      let forkWarnings: string[] = []
      try {
        forkWarnings = validateGenesisForkSchedule(genesisJson?.config, 'values/genesis.yaml')
      } catch (error) {
        this.jsonCtx.error('E602_INVALID_GENESIS_CONFIG', error instanceof Error ? error.message : String(error), 'CONFIGURATION', true, { path: genesisYamlPath })
      }

      for (const warning of forkWarnings) this.jsonCtx.addWarning(warning)
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(genesisJsonPath, JSON.stringify(genesisJson, null, 2))
      this.jsonCtx.info(`Extracted values/genesis.yaml scrollConfig to ${genesisJsonPath}`)
      return genesisJsonPath
    } catch (error) {
      if (error instanceof CliExitError) throw error

      this.jsonCtx.error(
        'E602_INVALID_GENESIS_CONFIG',
        `Failed to extract genesis.json from values/genesis.yaml: ${error}`,
        'CONFIGURATION',
        true,
        { error: String(error), path: genesisYamlPath }
      )
    }
  }

  private ensureBridgeTimelock(setupDefaultsPath: string, currentHeight: number): void {
    const setupDefaults = toml.parse(fs.readFileSync(setupDefaultsPath, 'utf8')) as any

    let resolution: BridgeTimelockResolution
    try {
      resolution = resolveBridgeTimelock(setupDefaults.timelock, currentHeight)
    } catch (error) {
      this.jsonCtx.error(
        'E602_INVALID_CONFIG_VALUE',
        error instanceof Error ? error.message : String(error),
        'CONFIGURATION',
        true,
        { currentHeight, path: setupDefaultsPath, timelock: setupDefaults.timelock }
      )
    }

    if (!resolution.shouldUpdate) {
      this.jsonCtx.info(`Keeping existing timelock = ${resolution.timelock} in ${setupDefaultsPath}`)
      return
    }

    if (resolution.reason === 'expired') {
      this.jsonCtx.addWarning(
        `Existing timelock = ${setupDefaults.timelock} is not a future Dogecoin absolute height; updating it.`
      )
    }

    setupDefaults.timelock = resolution.timelock
    fs.writeFileSync(setupDefaultsPath, toml.stringify(setupDefaults))
    this.jsonCtx.info(
      `Updated ${setupDefaultsPath} timelock = ${resolution.timelock} ` +
      `(Dogecoin absolute height; current height = ${currentHeight})`
    )
  }

  private escapeEnvValue(value: string): string {
    return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  }

  private async fetchDockerTags(): Promise<string[]> {
    try {
      const response = await fetch(
        'https://registry.hub.docker.com/v2/repositories/dogeos69/bridge-genesis-tools/tags?page_size=100',
      )
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }

      const data = await response.json()
      return data.results.map((tag: any) => tag.name)
    } catch (error) {
      this.jsonCtx.error(
        'E400_DOCKER_TAG_FETCH_FAILED',
        `Failed to fetch Docker tags: ${error}`,
        'DOCKER',
        true,
        { error: String(error) }
      )
    }
  }

  private getConfiguredDogeNetwork(): string {
    try {
      return loadDogeNetworkFromDogeConfig(path.join(process.cwd(), '.data', 'doge-config.toml'))
    } catch (error) {
      this.jsonCtx.error(
        'E102_CONFIG_MISSING',
        error instanceof Error ? error.message : String(error),
        'CONFIGURATION',
        true,
      )
    }
  }

  private async getDockerImageTag(providedTag: string | undefined): Promise<string> {
    const defaultTag = 'pr-728-2b14182f'

    if (!providedTag) {
      return defaultTag
    }

    const tags = await this.fetchDockerTags()

    if (tags.includes(providedTag)) {
      return providedTag
    }

    if (providedTag.startsWith('v') && tags.includes(providedTag)) {
      return providedTag
    }

    if (/^\d+\.\d+\.\d+(-test)?$/.test(providedTag) && tags.includes(`v${providedTag}`)) {
      return `v${providedTag}`
    }

    // In non-interactive mode, fail if provided tag isn't valid
    if (this.nonInteractive) {
      this.jsonCtx.error(
        'E400_INVALID_DOCKER_TAG',
        `Docker image tag "${providedTag}" not found. Available tags include: ${tags.slice(0, 5).join(', ')}...`,
        'DOCKER',
        true,
        { availableTags: tags, providedTag }
      )
    }

    const selectedTag = await select({
      choices: tags.map((tag) => ({ name: tag, value: tag })),
      message: 'Select a Docker image tag:',
    })

    return selectedTag
  }

  private async getDogecoinCurrentHeight(setupDefaultsPath: string): Promise<number> {
    let setupDefaults: any
    try {
      setupDefaults = toml.parse(fs.readFileSync(setupDefaultsPath, 'utf8'))
    } catch (error) {
      this.jsonCtx.error(
        'E103_DOGE_CONFIG_MISSING',
        `Failed to read setup_defaults.toml before setup transaction: ${error}`,
        'CONFIGURATION',
        true,
        { error: String(error), path: setupDefaultsPath }
      )
    }

    const rpcUrl = setupDefaults.dogecoin_rpc_url
    if (typeof rpcUrl !== 'string' || rpcUrl.length === 0) {
      this.jsonCtx.error(
        'E103_DOGE_CONFIG_MISSING',
        'dogecoin_rpc_url is required in setup_defaults.toml before running bridge setup.',
        'CONFIGURATION',
        true,
        { path: setupDefaultsPath }
      )
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    const rpcUser = setupDefaults.dogecoin_rpc_user
    const rpcPassword = setupDefaults.dogecoin_rpc_pass
    if (typeof rpcUser === 'string' && rpcUser.length > 0 && typeof rpcPassword === 'string' && rpcPassword.length > 0) {
      headers.Authorization = `Basic ${Buffer.from(`${rpcUser}:${rpcPassword}`).toString('base64')}`
    }

    let response: Response
    try {
      response = await fetch(rpcUrl, {
        body: JSON.stringify({
          id: 'bridge-init-pre-setup-height',
          jsonrpc: '1.0',
          method: 'getblockcount',
          params: [],
        }),
        headers,
        method: 'POST',
      })
    } catch (error) {
      this.jsonCtx.error(
        'E400_DOGECOIN_RPC_UNREACHABLE',
        `Failed to connect to Dogecoin RPC before setup transaction: ${error instanceof Error ? error.message : String(error)}`,
        'NETWORK',
        true,
        {
          cause: error instanceof Error && error.cause ? String(error.cause) : undefined,
          rpcUrl,
          suggestion: `Check dogecoin_rpc_url in ${setupDefaultsPath}. It must be reachable from this machine before bridge-init can broadcast the setup transaction.`,
        }
      )
    }

    if (!response.ok) {
      const errorBody = await response.text()
      this.jsonCtx.error(
        'E400_DOGECOIN_RPC_FAILED',
        `Failed to read Dogecoin height before setup transaction: ${response.status} ${response.statusText}`,
        'NETWORK',
        true,
        { body: errorBody, rpcUrl }
      )
    }

    const result = await response.json() as { error?: { code?: number; message?: string }; result?: unknown }
    if (result.error) {
      this.jsonCtx.error(
        'E400_DOGECOIN_RPC_FAILED',
        `Dogecoin RPC getblockcount failed: ${result.error.message || JSON.stringify(result.error)}`,
        'NETWORK',
        true,
        { code: result.error.code, rpcUrl }
      )
    }

    const height = result.result
    if (typeof height !== 'number' || !Number.isInteger(height)) {
      this.jsonCtx.error(
        'E400_DOGECOIN_RPC_FAILED',
        `Dogecoin RPC getblockcount returned an invalid height: ${JSON.stringify(height)}`,
        'NETWORK',
        true,
        { rpcUrl }
      )
    }

    return height
  }

  private async getEthereumDaCurrentHeight(configPath: string): Promise<number> {
    const config = this.getRequiredTomlConfig(configPath)
    const ethereumDaChain = this.getNestedValue(config, 'ethereumDa.chain')

    const rpcUrl = resolveEthereumRpc(this.getNestedValue(config, 'ethereumDa.submitterRpcUrl') ?? this.getNestedValue(config, 'ethereumDa.l1RpcUrl'), 'ethereumDa.submitterRpcUrl')

    if (typeof rpcUrl !== 'string' || rpcUrl.length === 0) {
      this.jsonCtx.error(
        'E103_ETHEREUM_DA_CONFIG_MISSING',
        'ethereumDa.submitterRpcUrl is required in .data/doge-config.toml before running bridge setup.',
        'CONFIGURATION',
        true,
        { path: configPath }
      )
    }

    // Query eth_blockNumber from a short-lived curl pod inside the cluster.
    // The pod can reach both cluster-internal RPC URLs (e.g. devnet's
    // l1-devnet-geth) and external ones, so a single query path covers
    // every environment.
    let body: string
    try {
      if (this.ethereumDaProbe === 'direct') {
        const response = await fetch(rpcUrl, {
          body: JSON.stringify({id: 'bridge-init-pre-setup-ethereum-da-height', jsonrpc: '2.0', method: 'eth_blockNumber', params: []}),
          headers: {'Content-Type': 'application/json'},
          method: 'POST',
          signal: AbortSignal.timeout(30_000),
        })
        if (!response.ok) throw new Error(`Ethereum DA RPC returned HTTP ${response.status}`)
        body = await response.text()
      } else {
        body = this.queryEthereumDaRpcViaClusterPod(rpcUrl)
      }
    } catch {
      if (ethereumDaChain === 'devnet' && this.ethereumDaProbe === 'cluster') {
        this.jsonCtx.addWarning(
          `Could not query Ethereum DA height via in-cluster curl pod ([details omitted]); ` +
          'falling back to embedded indexer start block 0 for the fresh devnet chain'
        )
        return 0
      }

      this.jsonCtx.error(
        'E400_ETHEREUM_DA_RPC_UNREACHABLE',
        `Failed to query Ethereum DA RPC using ${this.ethereumDaProbe} probe: [details omitted]`,
        'NETWORK',
        true,
        {
          rpcUrl: '[private endpoint omitted]',
          suggestion: `Check [ethereumDa].submitterRpcUrl in ${configPath} and that kubectl can reach the cluster (override the namespace with NAMESPACE=...). The RPC must be reachable from inside the cluster before bridge-init can record the withdrawal processor Ethereum DA start block.`,
        }
      )
    }

    let result: { error?: { code?: number; message?: string }; result?: unknown }
    try {
      result = JSON.parse(body) as { error?: { code?: number; message?: string }; result?: unknown }
    } catch {
      this.jsonCtx.error(
        'E400_ETHEREUM_DA_RPC_FAILED',
        `Ethereum DA RPC eth_blockNumber returned a non-JSON response: [body omitted]`,
        'NETWORK',
        true,
        { rpcUrl: '[private endpoint omitted]' }
      )
    }

    if (result.error) {
      this.jsonCtx.error(
        'E400_ETHEREUM_DA_RPC_FAILED',
        `Ethereum DA RPC eth_blockNumber failed: [provider error omitted]`,
        'NETWORK',
        true,
        { code: result.error.code, rpcUrl: '[private endpoint omitted]' }
      )
    }

    const heightHex = result.result
    if (typeof heightHex !== 'string' || !/^0x[\dA-Fa-f]+$/.test(heightHex)) {
      this.jsonCtx.error(
        'E400_ETHEREUM_DA_RPC_FAILED',
        `Ethereum DA RPC eth_blockNumber returned an invalid block height: [value omitted]`,
        'NETWORK',
        true,
        { rpcUrl: '[private endpoint omitted]' }
      )
    }

    const height = Number.parseInt(heightHex, 16)
    if (!Number.isSafeInteger(height) || height < 0) {
      this.jsonCtx.error(
        'E400_ETHEREUM_DA_RPC_FAILED',
        `Ethereum DA RPC eth_blockNumber returned an unsafe block height: [value omitted]`,
        'NETWORK',
        true,
        { rpcUrl: '[private endpoint omitted]' }
      )
    }

    return height
  }

  private getNestedValue(obj: any, path: string): any {
    return path.split('.').reduce((prev, curr) => prev && prev[curr], obj)
  }

  private getRequiredContractAddress(contractsConfig: any, contractName: string, contractsPath: string): string {
    const value = contractsConfig[contractName]

    if (typeof value !== 'string' || value.trim() === '') {
      this.jsonCtx.error(
        'E602_INVALID_CONTRACTS_CONFIG',
        `${contractName} is missing or empty in ${contractsPath}`,
        'CONFIGURATION',
        true,
        { contractName, path: contractsPath }
      )
    }

    if (!/^0x[\dA-Fa-f]{40}$/.test(value)) {
      this.jsonCtx.error(
        'E602_INVALID_CONTRACTS_CONFIG',
        `${contractName} must be a 20-byte EVM address in ${contractsPath}`,
        'CONFIGURATION',
        true,
        { contractName, path: contractsPath, value }
      )
    }

    return value
  }

  private getRequiredDogeConfig(dataDir: string): { config: any; path: string } {
    const configPath = path.join(dataDir, 'doge-config.toml')

    if (fs.existsSync(configPath)) {
      return {
        config: toml.parse(fs.readFileSync(configPath, 'utf8')),
        path: configPath,
      }
    }

    this.jsonCtx.error(
      'E101_CONFIG_NOT_FOUND',
      `Doge config not found. Expected config file: ${configPath}`,
      'CONFIGURATION',
      true,
      { path: configPath }
    )
  }

  private getRequiredInitialSystemSigner(dogeConfig: any, dogeConfigPath: string): string {
    const initialSystemSigner = resolveInitialSystemSignerFromDogeConfig(dogeConfig)

    if (!initialSystemSigner) {
      this.jsonCtx.error(
        'E602_INVALID_DOGE_CONFIG',
        `${dogeConfigPath} must define sequencerReth.instances[index=0].signer.address before bridge-init can write protocol_seed.toml initial_system_signer.`,
        'CONFIGURATION',
        true,
        { path: dogeConfigPath }
      )
    }

    if (!isValidEvmAddress(initialSystemSigner)) {
      this.jsonCtx.error(
        'E602_INVALID_DOGE_CONFIG',
        `sequencerReth.instances[index=0].signer.address must be a 20-byte EVM address in ${dogeConfigPath}`,
        'CONFIGURATION',
        true,
        { initialSystemSigner, path: dogeConfigPath }
      )
    }

    return initialSystemSigner
  }

  private getRequiredNumberValue(source: any, key: string, sourcePath: string): number {
    const value = source?.[key]

    if (typeof value === 'number' && Number.isInteger(value)) {
      return value
    }

    if (typeof value === 'string' && /^\d+$/.test(value)) {
      return Number(value)
    }

    this.jsonCtx.error(
      'E602_INVALID_CONFIG_VALUE',
      `${key} must be an integer in ${sourcePath}`,
      'CONFIGURATION',
      true,
      { key, path: sourcePath, value }
    )
  }

  private getRequiredStringValue(source: any, key: string, sourcePath: string): string {
    const value = source[key]

    if (typeof value !== 'string' || value.trim() === '') {
      this.jsonCtx.error(
        'E602_INVALID_WITHDRAWAL_PROCESSOR_OUTPUT',
        `${key} is missing or empty in ${sourcePath}`,
        'CONFIGURATION',
        true,
        { key, path: sourcePath }
      )
    }

    return value
  }

  private getRequiredTomlConfig(configPath: string): any {
    if (!fs.existsSync(configPath)) {
      this.jsonCtx.error(
        'E101_CONFIG_NOT_FOUND',
        `TOML config not found at: ${configPath}`,
        'CONFIGURATION',
        true,
        { path: configPath }
      )
    }

    return toml.parse(fs.readFileSync(configPath, 'utf8'))
  }

  private materializeProtocolContextYaml(paths: BridgeInitPaths): void {
    this.assertFileExists(
      paths.protocolContextPath,
      'E103_PROTOCOL_CONTEXT_MISSING',
        'Run `scrollsdk setup bridge-init --step 3-generate` first.'
    )

    const protocolContextJson = fs.readFileSync(paths.protocolContextPath, 'utf8').trimEnd()
    const indentedProtocolContext = protocolContextJson
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n')

    fs.mkdirSync(paths.valuesDir, { recursive: true })
    fs.writeFileSync(
      paths.protocolContextYamlPath,
      `protocolContext: |\n${indentedProtocolContext}\n`
    )
    this.jsonCtx.info(`Wrote ${paths.protocolContextYamlPath} from ${paths.protocolContextPath}`)
  }

  private materializeWithdrawalProcessorSecrets(paths: BridgeInitPaths): void {
    if (this.managedHelperWallets) {
      const spec = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.scrollsdk/intent.json'), 'utf8'))
      bindManagedHelperWallets(process.cwd(), spec)
    }

    this.assertFileExists(
      paths.withdrawalProcessorTomlPath,
      'E103_WITHDRAWAL_PROCESSOR_OUTPUT_MISSING',
        'Run `scrollsdk setup bridge-init --step 2-setup` first.'
    )

    const parsedWithdrawal = toml.parse(fs.readFileSync(paths.withdrawalProcessorTomlPath, 'utf8'))
    const withdrawalProcessorToml = (this.managedHelperWallets ? resolveEnvRefs(parsedWithdrawal) : parsedWithdrawal) as any
    const feeKms = withdrawalFeeKms(withdrawalProcessorToml)
    const feeSignerKey = feeKms ? undefined : this.getRequiredStringValue(
      withdrawalProcessorToml,
      'fee_signer_key',
      paths.withdrawalProcessorTomlPath
    )
    const kms = withdrawalSequencerKms(withdrawalProcessorToml)
    const sequencerSignerKey = kms ? undefined : this.getRequiredStringValue(
      withdrawalProcessorToml,
      'sequencer_signer_key',
      paths.withdrawalProcessorTomlPath
    )

    fs.mkdirSync(path.dirname(paths.withdrawalProcessorSecretPath), { recursive: true })
    const existingContent = fs.existsSync(paths.withdrawalProcessorSecretPath)
      ? fs.readFileSync(paths.withdrawalProcessorSecretPath, 'utf8')
      : ''
    // A KMS-backed key has no WIF; drop any stale local value so Core never sees both backends.
    const removed = [...(kms ? ['DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY'] : []), ...(feeKms ? ['DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY'] : [])]
    const sourceContent = existingContent.split('\n').filter(line => !removed.some(name => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(line))).join('\n')
    const nextContent = this.upsertEnvValues(sourceContent, {
      ...(feeSignerKey ? {DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY: feeSignerKey} : {}),
      ...(sequencerSignerKey ? {DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY: sequencerSignerKey} : {}),
    })
    privateWrite(paths.withdrawalProcessorSecretPath, nextContent)
    this.jsonCtx.info(`Updated withdrawal processor signer keys in ${paths.withdrawalProcessorSecretPath}`)
  }

  private moveLegacyOutputFiles(dataDir: string): string[] {
    const outputFiles = [
      'output-withdrawal-processor.toml',
      'output-dummy-signer-keys.json',
      'output-test-data.json',
    ]

    fs.mkdirSync(dataDir, { recursive: true })

    const outputPaths: string[] = []
    for (const fileName of outputFiles) {
      const sourceFile = path.join(process.cwd(), fileName)
      const targetFile = path.join(dataDir, fileName)

      if (fs.existsSync(sourceFile)) {
        fs.renameSync(sourceFile, targetFile)
        this.jsonCtx.info(`Moved ${fileName} to .data directory`)
      }

      if (fs.existsSync(targetFile)) {
        outputPaths.push(targetFile)
      }
    }

    return outputPaths
  }

  private normalizeStep(step: string | undefined): BridgeInitStep {
    switch (step) {
      case undefined:
      case '':
      case 'all': {
        return 'all'
      }

      case '1':
      case '1-prepare': {
        return '1-prepare'
      }

      case '2':
      case '2-setup': {
        return '2-setup'
      }

      case '3':
      case '3-bridge-info': {
        return '3-bridge-info'
      }

      case '4':
      case '4-fund': {
        return '4-fund'
      }

      case '5':
      case '5-protocol-context': {
        return '5-protocol-context'
      }

      default: {
        this.jsonCtx.error(
          'E602_INVALID_BRIDGE_INIT_STEP',
          `Invalid --step "${step}". Expected all, 1-prepare, 2-setup, 3-bridge-info, 4-fund, 5-protocol-context, or numeric aliases 1, 2, 3, 4, 5.`,
          'VALIDATION',
          true,
          { step }
        )
      }
    }
  }

  private postprocessBridgeInit(paths: BridgeInitPaths): BridgeInitPostprocessResult {
    const outputFiles = this.moveLegacyOutputFiles(paths.dataDir)
    let confirmedBlockHeight: number | undefined
    let confirmedBlockHash: string | undefined
    const testDataPath = path.join(paths.dataDir, 'output-test-data.json')

    if (fs.existsSync(testDataPath)) {
      let testData: any
      try {
        testData = JSON.parse(fs.readFileSync(testDataPath, 'utf8'))
      } catch (parseError) {
        this.jsonCtx.addWarning(`Failed to parse output-test-data.json: ${parseError}.`)
        testData = null
      }

      if (testData) {
        confirmedBlockHeight = testData.confirmed_block_height
        confirmedBlockHash = testData.confirmed_block_hash

        if (confirmedBlockHeight && confirmedBlockHeight > 0) {
          this.jsonCtx.info(`Bridge transactions confirmed at block height: ${confirmedBlockHeight}`)
        }
      }
    }

    return {
      confirmedBlockHash,
      confirmedBlockHeight,
      outputFiles,
    }
  }

  private async prepareBridgeInit(seed: string | undefined, paths: BridgeInitPaths): Promise<string> {
    // Read existing seed from setup_defaults.toml
    if (!fs.existsSync(paths.setupDefaultsPath)) {
      this.jsonCtx.error(
        'E103_DOGE_CONFIG_MISSING',
        'setup_defaults.toml not found, please run `scrollsdk setup doge-config` first',
        'CONFIGURATION',
        true,
        { path: paths.setupDefaultsPath }
      )
    }

    const existingConfigStr = fs.readFileSync(paths.setupDefaultsPath, 'utf8')
    const existingConfig = toml.parse(existingConfigStr) as any
    assertGenesisSequencerAmount(existingConfig.sequencer_target_amount)
    const existingSeed = existingConfig.seed_string || ''
    const network = this.getConfiguredDogeNetwork()

    if (!seed) {
      seed = await input({
        default: existingSeed,
        message: 'Enter the seed string',
      })
    }

    const configPath = path.join(process.cwd(), 'config.toml')
    const configData = this.getRequiredTomlConfig(configPath)

    const newConfig = toml.parse(existingConfigStr) as any
    newConfig.seed_string = seed
    newConfig.network = coreHelperNetwork(network)
    newConfig.deposit_eth_recipient_address_hex = this.getNestedValue(configData, 'accounts.DEPLOYER_ADDR')
    fs.writeFileSync(paths.setupDefaultsPath, toml.stringify(newConfig))
    this.jsonCtx.info(`Updating protocol seed for Dogecoin network ${network}`)
    await this.updateProtocolSeed(paths.dataDir, network, configPath)
    this.updateGenerateBridgeInfoNetwork(paths.generateBridgeInfoPath, network, false)

    // copy ./values/genesis.yaml to .data/genesis.json, cause bridge init need genesis.json now
    this.copyGenesisYamlToData(paths.dataDir)
    this.assertAttestationPubkeysReady(paths.setupDefaultsPath)

    return seed
  }

  /**
   * Run a one-shot curl pod inside the cluster and return the raw JSON-RPC
   * response body for eth_blockNumber. Throws on kubectl/pod/curl failure;
   * the caller decides how to classify the error.
   */
  private queryEthereumDaRpcViaClusterPod(rpcUrl: string): string {
    const namespace = process.env.NAMESPACE ?? 'default'
    const podName = `bridge-init-eth-da-height-${Date.now()}`
    this.jsonCtx.info(`Querying Ethereum DA eth_blockNumber via curl pod ${podName} in namespace ${namespace}`)

    const output = execFileSync(
      'kubectl',
      [
        ...(this.kubeContext ? ['--context', this.kubeContext] : []),
        'run', podName,
        '--namespace', namespace,
        '--image', 'curlimages/curl:8.20.0',
        '--restart', 'Never',
        '--attach',
        '--rm',
        '--quiet',
        '--stdin',
        '--command', '--', 'curl', '-fsS', '--config', '-', '-H', 'content-type: application/json', '--data',
        '{"jsonrpc":"2.0","id":"bridge-init-pre-setup-ethereum-da-height","method":"eth_blockNumber","params":[]}',
      ],
      { encoding: 'utf8', input: `url = ${JSON.stringify(rpcUrl)}\n`, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 }
    )

    // --quiet suppresses kubectl chatter, but be defensive: keep only the
    // line that looks like the JSON-RPC response.
    const jsonLine = output
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('{'))
    if (!jsonLine) {
      throw new Error('curl pod produced no JSON-RPC response (output omitted)')
    }

    return jsonLine
  }

  private resolveDogecoinChainId(network: string): number {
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
        this.jsonCtx.error(
          'E602_INVALID_DOGE_NETWORK',
          `Unsupported Dogecoin network "${network}". Expected mainnet, testnet, or regtest from .data/doge-config.toml network.`,
          'CONFIGURATION',
          true,
          { network }
        )
      }
    }
  }

  private resolveSetupDefaultsEnvRefs(setupDefaultsPath: string): void {
    if (!fs.existsSync(setupDefaultsPath)) {
      return
    }

    const content = fs.readFileSync(setupDefaultsPath, 'utf8')
    if (!hasEnvRef(content)) {
      return
    }

    try {
      const resolved = resolveEnvRefs(toml.parse(content)) as toml.JsonMap
      fs.writeFileSync(setupDefaultsPath, toml.stringify(resolved))
      this.jsonCtx.info(`Resolved $ENV references in ${setupDefaultsPath}`)
    } catch (error) {
      this.jsonCtx.error(
        'E602_INVALID_CONFIG_FORMAT',
        `Failed to resolve $ENV references in setup defaults: ${error instanceof Error ? error.message : String(error)}`,
        'CONFIGURATION',
        true,
        { path: setupDefaultsPath }
      )
    }
  }

  private async runBridgeInfoStep(imageTag: string, paths: BridgeInitPaths): Promise<void> {
    this.assertFileExists(
      path.join(paths.dataDir, 'output-withdrawal-processor.toml'),
      'E103_BRIDGE_SETUP_OUTPUT_MISSING',
      'Run `scrollsdk setup bridge-init --step 2-setup` first.'
    )
    this.assertFileExists(
      path.join(paths.dataDir, 'GenerateBridgeInfo.toml'),
      'E103_BRIDGE_SETUP_OUTPUT_MISSING',
      'Run `scrollsdk setup bridge-init --step 2-setup` first.'
    )
    this.assertFileExists(
      paths.setupDefaultsPath,
      'E103_DOGE_CONFIG_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` first.'
    )

    this.jsonCtx.info('Running step 3-bridge-info: generate namespace and bridge.json')

    await this.runDockerCommand(imageTag, [
      'compute-bridge-namespace-cli',
      '--withdrawal-processor-toml',
      '.data/output-withdrawal-processor.toml',
      '--write-back',
      '.data/GenerateBridgeInfo.toml',
      '--format',
      'hex',
    ])
    await this.runDockerCommand(imageTag, [
      'generate-bridge-info-cli',
      '--config-file',
      '.data/GenerateBridgeInfo.toml',
      '--output-file',
      '.data/bridge.json',
    ])
  }

  private async runFundStep(imageTag: string, paths: BridgeInitPaths): Promise<void> {
    this.assertFileExists(
      paths.setupDefaultsPath,
      'E103_DOGE_CONFIG_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` first.'
    )
    this.assertFileExists(
      path.join(paths.dataDir, 'bridge.json'),
      'E103_BRIDGE_JSON_MISSING',
      'Run `scrollsdk setup bridge-init --step 3-bridge-info` first.'
    )

    // 2-setup may have run with an older setup_defaults.toml. Without marked Bridge funding, fund-bridge would
    // broadcast deposit seeds only, to a Bridge whose Withdrawal Processor can never start. Read only: the
    // two keys checked here are plain values, so $ENV references elsewhere in the file stay unresolved.
    try {
      assertOpeningBridgeFunding(toml.parse(fs.readFileSync(paths.setupDefaultsPath, 'utf8')) as any,
        'No funding transaction was sent. A setup transaction made without these settings has no Bridge funding output, so fix setup_defaults.toml and run --step 2-setup again.')
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error))
    }

    this.warnNonIdempotentStep(
      '4-fund',
      'This step is NOT idempotent. It consumes funding UTXOs and broadcasts the configured bridge-funding and/or deposit-seed transactions.'
    )

    this.jsonCtx.info('Running step 4-fund: broadcast configured bridge-funding and/or deposit-seed transactions')
    await this.runDockerCommand(imageTag, [
      'generate_test_keys',
      'fund-bridge',
      '--config',
      '.data/setup_defaults.toml',
      '--output-dir',
      '.data',
      '--bridge-json',
      '.data/bridge.json',
    ])
    this.moveLegacyOutputFiles(paths.dataDir)
    if (this.managedHelperWallets) this.materializeWithdrawalProcessorSecrets(paths)
    const manifest = toml.parse(fs.readFileSync(paths.withdrawalProcessorTomlPath, 'utf8')) as any
    // Managed preparation records the list itself when it verifies the funding output.
    if (!this.managedHelperWallets && (!Array.isArray(manifest.opening_bridge_custody) || manifest.opening_bridge_custody.length === 0)) {
      this.jsonCtx.addWarning(
        `${paths.withdrawalProcessorTomlPath} has no opening_bridge_custody: either this bridge-genesis-tools image predates the single custody rule, `
        + 'or no marked Bridge funding was sent (check bridge_funding_target_amount in setup_defaults.toml); '
        + 'the Withdrawal Processor needs the marked Bridge funding output listed there before it starts'
      )
    }
  }

  private async runPrepareStep(imageTag: string, paths: BridgeInitPaths): Promise<void> {
    this.assertFileExists(
      paths.genesisJsonPath,
      'E103_GENESIS_CONFIG_MISSING',
      'Run `scrollsdk setup gen-l2-artifacts`, then `scrollsdk setup bridge-init --step 1-prepare`.'
    )
    this.assertFileExists(
      paths.protocolSeedPath,
      'E103_PROTOCOL_SEED_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` to create .data/protocol_seed.toml.'
    )

    this.jsonCtx.info('Running step 1-prepare: genesis.json -> protocol_seed.toml')
    await this.runDockerCommand(imageTag, [
      'update_protocol_seed_from_genesis',
      '--genesis-json',
      '.data/genesis.json',
      '--protocol-seed',
      '.data/protocol_seed.toml',
    ])

    const network = this.getConfiguredDogeNetwork()
    await this.updateProtocolSeed(paths.dataDir, network, path.join(process.cwd(), 'config.toml'))
  }

  private async runProtocolContextStep(imageTag: string, paths: BridgeInitPaths): Promise<void> {
    this.assertFileExists(
      path.join(paths.dataDir, 'output-withdrawal-processor.toml'),
      'E103_BRIDGE_SETUP_OUTPUT_MISSING',
      'Run `scrollsdk setup bridge-init --step 2-setup` first.'
    )
    this.assertFileExists(
      path.join(paths.dataDir, 'output-test-data.json'),
      'E103_BRIDGE_SETUP_OUTPUT_MISSING',
      'Run `scrollsdk setup bridge-init --step 2-setup` first.'
    )
    this.assertFileExists(
      path.join(paths.dataDir, 'bridge.json'),
      'E103_BRIDGE_JSON_MISSING',
      'Run `scrollsdk setup bridge-init --step 3-bridge-info` first.'
    )
    this.assertFileExists(
      paths.protocolSeedPath,
      'E103_PROTOCOL_SEED_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` first.'
    )
    this.assertFileExists(
      paths.setupDefaultsPath,
      'E103_DOGE_CONFIG_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` first.'
    )

    const network = this.getConfiguredDogeNetwork()
    await this.updateProtocolSeed(paths.dataDir, network, path.join(process.cwd(), 'config.toml'))

    this.jsonCtx.info('Running step 5-protocol-context: generate protocol_context.json')

    await this.runDockerCommand(imageTag, [
      'generate_protocol_context',
      '--bridge-info',
      '.data/output-withdrawal-processor.toml',
      '--test-data',
      '.data/output-test-data.json',
      '--protocol-seed',
      '.data/protocol_seed.toml',
      '--bridge-json',
      '.data/bridge.json',
      '--output',
      '.data/protocol_context.json',
    ])
    const genesisTransaction = await ensureGenesisSequencerTransaction({
      protocolContextPath: paths.protocolContextPath,
      setupDefaultsPath: paths.setupDefaultsPath,
      withdrawalProcessorOutputPath: paths.withdrawalProcessorTomlPath,
    })
    this.jsonCtx.info(
      `Saved and validated genesis sequencer transaction ${genesisTransaction.txid}:${genesisTransaction.vout} `
      + `in ${paths.withdrawalProcessorTomlPath}`,
    )
    this.materializeProtocolContextYaml(paths)

    // generate_protocol_context also emits the protocol instance id (canonical
    // protocol opening hash) as an operator audit sidecar. The V2 signer reads
    // its identity only from canonical protocol_context.json.
    const sidecarPath = protocolIdSidecarPath(paths.protocolContextPath)
    if (fs.existsSync(sidecarPath)) {
      this.jsonCtx.info(`protocol_id (protocol instance id): ${fs.readFileSync(sidecarPath, 'utf8').trim()} (${sidecarPath})`)
    } else {
      this.jsonCtx.addWarning(
        `${sidecarPath} was not produced — this dogeos-core image predates the protocol_id audit sidecar; canonical protocol_context.json remains the signer authority`
      )
    }
  }

  private async runSetupStep(imageTag: string, paths: BridgeInitPaths): Promise<void> {
    this.assertFileExists(
      paths.setupDefaultsPath,
      'E103_DOGE_CONFIG_MISSING',
      'Run `scrollsdk setup bridge-init --step 1-prepare` first.'
    )

    this.warnNonIdempotentStep(
      '2-setup',
      'This step is NOT idempotent. It consumes funding UTXOs and broadcasts the setup transaction.'
    )

    const network = this.getConfiguredDogeNetwork()
    this.syncSetupDefaultsNetwork(paths.setupDefaultsPath, network)
    const {path: currentDogeConfigPath} = this.getRequiredDogeConfig(paths.dataDir)
    const currentDogeConfig = toml.parse(fs.readFileSync(currentDogeConfigPath, 'utf8')) as any
    if (currentDogeConfig.defaults?.l2BootstrapNextStartingBlockHeight !== undefined) {
      this.error('Bridge setup creates a new genesis and cannot run in a snapshot-continuation deployment. Use a new deployment directory.')
    }

    this.resolveSetupDefaultsEnvRefs(paths.setupDefaultsPath)
    const setupDefaults = toml.parse(fs.readFileSync(paths.setupDefaultsPath, 'utf8')) as any
    assertGenesisSequencerAmount(setupDefaults.sequencer_target_amount)
    assertOpeningBridgeFunding(setupDefaults)
    const dogecoinHeightBeforeSetup = await this.getDogecoinCurrentHeight(paths.setupDefaultsPath)
    const ethereumDaHeightBeforeSetup = await this.getEthereumDaCurrentHeight(path.join(paths.dataDir, 'doge-config.toml'))
    const indexerStartHeight = Math.max(0, dogecoinHeightBeforeSetup - 1)
    this.jsonCtx.info(`Dogecoin height before setup transaction: ${dogecoinHeightBeforeSetup}`)
    this.jsonCtx.info(`Ethereum DA height before setup transaction: ${ethereumDaHeightBeforeSetup}`)
    this.ensureBridgeTimelock(paths.setupDefaultsPath, dogecoinHeightBeforeSetup)

    this.jsonCtx.info('Running step 2-setup: generate test keys and broadcast setup transaction')
    await this.runDockerCommand(imageTag, [
      'generate_test_keys',
      'setup',
      '--config',
      '.data/setup_defaults.toml',
      '--output-dir',
      '.data',
    ])
    this.moveLegacyOutputFiles(paths.dataDir)
    this.updateDogeConfigBlockHeight(paths.dataDir, indexerStartHeight, ethereumDaHeightBeforeSetup)
    this.updateGenerateBridgeInfoNetwork(paths.generateBridgeInfoPath, network, true)
    this.materializeWithdrawalProcessorSecrets(paths)
  }

  private async selectProtocolSeedInitialSystemSigner(
    protocolSeedConfig: any,
    primarySequencerSigner: string
  ): Promise<string> {
    if (this.selectedInitialSystemSigner) {
      return this.selectedInitialSystemSigner
    }

    const rawExistingSigner = protocolSeedConfig?.chain_anchors?.initial_system_signer
    const existingSigner = typeof rawExistingSigner === 'string'
      ? rawExistingSigner.trim()
      : undefined

    this.jsonCtx.info(`Existing Protocol Seed initial_system_signer: ${existingSigner || '<not set>'}`)
    this.jsonCtx.info(`Primary Sequencer signer address: ${primarySequencerSigner}`)

    const validExistingSigner = existingSigner && isValidEvmAddress(existingSigner)
      ? existingSigner
      : undefined

    if (existingSigner && !validExistingSigner) {
      this.jsonCtx.addWarning(
        `Existing Protocol Seed initial_system_signer is invalid (${existingSigner}); ` +
        'it cannot be preserved.'
      )
    }

    if (this.nonInteractive) {
      this.jsonCtx.info('Non-interactive mode: using the primary Sequencer signer.')
      this.selectedInitialSystemSigner = primarySequencerSigner
      return primarySequencerSigner
    }

    const selectedChoice = await select({
      choices: buildInitialSystemSignerChoices(validExistingSigner, primarySequencerSigner),
      default: 'primary-sequencer',
      message: 'Choose chain_anchors.initial_system_signer for the Protocol Seed:',
    })

    let selectedSigner: string
    if (selectedChoice === 'custom') {
      selectedSigner = (await input({
        message: 'Enter a different initial_system_signer EVM address:',
        validate: value => isValidEvmAddress(value.trim()) ||
          'Enter a valid 20-byte EVM address starting with 0x.',
      })).trim()
    } else if (selectedChoice === 'existing' && validExistingSigner) {
      selectedSigner = validExistingSigner
    } else {
      selectedSigner = primarySequencerSigner
    }

    this.selectedInitialSystemSigner = selectedSigner
    this.jsonCtx.info(
      selectedChoice === 'existing'
        ? `Keeping existing Protocol Seed initial_system_signer: ${selectedSigner}`
        : selectedChoice === 'custom'
          ? `Using custom initial_system_signer: ${selectedSigner}`
          : `Using primary Sequencer signer as initial_system_signer: ${selectedSigner}`
    )
    return selectedSigner
  }

  private syncSetupDefaultsNetwork(setupDefaultsPath: string, network: string): void {
    const setupDefaults = toml.parse(fs.readFileSync(setupDefaultsPath, 'utf8')) as any
    const serializedNetwork = coreHelperNetwork(network)
    if (setupDefaults.network === serializedNetwork) return

    setupDefaults.network = serializedNetwork
    fs.writeFileSync(setupDefaultsPath, toml.stringify(setupDefaults))
    this.jsonCtx.info(`Updated ${setupDefaultsPath} with network = ${serializedNetwork} from .data/doge-config.toml`)
  }

  /**
   * Update dogecoinIndexerStartHeight in the unified doge-config file.
   */
  private updateDogeConfigBlockHeight(
    dataDir: string,
    blockHeight: number,
    ethereumDaEmbeddedIndexerStartBlock: number
  ): void {
    try {
      const { path: dogeConfigPath } = this.getRequiredDogeConfig(dataDir)
      const dogeConfigForUpdate = toml.parse(fs.readFileSync(dogeConfigPath, 'utf8')) as any
      dogeConfigForUpdate.defaults ??= {}
      dogeConfigForUpdate.defaults.dogecoinIndexerStartHeight = String(blockHeight)
      dogeConfigForUpdate.defaults.ethereumDaEmbeddedIndexerStartBlock = String(ethereumDaEmbeddedIndexerStartBlock)
      dogeConfigForUpdate.defaults.l1GenesisBlock = String(Math.max(0, blockHeight + 1))
      // Successful --step 2-setup explicitly creates a new bridge. Merely
      // re-rendering config or observing a missing DB never opts into seeding.
      dogeConfigForUpdate.defaults.freshGenesisInit = true
      // Core's helper funds the sequencer seed to the sequencing key's P2PKH. The
      // opening WF then moves output 0 to the sequencing 2-of-2, which the TEE
      // signing policy requires of every WF.
      dogeConfigForUpdate.defaults.migrateSequencerTwoOfTwo = true
      if (dogeConfigForUpdate.localSigners) {
        delete dogeConfigForUpdate.localSigners.network
      }

      fs.writeFileSync(dogeConfigPath, toml.stringify(dogeConfigForUpdate))
      this.jsonCtx.info(
        `Updated ${dogeConfigPath} with dogecoinIndexerStartHeight = ${blockHeight}, ` +
        `l1GenesisBlock = ${Math.max(0, blockHeight + 1)}, and ` +
        `ethereumDaEmbeddedIndexerStartBlock = ${ethereumDaEmbeddedIndexerStartBlock}`
      )
    } catch (configError) {
      if (configError instanceof CliExitError) throw configError
      this.jsonCtx.error(
        'E602_BRIDGE_LIFECYCLE_WRITE_FAILED',
        'Setup transaction completed, but saving its replay heights and fresh-genesis state failed. Recover these values from the existing transaction before continuing; do not rerun setup.',
        'CONFIGURATION',
        true,
        {path: path.join(dataDir, 'doge-config.toml')}
      )
    }
  }

  private updateGenerateBridgeInfoNetwork(generateBridgeInfoPath: string, network: string, required: boolean): void {
    if (!fs.existsSync(generateBridgeInfoPath)) {
      if (required) {
        this.jsonCtx.error(
          'E103_GENERATE_BRIDGE_INFO_MISSING',
          `GenerateBridgeInfo.toml not found at: ${generateBridgeInfoPath}`,
          'CONFIGURATION',
          true,
          { path: generateBridgeInfoPath }
        )
      }

      return
    }

    const serializedNetwork = coreHelperNetwork(network)
    const bridgeInfoConfig = toml.parse(fs.readFileSync(generateBridgeInfoPath, 'utf8')) as any
    if (bridgeInfoConfig.default && typeof bridgeInfoConfig.default === 'object') {
      bridgeInfoConfig.default.network = serializedNetwork
    } else {
      bridgeInfoConfig.network = serializedNetwork
    }

    fs.writeFileSync(generateBridgeInfoPath, toml.stringify(bridgeInfoConfig))
    this.jsonCtx.info(`Updated ${generateBridgeInfoPath} with network = ${serializedNetwork}`)
  }

  private async updateProtocolSeed(dataDir: string, network: string, configPath: string): Promise<string> {
    const configToml = this.getRequiredTomlConfig(configPath)
    const { config: dogeConfig, path: dogeConfigPath } = this.getRequiredDogeConfig(dataDir)
    const primarySequencerSigner = this.getRequiredInitialSystemSigner(dogeConfig, dogeConfigPath)
    const contractsPath = path.join(process.cwd(), 'config-contracts.toml')
    const contractsConfig = this.getRequiredTomlConfig(contractsPath)
    const protocolInputConfig = {
      ...configToml,
      ethereumDa: dogeConfig.ethereumDa,
    }

    fs.mkdirSync(dataDir, { recursive: true })
    const protocolSeedPath = path.join(dataDir, 'protocol_seed.toml')

    let protocolSeedConfig: any = {}
    if (fs.existsSync(protocolSeedPath)) {
      protocolSeedConfig = toml.parse(fs.readFileSync(protocolSeedPath, 'utf8'))
    }

    const initialSystemSigner = await this.selectProtocolSeedInitialSystemSigner(
      protocolSeedConfig,
      primarySequencerSigner
    )

    const seedUpdate = updateEthereumDaProtocolSeedConfig(
      {
        configToml: protocolInputConfig,
        contractsConfig,
        existingProtocolSeedConfig: protocolSeedConfig,
        initialSystemSigner,
        network,
      },
      {
        getContractAddress: (config, contractName) =>
          this.getRequiredContractAddress(config, contractName, contractsPath),
        getNumberValue: (source, key) => this.getRequiredNumberValue(
          source,
          key,
          source === protocolInputConfig.ethereumDa ? dogeConfigPath : configPath
        ),
        resolveDogecoinChainId: (dogecoinNetwork) => this.resolveDogecoinChainId(dogecoinNetwork),
      }
    )
    protocolSeedConfig = seedUpdate.config

    fs.writeFileSync(protocolSeedPath, toml.stringify(protocolSeedConfig))
    for (const warning of seedUpdate.warnings) {
      this.jsonCtx.addWarning(warning)
      // The seed is already rewritten and a rerun cannot see the dropped key again, so in JSON
      // mode print it now too, rather than only in a success response a later step may not reach.
      if (this.jsonCtx.isJsonEnabled) this.jsonCtx.info(`Warning: ${warning}`)
    }

    this.jsonCtx.info(
      `Updated ${protocolSeedPath} for Dogecoin network ${network} ` +
      `with initial_system_signer = ${initialSystemSigner}`
    )
    return protocolSeedPath
  }

  private upsertEnvValues(existingContent: string, values: Record<string, string>): string {
    const pending = new Map(Object.entries(values))
    const lines = existingContent.split(/\r?\n/)
    const updatedLines: string[] = []

    for (const line of lines) {
      if (line === '' && updatedLines.length === lines.length - 1) {
        continue
      }

      const match = /^([A-Z_a-z]\w*)=/.exec(line)
      if (match && pending.has(match[1])) {
        updatedLines.push(`${match[1]}="${this.escapeEnvValue(pending.get(match[1]) || '')}"`)
        pending.delete(match[1])
      } else {
        updatedLines.push(line)
      }
    }

    for (const [key, value] of pending) {
      updatedLines.push(`${key}="${this.escapeEnvValue(value)}"`)
    }

    return `${updatedLines.join('\n').replace(/\n*$/, '')}\n`
  }

  private warnNonIdempotentStep(step: BridgeInitStep, message: string): void {
    this.jsonCtx.addWarning(`${step}: ${message}`)
  }
}
export default BridgeInitCommand
