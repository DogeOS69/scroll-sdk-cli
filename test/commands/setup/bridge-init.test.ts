import * as toml from '@iarna/toml'
import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import BridgeInitCommand, {
  BRIDGE_TIMELOCK_MARGIN_BLOCKS,
  BRIDGE_TIMELOCK_RELATIVE_BLOCKS,
  assertGenesisSequencerAmount,
  bridgeSetupHelperAddress,
  buildEthereumDaProtocolSeedConfig,
  buildInitialSystemSignerChoices,
  resolveBridgeGenesisImage,
  resolveBridgeTimelock,
  resolveInitialSystemSignerFromDogeConfig,
  retiredMinGraceNotice,
  updateEthereumDaProtocolSeedConfig,
} from '../../../src/commands/setup/bridge-init.js'
import {KEY_ROTATION_MIN_GRACE_BLOCKS} from '../../../src/constants/deployment.js'
import {assertOpeningBridgeFunding} from '../../../src/utils/bridge-constants.js'
import {JsonOutputContext} from '../../../src/utils/json-output.js'

describe('bridge setup funding address', () => {
  it('uses the compressed public key required by the core setup transaction', () => {
    expect(bridgeSetupHelperAddress('fixture-bridge-seed', 'testnet')).to.equal('nZ2DpLoWvSLNKNxvV4ZggtDTDL8fih8G7P')
    expect(bridgeSetupHelperAddress('fixture-bridge-seed', 'regtest')).to.equal('mkM1r8CwW5QcgWgkSDu3idfsxKcnMswcV7')
    expect(bridgeSetupHelperAddress('fixture-bridge-seed', 'mainnet')).not.to.equal('nZ2DpLoWvSLNKNxvV4ZggtDTDL8fih8G7P')
    expect(() => bridgeSetupHelperAddress('fixture-bridge-seed', 'unknown')).to.throw('Unsupported Dogecoin network')
  })
})

describe('genesis sequencing output invariant', () => {
  it('accepts the builder value and rejects incompatible genesis funding before broadcast', () => {
    expect(() => assertGenesisSequencerAmount(42_069_000)).not.to.throw()
    for (const amount of [420_690_000, 100_000_000, 0, undefined, '42069000']) {
      expect(() => assertGenesisSequencerAmount(amount)).to.throw('cannot prove its first WF transition')
    }
  })
})

describe('opening custody funding invariant', () => {
  it('requires marked Bridge funding and no deposit seeds in the helper setup configuration', () => {
    expect(() => assertOpeningBridgeFunding({bridge_funding_target_amount: 5_000_000_000, enable_deposit_seed_txs: false})).not.to.throw()
    for (const amount of [0, undefined, '5000000000', -1]) {
      expect(() => assertOpeningBridgeFunding({bridge_funding_target_amount: amount, enable_deposit_seed_txs: false})).to.throw('bridge_funding_target_amount')
    }

    // Core's helper defaults enable_deposit_seed_txs to true, so only an explicit false is accepted.
    for (const seeds of [true, undefined, 'false']) {
      expect(() => assertOpeningBridgeFunding({bridge_funding_target_amount: 5_000_000_000, enable_deposit_seed_txs: seeds})).to.throw('enable_deposit_seed_txs = false')
    }
  })

  it('refuses 4-fund before broadcasting when setup_defaults.toml predates marked Bridge funding', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-init-fund-'))
    try {
      const dataDir = path.join(root, '.data')
      fs.mkdirSync(dataDir)
      const setupDefaultsPath = path.join(dataDir, 'setup_defaults.toml')
      const original = 'network = "regtest"\nbridge_target_amount = 100000000\nfunding_private_key = "$ENV:FIXTURE_HELPER_KEY"\n'
      fs.writeFileSync(setupDefaultsPath, original)
      fs.writeFileSync(path.join(dataDir, 'bridge.json'), '{}')
      const command = Object.create(BridgeInitCommand.prototype)
      let broadcast = false
      command.jsonCtx = {addWarning() {}, error() {}, info() {}}
      command.error = (message: string) => {throw new Error(message)}
      command.warnNonIdempotentStep = () => {}
      command.runDockerCommand = async () => {broadcast = true}
      let refused: unknown
      try {
        await command.runFundStep('fixture', {dataDir, setupDefaultsPath, withdrawalProcessorTomlPath: path.join(dataDir, 'output-withdrawal-processor.toml')})
      } catch (error) {refused = error}

      expect(String(refused)).to.include('run --step 2-setup again')
      expect(broadcast).to.equal(false)
      // The check only reads the file: $ENV references are not resolved into it.
      expect(fs.readFileSync(setupDefaultsPath, 'utf8')).to.equal(original)
    } finally {
      fs.rmSync(root, {force: true, recursive: true})
    }
  })
})

