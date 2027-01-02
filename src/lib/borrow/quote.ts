/**
 * The live quotes of Borrow: what leaves, the least that arrives, each fee, and the loan after it. A quote signs
 * nothing and moves nothing. The screens draw from `math.ts` at once and put the quote in when it lands.
 *
 * ETH and repayments leave Miden with the fast Epoch route. Borrowed USDC comes back with Circle's executor. ETH comes
 * back with the Epoch deposit route. Each batch pays the relay from its own money (`relayFeeAssetOf`).
 */
import { EpochIntentSDK } from '@epoch-protocol/epoch-intents-sdk';
import { type Address, zeroAddress } from 'viem';

import { compactDepositCalls } from 'app/templates/EvmConnectModal/relay-fee-estimate';
import { getEVMToMidenSendQuote, reviewedEpochMinimum } from 'lib/epoch/bridge';
import { type CompactLockConfig, readCompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import { buildEpochReadOnlyWalletClient } from 'lib/epoch/client';
import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch/config';
import { quoteEpochSendOutput } from 'lib/epoch/epoch-send';
import { convertUnits } from 'lib/epoch/send-amount-search';
import { getBorrowRelayBaseUrl } from 'lib/evm-relay/base-url';
import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayUnavailableError } from 'lib/evm-relay/errors';
import { estimateRelayFee, quoteRelayFee, type RelayCheckedQuote, type RelayFeeAsset } from 'lib/evm-relay/quote';
import { getBridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import { type BorrowMarketConfig, RELAY_L1_CHAIN_IDS, type RelayChainConfig } from 'lib/remote-config/schema';
import {
  BridgeConfigUnavailableError,
  type EpochDepositToken,
  getBorrowRelayChain,
  getEpochAllocatorUrl,
  selectEpochToken
} from 'lib/remote-config/values';
import { getUsdcxExecutorSource } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildExecutorBurnIntent, quoteExecutorBurn, quoteExecutorBurnForBudget } from 'lib/usdcx/executor';

import {
  type BorrowBatch,
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildReturnUsdcCalls,
  buildSellCalls,
  buildTakeCalls,
  buildUnwrapCalls,
  burnTotal,
  type LoanBurn,
  relayFeeAssetOf,
  wrapCall
} from './batches';
import {
  beforeTrip,
  BORROW_EXIT_MAX_FEE_MICRO_USD,
  collateralFor,
  debtWithReserve,
  ethToSellForAll,
  ethToUsdc,
  largestSaleWei,
  type LoanActionKind,
  loanToValueBps,
  maxNewLtvBps,
  minimumSaleUnits,
  newLoanPosition
} from './math';
import { readChainTip, readSaleOutput } from './reads';
import {
  BORROW_ETH_DECIMALS,
  BORROW_PRICE_DECIMALS,
  BORROW_USDC_DECIMALS,
  BPS,
  type BorrowMarketState,
  type BorrowOperationKind,
  type LoanPosition
} from './types';

export type BorrowQuoteErrorCode =
  /** The fast route does not take so much now. */
  | 'above-fast-limit'
  /** The fees take all of the amount, or nearly all. */
  | 'below-minimum'
  /** The config, the pool or a bridge has no way for this now. */
  | 'no-route'
  /** The relay fee is above the limit of this operation. `fee` has it. */
  | 'fee-too-high'
  /** Aave does not let one batch sell so much of the ETH. `largestWei` has the most that it can sell. */
  | 'above-sale-limit'
  /** A service did not answer. A new try can work. */
  | 'unavailable';

export interface FeeOverLimit {
  microUsd: bigint;
  limitMicroUsd: bigint;
}

export class BorrowQuoteError extends Error {
  readonly code: BorrowQuoteErrorCode;
  /** The relay fee and its limit in USD with 6 decimals, for `fee-too-high`. */
  readonly fee?: FeeOverLimit;
  /** The most ETH that one sale can take now, for `above-sale-limit`. */
  readonly largestWei?: bigint;

  constructor(
    code: BorrowQuoteErrorCode,
    message: string,
    options: { cause?: unknown; fee?: FeeOverLimit; largestWei?: bigint } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'BorrowQuoteError';
    this.code = code;
    this.fee = options.fee;
    this.largestWei = options.largestWei;
  }
}

export type BorrowToken = 'ETH' | 'USDC';

/** One fee of a quote. ETH is in wei and USDC in its 6 decimals, also for the side on Miden. */
export interface BorrowFeeLine {
  /**
   * - `trip-out`, `trip-back`: the fast route, out of Miden and back.
   * - `network`: the most that the relay can take. An operation that brings ETH back has a second line for that.
   * - `circle`: Circle's fee to bring the USDC to Miden.
   * - `sale`: what the sale of ETH can cost against the oracle price.
   */
  kind: 'trip-out' | 'trip-back' | 'network' | 'circle' | 'sale';
  token: BorrowToken;
  units: bigint;
  /** USD with 6 decimals, rounded up. */
  microUsd: bigint;
}

/** Money that leaves Miden for the loan address. */
export interface LoanTripOut {
  token: BorrowToken;
  /** The Miden faucet, and the exact amount to send in its base units. */
  faucetId: string;
  midenDecimals: number;
  midenUnits: bigint;
  /** The same amount in wei or USDC units. */
  units: bigint;
  /** What the route gives at the loan address now, and the least that the wallet accepts. */
  expected: bigint;
  minimum: bigint;
}

/** Money that comes back to Miden. */
export interface LoanTripBack {
  token: BorrowToken;
  expected: bigint;
  minimum: bigint;
}

interface LoanQuoteBase {
  market: BorrowMarketConfig;
  /** The market state that the quote used. */
  state: BorrowMarketState;
  accountId: string;
  address: Address;
  fees: BorrowFeeLine[];
  feesMicroUsd: bigint;
  /**
   * The most that the relay can take for the batch of `execute`, in USD with 6 decimals. It is exactly the first
   * `network` line of `fees`, and all amounts of the quote hold when the relay takes all of it. For a `return` it is
   * the batch that sends the USDC, and 0n when there is none.
   */
  feeLimitMicroUsd: bigint;
  /**
   * The same for the batches that send ETH back to Miden, all of them together. It is exactly their one `network` line.
   * Absent when the operation has no such batch.
   */
  returnFeeLimitMicroUsd?: bigint;
  /** In how many batches the ETH goes back, each with `1 / returnParts` of it. Absent when no ETH goes back. */
  returnParts?: number;
  /** True when a batch costs more than the usual limit of the document. The screen must show the fee clearly. */
  aboveUsualFee: boolean;
  /** The loan after the operation, with the least that arrives. */
  position: LoanPosition;
  quotedAt: number;
}

