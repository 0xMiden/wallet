import { useEffect, useMemo, useRef, useState } from 'react';

import type { PerpsFundingAdapter, PerpsFundingQuote } from 'lib/perps/funding/adapter';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { isRecord } from 'lib/update/guards';

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : stableJsonStringify(item))).join(',')}]`;
  }
  if (!isRecord(value)) {
    return JSON.stringify(value) ?? 'null';
  }
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJsonStringify(entryValue)}`).join(',')}}`;
}

export function buildPerpsSnapshotQuoteKey(snapshot: BridgeConfigSnapshot): string {
  return stableJsonStringify({
    network: snapshot.network,
    status: snapshot.status,
    hydrated: snapshot.hydrated ?? null,
    geo: snapshot.geo ?? null,
    config: snapshot.config
  });
}

export interface PerpsFundingQuoteBurner {
  index: number;
  address: string;
  activated?: boolean;
}

export interface UsePerpsFundingQuoteParams<TErrorId extends string> {
  enabled?: boolean;
  adapter: PerpsFundingAdapter | null;
  accountPublicKey: string;
  burner: PerpsFundingQuoteBurner | null | undefined;
  amountUsd: string;
  slippageBps: number;
  snapshot: BridgeConfigSnapshot;
  fetchQuote: (trimmedAmountUsd: string) => Promise<PerpsFundingQuote>;
  quoteErrorId: TErrorId;
  quoteErrorMessage: string;
}

export interface PerpsFundingQuoteError<TErrorId extends string> {
  errorId: TErrorId;
  message: string;
}

export interface UsePerpsFundingQuoteResult<TErrorId extends string> {
  requestKey: string | null;
  quote: PerpsFundingQuote | null;
  error: PerpsFundingQuoteError<TErrorId> | null;
  quotePending: boolean;
  retryQuote: () => void;
}

interface KeyedQuoteState {
  key: string;
  quote: PerpsFundingQuote;
}

interface KeyedQuoteErrorState<TErrorId extends string> {
  key: string;
  errorId: TErrorId;
  message: string;
}

/**
 * Binds Perps funding quotes and quote errors to the exact active request key so any input,
 * burner, slippage, or funding config/geo snapshot change synchronously invalidates stale quotes.
 */
export function usePerpsFundingQuote<TErrorId extends string>({
  enabled = true,
  adapter,
  accountPublicKey,
  burner,
  amountUsd,
  slippageBps,
  snapshot,
  fetchQuote,
  quoteErrorId,
  quoteErrorMessage
}: UsePerpsFundingQuoteParams<TErrorId>): UsePerpsFundingQuoteResult<TErrorId> {
  const [quoteState, setQuoteState] = useState<KeyedQuoteState | null>(null);
  const [errorState, setErrorState] = useState<KeyedQuoteErrorState<TErrorId> | null>(null);
  const [attempt, setAttempt] = useState(0);

  const trimmedAmount = amountUsd.trim();
  const numericAmount = Number(trimmedAmount);
  const canQuote =
    enabled &&
    Boolean(adapter) &&
    Boolean(accountPublicKey) &&
    Boolean(burner) &&
    trimmedAmount !== '' &&
    Number.isFinite(numericAmount) &&
    numericAmount > 0;

  const snapshotKey = useMemo(() => buildPerpsSnapshotQuoteKey(snapshot), [snapshot]);

  const requestKey =
    canQuote && adapter && burner
      ? JSON.stringify([
          adapter.rail,
          accountPublicKey,
          burner.index,
          burner.address,
          Boolean(burner.activated),
          trimmedAmount,
          slippageBps,
          snapshotKey,
          attempt
        ])
      : null;

  const latestRef = useRef({
    fetchQuote,
    trimmedAmount,
    quoteErrorId,
    quoteErrorMessage
  });
  latestRef.current = {
    fetchQuote,
    trimmedAmount,
    quoteErrorId,
    quoteErrorMessage
  };

  useEffect(() => {
    setQuoteState(prev => (prev ? null : prev));
    setErrorState(prev => (prev ? null : prev));

    if (!requestKey) return undefined;

    let cancelled = false;
    const activeKey = requestKey;

    void latestRef.current
      .fetchQuote(latestRef.current.trimmedAmount)
      .then(result => {
        if (!cancelled) {
          setQuoteState({ key: activeKey, quote: result });
          setErrorState(prev => (prev ? null : prev));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQuoteState(null);
          setErrorState({
            key: activeKey,
            errorId: latestRef.current.quoteErrorId,
            message: latestRef.current.quoteErrorMessage
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [requestKey]);

  const quote = requestKey !== null && quoteState?.key === requestKey ? quoteState.quote : null;
  const error =
    requestKey !== null && errorState?.key === requestKey
      ? { errorId: errorState.errorId, message: errorState.message }
      : null;

  const quotePending = requestKey !== null && quote === null && error === null;
  return { requestKey, quote, error, quotePending, retryQuote: () => setAttempt(value => value + 1) };
}
