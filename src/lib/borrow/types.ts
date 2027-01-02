/**
 * The shared types of Borrow. A user locks ETH from Miden as collateral at an EVM address that is made for that one
 * loan, and the borrowed USDC goes back to Miden as USDCx.
 *
 * A live position always comes from the chain (`reads.ts`). A `BorrowLoan` record holds only what the chain cannot
 * tell: which address is whose, and how far an operation is. Amounts in a record are base units as decimal strings,
 * because a record must survive JSON. Amounts in memory are `bigint`.
 */
import type { CompactRequest } from '@epoch-protocol/epoch-intents-sdk';
import type { Address, Hash } from 'viem';

import type { RelayJobRef } from 'lib/evm-relay/types';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

/** ETH and WETH on the EVM side. */
export const BORROW_ETH_DECIMALS = 18;
/** USDC on the EVM side, and USDCx on Miden. */
export const BORROW_USDC_DECIMALS = 6;
/** Aave gives prices in USD with 8 decimals. */
export const BORROW_PRICE_DECIMALS = 8;
/** 100% in basis points. */
export const BPS = 10_000n;

/** The live values of one market, from one RPC read. */
export interface BorrowMarketState {
  market: BorrowMarketConfig;
  /** USD for 1 ETH and for 1 USDC (`BORROW_PRICE_DECIMALS`). */
  ethPrice: bigint;
  usdcPrice: bigint;
  /** The largest loan Aave gives, as a part of the value of the ETH. */
  maxLtvBps: bigint;
  /** At this part of the value, other people can sell the ETH. */
  liquidationThresholdBps: bigint;
  /** What the sale takes on top of the debt it pays: 500n is 5%. */
  liquidationPenaltyBps: bigint;
  /** Yearly interest on the debt, and the yearly yield on the locked ETH: 0.0466 is 4.66%. For display only. */
  borrowRate: number;
  supplyRate: number;
  /** USDC that the pool can lend now, after its borrow cap. */
  availableUsdc: bigint;
  /** False while Aave refuses a new loan: the reserve is paused or frozen, or its borrow switch is off. */
  takesLoans: boolean;
  /** Milliseconds. */
  readAt: number;
}

/** What a loan address holds now, from one RPC read. */
export interface LoanPosition {
  /** ETH locked in Aave, with its yield. */
  collateralWei: bigint;
  /** USDC owed, with the interest up to now. */
  debtUnits: bigint;
  /** Money at the address that is not in Aave: on its way in, or on its way back. */
  idleEthWei: bigint;
  idleWethWei: bigint;
  idleUsdcUnits: bigint;
  readAt: number;
}

/**
 * The phase of a loan.
 * - `opening`: the ETH is on its way, or the loan is not open yet.
 * - `refused`: the ETH arrived and no loan opened (see `BorrowRefusal`). The user borrows less, or brings the ETH back.
 * - `open`: ETH is locked and USDC is owed.
 * - `ended`: a forced sale paid the whole debt. What is left waits at the address.
 * - `closing`: the debt is paid and the ETH is on its way back.
 * - `closed`: nothing is left at the address.
 */
export type BorrowLoanPhase = 'opening' | 'refused' | 'open' | 'ended' | 'closing' | 'closed';

export type BorrowOperationKind =
  /** Lock ETH and borrow. */
  | 'open'
  /** Borrow more against the same ETH. */
  | 'more'
  /** Take a part of the ETH out. */
  | 'take'
  /** Sell a part of the locked ETH and repay with it. */
  | 'sell'
  /** Repay with USDCx from Miden. */
  | 'repay'
  /** Lock more ETH from Miden. */
  | 'add'
  /** Bring everything that is left at the address back to Miden. */
  | 'return';

/**
 * The steps of an operation, in order. An operation skips the steps it does not need.
 * - `send`: a Miden transaction sends the money to the loan address through Epoch.
 * - `arrive`: wait until the money is at the address.
 * - `execute`: one relay batch at the address. It succeeds as a whole or changes nothing.
 * - `return`: a second relay batch sends ETH from the address to Miden through Epoch.
 * - `unlock`: Epoch refused the return after the deposit, so the ETH is locked in The Compact. The wallet takes it back
 *   to the address when the lock opens (`BorrowOperation.unlockAt`), then goes back to `return`.
 * - `deliver`: wait until the money is on Miden and claimed.
 */
export type BorrowStep = 'send' | 'arrive' | 'execute' | 'return' | 'unlock' | 'deliver';

export type BorrowOperationStatus = 'running' | 'refused' | 'failed' | 'done';

/**
 * Why an operation stopped before its batch. Nothing was lost: the money is where the last step left it. An `open` whose
 * ETH came too late has none (`BorrowOperation.late`).
 */
export type BorrowRefusal =
  /** ETH fell while it was on its way, so the loan would start too close to a forced sale. */
  | 'price-fell'
  /** The pool has too little USDC, or takes no loans now. */
  | 'pool-closed'
  /** Less arrived than the loan needs. */
  | 'too-little-arrived'
  /** ETH fell after the review, and Aave would refuse to sell so much ETH in one batch now. */
  | 'sale-too-large'
  /** The fee is above the limit that the user reviewed. */
  | 'fee-too-high';

