import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import PrepCharts, {
  applyConfigMapEnvValues,
  applyContractsDeploymentEnv,
  applyCubesignerPrepEnv,
  applyEthDaSubmitterInitialBatchSidecar,
  applyFeeOracleCurrentEnv,
  applyFrontendEnvFileValues,
  applyL2RethRpcPublicIngressPolicy,
  applyL2RethRpcRuntimeValues,
  applyRethBlobS3Url,
  applyRethNetworkId,
  applyTsoPublicEdgePaths,
  buildCubesignerPrepEnv,
  buildEthDaSubmitterPrepEnv,
  buildFeeOraclePrepEnv,
  buildFrontendExternalUrlUpdates,
  buildL1InterfaceBlobSourcePrepEnv,
  buildRethInitialTrustedPeers,
  buildTsoSigners,
  buildWithdrawalBlobSourcePrepEnv,
  ensureConfigMapFileMount,
  ensureCubesignerPolicyKeyBinding,
  ethDaCutoverEnvProblems,
  getEthereumDaS3PublicBaseUrl,
  getEthereumDaS3PublicBlobUrl,
  getL2RethRpcIngressConfigKey,
  getProductionChartName,
  isL2RethBlobS3Chart,
  mergeTsoSigners,
  migrateCubesignerPolicySdkVersion,
  migrateCubesignerRequestContract,
  reconcileGrafanaIngressHost,
  removeConfigMapEnvKeys,
  removeEnvArrayKeys,
  removeL2GethBlobS3ExtraParams,
  removeRetiredAttestationSignerValues,
  removeRetiredCubesignerInstanceValues,
  resolveRethP2PNetworkId,
  restoreRethExtraArgs,
  scrubEthDaSubmitterRetiredEnv,
  scrubFeeOracleLegacyValues,
  scrubL1InterfaceRetiredEnv,
  scrubWithdrawalLegacyProofEnv,
  shouldSkipL2ContractDeploymentBlockUpdate,
  snapshotRethExtraArgs,
  validateDogeConfigEthereumDaForPrep,
} from '../../../src/commands/setup/prep-charts.js'
import {canonicalDogecoinNetwork} from '../../../src/utils/dogecoin-network.js'
import {validateRotationExport} from '../../../src/utils/rotation-export.js'
import {mergeRotationSigners} from '../../../src/utils/rotation-operations.js'
import { ensureWithdrawalProofActivationSwitch } from '../../../src/utils/withdrawal-config.js'
import {restoreProcessEnv} from '../../helpers/process-env.js'

// The governance portal's mainnet rotation export golden: 3 current signers rotating to 4 targets,
// with the transport_mldsa_pubkey the portal does not export yet (dogeos-core #2018).
const ROTATION = validateRotationExport(JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/rotation-export/mainnet-example.json'), 'utf8')))
const rotationEntry = (signer: {public_key: string; transport_mldsa_pubkey?: string; transport_pubkey: string}) => ({delivery: 'pull', network: 'mainnet', publicKeyOverride: signer.public_key, roles: ['Attestation'], signatureMode: 'ecdsa', transportMldsaPubkey: signer.transport_mldsa_pubkey, transportPubkey: signer.transport_pubkey})
const importedOriginals = ROTATION.current.signers.map((signer, index) => ({id: `old-${index}`, publicKey: signer.public_key, transportMldsaPubkey: signer.transport_mldsa_pubkey!, transportPubkey: signer.transport_pubkey}))
const importedConfig = {attestationSigner: {activeSignerIds: importedOriginals.map(signer => signer.id), external: importedOriginals, mode: 'external' as const, threshold: 2}, network: 'mainnet' as const}

const VALID_PREP_CUTOVER = {
  endpointBlockHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
  lastBatchHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
  lastBatchIndex: 4379,
  nextRelayedDepositIndex: 24_922,
  nextWithdrawIndex: 13_047,
  relayedDepositQueueHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
  withdrawRoot: '0x4444444444444444444444444444444444444444444444444444444444444444',
}

describe('setup prep-charts contracts deployment environment', () => {
  it('migrates existing values to batches of 10 and the gas-check minimum, idempotently', () => {
    const data = {BATCH_SIZE: '100', ETH_GAS_PRICE: '420000000000', L2_RPC_ENDPOINT: 'http://l2-rpc:8545'}
    const values = {configMaps: {'contracts-deployment-env': {data}}}
    expect(applyContractsDeploymentEnv(values, '420000000000')).to.have.length(2)
    expect(data).to.deep.equal({BATCH_SIZE: '10', ETH_GAS_PRICE: '840000000000', L2_RPC_ENDPOINT: 'http://l2-rpc:8545'})
    expect(applyContractsDeploymentEnv(values, '420000000000')).to.deep.equal([])
  })

  it('adds the batch environment variable and follows a custom or zero fee floor', () => {
    const data: Record<string, string> = {}
    const values = {configMaps: {'contracts-deployment-env': {data}}}
    applyContractsDeploymentEnv(values, '123')
    expect(data).to.deep.equal({BATCH_SIZE: '10', ETH_GAS_PRICE: '246'})
    applyContractsDeploymentEnv(values, '0')
    expect(data).to.deep.equal({BATCH_SIZE: '10'})
  })
})

describe('setup prep-charts generated frontend config', () => {
  it('updates DeploymentSpec env-file values without serializing undefined', () => {
    const first = applyFrontendEnvFileValues(
      '# Frontend Configuration\nREACT_APP_ROLLUP = Old Name\nREACT_APP_ROLLUPSCAN_API_URI = https://old-rollup/api\nADMIN_SYSTEM_DASHBOARD_URI = https://old-admin\n',
      {
        REACT_APP_CONNECT_WALLET_PROJECT_ID: undefined,
        REACT_APP_DOGE_NETWORK: 'testnet',
        REACT_APP_ROLLUP: 'DogeOS Devnet',
      },
    )
    expect(first.changed).to.equal(true)
    expect(first.content).to.equal([
      '# Frontend Configuration',
      'REACT_APP_ROLLUP = DogeOS Devnet',
      'REACT_APP_DOGE_NETWORK = testnet',
      '',
    ].join('\n'))
    expect(first.content).not.to.include('undefined')

    expect(applyFrontendEnvFileValues(first.content, {
      REACT_APP_DOGE_NETWORK: 'testnet',
      REACT_APP_ROLLUP: 'DogeOS Devnet',
    })).to.deep.equal({changed: false, content: first.content})
  })

  it('removes a retired bridge API from existing frontend env payloads idempotently', () => {
    const result = applyFrontendEnvFileValues('REACT_APP_BRIDGE_API_URI = "https://retired.example/api"\nREACT_APP_ROLLUP = DogeOS\n', {})
    expect(result).to.deep.equal({changed: true, content: 'REACT_APP_ROLLUP = DogeOS\n'})
    expect(applyFrontendEnvFileValues(result.content, {})).to.deep.equal({changed: false, content: result.content})
  })

  it('projects every deployment-owned external URL', () => {
    const values: Record<string, string> = {
      'frontend.ADMIN_SYSTEM_DASHBOARD_URI': 'https://admin.testnet.example',
      'frontend.BRIDGE_API_URI': 'https://bridge.testnet.example/api',
      'frontend.EXTERNAL_EXPLORER_URI_ETH': 'https://sepolia.etherscan.io',
      'frontend.EXTERNAL_EXPLORER_URI_L1': '',
      'frontend.EXTERNAL_EXPLORER_URI_L2': 'https://explorer.testnet.example',
      'frontend.EXTERNAL_RPC_URI_L1': 'https://l1.example',
      'frontend.EXTERNAL_RPC_URI_L2': 'https://rpc.testnet.example',
      'frontend.GRAFANA_URI': 'https://grafana.testnet.example',
      'frontend.ROLLUPSCAN_API_URI': 'https://rollup.testnet.example/api',
    }

    expect(buildFrontendExternalUrlUpdates(key => values[key])).to.deep.equal({
      GRAFANA_URI: 'https://grafana.testnet.example',
      REACT_APP_EXTERNAL_EXPLORER_URI_ETH: 'https://sepolia.etherscan.io',
      REACT_APP_EXTERNAL_EXPLORER_URI_L1: '',
      REACT_APP_EXTERNAL_EXPLORER_URI_L2: 'https://explorer.testnet.example',
      REACT_APP_EXTERNAL_RPC_URI_L1: 'https://l1.example',
      REACT_APP_EXTERNAL_RPC_URI_L2: 'https://rpc.testnet.example',
    })
  })

  it('retains explicit Dogecoin URL overrides, including an empty explorer', () => {
    const values: Record<string, string> = {
      'frontend.DOGE_EXTERNAL_EXPLORER_URI_L1': '',
      'frontend.DOGE_EXTERNAL_RPC_URI_L1': 'https://dogecoin.example',
      'frontend.EXTERNAL_EXPLORER_URI_L1': 'https://other-explorer.example',
      'frontend.EXTERNAL_RPC_URI_L1': 'https://other-rpc.example',
    }
    const updates = buildFrontendExternalUrlUpdates(key => values[key])
    expect(updates.REACT_APP_EXTERNAL_EXPLORER_URI_L1).to.equal('')
    expect(updates.REACT_APP_EXTERNAL_RPC_URI_L1).to.equal('https://dogecoin.example')
  })
})

describe('setup prep-charts environment URL reconciliation', () => {
  it('updates Grafana TLS hosts even when the primary ingress host is already current', () => {
    const ingress = {
      hosts: ['grafana.testnet.example'],
      tls: [{hosts: ['grafana.devnet.example'], secretName: 'grafana-tls'}],
    }
    const changes = reconcileGrafanaIngressHost(ingress, 'grafana.testnet.example')
    expect(changes).to.deep.equal([{
      key: 'grafana.ingress.tls[0].hosts',
      newValue: '["grafana.testnet.example"]',
      oldValue: '["grafana.devnet.example"]',
    }])
    expect(ingress.tls[0].hosts).to.deep.equal(['grafana.testnet.example'])
  })


})

describe('setup prep-charts ConfigMap file mounts', () => {
  it('uses the ConfigMap key as subPath so the mount target remains a file', () => {
    const values: any = {}

    expect(ensureConfigMapFileMount(
      values,
      'protocol-context',
      '/app/protocol_context.json',
      'protocol-context-config',
    )).to.have.length(1)
    expect(values.persistence['protocol-context']).to.deep.equal({
      enabled: true,
      mountPath: '/app/protocol_context.json',
      name: 'protocol-context-config',
      readOnly: true,
      subPath: 'protocol_context.json',
      type: 'configMap',
    })
  })
})

describe('setup prep-charts Reth initial peer topology', () => {
  it('ignores archived root Geth keys and peer lists even when populated', () => {
    const harness: any = Object.create(PrepCharts.prototype)
    harness.configData = {sequencer: {L2_GETH_STATIC_PEERS: ['enode://old@old:30303'], L2GETH_NODEKEY: 'archived-key'}}
    harness.dogeConfig = {sequencerReth: {instances: [{enodeUrl: 'enode://reth@l2-reth-sequencer-0:30303', index: 0}]}}
    expect(harness.buildFreshRethTrustedPeers()).to.equal('enode://reth@l2-reth-sequencer-0:30303')
    harness.dogeConfig = {}
    expect(harness.buildFreshRethTrustedPeers()).to.equal('')
  })

  it('deduplicates and trims Reth trusted peers', () => {
    expect(buildRethInitialTrustedPeers([' enode://reth@peer:30303 ', '', ' ', 'enode://reth@peer:30303']))
      .to.equal('enode://reth@peer:30303')
  })
})

describe('setup prep-charts withdrawal proof config migration', () => {
  it('removes TOML-owned proof env and source-confirmed retired env', () => {
    const retired = [
      'DOGEOS_WITHDRAWAL_COORDINATOR_POLL_INTERVAL_SECS',
      'DOGEOS_WITHDRAWAL_PROVING_MODE',
      'DOGEOS_WITHDRAWAL_SCROLL_PROOF_INPUT_POLICY',
      'DOGEOS_WITHDRAWAL_PROOF_TASK_POLICY__SKIP_SCROLL_EXECUTION_PROOFS',
      'DOGEOS_WITHDRAWAL_PROOF_EXECUTION_WORKER__ENABLED',
      'DOGEOS_WITHDRAWAL_LOCAL_BRIDGE_PROOF_RUNTIME__ARTIFACT_STORE_ROOT',
      'DOGEOS_WITHDRAWAL_SCROLL_WORKER_API__ENABLED',
      'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__PROOF_MODE',
      'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__VERIFICATION_POLICY',
      'DOGEOS_WITHDRAWAL_PROOF_CONTROL_PLANE_GATE__VERIFIER_IMPORT_MODE',
      'DOGEOS_WITHDRAWAL_PROOF_ARTIFACT_TRANSPORT__KIND',
    ]
    const values: any = {
      env: [
        ...retired.map(name => ({ name, value: 'legacy' })),
        { name: 'DOGEOS_WITHDRAWAL_PROOF_SYSTEM__MODE', value: 'legacy' },
        { name: 'DOGEOS_WITHDRAWAL_PROOF_WORK_API__ENABLED', value: 'legacy' },
        { name: 'DOGEOS_WITHDRAWAL_CLEANUP_TIMEOUT_SECS', value: '3600' },
      ],
    }

    const changes = scrubWithdrawalLegacyProofEnv(values)
    ensureWithdrawalProofActivationSwitch(values)

    expect(changes.map(change => change.key)).to.have.members(retired.map(name => `env.${name}`))
    const env = Object.fromEntries(values.env.map((item: any) => [item.name, item.value]))
    expect(env.DOGEOS_WITHDRAWAL_CLEANUP_TIMEOUT_SECS).to.equal('3600')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_PROOF_SYSTEM__MODE')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_PROOF_SYSTEM__REQUIRE_SCROLL_EXECUTION')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_PROOF_SYSTEM__REQUIRE_BRIDGE_STATE')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_PROOF_WORK_API__ENABLED')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_PROOF_SYSTEM__DEV_DUMMY__SCROLL_INPUT')
    expect(values.withdrawalProof.enabled).to.equal(false)
    expect(values.withdrawalProof.mode).to.equal(undefined)
    expect(values.withdrawalProof.provingMode).to.equal(undefined)
  })
})