describe('setup bridge-init genesis extraction', () => {
  const extract = (config: Record<string, number>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-init-genesis-'))
    const cwd = process.cwd()
    try {
      fs.mkdirSync(path.join(root, 'values'))
      fs.writeFileSync(path.join(root, 'values/genesis.yaml'), `scrollConfig: '${JSON.stringify({alloc: {}, config})}'\n`)
      const command = Object.create(BridgeInitCommand.prototype)
      command.jsonCtx = {addWarning() {}, error(_code: string, message: string) {throw new Error(message)}, info() {}}
      process.chdir(root)
      let failure: unknown
      try {command.copyGenesisYamlToData(path.join(root, '.data'))} catch (error) {failure = error}
      return {failure, written: fs.existsSync(path.join(root, '.data/genesis.json'))}
    } finally {
      process.chdir(cwd)
      fs.rmSync(root, {force: true, recursive: true})
    }
  }

  const forks = {chainId: 1, euclidV2Time: 0, feynmanTime: 0, galileoTime: 0, galileoV2Time: 0, tsukiTime: 0}

  it('refuses a genesis without tsukiV2Time before writing .data/genesis.json', () => {
    const {failure, written} = extract(forks)
    expect(String(failure)).to.include('unsupported hardfork schedule').and.to.include('tsukiV2Time')
    expect(written).to.equal(false)
  })

  it('extracts a TsukiV2 genesis', () => {
    const {failure, written} = extract({...forks, tsukiV2Time: 0})
    expect(failure).to.equal(undefined)
    expect(written).to.equal(true)
  })
})

describe('setup bridge-init explicit Kubernetes context', () => {
  it('offers a context flag with KUBE_CONTEXT environment fallback', () => {
    expect(BridgeInitCommand.flags['kube-context'].env).to.equal('KUBE_CONTEXT')
    expect(BridgeInitCommand.flags['kube-context'].description).to.contain('Ethereum DA RPC probe')
  })

  it('describes funding according to configured transaction kinds, not a fixed count', () => {
    expect(BridgeInitCommand.flags.step.description).to.contain('bridge-funding and/or deposit-seed')
    expect(BridgeInitCommand.flags.step.description).not.to.contain('10 initial bridge funding')
  })
})

describe('setup bridge-init timelock resolution', () => {
  const currentHeight = 50_579_598
  const desiredTimelock = currentHeight + BRIDGE_TIMELOCK_RELATIVE_BLOCKS + BRIDGE_TIMELOCK_MARGIN_BLOCKS

  it('rewrites the template placeholder to a future Dogecoin absolute height', () => {
    const result = resolveBridgeTimelock(100, currentHeight)

    expect(result).to.deep.equal({
      reason: 'placeholder',
      shouldUpdate: true,
      timelock: desiredTimelock,
    })
  })

  it('keeps an existing future Dogecoin absolute height for idempotent reruns', () => {
    const result = resolveBridgeTimelock(50_838_898, currentHeight)

    expect(result).to.deep.equal({
      shouldUpdate: false,
      timelock: 50_838_898,
    })
  })

  it('rewrites an expired timelock', () => {
    const result = resolveBridgeTimelock(currentHeight, currentHeight)

    expect(result).to.deep.equal({
      reason: 'expired',
      shouldUpdate: true,
      timelock: desiredTimelock,
    })
  })

  it('rejects an explicit timelock outside the Core recovery delay window before any broadcast', () => {
    const minimum = currentHeight + 1 + 259_200
    const maximum = currentHeight + 1 + 525_600
    expect(resolveBridgeTimelock(minimum, currentHeight)).to.deep.equal({shouldUpdate: false, timelock: minimum})
    expect(resolveBridgeTimelock(maximum, currentHeight)).to.deep.equal({shouldUpdate: false, timelock: maximum})
    for (const timelock of [minimum - 1, maximum + 1]) {
      expect(() => resolveBridgeTimelock(timelock, currentHeight)).to.throw(`must be between ${minimum} and ${maximum}`)
    }
  })

  it('rejects timestamp-semantics timelocks', () => {
    expect(() => resolveBridgeTimelock(500_000_000, currentHeight)).to.throw(
      'Existing timelock 500000000 is not a Dogecoin block-height CLTV value'
    )
  })
})