export interface OpenLoanQuote extends LoanQuoteBase {
  kind: 'open';
  ltvBps: bigint;
  /** The USDC debt of the new loan. */
  borrowUnits: bigint;
  send: LoanTripOut;
  /** The USDC that arrives on Miden. */
  receive: LoanTripBack;
}

export interface LoanActionQuote extends LoanQuoteBase {
  kind: LoanActionKind;
  /** USDC units for `more` and `repay`, wei for the others. */
  amount: bigint;
  /** The operation pays the whole debt, and the ETH goes back to Miden. */
  closes: boolean;
  /** `repay` and `add`. Absent when the address already holds enough USDC. */
  send?: LoanTripOut;
  /** `more`. */
  receiveUsdc?: LoanTripBack;
  /** `take`, and a `repay` or `sell` that closes the loan. */
  receiveEth?: LoanTripBack;
  /** `sell`: the ETH to sell, and the least USDC for it. */
  sale?: { sellWei: bigint; minimumUsdcUnits: bigint };
}

export interface OpenLoanInput {
  market: BorrowMarketConfig;
  state: BorrowMarketState;
  usdcUnits: bigint;
  ltvBps: bigint;
  /** The Miden account of the user (bech32). */
  accountId: string;
  /** The loan address. */
  address: Address;
}

export interface LoanActionInput {
  market: BorrowMarketConfig;
  state: BorrowMarketState;
  position: LoanPosition;
  kind: LoanActionKind;
  /** USDC units for `more` and `repay`, wei for the others. Not read when `closes` is true. */
  amount: bigint;
  /** `repay` or `sell`: pay the whole debt and bring the ETH back. */
  closes?: boolean;
  accountId: string;
  address: Address;
}

type Scope = Pick<LoanActionInput, 'market' | 'state' | 'accountId' | 'address'>;

/** The gas does not change with the amount in a way that matters, so a slider does not ask the relay again. */
const FEE_TTL_MS = 30_000;
const LIMIT_TTL_MS = 60_000;
const LOCK_TTL_MS = 10 * 60_000;

/**
 * An estimate runs as the relayer with its own ETH, which can be as little as 0.002 ETH on Base. So the sample locks
 * 0.0005 ETH and borrows about 0.13 USDC against it.
 */
const SAMPLE_WEI = 5n * 10n ** 14n;
const SAMPLE_BURN = '0.1';
/** The time between two blocks of Ethereum and Sepolia. An empty slot makes it longer, never shorter. */
const L1_BLOCK_SECONDS = 12;
/**
 * The gas of a repayment with the relay's margin, measured on copies of Base and Ethereum: a part, and all with the
 * ETH taken out. The relayer has no debt to repay, and the calls to make one first do not fit in a batch.
 */
const REPAY_GAS: Readonly<Record<'part' | 'all', bigint>> = { part: 230_000n, all: 400_000n };
/** The fee that the first version of a batch leaves, before the relay gives the real one: 0.02 USDC, or 0.00001 ETH. */
const PROVISIONAL_FEE_UNITS = 20_000n;
const PROVISIONAL_FEE_WEI = 10n ** 13n;
/** The quote reads a relay fee up to this (10,000 USD), so that `fee-too-high` can name it. */
const READ_FEE_LIMIT_MICRO_USD = 10_000_000_000n;
/**
 * How much a relay fee can rise between the review and its batch, in percent. The trip from Miden takes minutes. On
 * Ethereum the base fee can rise by 12.5% in each block, so the margin is three to four full blocks. On Base the gas
 * price is nearly always at its floor, so the margin is mostly for the difference between the sample and the batch.
 */
const FEE_MARGIN_PERCENT: Readonly<Record<'l1' | 'l2', bigint>> = { l1: 50n, l2: 25n };
/** Less than this on Miden is not worth a trip: 1 USDC, or ETH of the same value. */
const MIN_ARRIVAL_UNITS = 1_000_000n;
/** The wallet sends this much more than it needs, so a small move of the route does not stop the loan. */
const TRIP_MARGIN_BPS = 5n;
/** A sale accepts this much less than the pool gives at the review. */
const SALE_MARGIN_BPS = 50n;
/** An amount that the fast route takes whenever it works: 0.0001 ETH or 1 USDC. */
const PROBE_UNITS: Readonly<Record<BorrowToken, bigint>> = { ETH: 10n ** 14n, USDC: 1_000_000n };
/** In how many parts the wallet tries to bring ETH back when the fast route refuses all of it at one time. */
const RETURN_PARTS: readonly number[] = [2, 4, 8, 16, 32];
/** The smallest and the largest ETH amounts of the search for the limit: 0.005 ETH, doubled 9 times to 2.56 ETH. */
const LIMIT_START_WEI = 5n * 10n ** 15n;
const LIMIT_STEPS = 10;

const ceilDiv = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor;
const larger = (a: bigint, b: bigint) => (a > b ? a : b);
const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

/** Shares one request between callers and keeps its answer for `ttlMs`. A failure is not kept. */
function remember<T>(ttlMs: number) {
  const store = new Map<string, { at: number; value: Promise<T> }>();
  return {
    get(key: string, read: () => Promise<T>): Promise<T> {
      const known = store.get(key);
      if (known !== undefined && Date.now() - known.at < ttlMs) return known.value;
      const entry = { at: Date.now(), value: read() };
      store.set(key, entry);
      entry.value.catch(() => {
        if (store.get(key) === entry) store.delete(key);
      });
      return entry.value;
    },
    clear: () => store.clear()
  };
}

const networkFees = remember<NetworkFee>(FEE_TTL_MS);
const fastLimits = remember<bigint>(LIMIT_TTL_MS);
const lockConfigs = remember<CompactLockConfig>(LOCK_TTL_MS);

/** Forgets every kept answer, for example after the config changed. */
export function resetBorrowQuotes(): void {
  networkFees.clear();
  fastLimits.clear();
  lockConfigs.clear();
}

/** Each error of a service as a `BorrowQuoteError`. A `TypeError` is a mistake of the caller and stays as it is. */
function quoteErrorOf(error: unknown): unknown {
  switch (true) {
    case error instanceof BorrowQuoteError:
    case error instanceof TypeError:
      return error;
    case error instanceof BridgeConfigUnavailableError:
    case error instanceof RelayUnavailableError && error.reason === 'not_configured':
      return new BorrowQuoteError('no-route', 'The config does not name this route', { cause: error });
    default:
      return new BorrowQuoteError('unavailable', 'A service gave no quote', { cause: error });
  }
}