describe('setup prep-charts retired attestation-signer cleanup', () => {
  it('removes only the retired signer values files', () => {
    const valuesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-retired-signer-'))
    try {
      for (const file of [
        'attestation-signer-production.yaml',
        'attestation-signer-production-0.yaml',
        'attestation-signer-production-12.yaml',
        'withdrawal-processor-production.yaml',
      ]) fs.writeFileSync(path.join(valuesDir, file), 'enabled: true\n')

      expect(removeRetiredAttestationSignerValues(valuesDir)).to.deep.equal([
        'attestation-signer-production-0.yaml',
        'attestation-signer-production-12.yaml',
        'attestation-signer-production.yaml',
      ])
      expect(fs.readdirSync(valuesDir)).to.deep.equal(['withdrawal-processor-production.yaml'])
    } finally {
      fs.rmSync(valuesDir, { force: true, recursive: true })
    }
  })
})

describe('setup prep-charts retired CubeSigner instance cleanup', () => {
  it('removes numbered CubeSigner values and preserves the singleton values file', () => {
    const valuesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-retired-cubesigner-'))
    try {
      for (const file of [
        'cubesigner-signer-production.yaml',
        'cubesigner-signer-production-0.yaml',
        'cubesigner-signer-production-12.yaml',
        'withdrawal-processor-production.yaml',
      ]) fs.writeFileSync(path.join(valuesDir, file), 'enabled: true\n')

      expect(removeRetiredCubesignerInstanceValues(valuesDir)).to.deep.equal([
        'cubesigner-signer-production-0.yaml',
        'cubesigner-signer-production-12.yaml',
      ])
      expect(fs.readdirSync(valuesDir)).to.deep.equal([
        'cubesigner-signer-production.yaml',
        'withdrawal-processor-production.yaml',
      ])
    } finally {
      fs.rmSync(valuesDir, { force: true, recursive: true })
    }
  })
})