describe('setup bridge-init protocol seed generation', () => {
  const contractsConfig = {
    L1_SCROLL_MESSENGER_PROXY_ADDR: '0x0000000000000000000000000000000000000001',
    L2_DOGEOS_MESSENGER_PROXY_ADDR: '0x0000000000000000000000000000000000000002',
    L2_MOAT_PROXY_ADDR: '0x0000000000000000000000000000000000000003',
  }
  const configToml = {
    ethereumDa: {
      chainId: 32_382,
    },
    general: {
      CHAIN_ID_L1: 31_337,
      CHAIN_ID_L2: 412_346,
    },
    rollup: {
      MAX_L1_MESSAGE_GAS_LIMIT: 1_000_000,
    },
  }
  type ConfigSection = Record<string, number | string>
  type ContractsConfig = Record<string, string>
  const helpers = {
    getContractAddress: (config: ContractsConfig, key: string) => config[key],
    getNumberValue: (source: ConfigSection, key: string) => Number(source[key]),
    resolveDogecoinChainId: () => 111_111,
  }

  it('writes Ethereum DA protocol seed fields', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        initialSystemSigner: '0x11ef0dA913139F4EDa64792e2EaC011DD9B8D1B3',
        network: 'testnet',
      },
      helpers
    )

    expect(result.protocol).to.deep.equal({
      dogecoin_chain_id: 111_111,
      eth_chain_id: 32_382,
      l2_chain_id: 412_346,
      protocol_version: 1,
    })
    expect(result.chain_anchors.initial_ethereum_block_hash).to.equal(
      '0x0000000000000000000000000000000000000000000000000000000000000000'
    )
    expect(result.chain_anchors.initial_tx_index).to.equal(0)
    expect(result.chain_anchors.genesis_block_hash).to.equal(
      '0x0000000000000000000000000000000000000000000000000000000000000000'
    )
    expect(result.chain_anchors).not.to.have.property('initial_tx_blob_index')
    expect(result.chain_anchors).not.to.have.property('genesis_state_root')
    expect(result.chain_anchors.initial_system_signer).to.equal('0x11ef0dA913139F4EDa64792e2EaC011DD9B8D1B3')
    expect(result.protocol_config_seed.protocol_config).to.deep.equal({
      deposit_queue_transform: {
        l1_scroll_messenger_address: '0x0000000000000000000000000000000000000001',
        l2_messenger_address: '0x0000000000000000000000000000000000000002',
        message_queue_gas_limit: 200_000,
        moat_address: '0x0000000000000000000000000000000000000003',
      },
      eth_chain_id: 32_382,
      key_rotation_min_grace_blocks: KEY_ROTATION_MIN_GRACE_BLOCKS,
      l2_chain_id: 412_346,
      min_deposit_sats: 100_000_000,
    })
    expect(KEY_ROTATION_MIN_GRACE_BLOCKS).to.equal(1440)
    expect(result.protocol).not.to.have.property('celestia_namespace')
    expect(result.chain_anchors).not.to.have.property('initial_celestia_height')
    expect(result.protocol_config_seed.protocol_config).not.to.have.property('celestia_namespace')
  })

  it('removes deprecated Celestia DA fields from an existing protocol seed', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {
          chain_anchors: {
            initial_celestia_height: 123,
          },
          protocol: {
            celestia_namespace: '0x1234',
            protocol_version: 2,
          },
          protocol_config_seed: {
            protocol_config: {
              celestia_namespace: '0x1234',
            },
          },
        },
        network: 'testnet',
      },
      helpers
    )

    expect(result.protocol.protocol_version).to.equal(1)
    expect(result.protocol).not.to.have.property('celestia_namespace')
    expect(result.chain_anchors).not.to.have.property('initial_celestia_height')
    expect(result.protocol_config_seed.protocol_config).not.to.have.property('celestia_namespace')
  })

  it('preserves genesis artifacts computed by update_protocol_seed_from_genesis', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {
          chain_anchors: {
            genesis_batch_hash: `0x${'11'.repeat(32)}`,
            genesis_block_hash: `0x${'22'.repeat(32)}`,
          },
        },
        network: 'testnet',
      },
      helpers
    )

    expect(result.chain_anchors.genesis_batch_hash).to.equal(`0x${'11'.repeat(32)}`)
    expect(result.chain_anchors.genesis_block_hash).to.equal(`0x${'22'.repeat(32)}`)
  })

  it('drops seed anchors that core removed or renamed', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {
          chain_anchors: {
            genesis_state_root: `0x${'22'.repeat(32)}`,
            initial_tx_blob_index: 0,
          },
        },
        network: 'testnet',
      },
      helpers
    )

    expect(result.chain_anchors).not.to.have.property('genesis_state_root')
    expect(result.chain_anchors).not.to.have.property('initial_tx_blob_index')
    expect(result.chain_anchors.genesis_block_hash).to.equal(
      '0x0000000000000000000000000000000000000000000000000000000000000000'
    )
  })

  it('overwrites initial_system_signer from doge-config input', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {
          chain_anchors: {
            initial_system_signer: '0x0000000000000000000000000000000000000001',
          },
        },
        initialSystemSigner: '0xEE8dE6f473019dF6b8777252178D3cE1517694bB',
        network: 'testnet',
      },
      helpers
    )

    expect(result.chain_anchors.initial_system_signer).to.equal('0xEE8dE6f473019dF6b8777252178D3cE1517694bB')
  })

  it('replaces a seed holding only the retired WF-count grace with the block default', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {protocol_config_seed: {protocol_config: {key_rotation_min_grace_wf_txs: 300}}},
        network: 'testnet',
      },
      helpers
    )

    expect(result.protocol_config_seed.protocol_config.key_rotation_min_grace_blocks).to.equal(1440)
    expect(result.protocol_config_seed.protocol_config).not.to.have.property('key_rotation_min_grace_wf_txs')
  })

  const build = (protocolConfig: Record<string, unknown>) => () => buildEthereumDaProtocolSeedConfig(
    {configToml, contractsConfig, existingProtocolSeedConfig: {protocol_config_seed: {protocol_config: protocolConfig}}, network: 'testnet'},
    helpers
  )

  it('refuses a seed whose only grace is a non-default WF count, and an out-of-range block grace', () => {
    expect(build({key_rotation_min_grace_wf_txs: 500})).to.throw('key_rotation_min_grace_wf_txs = 500')
    // Once the operator states the block grace, the old key is dropped whatever it held.
    expect(build({key_rotation_min_grace_blocks: 2880, key_rotation_min_grace_wf_txs: 500})().protocol_config_seed.protocol_config)
      .to.include({key_rotation_min_grace_blocks: 2880}).and.not.have.property('key_rotation_min_grace_wf_txs')
    expect(build({key_rotation_min_grace_blocks: 1})().protocol_config_seed.protocol_config.key_rotation_min_grace_blocks).to.equal(1)
    expect(build({key_rotation_min_grace_blocks: 260_000})().protocol_config_seed.protocol_config.key_rotation_min_grace_blocks).to.equal(260_000)
    for (const bad of [0, 260_001, 1.5, '1440']) {
      expect(build({key_rotation_min_grace_blocks: bad})).to.throw('key_rotation_min_grace_blocks must be an integer in 1..260000')
    }
  })

  it('refuses a min_deposit_sats below the core dust floor and keeps one at or above it', () => {
    for (const bad of [0, 100_000, 999_999, 1_500_000.5, '100000000']) {
      expect(build({min_deposit_sats: bad})).to.throw('protocol_config.min_deposit_sats must be an integer >= 1000000 sat (DUST_AMOUNT_SATS')
    }

    expect(build({min_deposit_sats: 1_000_000})().protocol_config_seed.protocol_config.min_deposit_sats).to.equal(1_000_000)
    expect(build({})().protocol_config_seed.protocol_config.min_deposit_sats).to.equal(100_000_000)
  })

  const update = (protocolConfig: Record<string, unknown>) => updateEthereumDaProtocolSeedConfig(
    {configToml, contractsConfig, existingProtocolSeedConfig: {protocol_config_seed: {protocol_config: protocolConfig}}, network: 'testnet'},
    helpers
  )

  it('warns when it drops the retired WF-count grace from the seed, reading it before the build', () => {
    const dropped = update({key_rotation_min_grace_wf_txs: 300})
    expect(dropped.config.protocol_config_seed.protocol_config).to.include({key_rotation_min_grace_blocks: 1440}).and.not.have.property('key_rotation_min_grace_wf_txs')
    expect(dropped.warnings).to.have.length(1)
    expect(dropped.warnings[0]).to.contain('key_rotation_min_grace_wf_txs = 300').and.contain('key_rotation_min_grace_blocks is now 1440')
    expect(update({key_rotation_min_grace_blocks: 2880, key_rotation_min_grace_wf_txs: 500}).warnings[0]).to.contain('is now 2880')
    expect(update({key_rotation_min_grace_blocks: 2880}).warnings).to.deep.equal([])
    expect(retiredMinGraceNotice(undefined, 1440)).to.equal(undefined)
  })

  it('preserves explicit protocol config policy values', () => {
    const result = buildEthereumDaProtocolSeedConfig(
      {
        configToml,
        contractsConfig,
        existingProtocolSeedConfig: {
          protocol_config_seed: {
            protocol_config: {
              deposit_queue_transform: {
                message_queue_gas_limit: 250_000,
              },
              key_rotation_min_grace_blocks: 12,
              key_rotation_min_grace_wf_txs: 300,
              min_deposit_sats: 2_500_000,
            },
          },
        },
        network: 'testnet',
      },
      helpers
    )

    expect(result.protocol_config_seed.protocol_config.key_rotation_min_grace_blocks).to.equal(12)
    expect(result.protocol_config_seed.protocol_config).not.to.have.property('key_rotation_min_grace_wf_txs')
    expect(result.protocol_config_seed.protocol_config.min_deposit_sats).to.equal(2_500_000)
    expect(
      result.protocol_config_seed.protocol_config.deposit_queue_transform.message_queue_gas_limit
    ).to.equal(250_000)
  })
})

