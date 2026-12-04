import {expect} from 'chai'
import * as yaml from 'js-yaml'
import {execFile} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {promisify} from 'node:util'

import {openingCustodyFixture} from '../../helpers/opening-bridge-custody.js'

const execute = promisify(execFile)
const cli = path.resolve('bin/run.js')

describe('setup order configuration regressions', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-order-regression-'))
    fs.mkdirSync(path.join(root, '.data'))
    fs.mkdirSync(path.join(root, 'values'))
    fs.writeFileSync(path.join(root, 'Makefile'), '# isolated configuration test\n')
    fs.writeFileSync(path.join(root, 'config.toml'), `
[general]
L1_RPC_ENDPOINT = "http://l1-interface:8545"
L2_RPC_ENDPOINT = "http://l2-rpc:8545"
[contracts]
L2_BRIDGE_FEE_RECIPIENT_ADDR = "0x1111111111111111111111111111111111111111"
[contracts.overrides]
L2_TX_FEE_VAULT = "0x5300000000000000000000000000000000000005"
`)
    fs.writeFileSync(path.join(root, '.data/doge-config.toml'), `
network = "testnet"
[wallet]
path = ".data/wallet.json"
[dogecoinClusterRpc]
username = "fixture"
password = "fixture"
`)
    // Synthetic Bridge transaction fixture: tests configuration consumers only.
    fs.writeFileSync(path.join(root, '.data/output-withdrawal-processor.toml'), `
bridge_address = "fixture"
genesis_sequencer_txid = "f5eedbcaed2b12685bfc046c04ae7827e47ba6b75cb09342a5ec062ee4c4997f"
genesis_sequencer_vout = 0
genesis_sequencer_tx_hex = "01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff00ffffffff0101000000000000000000000000"
network_str = "testnet"
opening_bridge_custody = [{ tx_hex = "${openingCustodyFixture('51').tx_hex}", vout = 0 }]
`)
    fs.writeFileSync(path.join(root, '.data/bridge.json'), JSON.stringify({redeem_script_hex: '51'}))
    fs.writeFileSync(path.join(root, '.data/output-test-data.json'), JSON.stringify({fee_wallet_address: 'fixture', sequencer_address: 'fixture'}))
  })
  afterEach(() => fs.rmSync(root, {force: true, recursive: true}))

  // The fixture seed is not a 2-of-2, so only a recorded migration puts the chain on it.
  for (const declared of ['none', 'doge-config', 'deployed-wp-config'] as const) {
    it(`selects the CubeSigner request contract from the sequencing output (migration: ${declared})`, async () => {
      const contract = 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain'
      const file = path.join(root, 'values/cubesigner-signer-production.yaml')
      fs.writeFileSync(file, yaml.dump({env: [{name: 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT', value: `${contract}-v3`}]}))
      if (declared === 'doge-config') fs.appendFileSync(path.join(root, '.data/doge-config.toml'), '[defaults]\nmigrateSequencerTwoOfTwo = true\n')
      if (declared === 'deployed-wp-config') {
        fs.mkdirSync(path.join(root, 'withdrawal-processor'))
        fs.writeFileSync(path.join(root, 'withdrawal-processor/WithdrawalProcessor.toml'), 'migrate_sequencer_two_of_two = true\n')
      }

      await execute(process.execPath, [cli, 'setup', 'prep-charts', '-N', '--json'], {cwd: root})
      const values = yaml.load(fs.readFileSync(file, 'utf8')) as {env: Array<{name: string; value?: string}>}
      expect(values.env.find(entry => entry.name.endsWith('REQUEST_CONTRACT'))?.value)
        .to.equal(declared === 'none' ? `${contract}-v3` : `${contract}-sequencing-consent-v5`)
    })
  }

  for (const retired of [false, true]) {
    it(`prepares current metrics values and removes retired rollup settings (legacy input: ${retired})`, async () => {
      const file = path.join(root, 'values/metrics-exporter-production.yaml')
      fs.writeFileSync(file, yaml.dump({metricsConfig: {
        dogecoin: {url: 'old'}, dogeos: {url: 'old'}, l1Network: {url: 'old'},
        ...(retired ? {rollup: {url: 'http://retired-rollup'}} : {}),
      }}))
      await execute(process.execPath, [cli, 'setup', 'prep-charts', '-N', '--json'], {cwd: root})
      const values = yaml.load(fs.readFileSync(file, 'utf8')) as {metricsConfig: Record<string, Record<string, string>>}
      expect(values.metricsConfig).not.to.have.property('rollup')
      expect(values.metricsConfig.dogeos.url).to.equal('http://l2-rpc:8545')
      expect(values.metricsConfig.dogeos.L2_TX_FEE_VAULT_ADDR).to.equal('0x5300000000000000000000000000000000000005')
      expect(values.metricsConfig.l1Network.url).to.equal('http://l1-interface:8545')
    })
  }

  const secretDestination = (name: string) => ({[name]: {data: [{remoteRef: {key: `dogeos/${name}`, property: 'FIXTURE'}, secretKey: 'FIXTURE'}]}})
  const prepare = () => execute(process.execPath, [cli, 'setup', 'prep-charts', '-N', '--json'], {cwd: root})

  it('refuses a live fee oracle without spike caps or hold, including a write mode set in the env list', async () => {
    fs.appendFileSync(path.join(root, '.data/doge-config.toml'), `
[accounts]
L2_GAS_ORACLE_SENDER_ADDR = "0x3333333333333333333333333333333333333333"
[signers.l2GasOracleSender]
backend = "local"
`)
    const file = path.join(root, 'values/fee-oracle-production.yaml')
    const policy = 'DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__'
    const write = (data: Record<string, string>, env: Array<{name: string; value: string}> = []) => fs.writeFileSync(file, yaml.dump({
      configMaps: {env: {data}}, env, externalSecrets: secretDestination('fee-oracle-secret-env'),
    }))
    const refusal = async () => {
      // oclif wraps error text across ' ›' lines; join them back.
      try {await prepare()} catch (error) {return `${(error as {stdout?: string}).stdout ?? ''}${(error as {stderr?: string}).stderr ?? String(error)}`.replaceAll(/\n\s*›\s*/g, '')}
      return ''
    }

    write({DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE: 'live'})
    expect(await refusal()).to.include(`${policy}BASE_FEE_SPIKE_CAP_DOGEWEI_DEC is not set`).and.to.include(`${policy}FIRST_VALID_ORACLE_VALUES`)
    write({}, [{name: 'DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE', value: 'live'}])
    expect(await refusal()).to.include(`${policy}BASE_FEE_SPIKE_CAP_DOGEWEI_DEC is not set`)
    write({
      [`${policy}BASE_FEE_SPIKE_CAP_DOGEWEI_DEC`]: '100000000000000', [`${policy}BLOB_FEE_SPIKE_CAP_DOGEWEI_DEC`]: '6000000000000',
      [`${policy}FIRST_VALID_ORACLE_VALUES`]: 'hold', DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE: 'live',
    })
    expect(await refusal()).to.equal('')
  })

  it('migrates older cutover values from the retired state root to the endpoint block hash', async () => {
    const prefix = 'DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__'
    const hash = (digit: string) => `0x${digit.repeat(64)}`
    const file = path.join(root, 'values/eth-da-submitter-production.yaml')
    // Values written by an older CLI: every cutover key, with the retired STATE_ROOT.
    fs.writeFileSync(file, yaml.dump({configMaps: {env: {data: {
      [`${prefix}LAST_BATCH_HASH`]: hash('1'), [`${prefix}LAST_BATCH_INDEX`]: '4379', [`${prefix}NEXT_RELAYED_DEPOSIT_INDEX`]: '24922',
      [`${prefix}NEXT_WITHDRAW_INDEX`]: '13047', [`${prefix}RELAYED_DEPOSIT_QUEUE_HASH`]: hash('2'), [`${prefix}STATE_ROOT`]: hash('9'), [`${prefix}WITHDRAW_ROOT`]: hash('4'),
    }}}, externalSecrets: secretDestination('eth-da-submitter-secret-env')}))
    fs.appendFileSync(path.join(root, '.data/doge-config.toml'), `
[accounts]
L1_COMMIT_SENDER_ADDR = "0x2222222222222222222222222222222222222222"
[signers.l1CommitSender]
backend = "local"
[ethereumDa]
l2StartBlockNumber = 2898792
[ethereumDa.batch.cutover]
endpointBlockHash = "${hash('3')}"
lastBatchHash = "${hash('1')}"
lastBatchIndex = 4379
nextRelayedDepositIndex = 24922
nextWithdrawIndex = 13047
relayedDepositQueueHash = "${hash('2')}"
withdrawRoot = "${hash('4')}"
`)
    await prepare()
    const env = (yaml.load(fs.readFileSync(file, 'utf8')) as {configMaps: {env: {data: Record<string, string>}}}).configMaps.env.data
    expect(env[`${prefix}ENDPOINT_BLOCK_HASH`]).to.equal(hash('3'))
    expect(env).not.to.have.property(`${prefix}STATE_ROOT`)
  })

  it('explains the missing proof topology before kit export and writes no kit', async () => {
    try {
      await execute(process.execPath, [cli, 'setup', 'export-deployment-kit', '--json'], {cwd: root})
      expect.fail('Expected missing proof topology to fail')
    } catch (error) {
      const output = error as {stderr: string} & Error
      expect(output.stderr).to.include('No proof topology found')
      expect(output.stderr).not.to.include('Cannot read properties of undefined')
    }

    expect(fs.readdirSync(root).filter(name => name.startsWith('deployment-kit-'))).to.deep.equal([])
  })
})