describe('setup prep-charts TSO public edge', () => {
  it('narrows an existing catch-all route to /health and /signer, keeping host, TLS and annotations', () => {
    const values: any = {ingress: {main: {
      annotations: {'alb.ingress.kubernetes.io/certificate-arn': 'arn:aws:acm:us-east-1:123456789012:certificate/x', 'nginx.ingress.kubernetes.io/proxy-body-size': '16m'},
      enabled: true,
      hosts: [{host: 'tso.example.com', paths: [{path: '/', pathType: 'Prefix'}]}],
      ingressClassName: 'alb',
      tls: [{hosts: ['tso.example.com'], secretName: 'tso-tls'}],
    }}}
    const before = structuredClone(values)
    const changes = applyTsoPublicEdgePaths(values)
    expect(changes.map(change => change.key)).to.deep.equal(['ingress.main.hosts[0].paths'])
    expect(values.ingress.main.hosts).to.deep.equal([{host: 'tso.example.com', paths: [{path: '/health', pathType: 'Exact'}, {path: '/signer', pathType: 'Prefix'}]}])
    expect({...values.ingress.main, hosts: undefined}).to.deep.equal({...before.ingress.main, hosts: undefined})
    expect(applyTsoPublicEdgePaths(values)).to.deep.equal([])
  })

  it('also narrows extra or exact legacy routes and leaves disabled ingresses alone', () => {
    const values: any = {ingress: {
      legacy: {enabled: false, hosts: [{host: 'old', paths: [{path: '/', pathType: 'Prefix'}]}]},
      main: {hosts: [{host: 'tso', paths: [{path: '/health', pathType: 'Exact'}, {path: '/propose', pathType: 'Exact'}]}]},
    }}
    applyTsoPublicEdgePaths(values)
    expect(values.ingress.main.hosts[0].paths.map((entry: {path: string}) => entry.path)).to.deep.equal(['/health', '/signer'])
    expect(values.ingress.legacy.hosts[0].paths).to.deep.equal([{path: '/', pathType: 'Prefix'}])
  })
})

describe('setup prep-charts external attestation signer routing', () => {
  it('registers every imported external signer as a pinned pull signer beside the pushed CubeSigner', () => {
    expect(buildTsoSigners({
      attestationSigner: {
        activeSignerIds: ['partner-a'],
        external: [
          {id: 'partner-a', publicKey: `02${'22'.repeat(32)}`, transportMldsaPubkey: 'a3'.repeat(1952), transportPubkey: `03${'33'.repeat(32)}`},
          // Imported but not yet active (e.g. an upcoming rotation key) is still registered.
          {id: 'partner-b', publicKey: `02${'44'.repeat(32)}`, transportMldsaPubkey: 'a5'.repeat(1952), transportPubkey: `03${'55'.repeat(32)}`},
        ],
        mode: 'external',
        threshold: 1,
      },
      cubesigner: { roles: [
        {
          keys: [{
            key_id: 'Key#tee',
            key_type: 'Secp256k1',
            material_id: 'material-0',
            public_key: 'uncompressed-key',
            public_key_compressed: `02${'11'.repeat(32)}`,
            purpose: 'BridgeCorrectness',
          }],
          name: 'tee-0',
          role_id: 'role-0',
        },
      ] },
      network: 'testnet',
    })).to.deep.equal([
      {
        delivery: 'push',
        network: 'testnet',
        publicKeyOverride: `02${'11'.repeat(32)}`,
        roles: ['Correctness'],
        signatureMode: 'ecdsa',
        uri: 'http://cubesigner-signer:3000',
      },
      {delivery: 'pull', network: 'testnet', publicKeyOverride: `02${'22'.repeat(32)}`, roles: ['Attestation'], signatureMode: 'ecdsa', transportMldsaPubkey: 'a3'.repeat(1952), transportPubkey: `03${'33'.repeat(32)}`},
      {delivery: 'pull', network: 'testnet', publicKeyOverride: `02${'44'.repeat(32)}`, roles: ['Attestation'], signatureMode: 'ecdsa', transportMldsaPubkey: 'a5'.repeat(1952), transportPubkey: `03${'55'.repeat(32)}`},
    ])
  })

  it('writes the WP network name for mainnet signers (canonical mainnet)', () => {
    const signers = buildTsoSigners({
      attestationSigner: {
        activeSignerIds: ['partner-a'],
        external: [{id: 'partner-a', publicKey: `02${'22'.repeat(32)}`, transportMldsaPubkey: 'a3'.repeat(1952), transportPubkey: `03${'33'.repeat(32)}`}],
        mode: 'external',
        threshold: 1,
      },
      cubesigner: {roles: [{
        keys: [{
          key_id: 'Key#tee',
          key_type: 'Secp256k1',
          material_id: 'material-0',
          public_key: 'uncompressed-key',
          public_key_compressed: `02${'11'.repeat(32)}`,
          purpose: 'BridgeCorrectness',
        }],
        name: 'tee-0',
        role_id: 'role-0',
      }]},
      network: 'mainnet',
    })
    expect(signers.map(signer => signer.network)).to.deep.equal(['mainnet', 'mainnet'])
  })

  it('passes testnet and regtest through unchanged', () => {
    expect(canonicalDogecoinNetwork('testnet')).to.equal('testnet')
    expect(canonicalDogecoinNetwork('regtest')).to.equal('regtest')
    expect(canonicalDogecoinNetwork('mainnet')).to.equal('mainnet')
  })

  it('keeps registered attestation signers instead of rebuilding them from imported descriptors', () => {
    const tee = {delivery: 'push' as const, network: 'mainnet', publicKeyOverride: `02${'11'.repeat(32)}`, roles: ['Correctness' as const], signatureMode: 'ecdsa' as const, uri: 'http://cubesigner-signer:3000'}
    const pull = (pub: string, transport: string, network = 'mainnet', mldsa = transport.slice(2, 4).repeat(1952)) => ({delivery: 'pull' as const, network, publicKeyOverride: pub, roles: ['Attestation' as const], signatureMode: 'ecdsa' as const, transportMldsaPubkey: mldsa, transportPubkey: transport})
    const registeredByRotation = pull(`02${'66'.repeat(32)}`, `03${'77'.repeat(32)}`)
    const imported = pull(`02${'22'.repeat(32)}`, `03${'33'.repeat(32)}`)
    const staleTee = {...tee, publicKeyOverride: `02${'99'.repeat(32)}`}
    // Rebuild a stale CubeSigner entry and preserve rotation keys while normalizing legacy aliases.
    expect(mergeTsoSigners([staleTee, pull(imported.publicKeyOverride, imported.transportPubkey, 'dogecoin'), {...registeredByRotation, network: 'dogecoin'}], [tee, imported]))
      .to.deep.equal([tee, imported, registeredByRotation])
    expect(mergeTsoSigners([], [tee, imported])).to.deep.equal([tee, imported])
    // Once WP values hold attestation entries they are the registry: imported descriptors are not consulted.
    const registered = pull(imported.publicKeyOverride, `03${'88'.repeat(32)}`)
    expect(mergeTsoSigners([registered], [tee, imported])).to.deep.equal([tee, registered])
  })

  it('never changes the transport keys of a registered entry, with or without an ML-DSA key', () => {
    const tee = {delivery: 'push' as const, network: 'mainnet', publicKeyOverride: `02${'11'.repeat(32)}`, roles: ['Correctness' as const], signatureMode: 'ecdsa' as const, uri: 'http://cubesigner-signer:3000'}
    const reimported = {delivery: 'pull' as const, network: 'mainnet', publicKeyOverride: `02${'22'.repeat(32)}`, roles: ['Attestation' as const], signatureMode: 'ecdsa' as const, transportMldsaPubkey: 'a4'.repeat(1952), transportPubkey: `03${'44'.repeat(32)}`}
    const legacy = {delivery: 'pull', network: 'dogecoin', publicKeyOverride: `02${'22'.repeat(32)}`.toUpperCase(), roles: ['Attestation'], signatureMode: 'ecdsa', transportPubkey: `03${'33'.repeat(32)}`}
    const orphan = {...legacy, network: 'mainnet', publicKeyOverride: `02${'66'.repeat(32)}`}
    expect(mergeTsoSigners([legacy, orphan], [tee, reimported])).to.deep.equal([tee, {...legacy, network: 'mainnet'}, orphan])
    // doge-config can be older than the WP values; it must not bring an old transport key back.
    const stale = {...reimported, transportMldsaPubkey: undefined, transportPubkey: `03${'55'.repeat(32)}`}
    expect(mergeTsoSigners([reimported], [tee, stale as any])).to.deep.equal([tee, reimported])
  })

  it('seeds attestation entries from the imported signers on initial onboarding only', () => {
    const tee = {delivery: 'push' as const, network: 'mainnet', publicKeyOverride: `02${'11'.repeat(32)}`, roles: ['Correctness' as const], signatureMode: 'ecdsa' as const, uri: 'http://cubesigner-signer:3000'}
    const built = buildTsoSigners(importedConfig)
    // No WP array yet, or one holding only a stale Correctness entry: seed every imported signer.
    expect(mergeTsoSigners([], [tee, ...built])).to.deep.equal([tee, ...ROTATION.current.signers.map(signer => rotationEntry(signer))])
    expect(mergeTsoSigners([{...tee, publicKeyOverride: `02${'99'.repeat(32)}`}], [tee, ...built])).to.deep.equal([tee, ...ROTATION.current.signers.map(signer => rotationEntry(signer))])
  })

  it('does not re-add retired signers after rotate and retire', () => {
    const tee = {delivery: 'push' as const, network: 'mainnet', publicKeyOverride: `02${'11'.repeat(32)}`, roles: ['Correctness' as const], signatureMode: 'ecdsa' as const, uri: 'http://cubesigner-signer:3000'}
    // dogeConfig keeps the 3 originally imported signers; the rotation commands never update it.
    const prep = (wp: unknown[]) => mergeTsoSigners(wp, [tee, ...buildTsoSigners(importedConfig)])
    const onboarded = prep([])
    // Rotate: registration adds the 4 target signers; prep-charts keeps all 7.
    const rotated = mergeRotationSigners(onboarded, ROTATION).signers
    expect(prep(rotated)).to.deep.equal(rotated)
    // Retire: the operator removes the 3 old keys from the WP values.
    const target = ROTATION.target.signers.map(signer => rotationEntry(signer))
    const retired = rotated.filter(entry => !ROTATION.current.signers.some(signer => signer.public_key === entry.publicKeyOverride))
    expect(retired).to.deep.equal([tee, ...target])
    // The next prep-charts keeps exactly the 4 target entries.
    expect(prep(retired)).to.deep.equal([tee, ...target])
  })

  it('rejects a stale multi-role CubeSigner configuration', () => {
    expect(() => buildTsoSigners({
      cubesigner: {roles: [
        {keys: [], name: 'tee-0', role_id: 'role-0'},
        {keys: [], name: 'tee-1', role_id: 'role-1'},
      ]},
      network: 'testnet',
    })).to.throw('exactly one TEE role and one in-cluster deployment')
  })
})

