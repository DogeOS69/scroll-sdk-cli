/* eslint-disable @typescript-eslint/no-explicit-any -- Test mocking */
import * as toml from '@iarna/toml';
import bitcore from 'bitcore-lib-doge';
import { expect } from 'chai';
import * as yaml from 'js-yaml';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sinon from 'sinon';

import type { DeploymentSpec } from '../../src/types/deployment-spec.js';

import {DEFAULT_WALLET_CONNECT_PROJECT_ID} from '../../src/config/constants.js';
import {KEY_ROTATION_MIN_GRACE_BLOCKS} from '../../src/constants/deployment.js';
import {CONTRACTS_DOCKER_DEFAULT_TAG, DOCKER_REPOSITORY} from '../../src/constants/docker.js';
import {
  generateAllConfigs,
  generateConfigToml,
  generateDogeConfigToml,
  generateProtocolSeedToml,
  generateSetupDefaultsToml,
  hasEnvRef,
  loadDeploymentSpec,
  normalizeDeploymentSpec,
  resolveDeploymentSpecEnvRefs,
  resolveInlineEnvRefs,
  validateDeploymentSpec,
  writeGeneratedConfigs,
} from '../../src/utils/deployment-spec-generator.js';
import { deriveTsoUrl } from '../../src/utils/signer-policy-derivation.js';
import {mergeBootstrapValues} from '../../src/utils/spec-bootstrap.js';
import { generateValuesFiles } from '../../src/utils/values-generator.js';
import {restoreProcessEnv} from '../helpers/process-env.js';
import {mldsaPublicKey} from '../helpers/transport-keys.js';

const TEST_PRIVATE_KEYS = {
  COMMIT_PK: '0x2222222222222222222222222222222222222222222222222222222222222222',
  DEPLOYER_PK: '0x1111111111111111111111111111111111111111111111111111111111111111',
  GAS_L2_PK: '0x5555555555555555555555555555555555555555555555555555555555555555',
} as const

const MAINNET_BLOB_ARCHIVE = {s3: {bucket: 'dogeos-mainnet-da', enabled: true, keyPrefix: 'dogeos-mainnet/blobs', region: 'us-west-2'}}

function archiveErrors(network: DeploymentSpec['dogecoin']['network'], blobArchive?: NonNullable<DeploymentSpec['ethereumDa']>['blobArchive']) {
  const spec = createMinimalSpec();
  spec.dogecoin.network = network;
  spec.ethereumDa!.blobArchive = blobArchive;
  return validateDeploymentSpec(spec).errors.filter(error => error.path === 'ethereumDa.blobArchive.s3.enabled');
}

function publicBaseUrlFindings(publicBaseUrl: string) {
  const spec = createMinimalSpec();
  spec.ethereumDa!.blobArchive = {s3: {bucket: 'dogeos-da', enabled: true, keyPrefix: 'testnet/eth-da/blobs/v1', publicBaseUrl, region: 'us-west-2'}};
  const result = validateDeploymentSpec(spec);
  const path = 'ethereumDa.blobArchive.s3.publicBaseUrl';
  return {
    errors: result.errors.filter(error => error.path === path).map(error => error.message),
    warnings: result.warnings.filter(warning => warning.path === path).map(warning => warning.message),
  };
}

/**
 * Minimal valid DeploymentSpec fixture for testing generators.
 * Contains all required fields with sensible defaults.
 */
