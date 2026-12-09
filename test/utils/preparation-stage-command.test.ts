import {expect} from 'chai'
import * as yaml from 'js-yaml'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sinon from 'sinon'

import type {PreparationState} from '../../src/utils/preparation-plan.js'

import {CliExitError, JsonOutputContext} from '../../src/utils/json-output.js'
import {reportPreparationStage} from '../../src/utils/preparation-stage-command.js'

describe('preparation stage command reporting', () => {
  let exitCode: typeof process.exitCode
  beforeEach(() => {exitCode = process.exitCode})
  afterEach(() => {sinon.restore(); process.exitCode = exitCode})

  for (const status of ['failed', 'recovery-required'] as const) {
    it(`reports ${status} as one JSON error while preserving the recovery checkpoint`, () => {
      const log = sinon.stub(console, 'log')
      const output = new JsonOutputContext('setup aws', true)
      const state: PreparationState = {currentStep: 'blockscout-db', files: {}, nextStage: 'aws', planId: 'test-plan', status, steps: {'blockscout-db': status, identities: 'completed'}, waiting: {message: 'Database preparation requires operator input'}}
      expect(() => reportPreparationStage(output, 'aws', 'deployment', state)).to.throw(CliExitError)
      expect(log.callCount).to.equal(1)
      const response = JSON.parse(log.firstCall.args[0])
      expect(response.success).to.equal(false)
      expect(response.error.context).to.include({currentStep: 'blockscout-db', nextCommand: 'scrollsdk setup aws', status})
      expect(response.error.context.completed).to.deep.equal(['identities'])
      expect(response.error.recoverable).to.equal(status === 'failed')
    })
  }

  it('keeps a completed stage successful and points to its successor', () => {
    const log = sinon.stub(console, 'log')
    reportPreparationStage(new JsonOutputContext('setup genesis', true), 'genesis', 'deployment', {files: {}, nextStage: 'bridge-funding', planId: 'test-plan', status: 'stage-complete', steps: {'genesis-local': 'completed'}})
    const response = JSON.parse(log.firstCall.args[0])
    expect(response.success).to.equal(true)
    expect(response.data.nextCommand).to.equal('scrollsdk setup bridge-funding')
    expect(process.exitCode).to.equal(0)
  })

  it('does not announce preparation completion while awaiting external inputs', () => {
    const output = new JsonOutputContext('setup bridge-funding', false)
    const info = sinon.stub(output, 'info')
    sinon.stub(output, 'success')
    reportPreparationStage(output, 'bridge-funding', 'deployment', {files: {}, planId: 'test-plan', status: 'waiting', steps: {}, waiting: {message: 'Funding required'}})
    expect(info.args.flat().join('\n')).not.to.include('Preparation complete')
    expect(process.exitCode).to.equal(2)
  })

  it('carries explicit credential deferral from render to the separate session stage', () => {
    const log = sinon.stub(console, 'log')
    reportPreparationStage(new JsonOutputContext('setup render', true), 'render', 'deployment', {files: {}, nextStage: 'signer-session', planId: 'test-plan', status: 'stage-complete', steps: {'render-final': 'completed'}}, true, true)
    const report = JSON.parse(log.firstCall.args[0]).data
    expect(report.nextCommand).equal('scrollsdk setup signer-session --defer-cubesigner')
    expect(report.activation.status).equal('pending')
    expect(report.activation.nextCommand).include('--kube-context')
  })

  it('resumes deferred credentials without adding a policy approval prerequisite', () => {
    const log = sinon.stub(console, 'log')
    reportPreparationStage(new JsonOutputContext('setup upload-secrets', true), 'upload-secrets', 'deployment', {deferred: ['cubesigner-session', 'cubesigner-secret-upload'], files: {}, planId: 'test-plan', status: 'stage-complete', steps: {'secret-upload': 'completed'}}, true, true)
    const report = JSON.parse(log.firstCall.args[0]).data
    expect(report.nextCommand).equal('scrollsdk setup signer-session')
    expect(report.deferred).deep.equal(['cubesigner-session', 'cubesigner-secret-upload'])
    expect(report.activation.status).equal('pending')
  })

  it('names the status-page apply step while scroll-monitor still lacks its Instatus bindings', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-status-page-'))
    try {
      fs.mkdirSync(path.join(directory, 'values'))
      const statusPage = {enabled: true, generated: {environment: 'devnet', version: 3}, instatus: {componentIds: {withdrawals: 'component-1'}, pageId: 'page-1'},
        publication: {components: {sequencing: {mode: 'observe'}, withdrawals: {mode: 'automatic'}}, heartbeat: {enabled: true}}}
      const write = () => fs.writeFileSync(path.join(directory, 'values/scroll-monitor-production.yaml'), yaml.dump({statusPage}))
      write()
      const state: PreparationState = {files: {}, planId: 'test-plan', status: 'prepared', steps: {'render-final': 'completed'}}
      const output = new JsonOutputContext('setup upload-secrets', false)
      const info = sinon.stub(output, 'info')
      const success = sinon.stub(output, 'success')
      reportPreparationStage(output, 'upload-secrets', directory, state)
      const report = success.firstCall.args[0] as {statusPage: {nextCommand: string; pending: string[]}}
      expect(report.statusPage.pending).to.deep.equal(['heartbeat', 'withdrawals'])
      expect(report.statusPage.nextCommand).to.equal(`scrollsdk monitoring status-page --deployment-dir '${directory}' --apply --create-webhook`)
      expect(info.args.flat().join('\n')).to.include(`Before make install-scroll-monitor, record the Instatus bindings for heartbeat, withdrawals: ${report.statusPage.nextCommand}`)

      Object.assign(statusPage.generated, {componentBindings: {withdrawals: {componentId: 'component-1', pageId: 'page-1'}}, heartbeatBoundPageId: 'page-1'})
      write()
      reportPreparationStage(output, 'upload-secrets', directory, state)
      expect(success.secondCall.args[0]).to.have.property('statusPage', undefined)
    } finally {
      fs.rmSync(directory, {force: true, recursive: true})
    }
  })

  describe('fee-oracle sender funding after render', () => {
    const sender = '0x00000000000000000000000000000000000000f1'
    let root: string
    const deployment = (monitor?: string) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-report-fee-oracle-'))
      fs.mkdirSync(path.join(root, '.data'))
      fs.mkdirSync(path.join(root, 'values'))
      fs.writeFileSync(path.join(root, '.data/doge-config.toml'), `[signers.l2GasOracleSender]\nbackend = "local"\n\n[accounts]\nL2_GAS_ORACLE_SENDER_ADDR = "${sender}"\n`)
      fs.writeFileSync(path.join(root, 'values/fee-oracle-production.yaml'), 'env: {}\n')
      if (monitor !== undefined) fs.writeFileSync(path.join(root, 'values/scroll-monitor-production.yaml'), monitor)
      return root
    }

    const report = (directory: string, steps: Record<string, string>) => {
      const log = sinon.stub(console, 'log')
      reportPreparationStage(new JsonOutputContext('setup render', true), 'render', directory, {files: {}, nextStage: 'signer-session', planId: 'test-plan', status: 'stage-complete', steps} as PreparationState)
      return JSON.parse(log.firstCall.args[0]).data
    }

    afterEach(() => fs.rmSync(root, {force: true, recursive: true}))

    it('names the sender and the monitor threshold once render-final completes', () => {
      const data = report(deployment('balanceMonitoring:\n  ethereum:\n    feeOracle:\n      minimumEth: 20\n'), {'render-final': 'completed'})
      expect(data.feeOracleFunding).to.include({address: sender, minimumBalance: 20})
      expect(data.feeOracleFunding.instruction).to.include(sender).and.include('more than 20 DOGE')
    })

    it('falls back to the default threshold without a monitor value', () => {
      expect(report(deployment(), {'render-final': 'completed'}).feeOracleFunding.minimumBalance).to.equal(5)
    })

    it('stays silent before render-final or without a fee-oracle release', () => {
      expect(report(deployment(), {'render-preliminary': 'completed'}).feeOracleFunding).to.equal(undefined)
      sinon.restore()
      fs.rmSync(path.join(root, 'values/fee-oracle-production.yaml'))
      expect(report(root, {'render-final': 'completed'}).feeOracleFunding).to.equal(undefined)
    })
  })
})
