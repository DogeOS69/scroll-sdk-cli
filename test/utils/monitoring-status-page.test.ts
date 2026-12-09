/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values fixtures. */
import {expect} from 'chai'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {pendingStatusPageBindings, reconcileMonitoringStatusPage} from '../../src/utils/monitoring-status-page.js'
import {COMPONENT_KEYS} from '../../src/utils/status-page-publication.js'
import {reconcileScrollMonitorStatusPage} from '../../src/utils/status-page-values.js'

// The SDK template's publication defaults: every component automatic, Alloy probes, no heartbeat.
const templatePublication = () => ({
  components: Object.fromEntries(COMPONENT_KEYS.map(key => [key, {mode: 'automatic', ...(['deposits', 'withdrawals'].includes(key) ? {affectedStatus: 'MAJOROUTAGE'} : {}), rule: {builtin: true}}])),
  heartbeat: {alertIds: [], enabled: false},
  incidents: {manageTemplates: true, notifySubscribers: false},
  probes: {mode: 'alloy'},
})
const status = (publication: any, generated: Record<string, unknown> = {}) => ({statusPage: {enabled: true, generated: {environment: 'devnet', version: 3, ...generated}, instatus: {componentIds: {'public-rpc': 'component-1'}, pageId: 'page-1'}, publication}})

