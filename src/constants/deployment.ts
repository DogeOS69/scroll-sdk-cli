/** Fresh-deployment defaults shared by spec configuration and values generation. */
export const CORE_DOCKER_DEFAULT_TAG = 'v0.3.0-beta.11'
/**
 * Rollup-node (Reth) release that Core `v0.3.0-beta.11` is deployed with (Core #2114):
 * dogeos-rollup-node `v0.3.0-beta.11`, TsukiV2 and codec v12, with peer blocks checked for
 * signer, header shape and transaction root before they are cached. Override it with
 * images.services.l2Sequencer/l2Rpc/l2Bootnode.
 */
export const ROLLUP_NODE_DEFAULT_TAG = 'v0.3.0-beta.11@sha256:3093903e7ccf400e69083e7c3e162864b703cc00ba79d1dd790fab4f176563d1'
export const L2_GENESIS_GAS_LIMIT = 30_000_000
export const L2_BLOCK_TIME_MS = 2000
export const L2_PAYLOAD_BUILDING_DURATION_MS = 1400
export const L2_BASE_FEE_OVERHEAD_WEI = '420000000000'
export const CONTRACTS_DEPLOYMENT_BATCH_SIZE = '10'
export const L2_TX_FEE_VAULT = '0x5300000000000000000000000000000000000005'
/** dogeos-core `SUPPORTED_PROTOCOL_VERSION`; core rejects any other protocol_version. */
export const PROTOCOL_VERSION = 1
/**
 * Committed `key_rotation_min_grace_blocks`: the minimum RotateKey grace, in Dogecoin blocks
 * (about a day), as in the dogeos-core genesis seed.
 */
export const KEY_ROTATION_MIN_GRACE_BLOCKS = 1440
/** The largest RotateKey grace, in Dogecoin blocks, that core accepts (`KEY_ROTATION_MAX_GRACE_BLOCKS`). */
export const KEY_ROTATION_MAX_GRACE_BLOCKS = 260_000

/** Canonical genesis predeploys used by the contracts generator and Reth. */
export const GENESIS_PREDEPLOYS = {
  L1_GAS_PRICE_ORACLE: '0x5300000000000000000000000000000000000002',
  L2_MESSAGE_QUEUE: '0x5300000000000000000000000000000000000000',
  L2_NATIVE_DOGE_TOKEN: '0x530000000000000000000000000000000000d09e',
  L2_TX_FEE_VAULT,
  L2_WDOGE: '0x5300000000000000000000000000000000000004',
  L2_WHITELIST: '0x5300000000000000000000000000000000000003',
} as const

/**
 * L2MessageQueue runtime from scroll-contracts dogeos-v0.3.0-rc.11 (hash-chain withdrawal queue,
 * scroll-contracts #87). Older images ship the Merkle-tree queue that current core rejects.
 */
export const L2_MESSAGE_QUEUE_RUNTIME = {
  keccak256: '0xbaf761a1daac2df442f2a373c18f86cbb257d60ee9e62933e5ffa1c9088ab5af',
  length: 1215,
} as const
