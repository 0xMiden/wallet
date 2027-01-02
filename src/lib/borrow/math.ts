/**
 * All numbers of Borrow, in `bigint`. A screen never calculates a value on its own.
 *
 * Limits, the sale line and the penalty come from `BorrowMarketState`. Each value rounds against the user: a sale
 * price, a debt and an amount to send go up; a limit and an amount to receive go down.
 */
import {
  BORROW_ETH_DECIMALS,
  BORROW_PRICE_DECIMALS,
  BORROW_USDC_DECIMALS,
  BPS,
  type BorrowLevel,
  type BorrowMarketState,
  type BorrowOperationKind,
  type LoanPosition
} from './types';

/** The wallet lends no more than this part of the value of the ETH, also when Aave permits more. */
export const MAX_NEW_LTV_BPS = 4000n;
/** The start value of the amount page: safer than the limit. */
export const START_LTV_BPS = 3000n;
/** The fast route takes this part of the money on each trip (measured 2027-01-01). A live quote gives the real one. */
export const TRIP_FEE_BPS = 5n;
/** The fee of the Uniswap pool that sells the ETH. */
export const SALE_POOL_FEE_BPS = 5n;
/** A sale gives no less than the oracle value of the ETH less this part. */
export const SALE_SLIPPAGE_BPS = 100n;
/** ETH can fall this much between the review of a sale and its batch, and Aave still takes the largest sale. */
export const SALE_LIMIT_MARGIN_BPS = 100n;

/**
 * The most that the relay fee of one batch can be for each operation that makes a loan safer or ends it, in USD with 6
 * decimals. It is above the limit of the document, because a user must be able to save a loan when gas is high. `open`
 * and `more` keep the limit of the document.
 */
export const BORROW_EXIT_MAX_FEE_MICRO_USD: Readonly<Record<'l1' | 'l2', bigint>> = {
  /** Ethereum and Sepolia. */
  l1: 50_000_000n,
  l2: 1_000_000n
};

/** With this room or more, a loan is calm. */
export const CALM_ROOM_BPS = 3500n;
/** With this room or more, a loan is not urgent. */
export const WATCH_ROOM_BPS = 1500n;
/** The choices when the user sells ETH to be safer. The last one is near the room of a new loan at the limit. */
export const RESCUE_ROOMS_BPS: readonly bigint[] = [2500n, CALM_ROOM_BPS, 5200n];

/** Aave: one sale can pay the whole debt when the debt or the ETH is worth less than this (`BORROW_PRICE_DECIMALS`). */
const SMALL_POSITION_USD = 2000n * 10n ** BigInt(BORROW_PRICE_DECIMALS);
/** Aave: one sale can also pay the whole debt at this health or below it. */
const LOW_HEALTH_BPS = 9500n;
/** Aave: in all other cases, one sale pays no more than this part of the debt. */
const PART_OF_LARGE_BPS = 5000n;
/** A loan with a debt and no ETH, or nearly none, reads as this. */
const LARGEST_LTV_BPS = 1_000_000n;
/** More sales than this never occur: each one pays half of the debt or all of it. */
const MAX_SALES = 64;

const ETH_UNIT = 10n ** BigInt(BORROW_ETH_DECIMALS);
const USDC_UNIT = 10n ** BigInt(BORROW_USDC_DECIMALS);
const DAYS_PER_YEAR = 365n;
const RATE_SCALE = 1_000_000_000n;

/** The part of a market state that the calculations of a value read. */
export type BorrowPrices = Pick<BorrowMarketState, 'ethPrice' | 'usdcPrice'>;
/** The part of a position that the calculations read. */
export type LoanAmounts = Pick<LoanPosition, 'collateralWei' | 'debtUnits'>;
/** An operation that changes an open loan. */
export type LoanActionKind = Exclude<BorrowOperationKind, 'open' | 'return'>;

const ceilDiv = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const positive = (value: bigint) => (value > 0n ? value : 0n);

/** The value of ETH in USD (`BORROW_PRICE_DECIMALS`), rounded down. */
export const ethValueUsd = (wei: bigint, { ethPrice }: Pick<BorrowPrices, 'ethPrice'>) => (wei * ethPrice) / ETH_UNIT;

/** The value of a USDC debt in USD (`BORROW_PRICE_DECIMALS`), rounded up. */
export const usdcValueUsd = (units: bigint, { usdcPrice }: Pick<BorrowPrices, 'usdcPrice'>) =>
  ceilDiv(units * usdcPrice, USDC_UNIT);

/** USDC that ETH is worth at the oracle price, rounded down. */
export const ethToUsdc = (wei: bigint, { ethPrice, usdcPrice }: BorrowPrices) =>
  (wei * ethPrice * USDC_UNIT) / (ETH_UNIT * usdcPrice);