async function withQuoteErrors<T>(run: () => Promise<T>): Promise<T> {
  await initBridgeConfig();
  try {
    return await run();
  } catch (error) {
    throw quoteErrorOf(error);
  }
}

// ── The fast route ───────────────────────────────────────────────────────────────────────────────────────────────────

const decimalsOf = (token: BorrowToken) => (token === 'ETH' ? BORROW_ETH_DECIMALS : BORROW_USDC_DECIMALS);

/** The token of the market's fast route, with the Miden faucet that it settles into. */
function routeTokenOf(market: BorrowMarketConfig, token: BorrowToken): EpochDepositToken {
  const { symbol } = token === 'ETH' ? market.collateral : market.loan;
  const route = selectEpochToken(getBridgeConfigSnapshot(), market.chainId, symbol);
  const { midenFaucetId, midenSymbol, midenDecimals } = route ?? {};
  if (!route || midenFaucetId === undefined || midenSymbol === undefined || midenDecimals === undefined) {
    throw new BorrowQuoteError('no-route', `The fast route of chain ${market.chainId} has no ${symbol}`);
  }
  return { ...route, midenFaucetId, midenSymbol, midenDecimals };
}

/**
 * True when Epoch answered that it has no price for this amount. A network failure and a rate limit have no such code,
 * so they are false. Epoch gives the same code when the whole route is off: then it also refuses a tiny amount.
 */
export const isEpochRefusal = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, 'code') === 'NO_QUOTE_AVAILABLE';

/** What arrives at the loan address for `midenUnits` of the token, in wei or USDC units. */
async function tripOutput(scope: Scope, token: BorrowToken, midenUnits: bigint): Promise<bigint> {
  const route = routeTokenOf(scope.market, token);
  const quote = await quoteEpochSendOutput({
    amount: midenUnits,
    faucetId: route.midenFaucetId,
    destinationAddress: scope.address,
    senderPublicKey: scope.accountId,
    destinationChainId: scope.market.chainId
  });
  return reviewedEpochMinimum(quote.amount, decimalsOf(token));
}

/**
 * Epoch gives the same refusal for each reason. So a refusal asks for a tiny amount too: when the route takes that,
 * the amount was too large.
 */
async function refusalOf(error: unknown, units: bigint, token: BorrowToken, probe: () => Promise<bigint>) {
  if (!isEpochRefusal(error)) return error;
  if (units <= PROBE_UNITS[token]) {
    return new BorrowQuoteError('below-minimum', 'The amount is too small for the fast route', { cause: error });
  }
  try {
    await probe();
  } catch (probeError) {
    return isEpochRefusal(probeError)
      ? new BorrowQuoteError('no-route', 'The fast route takes nothing now', { cause: probeError })
      : probeError;
  }
  return new BorrowQuoteError('above-fast-limit', 'The amount is above the limit of the fast route', { cause: error });
}

/** One quote of a trip out of Miden, with the reason of a refusal. */
async function checkedTripOutput(scope: Scope, token: BorrowToken, midenUnits: bigint): Promise<bigint> {
  try {
    return await tripOutput(scope, token, midenUnits);
  } catch (error) {
    const { midenDecimals } = routeTokenOf(scope.market, token);
    const toMiden = (units: bigint) => convertUnits(units, decimalsOf(token), midenDecimals, 'up');
    const units = convertUnits(midenUnits, midenDecimals, decimalsOf(token), 'down');
    throw await refusalOf(error, units, token, () => tripOutput(scope, token, toMiden(PROBE_UNITS[token])));
  }
}

function tripOutOf(market: BorrowMarketConfig, token: BorrowToken, midenUnits: bigint, arrival: LoanTripBack) {
  const { midenFaucetId, midenDecimals } = routeTokenOf(market, token);
  const units = convertUnits(midenUnits, midenDecimals, decimalsOf(token), 'down');
  return { ...arrival, faucetId: midenFaucetId, midenDecimals, midenUnits, units };
}

/** The trip of exactly this amount out of Miden. */
async function quoteTripOf(scope: Scope, token: BorrowToken, units: bigint): Promise<LoanTripOut> {
  const { midenDecimals } = routeTokenOf(scope.market, token);
  const midenUnits = convertUnits(units, decimalsOf(token), midenDecimals, 'down');
  if (midenUnits <= 0n) throw new BorrowQuoteError('below-minimum', 'The amount is too small to send');
  const expected = await checkedTripOutput(scope, token, midenUnits);
  const minimum = (expected * (BPS - TRIP_MARGIN_BPS)) / BPS;
  return tripOutOf(scope.market, token, midenUnits, { token, expected, minimum });
}

/** The trip that brings at least `minimum` to the loan address. */
async function quoteTripFor(scope: Scope, token: BorrowToken, minimum: bigint): Promise<LoanTripOut> {
  const { midenDecimals } = routeTokenOf(scope.market, token);
  const withMargin = ceilDiv(minimum * (BPS + TRIP_MARGIN_BPS), BPS);
  let midenUnits = convertUnits(beforeTrip(withMargin), decimalsOf(token), midenDecimals, 'up');
  let expected = await checkedTripOutput(scope, token, midenUnits);
  if (expected < minimum) {
    // The route takes more than usual now. Scale the amount once with its real price.
    midenUnits = ceilDiv(midenUnits * withMargin, expected);
    expected = await checkedTripOutput(scope, token, midenUnits);
  }
  if (expected < minimum) throw new BorrowQuoteError('unavailable', 'The price of the fast route moves too much');
  return tripOutOf(scope.market, token, midenUnits, { token, expected, minimum });
}

/** The price of ETH that goes back to Miden in `parts` equal parts: what arrives for all of it, before network fees. */
interface EthBackPrice {
  parts: number;
  arrives: bigint;
}

/**
 * The price of `wei` from the loan address to Miden. When the fast route does not take all of it at one time, this
 * finds the smallest number of equal parts that it takes: first 2 to 32 in doubles, then the numbers between the last
 * two.
 */
