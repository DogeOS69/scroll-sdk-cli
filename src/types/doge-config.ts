import type {CubesignerExpectedPolicyInputs, CubesignerPolicyMode, CubesignerPolicyReceiptInputs} from '../utils/cubesigner-policy-receipts.js'
import type {DeploymentKitPublication} from '../utils/deployment-kit-record.js'
import type {EthereumDaRuntimeConfig} from '../utils/ethereum-da-runtime.js'
import type {BootnodePublicP2p, DeploymentIdentityIntent, ProofCoordinatorConfig} from './deployment-spec.js'
import type {DstackControllerConfig} from './dstack-controller.js'
import type {ProofTopologySpec} from './proof-topology.js'

export type Network = 'mainnet' | 'regtest' | 'testnet'

export interface CubesignerKey {
  key_id: string
  key_type: string
  material_id: string
  /** CubeSigner CLI/API output preserved verbatim for operator reconciliation. */
  public_key: string
  /** dogeos-core canonical 33-byte compressed SEC1 representation. */
  public_key_compressed?: string
  purpose: string
}

export interface CubesignerRole {
  keys: CubesignerKey[]
  name: string
  role_id: string
}

export interface CubesignerProductionPolicy {
  liveEvidenceReportDigest?: string
  liveEvidenceReportPath?: string
  policyArtifactDigest: string
  policyIdentifier: string
  programIdentityDigest: string
  proofResolverAuthority: string
  verifierIdentityDigest: string
}

export interface DogeConfig {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any
  accounts?: {
    L1_COMMIT_SENDER_ADDR?: string
    L1_COMMIT_SENDER_PRIVATE_KEY?: string
    L2_GAS_ORACLE_SENDER_ADDR?: string
    L2_GAS_ORACLE_SENDER_PRIVATE_KEY?: string
  }
  attestationSigner?: {
    activeSignerIds: string[]
    /** Legacy in-cluster provisioning only; absent for external signers. */
    backend?: 'aws_kms' | 'local'
    /** The published deployment kit for the external signers; see deployment-kit-record.ts. */
    deploymentKit?: DeploymentKitPublication
    /**
     * Partner-operated signers imported from attestation-signer descriptors.
     * The bridge operator never deploys these. publicKeys enter the bridge
     * redeem script; both keys are pinned in the TSO signer directory, and the
     * signers dial out to the TSO (pull delivery, no endpoint).
     */
    external?: Array<{
      id: string
      publicKey: string
      /** ML-DSA-65 transport key, pinned with transportPubkey (dogeos-core #2018). */
      transportMldsaPubkey: string
      transportPubkey: string
    }>
    /** Legacy in-cluster provisioning only; absent for external signers. */
    instances?: Array<{
      expectedSignerId: string
      id: string
      index: number
      kmsKeyId?: string
      releaseName: string
      roleArn?: string
      serviceAccount: string
    }>
    /** 'external' = partner-operated signers (descriptor-imported); legacy in-cluster configs omit this. */
    kms?: {
      awsProfile?: string
      eksCluster?: string
      instances: Array<{
        expectedSignerId: string
        index: number
        kmsKeyId: string
        roleArn: string
        serviceAccount: string
      }>
      namespace?: string
      networkAlias?: string
      region: string
    }
    mode?: 'external'
    /** Legacy in-cluster provisioning only; absent for external signers. */
    profile?: 'production-kms' | 'staging-kms' | 'staging-local'
    threshold: number
  }
  bootnodePublicP2p?: BootnodePublicP2p[]
  bootnodeReth?: {
    instances?: Array<{
      enodeUrl?: string
      index: number
      nodekey?: {
        privateKey?: string
        secretMode?: 'external-secret' | 'plain'
      }
    }>
  }
  bridgeHistory?: {enabled: boolean}
  cubesigner?: {
    expectedPolicy?: CubesignerExpectedPolicyInputs
    mode?: CubesignerPolicyMode
    policyReceipts?: CubesignerPolicyReceiptInputs
    productionPolicy?: CubesignerProductionPolicy
    roles: CubesignerRole[]
    /** From bridge.cubesigner.runtimeSessionLifetimeSeconds; absent means the 30-day default. */
    runtimeSessionLifetimeSeconds?: number
  }
  da?: {
    celestiaIndexerStartBlock: string,
    celestiaMnemonic: string,
    daNamespace: string,
    signerAddress: string,
    // rpcUrl: string,
    tendermintRpcUrl: string,
  }
  defaults?: {
    dogecoinIndexerStartHeight?: string
    ethereumDaEmbeddedIndexerStartBlock?: string
    /** Explicit fresh-bridge replay initialization; never inferred from a missing DB. */
    freshGenesisInit?: boolean
    l1GenesisBlock?: string
    l2BootstrapNextStartingBlockHeight?: string
    /**
     * The genesis sequencer seed is a P2PKH output and the chain moves output 0
     * to the sequencing 2-of-2 (Withdrawal Processor `migrate_sequencer_two_of_two`).
     * Set by helper funding; once set it stays set.
     */
    migrateSequencerTwoOfTwo?: boolean
  }
  dogecoinClusterRpc?: {
    password?: string // for dogecoin that deploy on cluster
    username?: string // for dogecoin that deploy on cluster
  }
  /** Public Helm deployment inputs; credentials remain in referenced Kubernetes Secrets. */
  dstackController?: DstackControllerConfig

