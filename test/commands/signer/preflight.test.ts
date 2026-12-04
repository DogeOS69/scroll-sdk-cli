import {expect} from 'chai'

import {assertProductionSignerV2Ready, notConfiguredRotationsMessage} from '../../../src/commands/signer/preflight.js'

const PUBLIC_KEY = `02${'11'.repeat(32)}`
const NETWORK = 'testnet'

function capability(capability: string, productionServing = true): Record<string, unknown> {
  return {
    capability,
    not_configured: false,
    production_block: productionServing ? null : `${capability}_policy_not_configured`,
    production_serving: productionServing,
  }
}

// The row Core reports for a rotation whose target allowlist is empty.
function notConfiguredRotation(capability: string): Record<string, unknown> {
  return {
    capability,
    not_configured: true,
    production_block: 'rotation_policy_not_configured',
    production_serving: false,
  }
}

// A rotation with targets that still cannot serve (no artifact origin). Core
// reports the same block reason as an empty allowlist, so only not_configured
// tells them apart.
function misconfiguredRotation(capability: string): Record<string, unknown> {
  return {
    capability,
    not_configured: false,
    production_block: 'rotation_policy_not_configured',
    production_serving: false,
  }
}

function reports(): {policy: Record<string, unknown>; ready: Record<string, unknown>} {
  const v2Capabilities = [
    capability('advance_l1'),
    capability('advance_l2'),
    capability('rotate_key'),
    capability('rotate_sequencer_signer'),
    capability('advance_l1_pre_tsuki_direct_sign', false),
  ]
  return {
    policy: {
      contract: 'attestation_evidence_v2',
      network: NETWORK,
      policy_mode: 'enforce',
      production_v2_ready: true,
      public_key: PUBLIC_KEY,
      v2_capabilities: v2Capabilities,
    },
    ready: {
      mode: 'enforce',
      production_v2_ready: true,
      v2_capabilities: v2Capabilities,
    },
  }
}

describe('signer preflight production V2 assertion', () => {
  it('accepts exactly the four serving production capabilities while ignoring recovery lanes', () => {
    const {policy, ready} = reports()
    expect(assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 200,
    })).to.deep.equal({notConfiguredRotations: []})
  })

  it('accepts rotations that report not_configured and returns them', () => {
    const {policy, ready} = reports()
    policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2'),
      notConfiguredRotation('rotate_key'),
      notConfiguredRotation('rotate_sequencer_signer'),
    ]
    expect(assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 200,
    })).to.deep.equal({notConfiguredRotations: ['rotate_key', 'rotate_sequencer_signer']})

    const mixed = reports()
    mixed.policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2'),
      capability('rotate_key'),
      notConfiguredRotation('rotate_sequencer_signer'),
    ]
    expect(assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy: mixed.policy,
      ready: mixed.ready,
      readyStatus: 200,
    })).to.deep.equal({notConfiguredRotations: ['rotate_sequencer_signer']})
  })

  it('rejects a configured rotation that does not serve', () => {
    const {policy, ready} = reports()
    policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2'),
      misconfiguredRotation('rotate_key'),
      notConfiguredRotation('rotate_sequencer_signer'),
    ]
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 200,
    })).to.throw('blocked: rotate_key=rotation_policy_not_configured')

    const legacy = reports()
    // A Core build without the not_configured field fails a non-serving rotation.
    const withoutField = capability('rotate_key', false)
    delete withoutField.not_configured
    legacy.policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2'),
      withoutField,
      capability('rotate_sequencer_signer'),
    ]
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy: legacy.policy,
      ready: legacy.ready,
      readyStatus: 200,
    })).to.throw('blocked: rotate_key=')
  })

  it('never accepts not_configured for advance capabilities', () => {
    const {policy, ready} = reports()
    policy.v2_capabilities = [
      capability('advance_l1'),
      {...notConfiguredRotation('advance_l2'), production_block: 'advance_l2_policy_not_configured'},
      notConfiguredRotation('rotate_key'),
      notConfiguredRotation('rotate_sequencer_signer'),
    ]
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 200,
    })).to.throw('blocked: advance_l2=advance_l2_policy_not_configured')
  })

  it('still requires the global production_v2_ready flag when rotations are not_configured', () => {
    const {policy, ready} = reports()
    policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2'),
      notConfiguredRotation('rotate_key'),
      notConfiguredRotation('rotate_sequencer_signer'),
    ]
    policy.production_v2_ready = false
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 200,
    })).to.throw('production V2 is not ready')
  })

  it('reports fail-closed readiness and the blocked capability', () => {
    const {policy, ready} = reports()
    ready.production_v2_ready = false
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy,
      ready,
      readyStatus: 503,
    })).to.throw('/ready returned HTTP 503')

    const blocked = reports()
    blocked.policy.v2_capabilities = [
      capability('advance_l1'),
      capability('advance_l2', false),
      capability('rotate_key'),
      capability('rotate_sequencer_signer'),
    ]
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy: blocked.policy,
      ready: blocked.ready,
      readyStatus: 200,
    })).to.throw('blocked: advance_l2=advance_l2_policy_not_configured')
  })

  it('rejects observe policy and identity mismatches', () => {
    const scaffold = reports()
    scaffold.policy.policy_mode = 'observe'
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy: scaffold.policy,
      ready: scaffold.ready,
      readyStatus: 200,
    })).to.throw('must both report enforce')

    const mismatch = reports()
    mismatch.policy.public_key = `03${'22'.repeat(32)}`
    expect(() => assertProductionSignerV2Ready({
      expectedNetwork: NETWORK,
      expectedPublicKey: PUBLIC_KEY,
      policy: mismatch.policy,
      ready: mismatch.ready,
      readyStatus: 200,
    })).to.throw('does not match /health')
  })

  it('mentions the RotateKey self-funding exception only when rotate_key is not configured', () => {
    expect(notConfiguredRotationsMessage(['rotate_key', 'rotate_sequencer_signer'])).to.include('rotate_key, rotate_sequencer_signer').and.to.include('self-funding')
    expect(notConfiguredRotationsMessage(['rotate_sequencer_signer'])).to.include('rotate_sequencer_signer').and.not.to.include('self-funding')
  })
})