/** ETH that is worth this USDC at the oracle price, rounded up. */
export const usdcToEth = (units: bigint, { ethPrice, usdcPrice }: BorrowPrices) =>
  ceilDiv(units * usdcPrice * ETH_UNIT, USDC_UNIT * ethPrice);

/** What arrives after one trip on the fast route, for an amount in any token. */
export const afterTrip = (amount: bigint) => (amount * (BPS - TRIP_FEE_BPS)) / BPS;

/** What must leave so that `amount` arrives after one trip on the fast route. */
export const beforeTrip = (amount: bigint) => ceilDiv(amount * BPS, BPS - TRIP_FEE_BPS);

/** The largest part of the value of the ETH that the wallet lends in this market. */
export const maxNewLtvBps = ({ maxLtvBps }: Pick<BorrowMarketState, 'maxLtvBps'>) => min(MAX_NEW_LTV_BPS, maxLtvBps);

/** The debt as a part of the value of the ETH, rounded up. */
export function loanToValueBps({ collateralWei, debtUnits }: LoanAmounts, prices: BorrowPrices): bigint {
  if (debtUnits <= 0n) return 0n;
  const value = ethValueUsd(collateralWei, prices);
  return value <= 0n ? LARGEST_LTV_BPS : min(LARGEST_LTV_BPS, ceilDiv(usdcValueUsd(debtUnits, prices) * BPS, value));
}

/** The ETH price (`BORROW_PRICE_DECIMALS`) at which Aave starts to sell, rounded up. 0 when nothing can be sold. */
export function salePrice(
  { collateralWei, debtUnits }: LoanAmounts,
  { usdcPrice, liquidationThresholdBps }: Pick<BorrowMarketState, 'usdcPrice' | 'liquidationThresholdBps'>
): bigint {
  if (collateralWei <= 0n || debtUnits <= 0n || liquidationThresholdBps <= 0n) return 0n;
  return ceilDiv(debtUnits * usdcPrice * ETH_UNIT * BPS, USDC_UNIT * collateralWei * liquidationThresholdBps);
}

/** How far ETH can fall before Aave starts to sell, rounded down: 5200n is 52%. */
export function roomToFallBps(position: LoanAmounts, state: BorrowMarketState): bigint {
  if (position.debtUnits <= 0n) return BPS;
  const line = salePrice(position, state);
  if (line === 0n || line >= state.ethPrice) return 0n;
  return ((state.ethPrice - line) * BPS) / state.ethPrice;
}

export function levelOf(roomBps: bigint): BorrowLevel {
  switch (true) {
    case roomBps >= CALM_ROOM_BPS:
      return 'calm';
    case roomBps >= WATCH_ROOM_BPS:
      return 'watch';
    default:
      return 'act';
  }
}

/** The interest of `days` at the rate of now, rounded up. `borrowRate` is a fraction: 0.0466 is 4.66%. */
export function interestFor(
  debtUnits: bigint,
  { borrowRate }: Pick<BorrowMarketState, 'borrowRate'>,
  days: number
): bigint {
  const rate = BigInt(Math.ceil(Math.max(0, borrowRate) * Number(RATE_SCALE)));
  return ceilDiv(debtUnits * rate * BigInt(Math.ceil(days)), RATE_SCALE * DAYS_PER_YEAR);
}

/**
 * USDC that pays a whole debt some time from now: the debt, two days of interest at no less than 5% a year, and a
 * tenth of a cent. The trip from Miden takes minutes. What is not used stays at the loan address.
 */
export const debtWithReserve = (debtUnits: bigint, { borrowRate }: Pick<BorrowMarketState, 'borrowRate'>) =>
  debtUnits <= 0n ? 0n : debtUnits + interestFor(debtUnits, { borrowRate: Math.max(borrowRate, 0.05) }, 2) + 1_000n;

/** The largest USDC debt that this ETH at the loan address can carry at `ltvBps`. */
export const debtFor = (collateralWei: bigint, prices: BorrowPrices, ltvBps: bigint) =>
  (collateralWei * prices.ethPrice * ltvBps * USDC_UNIT) / (ETH_UNIT * BPS * prices.usdcPrice);

/** The ETH at the loan address that carries this debt at `ltvBps`. */
export const collateralFor = (debtUnits: bigint, prices: BorrowPrices, ltvBps: bigint) =>
  debtUnits <= 0n ? 0n : ceilDiv(debtUnits * prices.usdcPrice * ETH_UNIT * BPS, USDC_UNIT * prices.ethPrice * ltvBps);

/** The largest loan that this ETH on Miden can open. The pool can have less USDC than the limit permits. */
export const largestLoan = (midenWei: bigint, state: BorrowMarketState) =>
  positive(min(debtFor(afterTrip(midenWei), state, maxNewLtvBps(state)), state.availableUsdc));