describe('setup bridge-init doge-config sequencer signer resolution', () => {
  it('uses the sequencerReth instance with index 0 as initial_system_signer', () => {
    const result = resolveInitialSystemSignerFromDogeConfig({
      sequencerReth: {
        instances: [
          {
            index: 1,
            signer: { address: '0xEE8dE6f473019dF6b8777252178D3cE1517694bB' },
          },
          {
            index: 0,
            signer: { address: '0x11ef0dA913139F4EDa64792e2EaC011DD9B8D1B3' },
          },
        ],
      },
    })

    expect(result).to.equal('0x11ef0dA913139F4EDa64792e2EaC011DD9B8D1B3')
  })

  it('falls back to the lowest-index sequencer when index 0 is absent', () => {
    const result = resolveInitialSystemSignerFromDogeConfig({
      sequencerReth: {
        instances: [
          {
            index: 5,
            signer: { address: '0x5555555555555555555555555555555555555555' },
          },
          {
            index: 3,
            signer: { address: '0x3333333333333333333333333333333333333333' },
          },
        ],
      },
    })

    expect(result).to.equal('0x3333333333333333333333333333333333333333')
  })
})

describe('setup bridge-init protocol seed sequencer signer selection', () => {
  const existingSigner = '0x1111111111111111111111111111111111111111'
  const primarySequencerSigner = '0x2222222222222222222222222222222222222222'

  it('shows both signer addresses and a custom-address option', () => {
    expect(buildInitialSystemSignerChoices(existingSigner, primarySequencerSigner)).to.deep.equal([
      {
        name: `Keep existing Protocol Seed value: ${existingSigner}`,
        value: 'existing',
      },
      {
        name: `Use primary Sequencer signer: ${primarySequencerSigner}`,
        value: 'primary-sequencer',
      },
      {
        name: 'Enter a different EVM address',
        value: 'custom',
      },
    ])
  })

  it('allows a custom address even when the existing and primary values are the same', () => {
    const choices = buildInitialSystemSignerChoices(existingSigner, existingSigner)

    expect(choices).to.deep.include({
      name: 'Enter a different EVM address',
      value: 'custom',
    })
  })

  it('offers the primary and custom choices when no existing value is available', () => {
    expect(buildInitialSystemSignerChoices(undefined, primarySequencerSigner)).to.deep.equal([
      {
        name: `Use primary Sequencer signer: ${primarySequencerSigner}`,
        value: 'primary-sequencer',
      },
      {
        name: 'Enter a different EVM address',
        value: 'custom',
      },
    ])
  })
})


