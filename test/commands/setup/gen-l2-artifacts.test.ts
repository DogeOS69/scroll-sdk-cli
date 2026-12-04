import {expect} from 'chai'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import sinon from 'sinon'

import SetupGenL2Artifacts, {applyRethGenesisSigner, resolveGenesisImageTag} from '../../../src/commands/setup/gen-l2-artifacts.js'
import {GENESIS_PREDEPLOYS} from '../../../src/constants/deployment.js'
import {CONTRACTS_DOCKER_DEFAULT_TAG, DOCKER_TAGS_URL} from '../../../src/constants/docker.js'
import {validateGenesisPredeploys} from '../../../src/utils/genesis-predeploys.js'

// L2MessageQueue runtime from the scroll-contracts dogeos-v0.3.0-rc.11 gen-configs image.
const messageQueueCode = fs.readFileSync(new URL('../../fixtures/l2-message-queue-rc11.hex', import.meta.url), 'utf8').trim()

function genesisOutput() {
  const alloc: Record<string, {code: string}> = Object.fromEntries([
    ...Object.values(GENESIS_PREDEPLOYS), '0x0000f90827f1c53a10cb7a02335b175320002935',
  ].map(address => [address, {code: '0x60006000'}]))
  alloc[GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE] = {code: messageQueueCode}
  // Every fork through TsukiV2 at 0, as the contracts rc.12 template writes.
  return {scrollConfig: {alloc, config: {chainId: 1, euclidV2Time: 0, feynmanTime: 0, galileoTime: 0, galileoV2Time: 0, tsukiTime: 0, tsukiV2Time: 0}}}
}

describe('gen-l2-artifacts explicit image selection', () => {
  afterEach(() => sinon.restore())

  it('uses the default only when no tag was supplied', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch')
    expect(await resolveGenesisImageTag()).to.equal('gen-configs-dogeos-v0.3.0-rc.12')
    expect(fetchStub.called).to.equal(false)
  })

  it('checks the exact release without depending on a paginated tag listing', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response('{}', {status: 200}))
    for (const supplied of ['v0.3.0-beta.3e', 'gen-configs-v0.3.0-beta.3e']) {
      expect(await resolveGenesisImageTag(supplied)).to.equal('gen-configs-v0.3.0-beta.3e')
    }

    expect(fetchStub.alwaysCalledWithExactly(`${DOCKER_TAGS_URL}/gen-configs-v0.3.0-beta.3e`)).to.equal(true)
    expect(await resolveGenesisImageTag('0.3.0')).to.equal('gen-configs-v0.3.0')
  })

  for (const status of [404, 429, 500]) {
    it(`rejects HTTP ${status} without silently substituting an older image`, async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response('{}', {status}))
      let error: unknown
      try {
        await resolveGenesisImageTag('v0.3.0-beta.3e')
      } catch (error_) {
        error = error_
      }

      expect(error).to.be.instanceOf(Error)
      expect((error as Error).message).to.include(`HTTP ${status}`)
      expect((error as Error).message).to.include('refusing to substitute')
      expect(fetchStub.calledOnce).to.equal(true)
    })
  }
})

