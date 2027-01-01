import {
  afterAction,
  afterTrip,
  CALM_ROOM_BPS,
  canSellAll,
  debtWithReserve,
  ethToSellForAll,
  ethToSellForRoom,
  expectedSaleUnits,
  largestAmount,
  largestSaleWei,
  levelOf,
  type LoanActionKind,
  type MidenFunds,
  RESCUE_ROOMS_BPS,
  roomToFallBps
} from 'lib/borrow/math';
import {
  BORROW_ETH_DECIMALS,
  BORROW_USDC_DECIMALS,
  type BorrowLevel,
  type BorrowMarketState,
  type LoanPosition
} from 'lib/borrow/types';

/** The fields take cents of USDC, and millionths of an ETH. */
const CENT = 10_000n;
const MICRO_ETH = 10n ** 12n;
/** A room that is this much larger than the room of now is worth a button. */
const ROOM_STEP_BPS = 500n;

export interface ActionUnit {
  symbol: 'USDC' | 'ETH';
  decimals: number;
  /** The decimals that the field takes, and the smallest step of the field in base units. */
  typedDecimals: number;
  step: bigint;
}

export function actionUnit(kind: LoanActionKind): ActionUnit {
  switch (kind) {
    case 'more':
    case 'repay':
      return { symbol: 'USDC', decimals: BORROW_USDC_DECIMALS, typedDecimals: 2, step: CENT };
    default:
      return { symbol: 'ETH', decimals: BORROW_ETH_DECIMALS, typedDecimals: 6, step: MICRO_ETH };
  }
}

const down = (value: bigint, step: bigint): bigint => (value > 0n ? value - (value % step) : 0n);
const up = (value: bigint, step: bigint): bigint => down(value + step - 1n, step);
const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** The choices of an action page. Each number comes from the last position and market state. */
export interface ActionLimits {
  /** The largest amount that the field takes. */
  most: bigint;
  /** `most` pays the whole debt, or takes out the last ETH: the loan then closes. */
  endsLoan: boolean;
  /** `repay`: the USDC on Miden cannot pay the whole debt. */
  short: boolean;
  /** `sell` with little room: how much ETH to sell for how much room. */
  rescues: { amount: bigint; roomBps: bigint }[];
  /** `sell`: `most` is the limit of Aave for one sale. After it, the user can sell again. */
  partOnly: boolean;
}

/** `saleLimit` is the limit that a quote named. It counts only when it is below the one of the last state. */
export function actionLimits(
  kind: LoanActionKind,
  position: LoanPosition,
  state: BorrowMarketState,
  funds: MidenFunds,
  saleLimit?: bigint
): ActionLimits {
  const { step } = actionUnit(kind);
  const exact = largestAmount(position, kind, state, funds);
  const base = { endsLoan: false, short: false, rescues: [], partOnly: false };
  switch (kind) {
    case 'repay': {
      const has = afterTrip(funds.usdcUnits) + position.idleUsdcUnits;
      const short = has < debtWithReserve(position.debtUnits, state);
      // Without all the USDC, a part of the debt stays, so the loan does not close.
      const part = least(down(has, step), down(position.debtUnits - 1n, step));
      return { ...base, most: short ? part : up(position.debtUnits, step), endsLoan: !short, short };
    }
    case 'sell': {
      const room = roomToFallBps(position, state);
      const ofState = largestSaleWei(position, state);
      const once = saleLimit === undefined ? ofState : least(ofState, saleLimit);
      // A quote that names a limit refused the sale of the whole loan, or of more than that.
      const canEnd = saleLimit === undefined && canSellAll(position, state);
      // Some ETH stays when a sale cannot pay the whole debt.
      const whole = canEnd ? up(ethToSellForAll(position, state), step) : down(position.collateralWei - 1n, step);
      const partOnly = whole > once;
      const most = partOnly ? down(once, step) : whole;
      const endsLoan = canEnd && !partOnly;
      const targets = levelOf(room) === 'calm' ? [] : RESCUE_ROOMS_BPS.filter(target => target > room + ROOM_STEP_BPS);
      const rescues = targets.flatMap(roomBps => {
        const amount = up(ethToSellForRoom(position, state, roomBps), step * 100n);
        return amount > 0n && amount < most ? [{ amount, roomBps }] : [];
      });
      return { ...base, most, endsLoan, rescues, partOnly };
    }
    case 'take': {
      const endsLoan = position.debtUnits <= 0n;
      return { ...base, most: endsLoan ? up(exact, step) : down(exact, step), endsLoan };
    }
    default:
      return { ...base, most: down(exact, step) };
  }
}

/**
 * The amount that the page types in when it opens: the one that makes the loan calm. When one sale cannot do that, it
 * is the largest sale that Aave permits.
 */
export function suggestedAmount({ rescues, partOnly, most }: ActionLimits, level: BorrowLevel): bigint | undefined {
  const calm = rescues.find(({ roomBps }) => roomBps === CALM_ROOM_BPS);
  return calm?.amount ?? (partOnly && level !== 'calm' && most > 0n ? most : undefined);
}

/** True when this amount ends the loan. */
export function closesLoan(
  kind: LoanActionKind,
  amount: bigint,
  { most, endsLoan }: ActionLimits,
  position: LoanPosition,
  state: BorrowMarketState
): boolean {
  if (!endsLoan || amount <= 0n) return false;
  // A sale near the largest one gives more USDC than the debt, so it pays all of it.
  return amount >= most || (kind === 'sell' && expectedSaleUnits(amount, state) >= position.debtUnits);
}

/** The exact units for the quote. The field rounds the last ETH up, and the loan has no more than it has. */
export const quotedAmount = (kind: LoanActionKind, amount: bigint, { collateralWei }: LoanPosition): bigint =>
  kind === 'take' ? least(amount, collateralWei) : amount;

/** The loan after the action, until the quote gives the exact one. */
export const positionAfter = (
  kind: LoanActionKind,
  amount: bigint,
  closes: boolean,
  position: LoanPosition,
  state: BorrowMarketState
): LoanPosition =>
  closes
    ? { ...position, collateralWei: 0n, debtUnits: 0n }
    : afterAction(position, kind, quotedAmount(kind, amount, position), state);

/** The largest amount that the field can show and that is not above `units`. */
export const typedPart = (kind: LoanActionKind, units: bigint): bigint => down(units, actionUnit(kind).step);

export const halfOf = (most: bigint, kind: LoanActionKind): bigint => typedPart(kind, most / 2n);