function createMinimalSpec(overrides?: Partial<DeploymentSpec>): DeploymentSpec {
  return {
    accounts: {
      deployer: { address: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A', privateKey: '$ENV:DEPLOYER_PK' },
      l1CommitSender: { address: '0x1563915e194D8CfBA1943570603F7606A3115508', privateKey: '$ENV:COMMIT_PK' },
      l2GasOracleSender: { address: '0xe1fAE9b4fAB2F5726677ECfA912d96b0B683e6a9', privateKey: '$ENV:GAS_L2_PK' },
      owner: { address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' },
    },
    bridge: {
      attestation: {signers: Array.from({length: 3}, (_, index) => ({attestationPubkey: new bitcore.PrivateKey().toPublicKey().toString(), name: `signer-${index}`, transportMldsaPubkey: mldsaPublicKey(), transportPubkey: new bitcore.PrivateKey().toPublicKey().toString()})), threshold: 2},
      confirmationsRequired: 6,
      cubesigner: {roles: []},
      feeRateSatsPerKvb: 100_000,
      feeRecipient: '0x0000000000000000000000000000000000000001',
      fees: { depositFeeSats: '0', minWithdrawalAmountWei: '1000000000000000', withdrawalFeeWei: '0' },
      recovery: {slotHashes: ['aa'.repeat(20)], threshold: 1, timelock: 86_400},
      seedString: 'test-seed-string',
      targetAmountsSats: { bridge: 100_000_000, feeWallet: 5_000_000, sequencer: 42_069_000 },
    },
    contracts: {
      deploymentSalt: '0xabcdef',
      feeVaultDogeRecipientAddress: new bitcore.Address(Buffer.alloc(20, 1), bitcore.Networks.testnet, 'pubkeyhash').toString(),
      gasOracle: { blobScalar: 1, penaltyFactor: 1, scalar: 1 },
    },
    database: {
      admin: { database: 'postgres', host: 'db.local', password: 'adminpw', port: 5432, username: 'postgres' },
      credentials: {
        blockscoutPassword: 'pw2',
      },
    },
    dogecoin: {
      clusterRpc: { password: 'cluster-rpc-pass', username: 'cluster-rpc-user' },
      externalRpc: { password: 'external-rpc-pass', url: 'https://dogecoin-external.example.com', username: 'external-rpc-user' },
      network: 'testnet',
      walletPath: '/data/wallet.dat',
    },
    ethereumDa: {
      beaconRpcUrl: 'https://ethereum-sepolia-beacon-api.publicnode.com',
      chain: 'sepolia',
      finalizationDepth: 64,
      l1RpcUrl: 'https://gateway.tenderly.co/public/sepolia',
    },
    frontend: {
      baseDomain: 'example.com',
      externalUrls: {
        grafana: 'https://grafana.example.com',
        l1Explorer: 'https://sochain.com/dogetest',
        l1Rpc: 'https://l1-rpc.example.com',
        l2Explorer: 'https://l2-explorer.example.com',
        l2Rpc: 'https://l2-rpc.example.com',
      },
      hosts: {
        blockscout: 'blockscout.example.com',
        frontend: 'app.example.com',
        grafana: 'grafana.example.com',
        rpcGateway: 'rpc.example.com',
      },
    },
    genesis: {
      baseFeePerGasWei: 1_000_000_000,
      deployerInitialBalanceWei: '1000000000000000000',
      maxEthSupplyWei: '100000000000000000000000000',
    },
    images: {services: {withdrawalProcessor: {tag: 'test-transitions'}}},
    infrastructure: { bootnodeCount: 1, provider: 'local', sequencerCount: 1 },
    metadata: { environment: 'testnet', name: 'test-deployment' },
    network: {
      l1ChainName: 'DOGE',
      l2ChainId: 534_351,
      l2ChainName: 'DogeOS Testnet',
      tokenSymbol: 'ETH',
    },
    proofArtifacts: {s3: {bucket: 'dogeos-proofs', keyPrefix: 'proof-topology', region: 'us-west-2'}},
    version: '1.0',
    ...overrides,
  } as DeploymentSpec;
}

function createProofTopology(
  mode: 'disabled' | 'mock' | 'production' = 'disabled',
): NonNullable<DeploymentSpec['proofTopology']> {
  const image = (character: string, repository: string) => ({
    digest: `sha256:${character.repeat(64)}`,
    repository,
  })
  const identity32 = `0x${'1'.repeat(64)}`
  const identity64 = `0x${'2'.repeat(128)}`
  return {
    active: {
      artifactStore: {kind: 'local_fs'},
      profile: mode === 'production' ? 'real_scroll_prover' : 'withdrawal_mock_prover',
      realScroll: {
        batchMaterializerBinaryPath: '.data/proof-materials/software/bin/batch-materializer',
        batchProgramCommitmentHashHex: identity32,
        batchProgramCommitmentHex: identity64,
        batchVerificationKeyHashHex: identity32,
        bridgeAppCommitRawHex: identity64,
        bridgeProgramCommitmentHashHex: identity32,
        bridgeVerificationKeyHashHex: identity32,
        chunkMaterializerBinaryPath: '.data/proof-materials/software/bin/chunk-materializer',
        chunkProgramCommitmentHashHex: identity32,
        chunkProgramCommitmentHex: identity64,
        chunkVerificationKeyHashHex: identity32,
        l2RangeAggregationAppCommitRawHex: identity64,
        l2RangeAggregationProgramCommitmentHashHex: identity32,
        l2RangeAggregationVerificationKeyHashHex: identity32,
        resourcesRoot: '.data/proof-materials',
      },
      workerLaunch: 'external',
    },
    compiler: {
      image: image('a', 'dogeos69/dogeos-proof-topology'),
    },
    deployment: {
      mockWorkerImage: image('b', 'dogeos69/prover-worker-mock'),
      productionWorkerImage: image('c', 'dogeos69/prover-worker'),
    },
    enforcement: mode === 'production' ? 'enforce' : 'observe',
    generation: mode === 'production' ? 'real' : 'mock',
    mode: mode === 'disabled' ? 'disabled' : 'active',
    observeRealProofDeadlineMs: 1_800_000,
  }
}

function createValidEthereumDaCutover(): NonNullable<NonNullable<NonNullable<DeploymentSpec['ethereumDa']>['batch']>['cutover']> {
  return {
    endpointBlockHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
    lastBatchHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
    lastBatchIndex: 4379,
    nextRelayedDepositIndex: 24_922,
    nextWithdrawIndex: 13_047,
    relayedDepositQueueHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
    withdrawRoot: '0x4444444444444444444444444444444444444444444444444444444444444444',
  };
}

describe('deployment-spec-generator', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    Object.assign(process.env, TEST_PRIVATE_KEYS);
  });

  afterEach(() => {
    sinon.restore();
    restoreProcessEnv(originalEnv);
  });

  describe('resolveInlineEnvRefs', () => {
    let originalEnv: NodeJS.ProcessEnv;

    beforeEach(() => {
      originalEnv = { ...process.env };
    });

    afterEach(() => {
      restoreProcessEnv(originalEnv);
    });

    it('returns string unchanged when no $ENV: references', () => {
      expect(resolveInlineEnvRefs('hello world')).to.equal('hello world');
    });

    it('resolves single inline env ref', () => {
      // \w+ matches [A-Za-z0-9_], so underscores adjacent to the var name are consumed
      process.env.MY_VAR = 'resolved';
      expect(resolveInlineEnvRefs('prefix/$ENV:MY_VAR/suffix')).to.equal('prefix/resolved/suffix');
    });

    it('resolves multiple inline env refs', () => {
      process.env.HOST = 'db.local';
      process.env.PORT = '5432';
      expect(resolveInlineEnvRefs('postgres://$ENV:HOST:$ENV:PORT/mydb'))
        .to.equal('postgres://db.local:5432/mydb');
    });

    it('throws when referenced env var is not set', () => {
      delete process.env.MISSING_VAR;
      expect(() => resolveInlineEnvRefs('value_$ENV:MISSING_VAR')).to.throw(
        'Environment variable MISSING_VAR is not set'
      );
    });

    it('returns non-string values unchanged', () => {
      expect(resolveInlineEnvRefs(42 as any)).to.equal(42);
    });

    it('resolves env var at start of string', () => {
      process.env.START = 'beginning';
      expect(resolveInlineEnvRefs('$ENV:START/end')).to.equal('beginning/end');
    });

    it('resolves env var at end of string', () => {
      process.env.ENDVAR = 'tail';
      expect(resolveInlineEnvRefs('start_$ENV:ENDVAR')).to.equal('start_tail');
    });
  });

  describe('hasEnvRef', () => {
    it('returns true for string containing $ENV:VAR', () => {
      expect(hasEnvRef('$ENV:MY_SECRET')).to.be.true;
    });

    it('returns true for inline env ref', () => {
      expect(hasEnvRef('prefix_$ENV:DB_PASS_suffix')).to.be.true;
    });

    it('returns false for plain strings', () => {
      expect(hasEnvRef('just-a-value')).to.be.false;
    });

    it('returns false for non-string values', () => {
      expect(hasEnvRef(123 as any)).to.be.false;
    });

    it('returns true for lowercase env refs', () => {
      // Pattern now uses \w+ which matches lowercase letters too
      expect(hasEnvRef('$ENV:lowercase')).to.be.true;
    });

    it('returns true for mixed case env refs', () => {
      expect(hasEnvRef('$ENV:My_Var_123')).to.be.true;
    });
  });

  it('retains the database administrator password reference when freezing a plan', () => {
    const spec = createMinimalSpec()
    const name = 'SCROLLSDK_TEST_DATABASE_ADMIN_PASSWORD'
    const previous = process.env[name]
    spec.database.admin!.password = `$ENV:${name}`
    process.env[name] = 'fake-test-database-password'
    try {
      const frozen = resolveDeploymentSpecEnvRefs(spec)
      expect(frozen.database.admin!.password).to.equal(`$ENV:${name}`)
      expect(JSON.stringify(frozen)).not.to.include('fake-test-database-password')
    } finally {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  })

  it('freezes Ethereum references without credentials and retains refreshable references in private config', () => {
    const spec = createMinimalSpec()
    spec.ethereumDa!.l1RpcUrl = '$ENV:ETHEREUM_RPC_URL'
    spec.ethereumDa!.beaconRpcUrl = '$ENV:ETHEREUM_BEACON_RPC_URL'
    spec.feeOracle = {ethereumRpcUrl: '$ENV:FEE_ORACLE_ETHEREUM_RPC_URL'}
    process.env.ETHEREUM_RPC_URL = 'https://da.example.invalid/FAKE_TEST_KEY'
    process.env.ETHEREUM_BEACON_RPC_URL = 'https://beacon.example.invalid/FAKE_TEST_KEY'
    process.env.FEE_ORACLE_ETHEREUM_RPC_URL = 'https://fees.example.invalid/FAKE_FEE_KEY'
    const frozen = resolveDeploymentSpecEnvRefs(spec)
    expect(JSON.stringify(frozen)).not.include('FAKE_TEST_KEY').not.include('FAKE_FEE_KEY')
    expect(frozen.ethereumDa!.l1RpcUrl).eq('$ENV:ETHEREUM_RPC_URL')
    const privateConfig: any = toml.parse(generateDogeConfigToml(frozen))
    expect(privateConfig.ethereumDa.submitterRpcUrl).eq('$ENV:ETHEREUM_RPC_URL')
    expect(privateConfig.feeOracle.ethereumRpcUrl).eq('$ENV:FEE_ORACLE_ETHEREUM_RPC_URL')
    expect(JSON.stringify(generateValuesFiles(frozen))).not.include('FAKE_TEST_KEY').not.include('FAKE_FEE_KEY')
  })

  describe('normalizeDeploymentSpec', () => {
    it('derives account addresses from literal private keys', () => {
      const spec = createMinimalSpec();
      spec.accounts.deployer = {
        privateKey: '0x1111111111111111111111111111111111111111111111111111111111111111',
      };

      const normalized = normalizeDeploymentSpec(spec);

      expect(normalized.accounts.deployer?.address).to.equal('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A');
      expect(normalized.accounts.deployer?.privateKey).to.equal(
        '0x1111111111111111111111111111111111111111111111111111111111111111'
      );
    });

    it('derives account addresses from exact $ENV private key references without expanding secrets', () => {
      const originalEnv = process.env.DEPLOYER_PK;
      process.env.DEPLOYER_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
      const spec = createMinimalSpec();
      spec.accounts.deployer = {
        privateKey: '$ENV:DEPLOYER_PK',
      };

      const normalized = normalizeDeploymentSpec(spec);

      expect(normalized.accounts.deployer?.address).to.equal('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A');
      expect(normalized.accounts.deployer?.privateKey).to.equal('$ENV:DEPLOYER_PK');
      if (originalEnv === undefined) {
        delete process.env.DEPLOYER_PK;
      } else {
        process.env.DEPLOYER_PK = originalEnv;
      }
    });

    it('derives frontend hosts and external URLs from baseDomain', () => {
      const spec = createMinimalSpec();
      (spec.frontend as any) = {
        baseDomain: 'testnet.dogeos.io',
        protocol: 'https',
        subdomains: {
          blockbook: 'blockbook',
          blockscout: 'blockscout',
          frontend: 'portal',
          rpcGateway: 'rpc',
        },
      };

      const normalized = normalizeDeploymentSpec(spec);

      expect(normalized.frontend.hosts.frontend).to.equal('portal.testnet.dogeos.io');
      expect(normalized.frontend.hosts.blockscout).to.equal('blockscout.testnet.dogeos.io');
      expect(normalized.frontend.externalUrls.l2Explorer).to.equal('https://blockscout.testnet.dogeos.io');
      expect(normalized.frontend.externalUrls).not.to.have.property('rollupScanApi');
    });

    it('fills contract verification explorer URLs from frontend URLs', () => {
      const spec = createMinimalSpec();
      (spec.frontend as any) = {
        baseDomain: 'testnet.dogeos.io',
        protocol: 'https',
      };
      spec.contracts.verification = {
        l1VerifierType: 'blockscout',
        l2VerifierType: 'blockscout',
      } as any;

      const normalized = normalizeDeploymentSpec(spec);

      expect(normalized.contracts.verification?.l1ExplorerUri).to.equal('https://sochain.com/dogetest');
      expect(normalized.frontend.hosts).not.to.have.property('blockbook');
      expect(normalized.contracts.verification?.l2ExplorerUri).to.equal('https://blockscout.testnet.dogeos.io');
    });

    it('derives the Ethereum explorer from the DA chain and keeps an explicit empty explorer', () => {
      const spec = createMinimalSpec();
      for (const [chain, expected] of [['mainnet', 'https://etherscan.io'], ['sepolia', 'https://sepolia.etherscan.io'], ['devnet', '']]) {
        spec.ethereumDa = {...spec.ethereumDa, chain} as any;
        expect(normalizeDeploymentSpec(spec).frontend.externalUrls.ethExplorer).to.equal(expected);
      }

      spec.frontend.externalUrls = {...spec.frontend.externalUrls, ethExplorer: '', l1Explorer: ''};
      spec.ethereumDa = {...spec.ethereumDa, chain: 'sepolia'} as any;
      const {externalUrls} = normalizeDeploymentSpec(spec).frontend;
      expect(externalUrls.ethExplorer).to.equal('');
      expect(externalUrls.l1Explorer).to.equal('');
    });

    it('defaults the devnet fee-wallet alert to half of the seed, and an explicit threshold wins', () => {
      const spec = createMinimalSpec();
      spec.metadata.environment = 'devnet';
      spec.bridge.targetAmountsSats = {bridge: 100_000_000, feeWallet: 100_000_000, sequencer: 42_069_000};
      const threshold = () => (toml.parse(generateDogeConfigToml(spec)) as any).monitoring?.alerts?.feeWalletMinimumDoge;
      expect(threshold()).to.equal(0.5);
      spec.monitoring = {alerts: {feeWalletMinimumDoge: 7}};
      expect(threshold()).to.equal(7);
      spec.monitoring = undefined;
      spec.metadata.environment = 'testnet';
      expect(threshold()).to.equal(undefined);
    });

    it('rejects a placeholder explorer before it reaches portal links', () => {
      const spec = createMinimalSpec();
      spec.frontend.externalUrls.l1Explorer = 'https://explorer.example.invalid';
      const {errors, valid} = validateDeploymentSpec(spec);
      expect(valid).to.equal(false);
      expect(errors.map(error => error.path)).to.include('frontend.externalUrls.l1Explorer');
    });

    it('preserves explicit frontend overrides', () => {
      const spec = createMinimalSpec();
      spec.frontend.externalUrls.l2Explorer = 'https://custom-explorer.example.com';

      const normalized = normalizeDeploymentSpec(spec);

      expect(normalized.frontend.externalUrls.l2Explorer).to.equal('https://custom-explorer.example.com');
      expect(normalized.frontend.hosts.blockscout).to.equal('blockscout.example.com');
    });
  });

  describe('validateDeploymentSpec', () => {
    it('rejects a zero contract owner', () => {
      const spec = createMinimalSpec();
      spec.accounts.owner.address = '0x' + '0'.repeat(40);
      expect(validateDeploymentSpec(spec).errors.some(error => error.path === 'accounts.owner.address')).to.equal(true);
    });
    it('rejects the old genesis sequencing amount before generating deployment files', () => {
      const spec = createMinimalSpec();
      spec.bridge.targetAmountsSats!.sequencer = 420_690_000;
      const result = validateDeploymentSpec(spec);
      expect(result.valid).to.equal(false);
      expect(result.errors.some(error => error.path === 'bridge.targetAmountsSats.sequencer' && error.message.includes('42069000'))).to.equal(true);
    });
    it('requires the Bridge funding target to cover the genesis deployer allocation', () => {
      const bridgeErrors = (spec: DeploymentSpec) => validateDeploymentSpec(spec).errors.filter(error => error.path === 'bridge.targetAmountsSats.bridge');
      const spec = createMinimalSpec();
      spec.genesis.deployerInitialBalanceWei = '1000000000000000000000'; // 1,000 DOGE
      spec.bridge.targetAmountsSats!.bridge = 1_000_000_000; // 10 DOGE
      expect(bridgeErrors(spec)).to.have.length(1);
      expect(bridgeErrors(spec)[0].message).to.include('100000000000 sat');
      spec.bridge.targetAmountsSats!.bridge = 100_000_000_000;
      expect(bridgeErrors(spec)).to.have.length(0);
      // A partial satoshi of deployer DOGE still needs a whole satoshi of backing.
      spec.genesis.deployerInitialBalanceWei = '1000000000000000000001';
      expect(bridgeErrors(spec)).to.have.length(1);
    });
    it('passes validation for a complete spec', () => {
      const spec = createMinimalSpec();
      const result = validateDeploymentSpec(spec);
      expect(result.valid).to.be.true;
      expect(result.errors).to.have.lengthOf(0);
    });

    it('fails on unsupported version', () => {
      const spec = createMinimalSpec({ version: '2.0' as any });
      const result = validateDeploymentSpec(spec);
      expect(result.valid).to.be.false;
      expect(result.errors.some(e => e.code === 'E001_UNSUPPORTED_VERSION')).to.be.true;
    });

    it('fails when metadata.name is missing', () => {
      const spec = createMinimalSpec();
      spec.metadata.name = '';
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.path === 'metadata.name')).to.be.true;
    });

    it('fails when metadata.environment is missing', () => {
      const spec = createMinimalSpec();
      (spec.metadata as any).environment = undefined;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.path === 'metadata.environment')).to.be.true;
    });

    it('fails when infrastructure.provider is missing', () => {
      const spec = createMinimalSpec();
      (spec.infrastructure as any).provider = undefined;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.path === 'infrastructure.provider')).to.be.true;
    });

    it('fails when provider is aws but aws config is missing', () => {
      const spec = createMinimalSpec();
      spec.infrastructure.provider = 'aws';
      spec.infrastructure.aws = undefined;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.code === 'E003_MISSING_PROVIDER_CONFIG')).to.be.true;
    });

    it('fails when the L2 chain ID is missing', () => {
      const spec = createMinimalSpec();
      (spec.network as any).l2ChainId = undefined;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.path === 'network.l2ChainId')).to.be.true;
    });

    it('allows deployer address to be omitted when it can be derived from private key', () => {
      const spec = createMinimalSpec();
      spec.accounts.deployer!.address = '';
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.path === 'accounts.deployer.address')).to.be.false;
    });

    it('fails when account address does not match the provided private key', () => {
      const spec = createMinimalSpec();
      spec.accounts.deployer = {
        address: '0x0000000000000000000000000000000000000001',
        privateKey: '0x1111111111111111111111111111111111111111111111111111111111111111',
      };

      const result = validateDeploymentSpec(spec);

      expect(result.errors.some(e => e.code === 'E009_ACCOUNT_ADDRESS_MISMATCH')).to.be.true;
    });

    it('warns when account address is omitted and the $ENV private key is unavailable', () => {
      const originalEnv = process.env.MISSING_DEPLOYER_PK;
      delete process.env.MISSING_DEPLOYER_PK;
      const spec = createMinimalSpec();
      spec.accounts.deployer = {
        privateKey: '$ENV:MISSING_DEPLOYER_PK',
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.true;
      expect(result.warnings.some(e => e.path === 'accounts.deployer.address')).to.be.true;
      if (originalEnv !== undefined) {
        process.env.MISSING_DEPLOYER_PK = originalEnv;
      }
    });

    it('fails on invalid Ethereum address format', () => {
      const spec = createMinimalSpec();
      spec.accounts.owner.address = '0xinvalid';
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.code === 'E004_INVALID_ADDRESS')).to.be.true;
    });

    it('warns when mainnet env uses non-mainnet dogecoin network', () => {
      const spec = createMinimalSpec();
      spec.metadata.environment = 'mainnet';
      spec.dogecoin.network = 'testnet';
      const result = validateDeploymentSpec(spec);
      expect(result.warnings.some(w => w.path === 'dogecoin.network')).to.be.true;
    });

    it('fails when the Dogecoin indexer starts at or after the L1 genesis block', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.indexerStartHeight = 8_208_200;
      spec.dogecoin.l1GenesisBlock = 8_208_200;

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E011_INVALID_DOGECOIN_HEIGHT' &&
        error.path === 'dogecoin.indexerStartHeight'
      )).to.be.true;
    });

    it('accepts bucket and region without an explicit S3 publicBaseUrl', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.blobArchive = {
        s3: {
          bucket: 'dogeos-da',
          enabled: true,
          region: 'us-east-1',
        },
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.true;
      const config = toml.parse(generateDogeConfigToml(spec)) as any;
      expect(config.ethereumDa.blobArchive.s3.publicBaseUrl).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com');
    });

    it('requires the Ethereum DA S3 blob archive on Dogecoin mainnet only', () => {
      for (const blobArchive of [undefined, {s3: {enabled: false}}, {s3: {bucket: 'dogeos-mainnet-da', region: 'us-west-2'}}]) {
        const errors = archiveErrors('mainnet', blobArchive);
        expect(errors, JSON.stringify(blobArchive)).to.have.length(1);
        expect(errors[0].code).to.equal('E012_INVALID_ETHEREUM_DA_CONFIG');
        expect(errors[0].message).to.include('Dogecoin mainnet requires ethereumDa.blobArchive.s3.enabled=true');
      }

      expect(archiveErrors('mainnet', MAINNET_BLOB_ARCHIVE)).to.have.length(0);
      for (const network of ['testnet', 'regtest'] as const) {
        expect(archiveErrors(network)).to.have.length(0);
        expect(archiveErrors(network, {s3: {enabled: false}})).to.have.length(0);
      }
    });

    it('requires publicBaseUrl when the archive uses a custom S3 endpoint', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.blobArchive = {s3: {bucket: 'dogeos-da', enabled: true, endpointUrl: 'http://minio.default.svc.cluster.local:9000', region: 'us-east-1'}};
      const errors = validateDeploymentSpec(spec).errors.filter(error => error.path === 'ethereumDa.blobArchive.s3.publicBaseUrl');
      expect(errors).to.have.length(1);
      expect(errors[0].message).to.include('required when endpointUrl is set');
      spec.ethereumDa!.blobArchive.s3!.publicBaseUrl = 'http://minio.default.svc.cluster.local:9000/dogeos-da';
      expect(validateDeploymentSpec(spec).errors.filter(error => error.path === 'ethereumDa.blobArchive.s3.publicBaseUrl')).to.have.length(0);
    });

    it('ties an S3 publicBaseUrl to the archive bucket, region and key prefix', () => {
      for (const ok of [
        'https://dogeos-da.s3.us-west-2.amazonaws.com',
        'https://dogeos-da.s3.us-west-2.amazonaws.com/',
        'https://s3.us-west-2.amazonaws.com/dogeos-da',
        'https://dogeos-da.s3-us-west-2.amazonaws.com/',
        'https://da-archive.example.com/',
        'https://da-archive.example.com/archive',
      ]) {
        expect(publicBaseUrlFindings(ok), ok).to.deep.equal({errors: [], warnings: []});
      }

      for (const [bad, expected] of [
        ['https://other-bucket.s3.us-west-2.amazonaws.com', 'names S3 bucket other-bucket'],
        ['https://dogeos-da.s3.eu-central-1.amazonaws.com', 'names S3 region eu-central-1'],
        ['https://s3.us-west-2.amazonaws.com/other-bucket', 'names S3 bucket other-bucket'],
        ['https://s3.us-west-2.amazonaws.com/', 'S3 endpoint without a bucket'],
        ['https://dogeos-da.s3.us-west-2.amazonaws.com/testnet/eth-da/blobs/v1', 'must point at the bucket root'],
        ['https://s3.us-west-2.amazonaws.com/dogeos-da/testnet', 'must point at the bucket root'],
        ['https://da-archive.example.com/?token=x', 'must not contain a query string'],
        ['https://da-archive.example.com/#frag', 'must not contain a fragment'],
        ['https://user:pass@da-archive.example.com/', 'must not contain userinfo'],
      ] as const) {
        const {errors} = publicBaseUrlFindings(bad);
        expect(errors, bad).to.have.length(1);
        expect(errors[0], bad).to.include(expected);
      }

      const emptySegment = publicBaseUrlFindings('https://dogeos-da.s3.us-west-2.amazonaws.com//');
      expect(emptySegment.errors.some(error => error.includes('must not contain empty path segments'))).to.equal(true);

      const doubled = publicBaseUrlFindings('https://da-archive.example.com/testnet/eth-da/blobs/v1/');
      expect(doubled.errors).to.deep.equal([]);
      expect(doubled.warnings).to.have.length(1);
      expect(doubled.warnings[0]).to.include('prefix would appear twice');
    });

    it('fails when Ethereum DA inbox worker start block is negative', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.inboxWorker = { startBlock: -1 };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.inboxWorker.startBlock'
      )).to.be.true;
    });

    it('allows Ethereum DA L2 start block zero', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.batch = {
        cutover: createValidEthereumDaCutover(),
      };
      spec.ethereumDa!.l2StartBlockNumber = 0;

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.true;
      expect(result.errors.some(error => error.path === 'ethereumDa.l2StartBlockNumber')).to.be.false;
    });

    it('fails when Ethereum DA batch hash fields are malformed', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.batch = {
        genesisStateRoot: '0x1234',
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.genesisStateRoot'
      )).to.be.true;
    });

    it('fails when Ethereum DA batch compression is invalid', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.batch = {
        compression: 'gzip' as any,
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.compression'
      )).to.be.true;
    });

    it('fails when Ethereum DA cutover hash fields are malformed', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.l2StartBlockNumber = 0;
      spec.ethereumDa!.batch = {
        cutover: {
          endpointBlockHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
          lastBatchHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
          lastBatchIndex: 4379,
          nextRelayedDepositIndex: 24_922,
          nextWithdrawIndex: 13_047,
          relayedDepositQueueHash: 'not-a-hash',
          withdrawRoot: '0x4444444444444444444444444444444444444444444444444444444444444444',
        },
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.cutover.relayedDepositQueueHash'
      )).to.be.true;
    });

    it('refuses the retired cutover stateRoot instead of copying it to endpointBlockHash', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.l2StartBlockNumber = 0;
      const cutover: any = createValidEthereumDaCutover();
      cutover.stateRoot = cutover.endpointBlockHash;
      delete cutover.endpointBlockHash;
      spec.ethereumDa!.batch = {cutover};

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      const retired = result.errors.find(error => error.path === 'ethereumDa.batch.cutover.stateRoot');
      expect(retired?.code).to.equal('E012_INVALID_ETHEREUM_DA_CONFIG');
      expect(retired?.message).to.include('endpointBlockHash').and.to.include('block hash').and.to.include('not that block\'s state root');
      expect(result.errors.some(error => error.path === 'ethereumDa.batch.cutover.endpointBlockHash')).to.be.true;
    });

    it('fails when Ethereum DA cutover indices are missing', () => {
      const spec = createMinimalSpec();
      const cutover = createValidEthereumDaCutover();
      delete (cutover as any).nextWithdrawIndex;
      spec.ethereumDa!.l2StartBlockNumber = 0;
      spec.ethereumDa!.batch = {
        cutover,
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.cutover.nextWithdrawIndex'
      )).to.be.true;
    });

    it('fails when Ethereum DA cutover and L2 start block are not configured together', () => {
      const cutoverOnlySpec = createMinimalSpec();
      cutoverOnlySpec.ethereumDa!.batch = {
        cutover: createValidEthereumDaCutover(),
      };

      const cutoverOnlyResult = validateDeploymentSpec(cutoverOnlySpec);
      expect(cutoverOnlyResult.valid).to.be.false;
      expect(cutoverOnlyResult.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.l2StartBlockNumber'
      )).to.be.true;

      const l2StartOnlySpec = createMinimalSpec();
      l2StartOnlySpec.ethereumDa!.l2StartBlockNumber = 0;

      const l2StartOnlyResult = validateDeploymentSpec(l2StartOnlySpec);
      expect(l2StartOnlyResult.valid).to.be.false;
      expect(l2StartOnlyResult.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.cutover'
      )).to.be.true;
    });

    it('rejects the retired Ethereum DA initial batch sidecar field', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.batch = {
        initialBatchSidecarJson: '   ',
      };

      const blankResult = validateDeploymentSpec(spec);
      expect(blankResult.valid).to.be.false;
      expect(blankResult.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.initialBatchSidecarJson'
      )).to.be.true;

      spec.ethereumDa!.batch.initialBatchSidecarJson = '{"batch":'
      const invalidResult = validateDeploymentSpec(spec);
      expect(invalidResult.valid).to.be.false;
      expect(invalidResult.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.batch.initialBatchSidecarJson'
      )).to.be.true;
    });

    it('fails when Ethereum DA publish fields are invalid', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.publish = {
        maxBatchWait: '',
        maxBlobsPerTx: 0,
        maxPendingBlobTxs: -1,
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.publish.maxBatchWait'
      )).to.be.true;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.publish.maxBlobsPerTx'
      )).to.be.true;
      expect(result.errors.some(error =>
        error.code === 'E012_INVALID_ETHEREUM_DA_CONFIG' &&
        error.path === 'ethereumDa.publish.maxPendingBlobTxs'
      )).to.be.true;
    });

    it('rejects a manually supplied L1 chain ID even when it matches the network', () => {
      for (const chainId of [111_111, 1]) {
        const spec = createMinimalSpec();
        (spec.network as any).l1ChainId = chainId;
        const result = validateDeploymentSpec(spec);
        expect(result.valid).to.be.false;
        expect(result.errors.some(error => error.path === 'network.l1ChainId' && error.message.includes('derived automatically'))).to.be.true;
      }
    });

    it('requires an explicit supported Dogecoin network instead of a chain ID', () => {
      for (const network of [undefined, '', 'invalid-network', 'livenet', 'TESTNET', ' regtest ']) {
        const spec = createMinimalSpec();
        (spec.dogecoin as any).network = network;
        const result = validateDeploymentSpec(spec);
        expect(result.valid).to.be.false;
        expect(result.errors.some(error => error.path === 'dogecoin.network')).to.be.true;
      }
    });

    it('warns when cubesigner TEE role is not set yet', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner = { roles: [] };
      const result = validateDeploymentSpec(spec);
      expect(result.valid).to.be.true;
      expect(result.warnings.some(w => w.path === 'bridge.cubesigner.roles')).to.be.true;
    });

    it('rejects multiple CubeSigner roles because the signer is a singleton', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner!.roles = [
        {keys: [], name: 'tee-0', roleId: 'role-0'},
        {keys: [], name: 'tee-1', roleId: 'role-1'},
      ];

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors).to.deep.include({
        code: 'E601_INVALID_VALUE',
        message: 'CubeSigner supports exactly one TEE role and one deployment instance',
        path: 'bridge.cubesigner.roles',
      });
    });

    for (const [policyIdentifier, accepted] of [
      ['policy_123/v1', true], ['abc/v999999999', true], ['a'.repeat(30) + '/v1', true],
      ['Policy_123/v1', false], ['_policy/v1', false], ['latest_policy/v1', false], ['policy-name/v1', false], ['policy.name/v1', false], ['ab/v1', false],
      ['a'.repeat(31) + '/v1', false], ['policy_123/v0', false],
    ] as const) it(`checks provider and signer compatible policy name ${policyIdentifier}`, () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner!.productionPolicy = {
        policyArtifactDigest: `sha256:${'aa'.repeat(32)}`,
        policyIdentifier,
        programIdentityDigest: `sha256:${'cc'.repeat(32)}`,
        proofResolverAuthority: 'https://proof-policy.example.com',
        verifierIdentityDigest: `sha256:${'bb'.repeat(32)}`,
      };
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(error => error.path === 'bridge.cubesigner.productionPolicy.policyIdentifier')).equal(!accepted);
    });

    it('validates CubeSigner production verifier-key policy evidence', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner!.productionPolicy = {
        liveEvidenceReportPath: '/etc/dogeos/report.json',
        policyArtifactDigest: 'sha256:ABC',
        policyIdentifier: 'latest',
        programIdentityDigest: `sha256:${'cc'.repeat(32)}`,
        proofResolverAuthority: 'https://proof-policy.example.com/path',
        verifierIdentityDigest: `sha256:${'bb'.repeat(32)}`,
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.map(error => error.path)).to.include.members([
        'bridge.cubesigner.productionPolicy.policyIdentifier',
        'bridge.cubesigner.productionPolicy.policyArtifactDigest',
        'bridge.cubesigner.productionPolicy.proofResolverAuthority',
        'bridge.cubesigner.productionPolicy',
      ]);
    });

    for (const [lifetime, accepted] of [[undefined, true], [300, true], [2_592_000, true], [7_776_000, true], [299, false], [0, false], [3600.5, false], [7_776_001, false], [25_920_000, false]] as const) it(`checks CubeSigner runtime session lifetime ${lifetime}`, () => {
      const spec = createMinimalSpec();
      if (lifetime !== undefined) spec.bridge.cubesigner!.runtimeSessionLifetimeSeconds = lifetime;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(error => error.path === 'bridge.cubesigner.runtimeSessionLifetimeSeconds')).equal(!accepted);
    });

    it('rejects the retired in-cluster attestation signer deployment shape', () => {
      const spec = createMinimalSpec();
      (spec as any).signing = {
        attestationSigner: { profile: 'staging-kms' },
        cubesigner: { roles: [] },
      };

      const result = validateDeploymentSpec(spec);

      expect(result.valid).to.be.false;
      expect(result.errors.some(error =>
        error.path === 'signing' && error.message.includes('bridge.cubesigner')
      )).to.be.true;
    });

    it('fails when attestation threshold exceeds key count', () => {
      const spec = createMinimalSpec();
      spec.bridge.attestation.threshold = 10;
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.code === 'E005_INVALID_THRESHOLD')).to.be.true;
    });

    it('validates image pullPolicy', () => {
      const spec = createMinimalSpec();
      spec.images = { defaults: { pullPolicy: 'InvalidPolicy' as any } };
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.code === 'E006_INVALID_IMAGE_CONFIG')).to.be.true;
    });

    it('validates image tag format', () => {
      const spec = createMinimalSpec();
      spec.images = { services: { l2Sequencer: { tag: 'invalid tag with spaces' } } };
      const result = validateDeploymentSpec(spec);
      expect(result.errors.some(e => e.code === 'E006_INVALID_IMAGE_CONFIG')).to.be.true;
    });

    it('accepts a tag pinned by digest, as the SDK examples write them', () => {
      const spec = createMinimalSpec();
      const digest = `sha256:${'a'.repeat(64)}`;
      spec.images = { services: { l2Rpc: { tag: `tsuki-v0.14.3@${digest}` }, l2Sequencer: { tag: `v0.3.0-beta.10@${digest}` } } };
      const tagErrors = () => validateDeploymentSpec(spec).errors.filter(e => e.code === 'E006_INVALID_IMAGE_CONFIG' && /l2(?:Rpc|Sequencer)\.tag$/.test(e.path ?? ''));
      expect(tagErrors()).to.have.lengthOf(0);
      for (const tag of [`v1@sha256:${'a'.repeat(63)}`, `v1@sha256:${'A'.repeat(64)}`, `v1@md5:${'a'.repeat(32)}`, `@${digest}`]) {
        spec.images = { services: { l2Sequencer: { tag } } };
        expect(tagErrors(), tag).to.have.lengthOf(1);
      }
    });

    it('allows $ENV: refs in image tags without format validation', () => {
      const spec = createMinimalSpec();
      spec.images = { services: { l2Sequencer: { tag: '$ENV:IMAGE_TAG' } } };
      const result = validateDeploymentSpec(spec);
      expect(result.errors.filter(e => e.path?.includes('l2Sequencer'))).to.have.lengthOf(0);
    });

    it('warns when tag is set without repository', () => {
      const spec = createMinimalSpec();
      spec.images = { services: { l2Sequencer: { tag: 'v1.0.0' } } };
      const result = validateDeploymentSpec(spec);
      expect(result.warnings.some(w => w.path?.includes('l2Sequencer'))).to.be.true;
    });

    it('allows proof infrastructure to be prepared while proof mode is disabled', () => {
      const spec = createMinimalSpec({
        proofCoordinator: {
          s3AuthMode: 'ambient',
        },
        proofTopology: createProofTopology(),
      });

      expect(validateDeploymentSpec(spec).errors).to.have.length(0);
    });

    it('accepts staged compiler profiles while disabled and rejects the removed proofSystem field', () => {
      const compilerTopology = createProofTopology();
      const staged = createMinimalSpec({proofTopology: compilerTopology});
      expect(validateDeploymentSpec(staged).errors).to.have.length(0);

      const removed = {
        ...createMinimalSpec({proofTopology: compilerTopology}),
        proofSystem: {mode: 'disabled'},
      } as DeploymentSpec;
      expect(validateDeploymentSpec(removed).errors.some(
        error => error.message.includes('proofSystem has been removed'),
      )).to.equal(true);
    });

    it('accepts only active real enforcing proof topology on Dogecoin mainnet', () => {
      const mainnetProblems = (proofTopology?: DeploymentSpec['proofTopology']) => {
        const spec = createMinimalSpec({proofCoordinator: {s3AuthMode: 'ambient'}, proofTopology});
        spec.dogecoin.network = 'mainnet';
        spec.ethereumDa!.blobArchive = MAINNET_BLOB_ARCHIVE;
        const result = validateDeploymentSpec(spec);
        return {
          errors: result.errors.filter(entry => entry.message.includes('Dogecoin mainnet')),
          warnings: result.warnings.filter(entry => entry.message.includes('Dogecoin mainnet')),
        };
      };

      for (const mode of ['disabled', 'mock'] as const) {
        const {errors} = mainnetProblems(createProofTopology(mode));
        expect(errors, mode).to.have.length(1);
        expect(errors[0]).to.include({code: 'E014_INVALID_PROOF_SYSTEM_CONFIG', path: 'proofTopology'});
        expect(errors[0].message).to.include('dogeos-core refuses observe enforcement and mock generation on mainnet');
      }

      expect(mainnetProblems(createProofTopology('production'))).to.deep.equal({errors: [], warnings: []});
      expect(mainnetProblems()).to.satisfy(({errors, warnings}: {errors: unknown[]; warnings: unknown[]}) => errors.length === 0 && warnings.length === 1);

      const testnet = createMinimalSpec({proofTopology: createProofTopology()});
      expect(validateDeploymentSpec(testnet).errors.filter(error => error.message.includes('Dogecoin mainnet'))).to.have.length(0);
    });
  });

  describe('generateConfigToml', () => {
    for (const supplied of [undefined, '', 'operator-public-project-id']) {
      it(`propagates the WalletConnect ${supplied ? 'override' : 'default'} into TOML and frontend values (${String(supplied)})`, () => {
        const spec = createMinimalSpec();
        spec.frontend.walletConnectProjectId = supplied;
        const expected = supplied || DEFAULT_WALLET_CONNECT_PROJECT_ID;
        expect((toml.parse(generateConfigToml(spec)) as any).frontend.CONNECT_WALLET_PROJECT_ID).to.equal(expected);
        const values = generateValuesFiles(spec);
        const frontends = (yaml.load(values['frontends-config.yaml']) as any).scrollConfig;
        expect(frontends).to.include(`REACT_APP_CONNECT_WALLET_PROJECT_ID = "${expected}"`);
      });
    }

    for (const [network, chainId] of [['mainnet', 1], ['testnet', 111_111], ['regtest', 5_555_555]] as const) {
      it(`derives the ${network} L1 chain ID consistently across configuration and values`, () => {
        const spec = createMinimalSpec();
        spec.dogecoin.network = network;
        if (network === 'mainnet') {
          spec.ethereumDa!.blobArchive = MAINNET_BLOB_ARCHIVE;
          // Core's mainnet genesis floors: at least 3 recovery slots and a threshold of at least 2.
          spec.bridge.recovery = {...spec.bridge.recovery, slotHashes: ['aa', 'bb', 'cc'].map(byte => byte.repeat(20)), threshold: 2};
        }

        spec.contracts.feeVaultDogeRecipientAddress = new bitcore.Address(Buffer.alloc(20, 1), network === 'mainnet' ? bitcore.Networks.livenet : bitcore.Networks.testnet, 'pubkeyhash').toString();
        expect(validateDeploymentSpec(spec).valid).to.be.true;
        expect(normalizeDeploymentSpec(spec).network).not.to.have.property('l1ChainId');
        const configs = generateAllConfigs(spec);
        expect((toml.parse(configs['config.toml']) as any).general.CHAIN_ID_L1).to.equal(chainId);
        expect((toml.parse(configs['protocol_seed.toml']) as any).protocol.dogecoin_chain_id).to.equal(chainId);
        const values = generateValuesFiles(spec);
        expect((yaml.load(values['contracts-production.yaml']) as any).configMaps['contracts-deployment-env'].data.CHAIN_ID_L1).to.equal(String(chainId));
        const frontends = (yaml.load(values['frontends-config.yaml']) as any).scrollConfig;
        expect(frontends).to.include(`REACT_APP_CHAIN_ID_L1 = "${chainId}"\n`);
        expect((toml.parse(frontends) as any).REACT_APP_DOGE_NETWORK).to.equal(network);
        expect((toml.parse(frontends) as any).REACT_APP_CHAIN_ID_L2).to.equal(String(spec.network.l2ChainId));
      });
    }

    it('converts deposit satoshis to contract wei without changing withdrawal amounts', () => {
      const spec = createMinimalSpec();
      spec.bridge.fees = {depositFeeSats: '100000000', minWithdrawalAmountWei: '1000000000000000000', withdrawalFeeWei: '1000000000000000000'};
      const config = toml.parse(generateConfigToml(spec)) as any;
      expect(config.contracts.DEPOSIT_FEE).to.equal('1000000000000000000');
      expect(config.contracts.WITHDRAWAL_FEE).to.equal('1000000000000000000');
      expect(config.contracts.MIN_WITHDRAWAL_AMOUNT).to.equal('1000000000000000000');
    });

    it('preserves satoshi precision for zero, one satoshi and amounts above Number precision', () => {
      for (const [sats, wei] of [['0', '0'], ['1', '10000000000'], ['9007199254740993', '90071992547409930000000000']]) {
        const spec = createMinimalSpec();
        spec.bridge.fees.depositFeeSats = sats;
        expect((toml.parse(generateConfigToml(spec)) as any).contracts.DEPOSIT_FEE).to.equal(wei);
      }
    });

    it('preserves legacy deposit wei and lets the explicit satoshi field take precedence', () => {
      const spec = createMinimalSpec();
      delete spec.bridge.fees.depositFeeSats;
      spec.bridge.fees.deposit = '1000000000000000000';
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.DEPOSIT_FEE).to.equal('1000000000000000000');
      spec.bridge.fees.depositFeeSats = '1';
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.DEPOSIT_FEE).to.equal('10000000000');
    });

    it('defaults an omitted withdrawal fee to 1 DOGE and keeps an explicit zero', () => {
      const spec = createMinimalSpec();
      delete spec.bridge.fees.withdrawalFeeWei;
      delete spec.bridge.fees.withdrawal;
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.WITHDRAWAL_FEE).to.equal('1000000000000000000');
      spec.bridge.fees.withdrawalFeeWei = '0';
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.WITHDRAWAL_FEE).to.equal('0');
    });

    it('defaults an omitted deposit fee to 1 DOGE', () => {
      const spec = createMinimalSpec();
      delete spec.bridge.fees.depositFeeSats;
      delete spec.bridge.fees.deposit;
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.DEPOSIT_FEE).to.equal('1000000000000000000');
    });

    it('rejects malformed or overflowing deposit amounts before writing configuration', () => {
      for (const value of ['-1', '1.5', '1e8', '', (2n ** 256n).toString()]) {
        const spec = createMinimalSpec();
        spec.bridge.fees.depositFeeSats = value;
        expect(validateDeploymentSpec(spec).errors.some(error => error.path === 'bridge.fees')).to.equal(true);
        expect(() => generateConfigToml(spec)).to.throw('bridge.fees');
      }
    });

    it('includes canonical predeploys without requiring operator overrides', () => {
      for (const overrides of [undefined, {l2Wdoge: '0x5300000000000000000000000000000000000004'}]) {
        const spec = createMinimalSpec();
        spec.contracts.overrides = overrides;
        const config = toml.parse(generateConfigToml(spec)) as any;
        expect(config.contracts.overrides.L2_NATIVE_DOGE_TOKEN).to.equal('0x530000000000000000000000000000000000d09e');
        expect(config.contracts.overrides.L1_GAS_PRICE_ORACLE).to.equal('0x5300000000000000000000000000000000000002');
        expect(config.contracts.overrides.L2_MESSAGE_QUEUE).to.equal('0x5300000000000000000000000000000000000000');
        expect(config.contracts.overrides.L2_WHITELIST).to.equal('0x5300000000000000000000000000000000000003');
        expect(config.contracts.overrides.L2_WDOGE).to.equal('0x5300000000000000000000000000000000000004');
        if (overrides) expect(config.contracts.overrides.L2_WDOGE).to.equal(overrides.l2Wdoge);
      }
    });

    for (const fixture of ['full', 'minimal']) {
      it(`matches the contracts template defaults when generating the ${fixture} fixture`, () => {
        const baseline = JSON.parse(fs.readFileSync(new URL('../fixtures/contracts-template.json', import.meta.url), 'utf8'));
        const contents = fs.readFileSync(new URL(`../fixtures/deployment-spec/${fixture}.yaml`, import.meta.url), 'utf8');
        const spec = yaml.load(contents
          .replaceAll('$ENV:OWNER_ADDRESS', '0x0000000000000000000000000000000000000001')
          .replaceAll(/\$ENV:[A-Z_a-z]\w*/g, 'NONFUNCTIONAL_TEST_PLACEHOLDER')) as DeploymentSpec;
        spec.contracts.feeVaultDogeRecipientAddress = new bitcore.PrivateKey(null, bitcore.Networks.testnet).toAddress().toString();
        const config = toml.parse(generateConfigToml(spec)) as any;
        for (const [field, expected] of Object.entries(baseline.defaults)) {
          const actual = field.split('.').reduce((value, key) => value?.[key], config);
          expect(String(actual), field).to.equal(String(expected));
        }

        expect(config.contracts).not.to.have.property('PENALTY_THRESHOLD');
      });
    }

    it('covers every unconditional field in the pinned contracts template', () => {
      const baseline = JSON.parse(fs.readFileSync(new URL('../fixtures/contracts-template.json', import.meta.url), 'utf8'));
      const spec = createMinimalSpec();
      spec.contracts.feeVaultDogeRecipientAddress = new bitcore.PrivateKey(null, bitcore.Networks.testnet).toAddress().toString();
      const config = toml.parse(generateConfigToml(spec)) as any;
      for (const field of baseline.fields as string[]) {
        if (Object.keys(baseline.conditionalFields).some(prefix => field === prefix || field.startsWith(prefix + '.'))) continue;
        expect(field.split('.').reduce((value, key) => value?.[key], config), field).not.to.equal(undefined);
      }

      expect(config.contracts.overrides).to.deep.equal(baseline.predeploys);
      expect(config.genesis.TIMESTAMP).to.equal(0);
      expect(config.genesis.L2_MAX_NATIVE_DOGE_SUPPLY).to.equal(spec.genesis.maxEthSupplyWei);
      expect(config.genesis).not.to.have.property('L2_MAX_ETH_SUPPLY');
    });

    it('encodes the selected Dogecoin fee-vault recipient as hash160 without selecting the fee-wallet', () => {
      const spec = createMinimalSpec();
      const address = new bitcore.PrivateKey(null, bitcore.Networks.testnet).toAddress();
      spec.contracts.feeVaultDogeRecipientAddress = address.toString();
      const config = toml.parse(generateConfigToml(spec)) as any;
      expect(config.contracts.FEE_VAULT_DOGE_RECIPIENT_ADDR).to.equal('0x' + address.hashBuffer.toString('hex'));
      delete spec.contracts.feeVaultDogeRecipientAddress;
      expect((toml.parse(generateConfigToml(spec)) as any).contracts.FEE_VAULT_DOGE_RECIPIENT_ADDR).to.equal('0x' + '0'.repeat(40));
      const validation = validateDeploymentSpec(spec);
      expect(validation.valid).to.equal(false);
      expect(validation.errors).to.deep.include({
        code: 'E002_MISSING_REQUIRED_FIELD',
        message: 'Set contracts.feeVaultDogeRecipientAddress to a Dogecoin P2PKH withdrawal recipient for the selected network; it is required for contract deployment.',
        path: 'contracts.feeVaultDogeRecipientAddress',
      });
    });

    it('rejects fee-vault recipients for the wrong network, P2SH recipients, EVM addresses and placeholders', () => {
      const spec = createMinimalSpec();
      const wrongNetwork = new bitcore.PrivateKey(null, bitcore.Networks.livenet).toAddress().toString();
      const p2sh = new bitcore.Address(Buffer.alloc(20, 1), bitcore.Networks.testnet, 'scripthash').toString();
      for (const address of [wrongNetwork, p2sh, '0x' + '1'.repeat(40), 'REPLACE_WITH_DOGECOIN_P2PKH_ADDRESS']) {
        spec.contracts.feeVaultDogeRecipientAddress = address;
        expect(validateDeploymentSpec(spec).errors.some(error => error.path === 'contracts.feeVaultDogeRecipientAddress')).to.equal(true);
        expect(() => generateConfigToml(spec)).to.throw('Dogecoin P2PKH address');
      }
    });

    it('uses the calibrated commit scalar when a spec omits it', () => {
      const config = toml.parse(generateConfigToml(createMinimalSpec())) as any;
      expect(config.contracts.COMMIT_SCALAR).to.equal(600_000_000);
      expect(config.contracts.SCALAR).to.equal(1);
    });

    it('preserves explicitly configured commit scalars, including zero', () => {
      for (const commitScalar of [0, 12_345]) {
        const spec = createMinimalSpec();
        spec.contracts.gasOracle.commitScalar = commitScalar;
        const config = toml.parse(generateConfigToml(spec)) as any;
        expect(config.contracts.COMMIT_SCALAR).to.equal(commitScalar);
      }
    });

    it('generates valid TOML with all required sections', () => {
      const spec = createMinimalSpec();
      const output = generateConfigToml(spec);

      expect(output).to.include('CHAIN_ID_L1');
      expect(output).to.include('CHAIN_ID_L2');
      expect(output).to.include('DEPLOYER_ADDR');
      expect(output).to.include('L1_RPC_ENDPOINT');
      expect(output).to.include('[signers.l1CommitSender]');
      expect(output).to.include('[signers.l2GasOracleSender]');
      expect(output).to.include('role = "L1_COMMIT_SENDER"');
      expect(output).to.include('role = "L2_GAS_ORACLE_SENDER"');
      expect(output).to.not.include('L1_FINALIZE_SENDER');
      expect(output).to.not.include('L1_GAS_ORACLE_SENDER');
    });

    it('generates account addresses from $ENV private keys and writes expanded secrets', () => {
      const originalEnv = process.env.DEPLOYER_PK;
      process.env.DEPLOYER_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
      const spec = createMinimalSpec();
      spec.accounts.deployer = {
        privateKey: '$ENV:DEPLOYER_PK',
      };

      const output = generateConfigToml(spec);

      expect(output).to.include('DEPLOYER_ADDR = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"');
      expect(output).to.include('DEPLOYER_PRIVATE_KEY = "0x1111111111111111111111111111111111111111111111111111111111111111"');
      expect(output).not.to.include('$ENV:DEPLOYER_PK');
      if (originalEnv === undefined) {
        delete process.env.DEPLOYER_PK;
      } else {
        process.env.DEPLOYER_PK = originalEnv;
      }
    });

    it('includes general section with network config', () => {
      const spec = createMinimalSpec();
      const output = generateConfigToml(spec);

      // TOML integers are formatted with underscores by @iarna/toml for large numbers
      expect(output).to.include('CHAIN_ID_L1');
      expect(output).to.include('CHAIN_ID_L2');
      expect(output).to.include('L1_RPC_ENDPOINT');
      expect(output).to.include('http://l1-interface:8545');
      expect(output).to.include('ws://l1-devnet:8546');
      expect(output).to.include('http://l2-rpc:8545');
      expect(output).not.to.include('BEACON_RPC_ENDPOINT');
      expect(output).not.to.include('[dogecoin]');
      expect(output).not.to.include('[ethereumDa]');
    });

    it('includes database connection strings', () => {
      const spec = createMinimalSpec();
      const output = generateConfigToml(spec);

      expect(Object.keys((toml.parse(output) as any).db)).to.deep.equal(['BLOCKSCOUT_DB_CONNECTION_STRING']);
      expect(output).to.include('postgres://');
      expect(output).to.include('db.local:5432');
      expect(output).to.include('/blockscout?sslmode=disable');
    });

    it('URL-encodes passwords in connection strings', () => {
      const spec = createMinimalSpec();
      spec.database.credentials!.blockscoutPassword = 'p@ss/word';
      const output = generateConfigToml(spec);

      expect(output).to.include('p%40ss%2Fword');
    });

    it('resolves $ENV references in connection strings', () => {
      const spec = createMinimalSpec();
      spec.database.credentials!.blockscoutPassword = '$ENV:DB_PASSWORD';
      process.env.DB_PASSWORD = 'resolved-db-password';
      const output = generateConfigToml(spec);

      expect(output).to.include('resolved-db-password');
      expect(output).not.to.include('$ENV:DB_PASSWORD');
    });

    it('omits retired gas-token settings even when importing an old alternative-token spec', () => {
      const spec = createMinimalSpec();
      (spec.contracts as any).alternativeGasToken = {enabled: true, tokenAddress: '0x1111111111111111111111111111111111111111'};
      Object.assign(spec.rollup ??= {}, {maxBatchInBundle: 20, maxBlockInChunk: 100, maxTxInChunk: 100});
      const normalized = normalizeDeploymentSpec(spec);
      expect(normalized.contracts).not.to.have.property('alternativeGasToken');
      expect(normalized.rollup ?? {}).not.to.have.property('maxTxInChunk');
      expect(normalized.rollup ?? {}).not.to.have.property('maxBlockInChunk');
      expect(normalized.rollup ?? {}).not.to.have.property('maxBatchInBundle');
      const config = toml.parse(generateConfigToml(spec)) as any;
      expect(config).not.to.have.property('gas-token');
      expect(config).not.to.have.property('rollup');
    });

    it('discards legacy L1 rollup inputs and mock flags from imported specs', () => {
      const spec = createMinimalSpec();
      Object.assign(spec.rollup ??= {}, {
        finalization: {batchDeadlineSec: 1, relayMessageDeadlineSec: 2},
        maxL1MessageGasLimit: 0,
      });
      Object.assign(spec, {test: {mockFinalizeEnabled: true, mockFinalizeTimeoutSec: 30}});
      const normalized = normalizeDeploymentSpec(spec);
      expect(normalized.rollup ?? {}).not.to.have.property('finalization');
      expect(normalized.rollup ?? {}).not.to.have.property('maxL1MessageGasLimit');
      expect(normalized).not.to.have.property('test');
      expect(validateDeploymentSpec(spec).valid).to.equal(true);
      expect(toml.parse(generateConfigToml(spec))).not.to.have.property('rollup');
      expect(toml.parse(generateDogeConfigToml(spec))).not.to.have.property('test');
    });

    it('defaults the bootstrap fee-vault address and rejects a misspelled override', () => {
      const spec = createMinimalSpec() as any;
      spec.contracts.l1FeeVaultAddr = '0x2222222222222222222222222222222222222222';
      expect(() => generateConfigToml(spec)).to.throw('contracts.l1FeeVaultAddr');
      delete spec.contracts.l1FeeVaultAddr;
      const output = generateConfigToml(spec);

      expect(output).to.include('L1_FEE_VAULT_ADDR = "0x0000000000000000000000000000000000000001"');
      expect(output).not.to.include('L1_FEE_VAULT_ADDR = "0x2222222222222222222222222222222222222222"');
    });

    it('uses Core helper network names without changing runtime network names', () => {
      for (const network of ['mainnet', 'testnet', 'regtest'] as const) {
        const spec = createMinimalSpec();
        spec.dogecoin.network = network;
        const config = toml.parse(generateSetupDefaultsToml(spec));
        expect(config.network).to.equal(network === 'mainnet' ? 'dogecoin' : network);
        expect(spec.dogecoin.network).to.equal(network);
      }
    });

    it('preserves an explicit bootstrap recipient independently of the final Dogecoin recipient', () => {
      const spec = createMinimalSpec();
      const before = toml.parse(generateConfigToml(spec)) as any;
      spec.contracts.l1FeeVaultAddress = '0x1111111111111111111111111111111111111111';
      expect(validateDeploymentSpec(spec).valid).to.equal(true);
      const after = toml.parse(generateConfigToml(spec)) as any;
      expect(after.contracts.L1_FEE_VAULT_ADDR).to.equal(spec.contracts.l1FeeVaultAddress);
      expect(after.contracts.FEE_VAULT_DOGE_RECIPIENT_ADDR).to.equal(before.contracts.FEE_VAULT_DOGE_RECIPIENT_ADDR);
      after.contracts.L1_FEE_VAULT_ADDR = before.contracts.L1_FEE_VAULT_ADDR;
      expect(after).to.deep.equal(before);
    });

    it('rejects invalid bootstrap fee-vault recipients during validation and generation', () => {
      for (const address of ['', '0x' + '0'.repeat(40), '0x1234', 'REPLACE_WITH_ADDRESS', 1, null]) {
        const spec = createMinimalSpec();
        spec.contracts.l1FeeVaultAddress = address as any;
        expect(validateDeploymentSpec(spec).errors.some(error => error.path === 'contracts.l1FeeVaultAddress')).to.equal(true);
        expect(() => generateConfigToml(spec)).to.throw('contracts.l1FeeVaultAddress');
      }
    });

    it('includes admin dashboard and Grafana frontend URIs required by contract scripts', () => {
      const spec = createMinimalSpec();
      const output = generateConfigToml(spec);

      expect(output).not.to.include('ADMIN_SYSTEM_DASHBOARD_URI');
      expect(output).to.include('GRAFANA_URI = "https://grafana.example.com"');
    });

    it('includes ingress hosts', () => {
      const spec = createMinimalSpec();
      const output = generateConfigToml(spec);

      expect(output).to.include('FRONTEND_HOST');
      expect(output).to.include('app.example.com');
    });

    it('includes optional ingress hosts when present', () => {
      const spec = createMinimalSpec();
      spec.frontend.hosts.rpcGatewayWs = 'ws.example.com';
      Object.assign(spec.frontend.hosts, {blockscoutBackend: 'blockscout-be.example.com'});
      spec.frontend.hosts.proofCoordinator = 'proof-coordinator.example.com';
      spec.proofCoordinator = {
        s3AuthMode: 'ambient',
      };
      spec.proofTopology = createProofTopology();
      const output = generateConfigToml(spec);

      expect(output).to.include('RPC_GATEWAY_WS_HOST');
      expect(output).to.include('ws.example.com');
      expect(output).not.to.include('BLOCKSCOUT_BACKEND_HOST');
      expect(output).to.include('PROOF_COORDINATOR_HOST = "proof-coordinator.example.com"');
    });

    it('uses one Blockscout host and carries TSO hosts through config, values and signer URL derivation', () => {
      const spec = createMinimalSpec();
      Object.assign(spec.frontend.hosts, {
        adminDashboard: 'old-admin', blockscoutBackend: 'old-backend',
        coordinatorApi: 'old-coordinator', l1Explorer: 'old-l1-explorer',
        rollupExplorerApi: 'old-rollup', tso: 'signer-callback.example.com',
      });
      Object.assign(spec.frontend.externalUrls, {adminDashboard: 'https://old-admin', rollupScanApi: 'https://old-rollup/api'});
      const config = toml.parse(generateConfigToml(spec)) as any;
      const files = generateValuesFiles(spec);
      const blockscout = (yaml.load(files['blockscout-production.yaml']) as any)['blockscout-stack'];
      expect(config.ingress.TSO_HOST).to.equal('signer-callback.example.com');
      expect(config.ingress.BLOCKSCOUT_HOST).to.equal('blockscout.example.com');
      for (const key of ['ADMIN_SYSTEM_DASHBOARD_HOST', 'BLOCKSCOUT_BACKEND_HOST', 'COORDINATOR_API_HOST', 'L1_EXPLORER_HOST', 'ROLLUP_EXPLORER_API_HOST']) expect(config.ingress).not.to.have.property(key);
      expect(config.frontend.EXTERNAL_EXPLORER_URI_L1).to.equal(spec.frontend.externalUrls.l1Explorer);
      expect(blockscout.blockscout.ingress.hostname).to.equal(config.ingress.BLOCKSCOUT_HOST);
      expect(blockscout.blockscout.ingress).not.to.have.property('paths');
      expect(blockscout.frontend.ingress.hostname).to.equal(config.ingress.BLOCKSCOUT_HOST);
      expect(blockscout.frontend.ingress).not.to.have.property('paths');
      expect(blockscout.frontend.env.NEXT_PUBLIC_API_HOST).to.equal(config.ingress.BLOCKSCOUT_HOST);
      const tso = (yaml.load(files['tso-service-production.yaml']) as any).ingress.main;
      expect(tso.hosts[0].host).to.equal(config.ingress.TSO_HOST);
      expect(tso).not.to.have.property('tls'); // Controller and TLS come from operator values.
      expect(tso.hosts[0].paths).to.deep.equal([{path: '/health', pathType: 'Exact'}, {path: '/signer', pathType: 'Prefix'}]);
      expect(Object.keys(files).join(' ')).not.to.match(/admin-system-dashboard|coordinator-api|rollup-explorer-backend|l1-explorer/);
      expect(files['frontends-config.yaml']).not.to.match(/old-admin|old-rollup|ROLLUPSCAN_API_URI/);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tso-host-'));
      try {
        const configPath = path.join(dir, 'config.toml');
        fs.writeFileSync(configPath, generateConfigToml(spec));
        expect(deriveTsoUrl(configPath)?.value).to.equal('https://signer-callback.example.com');
      } finally {
        fs.rmSync(dir, {force: true, recursive: true});
      }
    });

    it('derives a TSO host even when existing hosts omit it', () => {
      const spec = createMinimalSpec();
      expect(normalizeDeploymentSpec(spec).frontend.hosts.tso).to.equal('tso.example.com');
      expect((toml.parse(generateConfigToml(spec)) as any).ingress.TSO_HOST).to.equal('tso.example.com');
      expect((toml.parse(generateConfigToml(spec)) as any).ingress.PROOF_COORDINATOR_HOST).to.equal('proof-coordinator.example.com');
    });

    it('includes verifier digests when present', () => {
      const spec = createMinimalSpec();
      (spec.rollup ??= {}).verifierDigests = { digest1: '0xabc', digest2: '0xdef' };
      const output = generateConfigToml(spec);

      expect(output).to.include('VERIFIER_DIGEST_1');
      expect(output).to.include('0xabc');
    });

    it('includes contract verification when present', () => {
      const spec = createMinimalSpec();
      spec.contracts.verification = {
        l1ExplorerUri: 'https://etherscan.io',
        l1VerifierType: 'etherscan',
        l2ExplorerUri: 'https://scrollscan.com',
        l2VerifierType: 'blockscout',
      };
      const output = generateConfigToml(spec);

      expect(output).to.include('VERIFIER_TYPE_L1');
      expect(output).to.include('etherscan');
    });

    it('generates config from derived frontend fields', () => {
      const spec = createMinimalSpec();
      (spec.frontend as any) = {
        baseDomain: 'testnet.dogeos.io',
        protocol: 'https',
      };
      spec.contracts.verification = {
        l1VerifierType: 'blockscout',
        l2VerifierType: 'blockscout',
      } as any;

      const output = generateConfigToml(spec);

      expect(output).to.include('FRONTEND_HOST = "portal.testnet.dogeos.io"');
      expect(output).not.to.include('ADMIN_SYSTEM_DASHBOARD_HOST');
      expect(output).not.to.include('BRIDGE_HISTORY_API_HOST');
      expect(output).not.to.include('COORDINATOR_API_HOST');
      expect(output).not.to.include('ROLLUP_EXPLORER_API_HOST');
      expect(output).not.to.include('BRIDGE_API_URI');
      expect(output).not.to.include('ROLLUPSCAN_API_URI');
      expect(output).to.include('EXTERNAL_EXPLORER_URI_L2 = "https://blockscout.testnet.dogeos.io"');
      expect(output).to.include('EXPLORER_URI_L2 = "https://blockscout.testnet.dogeos.io"');
    });

    it('uses VPC host/port when available', () => {
      const spec = createMinimalSpec();
      spec.database.admin!.vpcHost = 'vpc-db.internal';
      spec.database.admin!.vpcPort = 5433;
      const output = generateConfigToml(spec);

      expect(output).to.include('vpc-db.internal:5433');
    });

    it('does not regenerate archived Geth metadata from spec', () => {
      const spec = createMinimalSpec();
      spec.infrastructure.sequencers = [
        {
          enodeUrl: 'enode://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@l2-sequencer-0:30303',
          index: 0,
          signerAddress: '0x1234567890123456789012345678901234567890',
        },
        {
          enodeUrl: 'enode://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@l2-sequencer-1:30303',
          index: 1,
          signerAddress: '0x2234567890123456789012345678901234567890',
        },
      ];
      const output = generateConfigToml(spec);

      expect(output).not.to.include('[sequencer');
      expect(output).not.to.include('L2GETH_');
      expect(output).not.to.include('l2-sequencer-');
    });
  });

  for (const field of ['confirmationDepth', 'finalizationDepth', 'publish.maxPendingBlobTxs'] as const) {
    it(`rejects a conflicting mainnet ${field} in validation and both generators`, () => {
      const spec = createMinimalSpec();
      spec.ethereumDa = {chain: 'mainnet', chainId: 1, confirmationDepth: 8, finalizationDepth: 8, publish: {maxPendingBlobTxs: 10}};
      if (field === 'publish.maxPendingBlobTxs') spec.ethereumDa.publish!.maxPendingBlobTxs = 9;
      else spec.ethereumDa[field] = 9;
      expect(validateDeploymentSpec(spec).errors.some(error => error.path === `ethereumDa.${field}`)).to.equal(true);
      expect(() => generateDogeConfigToml(spec)).to.throw(`ethereumDa.${field} must be`);
      expect(() => generateValuesFiles(spec)).to.throw(`ethereumDa.${field} must be`);
    });
  }

  describe('generateDogeConfigToml', () => {
    for (const environment of ['mainnet', 'testnet', 'devnet'] as const) {
      for (const chain of ['mainnet', 'sepolia', 'devnet', undefined] as const) {
        const mainnet = chain === 'mainnet' || (chain === undefined && environment === 'mainnet');
        const expected = 10;
        it(`uses the ${chain ?? 'default'} DA chain pending blob cap for a ${environment} deployment`, () => {
          const spec = createMinimalSpec();
          spec.metadata.environment = environment;
          spec.ethereumDa = {
            ...spec.ethereumDa,
            chain,
            chainId: chain === 'mainnet' ? 1 : chain === 'sepolia' ? 11_155_111 : chain === 'devnet' ? 32_382 : undefined,
          };
          delete spec.ethereumDa.finalizationDepth;
          const config = toml.parse(generateDogeConfigToml(spec)) as any;
          const values = yaml.load(generateValuesFiles(spec)['eth-da-submitter-production.yaml']) as any;
          expect(config.ethereumDa.publish.maxPendingBlobTxs).to.equal(expected);
          expect(values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS).to.equal(String(expected));

          if (mainnet) {
            expect(config.ethereumDa).to.include({confirmationDepth: 8, finalizationDepth: 8});
            expect(values.configMaps.env.data).to.include({
              DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__CONFIRMATION_DEPTH: '8',
              DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__FINALIZATION_DEPTH: '8',
            });
            spec.ethereumDa.publish = {maxPendingBlobTxs: 12};
            expect(() => generateDogeConfigToml(spec)).to.throw('maxPendingBlobTxs must be 10');
            expect(() => generateValuesFiles(spec)).to.throw('maxPendingBlobTxs must be 10');
            return;
          }

          spec.ethereumDa.publish = {maxBatchWait: '30m', maxPendingBlobTxs: 12};
          const overridden = toml.parse(generateDogeConfigToml(spec)) as any;
          const overriddenValues = yaml.load(generateValuesFiles(spec)['eth-da-submitter-production.yaml']) as any;
          expect(overridden.ethereumDa.publish).to.include({maxBatchWait: '30m', maxPendingBlobTxs: 12});
          expect(overriddenValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_PENDING_BLOB_TXS).to.equal('12');
        });
      }
    }

    it('does not duplicate proof topology into doge-config', () => {
      const spec = createMinimalSpec({
        proofTopology: createProofTopology(),
      });
      const parsed = toml.parse(generateDogeConfigToml(spec)) as any;
      expect(parsed.proofSystem).to.equal(undefined);
    });

    it('includes RPC config and the Dogecoin network source', () => {
      const spec = createMinimalSpec();
      const output = generateDogeConfigToml(spec);

      const parsed = toml.parse(output) as any;
      expect(parsed.network).to.equal('testnet');
      expect(output).to.include('https://dogecoin-external.example.com');
      expect(output).to.include('external-rpc-user');
      expect(output).to.include('dogecoinClusterRpc');
      expect(output).to.include('cluster-rpc-user');
    });

    it('includes wallet path', () => {
      const spec = createMinimalSpec();
      const output = generateDogeConfigToml(spec);

      expect(output).to.include('/data/wallet.dat');
    });

    it('includes L1 genesis block derived from the Dogecoin indexer start height', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.indexerStartHeight = 8_208_199;
      const parsed = toml.parse(generateDogeConfigToml(spec)) as any;

      expect(parsed.defaults.dogecoinIndexerStartHeight).to.equal('8208199');
      expect(parsed.defaults.l1GenesisBlock).to.equal('8208200');
    });

    it('preserves explicit L1 genesis block from the spec', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.indexerStartHeight = 8_200_000;
      spec.dogecoin.l1GenesisBlock = 8_208_200;
      const parsed = toml.parse(generateDogeConfigToml(spec)) as any;

      expect(parsed.defaults.dogecoinIndexerStartHeight).to.equal('8200000');
      expect(parsed.defaults.l1GenesisBlock).to.equal('8208200');
    });

    it('includes Ethereum DA config', () => {
      const spec = createMinimalSpec();
      const output = generateDogeConfigToml(spec);

      expect(output).to.include('[ethereumDa]');
      expect(output).to.include('chain = "sepolia"');
      expect(output).to.include('submitterRpcUrl = "https://gateway.tenderly.co/public/sepolia"');
      expect(output).to.include('beaconRpcUrl = "https://ethereum-sepolia-beacon-api.publicnode.com"');
      expect(output).not.to.include('submitterPrivateKey');
      expect(output).not.to.include('eth-da-indexer.sqlite');
      expect(output).not.to.include('eth-da-artifacts');
      expect(output).not.to.include('celestiaIndexerStartBlock');
    });

    it('includes Ethereum DA S3 archive config', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.blobArchive = {
        s3: {
          bucket: 'dogeos-da',
          enabled: true,
          keyPrefix: 'devnet/eth-da/blobs/v1',
          maxRetries: 5,
          publicBaseUrl: 'https://dogeos-da.s3.us-east-1.amazonaws.com/',
          region: 'us-east-1',
          timeoutMs: 15_000,
          treatForbiddenAsMissing: false,
        },
      };

      const parsed = toml.parse(generateDogeConfigToml(spec)) as any;

      expect(parsed.ethereumDa.blobArchive.s3.enabled).to.equal(true);
      expect(parsed.ethereumDa.blobArchive.s3.bucket).to.equal('dogeos-da');
      expect(parsed.ethereumDa.blobArchive.s3.region).to.equal('us-east-1');
      expect(parsed.ethereumDa.blobArchive.s3.keyPrefix).to.equal('devnet/eth-da/blobs/v1');
      expect(parsed.ethereumDa.blobArchive.s3.publicBaseUrl).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/');
      expect(parsed.ethereumDa.blobArchive.s3.timeoutMs).to.equal(15_000);
      expect(parsed.ethereumDa.blobArchive.s3.treatForbiddenAsMissing).to.equal(false);
    });

    it('drops retired blockbook config from imported specs', () => {
      const spec = createMinimalSpec();
      (spec.dogecoin as any).blockbook = { apiKey: 'key123', apiUrl: 'https://blockbook.example.com' };
      const output = generateDogeConfigToml(spec);

      expect(output).not.to.include('blockbook');
      expect(output).not.to.include('https://blockbook.example.com');
      expect(output).not.to.include('key123');
    });

    it('includes cubesigner TEE config when present', () => {
      const spec = createMinimalSpec();
      const rawPublicKey = '0x0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';
      spec.bridge.cubesigner = {
          productionPolicy: {
            policyArtifactDigest: `sha256:${'aa'.repeat(32)}`,
            policyIdentifier: 'dogeos_bridge/v1',
            programIdentityDigest: `sha256:${'cc'.repeat(32)}`,
            proofResolverAuthority: 'https://proof-policy.example.com',
            verifierIdentityDigest: `sha256:${'bb'.repeat(32)}`,
          },
          roles: [{
            keys: [{ keyId: 'k1', keyType: 'secp256k1', materialId: 'm1', publicKey: rawPublicKey }],
            name: 'role1',
            roleId: 'r1',
          }],
      };
      const output = generateDogeConfigToml(spec);

      expect(output).to.include('cubesigner');
      expect(output).to.include('role1');
      expect(output).to.include(`public_key = "${rawPublicKey}"`);
      expect(output).to.include('public_key_compressed = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"');
      expect(output).to.include('[cubesigner.productionPolicy]');
      expect(output).to.include('policyIdentifier = "dogeos_bridge/v1"');
      expect(output).to.include('proofResolverAuthority = "https://proof-policy.example.com"');
      expect(output).not.to.include('runtimeSessionLifetimeSeconds');
      spec.bridge.cubesigner.runtimeSessionLifetimeSeconds = 86_400;
      expect((toml.parse(generateDogeConfigToml(spec)) as any).cubesigner.runtimeSessionLifetimeSeconds).equal(86_400);
    });

    it('projects partner public identities without direct signer endpoints', () => {
      const spec = createMinimalSpec();
      const output = toml.parse(generateDogeConfigToml(spec)) as any;

      expect(output.attestationSigner.activeSignerIds).to.deep.equal(['signer-0', 'signer-1', 'signer-2']);
      expect(output.attestationSigner.external).to.have.length(3);
      expect(output).not.to.have.property('signerUrls');
      expect(output).not.to.have.property('dummySigner');
      expect(output).not.to.have.property('awsSigner');
    });


  });

  describe('generateSetupDefaultsToml', () => {
    it('includes bridge key counts and thresholds', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('attestation_key_count');
      expect(output).to.include('attestation_threshold');
      expect(output).to.include('recovery_slot_count');
      expect(output).to.include('recovery_slot_hashes');
      expect(output).not.to.include('recovery_key_count');
      expect(output).not.to.include('recovery_pubkeys');
      expect(output).not.to.include('correctness_key_count');
      expect(output).not.to.include('correctness_threshold');
      expect(output).not.to.include('sequencer_threshold');
    });

    it('includes TEE public key when configured', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner!.publicKey = '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('tee_pubkey = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"');
    });

    it('outputs timelock using setup_defaults.toml field name', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.match(/timelock = 86_?400/);
      expect(output).not.to.include('timelock_seconds');
    });

    it('includes seed string', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('seed_string');
      expect(output).to.include('test-seed-string');
    });

    it('includes dogecoin RPC config', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('dogecoin_rpc_url');
      expect(output).to.include('https://dogecoin-external.example.com');
    });

    it('includes target amounts', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('bridge_target_amount');
      expect(output).to.include('fee_wallet_target_amount');
      expect(output).to.include('sequencer_target_amount');
    });

    it('funds the opening custody with one marked Bridge output instead of deposit seeds', () => {
      const config = toml.parse(generateSetupDefaultsToml(createMinimalSpec())) as any;

      expect(config.bridge_funding_target_amount).to.equal(config.bridge_target_amount);
      expect(config.bridge_funding_tx_count).to.equal(1);
      expect(config.enable_deposit_seed_txs).to.equal(false);
    });

    it('includes deployer address as deposit recipient', () => {
      const spec = createMinimalSpec();
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('deposit_eth_recipient_address_hex');
      expect(output).to.include('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A');
    });

    it('includes an editable base funding UTXO placeholder', () => {
      const spec = createMinimalSpec() as any;
      spec.bridge.baseFundingUtxos = [{
        amountSats: 7_000_000_000,
        prevTxHex: '0100000000',
        txid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        vout: 1,
      }];
      expect(() => generateSetupDefaultsToml(spec)).to.throw('bridge.baseFundingUtxos');
      delete spec.bridge.baseFundingUtxos;
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('[[base_funding_utxos]]');
      expect(output).to.include('txid = "<txid of the DOGE sent to the helper address>"');
      expect(output).to.include('vout = 0');
      expect(output).to.include('amount_sats = 7_000_000_000');
      expect(output).to.include('prev_tx_hex = "<raw tx hex of the funding tx>"');
      expect(output).not.to.include('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    });

    it('includes TEE pubkey from the cubesigner role when bridge teePubkey is omitted', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner = {
          roles: [
            { keys: [{ keyId: 'k1', keyType: 'secp256k1', materialId: 'm1', publicKey: '0x0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8' }], name: 'r1', roleId: 'id1' },
          ],
      };
      const output = generateSetupDefaultsToml(spec);

      expect(output).to.include('tee_pubkey = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"');
      expect(toml.parse(output).attestation_pubkeys).to.deep.equal(spec.bridge.attestation.signers.map(signer => signer.attestationPubkey));
    });
  });

  describe('generateAllConfigs', () => {
    it('returns all config files', () => {
      const spec = createMinimalSpec();
      const configs = generateAllConfigs(spec);

      expect(configs).to.have.property('config.toml');
      expect(configs).to.have.property('doge-config.toml');
      expect(configs).to.have.property('setup_defaults.toml');
      expect(configs).to.have.property('protocol_seed.toml');

      expect(configs['config.toml']).to.be.a('string').and.not.be.empty;
      expect(configs['doge-config.toml']).to.be.a('string').and.not.be.empty;
      expect(configs['setup_defaults.toml']).to.be.a('string').and.not.be.empty;
      expect(configs['protocol_seed.toml']).to.be.a('string').and.not.be.empty;
    });

    it('uses doge-config.toml as the Dogecoin network source for generated files', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.network = 'testnet';

      const configs = generateAllConfigs(spec);
      const configToml = toml.parse(configs['config.toml']) as any;
      const dogeConfig = toml.parse(configs['doge-config.toml']) as any;
      const setupDefaults = toml.parse(configs['setup_defaults.toml']) as any;
      const protocolSeed = toml.parse(configs['protocol_seed.toml']) as any;

      expect(configToml).not.to.have.property('dogecoin');
      expect(dogeConfig.network).to.equal('testnet');
      expect(setupDefaults.network).to.equal('testnet');
      expect(protocolSeed.protocol.dogecoin_chain_id).to.equal(111_111);
    });
  });

  describe('generateProtocolSeedToml', () => {
    it('generates protocol seed from spec values with contract placeholders', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa = {
        ...spec.ethereumDa,
        chain: 'sepolia',
        chainId: 11_155_111,
      };
      spec.network.l2ChainId = 412_346;

      const parsed = toml.parse(generateProtocolSeedToml(spec)) as any;

      expect(parsed.protocol).to.deep.equal({
        dogecoin_chain_id: 111_111,
        eth_chain_id: 11_155_111,
        l2_chain_id: 412_346,
        protocol_version: 1,
      });
      expect(parsed.chain_anchors).to.deep.equal({
        genesis_batch_hash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        genesis_block_hash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        initial_ethereum_block_hash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        initial_tx_index: 0,
      });
      expect(parsed.protocol_config_seed.protocol_config).to.deep.equal({
        deposit_queue_transform: {
          l1_scroll_messenger_address: '0x0000000000000000000000000000000000000001',
          l2_messenger_address: '0x0000000000000000000000000000000000000002',
          message_queue_gas_limit: 200_000,
          moat_address: '0x0000000000000000000000000000000000000003',
        },
        eth_chain_id: 11_155_111,
        key_rotation_min_grace_blocks: KEY_ROTATION_MIN_GRACE_BLOCKS,
        l2_chain_id: 412_346,
        min_deposit_sats: 100_000_000,
      });
    });

    it('uses Dogecoin mainnet and regtest protocol chain IDs', () => {
      const mainnet = createMinimalSpec();
      mainnet.dogecoin.network = 'mainnet';
      const regtest = createMinimalSpec();
      regtest.dogecoin.network = 'regtest';

      expect((toml.parse(generateProtocolSeedToml(mainnet)) as any).protocol.dogecoin_chain_id).to.equal(1);
      expect((toml.parse(generateProtocolSeedToml(regtest)) as any).protocol.dogecoin_chain_id).to.equal(5_555_555);
    });
  });

  describe('generateValuesFiles', () => {
    for (const provider of ['aws', 'gcp'] as const) it(`keeps Dogecoin RPC credentials out of ${provider} values, including regeneration`, () => {
      const spec = createMinimalSpec();
      spec.infrastructure.provider = provider;
      spec.infrastructure.aws = {accountId: '000000000000', eksClusterName: 'fixture-cluster', region: 'us-west-2'};
      const password = 'NONFUNCTIONAL_DOGECOIN_RPC_PASSWORD';
      spec.dogecoin.clusterRpc = {password, username: 'fixture-user'};
      const content = generateValuesFiles(spec)['dogecoin-production.yaml'];
      const values = yaml.load(content) as any;
      expect(content).not.to.include(password);
      const {data} = values.externalSecrets['dogecoin-secret-env'];
      expect(data).to.have.length(1);
      expect(data[0].secretKey).to.equal('password');
      expect(data[0].remoteRef.property).to.equal('DOGECOIN_RPC_PASSWORD');
      expect(data[0].remoteRef.key).to.match(/\/dogecoin-secret-env$/);
      const old = yaml.dump({rpcPassword: {secretKey: 'password', value: password}});
      expect(mergeBootstrapValues(old, content, old)).not.to.include(password);
    });

    it('retains the Dogecoin password for chart-managed local Secrets', () => {
      const spec = createMinimalSpec();
      spec.infrastructure.provider = 'local';
      spec.infrastructure.local = {useK8sSecrets: true};
      spec.dogecoin.clusterRpc = {password: 'NONFUNCTIONAL_LOCAL_RPC_PASSWORD', username: 'fixture-user'};
      const values = yaml.load(generateValuesFiles(spec)['dogecoin-production.yaml']) as any;
      expect(values.externalSecrets).to.equal(undefined);
      expect(values.rpcPassword.value).to.equal(spec.dogecoin.clusterRpc.password);
    });

    it('projects public RPC and TSO routes while leaving controller and TLS policy to templates', () => {
      const spec = createMinimalSpec();
      spec.frontend.hosts.tso = 'tso.example.invalid';
      const files = generateValuesFiles(spec);
      const rpc = yaml.load(files['l2-reth-rpc-public-production.yaml']) as any;
      const tso = yaml.load(files['tso-service-production.yaml']) as any;
      expect(rpc.ingress.main.hosts[0].host).to.equal(spec.frontend.hosts.rpcGateway);
      expect(tso.ingress.main.hosts[0].host).to.equal('tso.example.invalid');
      for (const ingress of [rpc.ingress.main, rpc.ingress.websocket, tso.ingress.main]) {
        expect(ingress).not.to.have.property('ingressClassName');
        expect(ingress).not.to.have.property('annotations');
        expect(ingress).not.to.have.property('tls');
      }
    });

    it('pairs the default TSO image with the beta.6 pull signer ingress routes', () => {
      const files = generateValuesFiles(createMinimalSpec());
      const tso = yaml.load(files['tso-service-production.yaml']) as any;

      expect(tso.image).to.include({repository: 'dogeos69/tso-service', tag: 'v0.3.0-beta.11'});
      expect(tso.ingress.main.hosts[0].paths).to.deep.equal([
        {path: '/health', pathType: 'Exact'},
        {path: '/signer', pathType: 'Prefix'},
      ]);
    });

    it('requires an explicit WP image through validation and values generation', () => {
      for (const tag of [undefined, '', '   ']) {
        const spec = createMinimalSpec({images: {services: {withdrawalProcessor: {tag}}}})
        expect(validateDeploymentSpec(spec).errors.some(error =>
          error.path === 'images.services.withdrawalProcessor.tag')).to.equal(true)
        expect(() => generateValuesFiles(spec)).to.throw('images.services.withdrawalProcessor.tag')
      }

      const spec = createMinimalSpec()
      const values = yaml.load(generateValuesFiles(spec)['withdrawal-processor-production.yaml']) as any
      expect(values.image.tag).to.equal('test-transitions')
    })

    it('preserves an explicit TSO image override', () => {
      const image = {pullPolicy: 'IfNotPresent' as const, repository: 'registry.example.com/tso-service', tag: 'v0.3.0-beta.6-custom'};
      const files = generateValuesFiles(createMinimalSpec({images: {services: {tsoService: image, withdrawalProcessor: {tag: 'test-transitions'}}}}));
      const tso = yaml.load(files['tso-service-production.yaml']) as any;

      expect(tso.image).to.deep.equal(image);
    });

    it('projects explicit fresh-genesis intent to both replay owners and keeps validation enabled', () => {
      const spec = createMinimalSpec()
      let config = toml.parse(generateDogeConfigToml(spec)) as any
      expect(config.defaults.freshGenesisInit).to.equal(undefined)
      spec.bridge.freshGenesisInit = true
      config = toml.parse(generateDogeConfigToml(spec)) as any
      expect(config.defaults.freshGenesisInit).to.equal(true)
      const values = generateValuesFiles(spec)
      const l1i = yaml.load(values['l1-interface-production.yaml']) as any
      const wp = yaml.load(values['withdrawal-processor-production.yaml']) as any
      expect(l1i.configMaps.env.data.DOGEOS_L1_INTERFACE_REPLAY_READ__FRESH_GENESIS_INIT).to.equal('true')
      expect(l1i.configMaps.env.data.DOGEOS_L1_INTERFACE_REPLAY_READ__REQUIRE_FULL_VALIDATION).to.equal('true')
      expect(wp.env.find((entry: any) => entry.name === 'DOGEOS_WITHDRAWAL_FRESH_GENESIS_INIT')?.value).to.equal('true')
      expect(wp.env.some((entry: any) => /UTXO_MANAGER_INTERMEDIATE|TSO_TIMEOUT_MINUTES|WF_WITHDRAWAL_PARITY_V1|MAX_DEPOSITS_PER_ADVANCE_L1/.test(entry.name))).to.equal(false)
      spec.ethereumDa = {...spec.ethereumDa, l2StartBlockNumber: 1}
      expect(validateDeploymentSpec(spec).errors.some(error => error.path === 'bridge.freshGenesisInit')).to.equal(true)
      expect(() => generateValuesFiles(spec)).to.throw('snapshot continuation')
    })

    it('omits retired service charts and database projections', () => {
      const spec = createMinimalSpec();
      const config = generateConfigToml(spec);
      expect(config).not.to.match(/BRIDGE_HISTORY_DB|CHAIN_MONITOR_DB|L1_EXPLORER_DB/);
      expect(Object.keys((toml.parse(config) as any).db)).to.deep.equal(['BLOCKSCOUT_DB_CONNECTION_STRING']);
      const files = generateValuesFiles(spec);
      expect(Object.keys(files).join(' ')).not.to.match(/blockbook|bridge-history|chain-monitor|l1-explorer/);
      expect(files).to.have.property('frontends-production.yaml');
      expect(Object.values(files).join('\n')).not.to.match(/SCROLL_.*_DB_(?:CONFIG_)?DSN/);
      expect(Object.keys(files).join(' ')).not.to.match(/gas-oracle-production|admin-system-(?:backend|cron)-production|rollup-explorer-backend-production/);
    });

    it('reuses a cached service image unless the spec asks for a fresh pull', () => {
      const names = ['frontends', 'l1-interface', 'tso-service', 'withdrawal-processor'];
      const policies = (spec: DeploymentSpec) => {
        const files = generateValuesFiles(spec);
        return names.map(name => (yaml.load(files[`${name}-production.yaml`]) as any).image.pullPolicy);
      };

      expect(policies(createMinimalSpec())).to.deep.equal(names.map(() => 'IfNotPresent'));
      expect(policies(createMinimalSpec({
        images: {defaults: {pullPolicy: 'Always'}, services: {withdrawalProcessor: {tag: 'test-transitions'}}},
      }))).to.deep.equal(names.map(() => 'Always'));
    });

    it('gives the DA submitter pod longer to stop than its own drain takes', () => {
      const values = yaml.load(generateValuesFiles(createMinimalSpec())['eth-da-submitter-production.yaml']) as any;
      const drainSeconds = Number(values.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_SERVICE__SHUTDOWN_GRACE_PERIOD_SEC);

      expect(drainSeconds).to.be.greaterThan(0);
      expect(values.termination.gracePeriodSeconds).to.be.greaterThan(drainSeconds);
    });

    it('keeps public Reth RPC separate from the internal witness endpoint', () => {
      const files = generateValuesFiles(createMinimalSpec());
      const internal = yaml.load(files['l2-reth-rpc-production.yaml']) as any;
      const external = yaml.load(files['l2-reth-rpc-public-production.yaml']) as any;
      expect(internal.service.main.fullname).to.equal('l2-rpc');
      expect(internal).not.to.have.property('ingress');
      expect(internal.reth.http.api).to.include('debug');
      expect(external.reth.http.api).not.to.include('debug');
      expect(external.ingress.main.enabled).to.equal(true);
      expect(external.service.main).not.to.have.property('fullname');
    });

    it('rejects explicit retired Geth images', () => {
      const spec = createMinimalSpec();
      spec.images = {services: {l2Rpc: {repository: 'scrolltech/l2geth', tag: 'old'}}};
      expect(() => generateValuesFiles(spec)).to.throw('l2geth is retired');
    });

    it('rejects a placeholder Reth release left from the mainnet example', () => {
      const spec = createMinimalSpec();
      spec.images = {services: {l2Rpc: {repository: 'dogeos69/rollup-node', tag: 'TODO_QUALIFIED_ROLLUP_NODE_TAG'}}};
      expect(() => generateValuesFiles(spec)).to.throw('images.services.l2Rpc.tag is still the placeholder');
    });

    it('projects reviewed CubeSigner production policy evidence and key binding', () => {
      const spec = createMinimalSpec();
      spec.bridge.cubesigner!.productionPolicy = {
        policyArtifactDigest: `sha256:${'aa'.repeat(32)}`,
        policyIdentifier: 'dogeos_bridge/v1',
        programIdentityDigest: `sha256:${'cc'.repeat(32)}`,
        proofResolverAuthority: 'https://proof-policy.example.com',
        verifierIdentityDigest: `sha256:${'bb'.repeat(32)}`,
      };

      const files = generateValuesFiles(spec);
      const values = yaml.load(files['cubesigner-signer-production.yaml']) as any;
      const env = Object.fromEntries(values.env.map((item: any) => [item.name, item]));

      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_IDENTIFIER.value)
        .to.equal('dogeos_bridge/v1');
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_ARTIFACT_DIGEST.value)
        .to.equal(`sha256:${'aa'.repeat(32)}`);
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_KEY_IDENTIFIER.valueFrom)
        .to.deep.equal(env.DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID.valueFrom);
      expect(env.DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID.valueFrom.secretKeyRef.name)
        .to.equal('cubesigner-signer-env');
      expect(env.DOGEOS_CUBESIGNER_SIGNER_PROTOCOL_CONTEXT_JSON.value).to.equal('/app/protocol_context.json');
      expect(values.global.fullnameOverride).to.equal('cubesigner-signer');
      expect(values.persistence.session.secretName).to.equal('cubesigner-signer-session');
      expect(values.volumeClaimTemplates[0].name).to.equal('session-cache');
      expect(files['cubesigner-signer-production.yaml']).not.to.include('__INSTANCE_INDEX__');
      expect(values.probes).to.deep.equal({
        liveness: {
          custom: true,
          enabled: true,
          spec: {httpGet: {path: '/health', port: 'http'}},
        },
        readiness: {
          custom: true,
          enabled: true,
          spec: {httpGet: {path: '/ready', port: 'http'}},
        },
        startup: {
          custom: true,
          enabled: true,
          spec: {
            failureThreshold: 12,
            httpGet: {path: '/health', port: 'http'},
            initialDelaySeconds: 10,
            periodSeconds: 5,
          },
        },
      });
    });

    it('generates Ethereum DA submitter values instead of legacy Celestia DA services', () => {
      const spec = createMinimalSpec();
      spec.infrastructure = {
        aws: { accountId: '1', eksClusterName: 'cluster', region: 'us-west-2', secretsPrefix: 'dogeos-test' },
        bootnodeCount: 1,
        provider: 'aws',
        sequencerCount: 1,
      };
      const files = generateValuesFiles(spec);

      expect(files).to.have.property('eth-da-submitter-production.yaml');
      expect(files).to.have.property('fee-oracle-production.yaml');
      expect(files).not.to.have.property('l1-devnet-production.yaml');
      expect(files).to.have.property('withdrawal-processor-production.yaml');
      expect(files).not.to.have.property('ethereum-production.yaml');
      expect(files).not.to.have.property('celestia-node-production.yaml');
      expect(files).not.to.have.property('da-publisher-production.yaml');
      expect(files).not.to.have.property('rollup-relayer-production.yaml');
      expect(files).not.to.have.property('coordinator-api-production.yaml');
      expect(files).not.to.have.property('coordinator-cron-production.yaml');

      expect(files['eth-da-submitter-production.yaml']).to.include('DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SUBMITTER_PRIVATE_KEY');
      expect(files['eth-da-submitter-production.yaml']).to.include('dogeos-test/eth-da-submitter-secret-env');
      expect(files['eth-da-submitter-production.yaml']).to.include('DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__RPC_URL');
      expect(files['l1-interface-production.yaml']).to.include('DOGEOS_L1_INTERFACE_ETHEREUM_DA__L1_RPC_URL');
      expect(files['l1-interface-production.yaml']).not.to.include('DOGEOS_L1_INTERFACE_ETHEREUM_DA__ETH_CHAIN_ID');
      expect(files['l1-interface-production.yaml']).not.to.include('DOGEOS_L1_INTERFACE_ETHEREUM_DA__L2_CHAIN_ID');
      expect(files['l1-interface-production.yaml']).to.include('DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL');
      expect(files['l1-interface-production.yaml']).not.to.include('DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__KIND');
      expect(files['withdrawal-processor-production.yaml']).to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__INDEXER_SQLITE_PATH');
      expect(files['withdrawal-processor-production.yaml']).to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__ARTIFACT_STORE_ROOT');
      expect(files['withdrawal-processor-production.yaml']).to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__ARTIFACT_METADATA_SQLITE_PATH');
      expect(files['withdrawal-processor-production.yaml']).to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__START_BLOCK');
      expect(files['withdrawal-processor-production.yaml']).to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__BEACON_NODE__URL');
      expect(files['withdrawal-processor-production.yaml']).not.to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__KIND');
      expect(files['withdrawal-processor-production.yaml']).not.to.include('DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCES__BEACON__ENDPOINT');
      expect(files['dogecoin-production.yaml']).to.include('rpcuser: cluster-rpc-user');
      expect(files['dogecoin-production.yaml']).not.to.include('cluster-rpc-pass');
      expect(files['dogecoin-production.yaml']).not.to.include('external-rpc-user');
      expect(files['dogecoin-production.yaml']).not.to.include('external-rpc-pass');
      for (const role of ['rpc', 'bootnode', 'sequencer']) {
        expect(files).not.to.have.property(`l2-${role}-production.yaml`);
        const node = yaml.load(files[`l2-reth-${role}-production.yaml`]) as any;
        expect(node.role).to.equal(role);
        expect(node.image.repository).to.equal('dogeos69/rollup-node');
        expect(node.image.tag).to.equal('v0.3.0-beta.11@sha256:3093903e7ccf400e69083e7c3e162864b703cc00ba79d1dd790fab4f176563d1');
        expect(node.reth.l1Url).to.equal('http://l1-interface:8545');
        expect(node.reth.trustedPeers).to.equal('');
        expect(node.reth.extraArgs).not.to.include('--network.legacy-geth-header-transform');
        const pendingBlock = node.reth.extraArgs.indexOf('--rpc.pending-block');
        expect(pendingBlock).to.be.greaterThan(-1);
        expect(node.reth.extraArgs[pendingBlock + 1]).to.equal('none');
        if (role === 'sequencer') {
          expect(node.reth.extraArgs).not.to.include('--consensus.exit-on-signer-rotation');
        } else {
          expect(node.reth.extraArgs).to.include('--consensus.exit-on-signer-rotation');
        }

        expect(node).not.to.have.property('configMaps');
      }

      const preinstalls = yaml.load(files['preinstalls-production.yaml']) as any;
      expect(preinstalls.configMaps['preinstalls-env'].data).to.deep.equal({L2_RPC_ENDPOINT: 'http://l2-rpc:8545'});
      expect(preinstalls.envFrom).to.deep.include({secretRef: {name: 'preinstalls-secret-env'}});
      expect(preinstalls.externalSecrets['preinstalls-secret-env'].data).to.deep.equal([{
        remoteRef: {key: 'dogeos-test/preinstalls-secret-env', property: 'PRIV_KEY'}, secretKey: 'PRIV_KEY',
      }]);
      // Image and source-verification policy belong to the SDK values template.
      expect(preinstalls).not.to.have.property('image');
      expect(preinstalls).not.to.have.property('verify');

      const contractsValues = yaml.load(files['contracts-production.yaml']) as any;
      expect(contractsValues.image).to.include({repository: DOCKER_REPOSITORY, tag: `deploy-${CONTRACTS_DOCKER_DEFAULT_TAG}`});
      expect(contractsValues.configMaps['contracts-deployment-env'].data).to.deep.equal({
        BATCH_SIZE: '10',
        CHAIN_ID_L1: String((toml.parse(generateConfigToml(spec)) as any).general.CHAIN_ID_L1), CHAIN_ID_L2: String(spec.network.l2ChainId),
        ETH_GAS_PRICE: '840000000000',
        L1_RPC_ENDPOINT: 'http://l1-interface:8545', L2_RPC_ENDPOINT: 'http://l2-rpc:8545',
      });
      expect(contractsValues.envFrom).to.deep.include({configMapRef: {name: 'contracts-deployment-env'}});
      expect(contractsValues.externalSecrets['contracts-secret-env'].data).to.deep.equal([{
        remoteRef: {key: 'dogeos-test/contracts-secret-env', property: 'DEPLOYER_PRIVATE_KEY'},
        secretKey: 'DEPLOYER_PRIVATE_KEY',
      }]);

      const submitterValues = yaml.load(files['eth-da-submitter-production.yaml']) as any;
      const submitterEnv = submitterValues.configMaps.env.data;
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_PROTOCOL_CONTEXT_JSON).to.equal('/app/protocol_context.json');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_JSON_PATH).to.equal('/app/genesis/genesis.json');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_WITHDRAW_ROOT');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_RELAYED_DEPOSIT_QUEUE_HASH');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_L2_GAS_PER_CHUNK');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__MAX_FEE_PER_GAS_WEI).to.equal('1000000000000');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__MAX_BLOB_BASE_FEE_WEI).to.equal('1000000000000');

      const l1InterfaceValuesForRuntime = yaml.load(files['l1-interface-production.yaml']) as any;
      const l1InterfaceRuntimeEnv = l1InterfaceValuesForRuntime.configMaps.env.data;
      expect(l1InterfaceValuesForRuntime).not.to.have.property('probes');
      expect(l1InterfaceRuntimeEnv.DOGEOS_L1_INTERFACE_L1_GAS_LIMIT).to.equal('30000000');
      expect(l1InterfaceRuntimeEnv.DOGEOS_L1_INTERFACE_REPLAY_READ__MAINTAINER_ENABLED).to.equal('true');
      expect(l1InterfaceRuntimeEnv.DOGEOS_L1_INTERFACE_REPLAY_READ__REQUIRE_FULL_VALIDATION).to.equal('true');

      const withdrawalValuesForRuntime = yaml.load(files['withdrawal-processor-production.yaml']) as any;
      const withdrawalRuntimeEnv = Object.fromEntries(withdrawalValuesForRuntime.env.map((item: any) => [item.name, item.value]));
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_INITIAL_BRIDGE_REDEEM_SCRIPT_HEX).to.equal('');
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_MAX_WITHDRAWAL_OUTPUTS_PER_TX).to.equal('256');
      expect(withdrawalRuntimeEnv).not.to.have.property('DOGEOS_WITHDRAWAL_MAX_DEPOSITS_PER_ADVANCE_L1');
      expect(withdrawalRuntimeEnv).not.to.have.property('DOGEOS_WITHDRAWAL_CLEANUP_TIMEOUT_SECS');
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_TRANSITIONS__ADVANCE_L1).to.equal('true');
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_TRANSITIONS__ADVANCE_L2).to.equal('true');
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_TRANSITIONS__ROTATE_KEY).to.equal('true');
      expect(withdrawalRuntimeEnv.DOGEOS_WITHDRAWAL_TRANSITIONS__ROTATE_SEQUENCER_SIGNER).to.equal('false');
      expect(Object.keys(withdrawalRuntimeEnv).filter(key => key.endsWith('_V2'))).to.deep.equal([]);
      expect(withdrawalRuntimeEnv).not.to.have.property('DOGEOS_WITHDRAWAL_COORDINATOR_POLL_INTERVAL_SECS');
      expect(Object.fromEntries(Object.entries(withdrawalRuntimeEnv).filter(([key]) => key.startsWith('DOGEOS_WITHDRAWAL_PROOF_')))).to.deep.equal({});
      expect(withdrawalValuesForRuntime.withdrawalProof.enabled).to.equal(false);
      expect(withdrawalValuesForRuntime.withdrawalProof.mode).to.equal(undefined);
      expect(withdrawalValuesForRuntime.withdrawalProof.provingMode).to.equal(undefined);
      expect(withdrawalValuesForRuntime.configMaps.config.data?.['WithdrawalProcessor.toml']).to.equal(undefined);
      expect(withdrawalValuesForRuntime.args).to.deep.equal(['--config', '/app/config/WithdrawalProcessor.toml']);
      expect(withdrawalValuesForRuntime.persistence['withdrawal-processor-config']).to.include({
        enabled: true,
        mountPath: '/app/config/WithdrawalProcessor.toml',
        subPath: 'WithdrawalProcessor.toml',
        type: 'configMap',
      });
      expect(withdrawalRuntimeEnv).not.to.have.property('DOGEOS_WITHDRAWAL_UTXO_MANAGER_INTERMEDIATE__BRIDGE_STRATEGY__STRATEGY');
      expect(withdrawalValuesForRuntime.externalSecrets['withdrawal-processor-secret-env'].data.map((item: any) => item.secretKey))
        .to.include.members([
          'DOGEOS_WITHDRAWAL_DOGECOIN_RPC_USER',
          'DOGEOS_WITHDRAWAL_DOGECOIN_RPC_PASS',
          'DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY',
          'DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY',
        ]);

      const tsoValues = yaml.load(files['tso-service-production.yaml']) as any;
      expect(tsoValues.ingress.main).not.to.have.property('annotations');
      const tsoEnv = Object.fromEntries(tsoValues.env.map((item: any) => [item.name, item.value]));
      expect(tsoEnv.TIMEOUT_CHECK_INTERVAL_SECONDS).to.equal('60');
      expect(tsoEnv).not.to.have.property('TSO_CORRECTNESS_MAX_PSBT_BASE64_LEN');
      expect(tsoEnv).not.to.have.property('TSO_CUBESIGNER_MAX_PSBT_BASE64_LEN');

      const cubesignerValues = yaml.load(files['cubesigner-signer-production.yaml']) as any;
      const cubesignerEnv = Object.fromEntries(cubesignerValues.env.map((item: any) => [item.name, item.value]));
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_LOG_LEVEL).to.equal('info');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_POLL_INTERVAL).to.equal('500');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_PROTOCOL_CONTEXT_JSON).to.equal('/app/protocol_context.json');
      expect(cubesignerEnv).not.to.have.property('DOGEOS_CUBESIGNER_SIGNER_MAX_PSBT_BASE64_LEN');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_MAX_SIGN_REQUEST_JSON_BYTES).to.equal('262144');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_MAX_CUBESIGNER_REQUEST_JSON_BYTES).to.equal('393216');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_MAX_CUBESIGNER_RESPONSE_JSON_BYTES).to.equal('393216');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_MODE).to.equal('production_verifier_key_policy');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_SDK_VERSION).to.equal('0.4.281');
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_PRODUCTION_POLICY_REQUEST_CONTRACT)
        .to.equal('dogeos-cubesigner-compact-psbt-bridge-proof-ref-v1-sign-all-scripts-false-unprefixed-hex-explain-v3');
      expect(cubesignerValues.serviceMonitor).to.deep.equal({
        main: {
          enabled: true,
          endpoints: [{interval: '10s', port: 'http', scrapeTimeout: '5s'}],
          labels: {release: 'scroll-sdk'},
          serviceName: '{{ include "scroll.common.lib.chart.names.fullname" $ }}',
        },
      });
      expect(cubesignerEnv.DOGEOS_CUBESIGNER_SIGNER_SIGNATURE_MODE).to.equal('ecdsa');
      expect(cubesignerEnv).not.to.have.property('CUBESIGNER_MAX_PSBT_BASE64_LEN');

      const feeOracleValues = yaml.load(files['fee-oracle-production.yaml']) as any;
      const feeOracleEnv = feeOracleValues.configMaps.env.data;
      expect(feeOracleEnv.DOGEOS_FEE_ORACLE_ETHEREUM_DA__ETH_RPC_URL).to.equal(undefined);
      expect(feeOracleEnv.DOGEOS_FEE_ORACLE_L2__CHAIN_ID).to.equal(String(spec.network.l2ChainId));
      expect(feeOracleEnv.DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE).to.equal('live');
      expect(feeOracleEnv.DOGEOS_FEE_ORACLE_L2__CONFIRMATIONS).to.equal('1');
      expect(feeOracleEnv).not.to.have.property('DOGEOS_FEE_ORACLE_ETHEREUM_DA__GAS_ORACLE__FORMULA');
      expect(feeOracleEnv).not.to.have.property('DOGEOS_FEE_ORACLE_ETHEREUM_DA__UPDATE_POLICY__PRICE_UNAVAILABLE_FALLBACK');
      expect(feeOracleValues.envFrom).to.deep.equal([
        { configMapRef: { name: 'fee-oracle-env' } },
        { secretRef: { name: 'fee-oracle-secret-env' } },
      ]);
      expect(feeOracleValues).not.to.have.property('probes');
      expect(files['fee-oracle-production.yaml']).not.to.include('DOGEOS_FEE_ORACLE_DOGECOIN__');
      expect(files['fee-oracle-production.yaml']).not.to.include('DOGEOS_FEE_ORACLE_CELESTIA__');
      expect(files['fee-oracle-production.yaml']).not.to.include('FEE_ORACLE_DOGE_RPC_URL');
      expect(feeOracleValues.externalSecrets['fee-oracle-secret-env'].data[0].secretKey).to.equal('DOGEOS_FEE_ORACLE_ETHEREUM_DA__ETH_RPC_URL');
    });

    it('generates proof-coordinator production values from deployment scalars', () => {
      const spec = createMinimalSpec();
      spec.infrastructure = {
        aws: { accountId: '123456789012', eksClusterName: 'cluster', region: 'us-west-2', secretsPrefix: 'dogeos-test' },
        bootnodeCount: 1,
        provider: 'aws',
        sequencerCount: 1,
      };
      spec.proofArtifacts!.s3!.endpointUrl = 'http://minio.scrollsdk:9000';
      spec.proofCoordinator = {
        artifactStore: {publicS3EndpointUrl: 'https://proof-artifacts.example.com'},
        proofWorkBaseUrl: 'http://withdrawal-processor:3000',
        s3AuthMode: 'irsa',
        serviceAccount: {
          annotations: {
            'eks.amazonaws.com/role-arn': 'arn:aws:iam::123456789012:role/proof-coordinator',
          },
        },
        withdrawalProcessorServiceAccount: {
          annotations: {
            'eks.amazonaws.com/role-arn': 'arn:aws:iam::123456789012:role/withdrawal-processor-proof',
          },
          name: 'withdrawal-processor',
        },
      };
      spec.proofTopology = createProofTopology('production');
      spec.images = {
        services: {
          proofCoordinator: {
            repository: 'ghcr.io/dogeos/proof-coordinator',
            tag: 'v1.2.3',
          },
          withdrawalProcessor: {tag: 'test-transitions'},
        },
      };

      const files = generateValuesFiles(spec);
      expect(files).to.have.property('proof-coordinator-production.yaml');

      const values = yaml.load(files['proof-coordinator-production.yaml']) as any;
      const env = Object.fromEntries(values.env.map((item: any) => [item.name, item.value]));

      expect(values.controller.replicas).to.equal(1);
      expect(values.image).to.deep.equal({
        pullPolicy: 'IfNotPresent',
        repository: 'ghcr.io/dogeos/proof-coordinator',
        tag: 'v1.2.3',
      });
      expect(values.service.main.enabled).to.equal(true);
      expect(values.service.main.ports.prover.enabled).to.equal(true);
      expect(values.serviceMonitor.main).to.deep.equal({
        enabled: true,
        endpoints: [{interval: '1m', path: '/metrics', port: 'prover', scheme: 'http', scrapeTimeout: '10s'}],
      });
      expect(values.persistence['protocol-context']).to.include({
        mountPath: '/app/protocol_context.json',
        name: 'protocol-context-config',
        readOnly: true,
        subPath: 'protocol_context.json',
      });
      expect(values.persistence.genesis).to.include({
        mountPath: '/app/genesis/genesis.json',
        name: 'genesis-config',
        readOnly: true,
        subPath: 'genesis.json',
      });
      expect(values.persistence.secrets.mountPath).to.equal('/app/secrets');
      expect(values.persistence.secrets).not.to.have.property('name');
      expect(values.serviceAccount).not.to.have.property('name');
      expect(values).not.to.have.property('global');
      expect(values).not.to.have.property('probes');
      expect(values.serviceAccount.annotations['eks.amazonaws.com/role-arn'])
        .to.equal('arn:aws:iam::123456789012:role/proof-coordinator');
      expect(env.DOGEOS_PROOF_COORDINATOR_PROOF_WORK_BASE_URL).to.equal('http://withdrawal-processor:3000');
      expect(env.DOGEOS_PROOF_COORDINATOR_PROTOCOL_CONTEXT_JSON).to.equal('/app/protocol_context.json');
      expect(env.DOGEOS_PROOF_COORDINATOR_ALLOW_INSECURE_HTTP).to.equal('true');
      expect(env.DOGEOS_PROOF_COORDINATOR_COORDINATOR_ID).to.equal('proof-coordinator');
      expect(env.DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__BUCKET).to.equal('dogeos-proofs');
      expect(env.DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__REGION).to.equal('us-west-2');
      expect(env.DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__KEY_PREFIX).to.equal('proof-topology');
      expect(env.DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__FORCE_PATH_STYLE).to.equal('true');
      expect(env.DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__ENDPOINT_URL).to.equal('http://minio.scrollsdk:9000');
      expect(env.DOGEOS_PROOF_COORDINATOR_PROVER_API__PUBLIC_S3_ENDPOINT_URL).to.equal('https://proof-artifacts.example.com');
      expect(values.externalSecrets.secrets.secretRegion).to.equal('us-west-2');
      expect(values.externalSecrets.secrets.data.map((item: any) => item.secretKey))
        .to.deep.equal(['proof-work-token', 'prover-worker-token']);

      expect(values.proofCoordinator.config.required).to.equal(true);
      expect(values).not.to.have.property('configMaps');

      const withdrawalValues = yaml.load(files['withdrawal-processor-production.yaml']) as any;
      expect(withdrawalValues.withdrawalProof).to.deep.include({
        enabled: true,
        s3AuthMode: 'irsa',
      });
      expect(withdrawalValues.serviceAccount).to.deep.equal({
        annotations: {
          'eks.amazonaws.com/role-arn': 'arn:aws:iam::123456789012:role/withdrawal-processor-proof',
        },
        create: true,
        name: 'withdrawal-processor',
      });
    });

    it('prepares mode-independent proof-coordinator values in disabled mode', () => {
      const spec = createMinimalSpec({
        proofCoordinator: {
          s3AuthMode: 'ambient',
        },
        proofTopology: createProofTopology(),
      });

      const files = generateValuesFiles(spec);
      const coordinatorValues = yaml.load(files['proof-coordinator-production.yaml']) as any;
      const withdrawalValues = yaml.load(files['withdrawal-processor-production.yaml']) as any;

      expect(coordinatorValues.controller.replicas).to.equal(1);
      expect(coordinatorValues.env).to.deep.include({
        name: 'DOGEOS_PROOF_COORDINATOR_ARTIFACT_STORE__BUCKET',
        value: 'dogeos-proofs',
      });
      expect(withdrawalValues.withdrawalProof).to.deep.include({
        enabled: false,
        s3AuthMode: 'ambient',
      });
      expect(withdrawalValues.withdrawalProof).not.to.have.property('mode');
      expect(withdrawalValues.withdrawalProof).not.to.have.property('provingMode');
    });

    it('generates l1-interface genesis and indexer heights independently', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.indexerStartHeight = 8_200_000;
      spec.dogecoin.l1GenesisBlock = 8_208_200;

      const files = generateValuesFiles(spec);
      const l1InterfaceValues = yaml.load(files['l1-interface-production.yaml']) as any;
      const envData = l1InterfaceValues.configMaps.env.data;

      expect(envData.DOGEOS_L1_INTERFACE_L1_GENESIS_BLOCK).to.equal('8208200');
      expect(envData.DOGEOS_L1_INTERFACE_DOGECOIN_INDEXER__START_HEIGHT).to.equal('8200000');
    });

    it('leaves batch compression to the template unless explicitly configured', () => {
      const defaultSpec = createMinimalSpec();
      const defaultFiles = generateValuesFiles(defaultSpec);
      const defaultSubmitterValues = yaml.load(defaultFiles['eth-da-submitter-production.yaml']) as any;

      expect(defaultSubmitterValues.configMaps.env.data).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__COMPRESSION');
      const explicitSpec = createMinimalSpec();
      explicitSpec.ethereumDa!.batch = { compression: 'none' };
      const explicitFiles = generateValuesFiles(explicitSpec);
      const explicitSubmitterValues = yaml.load(explicitFiles['eth-da-submitter-production.yaml']) as any;

      expect(explicitSubmitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_BATCH__COMPRESSION).to.equal('none');
    });

    it('generates Ethereum DA cutover, publish, and L2 bootstrap values without the retired sidecar', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa = {
        ...spec.ethereumDa!,
        batch: {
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
        },
        l2StartBlockNumber: 2_898_792,
        publish: {
          allowLivenessBudgetOverride: true,
          maxBatchWait: '60s',
          maxBlobsPerTx: 6,
          targetBlobsPerTx: 2,
        },
      };

      const files = generateValuesFiles(spec);
      const submitterValues = yaml.load(files['eth-da-submitter-production.yaml']) as any;
      const submitterEnv = submitterValues.configMaps.env.data;

      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_L2__START_BLOCK_NUMBER).to.equal('2898792');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_BATCH_HASH');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__GENESIS_WITHDRAW_ROOT');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__LAST_BATCH_INDEX).to.equal('4379');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__ENDPOINT_BLOCK_HASH).to.equal('0x3333333333333333333333333333333333333333333333333333333333333333');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__CUTOVER__STATE_ROOT');
      expect(submitterEnv).not.to.have.property('DOGEOS_ETH_DA_SUBMITTER_BATCH__INITIAL_BATCH_SIDECAR_JSON');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_BATCH__MAX_L2_GAS_PER_CHUNK).to.equal('30000000');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__MAX_BATCH_WAIT).to.equal('60s');
      expect(submitterEnv.DOGEOS_ETH_DA_SUBMITTER_PUBLISH__TARGET_BLOBS_PER_TX).to.equal('2');
      expect(submitterValues.configMaps).not.to.have.property('initial-batch');
      expect(submitterValues.persistence).not.to.have.property('initial-batch');

      const l1InterfaceValues = yaml.load(files['l1-interface-production.yaml']) as any;
      expect(l1InterfaceValues.configMaps.env.data.DOGEOS_L1_INTERFACE_REPLAY_READ__L2_BOOTSTRAP_NEXT_STARTING_BLOCK_HEIGHT).to.equal('2898792');

      const withdrawalValues = yaml.load(files['withdrawal-processor-production.yaml']) as any;
      const withdrawalEnv = Object.fromEntries(withdrawalValues.env.map((item: any) => [item.name, item.value]));
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_L2_BOOTSTRAP_NEXT_STARTING_BLOCK_HEIGHT).to.equal('2898792');

      const dogeConfig = toml.parse(generateDogeConfigToml(spec)) as any;
      expect(dogeConfig.ethereumDa.l2StartBlockNumber).to.equal(2_898_792);
      expect(dogeConfig.ethereumDa.batch.maxL2GasPerChunk).to.equal(30_000_000);
      expect(dogeConfig.ethereumDa.batch).not.to.have.property('initialBatchSidecarJson');
      expect(dogeConfig.ethereumDa.publish.targetBlobsPerTx).to.equal(2);
      expect(dogeConfig.defaults.l2BootstrapNextStartingBlockHeight).to.equal('2898792');
    });

    it('generates Ethereum DA S3 upload and readback env', () => {
      const spec = createMinimalSpec();
      spec.ethereumDa!.blobArchive = {
        s3: {
          bucket: 'dogeos-da',
          enabled: true,
          keyPrefix: 'devnet/eth-da/blobs/v1',
          maxRetries: 5,
          publicBaseUrl: 'https://dogeos-da.s3.us-east-1.amazonaws.com/',
          region: 'us-east-1',
          timeoutMs: 15_000,
          treatForbiddenAsMissing: false,
        },
      };

      const files = generateValuesFiles(spec);
      const submitterValues = yaml.load(files['eth-da-submitter-production.yaml']) as any;
      const l1InterfaceValues = yaml.load(files['l1-interface-production.yaml']) as any;
      const withdrawalValues = yaml.load(files['withdrawal-processor-production.yaml']) as any;
      const withdrawalEnv = Object.fromEntries(withdrawalValues.env.map((item: any) => [item.name, item.value]));

      expect(submitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_S3__ENABLED).to.equal('true');
      expect(submitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_S3__BUCKET).to.equal('dogeos-da');
      expect(submitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_S3__REGION).to.equal('us-east-1');
      expect(submitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1');
      expect(submitterValues.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_S3__MAX_RETRIES).to.equal('5');
      expect(l1InterfaceValues.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1');
      expect(l1InterfaceValues.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/');
      expect(l1InterfaceValues.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TIMEOUT_MS).to.equal('15000');
      expect(l1InterfaceValues.configMaps.env.data.DOGEOS_L1_INTERFACE_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TREAT_FORBIDDEN_AS_MISSING).to.equal('false');
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__KEY_PREFIX).to.equal('devnet/eth-da/blobs/v1');
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__URL).to.equal('https://dogeos-da.s3.us-east-1.amazonaws.com/');
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TIMEOUT_MS).to.equal('15000');
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_ETHEREUM_DA__BLOB_SOURCE__AWS_S3__TREAT_FORBIDDEN_AS_MISSING).to.equal('false');
    });

    for (const chain of ['devnet', 'sepolia', 'mainnet'] as const) {
      it(`omits retired WP finality settings from generated ${chain} configs and values`, () => {
        const spec = createMinimalSpec();
        spec.ethereumDa = {...spec.ethereumDa, chain, confirmationDepth: chain === 'mainnet' ? 8 : 2, finalizationDepth: chain === 'mainnet' ? 8 : 96};
        const dogeConfig = toml.parse(generateDogeConfigToml(spec)) as any;
        expect(dogeConfig.ethereumDa).not.to.have.property('minFinality');
        const files = generateValuesFiles(spec);
        const wp = yaml.load(files['withdrawal-processor-production.yaml']) as any;
        const env = Object.fromEntries(wp.env.map((item: any) => [item.name, item.value]));
        expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_ETHEREUM_DA__MIN_FINALITY');
        expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__SAFE_DEPTH');
        expect(env).not.to.have.property('DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__FINALIZED_DEPTH');
        expect(env.DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__INGEST_DEPTH).to.equal('1');
        const da = yaml.load(files['eth-da-submitter-production.yaml']) as any;
        expect(da.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__CONFIRMATION_DEPTH).to.equal(chain === 'mainnet' ? '8' : '2');
        expect(da.configMaps.env.data.DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__FINALIZATION_DEPTH).to.equal(chain === 'mainnet' ? '8' : '96');
      });
    }

    it('uses Ethereum DA inbox worker start block for withdrawal processor values', () => {
      const spec = createMinimalSpec();
      spec.dogecoin.indexerStartHeight = 8_200_000;
      spec.ethereumDa!.inboxWorker = { startBlock: 12_345_678 };

      const files = generateValuesFiles(spec);
      const withdrawalValues = yaml.load(files['withdrawal-processor-production.yaml']) as any;
      const withdrawalEnv = Object.fromEntries(withdrawalValues.env.map((item: any) => [item.name, item.value]));

      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_DOGECOIN_INDEXER__START_HEIGHT).to.equal('8200000');
      expect(withdrawalEnv.DOGEOS_WITHDRAWAL_ETHEREUM_DA__INBOX_WORKER__START_BLOCK).to.equal('12345678');
    });

    it('does not generate attestation-signer Helm values', () => {
      const spec = createMinimalSpec();
      const files = generateValuesFiles(spec);
      expect(files).not.to.have.property('attestation-signer-production.yaml');
    });
  });

  describe('loadDeploymentSpec', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deployment-spec-test-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { force: true, recursive: true });
    });

    it('loads and parses a valid YAML spec', () => {
      const specPath = path.join(tempDir, 'spec.yaml');
      const yamlContent = `
version: "1.0"
metadata:
  name: test
  environment: testnet
`;
      fs.writeFileSync(specPath, yamlContent);

      const spec = loadDeploymentSpec(specPath);
      expect(spec.version).to.equal('1.0');
      expect(spec.metadata?.name).to.equal('test');
    });

    it('throws when version field is missing', () => {
      const specPath = path.join(tempDir, 'spec.yaml');
      fs.writeFileSync(specPath, 'metadata:\n  name: test\n');

      expect(() => loadDeploymentSpec(specPath)).to.throw('DeploymentSpec must have a version field');
    });

    it('throws when file does not exist', () => {
      expect(() => loadDeploymentSpec('/nonexistent/path.yaml')).to.throw();
    });
  });

  describe('writeGeneratedConfigs', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-configs-test-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { force: true, recursive: true });
    });

    it('writes all config files to output directory', () => {
      const configs = {
        'config.toml': '[general]\nkey = "value"\n',
        'doge-config.toml': '[wallet]\npath = ".data/doge-wallet-testnet.json"\n',
        'protocol_seed.toml': '[protocol]\nprotocol_version = 1\n',
        'setup_defaults.toml': 'seed_string = "test"\n',
      };

      writeGeneratedConfigs(configs, tempDir);

      expect(fs.existsSync(path.join(tempDir, 'config.toml'))).to.be.true;
      expect(fs.existsSync(path.join(tempDir, '.data', 'doge-config.toml'))).to.be.true;
      expect(fs.existsSync(path.join(tempDir, '.data', 'setup_defaults.toml'))).to.be.true;
      expect(fs.existsSync(path.join(tempDir, '.data', 'protocol_seed.toml'))).to.be.true;

      const configContent = fs.readFileSync(path.join(tempDir, 'config.toml'), 'utf8');
      expect(configContent).to.include('key = "value"');
    });

    it('creates output directory if it does not exist', () => {
      const newDir = path.join(tempDir, 'nested', 'dir');
      const configs = {
        'config.toml': 'content',
        'doge-config.toml': 'content',
        'protocol_seed.toml': 'content',
        'setup_defaults.toml': 'content',
      };

      writeGeneratedConfigs(configs, newDir);

      expect(fs.existsSync(newDir)).to.be.true;
      expect(fs.existsSync(path.join(newDir, 'config.toml'))).to.be.true;
    });

    it('uses custom doge config path when specified', () => {
      const customDogeDir = path.join(tempDir, 'custom-doge');
      const configs = {
        'config.toml': 'content',
        'doge-config.toml': 'doge content',
        'protocol_seed.toml': 'protocol content',
        'setup_defaults.toml': 'setup content',
      };

      writeGeneratedConfigs(configs, tempDir, customDogeDir);

      expect(fs.existsSync(path.join(customDogeDir, 'doge-config.toml'))).to.be.true;
      expect(fs.existsSync(path.join(customDogeDir, 'setup_defaults.toml'))).to.be.true;
      expect(fs.existsSync(path.join(customDogeDir, 'protocol_seed.toml'))).to.be.true;
    });
  });
});


