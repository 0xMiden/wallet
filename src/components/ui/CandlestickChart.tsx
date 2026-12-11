import React, { FC, useEffect, useRef, useState } from 'react';

import type { CandlestickData, IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from 'lightweight-charts';

import type { CandleBar } from 'lib/perps/types';
import { cn } from 'lib/ui/util';

import { Skeleton } from './Skeleton';

export type CandlestickPriceFormat =
  | { type: 'price'; precision?: number; minMove?: number }
  | { type: 'percent'; precision?: number; minMove?: number }
  | { type: 'custom'; minMove?: number; formatter: (price: number) => string };

export interface CandlestickAlertLine {
  id: string;
  price: number;
  label: string;
  color?: string;
}

export interface CandlestickChartProps {
  candles: readonly CandleBar[];
  seriesKey?: string;
  entryPx?: number | null;
  liquidationPx?: number | null;
  entryLabel?: string;
  liquidationLabel?: string;
  alertLines?: readonly CandlestickAlertLine[];
  priceFormat?: CandlestickPriceFormat;
  emptyMessage?: string;
  emptyLabel: string;
  loadingLabel: string;
  height?: number;
  className?: string;
  'data-testid'?: string;
}

function readThemePalette() {
  const style =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(document.documentElement)
      : null;

  return {
    textColor: readThemeVar(style, '--ds-muted', 'rgba(107, 107, 107, 1)'),
    hairlineColor: readThemeVar(style, '--ds-hairline', 'rgba(63, 63, 63, 0.1)'),
    upColor: readThemeVar(style, '--ds-positive-ink', 'rgba(61, 122, 52, 1)'),
    downColor: readThemeVar(style, '--ds-negative-ink', 'rgba(198, 58, 0, 1)')
  };
}

function readThemeVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim();
  return value ? value : fallback;
}

type CandlePoint = CandlestickData<UTCTimestamp>;