/** ETH that must leave Miden for a loan of this size at `ltvBps` of its value. */
export const ethForLoan = (usdcUnits: bigint, prices: BorrowPrices, ltvBps: bigint) =>
  beforeTrip(collateralFor(usdcUnits, prices, ltvBps));

/** USDC that the user can borrow more against the same ETH. */
export const roomToBorrow = (position: LoanAmounts, state: BorrowMarketState) =>
  positive(min(debtFor(position.collateralWei, state, maxNewLtvBps(state)) - position.debtUnits, state.availableUsdc));

/** ETH that the user can take out while the loan stays inside the limit of a new loan. */
export const roomToTakeOut = (position: LoanAmounts, state: BorrowMarketState) =>
  positive(position.collateralWei - collateralFor(position.debtUnits, state, maxNewLtvBps(state)));

/** The smallest USDC that a sale of this ETH must give: the oracle value less the slippage limit. */
export const minimumSaleUnits = (sellWei: bigint, prices: BorrowPrices, slippageBps = SALE_SLIPPAGE_BPS) =>
  (ethToUsdc(sellWei, prices) * (BPS - slippageBps)) / BPS;

/** USDC that a sale of this ETH gives in a calm market: the oracle value less the fee of the pool. */
export const expectedSaleUnits = (sellWei: bigint, prices: BorrowPrices) =>
  minimumSaleUnits(sellWei, prices, SALE_POOL_FEE_BPS);

/** ETH to sell so that the sale gives at least `units` after the slippage limit. */
export const ethToSellFor = (units: bigint, prices: BorrowPrices, slippageBps = SALE_SLIPPAGE_BPS) =>
  units <= 0n ? 0n : ceilDiv(usdcToEth(units + 1n, prices) * BPS, BPS - slippageBps);

/** ETH to sell so that ETH can again fall this part. 0 when the loan has that room now. */
export function ethToSellForRoom(position: LoanAmounts, state: BorrowMarketState, roomBps: bigint): bigint {
  const ltvBps = (state.liquidationThresholdBps * positive(BPS - roomBps)) / BPS;
  const keptBps = BPS - SALE_POOL_FEE_BPS;
  // x is the value of the ETH to sell: debt - kept * x = ltv * (value - x).
  const missing = usdcValueUsd(position.debtUnits, state) * BPS - ltvBps * ethValueUsd(position.collateralWei, state);
  if (missing <= 0n || keptBps <= ltvBps) return 0n;
  return min(position.collateralWei, ceilDiv(ceilDiv(missing, keptBps - ltvBps) * ETH_UNIT, state.ethPrice));
}

/** ETH to sell so that the sale pays the whole debt. It is all the ETH when the ETH cannot pay it. */
export const ethToSellForAll = (position: LoanAmounts, state: BorrowMarketState) =>
  min(position.collateralWei, ethToSellFor(debtWithReserve(position.debtUnits, state), state));

/**
 * The most ETH that one batch can sell, rounded down. Aave checks the loan after the ETH leaves and before the sale
 * repays the debt, so the ETH that stays must carry the whole debt at that moment. The result is near the room of the
 * loan: with 15% of room, one batch sells about 14% of the ETH. After it the room is larger, and a second batch can
 * sell more. With no debt there is no limit.
 */
export const largestSaleWei = (position: LoanAmounts, state: BorrowMarketState) =>
  positive(
    position.collateralWei -
      collateralFor(position.debtUnits, state, (state.liquidationThresholdBps * (BPS - SALE_LIMIT_MARGIN_BPS)) / BPS)
  );

/** True when one sale of ETH can pay the whole debt and leave some ETH. */
export const canSellAll = (position: LoanAmounts, state: BorrowMarketState) =>
  position.debtUnits > 0n && ethToSellForAll(position, state) <= largestSaleWei(position, state);

/** What a forced sale takes, and what it leaves. */
export interface ForcedSale {
  /** The ETH price of the sale (`BORROW_PRICE_DECIMALS`). */
  price: bigint;
  /** ETH that Aave takes, and the debt that it pays. */
  ethWei: bigint;
  paidUnits: bigint;
  /** What the sale takes on top of the paid debt, in USDC. */
  penaltyUnits: bigint;
  /** The sale ends the loan: no debt is left. */
  whole: boolean;
  /** What is left in Aave after the sale. */
  leftWei: bigint;
  leftDebtUnits: bigint;
}

/** The health of a loan in basis points: below `BPS`, other people can sell the ETH. */
function healthBps({ collateralWei, debtUnits }: LoanAmounts, state: BorrowMarketState): bigint {
  const debt = usdcValueUsd(debtUnits, state);
  return debt <= 0n ? LARGEST_LTV_BPS : (ethValueUsd(collateralWei, state) * state.liquidationThresholdBps) / debt;
}