async function quoteEthBack(scope: Scope, wei: bigint): Promise<EthBackPrice> {
  const { market, address, accountId } = scope;
  const route = routeTokenOf(market, 'ETH');
  const sdk = new EpochIntentSDK({
    apiBaseUrl: getEpochAllocatorUrl(),
    walletClient: buildEpochReadOnlyWalletClient(address, { chainOverride: market.chainId })
  });
  const output = async (amount: bigint) => {
    const quote = await getEVMToMidenSendQuote(
      sdk,
      {
        sourceChainId: market.chainId,
        destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
        evmSourceAddress: address,
        evmTokenAddress: zeroAddress,
        isNative: true,
        midenRecipientId: accountId,
        midenFaucetId: route.midenFaucetId,
        tokenInAmount: amount.toString()
      },
      address
    );
    return convertUnits(BigInt(quote.params.minTokenOut), route.midenDecimals, BORROW_ETH_DECIMALS, 'down');
  };
  /** The first of `counts` that the route takes. A refusal is not a failure here, but any other error is. */
  const firstOf = async (counts: readonly number[]): Promise<EthBackPrice | undefined> => {
    const prices = await Promise.all(
      counts.map(async (parts): Promise<EthBackPrice | undefined> => {
        try {
          return { parts, arrives: (await output(ceilDiv(wei, BigInt(parts)))) * BigInt(parts) };
        } catch (error) {
          if (isEpochRefusal(error)) return undefined;
          throw error;
        }
      })
    );
    return prices.find(price => price !== undefined);
  };
  try {
    return { parts: 1, arrives: await output(wei) };
  } catch (error) {
    const reason = await refusalOf(error, wei, 'ETH', () => output(PROBE_UNITS.ETH));
    if (!(reason instanceof BorrowQuoteError) || reason.code !== 'above-fast-limit') throw reason;
    const doubled = await firstOf(RETURN_PARTS);
    if (doubled === undefined) throw reason;
    const quarter = doubled.parts / 8;
    const between = [5, 6, 7].map(part => part * quarter).filter(parts => Number.isInteger(parts));
    return (await firstOf(between)) ?? doubled;
  }
}

// ── The relay fee ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The relay fee of one batch, in the token that the batch pays it in. */
interface NetworkFee {
  token: BorrowToken;
  units: bigint;
  microUsd: bigint;
}

const isExit = (kind: BorrowOperationKind) => kind !== 'open' && kind !== 'more';

/**
 * The highest relay fee of one batch, in USD with 6 decimals. Give it to the submitter as `maxFeeMicroUsd`. A new loan
 * keeps the limit of the document. An operation that makes a loan safer or ends it has a higher one.
 */
export function relayFeeLimitMicroUsd(
  kind: BorrowOperationKind,
  chain: Pick<RelayChainConfig, 'chainId' | 'maxFeeMicroUsd'>
): bigint {
  const usual = BigInt(chain.maxFeeMicroUsd);
  const exit = BORROW_EXIT_MAX_FEE_MICRO_USD[RELAY_L1_CHAIN_IDS.has(chain.chainId) ? 'l1' : 'l2'];
  return isExit(kind) ? larger(usual, exit) : usual;
}

function relayChainOf(market: BorrowMarketConfig): RelayChainConfig {
  const chain = getBorrowRelayChain(market.chainId);
  if (chain === null) throw new BorrowQuoteError('no-route', `The relay does not serve chain ${market.chainId}`);
  return chain;
}

const microUsdOf = (units: bigint, asset: RelayFeeAsset, priceMicroUsd: bigint) =>
  ceilDiv(units * priceMicroUsd, 10n ** BigInt(asset.decimals));

const networkFeeOf = (
  asset: RelayFeeAsset,
  { fee, tokenValue }: Pick<RelayCheckedQuote, 'fee' | 'tokenValue'>
): NetworkFee => ({
  token: asset.address === zeroAddress ? 'ETH' : 'USDC',
  units: fee,
  microUsd: microUsdOf(fee, asset, tokenValue.priceMicroUsd)
});

function assertFeeLimit(microUsd: bigint, limitMicroUsd: bigint): void {
  if (microUsd <= limitMicroUsd) return;
  throw new BorrowQuoteError('fee-too-high', 'The relay fee is above the limit', { fee: { microUsd, limitMicroUsd } });
}

/**
 * The relay fee that the review shows: the fee of now and the margin of the chain, and never more than the limit of the
 * operation. The wallet pays no more than this. What the relay does not take stays in the batch for the user.
 */
function shownFee(kind: BorrowOperationKind, { market }: Scope, fee: NetworkFee): NetworkFee {
  const limit = relayFeeLimitMicroUsd(kind, relayChainOf(market));
  assertFeeLimit(fee.microUsd, limit);
  const margin = FEE_MARGIN_PERCENT[RELAY_L1_CHAIN_IDS.has(market.chainId) ? 'l1' : 'l2'];
  const microUsd = smaller(limit, ceilDiv(fee.microUsd * (100n + margin), 100n));
  return { ...fee, microUsd, units: ceilDiv(fee.units * microUsd, larger(1n, fee.microUsd)) };
}

/**
 * The relay of the loans, which also works while the deposit relay is off. The quote reads any fee, and the caller
 * checks its limit, so that the error can name the fee.
 */
const relayOptionsOf = (market: BorrowMarketConfig) => ({
  chain: relayChainOf(market),
  baseUrl: getBorrowRelayBaseUrl() ?? undefined,
  maxFeeMicroUsd: READ_FEE_LIMIT_MICRO_USD
});

/**
 * The fee of sample calls that run as the relayer, before the money is at the loan address. With `gas`, it is the fee
 * of a batch that needs that much gas, at the gas price of the sample.
 */
async function estimateCalls(
  { market, address }: Scope,
  calls: readonly BatchCall[],
  asset: RelayFeeAsset,
  gas?: bigint
): Promise<NetworkFee> {
  const estimate = await estimateRelayFee(address, market.chainId, calls, asset, relayOptionsOf(market));
  const fee = gas === undefined ? estimate.fee : ceilDiv(estimate.fee * gas, larger(1n, estimate.gas));
  return networkFeeOf(asset, { fee, tokenValue: estimate.tokenValue });
}

/** The first batch of a loan, as the relayer runs it for itself. The relay refuses a sample with another owner. */
async function sampleOpenCalls({ market, accountId }: Scope): Promise<BatchCall[]> {
  const executor = relayChainOf(market).executor;
  const source = getUsdcxExecutorSource(market.chainId);
  const intent = buildExecutorBurnIntent(SAMPLE_BURN, source, usdcxRemoteRecipientFor(accountId), executor);
  const plan = { intent, quote: await quoteExecutorBurn(source, intent) };
  const own = { market, address: executor, feeUnits: 0n };
  const burn = { source, plan };
  return buildOpenCalls({ ...own, supplyWei: SAMPLE_WEI, borrowUnits: burnTotal(plan), burn }).calls;
}

const sampleAddCalls = ({ market }: Scope): BatchCall[] =>
  buildAddCalls({ market, address: relayChainOf(market).executor, feeUnits: 0n, availableWei: SAMPLE_WEI }).calls;

