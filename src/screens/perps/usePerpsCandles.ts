import { useEffect, useMemo, useState } from 'react';

import type { PerpsInfoClient } from 'lib/perps/info-client';
import type { CandleBar, CandleInterval } from 'lib/perps/types';

const HOUR_MS = 60 * 60 * 1000;
const CANDLE_WINDOWS = {
  '15m': { intervalMs: HOUR_MS / 4, periods: 96 },
  '1h': { intervalMs: HOUR_MS, periods: 48 },
  '4h': { intervalMs: 4 * HOUR_MS, periods: 42 },
  '1d': { intervalMs: 24 * HOUR_MS, periods: 30 }
};
const EMPTY_CANDLES: CandleBar[] = [];

export type PerpsChartInterval = keyof typeof CANDLE_WINDOWS;
export type SubscribePerpsCandles = (
  coin: string,
  interval: CandleInterval,
  handler: (payload: unknown) => void
) => () => void;

function isFiniteDecimal(value: unknown): boolean {
  return (
    (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value))
  );
}

function normalizeCandle(payload: unknown, coin: string, interval: CandleInterval): CandleBar | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const { t, T, s, i, o, c, h, l, v, n } = payload as Record<string, unknown>;
  if (
    s !== coin ||
    i !== interval ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    typeof T !== 'number' ||
    !Number.isSafeInteger(T) ||
    T < t ||
    typeof n !== 'number' ||
    !Number.isSafeInteger(n) ||
    ![o, c, h, l, v].every(isFiniteDecimal)
  ) {
    return undefined;
  }
  return { t, T, s: coin, i: interval, o: String(o), c: String(c), h: String(h), l: String(l), v: String(v), n };
}

function sameBar(first: CandleBar, next: CandleBar): boolean {
  return (
    first.T === next.T &&
    first.o === next.o &&
    first.c === next.c &&
    first.h === next.h &&
    first.l === next.l &&
    first.v === next.v &&
    first.n === next.n
  );
}

export function usePerpsCandles(
  coin: string,
  interval: PerpsChartInterval,
  infoClient: PerpsInfoClient | null,
  subscribeCandles?: SubscribePerpsCandles
): CandleBar[] {
  const source = useMemo(
    () => ({ coin, interval, infoClient, subscribeCandles }),
    [coin, interval, infoClient, subscribeCandles]
  );
  const [series, setSeries] = useState<{ source: typeof source; candles: CandleBar[] }>();

  useEffect(() => {
    const { coin, interval, infoClient, subscribeCandles } = source;
    if (!infoClient || !coin) return undefined;
    const controller = new AbortController();
    const { intervalMs, periods } = CANDLE_WINDOWS[interval];
    function receive(payload: unknown, live: boolean) {
      if (controller.signal.aborted) return;
      const candles = (Array.isArray(payload) ? payload : [payload])
        .map(data => normalizeCandle(data, coin, interval))
        .filter(candle => candle !== undefined);
      if (!candles.length) return;

      setSeries(previous => {
        if (controller.signal.aborted) return previous;
        const bars = previous?.source === source ? previous.candles : EMPTY_CANDLES;
        const byTime = new Map(bars.map(bar => [bar.t, bar]));
        let changed = false;
        for (const candle of candles) {
          const existing = byTime.get(candle.t);
          if (existing && (!live || sameBar(existing, candle))) continue;
          byTime.set(candle.t, candle);
          changed = true;
        }
        if (!changed) return previous;
        return { source, candles: [...byTime.values()].sort((a, b) => a.t - b.t).slice(-(periods + 1)) };
      });
    }

    const unsubscribe = subscribeCandles?.(coin, interval, payload => receive(payload, true));
    const endTime = Date.now();
    void infoClient
      .fetchCandleSnapshot(coin, interval, endTime - intervalMs * periods, endTime, controller.signal)
      .then(bars => receive(bars, false))
      .catch(() => undefined);

    return () => {
      controller.abort();
      unsubscribe?.();
    };
  }, [source]);

  return series?.source === source ? series.candles : EMPTY_CANDLES;
}