/** The part of the debt that one sale can pay, in basis points. */
export function partOfOneSaleBps(position: LoanAmounts, state: BorrowMarketState): bigint {
  const small =
    usdcValueUsd(position.debtUnits, state) < SMALL_POSITION_USD ||
    ethValueUsd(position.collateralWei, state) < SMALL_POSITION_USD;
  return small || healthBps(position, state) <= LOW_HEALTH_BPS ? BPS : PART_OF_LARGE_BPS;
}

/**
 * The forced sale of a loan at `price`. Without a price, it is the sale that starts when ETH falls to the line, or the
 * sale of now when ETH is below the line. Null when there is nothing to sell, or when `price` is above the line.
 * The sales repeat while the loan is below the line. When the ETH cannot pay the debt and the penalty, Aave takes all
 * the ETH and writes off the debt that is left: the user never owes more.
 */
export function estimateSale(position: LoanAmounts, state: BorrowMarketState, price?: bigint): ForcedSale | null {
  const line = salePrice(position, state);
  if (line === 0n) return null;
  const at = price ?? min(line, state.ethPrice);
  if (at <= 0n || at > line) return null;
  const then: BorrowMarketState = { ...state, ethPrice: at };
  let { collateralWei, debtUnits } = position;
  let paidUnits = 0n;
  for (let sale = 0; sale < MAX_SALES && debtUnits > 0n && collateralWei > 0n; sale += 1) {
    // The first sale can be at the line itself, where the rounding shows a health of exactly 1.
    if (sale > 0 && healthBps({ collateralWei, debtUnits }, then) >= BPS) break;
    const part = ceilDiv(debtUnits * partOfOneSaleBps({ collateralWei, debtUnits }, then), BPS);
    const wanted = ceilDiv(usdcToEth(part, then) * (BPS + state.liquidationPenaltyBps), BPS);
    if (wanted >= collateralWei) {
      paidUnits += min(part, (ethToUsdc(collateralWei, then) * BPS) / (BPS + state.liquidationPenaltyBps));
      collateralWei = 0n;
      debtUnits = 0n;
    } else {
      paidUnits += part;
      collateralWei -= wanted;
      debtUnits -= part;
    }
  }
  return {
    price: at,
    ethWei: position.collateralWei - collateralWei,
    paidUnits,
    penaltyUnits: ceilDiv(paidUnits * state.liquidationPenaltyBps, BPS),
    whole: debtUnits === 0n,
    leftWei: collateralWei,
    leftDebtUnits: debtUnits
  };
}

/** A new loan of `usdcUnits` on ETH that arrived at its address. */
export const newLoanPosition = (arrivedWei: bigint, usdcUnits: bigint, readAt = Date.now()): LoanPosition => ({
  collateralWei: arrivedWei,
  debtUnits: usdcUnits,
  idleEthWei: 0n,
  idleWethWei: 0n,
  idleUsdcUnits: 0n,
  readAt
});

/**
 * The loan after an action, before its fees. `amount` is USDC units for `more` and `repay`, and wei for the others.
 * The amount of `add` is the ETH that leaves Miden.
 */
export function afterAction(
  position: LoanPosition,
  kind: LoanActionKind,
  amount: bigint,
  prices: BorrowPrices
): LoanPosition {
  const { collateralWei, debtUnits } = position;
  switch (kind) {
    case 'more':
      return { ...position, debtUnits: debtUnits + amount };
    case 'take':
      return { ...position, collateralWei: positive(collateralWei - amount) };
    case 'sell':
      return {
        ...position,
        collateralWei: positive(collateralWei - amount),
        debtUnits: positive(debtUnits - expectedSaleUnits(amount, prices))
      };
    case 'repay':
      return { ...position, debtUnits: positive(debtUnits - amount) };
    case 'add':
      return { ...position, collateralWei: collateralWei + afterTrip(amount) };
  }
}

/** What the user has on Miden: ETH in wei, USDC in its 6 decimals. */
export interface MidenFunds {
  ethWei: bigint;
  usdcUnits: bigint;
}

/** The largest amount of an action, in the unit that `afterAction` takes. */
export function largestAmount(
  position: LoanPosition,
  kind: LoanActionKind,
  state: BorrowMarketState,
  funds: MidenFunds
): bigint {
  switch (kind) {
    case 'more':
      return roomToBorrow(position, state);
    case 'take':
      return roomToTakeOut(position, state);
    case 'sell':
      return min(ethToSellForAll(position, state), largestSaleWei(position, state));
    case 'repay':
      return min(position.debtUnits, afterTrip(funds.usdcUnits));
    case 'add':
      return funds.ethWei;
  }
}