/** The fee of a batch whose money is not at the address yet. */
function estimateBatchFee(kind: 'open' | 'repay' | 'add', closes: boolean, scope: Scope): Promise<NetworkFee> {
  const { market, address } = scope;
  const asset = relayFeeAssetOf(kind, closes, market);
  return networkFees.get([market.id, address, kind, closes].join(':'), async () => {
    switch (kind) {
      case 'open':
        return estimateCalls(scope, await sampleOpenCalls(scope), asset);
      case 'add':
        return estimateCalls(scope, sampleAddCalls(scope), asset);
      case 'repay':
        return estimateCalls(scope, sampleAddCalls(scope), asset, closes ? REPAY_GAS.all : REPAY_GAS.part);
    }
  });
}

/** The fee of one batch that sends ETH from the loan address to Miden. With `unwraps`, it also unwraps idle WETH. */
function estimateReturnFee(scope: Scope, unwraps: boolean): Promise<NetworkFee> {
  const { market, address } = scope;
  // `quoteBatchFee` keeps the fee of the USDC return under 'return', in another token.
  return networkFees.get([market.id, address, 'return-eth', unwraps].join(':'), async () => {
    const allocator = getEpochAllocatorUrl();
    const lock = await lockConfigs.get(`${allocator}:${market.chainId}`, () =>
      readCompactLockConfig(allocator, market.chainId)
    );
    // The relayer has no WETH, so its sample wraps some first.
    const own = { market, address: relayChainOf(market).executor };
    const unwrap = unwraps ? [wrapCall(own, SAMPLE_WEI), ...buildUnwrapCalls({ ...own, wethWei: SAMPLE_WEI })] : [];
    const calls = [...unwrap, ...compactDepositCalls(lock, zeroAddress, 1n)];
    return estimateCalls(scope, calls, relayFeeAssetOf('return', false, market));
  });
}

/** A batch with its exact relay fee, which the relay signed. Submit it before `quote.validUntil`. */
export interface PricedBatch {
  batch: BorrowBatch;
  quote: RelayCheckedQuote;
  feeMicroUsd: bigint;
  /** The limit that the fee was checked with. Give it to the submitter as `maxFeeMicroUsd`. */
  limitMicroUsd: bigint;
}

/**
 * Prices a batch whose money is at the loan address. It builds the batch with a provisional fee, asks the relay for a
 * quote of exactly those calls, and builds it again with the quoted fee. `build` can change amounts only. A fee above
 * the limit that the user reviewed throws `fee-too-high`, so the operation needs a new review.
 */
export async function priceBorrowBatch(input: {
  kind: BorrowOperationKind;
  market: BorrowMarketConfig;
  address: Address;
  build(feeUnits: bigint): BorrowBatch | Promise<BorrowBatch>;
  /** What the user reviewed for this batch: `feeLimitMicroUsd`, or what is left of `returnFeeLimitMicroUsd`. */
  limitMicroUsd: bigint;
  /** The fee of the first version. It must be less than the money that the batch has. */
  provisionalFeeUnits?: bigint;
}): Promise<PricedBatch> {
  return withQuoteErrors(async () => {
    const { kind, market, address, build } = input;
    const limitMicroUsd = smaller(input.limitMicroUsd, relayFeeLimitMicroUsd(kind, relayChainOf(market)));
    const first = await build(input.provisionalFeeUnits ?? 0n);
    const quote = await quoteRelayFee(address, market.chainId, first.calls, first.fee, relayOptionsOf(market));
    const { microUsd: feeMicroUsd } = networkFeeOf(first.fee, quote);
    assertFeeLimit(feeMicroUsd, limitMicroUsd);
    return { batch: await build(quote.fee), quote, feeMicroUsd, limitMicroUsd };
  });
}

/** The fee of a batch from a real quote of its calls: the address has the money or the debt now. */
function quoteBatchFee(
  kind: 'more' | 'take' | 'sell' | 'return',
  closes: boolean,
  scope: Scope,
  build: () => BorrowBatch | Promise<BorrowBatch>
): Promise<NetworkFee> {
  const { market, address } = scope;
  return networkFees.get([market.id, address, kind, closes].join(':'), async () => {
    const { calls, fee } = await build();
    return networkFeeOf(fee, await quoteRelayFee(address, market.chainId, calls, fee, relayOptionsOf(market)));
  });
}

// ── The quotes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const PRICE_TO_MICRO_USD = 10n ** BigInt(BORROW_PRICE_DECIMALS - 6);

function feeLine(
  kind: BorrowFeeLine['kind'],
  token: BorrowToken,
  amount: bigint,
  { ethPrice, usdcPrice }: BorrowMarketState
): BorrowFeeLine {
  const units = larger(0n, amount);
  const price = token === 'ETH' ? ethPrice : usdcPrice;
  const microUsd = ceilDiv(units * price, 10n ** BigInt(decimalsOf(token)) * PRICE_TO_MICRO_USD);
  return { kind, token, units, microUsd };
}

const networkLine = ({ token, units, microUsd }: NetworkFee): BorrowFeeLine => ({
  kind: 'network',
  token,
  units,
  microUsd
});

const tripOutLine = (trip: LoanTripOut, state: BorrowMarketState) =>
  feeLine('trip-out', trip.token, trip.units - trip.expected, state);

/** The fees of a quote. Each `NetworkFee` is the shown maximum (`shownFee`). */
interface QuoteFees {
  /** The batch of `execute`. */
  network?: NetworkFee;
  /** The batches that send ETH back. */
  back?: EthReturn;
  /** The bridges and the sale. */
  lines?: BorrowFeeLine[];
}

function baseOf(
  { market, state, accountId, address }: Scope,
  { network, back, lines = [] }: QuoteFees
): Omit<LoanQuoteBase, 'position'> {
  const usual = BigInt(relayChainOf(market).maxFeeMicroUsd);
  const fees = [
    ...(network === undefined ? [] : [networkLine(network)]),
    ...(back === undefined ? [] : [networkLine(back.network), back.trip]),
    ...lines
  ];
  const ofReturn = back === undefined ? {} : { returnFeeLimitMicroUsd: back.network.microUsd, returnParts: back.parts };
  const feeLimitMicroUsd = network?.microUsd ?? 0n;
  return {
    market,
    state,
    accountId,
    address,
    fees,
    feesMicroUsd: fees.reduce((sum, line) => sum + line.microUsd, 0n),
    feeLimitMicroUsd,
    ...ofReturn,
    aboveUsualFee: feeLimitMicroUsd > usual || (back !== undefined && back.highestMicroUsd > usual),
    quotedAt: Date.now()
  };
}

