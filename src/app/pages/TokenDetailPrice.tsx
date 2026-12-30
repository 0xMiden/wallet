import React, { FC, ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';

import { format } from 'date-fns';
import { useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { Area, AreaChart, ReferenceLine, YAxis } from 'recharts';

import { SegmentedControl, SegmentedControlItem } from 'components/ui/SegmentedControl';
import { Skeleton } from 'components/ui/Skeleton';
import { UsdAmount } from 'components/ui/TokenAmount';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { durations } from 'lib/animation';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { EDGE_SWIPE_START_PX } from 'lib/mobile/back-handler';
import { hapticLight } from 'lib/mobile/haptics';
import type { BasketComponent, KlinePoint, Timeframe, TokenPriceInfo, TokenPrices } from 'lib/prices';
import { basketChange24h, basketKlines } from 'lib/prices/basket';
import { useDisplayKlines } from 'lib/prices/display-klines';
import { useWalletStore } from 'lib/store';
import { ChartContainer } from 'lib/ui/charts';
import { cn } from 'lib/ui/util';
import { formatRulePriceDisplay } from 'screens/alerts/alert-formatting';

import { TokenDetailFigure, TokenDetailUnder } from './TokenDetailParts';

const ALERT_LINE_LABEL_PROPS = {
  position: 'insideTopRight' as const,
  fill: 'var(--ds-pending-ink)',
  fontSize: 10
};

type ChartRange = Exclude<Timeframe, '1Y'>;
const TIMEFRAMES: ChartRange[] = ['1H', '1D', '1W', '1M', 'YTD'];

// Timeframe codes read the same in every language, so they are their own labels.
const TIMEFRAME_ITEMS: SegmentedControlItem<ChartRange>[] = TIMEFRAMES.map(tf => ({
  id: tf,
  label: tf,
  'data-testid': `token-detail-timeframe-${tf}`
}));

const RANGE_LABEL_KEYS: Record<ChartRange, string> = {
  '1H': 'tokenDetailRangeHour',
  '1D': 'tokenDetailRangeDay',
  '1W': 'tokenDetailRangeWeek',
  '1M': 'tokenDetailRangeMonth',
  YTD: 'tokenDetailRangeYear'
};

const FIXED_LINE_STEPS = 48;

/** A fixed rate's line: that one price at even steps across the range, so it reads like any other. */
function fixedLine(price: number, range: ChartRange): KlinePoint[] {
  const now = new Date();
  const start = new Date(now);
  if (range === '1H') start.setHours(now.getHours() - 1);
  else if (range === '1D') start.setDate(now.getDate() - 1);
  else if (range === '1W') start.setDate(now.getDate() - 7);
  else if (range === '1M') start.setMonth(now.getMonth() - 1);
  else start.setTime(new Date(now.getFullYear(), 0, 1).getTime());
  const step = (now.getTime() - start.getTime()) / FIXED_LINE_STEPS;
  return Array.from({ length: FIXED_LINE_STEPS + 1 }, (_, i) => ({ time: start.getTime() + i * step, value: price }));
}

type Direction = 'up' | 'down' | 'flat';

// The line takes the direction of the range on screen, never the brand orange, which reads as a loss.
const CHART_COLOR: Record<Direction, string> = {
  up: 'var(--ds-positive-ink)',
  down: 'var(--ds-negative-tint-ink)',
  flat: 'var(--ds-muted)'
};
const CHANGE_CLASS: Record<Direction, string | undefined> = {
  up: 'text-positive-ink',
  down: 'text-negative-tint-ink',
  flat: undefined
};
const CHANGE_MARK: Record<Direction, string> = { up: '▲ ', down: '▼ ', flat: '' };
const CHART_STROKE = 'var(--color-price)';
const CHART_MARGIN = { top: 0, right: 0, bottom: 0, left: 0 };

// The fewest decimals the unit price shows, by price symbol. A stablecoin moves in its fourth to
// sixth decimal, which two would round away (#1239).
const PRICE_MINIMUM_DECIMALS: Record<string, number> = { USDC: 6 };

function priceMinimumDecimals(symbol: string, price: number): number {
  return PRICE_MINIMUM_DECIMALS[symbol] ?? (price < 1 ? 4 : 2);
}

function formatPointTime(timestamp: number, tf: Timeframe): string {
  const date = new Date(timestamp);
  if (tf === '1H' || tf === '1D') return format(date, 'HH:mm');
  return format(date, 'HH:mm, dd MMM');
}

interface PriceMove {
  direction: Direction;
  amount: number;
  percent: string;
}

/**
 * The move from `start` to `price`. Its direction is the percent's as SHOWN (two decimals), so a move that rounds
 * to 0.00% reads flat and never as a coloured nothing.
 */
function priceMove(start: number | undefined, price: number): PriceMove | undefined {
  if (start === undefined || !Number.isFinite(start) || start <= 0) return undefined;
  const shown = Number((((price - start) / start) * 100).toFixed(2));
  return {
    direction: shown > 0 ? 'up' : shown < 0 ? 'down' : 'flat',
    amount: Math.abs(price - start),
    percent: Math.abs(shown).toFixed(2)
  };
}

/** The line bending from one range's shape to the next. */
const LINE_BEND_MS = durations.normal * 1000;

interface TokenDetailPriceProps {
  symbol: string;
  tokenId?: string;
  priceInfo: TokenPriceInfo;
  basket?: { composition: BasketComponent[]; prices: TokenPrices; lastKnown: boolean };
  /** The token's logo and name, drawn over the price. */
  identity: ReactNode;
  /** A mark under the price's move, above the line. */
  flag?: ReactNode;
  /** Runs the line to the page's edges, past its 16px margin. */
  bleed: boolean;
}

/** The token's price as the page's hero, and its chart. Holding the line reads that moment's price in the hero. */
export const TokenDetailPrice: FC<TokenDetailPriceProps> = ({
  symbol,
  tokenId,
  priceInfo,
  basket,
  identity,
  flag,
  bleed
}) => {
  const { t } = useTranslation();
  const fillId = `token-price-fill-${useId().replace(/:/g, '')}`;
  const [timeframe, setTimeframe] = useState<ChartRange>('1D');
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const alertScope = buildAlertScopeKey(accountPublicKey, getEffectiveNetworkName());
  const spotAlertTargets = useMemo(
    () =>
      (rulesByScope[alertScope] ?? []).flatMap(r => {
        if (r.status !== 'active' || r.kind !== 'spot_price_target') return [];
        const matches =
          (tokenId && r.params.tokenId === tokenId) || r.params.symbol.toUpperCase() === symbol.toUpperCase();
        if (!matches) return [];
        const price = Number(r.params.targetPrice);
        if (!Number.isFinite(price) || price <= 0) return [];
        const arrow = r.params.direction === 'above' ? '↑' : '↓';
        return [{ id: r.id, price, label: `${arrow} $${formatRulePriceDisplay(price)}` }];
      }),
    [alertScope, rulesByScope, symbol, tokenId]
  );

  // A fixed rate has no market, so nothing is fetched for it: its line is the rate itself.
  const fixed = priceInfo.kind === 'fixed';
  const symbols = basket ? [...new Set(basket.composition.map(component => component.priceSymbol))].sort() : [symbol];
  const candles = useDisplayKlines(fixed ? undefined : symbols, timeframe, basket?.prices ?? { [symbol]: priceInfo });
  const chartData: KlinePoint[] = useMemo(
    () =>
      fixed
        ? fixedLine(priceInfo.price, timeframe)
        : basket
          ? basketKlines(
              basket.composition,
              basket.composition.flatMap(component => candles?.get(component.priceSymbol) ?? []),
              priceInfo.price,
              basket.prices
            )
          : (candles?.get(symbol)?.points ?? []),
    [basket, candles, fixed, priceInfo.price, symbol, timeframe]
  );
  const loading = !fixed && candles === undefined;
  const seriesId = symbols.join();
  // The last line drawn. A tapped range that is still loading keeps it, dimmed, until its own line can move in.
  const drawn = useRef<{ seriesId: string; timeframe: ChartRange; points: KlinePoint[] } | null>(null);
  const kept = loading && drawn.current?.seriesId === seriesId ? drawn.current : null;
  const line = kept?.points ?? chartData;
  // The figures belong to the line on screen, so a dimmed line keeps its own range's.
  const shownRange = kept?.timeframe ?? timeframe;
  const hasChartData = line.length > 0;
  useEffect(() => {
    if (!loading) drawn.current = chartData.length > 0 ? { seriesId, timeframe, points: chartData } : null;
  }, [chartData, loading, seriesId, timeframe]);
  // Only a tapped range bends the line: the first draw and a price refresh are drawn at once.
  const reduceMotion = useReducedMotion();
  const [bendTo, setBendTo] = useState<ChartRange | null>(null);
  const bending = bendTo === timeframe && !loading && !reduceMotion;
  useEffect(() => {
    if (!bending) return;
    const timer = setTimeout(() => setBendTo(null), LINE_BEND_MS + 100);
    return () => clearTimeout(timer);
  }, [bending]);
  const visibleSpotAlertTargets = useMemo(() => {
    if (!hasChartData || spotAlertTargets.length === 0) return [];
    const values = line.map(d => d.value);
    const low = Math.min(...values) * 0.7;
    const high = Math.max(...values) * 1.35;
    return spotAlertTargets.filter(target => target.price >= low && target.price <= high);
  }, [hasChartData, line, spotAlertTargets]);
  const yDomain: [number, number] = (() => {
    if (!hasChartData) return [0, 1];
    const values = [...line.map(d => d.value), ...visibleSpotAlertTargets.map(target => target.price)];
    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    const padding = (maxVal - minVal) * 0.05 || maxVal * 0.01;
    return [minVal - padding, maxVal + padding];
  })();

  const [readIndex, setReadIndex] = useState<number | null>(null);
  const lastIndex = line.length - 1;
  const readable = !kept && !loading && hasChartData;
  const point = readable && readIndex !== null ? line[Math.min(readIndex, lastIndex)] : undefined;
  const pointIndex = readIndex === null ? lastIndex : Math.min(readIndex, lastIndex);

  const percentage =
    basket && !basket.lastKnown ? basketChange24h(basket.composition, basket.prices) : priceInfo.percentageChange24h;
  // The feed's own 24h percent is the day's move, and without it the day has none: a basket with an unquoted token has a
  // line but no honest move. Every other range starts at its line's first point.
  const dayStart =
    shownRange === '1D' && percentage !== undefined && Number.isFinite(percentage)
      ? priceInfo.price / (1 + percentage / 100)
      : undefined;
  const start = shownRange === '1D' ? dayStart : line[0]?.value;
  const rangeMove = priceMove(start, priceInfo.price);
  const price = point?.value ?? priceInfo.price;
  const move = point ? priceMove(start, price) : rangeMove;
  const minimumFractionDigits = priceMinimumDecimals(symbol, priceInfo.price);
  const priceText = formatUsdDisplay(price, { minimumFractionDigits });
  const chartConfig = { price: { color: CHART_COLOR[fixed ? 'up' : (rangeMove?.direction ?? 'flat')] } };

  const readAt = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!readable) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const fraction = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    setReadIndex(Math.round(fraction * lastIndex));
  };
  const stopReading = () => setReadIndex(null);
  const readWithKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!readable) return;
    const targets: Record<string, number> = {
      ArrowLeft: pointIndex - 1,
      ArrowRight: pointIndex + 1,
      Home: 0,
      End: lastIndex
    };
    const next = targets[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setReadIndex(Math.min(lastIndex, Math.max(0, next)));
  };

  return (
    <section data-testid="token-detail-price">
      <div className="flex flex-col items-center" data-testid="token-detail-hero">
        {identity}
        <TokenDetailFigure text={priceText}>
          {/* A price being read off the line is that point's at once; only the live price counts to its next value. */}
          <UsdAmount
            amount={price}
            minimumFractionDigits={minimumFractionDigits}
            animated={!point}
            data-testid="token-detail-market-price"
          />
        </TokenDetailFigure>
        {(move || point) && (
          <TokenDetailUnder>
            {move && (
              <span className={CHANGE_CLASS[move.direction]} data-testid="token-detail-price-change">
                {`${CHANGE_MARK[move.direction]}${formatUsdDisplay(move.amount)} (${move.percent}%)`}
              </span>
            )}{' '}
            <span data-testid="token-detail-price-range">
              {point?.time ? formatPointTime(point.time, shownRange) : t(RANGE_LABEL_KEYS[shownRange])}
            </span>
          </TokenDetailUnder>
        )}
        {flag}
      </div>
      <div
        className={cn(
          'mt-3.5 transition-opacity duration-180 motion-reduce:transition-none',
          // A fixed rate's level line stops short of the right edge at its dot: full width, it reads as a divider.
          fixed ? 'mr-2 h-18' : 'h-32.5',
          bleed && hasChartData && (fixed ? '-ml-4' : '-mx-4'),
          kept && 'pointer-events-none opacity-40'
        )}
        aria-busy={loading || undefined}
        data-testid="token-detail-chart"
      >
        {loading && !kept ? (
          <Skeleton className="h-full w-full rounded-2xl" />
        ) : !hasChartData ? (
          <div
            className="flex h-full items-center justify-center text-body-sm text-muted"
            role="status"
            data-testid="token-detail-chart-unavailable"
          >
            {t('unavailable')}
          </div>
        ) : (
          <div
            role="slider"
            tabIndex={readable ? 0 : -1}
            aria-label={t('tokenDetailPriceChart')}
            aria-valuemin={0}
            aria-valuemax={lastIndex}
            aria-valuenow={pointIndex}
            aria-valuetext={[
              priceText,
              point?.time ? formatPointTime(point.time, shownRange) : t(RANGE_LABEL_KEYS[shownRange])
            ].join(', ')}
            // `pan-y`: an upward or downward drag still scrolls the page, and cancels the reading.
            className="relative h-full w-full touch-pan-y select-none outline-none [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset"
            data-testid="token-detail-chart-reader"
            data-owns-touch=""
            onPointerDown={event => {
              // A touch at the screen's edge is the start of a back swipe, not a reading.
              if (event.pointerType === 'touch') {
                if (event.clientX < EDGE_SWIPE_START_PX) return;
                hapticLight();
              }
              readAt(event);
            }}
            onPointerMove={event => {
              if (event.pointerType === 'touch' && readIndex === null) return;
              readAt(event);
            }}
            onPointerUp={event => {
              if (event.pointerType !== 'mouse') stopReading();
            }}
            onPointerCancel={stopReading}
            onPointerLeave={stopReading}
            onKeyDown={readWithKeys}
            onBlur={stopReading}
          >
            <ChartContainer config={chartConfig} className="pointer-events-none h-full w-full aspect-auto">
              <AreaChart data={line} margin={CHART_MARGIN} accessibilityLayer={false}>
                <defs>
                  {/* The line's own colour fading to nothing: an area, not a second colour. */}
                  <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={CHART_STROKE} stopOpacity={0.22} />
                    <stop offset="100%" stopColor={CHART_STROKE} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <YAxis domain={yDomain} hide />
                <Area
                  type="monotone"
                  dataKey="value"
                  stroke={CHART_STROKE}
                  strokeWidth={2.5}
                  fill={fixed ? 'none' : `url(#${fillId})`}
                  dot={false}
                  activeDot={false}
                  isAnimationActive={bending}
                  animationDuration={LINE_BEND_MS}
                  animationEasing="ease-in-out"
                />
                {visibleSpotAlertTargets.map(target => (
                  <ReferenceLine
                    key={target.id}
                    y={target.price}
                    stroke="var(--ds-pending-ink)"
                    strokeDasharray="4 4"
                    label={{
                      ...ALERT_LINE_LABEL_PROPS,
                      value: target.label
                    }}
                  />
                ))}
              </AreaChart>
            </ChartContainer>
            {fixed && !point && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-full size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{
                  top: `${
                    yDomain[1] !== yDomain[0]
                      ? ((yDomain[1] - (line[line.length - 1]?.value ?? yDomain[0])) / (yDomain[1] - yDomain[0])) * 100
                      : 50
                  }%`,
                  backgroundColor: chartConfig.price.color
                }}
                data-testid="token-detail-chart-now"
              />
            )}
            {point && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 w-px bg-muted"
                style={{ left: `${lastIndex > 0 ? (pointIndex / lastIndex) * 100 : 50}%` }}
                data-testid="token-detail-chart-cursor"
              >
                <span
                  className="absolute left-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-page"
                  style={{
                    top: `${((yDomain[1] - point.value) / (yDomain[1] - yDomain[0])) * 100}%`,
                    backgroundColor: chartConfig.price.color
                  }}
                />
              </span>
            )}
          </div>
        )}
      </div>
      <SegmentedControl
        items={TIMEFRAME_ITEMS}
        value={timeframe}
        onChange={next => {
          setReadIndex(null);
          setBendTo(next);
          setTimeframe(next);
        }}
        size="lg"
        layout="fill"
        aria-label={t('chartTimeframe')}
        className="mt-2"
      />
    </section>
  );
};
