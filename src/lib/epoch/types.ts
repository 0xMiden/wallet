import type { CompactResponse } from '@epoch-protocol/epoch-intents-sdk';

import type { QuoteValidity } from 'lib/bridge/core/quote';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import type { ReownAbsenceReason } from 'lib/telemetry/bridge-receive-failure';
import type { ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

export interface EpochReviewedQuote {
  validity: QuoteValidity;
  outputTokenAddress: `0x${string}`;
  outputTokenDecimals: number;
}

export interface EpochReviewedOutput extends EpochReviewedQuote {
  minimumOutputBaseUnits: string;
  /** Compact's original wallet endpoint; owned Command rows already carry this in bridgeOperation. */
  walletScope?: Pick<AccountScope, 'network' | 'rpcUrl'>;
}

export interface MidenAccount {
  id: string;
  label: string;
  type: 'wallet' | 'faucet';
}

export interface MidenFaucetInfo extends MidenAccount {
  type: 'faucet';
  symbol: string;
  maxSupply: string;
}

export interface VaultAsset {
  faucetId: string;
  amount: string;
}

export interface CrossChainIntentParams {
  midenAccountId: string;
  midenFaucetId: string;
  /**
   * Miden input amount in base units (matches `minTokenOut` convention).
   * Omit / pass "0" to use reverse-quote route.
   */
  midenAmount?: string;
  /**
   * REQUIRED. Absolute Miden block number at which the P2IDE note becomes
   * reclaimable. Must be `currentMidenBlock + delta` (delta ≥ MIDEN_MIN_RECLAIM_BLOCKS,
   * default 1000). Passing a stale block fails the intent because the note
   * is already reclaimable at creation time.
   */
  midenReclaimHeight: number;
  evmRecipient: string;
  destinationChainId: number;
  outputTokenAddress: string;
  outputTokenDecimals?: number;
  minTokenOut: string;
}

export interface EVMToMidenIntentParams {
  /** EVM chain where `evmTokenAddress` is deployed (align with wallet; mirrors deposit tab chain id). */
  sourceChainId: number;
  /**
   * Intent output chain: must be `MIDEN_DESTINATION_CHAIN_ID` (currently `999999999`) for Miden credit in this stack.
   * Maps to mandate `destinationChainId` in task data (SIO `tokenOut.chainId`); not the EVM `sourceChainId`.
   */
  destinationChainId: number;
  evmSourceAddress: string;
  evmTokenAddress: string;
  /**
   * True when the deposit is the source chain's native coin (`evmTokenAddress` is the zero address): the SDK then
   * deposits it with `depositNativeAndRegister`, sending the amount as the call's value, with no approval.
   */
  isNative?: boolean;
  midenRecipientId: string;
  midenFaucetId: string;
  /**
   * Miden-side output to receive, in faucet base units. Without `tokenInAmount` the quote is a reverse quote: task data
   * pairs this with `tokenInAmount: "0"` and SIO derives the EVM `tokenIn`. With `tokenInAmount` it is the floor of a
   * forward quote: the allocator refuses a quote that gives less.
   */
  minTokenOut: string;
  /**
   * The fixed deposit of a forward quote, in base units of the source token. The allocator then quotes what arrives on
   * Miden for this deposit. Absent means a reverse quote.
   */
  tokenInAmount?: string;
}

/**
 * The input of a forward EVM→Miden quote (`getEVMToMidenSendQuote`): a fixed deposit and no floor. The floor is not
 * known before the quote, so the quote finds it and puts it in the params that it returns.
 */
export type EVMToMidenSendParams = Omit<EVMToMidenIntentParams, 'minTokenOut' | 'tokenInAmount'> & {
  tokenInAmount: string;
};

export interface IntentResult {
  taskTypeString: string;
  intentData: Record<string, unknown>;
  solveResult?: {
    resourceLockRequired?: boolean;
    transactions?: Array<{
      to: string;
      data: string;
      value?: string;
    }>;
    compact?: CompactResponse;
    hash?: string;
    nonce?: string;
    /**
     * Client-side EVM deposit into The Compact contract (depositERC20AndRegister
     * / depositNativeAndRegister). Populated by the SDK after the user's wallet
     * signs the deposit tx; only present for EVM-collateral flows.
     */
    depositResult?: {
      success?: boolean;
      transactionHash?: string;
    };
  };
  error?: string;
  errorAbsenceReason?: ReownAbsenceReason;
  nativeFailure?: ReownNativeFailure;
  /** The intent nonce used for status tracking (userAddress:intentNonce in SIO) */
  intentNonce?: string;
  /** Chain id the compact deposit landed on (= source EVM chain). */
  depositChainId?: number;
  /** Solved compact expiry (`intentRequestData.compact.expires`), when the solve included one. */
  compactExpires?: string;
  /**
   * EVM→Miden: the solve failed after its deposit landed in The Compact, for example when the allocator refused the
   * allocation (#2120). The funds are in the sponsor's resource lock and the row can recover them.
   */
  strandedDeposit?: StrandedCompactDeposit;
}

/** A Compact deposit that has no allocation. `amount` is in base units, `lockId` is a decimal string. */
export interface StrandedCompactDeposit {
  lockId: string;
  amount: string;
  tokenAddress: string;
}