/** The USDC that arrives on Miden when the relay takes its maximum. */
function usdcBack(units: bigint, network: NetworkFee, circleFee: bigint): LoanTripBack {
  const expected = units - network.units - circleFee;
  // Circle gives a new price for the batch. The minimum holds for twice the fee of now.
  const minimum = expected - circleFee;
  if (minimum <= 0n) throw new BorrowQuoteError('below-minimum', 'The fees take all of the USDC');
  return { token: 'USDC', expected, minimum };
}

/** The quote of a new loan: ETH leaves Miden, and USDC arrives there. */
export async function quoteOpenLoan(input: OpenLoanInput): Promise<OpenLoanQuote> {
  const { market, state, usdcUnits, ltvBps, accountId, address } = input;
  if (usdcUnits <= 0n || ltvBps <= 0n || ltvBps > maxNewLtvBps(state)) {
    throw new TypeError('borrow: the loan is above the limit');
  }
  return withQuoteErrors(async () => {
    if (!state.takesLoans || usdcUnits > state.availableUsdc) {
      throw new BorrowQuoteError('no-route', 'The pool cannot give this loan now');
    }
    const scope: Scope = { market, state, accountId, address };
    const source = getUsdcxExecutorSource(market.chainId);
    const burn = { value: usdcUnits, ...burnDestination(scope, source) };
    const [send, fee, circle] = await Promise.all([
      quoteTripFor(scope, 'ETH', collateralFor(usdcUnits, state, ltvBps)),
      estimateBatchFee('open', false, scope),
      quoteExecutorBurn(source, burn)
    ]);
    const network = shownFee('open', scope, fee);
    const receive = usdcBack(usdcUnits, network, circle.feeTotalAmount);
    const lines = [tripOutLine(send, state), feeLine('circle', 'USDC', circle.feeTotalAmount, state)];
    return {
      ...baseOf(scope, { network, lines }),
      kind: 'open',
      position: newLoanPosition(send.minimum, usdcUnits),
      ltvBps,
      borrowUnits: usdcUnits,
      send,
      receive
    };
  });
}

/** The parts of a burn that name where the USDC goes. */
function burnDestination({ accountId, address }: Scope, source: LoanBurn['source']) {
  const { destinationCaller, hookData } = buildExecutorBurnIntent(
    SAMPLE_BURN,
    source,
    usdcxRemoteRecipientFor(accountId),
    address
  );
  return { destinationCaller, hookData };
}

/**
 * The end of Circle's quote in unix seconds. On Base, Circle gives a time. On Ethereum, it gives a block number, and no
 * two blocks there are less than 12 seconds apart. So each block up to this time is before the last block of the quote,
 * also when the node is some blocks behind.
 */
async function burnExpiryOf(market: BorrowMarketConfig, { expiry }: LoanBurn['plan']['quote']): Promise<number> {
  switch (expiry?.mode) {
    case 'TIMESTAMP':
      return expiry.expiresAt;
    case 'BLOCK_NUMBER': {
      const tip = await readChainTip(market.chainId);
      const blocks = Math.max(0, expiry.expiresAtBlock - tip.number - 1);
      return tip.timestamp + blocks * (RELAY_L1_CHAIN_IDS.has(market.chainId) ? L1_BLOCK_SECONDS : 1);
    }
    default:
      throw new BorrowQuoteError('unavailable', 'The quote of Circle has no end');
  }
}

/** Circle's signed quote of a burn that uses `budget` USDC from the loan address, Circle's fee included. */
export async function quoteLoanBurn(
  input: Pick<Scope, 'market' | 'accountId' | 'address'> & { budget: bigint }
): Promise<LoanBurn> {
  return withQuoteErrors(async () => {
    const { market, accountId, address, budget } = input;
    const source = getUsdcxExecutorSource(market.chainId);
    const plan = await quoteExecutorBurnForBudget(budget, source, usdcxRemoteRecipientFor(accountId), address);
    return { source, plan, expiresAt: await burnExpiryOf(market, plan.quote) };
  });
}

interface EthReturn {
  receive: LoanTripBack;
  parts: number;
  /** The shown fee of all the return batches together, and the highest one of a single batch. */
  network: NetworkFee;
  highestMicroUsd: bigint;
  trip: BorrowFeeLine;
}

/**
 * What comes back to Miden for `grossWei` of the loan, when the relay takes its maximum for each batch. `before` is the
 * shown fee of the batch that frees the ETH, and is absent when the ETH is at the address now. `wethWei` is the part of
 * `grossWei` that the first return batch must unwrap.
 */
async function quoteReturn(
  scope: Scope,
  grossWei: bigint,
  { before, wethWei = 0n }: { before?: Promise<NetworkFee>; wethWei?: bigint } = {}
): Promise<EthReturn> {
  if (grossWei <= 0n) throw new BorrowQuoteError('below-minimum', 'There is no ETH to bring back');
  const [first, returnFee, { parts, arrives }] = await Promise.all([
    before,
    estimateReturnFee(scope, wethWei > 0n),
    quoteEthBack(scope, grossWei)
  ]);
  const one = shownFee('return', scope, returnFee);
  const network = { ...one, units: one.units * BigInt(parts), microUsd: one.microUsd * BigInt(parts) };
  const sentWei = grossWei - (first?.units ?? 0n) - network.units;
  // The route takes a part of the amount, so the price for the whole amount is also the price after the network fees.
  const expected = (larger(0n, sentWei) * arrives) / grossWei;
  const minimum = (expected * (BPS - TRIP_MARGIN_BPS)) / BPS;
  if (minimum <= 0n) throw new BorrowQuoteError('below-minimum', 'The fees take all of the ETH');
  return {
    receive: { token: 'ETH', expected, minimum },
    parts,
    network,
    highestMicroUsd: one.microUsd,
    trip: feeLine('trip-back', 'ETH', sentWei - expected, scope.state)
  };
}

export interface LoanReturnInput extends Scope {
  /** The ETH and the WETH at the address together, and the part of it that is WETH. */
  wei: bigint;
  wethWei?: bigint;
  usdcUnits: bigint;
}

/** The quote to bring what is at the loan address back to Miden, with no operation before it. */
export interface LoanReturnQuote extends Omit<LoanQuoteBase, 'position'> {
  kind: 'return';
  /** Each is absent when its amount is zero, or too small to pay its own fees. */
  receiveEth?: LoanTripBack;
  receiveUsdc?: LoanTripBack;
  /** What stays at the address, because it is too small to pay its own fees. */
  staysWei: bigint;
  staysUsdcUnits: bigint;
}

/** Undefined when the fees take all of the amount. */
async function unlessTooSmall<T>(quote: Promise<T>): Promise<T | undefined> {
  try {
    return await quote;
  } catch (error) {
    if (error instanceof BorrowQuoteError && error.code === 'below-minimum') return undefined;
    throw error;
  }
}