describe('gen-l2-artifacts Reth genesis signer', () => {
  const address = '0x62154f72A4381dF73904667F20834aeD34e97dcB'
  const oldAddress = '0x6F129071C5395f7430415D1f66369A1779f2c791'

  it('replaces a stale legacy signer with Reth index 0, not the first array item', () => {
    const config = {sequencer: {L2GETH_SIGNER_ADDRESS: oldAddress}}
    const dogeConfig = {sequencerReth: {instances: [
      {index: 1, signer: {address: oldAddress}},
      {index: 0, signer: {address, kmsKeyId: 'do-not-copy', privateKey: 'do-not-copy'}},
    ]}}
    expect(applyRethGenesisSigner(config, dogeConfig)).to.equal(true)
    expect(config).to.deep.equal({sequencer: {L2GETH_SIGNER_ADDRESS: address}})
    expect(applyRethGenesisSigner(config, dogeConfig)).to.equal(false)
  })

  it('creates the contracts input for a fresh Reth deployment without a legacy keystore', () => {
    const config = {}
    expect(applyRethGenesisSigner(config, {sequencerReth: {instances: [{index: 0, signer: {address}}]}})).to.equal(true)
    expect(config).to.deep.equal({sequencer: {L2GETH_SIGNER_ADDRESS: address}})
  })

  it('leaves legacy deployments without Reth configuration unchanged', () => {
    const config = {sequencer: {L2GETH_SIGNER_ADDRESS: oldAddress}}
    expect(applyRethGenesisSigner(config, {})).to.equal(false)
    expect(config.sequencer.L2GETH_SIGNER_ADDRESS).to.equal(oldAddress)
  })

  for (const instances of [undefined, [], [{index: 1, signer: {address}}],
    [{index: 0, signer: {address: 'invalid'}}], [{index: 0}],
    [{index: 0, signer: {address}}, {index: 0, signer: {address}}]]) {
    it(`rejects malformed Reth configuration instead of retaining a stale signer: ${JSON.stringify(instances)}`, () => {
      const config = {sequencer: {L2GETH_SIGNER_ADDRESS: oldAddress}}
      expect(() => applyRethGenesisSigner(config, {sequencerReth: {instances}})).to.throw('refusing to use a stale legacy signer')
      expect(config.sequencer.L2GETH_SIGNER_ADDRESS).to.equal(oldAddress)
    })
  }
})


