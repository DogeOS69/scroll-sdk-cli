/** Fresh-deployment defaults shared by spec configuration and values generation. */
export const CORE_DOCKER_DEFAULT_TAG = 'v0.3.0-beta.10'
/**
 * Rollup-node (Reth) image that Core `v0.3.0-beta.10` pins in its e2e harness: TsukiV2 and
 * codec v12. Core qualifies it as a harness process/mock image only; real proving needs a
 * separately qualified image, selected with images.services.l2Sequencer/l2Rpc/l2Bootnode.
 */
export const ROLLUP_NODE_DEFAULT_TAG = 'tsuki-v0.14.3@sha256:83fc65bf2457732522e18395b25dcf3b53e5d80b6963af3a6ded9b1f41c1a961'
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