describe('setup prep-charts CubeSigner production config', () => {
  it('projects network and policy evidence while restoring the canonical policy mode', () => {
    const env = buildCubesignerPrepEnv({
      cubesigner: {
        productionPolicy: {
          policyArtifactDigest: `sha256:${'aa'.repeat(32)}`,
          policyIdentifier: 'dogeos_bridge/v1',
          programIdentityDigest: `sha256:${'cc'.repeat(32)}`,
          proofResolverAuthority: 'https://proof-policy.example.com',
          verifierIdentityDigest: `sha256:${'bb'.repeat(32)}`,
        },
        roles: [],
      },
      network: 'testnet',
    })

    expect(env).to.include({
      DOGEOS_CUBESIGNER_SIGNER_NETWORK: 'testnet',
      DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_IDENTIFIER: 'dogeos_bridge/v1',
      DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_PROOF_RESOLVER_AUTHORITY:
        'https://proof-policy.example.com',
      DOGEOS_CUBESIGNER_SIGNER_TSO_URL: 'http://tso-service:3000',
      NETWORK: 'testnet',
    })
    expect(env).not.to.have.property('DOGEOS_CUBESIGNER_SIGNER_MAX_PSBT_BASE64_LEN')
    expect(env).to.have.property('DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE', 'production_verifier_key_policy')
    expect(env).not.to.have.property('DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT')
    expect(env).not.to.have.property('DOGEOS_CUBESIGNER_SIGNER_PROTOCOL_CONTEXT_JSON')
    expect(env).not.to.have.property('DOGEOS_CUBESIGNER_SIGNER_SIGNATURE_MODE')
  })

  it('upserts scalar config and binds policy evidence to the CS key Secret', () => {
    const values: any = {
      env: [
        {name: 'KEEP_ME', value: 'yes'},
        {name: 'DOGEOS_CUBESIGNER_SIGNER_BRIDGE_NAMESPACE_ID', value: ''},
        {name: 'DOGEOS_CUBESIGNER_SIGNER_MAX_PSBT_BASE64_LEN', value: '130048'},
      ],
    }
    const changes = [
      ...applyCubesignerPrepEnv(values, buildCubesignerPrepEnv({
        cubesigner: {roles: []},
        network: 'testnet',
      })),
      ...ensureCubesignerPolicyKeyBinding(values),
    ]
    const env = Object.fromEntries(values.env.map((item: any) => [item.name, item]))

    expect(changes.map(change => change.key)).to.include('env.DOGEOS_CUBESIGNER_SIGNER_NETWORK')
    expect(env.KEEP_ME.value).to.equal('yes')
    expect(env.DOGEOS_CUBESIGNER_SIGNER_MAX_PSBT_BASE64_LEN.value).to.equal('130048')
    expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_KEY_IDENTIFIER.valueFrom)
      .to.deep.equal({
        secretKeyRef: {
          key: 'DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID',
          name: 'cubesigner-signer-env',
        },
      })
  })

  it('migrates only the retired CubeSigner request contract', () => {
    const values: any = {
      env: [
        {
          name: 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT',
          value: 'dogeos-cubesigner-psbt-no-metadata-sign-all-scripts-false-unprefixed-hex-v1',
        },
        {name: 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE', value: 'operator-owned'},
      ],
    }

    expect(migrateCubesignerRequestContract(values)).to.deep.equal([{
      key: 'env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT',
      newValue: 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-v3',
      oldValue: 'dogeos-cubesigner-psbt-no-metadata-sign-all-scripts-false-unprefixed-hex-v1',
    }])
    expect(values.env[1].value).to.equal('operator-owned')

    values.env[0].value = 'dogeos-cubesigner-compact-psbt-no-metadata-sign-all-scripts-false-unprefixed-hex-v1'
    expect(migrateCubesignerRequestContract(values)).to.have.length(1)
    expect(values.env[0].value)
      .to.equal('dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-v3')

    values.env[0].value = 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-v2'
    expect(migrateCubesignerRequestContract(values)).to.have.length(1)
    expect(values.env[0].value)
      .to.equal('dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-v3')
  })

  it('selects the sequencing-consent contract for a chain on the sequencing 2-of-2 and leaves unknown labels alone', () => {
    const v3 = 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-v3'
    const v5 = 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-sequencing-consent-v5'
    const values = {env: [{name: 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT', value: v3}]}

    expect(migrateCubesignerRequestContract(values)).to.deep.equal([])
    expect(migrateCubesignerRequestContract(values, true)).to.deep.equal([{
      key: 'env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT', newValue: v5, oldValue: v3,
    }])
    expect(migrateCubesignerRequestContract(values, true)).to.deep.equal([])
    // A chain that keeps its P2PKH sequencing output must not run the consent contract.
    expect(migrateCubesignerRequestContract(values, false)).to.have.length(1)
    expect(values.env[0].value).to.equal(v3)

    values.env[0].value = 'dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-v2'
    expect(migrateCubesignerRequestContract(values, true)).to.have.length(1)
    expect(values.env[0].value).to.equal(v5)

    values.env[0].value = 'operator-reviewed-future-contract'
    expect(migrateCubesignerRequestContract(values, true)).to.deep.equal([])
    expect(values.env[0].value).to.equal('operator-reviewed-future-contract')
  })

  it('migrates only the known pre-beta.2 CubeSigner SDK evidence', () => {
    const values: any = {
      env: [{
        name: 'DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_SDK_VERSION',
        value: '0.4.152-0',
      }],
    }

    expect(migrateCubesignerPolicySdkVersion(values)).to.deep.equal([{
      key: 'env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_SDK_VERSION',
      newValue: '0.4.281',
      oldValue: '0.4.152-0',
    }])
    expect(values.env[0].value).to.equal('0.4.281')

    values.env[0].value = 'operator-owned'
    expect(migrateCubesignerPolicySdkVersion(values)).to.deep.equal([])
    expect(values.env[0].value).to.equal('operator-owned')
  })

})

describe('setup prep-charts L2 contract deployment block updates', () => {
  it('does not skip L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK by default', () => {
    expect(
      shouldSkipL2ContractDeploymentBlockUpdate(
        'l2-rpc',
        'L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK',
        false
      )
    ).to.equal(false)
  })

  it('skips L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK for L2 charts when requested', () => {
    for (const chartName of ['l2-rpc', 'l2-bootnode', 'l2-sequencer']) {
      expect(
        shouldSkipL2ContractDeploymentBlockUpdate(
          chartName,
          'L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK',
          true
        )
      ).to.equal(true)
    }
  })

  it('does not skip other keys or non-L2 charts', () => {
    expect(
      shouldSkipL2ContractDeploymentBlockUpdate(
        'l2-rpc',
        'L2GETH_PEER_LIST',
        true
      )
    ).to.equal(false)

    expect(
      shouldSkipL2ContractDeploymentBlockUpdate(
        'l1-interface',
        'L2GETH_L1_CONTRACT_DEPLOYMENT_BLOCK',
        true
      )
    ).to.equal(false)
  })
})

describe('setup prep-charts fee-oracle updates', () => {
  it('scrubs legacy Dogecoin/Celestia fee-oracle config and writes current Ethereum DA env', () => {
    const values: any = {
      configMaps: {
        env: {
          data: {
            DOGEOS_FEE_ORACLE__ETHEREUM_DA__CONTRACT_WRITE_MODE: 'live',
            DOGEOS_FEE_ORACLE_CELESTIA__ENABLED: 'false',
            DOGEOS_FEE_ORACLE_DOGECOIN__NETWORK_STR: 'testnet',
            DOGEOS_FEE_ORACLE_DOGECOIN__RPC_URL: 'http://dogecoin:44555',
            DOGEOS_FEE_ORACLE_PRICE_ORACLE__UPDATE_ON_EACH_CYCLE: 'true',
            DOGEOS_FEE_ORACLE_THRESHOLDS__DEFAULT_DOGECOIN_FEE: '1000000',
          },
        },
      },
      env: [
        { name: 'RUST_LOG', value: 'info' },
        { name: 'FEE_ORACLE_DOGE_RPC_URL', value: 'http://dogecoin:44555' },
      ],
      envFrom: [
        { secretRef: { name: 'fee-oracle-secret-env' } },
        { configMapRef: { name: 'fee-oracle-env' } },
      ],
      externalSecrets: {
        'fee-oracle-secret-env': {
          provider: 'aws',
        },
      },
    }

    const currentEnv = buildFeeOraclePrepEnv({
      ethereumDaRpcUrl: 'https://eth.example',
      gasOracleContract: '0x5300000000000000000000000000000000000002',
      l2ChainId: 6_281_971,
      l2RpcUrl: 'http://l2-rpc:8545',
    })

    const changes = [
      ...scrubFeeOracleLegacyValues(values),
      ...applyFeeOracleCurrentEnv(values, currentEnv),
    ]

    expect(changes.map(change => change.key)).to.include('configMaps.env.data.DOGEOS_FEE_ORACLE_DOGECOIN__RPC_URL')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_DOGECOIN__RPC_URL')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_CELESTIA__ENABLED')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE__ETHEREUM_DA__CONTRACT_WRITE_MODE')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_THRESHOLDS__DEFAULT_DOGECOIN_FEE')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_PRICE_ORACLE__UPDATE_ON_EACH_CYCLE')
    expect(values.configMaps.env.data.DOGEOS_FEE_ORACLE_ETHEREUM_DA__ETH_RPC_URL).to.equal('https://eth.example')
    expect(values.configMaps.env.data.DOGEOS_FEE_ORACLE_L2__CHAIN_ID).to.equal('6281971')
    expect(values.configMaps.env.data.DOGEOS_FEE_ORACLE_L2__GAS_ORACLE_CONTRACT).to.equal('0x5300000000000000000000000000000000000002')
    expect(values.configMaps.env.data.DOGEOS_FEE_ORACLE_L2__RPC_URL).to.equal('http://l2-rpc:8545')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_ETHEREUM_DA__GAS_ORACLE__FORMULA')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__PRICE_UNAVAILABLE_FALLBACK')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_FEE_ORACLE_WALLET__PRIVATE_KEY_ENV')
    expect(values.env).to.deep.equal([{ name: 'RUST_LOG', value: 'info' }])
    expect(values.envFrom).to.deep.equal([
      { secretRef: { name: 'fee-oracle-secret-env' } },
      { configMapRef: { name: 'fee-oracle-env' } },
    ])
    expect(values.externalSecrets).to.have.property('fee-oracle-secret-env')
  })
})

