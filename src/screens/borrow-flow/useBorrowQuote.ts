import { useEffect, useRef } from 'react';

import useSWR from 'swr';
import { useDebounce } from 'use-debounce';
import type { Address } from 'viem';

import { usePageActive } from 'app/layouts/page-active';
import type { LoanActionKind } from 'lib/borrow/math';
import {
  BorrowQuoteError,
  type BorrowQuoteErrorCode,
  type LoanActionQuote,
  type LoanReturnQuote,
  type OpenLoanQuote,
  quoteLoanAction,
  quoteLoanReturn,
  quoteOpenLoan,
  readFastEthLimit
} from 'lib/borrow/quote';
import type { BorrowMarketState, LoanPosition } from 'lib/borrow/types';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

const SETTLE_MS = 350;
const REFRESH_MS = 20_000;
const QUOTE_MAX_AGE_MS = 90_000;

/** Why there is no quote. `changed`: the price moved, and the amount no longer fits. */
export interface QuoteProblem {
  code: BorrowQuoteErrorCode | 'changed';
  /** The relay fee in USD with 6 decimals, for `fee-too-high`. */
  feeMicroUsd?: bigint;
  /** The most ETH that one sale can take now, for `above-sale-limit`. */
  largestWei?: bigint;
}

export function quoteProblemOf(error: unknown): QuoteProblem | undefined {
  switch (true) {
    case error === undefined || error === null:
      return undefined;
    case error instanceof BorrowQuoteError:
      return { code: error.code, feeMicroUsd: error.fee?.microUsd, largestWei: error.largestWei };
    // `quote.ts` throws it for an amount above the limit, which the page permitted at an older price.
    case error instanceof TypeError:
      return { code: 'changed' };
    default:
      return { code: 'unavailable' };
  }
}

export interface LiveQuote<Quote> {
  /** The quote of exactly the values on the page, or undefined. */
  quote: Quote | undefined;
  problem: QuoteProblem | undefined;
  refresh: () => Promise<Quote | undefined>;
}

/** An older quote is not signed: the page reads a new one first. */
export const isFresh = ({ quotedAt }: { quotedAt: number }): boolean => Date.now() - quotedAt < QUOTE_MAX_AGE_MS;

/**
 * A quote for `key`, behind the page: the page draws from `lib/borrow/math` at once. A new key waits for a short pause
 * in the typing, and the answer for an older key is never shown. Two pages with one key share one quote, so the review
 * has it in its first frame.
 */
function useQuote<Quote extends { quotedAt: number }>(
  key: string | undefined,
  read: () => Promise<Quote>
): LiveQuote<Quote> {
  const active = usePageActive();
  const [settled] = useDebounce(key, SETTLE_MS);
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  });
  const { data, error, mutate } = useSWR<Quote, unknown>(
    active && settled !== undefined ? settled : null,
    () => readRef.current(),
    { refreshInterval: REFRESH_MS, shouldRetryOnError: false, dedupingInterval: 2_000 }
  );
  if (key === undefined || settled !== key) return { quote: undefined, problem: undefined, refresh: () => mutate() };
  const problem = quoteProblemOf(error);
  // One read that fails does not take away a quote that is still good.
  const kept = problem?.code === 'unavailable' && data !== undefined && isFresh(data);
  return {
    quote: problem === undefined || kept ? data : undefined,
    problem: kept ? undefined : problem,
    refresh: () => mutate()
  };
}

/** What the amount page and the review choose. */
export interface OpenChoice {
  state: BorrowMarketState;
  usdcUnits: bigint;
  ltvBps: bigint;
}

interface Owner {
  accountId: string;
  address: Address | undefined;
}

export function useOpenQuote(choice: OpenChoice | undefined, { accountId, address }: Owner): LiveQuote<OpenLoanQuote> {
  const key =
    choice && address && choice.usdcUnits > 0n
      ? ['borrow-open', accountId, address, choice.state.market.id, choice.usdcUnits, choice.ltvBps].join(':')
      : undefined;
  return useQuote(key, () => {
    if (!choice || !address) throw new BorrowQuoteError('unavailable', 'The loan address is not ready');
    return quoteOpenLoan({ ...choice, market: choice.state.market, accountId, address });
  });
}

export interface ActionChoice {
  state: BorrowMarketState;
  position: LoanPosition;
  kind: LoanActionKind;
  amount: bigint;
  closes: boolean;
}

export function useActionQuote(
  choice: ActionChoice | undefined,
  { accountId, address, operation }: Owner & { operation?: { id: string } }
): LiveQuote<LoanActionQuote> {
  // A quote that closes the loan reads the debt, not the amount, so a debt that grows keeps its key. A new operation
  // changes the loan, so a quote from before it is not used again.
  const key =
    choice && address
      ? ['borrow-act', accountId, address, operation?.id, choice.kind, choice.closes ? 'all' : choice.amount].join(':')
      : undefined;
  return useQuote(key, () => {
    if (!choice || !address) throw new BorrowQuoteError('unavailable', 'The loan address is not ready');
    return quoteLoanAction({ ...choice, market: choice.state.market, accountId, address });
  });
}

export interface ReturnChoice {
  state: BorrowMarketState;
  wei: bigint;
  wethWei: bigint;
  usdcUnits: bigint;
}

/** The quote that brings the money at the loan address back to Miden. */
export function useReturnQuote(
  choice: ReturnChoice | undefined,
  { accountId, address }: Owner
): LiveQuote<LoanReturnQuote> {
  const key =
    choice && address ? ['borrow-return', accountId, address, choice.wei, choice.usdcUnits].join(':') : undefined;
  return useQuote(key, () => {
    if (!choice || !address) throw new BorrowQuoteError('unavailable', 'The loan address is not ready');
    return quoteLoanReturn({ ...choice, market: choice.state.market, accountId, address });
  });
}

/** The largest ETH amount that the fast route takes now. Undefined while it is not known: then no page names a limit. */
export function useFastEthLimit(market: BorrowMarketConfig | undefined, { accountId, address }: Owner) {
  const active = usePageActive();
  const { data } = useSWR<bigint, unknown>(
    active && market && address ? `borrow-limit:${market.id}:${accountId}` : null,
    () => {
      if (!market || !address) throw new BorrowQuoteError('unavailable', 'The loan address is not ready');
      return readFastEthLimit({ market, accountId, address });
    },
    { refreshInterval: 60_000, shouldRetryOnError: false, revalidateOnFocus: false }
  );
  return data;
}