// Provider state and policy belong to the deployment; the spec owns only intent.
describe('status-page spec intent', () => {
  it('preserves bindings and publication policy across repeated projections', () => {
    const values = {statusPage: {enabled: false, environment: '', generated: undefined, instatus: {componentIds: {'public-rpc': 'component-1'}, pageId: 'page-1'}, publication: {components: {'public-rpc': {mode: 'observe'}}}}}
    const original = structuredClone(values.statusPage)
    const config = {environment: 'testnet' as const, statusPage: {enabled: true}}
    expect(reconcileMonitoringStatusPage(values, config)).length(1)
    expect(values.statusPage.instatus).deep.eq(original.instatus)
    expect(values.statusPage.publication).deep.eq(original.publication)
    expect(reconcileMonitoringStatusPage(values, config)).deep.eq([])
  })

  it('lets spec bindings and deadlines win, keeping every value the spec does not set', () => {
    const values: Record<string, any> = {statusPage: {enabled: true, environment: '', instatus: {componentIds: {'public-rpc': 'kept', withdrawals: 'old'}, email: 'kept', pageId: 'old'}, publication: {health: {freshnessSeconds: 120}, incidents: 'kept'}}}
    const config = {environment: 'devnet' as const, statusPage: {enabled: true, health: {withdrawalDeadlineSeconds: 7200}, instatus: {componentIds: {withdrawals: 'new'}, pageId: 'new'}}}
    expect(reconcileMonitoringStatusPage(values, config)).length(1)
    expect(values.statusPage.instatus).deep.eq({componentIds: {'public-rpc': 'kept', withdrawals: 'new'}, email: 'kept', pageId: 'new'})
    expect(values.statusPage.publication).deep.eq({health: {freshnessSeconds: 120, withdrawalDeadlineSeconds: 7200}, incidents: 'kept'})
    expect(reconcileMonitoringStatusPage(values, config)).deep.eq([])
  })

  it('honors opt-out and leaves undeclared intent unchanged', () => {
    const values = {statusPage: {enabled: true, environment: 'mainnet'}}
    expect(reconcileMonitoringStatusPage(values)).deep.eq([])
    reconcileMonitoringStatusPage(values, {environment: 'testnet', statusPage: {enabled: false}})
    expect(values.statusPage).deep.eq({enabled: false, environment: 'testnet'})
  })

  it('rejects disabling or retargeting an existing publication without mutation', () => {
    const values = {statusPage: {enabled: true, environment: 'testnet', generated: {environment: 'testnet'}, instatus: {pageId: 'page-1'}}}
    const original = structuredClone(values)
    expect(() => reconcileMonitoringStatusPage(values, {environment: 'testnet', statusPage: {enabled: false}})).throw('before disabling')
    expect(() => reconcileMonitoringStatusPage(values, {environment: 'mainnet', statusPage: {enabled: true}})).throw('environment changed')
    expect(values).deep.eq(original)
  })

  describe('Alloy publication without a heartbeat', () => {
    let directory: string
    const generate = (values: any) => reconcileScrollMonitorStatusPage(values, {chainId: 221_122, environment: 'devnet', networkName: 'DogeOS', valuesDir: directory})
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'status-intent-'))
      const ingress = {main: {hosts: [{host: 'service.example', paths: [{path: '/'}]}]}}
      for (const name of ['frontends-production.yaml', 'l2-reth-rpc-public-production.yaml']) fs.writeFileSync(path.join(directory, name), yaml.dump({ingress}))
      fs.writeFileSync(path.join(directory, 'blockscout-production.yaml'), yaml.dump({'blockscout-stack': {frontend: {ingress: {hostname: 'explorer.example'}}}}))
    })
    afterEach(() => fs.rmSync(directory, {force: true, recursive: true}))

    it('projects observe so the default template renders, and reports the change once', () => {
      const values: any = {statusPage: {enabled: true, environment: '', publication: templatePublication()}}
      expect(() => generate(structuredClone({...values, statusPage: {...values.statusPage, environment: 'devnet'}}))).to.throw('heartbeat')
      const changes = reconcileMonitoringStatusPage(values, {environment: 'devnet', statusPage: {enabled: true}})
      expect(changes.map(change => change.key)).to.deep.equal(['statusPage intent', 'statusPage.publication.components'])
      for (const key of COMPONENT_KEYS) expect(values.statusPage.publication.components[key].mode).to.equal('observe')
      expect(values.statusPage.publication.components.deposits).to.deep.equal({affectedStatus: 'MAJOROUTAGE', mode: 'observe', rule: {builtin: true}})
      expect(() => generate(values)).not.to.throw()
      expect(pendingStatusPageBindings(values)).to.deep.equal([])
      expect(reconcileMonitoringStatusPage(values, {environment: 'devnet', statusPage: {enabled: true}})).to.deep.equal([])
    })

    it('keeps automatic publication when a heartbeat is configured or probes are external', () => {
      for (const publication of [{...templatePublication(), heartbeat: {alertIds: ['internal-alert'], enabled: true}}, {...templatePublication(), probes: {mode: 'external'}}]) {
        const values: any = {statusPage: {enabled: true, environment: 'devnet', publication}}
        const original = structuredClone(values)
        expect(reconcileMonitoringStatusPage(values, {environment: 'devnet', statusPage: {enabled: true}})).to.deep.equal([])
        expect(values).to.deep.equal(original)
      }
    })
  })

  describe('pending Instatus bindings', () => {

    it('names the heartbeat and each automatic component the chart would refuse', () => {
      const publication = {components: {'public-rpc': {mode: 'automatic'}, sequencing: {mode: 'observe'}}, heartbeat: {enabled: true}}
      expect(pendingStatusPageBindings(status(publication))).to.deep.equal(['heartbeat', 'public-rpc'])
      expect(pendingStatusPageBindings(status(publication, {componentBindings: {'public-rpc': {componentId: 'component-1', pageId: 'other-page'}}, heartbeatBoundPageId: 'page-1'}))).to.deep.equal(['public-rpc'])
      expect(pendingStatusPageBindings(status(publication, {componentBindings: {'public-rpc': {componentId: 'component-1', pageId: 'page-1'}}, heartbeatBoundPageId: 'page-1'}))).to.deep.equal([])
    })

    it('ignores disabled, legacy and observe-only configurations', () => {
      expect(pendingStatusPageBindings({})).to.deep.equal([])
      expect(pendingStatusPageBindings({statusPage: {enabled: false}})).to.deep.equal([])
      expect(pendingStatusPageBindings({statusPage: {enabled: true, generated: {version: 1}, publication: {components: {'public-rpc': {mode: 'automatic'}}}}})).to.deep.equal([])
      expect(pendingStatusPageBindings(status({components: {'public-rpc': {mode: 'observe'}}, heartbeat: {enabled: false}}))).to.deep.equal([])
    })
  })
})