describe('setup prep-charts eth-da-submitter updates', () => {
  it('does not include cutover or genesis frontier env because another script owns cutover', () => {
    const env = buildEthDaSubmitterPrepEnv({
      ethereumRpcUrl: 'https://eth.example',
      l2RpcUrl: 'http://l2-rpc:8545',
    })

    expect(env).to.deep.equal({
      DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_JSON_PATH: '/app/genesis/genesis.json',
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL: 'https://eth.example',
      DOGEOS_ETH_DA_SUBMITTER_L2__RPC_URL: 'http://l2-rpc:8545',
      DOGEOS_ETH_DA_SUBMITTER_PROTOCOL_CONTEXT_JSON: '/app/protocol_context.json',
    })

    for (const key of Object.keys(env)) {
      expect(key).not.to.include('CUTOVER')
      if (key !== 'DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_JSON_PATH') expect(key).not.to.include('GENESIS')
      expect(key).not.to.include('FRONTIER')
    }
  })

  it('writes S3 upload env when S3 archive is enabled', () => {
    const env = buildEthDaSubmitterPrepEnv({
      ethereumRpcUrl: 'https://eth.example',
      l2RpcUrl: 'http://l2-rpc:8545',
      s3Bucket: 'dogeos-da',
      s3Enabled: true,
      s3ForcePathStyle: false,
      s3KeyPrefix: 'devnet/eth-da/blobs/v1',
      s3Region: 'us-east-1',
    })

    expect(env.DOGEOS_ETH_DA_SUBMITTER_S3__ENABLED).to.equal('true')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_S3__BUCKET).to.equal('dogeos-da')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_S3__REGION).to.equal('us-east-1')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_S3__FORCE_PATH_STYLE).to.equal('false')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_S3__MAX_RETRIES')
  })

  it('fills the fixed mainnet policy during legacy chart preparation', () => {
    const input = {chain: 'mainnet' as const, ethereumRpcUrl: 'https://eth.example.invalid', l2RpcUrl: 'http://l2-rpc:8545'}
    const values: any = {configMaps: {env: {data: {
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__CONFIRMATION_DEPTH: '1',
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__FINALIZATION_DEPTH: '64',
      DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS: '8',
    }}}}
    applyConfigMapEnvValues(values, buildEthDaSubmitterPrepEnv(input))
    expect(values.configMaps.env.data).to.include({
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__CONFIRMATION_DEPTH: '8',
      DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__FINALIZATION_DEPTH: '8',
      DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS: '10',
    })
    expect(buildEthDaSubmitterPrepEnv({...input, maxPendingBlobTxs: '10', runtime: {confirmationDepth: '8', finalizationDepth: '8'}})).to.deep.equal(buildEthDaSubmitterPrepEnv(input))
    expect(buildEthDaSubmitterPrepEnv({...input, chain: 'sepolia'}).DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS).to.equal(undefined)
  })

  it('writes doge-config fee-spike tiers so the submitter matches the backlog alert', () => {
    const input = {ethereumRpcUrl: 'https://eth.example.invalid', l2RpcUrl: 'http://l2-rpc:8545'}
    expect(buildEthDaSubmitterPrepEnv(input)).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_PUBLISH__FEE_SPIKE_TIERS')
    expect(buildEthDaSubmitterPrepEnv({...input, feeSpikeTiers: [{maxWait: '90m', minRatio: 3}, {maxWait: '12h', minRatio: 10}]}).DOGEOS_ETH_DA_SUBMITTER_PUBLISH__FEE_SPIKE_TIERS)
      .to.equal('[{min_ratio=3,max_wait="90m"},{min_ratio=10,max_wait="12h"}]')
    const values: any = {configMaps: {env: {data: {DOGEOS_ETH_DA_SUBMITTER_PUBLISH__FEE_SPIKE_TIERS: '[{min_ratio=3,max_wait="2h"}]'}}}}
    applyConfigMapEnvValues(values, buildEthDaSubmitterPrepEnv({...input, feeSpikeTiers: []}))
    expect(values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__FEE_SPIKE_TIERS).to.equal('[]')
  })

  for (const field of ['confirmationDepth', 'finalizationDepth', 'publish.maxPendingBlobTxs'] as const) {
    it(`rejects conflicting mainnet ${field} before chart preparation`, () => {
      const config: any = {chain: 'mainnet', confirmationDepth: 8, finalizationDepth: 8, publish: {maxPendingBlobTxs: 10}}
      if (field === 'publish.maxPendingBlobTxs') config.publish.maxPendingBlobTxs = '9'
      else config[field] = '9'
      expect(() => validateDogeConfigEthereumDaForPrep(config)).to.throw(`ethereumDa.${field} must be`)
      expect(() => buildEthDaSubmitterPrepEnv({chain: config.chain, ethereumRpcUrl: undefined, l2RpcUrl: undefined, maxPendingBlobTxs: config.publish.maxPendingBlobTxs, runtime: config})).to.throw(`ethereumDa.${field} must be`)
      delete config.chain
      config.chainId = '1'
      expect(() => validateDogeConfigEthereumDaForPrep(config)).to.throw(`ethereumDa.${field} must be`)
    })
  }

  it('reconciles the persisted pending blob cap without resetting manual values when absent', () => {
    const key = 'DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS'
    const values: any = {configMaps: {env: {data: {[key]: '4'}}}}
    const input = {ethereumRpcUrl: 'https://eth.example.invalid', l2RpcUrl: 'http://l2-rpc:8545'}
    for (const cap of [8, 10, 12]) {
      applyConfigMapEnvValues(values, buildEthDaSubmitterPrepEnv({...input, maxPendingBlobTxs: cap}))
      expect(values.configMaps.env.data[key]).to.equal(String(cap))
    }

    applyConfigMapEnvValues(values, buildEthDaSubmitterPrepEnv(input))
    expect(values.configMaps.env.data[key]).to.equal('12')
  })

  it('preserves the template-owned uncompressed chunk byte limit', () => {
    const values: any = {
      configMaps: {
        env: {
          data: {
            DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_UNCOMPRESSED_CHUNK_BYTES_SIZE: '123011',
          },
        },
      },
    }
    const changes = applyConfigMapEnvValues(values, buildEthDaSubmitterPrepEnv({
      batch: {maxL2GasPerChunk: 30_000_000} as any,
      ethereumRpcUrl: 'https://eth.example',
      l2RpcUrl: 'http://l2-rpc:8545',
    }))

    expect(values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_UNCOMPRESSED_CHUNK_BYTES_SIZE).to.equal('123011')
    expect(changes.map(change => change.key)).not.to.include(
      'configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_UNCOMPRESSED_CHUNK_BYTES_SIZE',
    )
  })

  it('writes optional cutover and L2 start without replacing template policy', () => {
    const env = buildEthDaSubmitterPrepEnv({
      batch: {
        compression: 'none',
        cutover: {
          endpointBlockHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
          lastBatchHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
          lastBatchIndex: 4379,
          nextRelayedDepositIndex: 24_922,
          nextWithdrawIndex: 13_047,
          relayedDepositQueueHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
          withdrawRoot: '0x4444444444444444444444444444444444444444444444444444444444444444',
        },
        maxL2GasPerChunk: 30_000_000,
      } as any,
      ethereumRpcUrl: 'https://eth.example',
      l2RpcUrl: 'http://l2-rpc:8545',
      l2StartBlockNumber: 2_898_792,
    })

    expect(env.DOGEOS_ETH_DA_SUBMITTER_L2__START_BLOCK_NUMBER).to.equal('2898792')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__COMPRESSION')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_BATCH_HASH')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_WITHDRAW_ROOT')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX).to.equal('4379')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__ENDPOINT_BLOCK_HASH).to.equal('0x3333333333333333333333333333333333333333333333333333333333333333')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__STATE_ROOT')
    expect(env.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__WITHDRAW_ROOT).to.equal('0x4444444444444444444444444444444444444444444444444444444444444444')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_BLOCKS_PER_CHUNK')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_L2_GAS_PER_CHUNK')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_UNCOMPRESSED_CHUNK_BYTES_SIZE')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_PUBLISH__ALLOW_LIVENESS_BUDGET_OVERRIDE')
    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_PUBLISH__TARGET_BLOBS_PER_TX')

    const values: any = {
      configMaps: {
        env: { data: { DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON: '/app/config/initial_batch.json' } },
        'initial-batch': { data: { 'initial_batch.json': '{"batch":4380}' }, enabled: true },
      },
      persistence: { 'initial-batch': { enabled: true, mountPath: '/app/config' } },
    }
    const changes = applyEthDaSubmitterInitialBatchSidecar(values)

    expect(changes.map(change => change.key)).to.include('configMaps.initial-batch')
    expect(changes.map(change => change.key)).to.include('persistence.initial-batch')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON')
    expect(values.configMaps).not.to.have.property('initial-batch')
    expect(values.persistence).not.to.have.property('initial-batch')
  })

  it('does not emit an initial-batch sidecar env or mount for whitespace', () => {
    const env = buildEthDaSubmitterPrepEnv({
      batch: { initialBatchSidecarJson: '   ' } as any,
      ethereumRpcUrl: 'https://eth.example',
      l2RpcUrl: 'http://l2-rpc:8545',
    })

    expect(env).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON')

    const values: any = { configMaps: { env: { data: {} } }, persistence: {} }
    const changes = applyEthDaSubmitterInitialBatchSidecar(values, '   ')

    expect(changes).to.deep.equal([])
    expect(values.configMaps).not.to.have.property('initial-batch')
    expect(values.persistence).not.to.have.property('initial-batch')
  })

  it('does not recreate the retired initial-batch sidecar from stale intent', () => {
    const values: any = { configMaps: { env: { data: {} } }, persistence: {} }
    const changes = applyEthDaSubmitterInitialBatchSidecar(values, '{"batch":4380}')

    expect(changes).to.deep.equal([])
    expect(values.configMaps).not.to.have.property('initial-batch')
    expect(values.persistence).not.to.have.property('initial-batch')
  })

  it('validates doge-config cutover and L2 start block together', () => {
    expect(() => validateDogeConfigEthereumDaForPrep({
      l2StartBlockNumber: 0,
    })).to.throw(/ethereumDa\.batch\.cutover/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: { cutover: VALID_PREP_CUTOVER },
    })).to.throw(/ethereumDa\.l2StartBlockNumber/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: { cutover: VALID_PREP_CUTOVER },
      l2StartBlockNumber: 0,
    })).not.to.throw()
  })

  it('scrubs a leftover cutover state root env from existing values', () => {
    const values: any = {configMaps: {env: {data: {
      DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX: '4379',
      DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__STATE_ROOT: '0x3333333333333333333333333333333333333333333333333333333333333333',
      DOGEOS_ETH_DA_SUBMITTER_BATCH__MIN_CODEC_VERSION: '10',
    }}}}
    const changes = scrubEthDaSubmitterRetiredEnv(values)
    expect(changes.map(change => change.key)).to.have.members([
      'configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__STATE_ROOT',
      'configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__MIN_CODEC_VERSION',
    ])
    expect(values.configMaps.env.data).to.deep.equal({DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX: '4379'})
    expect(scrubEthDaSubmitterRetiredEnv(values)).to.deep.equal([])
    const [problem] = ethDaCutoverEnvProblems(values)
    expect(problem).to.include('CUTOVER__ENDPOINT_BLOCK_HASH').and.to.include('CUTOVER__LAST_BATCH_INDEX')
    values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__ENDPOINT_BLOCK_HASH = `0x${'4'.repeat(64)}`
    expect(ethDaCutoverEnvProblems(values)).to.deep.equal([])
    expect(ethDaCutoverEnvProblems({configMaps: {env: {data: {DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_L2_GAS_PER_CHUNK: '1'}}}})).to.deep.equal([])
    // Cutover keys in the container env list count too.
    expect(ethDaCutoverEnvProblems({env: [{name: 'DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX', value: '4379'}]})).to.have.length(1)
  })

  it('refuses the retired cutover stateRoot and names its replacement', () => {
    const {endpointBlockHash, ...withoutEndpoint} = VALID_PREP_CUTOVER
    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {cutover: {...withoutEndpoint, stateRoot: endpointBlockHash} as any},
      l2StartBlockNumber: 0,
    })).to.throw(/ethereumDa\.batch\.cutover\.stateRoot: was replaced by ethereumDa\.batch\.cutover\.endpointBlockHash.*block hash/)
    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {cutover: {...VALID_PREP_CUTOVER, stateRoot: endpointBlockHash} as any},
      l2StartBlockNumber: 0,
    })).to.throw(/cutover\.stateRoot/)
  })

  it('requires the S3 blob archive for Dogecoin mainnet doge-config only', () => {
    const archive = {blobArchive: {s3: {bucket: 'dogeos-mainnet-da', enabled: true, region: 'us-west-2'}}}
    for (const network of ['mainnet', 'dogecoin']) {
      expect(() => validateDogeConfigEthereumDaForPrep({}, network)).to.throw(/Dogecoin mainnet requires ethereumDa\.blobArchive\.s3\.enabled=true/)
      expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {enabled: 'false'}}}, network)).to.throw(/Dogecoin mainnet requires/)
      expect(() => validateDogeConfigEthereumDaForPrep(archive, network)).not.to.throw()
    }

    for (const network of ['testnet', 'regtest', undefined]) {
      expect(() => validateDogeConfigEthereumDaForPrep({}, network)).not.to.throw()
    }
  })

  it('rejects an S3 publicBaseUrl that does not match the archive bucket', () => {
    const s3 = {bucket: 'dogeos-da', enabled: true, keyPrefix: 'testnet/blobs', region: 'us-west-2'}
    expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {...s3, publicBaseUrl: 'https://dogeos-da.s3.us-west-2.amazonaws.com/'}}})).not.to.throw()
    expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {...s3, publicBaseUrl: 'https://cdn.example.com/'}}})).not.to.throw()
    expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {...s3, publicBaseUrl: 'https://other.s3.us-west-2.amazonaws.com/'}}})).to.throw(/names S3 bucket other/)
    expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {...s3, publicBaseUrl: 'https://dogeos-da.s3.us-west-2.amazonaws.com/testnet/blobs'}}})).to.throw(/bucket root/)
    expect(() => validateDogeConfigEthereumDaForPrep({blobArchive: {s3: {...s3, publicBaseUrl: 'https://cdn.example.com/?sig=1'}}})).to.throw(/query string/)
  })

  it('validates removed batch fields, sidecar, and publish fields', () => {
    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {
        compression: 'gzip' as any,
      },
    })).to.throw(/ethereumDa\.batch\.compression/)

    const cutoverWithMissingIndex = { ...VALID_PREP_CUTOVER }
    delete (cutoverWithMissingIndex as any).nextWithdrawIndex
    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {
        cutover: cutoverWithMissingIndex,
      },
      l2StartBlockNumber: 0,
    })).to.throw(/ethereumDa\.batch\.cutover\.nextWithdrawIndex/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {
        genesisStateRoot: '0x1234',
      },
    })).to.throw(/ethereumDa\.batch\.genesisStateRoot.*removed/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {
        minCodecVersion: 5,
      },
    })).to.throw(/ethereumDa\.batch\.minCodecVersion.*removed/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      batch: {
        initialBatchSidecarJson: '{"batch":',
      },
    })).to.throw(/ethereumDa\.batch\.initialBatchSidecarJson/)

    expect(() => validateDogeConfigEthereumDaForPrep({
      publish: {
        maxBatchWait: '',
        targetBlobsPerTx: 0,
      },
    })).to.throw(/ethereumDa\.publish/)
  })
})

