import { useMemo } from 'react';

import { useNextBorrowAddress } from 'lib/borrow/hooks';
import {
  afterTrip,
  ethForLoan,
  largestLoan,
  loanToValueBps,
  maxNewLtvBps,
  newLoanPosition,
  roomToFallBps,
  salePrice
} from 'lib/borrow/math';
import type { OpenLoanQuote } from 'lib/borrow/quote';
import { type BorrowMarketState, BORROW_USDC_DECIMALS, BPS, type LoanPosition } from 'lib/borrow/types';
import { stringToBigInt } from 'lib/i18n/numbers';
import { useAccount } from 'lib/miden/front';

import { useBorrowDraft } from './draft';
import { type BorrowFunds, useBorrowFunds } from './useBorrowFunds';
import { type BorrowMarketChoice, useBorrowMarket } from './useBorrowMarket';
import { type LiveQuote, useFastEthLimit, useOpenQuote } from './useBorrowQuote';

/** A cent of USDC: the amount field takes two decimals. */
export const CENT = 10_000n;
/** The quote sends a little more ETH than the loan needs, so the page keeps this part of the balance free. */
const SPARE_BPS = 10n;
/** The steps of the limit that the page sends, so a small move of the price does not ask for a new quote. */
const LTV_STEP_BPS = 10n;

const least = (...values: bigint[]): bigint => values.reduce((low, next) => (next < low ? next : low));
const most = (...values: bigint[]): bigint => values.reduce((high, next) => (next > high ? next : high));
const cents = (units: bigint): bigint => units - (units % CENT);

export const unitsOfText = (text: string, decimals: number): bigint =>
  /\d/.test(text) ? stringToBigInt(text, decimals) : 0n;

/** The numbers of a loan that is not open yet, from the last market state. They need no network. */
export interface OfferNumbers {
  state: BorrowMarketState;
  amount: bigint;
  /** The largest loan for the ETH of the user, in whole cents. */
  largest: bigint;
  /** What stops a larger loan. */
  limitedBy: 'eth' | 'route' | 'pool';
  tooMuch: boolean;
  /** The ETH that must be locked, all that can be locked, and the choice between them. */
  leastWei: bigint;
  mostWei: bigint;
  lockWei: bigint;
  ltvBps: bigint;
  position: LoanPosition;
  roomBps: bigint;
  salePrice: bigint;
}

/** All the ETH that a new loan can lock, and the largest loan for it. The Borrow side and the amount page share it. */
export function largestOffer(state: BorrowMarketState, ethWei: bigint, routeWei: bigint | undefined) {
  const ofRoute = routeWei !== undefined && routeWei < ethWei;
  const mostWei = ((ofRoute ? routeWei : ethWei) * (BPS - SPARE_BPS)) / BPS;
  return { ofRoute, mostWei, largest: cents(largestLoan(mostWei, state)) };
}

export function offerNumbers(input: {
  state: BorrowMarketState;
  ethWei: bigint;
  /** The largest ETH amount that the fast route takes. Undefined while it is not known. */
  routeWei: bigint | undefined;
  amount: bigint;
  ltvBps: bigint;
}): OfferNumbers {
  const { state, ethWei, routeWei, amount } = input;
  const { ofRoute, mostWei, largest } = largestOffer(state, ethWei, routeWei);
  const highest = maxNewLtvBps(state);
  const limitedBy = () => {
    switch (true) {
      case largest === cents(state.availableUsdc):
        return 'pool';
      case ofRoute:
        return 'route';
      default:
        return 'eth';
    }
  };
  const leastWei = least(mostWei, ethForLoan(amount, state, highest));
  const wanted = ethForLoan(amount, state, input.ltvBps);
  const lockWei = least(mostWei, most(leastWei, wanted));
  const position = newLoanPosition(afterTrip(lockWei), amount);
  // All the ETH can be less than the user's choice needs. The limit then follows the ETH, in steps.
  const real = loanToValueBps(position, state);
  const stepped = ((real + LTV_STEP_BPS - 1n) / LTV_STEP_BPS) * LTV_STEP_BPS;
  const ltvBps = lockWei === wanted ? input.ltvBps : least(highest, stepped);
  return {
    state,
    amount,
    largest,
    limitedBy: limitedBy(),
    tooMuch: amount > largest,
    leastWei,
    mostWei,
    lockWei,
    ltvBps,
    position,
    roomBps: roomToFallBps(position, state),
    salePrice: salePrice(position, state)
  };
}

/** The `ltvBps` of a choice on the slider. */
export const ltvOfLock = (lockWei: bigint, { amount, state }: OfferNumbers): bigint =>
  least(maxNewLtvBps(state), most(1n, loanToValueBps(newLoanPosition(afterTrip(lockWei), amount), state)));

export interface Offer {
  accountId: string;
  market: BorrowMarketChoice;
  funds: BorrowFunds;
  typed: string;
  /** Undefined until the balance and the price are here. */
  numbers: OfferNumbers | undefined;
  quote: LiveQuote<OpenLoanQuote>;
}

/** The offer that the amount page and the review share. The review finds the quote of the amount page. */
export function useOffer(): Offer {
  const { publicKey: accountId } = useAccount();
  const market = useBorrowMarket();
  const draft = useBorrowDraft(accountId);
  const config = market.selected?.market;
  const state = market.selected?.state;
  const funds = useBorrowFunds(config?.chainId);
  const address = useNextBorrowAddress(accountId);
  const owner = { accountId, address };
  const routeWei = useFastEthLimit(config, owner);
  const { ethWei } = funds;
  const amount = unitsOfText(draft.usdc, BORROW_USDC_DECIMALS);
  const { ltvBps } = draft;
  const numbers = useMemo(
    () => (state && ethWei !== undefined ? offerNumbers({ state, ethWei, routeWei, amount, ltvBps }) : undefined),
    [state, ethWei, routeWei, amount, ltvBps]
  );
  const usable = numbers !== undefined && amount > 0n && !numbers.tooMuch;
  const quote = useOpenQuote(
    usable ? { state: numbers.state, usdcUnits: amount, ltvBps: numbers.ltvBps } : undefined,
    owner
  );
  return { accountId, market, funds, typed: draft.usdc, numbers, quote };
}