/** The return of the USDC at the address, in a batch of its own that pays its fee in USDC. */
async function quoteUsdcReturn(scope: Scope, units: bigint) {
  // Circle takes about 0.025 USDC, and the relay about the same. Less than that cannot have a price.
  if (units <= PROVISIONAL_FEE_UNITS * 4n) {
    throw new BorrowQuoteError('below-minimum', 'The fees take all of the USDC');
  }
  const burn = await quoteLoanBurn({ ...scope, budget: units - PROVISIONAL_FEE_UNITS });
  const fee = await quoteBatchFee('return', false, scope, () =>
    buildReturnUsdcCalls({ ...scope, feeUnits: PROVISIONAL_FEE_UNITS, availableUnits: units, burn })
  );
  const network = shownFee('return', scope, fee);
  const circleFee = burn.plan.quote.feeTotalAmount;
  return {
    network,
    receive: usdcBack(units, network, circleFee),
    line: feeLine('circle', 'USDC', circleFee, scope.state)
  };
}

/** The quote of a `return`. ETH and USDC go back in batches of their own, so one can go while the other one stays. */
export async function quoteLoanReturn(input: LoanReturnInput): Promise<LoanReturnQuote> {
  return withQuoteErrors(async () => {
    const { wei, wethWei, usdcUnits, ...scope } = input;
    const [eth, usdc] = await Promise.all([
      unlessTooSmall(quoteReturn(scope, wei, { wethWei })),
      unlessTooSmall(quoteUsdcReturn(scope, usdcUnits))
    ]);
    const lines = usdc === undefined ? [] : [usdc.line];
    return {
      ...baseOf(scope, { network: usdc?.network, back: eth, lines }),
      kind: 'return',
      receiveEth: eth?.receive,
      receiveUsdc: usdc?.receive,
      staysWei: eth === undefined ? wei : 0n,
      staysUsdcUnits: usdc === undefined ? usdcUnits : 0n
    };
  });
}

/** The loan after its free ETH went back to Miden. */
const afterReturn = (position: LoanPosition): LoanPosition => ({ ...position, idleEthWei: 0n, idleWethWei: 0n });

async function quoteMore(input: LoanActionInput): Promise<LoanActionQuote> {
  const { state, position, amount } = input;
  if (!state.takesLoans || amount > state.availableUsdc) {
    throw new BorrowQuoteError('no-route', 'The pool cannot give this loan now');
  }
  const after = { ...position, debtUnits: position.debtUnits + amount };
  assertNewLimit(after, state);
  if (amount <= MIN_ARRIVAL_UNITS) throw new BorrowQuoteError('below-minimum', 'The amount is too small');
  const burn = await quoteLoanBurn({ ...input, budget: amount - PROVISIONAL_FEE_UNITS });
  const fee = await quoteBatchFee('more', false, input, () =>
    buildMoreCalls({ ...input, feeUnits: PROVISIONAL_FEE_UNITS, borrowUnits: amount, burn })
  );
  const network = shownFee('more', input, fee);
  const circleFee = burn.plan.quote.feeTotalAmount;
  const receiveUsdc = usdcBack(amount, network, circleFee);
  const base = baseOf(input, { network, lines: [feeLine('circle', 'USDC', circleFee, state)] });
  return { ...base, position: after, kind: 'more', amount, closes: false, receiveUsdc };
}

function assertNewLimit(after: LoanPosition, state: BorrowMarketState): void {
  if (loanToValueBps(after, state) > maxNewLtvBps(state)) throw new TypeError('borrow: the loan is above the limit');
}

async function quoteTake(input: LoanActionInput): Promise<LoanActionQuote> {
  const { state, position, amount } = input;
  const all = position.debtUnits <= 0n && amount >= position.collateralWei;
  const wei = all ? position.collateralWei : amount;
  const after = { ...afterReturn(position), collateralWei: position.collateralWei - wei };
  if (wei > position.collateralWei) throw new TypeError('borrow: the loan has less ETH');
  assertNewLimit(after, state);
  if (wei <= PROVISIONAL_FEE_WEI) throw new BorrowQuoteError('below-minimum', 'The amount is too small');
  const shown = quoteBatchFee('take', false, input, () =>
    buildTakeCalls({ ...input, feeUnits: PROVISIONAL_FEE_WEI, take: { wei, all }, idleWethWei: position.idleWethWei })
  ).then(fee => shownFee('take', input, fee));
  const gross = wei + position.idleWethWei + position.idleEthWei;
  const [network, back] = await Promise.all([shown, quoteReturn(input, gross, { before: shown })]);
  const base = baseOf(input, { network, back });
  return { ...base, position: after, kind: 'take', amount: wei, closes: false, receiveEth: back.receive };
}

async function quoteAdd(input: LoanActionInput): Promise<LoanActionQuote> {
  const { state, position, amount } = input;
  const [send, fee] = await Promise.all([quoteTripOf(input, 'ETH', amount), estimateBatchFee('add', false, input)]);
  const network = shownFee('add', input, fee);
  const locked = send.minimum - network.units;
  if (locked <= 0n) throw new BorrowQuoteError('below-minimum', 'The fees take all of the ETH');
  const after = { ...position, collateralWei: position.collateralWei + locked };
  const base = baseOf(input, { network, lines: [tripOutLine(send, state)] });
  return { ...base, position: after, kind: 'add', amount, closes: false, send };
}

const closedPosition = (position: LoanPosition): LoanPosition => ({
  ...afterReturn(position),
  collateralWei: 0n,
  debtUnits: 0n
});

async function quoteRepay(input: LoanActionInput): Promise<LoanActionQuote> {
  const { state, position, closes = false } = input;
  if (position.debtUnits <= 0n) throw new TypeError('borrow: the loan has no debt');
  const tripFor = (units: bigint) =>
    units > position.idleUsdcUnits ? quoteTripFor(input, 'USDC', units - position.idleUsdcUnits) : undefined;
  const lineOf = (send: LoanTripOut | undefined) => (send === undefined ? [] : [tripOutLine(send, state)]);
  const shown = estimateBatchFee('repay', closes, input).then(fee => shownFee('repay', input, fee));
  if (closes) {
    const gross = position.collateralWei + position.idleWethWei + position.idleEthWei;
    const [network, send, back] = await Promise.all([
      shown,
      tripFor(debtWithReserve(position.debtUnits, state)),
      quoteReturn(input, gross, { before: shown })
    ]);
    const base = baseOf(input, { network, back, lines: lineOf(send) });
    const after = closedPosition(position);
    const amount = position.debtUnits;
    return { ...base, position: after, kind: 'repay', amount, closes, send, receiveEth: back.receive };
  }
  const { amount } = input;
  if (amount <= 0n || amount >= position.debtUnits) throw new TypeError('borrow: the amount is not a part of the debt');
  const network = await shown;
  const send = await tripFor(amount + network.units);
  const idleUsdcUnits = larger(0n, position.idleUsdcUnits - amount - network.units);
  const after = { ...position, idleUsdcUnits, debtUnits: position.debtUnits - amount };
  const base = baseOf(input, { network, lines: lineOf(send) });
  return { ...base, position: after, kind: 'repay', amount, closes, send };
}