describe('setup prep-charts Ethereum DA blob source updates', () => {
  it('removes the retired initial system signer from l1-interface YAML', () => {
    const values = {
      configMaps: {
        env: {
          data: {
            DOGEOS_L1_INTERFACE_INITIAL_SYSTEM_SIGNER: '0x1234567890123456789012345678901234567890',
            DOGEOS_L1_INTERFACE_NETWORK_STR: 'testnet',
            DOGEOS_L1_INTERFACE_REPLAY_READ__P2PKH_VERSIONED_ENVELOPE_START_WITHDRAW_INDEX: '0',
          },
        },
      },
    }

    const changes = scrubL1InterfaceRetiredEnv(values)

    expect(changes.map(change => change.key)).to.deep.equal([
      'configMaps.env.data.DOGEOS_L1_INTERFACE_INITIAL_SYSTEM_SIGNER',
      'configMaps.env.data.DOGEOS_L1_INTERFACE_REPLAY_READ__P2PKH_VERSIONED_ENVELOPE_START_WITHDRAW_INDEX',
    ])
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_L1_INTERFACE_INITIAL_SYSTEM_SIGNER')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_L1_INTERFACE_REPLAY_READ__P2PKH_VERSIONED_ENVELOPE_START_WITHDRAW_INDEX')
    expect(values.configMaps.env.data.DOGEOS_L1_INTERFACE_NETWORK_STR).to.equal('testnet')
  })

  it('writes beacon_node provider env for l1-interface and removes legacy kind', () => {
    const values: { configMaps: { env: { data: Record<string, string> } } } = {
      configMaps: {
        env: {
          data: {
            DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND: 'anvil',
            DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__TIMEOUT_MS: '5000',
          },
        },
      },
    }

    const env = buildL1InterfaceBlobSourcePrepEnv({
      beaconRpcUrl: 'https://beacon.example',
    })
    const changes = [
      ...removeConfigMapEnvKeys(values, [
        'DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND',
      ]),
      ...applyConfigMapEnvValues(values, env),
    ]

    expect(changes.map(change => change.key)).to.include('configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND')
    expect(values.configMaps.env.data).not.to.have.property('DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND')
    expect(values.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL).to.equal('https://beacon.example')
    expect(values.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__TIMEOUT_MS).to.equal('5000')
  })

  it('writes S3 blob source env for l1-interface', () => {
    const env = buildL1InterfaceBlobSourcePrepEnv({
      beaconRpcUrl: 'https://beacon.example',
      s3KeyPrefix: 'devnet/eth-da/blobs/v1',
      s3PublicBaseUrl: 'https://dogeos-da.s3.us-east-1.amazonaws.com/',
    })

    expect(env.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1')
    expect(env.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/')
    expect(env).not.to.have.property('DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TIMEOUT_MS')
    expect(env).not.to.have.property('DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TREAT_FORBIDDEN_AS_MISSING')
  })

  it('writes beacon_node provider env for withdrawal-processor and removes legacy kind', () => {
    const values: { env: Array<{ name: string; value?: string }> } = {
      env: [
        { name: 'DOGEOS_WITHDRAWAL_NETWORK_STR', value: 'testnet' },
        { name: 'DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__KIND', value: 'anvil' },
      ],
    }

    const env = buildWithdrawalBlobSourcePrepEnv({
      beaconRpcUrl: 'https://beacon.example',
    })
    const changes = removeEnvArrayKeys(values, [
      'DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__KIND',
    ])

    for (const [name, value] of Object.entries(env)) {
      values.env.push({ name, value })
    }

    expect(changes.map(change => change.key)).to.deep.equal([
      'env.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__KIND',
    ])
    expect(values.env.map(item => item.name)).not.to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__KIND')
    expect(values.env.find(item => item.name === 'DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL')?.value).to.equal('https://beacon.example')
    expect(values.env.find(item => item.name === 'DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__TIMEOUT_MS')).to.equal(undefined)
  })

  it('writes S3 blob source env for withdrawal-processor', () => {
    const env = buildWithdrawalBlobSourcePrepEnv({
      beaconRpcUrl: 'https://beacon.example',
      s3KeyPrefix: 'devnet/eth-da/blobs/v1',
      s3PublicBaseUrl: 'https://dogeos-da.s3.us-east-1.amazonaws.com/',
    })

    expect(env.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1')
    expect(env.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TIMEOUT_MS')
    expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TREAT_FORBIDDEN_AS_MISSING')
  })

  it('derives public S3 read URLs for blob consumers from bucket metadata', () => {
    const s3Archive = {
      bucket: 'dogeos-da',
      enabled: true,
      keyPrefix: 'devnet/eth-da/blobs/v1',
      region: 'us-east-1',
    }

    expect(getEthereumDaS3PublicBaseUrl(s3Archive)).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com')
    expect(getEthereumDaS3PublicBlobUrl(s3Archive)).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1')
  })

  it('writes reth blobS3Url with the public prefix URL', () => {
    const values: any = { reth: { blobS3Url: '' } }
    const changes = applyRethBlobS3Url(values, 'https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1')

    expect(values.reth.blobS3Url).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1')
    expect(changes.map(change => change.key)).to.deep.equal(['reth.blobS3Url'])
  })

  it('writes an explicitly isolated Reth P2P network ID', () => {
    const values = { reth: { networkId: '4444444' } }
    const networkId = resolveRethP2PNetworkId({ reth: { networkId: '5555555' } }, '6281971')
    const changes = applyRethNetworkId(values, networkId)

    expect(values.reth.networkId).to.equal('5555555')
    expect(changes).to.deep.equal([{
      key: 'reth.networkId',
      newValue: '5555555',
      oldValue: '4444444',
    }])
  })

  it('falls back to the EVM chain ID when no explicit Reth P2P network ID exists', () => {
    expect(resolveRethP2PNetworkId({}, 6_281_971)).to.equal('6281971')
  })

  it('rejects a non-decimal Reth P2P network ID', () => {
    expect(() => resolveRethP2PNetworkId({ reth: { networkId: 'devnet' } }, '6281971'))
      .to.throw('reth.networkId must be a decimal integer')
  })

  it('targets every concrete Reth values file for shared runtime updates', () => {
    const files = [
      'l2-reth-bootnode-production-0.yaml',
      'l2-reth-bootnode-production-1.yaml',
      'l2-reth-rpc-production.yaml',
      'l2-reth-rpc-public-production.yaml',
      'l2-reth-sequencer-production-0.yaml',
      'l2-reth-sequencer-production-1.yaml',
    ]

    expect(files.map(file => isL2RethBlobS3Chart(getProductionChartName(file)))).to.deep.equal([
      true,
      true,
      true,
      true,
      true,
      true,
    ])
    expect(isL2RethBlobS3Chart(getProductionChartName('l2-geth-rpc-production.yaml'))).to.equal(false)
  })

  it('removes legacy l2geth bootnode S3 extra params', () => {
    const values: any = {
      configMaps: {
        env: {
          data: {
            L2GETH_EXTRA_PARAMS: '--da.blob.awss3 https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1',
          },
        },
      },
    }
    const removeChanges = removeL2GethBlobS3ExtraParams(values)

    expect(values.configMaps.env.data).not.to.have.property('L2GETH_EXTRA_PARAMS')
    expect(removeChanges.map(change => change.key)).to.deep.equal(['configMaps.env.data.L2GETH_EXTRA_PARAMS'])
  })
})

describe('setup prep-charts split L2 reth RPC updates', () => {
  it('maps public HTTP and websocket ingresses to RPC gateway domains', () => {
    expect(getL2RethRpcIngressConfigKey('l2-reth-rpc-public', 'main')).to.equal('RPC_GATEWAY_HOST')
    expect(getL2RethRpcIngressConfigKey('l2-reth-rpc-public', 'websocket')).to.equal('RPC_GATEWAY_WS_HOST')
  })

  it('preserves disabled public ingress and selects ACM ALB without cert-manager TLS', () => {
    const values: any = {ingress: {
      main: {enabled: false, hosts: [{host: 'rpc.example.com'}], tls: [{secretName: 'old'}]},
      websocket: {enabled: false, hosts: [{host: 'ws.example.com'}]},
    }}
    expect(applyL2RethRpcPublicIngressPolicy(values)).not.to.deep.equal([])
    for (const ingress of Object.values(values.ingress) as any[]) {
      expect(ingress.enabled).to.equal(false)
      expect(ingress.ingressClassName).to.equal('alb')
      expect(ingress.tls).to.equal(undefined)
      expect(ingress.annotations['cert-manager.io/cluster-issuer']).to.equal(undefined)
    }

    expect(applyL2RethRpcPublicIngressPolicy(values)).to.deep.equal([])
  })

  it('applies shared runtime values to either RPC values document', () => {
    const values: any = {
      reth: {
        blobS3Url: 'https://old.example/blobs',
        extraArgs: [
          '--network.legacy-geth-header-transform',
          'true',
          '--consensus.exit-on-signer-rotation',
        ],
        l1Url: 'https://old.example/l1',
        networkId: '1',
        trustedPeers: 'old-peer',
      },
    }

    const changes = applyL2RethRpcRuntimeValues(values, {
      blobS3Url: 'https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1',
      l1Url: 'http://l1-interface:8545',
      networkId: '4444444',
      trustedPeers: 'new-peer',
    })

    expect(values.reth).to.deep.equal({
      blobS3Url: 'https://dogeos-da.s3.us-east-1.amazonaws.com/devnet/eth-da/blobs/v1',
      extraArgs: [
        '--network.legacy-geth-header-transform',
        'true',
        '--consensus.exit-on-signer-rotation',
      ],
      l1Url: 'http://l1-interface:8545',
      networkId: '4444444',
      trustedPeers: 'new-peer',
    })
    expect(changes.map(change => change.key)).to.have.members([
      'reth.blobS3Url',
      'reth.l1Url',
      'reth.networkId',
      'reth.trustedPeers',
    ])
  })

  it('restores operator-owned reth extraArgs after runtime reconciliation', () => {
    const values: any = {
      reth: {
        extraArgs: [
          '--network.legacy-geth-header-transform',
          'true',
          '--l1.query-range',
          '100',
          '--consensus.exit-on-signer-rotation',
        ],
      },
    }
    const snapshot = snapshotRethExtraArgs(values)

    values.reth.extraArgs = ['--unexpected-generated-value']
    restoreRethExtraArgs(values, snapshot)

    expect(values.reth.extraArgs).to.deep.equal([
      '--network.legacy-geth-header-transform',
      'true',
      '--l1.query-range',
      '100',
      '--consensus.exit-on-signer-rotation',
    ])
  })

  it('removes extraArgs introduced by reconciliation when the operator did not define it', () => {
    const values: any = {reth: {networkId: '4444444'}}
    const snapshot = snapshotRethExtraArgs(values)

    values.reth.extraArgs = ['--unexpected-generated-value']
    restoreRethExtraArgs(values, snapshot)

    expect(values.reth).not.to.have.property('extraArgs')
  })
})

describe.skip('setup prep-charts legacy generation transaction fixture', () => {
  it('rolls back earlier ordinary-chart changes when a later generation step fails', async () => {
    const originalCwd = process.cwd()
    const originalEnvironment = {...process.env}
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-generation-rollback-'))
    try {
      process.chdir(root)
      Object.assign(process.env, {
        DB_ADMIN_PASSWORD: 'test-password',
        DOGECOIN_CLUSTER_RPC_PASSWORD: 'test-password',
        DOGECOIN_CLUSTER_RPC_USERNAME: 'test-user',
        DOGECOIN_EXTERNAL_RPC_PASSWORD: 'test-password',
        DOGECOIN_EXTERNAL_RPC_USERNAME: 'test-user',
        OWNER_ADDRESS: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      })
      fs.mkdirSync('.data', {recursive: true})
      fs.mkdirSync('values', {recursive: true})
      fs.writeFileSync('Makefile', '# no helm commands in transaction fixture\n')
      fs.writeFileSync('config.toml', '')
      fs.writeFileSync('.data/doge-config.toml', [
        'network = "testnet"',
        '',
        '[wallet]',
        'path = ".data/wallet.json"',
        '',
      ].join('\n'))
      fs.writeFileSync('.data/output-withdrawal-processor.toml', [
        'bridge_address = "fixture"',
        'genesis_sequencer_txid = "f5eedbcaed2b12685bfc046c04ae7827e47ba6b75cb09342a5ec062ee4c4997f"',
        'genesis_sequencer_vout = 0',
        'genesis_sequencer_tx_hex = "01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff00ffffffff0101000000000000000000000000"',
        'network_str = "testnet"',
        '',
      ].join('\n'))
      fs.writeFileSync('.data/bridge.json', JSON.stringify({
        redeem_script_hex: '51',
      }))
      fs.writeFileSync('.data/output-test-data.json', JSON.stringify({
        fee_wallet_address: 'fixture-fee-wallet',
        sequencer_address: 'fixture-sequencer',
      }))
      const spec = yaml.load(fs.readFileSync(
        path.join(originalCwd, 'test/fixtures/deployment-spec/full.yaml'),
        'utf8',
      )) as any
      spec.proofTopology = {
        compiler: {
          image: {
            digest: `sha256:${'a'.repeat(64)}`,
            repository: 'dogeos69/dogeos-proof-topology',
          },
        },
        mode: 'disabled',
      }
      fs.writeFileSync('deployment-spec.yaml', yaml.dump(spec))
      const tsoPath = path.join(root, 'values/tso-service-production.yaml')
      const retiredPath = path.join(root, 'values/attestation-signer-production.yaml')
      const tsoBefore = 'env: []\noperatorOwned: keep\n'
      fs.writeFileSync(tsoPath, tsoBefore)
      fs.writeFileSync(retiredPath, 'enabled: true\n')

      const {stderr, stdout} = await runCommand([
        'setup',
        'prep-charts',
        '--non-interactive',
        '--skip-auth-check',
        '--json',
      ])
      const output = `${stdout}\n${stderr}`
      expect(output).to.include('Processing tso-service-production.yaml')
      expect(output).not.to.include("Cannot read properties of undefined (reading 'proof-topology-compiler-binary')")
      expect(fs.readFileSync(tsoPath, 'utf8')).to.equal(tsoBefore)
      expect(fs.readFileSync(retiredPath, 'utf8')).to.equal('enabled: true\n')
      expect(fs.existsSync(path.join(root, '.data/proof-deployment.json'))).to.equal(false)
    } finally {
      process.chdir(originalCwd)
      restoreProcessEnv(originalEnvironment)
      fs.rmSync(root, {force: true, recursive: true})
    }
  })
})