describe('bridge genesis immutable image selection', () => {
  it('preserves a CI digest and supports legacy tags', () => {
    const image = `dogeos69/bridge-genesis-tools@sha256:${'a'.repeat(64)}`
    expect(resolveBridgeGenesisImage(image)).to.equal(image)
    expect(resolveBridgeGenesisImage(`docker.io/${image}`)).to.equal(`docker.io/${image}`)
    expect(resolveBridgeGenesisImage('dev-preview-fixture')).to.equal('docker.io/dogeos69/bridge-genesis-tools:dev-preview-fixture')
  })

  it('rejects malformed digests, unrelated repositories and injected image options', () => {
    for (const image of ['dogeos69/bridge-genesis-tools@sha256:abc', `unrelated/tool@sha256:${'a'.repeat(64)}`, 'tag --privileged', 'repo:tag']) {
      expect(() => resolveBridgeGenesisImage(image)).to.throw()
    }

    expect(BridgeInitCommand.flags.image.exclusive).to.include('image-tag')
  })
})

/** How often `text` appears in the printed lines. */
function occurrences(lines: string[], text: string): number {
  return lines.join('\n').split(text).length - 1
}

describe('setup bridge-init protocol seed retired grace warning', () => {
  const SIGNER = '0x11ef0dA913139F4EDa64792e2EaC011DD9B8D1B3'
  let root: string
  let stderr: string[]
  let stdout: string[]
  const originalError = console.error
  const originalLog = console.log

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'protocol-seed-grace-'))
    stderr = []
    stdout = []
    console.error = (message?: unknown) => {stderr.push(String(message))}
    console.log = (message?: unknown) => {stdout.push(String(message))}
  })

  afterEach(() => {
    console.error = originalError
    console.log = originalLog
    fs.rmSync(root, {force: true, recursive: true})
  })

  /** Run updateProtocolSeed on a seed file with the given protocol_config body. */
  let jsonCtx: JsonOutputContext

  async function updateSeed(protocolConfigToml: string, json: boolean): Promise<string> {
    const seedFile = path.join(root, 'protocol_seed.toml')
    fs.writeFileSync(seedFile, `[protocol_config_seed.protocol_config]\n${protocolConfigToml}`)
    const command = Object.create(BridgeInitCommand.prototype)
    jsonCtx = new JsonOutputContext('setup bridge-init', json)
    command.jsonCtx = jsonCtx
    command.getRequiredTomlConfig = (file: string) => file.endsWith('config-contracts.toml')
      ? {L1_SCROLL_MESSENGER_PROXY_ADDR: '0x01', L2_DOGEOS_MESSENGER_PROXY_ADDR: '0x02', L2_MOAT_PROXY_ADDR: '0x03'}
      : {general: {CHAIN_ID_L2: 412_346}}
    command.getRequiredDogeConfig = () => ({config: {ethereumDa: {chainId: 32_382}}, path: 'doge-config.toml'})
    command.getRequiredInitialSystemSigner = () => SIGNER
    command.selectProtocolSeedInitialSystemSigner = async () => SIGNER
    command.getRequiredContractAddress = (config: Record<string, string>, name: string) => config[name]
    command.getRequiredNumberValue = (source: Record<string, number>, key: string) => source[key]
    command.resolveDogecoinChainId = () => 111_111
    await command.updateProtocolSeed(root, 'testnet', 'config.toml')
    return seedFile
  }

  it('rewrites the seed and prints the warning at once in JSON mode, before any later step can fail', async () => {
    const seedFile = await updateSeed('key_rotation_min_grace_wf_txs = 300\n', true)
    const written = toml.parse(fs.readFileSync(seedFile, 'utf8')) as {protocol_config_seed: {protocol_config: Record<string, unknown>}}
    expect(written.protocol_config_seed.protocol_config).to.include({key_rotation_min_grace_blocks: 1440}).and.not.have.property('key_rotation_min_grace_wf_txs')
    expect(stderr.join('\n')).to.contain('key_rotation_min_grace_blocks is now 1440')
    expect(occurrences(stderr, 'key_rotation_min_grace_wf_txs = 300')).to.equal(1)
    expect(stdout).to.deep.equal([])
    // And it still lands in the final JSON response when the command succeeds.
    jsonCtx.success({})
    expect(JSON.parse(stdout[0]).warnings[0]).to.contain('key_rotation_min_grace_wf_txs = 300')
  })

  it('prints the warning exactly once outside JSON mode', async () => {
    await updateSeed('key_rotation_min_grace_wf_txs = 300\n', false)
    expect(occurrences([...stderr, ...stdout], 'key_rotation_min_grace_wf_txs = 300')).to.equal(1)
  })

  it('leaves a seed with a non-default WF-count grace byte for byte unchanged when it refuses it', async () => {
    const seedFile = path.join(root, 'protocol_seed.toml')
    let error: unknown
    try {await updateSeed('key_rotation_min_grace_wf_txs = 500\n', false)} catch (error_) {error = error_}
    expect((error as Error).message).to.contain('key_rotation_min_grace_wf_txs = 500')
    expect(fs.readFileSync(seedFile, 'utf8')).to.equal('[protocol_config_seed.protocol_config]\nkey_rotation_min_grace_wf_txs = 500\n')
  })
})

