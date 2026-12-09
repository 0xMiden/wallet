import React, { FC, useEffect, useRef, useState } from 'react';

import type { CandlestickData, IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from 'lightweight-charts';

import type { CandleBar } from 'lib/perps/types';
import { cn } from 'lib/ui/util';

export interface CandlestickChartProps {
  candles: readonly CandleBar[];
  entryPx?: number | null;
  liquidationPx?: number | null;
  entryLabel?: string;
  liquidationLabel?: string;
  emptyLabel: string;
  loadingLabel: string;
  height?: number;
  className?: string;
  'data-testid'?: string;
}

function readThemeVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim();
  return value ? value : fallback;
}

function toSortedCandles(candles: readonly CandleBar[]): CandlestickData<UTCTimestamp>[] {
  const deduped = new Map<number, CandlestickData<UTCTimestamp>>();
  for (const bar of candles) {
    const timeSec = Math.floor(bar.t / 1000);
    const open = Number(bar.o);
    const high = Number(bar.h);
    const low = Number(bar.l);
    const close = Number(bar.c);
    if (
      !Number.isFinite(timeSec) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close)
    ) {
      continue;
    }
    deduped.set(timeSec, {
      time: timeSec as UTCTimestamp,
      open,
      high,
      low,
      close
    });
  }
  return Array.from(deduped.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item);
}

/**
 * Interactive TradingView candlestick chart loaded lazily via dynamic import so background
 * bundles never pull `lightweight-charts`.
 */
export const CandlestickChart: FC<CandlestickChartProps> = ({
  candles,
  entryPx,
  liquidationPx,
  entryLabel,
  liquidationLabel,
  emptyLabel,
  loadingLabel,
  height = 240,
  className,
  'data-testid': dataTestId
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const hasCandles = candles.length > 0;

  useEffect(() => {
    setLoadFailed(false);
    if (!hasCandles) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;

    let cancelled = false;
    let observer: ResizeObserver | null = null;

    void import('lightweight-charts')
      .then(lc => {
        if (cancelled || !containerRef.current) return;

        const style =
          typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(document.documentElement)
            : null;

        const textColor = readThemeVar(style, '--ds-muted', 'rgba(107, 107, 107, 1)');
        const hairlineColor = readThemeVar(style, '--ds-hairline', 'rgba(63, 63, 63, 0.1)');
        const upColor = readThemeVar(style, '--ds-positive-ink', 'rgba(61, 122, 52, 1)');
        const downColor = readThemeVar(style, '--ds-negative-ink', 'rgba(198, 58, 0, 1)');

        const chart = lc.createChart(container, {
          width: container.clientWidth || 320,
          height,
          layout: {
            attributionLogo: false,
            background: { color: 'transparent' },
            textColor
          },
          grid: {
            vertLines: { color: hairlineColor },
            horzLines: { color: hairlineColor }
          },
          rightPriceScale: {
            borderColor: hairlineColor
          },
          timeScale: {
            borderColor: hairlineColor,
            timeVisible: true,
            secondsVisible: false
          }
        });

        const series = chart.addSeries(lc.CandlestickSeries, {
          upColor,
          downColor,
          wickUpColor: upColor,
          wickDownColor: downColor,
          borderVisible: false
        });

        chartRef.current = chart;
        seriesRef.current = series;
        setReady(true);

        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(entries => {
            const width = entries[0]?.contentRect.width ?? container.clientWidth;
            if (width > 0) {
              chart.applyOptions({ width, height });
            }
          });
          observer.observe(container);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setReady(false);
          setLoadFailed(true);
        }
      });

    return () => {
      cancelled = true;
      observer?.disconnect();
      priceLinesRef.current = [];
      seriesRef.current = null;
      chartRef.current?.remove();
      chartRef.current = null;
      setReady(false);
    };
  }, [hasCandles, height]);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!ready || !series || !chart) return;

    const data = toSortedCandles(candles);
    series.setData(data);

    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    priceLinesRef.current = [];

    const style =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(document.documentElement)
        : null;

    if (typeof entryPx === 'number' && Number.isFinite(entryPx) && entryPx > 0) {
      priceLinesRef.current.push(
        series.createPriceLine({
          price: entryPx,
          color: readThemeVar(style, '--action-perps', 'rgba(71, 124, 130, 1)'),
          lineWidth: 1,
          axisLabelVisible: true,
          title: entryLabel ?? ''
        })
      );
    }

    if (typeof liquidationPx === 'number' && Number.isFinite(liquidationPx) && liquidationPx > 0) {
      priceLinesRef.current.push(
        series.createPriceLine({
          price: liquidationPx,
          color: readThemeVar(style, '--ds-negative-ink', 'rgba(198, 58, 0, 1)'),
          lineWidth: 1,
          axisLabelVisible: true,
          title: liquidationLabel ?? ''
        })
      );
    }

    chart.timeScale().fitContent();
  }, [ready, candles, entryPx, liquidationPx, entryLabel, liquidationLabel]);

  if (!hasCandles || loadFailed) {
    return (
      <div
        className={cn('flex w-full items-center justify-center rounded-2xl bg-fill text-caption text-muted', className)}
        style={{ height }}
        data-testid={dataTestId}
      >
        {emptyLabel}
      </div>
    );
  }

  return (
    <div
      className={cn('relative w-full overflow-hidden rounded-2xl bg-fill/40', className)}
      style={{ height }}
      data-testid={dataTestId}
    >
      <div ref={containerRef} className="h-full w-full" />
      {!ready && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-caption text-muted">
          {loadingLabel}
        </div>
      )}
    </div>
  );
};