export interface BorrowOperation {
  id: string;
  kind: BorrowOperationKind;
  status: BorrowOperationStatus;
  step: BorrowStep;
  createdAt: number;
  updatedAt: number;
  /** What the user reviewed. ETH in wei, USDC in its 6 decimals. Absent when the operation does not move that token. */
  ethWei?: string;
  usdcUnits?: string;
  /** The smallest amount that the user accepted at the loan address after the first trip. */
  minimumEthWei?: string;
  minimumUsdcUnits?: string;
  /** The smallest USDC that a `sell` must give for its ETH. */
  minimumSaleUsdcUnits?: string;
  /** True when a `repay` or a `sell` pays the whole debt. The ETH then goes back to Miden. */
  closes?: boolean;
  /** The wallet rows of the trips: `bridged-send` out, `bridged-receive` back (USDC and ETH can both come back). */
  sendTxId?: string;
  receiveUsdcTxId?: string;
  receiveEthTxId?: string;
  /** The relay batch of the current step, stored before it is posted. It stays here until its outcome is known. */
  job?: RelayJobRef;
  /** The mined batch of `execute`. */
  executeHash?: Hash;
  refusal?: BorrowRefusal;
  /**
   * `open` only: the ETH did not arrive in time, and nothing proves that it never will. The operation runs on at the
   * step `arrive`. ETH that arrives after this opens no loan: the operation is then `refused` with no `refusal`.
   */
  late?: boolean;
  /** A short English text for logs and support. Never shown as the only explanation. */
  error?: string;
  /** The number of attempts of the current step that failed, and when the next attempt can start. */
  attempts?: number;
  retryAt?: number;
  /** Milliseconds. `unlock` only: when the locked ETH can leave The Compact. Absent until the chain tells it. */
  unlockAt?: number;
  /** `unlock` only: the ETH in The Compact, as the last chain read gave it. */
  lockedWei?: string;
}

/** One loan. It is the only record of its address, so the wallet never deletes it while money can be there. */
export interface BorrowLoan {
  /** `<accountPublicKey>:<loanIndex>`. */
  id: string;
  /** The Miden account that owns the loan. */
  accountId: string;
  /** The index of the loan key. Each loan has a new one. */
  loanIndex: number;
  /** In lower case. The same address on each chain. */
  address: Address;
  /** `BorrowMarketConfig.id`. The market itself is read from the config. */
  marketId: string;
  chainId: number;
  phase: BorrowLoanPhase;
  createdAt: number;
  updatedAt: number;
  openedAt?: number;
  closedAt?: number;
  /** All the USDC that the user borrowed, and all that the user paid back. The difference from the debt is interest. */
  borrowedUnits: string;
  repaidUnits: string;
  /** The ETH price when the loan opened (`BORROW_PRICE_DECIMALS`). */
  openPrice?: string;
  /** ETH that came back to Miden at the end. */
  returnedWei?: string;
  /** The position after the last batch of this wallet. A lower collateral with no batch of ours is a forced sale. */
  lastKnown?: { collateralWei: string; debtUnits: string; at: number };
  /** The forced sales that the wallet saw, summed. */
  sale?: { ethWei: string; paidUnits: string; at: number; seen: boolean };
  /** At most one operation runs at a time. The last one stays here after it ends. */
  operation?: BorrowOperation;
  /** True when the recovery scan found the loan at its address, so the amounts of its past are unknown. */
  recovered?: boolean;
}

/** A loan with its live position, as the screens read it. */
export interface BorrowLoanView {
  loan: BorrowLoan;
  /** Null when the document no longer lists the market. */
  market: BorrowMarketConfig | null;
  /** Null until the first read of this address succeeds. */
  position: LoanPosition | null;
  /** Null until the first read of this market succeeds. */
  state: BorrowMarketState | null;
  /** True when the newest read failed, so the values are old. */
  stale: boolean;
  /**
   * ETH that waits in The Compact (`BorrowStep` `unlock`), from the last chain read. It is not in `position`, so a
   * total of the loan adds it. Absent when no ETH waits there.
   */
  lockedWei?: bigint;
}

/** An ETH deposit at The Compact, with all that Epoch needs to start the trip after a restart. */
export interface BorrowDepositRecord {
  wei: string;
  nonce: string;
  /** Unix seconds. After it, Epoch cannot take the ETH any more. */
  expires: string;
  /** ETH that arrives on Miden, in base units of the faucet, and that faucet. */
  minimumUnits: string;
  faucetId: string;
  midenDecimals: number;
  allocatorUrl: string;
  request: CompactRequest;
  /** The mined batch. Absent while the batch can still fail. */
  hash?: Hash;
}

/** The link of a `bridged-send` or `bridged-receive` row to its loan, in the row's `extraInputs.borrow`. */
export interface IBorrowLink {
  loanId: string;
  operationId: string;
  kind: BorrowOperationKind;
}

/** `calm`: much room. `watch`: less room. `act`: do something now. */
export type BorrowLevel = 'calm' | 'watch' | 'act';