describe('gen-l2-artifacts integrated preflight', () => {
  let previousCwd: string
  let root: string
  const address = '0x62154f72A4381dF73904667F20834aeD34e97dcB'
  const accounts = `[accounts]\nOWNER_ADDR = "${address}"\n`

  beforeEach(() => {
    previousCwd = process.cwd()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-preflight-'))
    process.chdir(root)
    fs.writeFileSync('genesis.yaml', JSON.stringify(genesisOutput()))
  })
  afterEach(() => {
    sinon.restore()
    process.chdir(previousCwd)
    fs.rmSync(root, {force: true, recursive: true})
  })

  function command() {
    const cmd = Object.create(SetupGenL2Artifacts.prototype)
    cmd.parse = async () => ({flags: {'configs-dir': 'values', 'json': true,
      'l1-plonk-verifier-addr': 'obsolete-input', 'non-interactive': true}})
    for (const name of ['updateDeploymentSalt', 'updateL1FeeVaultAddr',
      'updateL2BridgeFeeRecipientAddr', 'updateBaseFeePerGas', 'processYamlFiles']) sinon.stub(cmd, name).resolves()
    sinon.stub(process.stdout, 'write').returns(true)
    sinon.stub(process.stderr, 'write').returns(true)
    return {cmd, docker: sinon.stub(cmd, 'runDockerCommand').resolves()}
  }

  it('keeps owner and Reth signer validation while ignoring the retired verifier flag', async () => {
    fs.writeFileSync('config.toml', accounts)
    fs.mkdirSync('.data')
    fs.writeFileSync('.data/doge-config.toml', `[[sequencerReth.instances]]\nindex = 0\n[sequencerReth.instances.signer]\naddress = "${address}"\n`)
    const {cmd, docker} = command()
    await cmd.run()
    expect(docker.calledOnceWithExactly(`gen-configs-${CONTRACTS_DOCKER_DEFAULT_TAG}`)).to.equal(true)
    const written = fs.readFileSync('config.toml', 'utf8')
    expect(written).to.include('L2GETH_SIGNER_ADDRESS')
    expect(written).not.to.include('L1_PLONK_VERIFIER_ADDR')
  })

  it('rejects freshly generated output without the gas oracle before copying or reporting success', async () => {
    fs.writeFileSync('config.toml', `${accounts}[sequencer]\nL2GETH_SIGNER_ADDRESS = "${address}"\n`)
    const output = genesisOutput()
    delete output.scrollConfig.alloc[GENESIS_PREDEPLOYS.L1_GAS_PRICE_ORACLE]
    fs.writeFileSync('genesis.yaml', JSON.stringify(output))
    const {cmd, docker} = command()
    let failure: unknown
    try { await cmd.run() } catch (error) { failure = error }
    expect(docker.calledOnce).to.equal(true)
    expect((failure as Error).message).to.include('L1_GAS_PRICE_ORACLE')
    expect(cmd.processYamlFiles.called).to.equal(false)
  })

  it('rejects freshly generated output with an rc.11 hardfork schedule before copying or reporting success', async () => {
    fs.writeFileSync('config.toml', `${accounts}[sequencer]\nL2GETH_SIGNER_ADDRESS = "${address}"\n`)
    const output = genesisOutput()
    delete (output.scrollConfig.config as Record<string, unknown>).tsukiV2Time
    fs.writeFileSync('genesis.yaml', JSON.stringify(output))
    const {cmd, docker} = command()
    let failure: unknown
    try { await cmd.run() } catch (error) { failure = error }
    expect(docker.calledOnce).to.equal(true)
    expect((failure as Error).message).to.include('unsupported hardfork schedule').and.to.include('tsukiV2Time')
    expect(cmd.processYamlFiles.called).to.equal(false)
  })

  it('accepts JSON-string scrollConfig and unprefixed allocation addresses', () => {
    const {alloc} = genesisOutput().scrollConfig
    const output = {alloc: Object.fromEntries(Object.entries(alloc).map(([key, value]) => [key.slice(2), value]))}
    fs.writeFileSync('genesis.yaml', JSON.stringify({scrollConfig: JSON.stringify(output)}))
    expect(() => validateGenesisPredeploys('genesis.yaml')).not.to.throw()
  })

  for (const code of [undefined, '0x', '0x00', '0x0', 'not-code']) {
    it(`rejects a missing or non-executable message queue (${code})`, () => {
      const output = genesisOutput()
      output.scrollConfig.alloc[GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE] = {code: code as string}
      fs.writeFileSync('genesis.yaml', JSON.stringify(output))
      expect(() => validateGenesisPredeploys('genesis.yaml')).to.throw('L2_MESSAGE_QUEUE')
    })
  }

  it('rejects a message queue other than the rc.11 hash-chain runtime', () => {
    for (const code of ['0x60006000', `${messageQueueCode.slice(0, -2)}00`]) {
      const output = genesisOutput()
      output.scrollConfig.alloc[GENESIS_PREDEPLOYS.L2_MESSAGE_QUEUE] = {code}
      fs.writeFileSync('genesis.yaml', JSON.stringify(output))
      expect(() => validateGenesisPredeploys('genesis.yaml')).to.throw('hash-chain withdrawal queue')
    }
  })

  it('does not disclose malformed configuration in parser errors', () => {
    fs.writeFileSync('genesis.yaml', 'scrollConfig: [private-input')
    expect(() => validateGenesisPredeploys('genesis.yaml')).to.throw('valid genesis alloc')
    expect(() => validateGenesisPredeploys('genesis.yaml')).not.to.throw('private-input')
  })

  for (const scenario of [
    {body: accounts, label: 'missing signer'},
    {body: `[sequencer]\nL2GETH_SIGNER_ADDRESS = "${address}"\n`, label: 'missing owner'},
  ]) {
    it(`rejects ${scenario.label} before running the generator`, async () => {
      fs.writeFileSync('config.toml', scenario.body)
      const {cmd, docker} = command()
      let failure: unknown
      try { await cmd.run() } catch (error) { failure = error }
      expect(failure).to.be.instanceOf(Error)
      expect(docker.called).to.equal(false)
    })
  }
})
