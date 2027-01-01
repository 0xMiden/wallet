import type { Address, Hash, Hex } from 'viem';

import type { BatchCall } from './batch';

/**
 * `sponsor`: the relayer pays the gas. `deduct`: the batch pays a fee to `feeRecipient` in a fee token. The relay
 * quotes the fee from its simulation of the batch (`POST /v1/quote`).
 */
export type RelayGasMode = 'sponsor' | 'deduct';

/** The balance of one token of a relay address, in base units. The zero address is the native coin. */
export interface RelayTokenBalance {
  token: Address;
  balance: bigint;
}

/** The answer of `GET /v1/account`: everything the wallet needs to sign a batch. Addresses and hashes are lower case. */
export interface RelayAccount {
  chainId: number;
  address: Address;
  mode: RelayGasMode;
  /** The relayer account. Only this account can execute the batch. */
  executor: Address;
  /** The fee recipient in `deduct` mode, null in `sponsor` mode. */
  feeRecipient: Address | null;
  /** True when the address does not delegate to the pinned Calibur yet. */
  needsAuthorization: boolean;
  /** The pending transaction count of the address. */
  authorizationNonce: number;
  /** The Calibur EIP-712 domain salt of the address. */
  salt: Hex;
  /** `getSeq(RELAY_NONCE_KEY)` of the address: a uint64. */
  sequence: bigint;
  /**
   * The tokens that the relay takes a fee in, in `deduct` mode (the zero address, the native coin, first); empty in
   * `sponsor` mode. Each token is there one time. The fee itself comes from a quote (`RelayQuote`).
   */
  feeTokens: Address[];
  /** The only targets that a batch can call (the fee call excepted), or null for no limit. */
  allowedTargets: Address[] | null;
  /** One entry for each distinct token that the read asked for, in the order of the request. */
  balances: RelayTokenBalance[];
  /**
   * `sponsor` mode: false when the relayer balance is below the reserve of the service, so the wallet must start no
   * new deposit. Null when the service does not say: `deduct` mode (the estimate and the quote say it there), or a
   * service that does not have the field.
   */
  relayerFunded: boolean | null;
  /**
   * True when the service relays a recovery call (`RelayRecoveryClaim`) with no fee in `deduct` mode. Absent for a
   * service that does not say it: the wallet then signs no recovery batch without a fee.
   */
  sponsorsRecovery?: boolean;
}

/**
 * The claim that a batch recovers funds that are locked in The Compact, so the relay pays its gas in `deduct` mode.
 * The claim proves nothing by itself: the service checks the call and reads the lock on the chain. `lockId` is the
 * ERC-6909 id of the lock.
 */
export interface RelayRecoveryClaim {
  lockId: bigint;
}

/**
 * The answer of `GET /v1/chains`: what the relay service serves, the same for every address. The wallet reads it
 * before it offers a relay route, so it reads no balance of a deposit address to learn it.
 */
export interface RelayService {
  /** The gas mode of the relay on every chain that it serves. */
  mode: RelayGasMode;
  /** The relayer account, in lower case. Only this account can execute a batch. */
  executor: Address;
  /** The ids of the chains that the relay serves, ascending, each one time. */
  chains: number[];
}

export interface RelayFeeQuoteProof {
  /** The gas that the relay estimated for the batch with the fee call. */
  gas: bigint;
  /** The Calibur sequence for this quote. */
  sequence: bigint;
  /** Time of quote expiry in Unix seconds. */
  validUntil: number;
  /** Optional OP-Stack / rollup L1 data fee in wei (omitted when 0). */
  l1Fee?: bigint;
  /** The relayer's signature of the quote terms. */
  signature: Hex;
}

export interface RelaySimulatedAssetChange {
  token: Address;
  amount: bigint;
  direction: 'in' | 'out';
  tokenType: 'native' | 'erc20' | 'erc721' | 'erc1155';
  tokenId?: string;
}

export interface RelaySimulatedApprovalChange {
  token: Address;
  spender: Address;
  amount: bigint;
  unlimited: boolean;
  standard: 'erc20' | 'permit2' | 'nft-all';
}

export interface RelaySimulationResult {
  ok: boolean;
  gasEstimate: bigint | null;
  limitedSimulation: boolean;
  assetChanges: RelaySimulatedAssetChange[];
  approvalChanges: RelaySimulatedApprovalChange[];
  revertReason?: string;
}

/** The checked fee terms from `POST /v1/quote`. */
export interface RelayQuote extends RelayFeeQuoteProof {
  chainId: number;
  /** The fee token. The zero address is the native coin. */
  token: Address;
  /** The fee recipient. The guard requires the configured `relay.feeRecipient`. */
  recipient: Address;
  /** The fee in base units of `token`. */
  fee: bigint;
}

/**
 * The fee estimate from `POST /v1/estimate`: the fee terms of a quote, with no sequence, no expiry and no signature.
 * The relay simulates the batch as the relayer, so the deposit address needs no funds. It is for display only: the
 * relay never takes it in place of a quote.
 */
export interface RelayFeeEstimate {
  chainId: number;
  /** The fee token. The zero address is the native coin. */
  token: Address;
  /** The fee recipient. The guard requires the configured `relay.feeRecipient`. */
  recipient: Address;
  /** The estimated fee in base units of `token`. */
  fee: bigint;
  /** The gas that the fee pays for. */
  gas: bigint;
}

/**
 * `pending`: not final. `succeeded`, `reverted`: the batch was mined. `expired`: final; the batch was not executed and
 * never will be, and `txHash` is the relayer's cancel transaction.
 */
export type RelayJobState = 'pending' | 'succeeded' | 'reverted' | 'expired';

/** A relay job. `id` is the EIP-712 digest of the batch. */
export interface RelayJob {
  id: Hex;
  state: RelayJobState;
  /** The last transaction hash. The hash of a final job is the mined hash (the cancel transaction when `expired`). */
  txHash: Hex;
}

/**
 * What a caller stores to follow a relay job after a lost answer or a restart. `id` is the batch digest that the
 * wallet computed before the POST, and `deadline` is the batch deadline in unix seconds.
 */
export interface RelayJobRef {
  chainId: number;
  id: Hex;
  deadline: number;
}

/** A relay job that succeeded. `hash` is the mined transaction hash. */
export interface RelayResult {
  id: Hex;
  hash: Hash;
}

/** The signed EIP-7702 authorization that delegates the address to Calibur. */
export interface RelayAuthorization {
  address: Address;
  chainId: number;
  nonce: number;
  r: Hex;
  s: Hex;
  yParity: number;
}

/** The input of `POST /v1/relay`. */
export interface RelaySubmission {
  chainId: number;
  evmAddress: Address;
  /** The calls exactly as signed. In `deduct` mode the last call pays the fee. */
  calls: BatchCall[];
  /** The full Calibur nonce: `RELAY_NONCE_KEY << 64 | sequence`. */
  batchNonce: bigint;
  salt: Hex;
  /** Unix seconds. */
  deadline: bigint;
  /** 65 bytes. */
  signature: Hex;
  authorization?: RelayAuthorization;
  quote?: RelayFeeQuoteProof;
  /** `deduct` mode only: a recovery batch of one call and no fee call. It never goes with a `quote`. */
  recovery?: RelayRecoveryClaim;
}