function toSortedCandles(candles: readonly CandleBar[]): CandlePoint[] {
  const deduped = new Map<number, CandlePoint>();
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

function sameCandle(left: CandlePoint, right: CandlePoint): boolean {
  return (
    left.time === right.time &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close
  );
}

/**
 * Interactive TradingView candlestick chart loaded lazily via dynamic import so background
 * bundles never pull `lightweight-charts`.
 */
export const CandlestickChart: FC<CandlestickChartProps> = ({
  candles,
  seriesKey,
  entryPx,
  liquidationPx,
  entryLabel,
  liquidationLabel,
  alertLines,
  priceFormat,
  emptyMessage,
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
  const alertColorMetaRef = useRef<Map<IPriceLine, string | undefined>>(new Map());
  const renderedDataRef = useRef<{ key: string | undefined; data: CandlePoint[] } | null>(null);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const priceFormatRef = useRef(priceFormat);
  priceFormatRef.current = priceFormat;

  const hasCandles = candles.length >= 2;

  useEffect(() => {
    setLoadFailed(false);
    if (!hasCandles) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;

    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    const alertColorMeta = alertColorMetaRef.current;

    void import('lightweight-charts')
      .then(lc => {
        if (cancelled || !containerRef.current) return;

        const palette = readThemePalette();

        const chart = lc.createChart(container, {
          width: container.clientWidth || 320,
          height,
          layout: {
            attributionLogo: false,
            background: { color: 'transparent' },
            textColor: palette.textColor
          },
          grid: {
            vertLines: { color: palette.hairlineColor },
            horzLines: { color: palette.hairlineColor }
          },
          rightPriceScale: {
            borderColor: palette.hairlineColor
          },
          timeScale: {
            borderColor: palette.hairlineColor,
            timeVisible: true,
            secondsVisible: false,
            rightOffset: 2
          }
        });

        const series = chart.addSeries(lc.CandlestickSeries, {
          upColor: palette.upColor,
          downColor: palette.downColor,
          wickUpColor: palette.upColor,
          wickDownColor: palette.downColor,
          borderVisible: false,
          lastValueVisible: false,
          ...(priceFormatRef.current ? { priceFormat: priceFormatRef.current } : {})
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

        if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
          themeObserver = new MutationObserver(() => {
            const next = readThemePalette();
            chart.applyOptions({
              layout: { textColor: next.textColor },
              grid: {
                vertLines: { color: next.hairlineColor },
                horzLines: { color: next.hairlineColor }
              },
              rightPriceScale: { borderColor: next.hairlineColor },
              timeScale: { borderColor: next.hairlineColor }
            });
            if (typeof series.applyOptions === 'function') {
              series.applyOptions({
                upColor: next.upColor,
                downColor: next.downColor,
                wickUpColor: next.upColor,
                wickDownColor: next.downColor
              });
            }
            const nextPendingColor = readThemeVar(
              typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
                ? window.getComputedStyle(document.documentElement)
                : null,
              '--ds-pending-ink',
              'rgba(184, 69, 26, 1)'
            );
            for (const [priceLine, customColor] of alertColorMetaRef.current.entries()) {
              if (
                !customColor &&
                typeof (priceLine as { applyOptions?: (opts: { color: string }) => void }).applyOptions === 'function'
              ) {
                (priceLine as { applyOptions: (opts: { color: string }) => void }).applyOptions({
                  color: nextPendingColor
                });
              }
            }
          });
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'data-network']
          });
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
      themeObserver?.disconnect();
      priceLinesRef.current = [];
      alertColorMeta.clear();
      renderedDataRef.current = null;
      seriesRef.current = null;
      chartRef.current?.remove();
      chartRef.current = null;
      setReady(false);
    };
  }, [hasCandles, height]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!ready || !series || !priceFormat || typeof series.applyOptions !== 'function') return;
    series.applyOptions({ priceFormat });
  }, [ready, priceFormat]);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!ready || !series || !chart) return;

    const data = toSortedCandles(candles);
    const previous = renderedDataRef.current;
    const resetViewport = !previous || previous.data.length === 0 || previous.key !== seriesKey;
    const lastIndex = (previous?.data.length ?? 0) - 1;

    if (
      previous &&
      !resetViewport &&
      data.length >= previous.data.length &&
      data[lastIndex]?.time === previous.data[lastIndex]?.time &&
      previous.data.slice(0, lastIndex).every((bar, index) => sameCandle(bar, data[index]!))
    ) {
      if (!sameCandle(previous.data[lastIndex]!, data[lastIndex]!)) series.update(data[lastIndex]!);
      for (const newBar of data.slice(lastIndex + 1)) series.update(newBar);
    } else {
      series.setData(data);
    }
    if (resetViewport && data.length > 0) chart.timeScale().fitContent();
    renderedDataRef.current = { key: seriesKey, data };
  }, [ready, candles, seriesKey]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!ready || !series) return;

    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    priceLinesRef.current = [];
    alertColorMetaRef.current.clear();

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

    if (alertLines?.length) {
      const defaultAlertColor = readThemeVar(style, '--ds-pending-ink', 'rgba(184, 69, 26, 1)');
      for (const line of alertLines) {
        if (!Number.isFinite(line.price) || line.price <= 0) continue;
        const created = series.createPriceLine({
          price: line.price,
          color: line.color ?? defaultAlertColor,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: line.label
        });
        priceLinesRef.current.push(created);
        alertColorMetaRef.current.set(created, line.color);
      }
    }
  }, [ready, entryPx, liquidationPx, entryLabel, liquidationLabel, alertLines]);

  if (!hasCandles || loadFailed) {
    return (
      <div
        className={cn(
          'flex w-full items-center justify-center rounded-2xl bg-fill px-4 text-center text-caption text-muted',
          className
        )}
        style={{ height }}
        data-testid={dataTestId}
      >
        {emptyMessage ?? emptyLabel}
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
        <div className="pointer-events-none absolute inset-0" aria-busy="true">
          <Skeleton className="h-full w-full rounded-xl" />
          <span className="sr-only">{loadingLabel}</span>
        </div>
      )}
    </div>
  );
};