describe('Core helper network synchronization', () => {
  it('converts legacy mainnet setup files and does not rewrite an already normalized file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-network-'))
    try {
      const file = path.join(root, 'setup_defaults.toml')
      fs.writeFileSync(file, 'network = "mainnet"\nfee_wallet_target_amount = 100000000\n')
      const command = Object.create(BridgeInitCommand.prototype)
      command.jsonCtx = {info() {}}
      command.syncSetupDefaultsNetwork(file, 'mainnet')
      const once = fs.readFileSync(file, 'utf8')
      expect(toml.parse(once)).to.deep.equal({fee_wallet_target_amount: 100_000_000, network: 'dogecoin'})
      command.syncSetupDefaultsNetwork(file, 'mainnet')
      expect(fs.readFileSync(file, 'utf8')).to.equal(once)
    } finally {fs.rmSync(root, {force: true, recursive: true})}
  })
})


describe('helper genesis lifecycle facts', () => {
  it('records that a helper-funded chain moves its P2PKH sequencer seed onto the sequencing 2-of-2', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-init-lifecycle-'))
    try {
      fs.writeFileSync(path.join(root, 'doge-config.toml'), toml.stringify({defaults: {keep: 'fixture'}, network: 'regtest'}))
      const command = Object.create(BridgeInitCommand.prototype)
      command.jsonCtx = {info() {}}
      command.updateDogeConfigBlockHeight(root, 10, 20)
      const config = toml.parse(fs.readFileSync(path.join(root, 'doge-config.toml'), 'utf8')) as any
      expect(config.defaults).to.deep.include({freshGenesisInit: true, keep: 'fixture', migrateSequencerTwoOfTwo: true})
    } finally {
      fs.rmSync(root, {force: true, recursive: true})
    }
  })
})

describe('Core bridge info network synchronization', () => {
  for (const nested of [true, false]) {
    it(`preserves Core mainnet spelling in ${nested ? 'profiled' : 'flat'} bridge info`, () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-info-network-'))
      try {
        const file = path.join(root, 'GenerateBridgeInfo.toml')
        fs.writeFileSync(file, `${nested ? '[default]\n' : ''}network = "dogecoin"\ntimelock = 6681548\n`)
        const command = Object.create(BridgeInitCommand.prototype)
        command.jsonCtx = {info() {}}
        command.updateGenerateBridgeInfoNetwork(file, 'mainnet', true)
        const config = toml.parse(fs.readFileSync(file, 'utf8'))
        expect(nested ? config.default : config).to.deep.equal({network: 'dogecoin', timelock: 6_681_548})
      } finally {fs.rmSync(root, {force: true, recursive: true})}
    })
  }
})