  ethereumDa?: {
    batch?: {
      compression?: 'auto' | 'none'
      cutover?: {
        /** Block hash (not state root) of the last L2 block in batch `lastBatchIndex`. */
        endpointBlockHash: string
        lastBatchHash: string
        lastBatchIndex: number | string
        nextRelayedDepositIndex: number | string
        nextWithdrawIndex: number | string
        relayedDepositQueueHash: string
        /** @deprecated Replaced by endpointBlockHash (Core beta.9); retained only to diagnose stale config. */
        stateRoot?: string
        withdrawRoot: string
      }
      genesisBatchHash?: string
      genesisNextRelayedDepositIndex?: number | string
      genesisNextWithdrawIndex?: number | string
      genesisRelayedDepositQueueHash?: string
      genesisStateRoot?: string
      genesisWithdrawRoot?: string
      /** @deprecated Rejected by current dogeos-core; retained only to diagnose stale config. */
      initialBatchSidecarJson?: string
      maxBlocksPerChunk?: number | string
      maxChunksPerBatch?: number | string
      maxL2GasPerChunk?: number | string
      maxUncompressedBatchBytesSize?: number | string
      minCodecVersion?: number | string
    }
    beaconRpcUrl?: string
    blobArchive?: {
      s3?: {
        bucket?: string
        enabled?: boolean | string
        endpointUrl?: string
        forcePathStyle?: boolean | string
        initialBackoffMs?: number | string
        keyPrefix?: string
        maxBackoffMs?: number | string
        maxRetries?: number | string
        pollIntervalMs?: number | string
        publicBaseUrl?: string
        region?: string
        timeoutMs?: number | string
        treatForbiddenAsMissing?: boolean | string
        uploadingTimeoutMs?: number | string
      }
    }
    chain?: 'devnet' | 'mainnet' | 'sepolia'
    chainId?: string
    l2StartBlockNumber?: number | string
    publish?: {
      allowLivenessBudgetOverride?: boolean | string
      budgetWindow?: string
      feeSpikeTiers?: Array<{maxWait: string; minRatio: number}>
      highBacklogThreshold?: number | string
      maxBatchWait?: string
      maxBlobsPerTx?: number | string
      maxLivenessDelay?: string
      maxPendingBlobTxs?: number | string
      targetBlobsPerTx?: number | string
    }
    submitterRpcUrl?: string
  } & EthereumDaRuntimeConfig
  ethereumRpcSecretStore?: {awsRegion?: string; gcpProject?: string; prefix: string; provider: string}
  feeOracle?: {contractWriteMode?: 'dry_run' | 'live'; ethereumRpcUrl?: string}
  frontend?: {
    bridgeUrl?: string
    l2Explorer?: string
    l2Url?: string
  }
  /** Grafana bootstrap credentials; adminPassword also accepts $ENV:VAR_NAME. */
  grafana?: {
    adminPassword?: string
    adminUser?: string
    existingSecret?: string
    passwordKey?: string
    userKey?: string
  }
  identityIntent?: DeploymentIdentityIntent
  kubernetes?: {
    p2pPort?: number
    rpcPort?: number
    /** RPC URL projected to in-cluster consumers; overrides serviceName/rpcPort URL construction. */
    rpcUrl?: string
    serviceName?: string
    zmqHashBlockPort?: number
    zmqHashTxPort?: number
    zmqRawBlockPort?: number
    zmqRawTxPort?: number
  }
  localSigners?: {
    signers?: Array<{
      index: number
      port: number
    }>
  }
  monitoring?: import('../utils/monitoring-slack.js').MonitoringRuntimeConfig
  network: Network
  /** Compiler-backed proof topology, including intent projected from DeploymentSpec. */
  proof_topology?: ProofTopologySpec
  /** Proof artifact bucket: coordinator/WP artifact_store and the only signer artifact origin. */
  proofArtifacts?: {
    s3?: {
      bucket?: string
      endpointUrl?: string
      forcePathStyle?: boolean | string
      keyPrefix?: string
      publicBaseUrl?: string
      region?: string
    }
  }
  /** Deployment context retained alongside generated proof topology. Paths stay deployment-relative. */
  proofDeployment?: {
    coordinator?: ProofCoordinatorConfig
    name: string
    proverPublicUrl?: string
  }
  /** Reth-specific network settings that are intentionally independent of the EVM chain ID. */
  reth?: {
    /**
     * devp2p network ID. Set this explicitly when a rehearsal network must be
     * isolated from production while retaining the production EVM chain ID.
     */
    networkId?: number | string
  }
  rpc?: {
    /** Optional Electrs/Esplora endpoint used only by wallet synchronization. */
    electrsAPIUrl?: string
    l2Url?: string
    password?: string // for send/sync on dogocoin
    url?: string // for send/sync on dogocoin like: https://testnet.doge.xyz/
    username?: string // for send/sync on dogocoin
  }
  sequencerReth?: {
    instances?: Array<{
      enodeUrl?: string
      index: number
      nodekey?: {
        privateKey?: string
        secretMode?: 'external-secret' | 'plain'
      }
      signer?: {
        address?: string
        eksCluster?: string
        kmsKeyArn?: string
        kmsKeyId?: string
        kmsRegion?: string
        mode?: 'aws_kms' | 'external_secret' | 'plain'
        namespace?: string
        networkAlias?: string
        privateKey?: string
        serviceAccountName?: string
        serviceAccountRoleArn?: string
      }
    }>
  }
  signers?: {
    l1CommitSender?: {
      backend: 'aws_kms' | 'local'
      eksCluster?: string
      expectedAddress?: string
      kmsKeyArn?: string
      kmsKeyId?: string
      kmsRegion?: string
      namespace?: string
      networkAlias?: string
      role: string
      service: 'eth-da-submitter' | 'fee-oracle'
      serviceAccountName?: string
      serviceAccountRoleArn?: string
    }
    l2GasOracleSender?: {
      backend: 'aws_kms' | 'local'
      eksCluster?: string
      expectedAddress?: string
      kmsKeyArn?: string
      kmsKeyId?: string
      kmsRegion?: string
      namespace?: string
      networkAlias?: string
      role: string
      service: 'eth-da-submitter' | 'fee-oracle'
      serviceAccountName?: string
      serviceAccountRoleArn?: string
    }
  }
  /** Bootstrap snapshot bucket (replay / l1-interface history databases); written by the deploy role. */
  snapshots?: {
    s3?: {
      bucket?: string
      keyPrefix?: string
      region?: string
    }
  }
  wallet: {
    path: string
  }
}

export interface DogeWallet {
  address: string
  network?: Network
  privateKey: string
  utxos: DogeUTXO[]
}

export interface DogeUTXO {
  satoshis: number
  script: string
  txid: string
  vout: number
}