/** The ETH to sell so that the pool gives at least `target`, from its price of now. */
async function sellWeiFor(target: bigint, { market, state, position }: LoanActionInput): Promise<bigint> {
  const first = ethToSellForAll(position, state);
  const output = await readSaleOutput(market, first);
  return ceilDiv(first * target * (BPS + SALE_MARGIN_BPS), output * BPS);
}

async function quoteSell(input: LoanActionInput): Promise<LoanActionQuote> {
  const { market, state, position, closes = false } = input;
  if (position.debtUnits <= 0n) throw new TypeError('borrow: the loan has no debt');
  const target = debtWithReserve(position.debtUnits, state);
  const sellWei = closes ? await sellWeiFor(target, input) : input.amount;
  if (sellWei <= 0n || sellWei >= position.collateralWei) {
    throw new BorrowQuoteError('below-minimum', 'The ETH is not worth enough for this sale');
  }
  const largestWei = largestSaleWei(position, state);
  if (sellWei > largestWei) {
    throw new BorrowQuoteError('above-sale-limit', 'One batch cannot sell so much of the ETH', { largestWei });
  }
  const output = await readSaleOutput(market, sellWei);
  const oracleFloor = minimumSaleUnits(sellWei, state);
  if (output < oracleFloor) throw new BorrowQuoteError('unavailable', 'The pool price is too far from the oracle');
  const minimumUsdcUnits = closes ? target : larger(oracleFloor, (output * (BPS - SALE_MARGIN_BPS)) / BPS);
  const sale = { sellWei, minimumUsdcUnits };
  const saleLine = feeLine('sale', 'USDC', ethToUsdc(sellWei, state) - output, state);
  const provisional = closes ? PROVISIONAL_FEE_WEI : PROVISIONAL_FEE_UNITS;
  if (!closes && minimumUsdcUnits <= MIN_ARRIVAL_UNITS) {
    throw new BorrowQuoteError('below-minimum', 'The amount is too small');
  }
  const { collateralWei } = position;
  const shown = quoteBatchFee('sell', closes, input, () =>
    buildSellCalls({ ...input, ...sale, feeUnits: provisional, collateralWei, closes })
  ).then(fee => shownFee('sell', input, fee));
  if (closes) {
    // The batch has no place for the WETH at the address, so the return unwraps it.
    const { idleEthWei, idleWethWei } = position;
    const gross = collateralWei - sellWei + idleEthWei + idleWethWei;
    const [network, back] = await Promise.all([
      shown,
      quoteReturn(input, gross, { before: shown, wethWei: idleWethWei })
    ]);
    const base = baseOf(input, { network, back, lines: [saleLine] });
    const after = closedPosition(position);
    return { ...base, position: after, kind: 'sell', amount: sellWei, closes, sale, receiveEth: back.receive };
  }
  const network = await shown;
  const repaid = minimumUsdcUnits - network.units;
  if (repaid <= 0n) throw new BorrowQuoteError('below-minimum', 'The fees take all of the sale');
  if (repaid >= position.debtUnits) throw new TypeError('borrow: this sale pays the whole debt');
  const after = { ...position, collateralWei: collateralWei - sellWei, debtUnits: position.debtUnits - repaid };
  const base = baseOf(input, { network, lines: [saleLine] });
  return { ...base, position: after, kind: 'sell', amount: sellWei, closes, sale };
}

/** The quote of a change of an open loan. */
export async function quoteLoanAction(input: LoanActionInput): Promise<LoanActionQuote> {
  return withQuoteErrors(async () => {
    switch (input.kind) {
      case 'more':
        return quoteMore(input);
      case 'take':
        return quoteTake(input);
      case 'add':
        return quoteAdd(input);
      case 'repay':
        return quoteRepay(input);
      case 'sell':
        return quoteSell(input);
    }
  });
}

/**
 * The largest ETH amount (wei, leaving Miden) that the fast route takes now, kept for a minute. Epoch names no limit,
 * so the wallet asks for the prices of several amounts at the same time, then two times between the last one that works
 * and the first one that does not. The result is an amount that Epoch gave a price for, within about 6% of the limit.
 * The limit moves with the money of the solvers, so `quoteOpenLoan` can still refuse an amount near it.
 */
export async function readFastEthLimit(input: {
  market: BorrowMarketConfig;
  accountId: string;
  address: Address;
}): Promise<bigint> {
  const { market, accountId, address } = input;
  return withQuoteErrors(() =>
    fastLimits.get(`${getEpochAllocatorUrl()}:${market.id}`, async () => {
      const { midenFaucetId, midenDecimals } = routeTokenOf(market, 'ETH');
      const takes = async (wei: bigint): Promise<boolean> => {
        const amount = convertUnits(wei, BORROW_ETH_DECIMALS, midenDecimals, 'down');
        const request = { amount, faucetId: midenFaucetId, destinationAddress: address, senderPublicKey: accountId };
        try {
          await quoteEpochSendOutput({ ...request, destinationChainId: market.chainId });
          return true;
        } catch (error) {
          if (isEpochRefusal(error)) return false;
          throw error;
        }
      };
      /** The last amount that works before the first refusal, and that refusal. */
      const narrow = async (from: bigint, to: bigint | undefined, amounts: readonly bigint[]) => {
        const answers = await Promise.all(amounts.map(takes));
        const refused = answers.indexOf(false);
        const works = refused === -1 ? amounts.at(-1) : amounts[refused - 1];
        return { from: works ?? from, to: refused === -1 ? to : amounts[refused] };
      };
      const steps = Array.from({ length: LIMIT_STEPS }, (_, index) => LIMIT_START_WEI << BigInt(index));
      let range = await narrow(0n, undefined, steps);
      for (let round = 0; round < 2 && range.to !== undefined; round += 1) {
        const { from, to } = range;
        range = await narrow(
          from,
          to,
          [1n, 2n, 3n].map(part => from + ((to - from) * part) / 4n)
        );
      }
      return range.from;
    })
  );
}