describe('monitoring template projection', () => {
  it('requires the complete operator template and preserves its unrelated values', () => {
    const spec = createMinimalSpec({monitoring: {slack: {enabled: true}}})
    expect(() => generateValuesFiles(spec)).to.throw('requires values/scroll-monitor-production.yaml')
    const template = {balanceMonitoring: {feeWallet: {minimumDoge: 456}}, diskAlerts: {warningFor: '7m'}, grafana: {resources: {limits: {memory: '3Gi'}}}}
    const files = generateValuesFiles(spec, yaml.dump(template))
    const monitor = yaml.load(files['scroll-monitor-production.yaml']) as any
    expect(monitor.grafana.resources).to.deep.equal(template.grafana.resources)
    expect(monitor.diskAlerts).to.deep.equal(template.diskAlerts)
    expect(monitor.balanceMonitoring.feeWallet).to.deep.equal(template.balanceMonitoring.feeWallet)
    expect(monitor.serviceAlerts.cubesignerPolicyMode).eq('production_verifier_key_policy')
    expect(monitor.grafana.envValueFrom.DOGEOS_SLACK_WEBHOOK_URL.secretKeyRef.name).to.equal('scroll-monitor-slack')
    expect((toml.parse(generateDogeConfigToml(spec)) as any).monitoring).to.deep.equal(spec.monitoring)
  })

  it('projects explicit transport-only policy even without Slack intent', () => {
    const spec = createMinimalSpec()
    spec.bridge.cubesigner = {mode: 'transport_only', roles: []}
    const files = generateValuesFiles(spec, 'serviceAlerts: {enabled: true}\n')
    const monitor = yaml.load(files['scroll-monitor-production.yaml']) as any
    expect(monitor.serviceAlerts).to.deep.equal({cubesignerPolicyMode: 'transport_only', enabled: true})
  })
})
