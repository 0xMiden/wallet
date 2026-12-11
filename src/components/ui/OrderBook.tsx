import React, { FC } from 'react';

import BigNumber from 'bignumber.js';

import { hapticSelection } from 'lib/mobile/haptics';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { L2BookLevel, L2BookSnapshot } from 'lib/perps/types';
import { cn } from 'lib/ui/util';

export interface OrderBookProps {
  book: L2BookSnapshot | null;
  szDecimals: number;
  levelsCount?: number;
  priceLabel: string;
  sizeLabel: string;
  spreadLabel: string;
  emptyLabel: string;
  onSelectPrice?: (px: string) => void;
  formatPrice?: (px: string) => string;
  formatSpread?: (spread: number, bestBid: number, bestAsk: number) => string;
  className?: string;
  'data-testid'?: string;
}

function formatLevelSize(sz: string, szDecimals: number): string {
  try {
    const bn = new BigNumber(sz);
    if (!bn.isFinite() || bn.lt(0)) return sz;
    const maxDisplayDecimals = bn.gte(0.0001) ? Math.min(szDecimals, 4) : szDecimals;
    return formatPerpsDecimal(bn.decimalPlaces(maxDisplayDecimals, BigNumber.ROUND_HALF_UP));
  } catch {
    return sz;
  }
}

function maxLevelSize(levels: readonly L2BookLevel[]): BigNumber {
  let max = new BigNumber(0);
  for (const level of levels) {
    const bn = new BigNumber(level.sz);
    if (bn.isFinite() && bn.gt(max)) max = bn;
  }
  return max;
}

function computeSpread(bestBid?: L2BookLevel, bestAsk?: L2BookLevel): string {
  if (!bestBid || !bestAsk) return '-';
  const bid = new BigNumber(bestBid.px);
  const ask = new BigNumber(bestAsk.px);
  if (!bid.isFinite() || !ask.isFinite() || ask.lte(0)) return '-';
  const diff = ask.minus(bid);
  const pct = diff.div(ask).times(100);
  return `${formatPerpsDecimal(diff)} (${pct.toFixed(3)}%)`;
}

/**
 * Tap-to-fill L2 order book displaying bids, asks, spread, and proportional depth shading.
 */
export const OrderBook: FC<OrderBookProps> = ({
  book,
  szDecimals,
  levelsCount = 6,
  priceLabel,
  sizeLabel,
  spreadLabel,
  emptyLabel,
  onSelectPrice,
  formatPrice,
  formatSpread,
  className,
  'data-testid': dataTestId
}) => {
  const rawBids = book?.levels[0] ?? [];
  const rawAsks = book?.levels[1] ?? [];
  const bids = rawBids.slice(0, levelsCount);
  const asksAscending = [...rawAsks].slice(0, levelsCount);
  const asksDisplay = [...asksAscending].reverse();

  if (bids.length === 0 && asksDisplay.length === 0) {
    return (
      <div
        className={cn(
          'flex min-h-40 w-full items-center justify-center rounded-2xl bg-fill p-4 text-caption text-muted',
          className
        )}
        data-testid={dataTestId}
      >
        {emptyLabel}
      </div>
    );
  }

  const maxDepth = BigNumber.max(maxLevelSize(bids), maxLevelSize(asksDisplay));
  const spreadText = (() => {
    const bestBid = bids[0];
    const bestAsk = asksAscending[0];
    if (formatSpread && bestBid && bestAsk) {
      const b = Number(bestBid.px);
      const a = Number(bestAsk.px);
      if (Number.isFinite(b) && Number.isFinite(a)) {
        return formatSpread(a - b, b, a);
      }
    }
    return computeSpread(bestBid, bestAsk);
  })();

  const depthPct = (sz: string): number => {
    if (maxDepth.lte(0)) return 0;
    const bn = new BigNumber(sz);
    if (!bn.isFinite()) return 0;
    return Math.min(100, Math.max(4, bn.div(maxDepth).times(100).toNumber()));
  };

  const renderRow = (level: L2BookLevel, side: 'ask' | 'bid', index: number) => {
    const displayPx = formatPrice ? formatPrice(level.px) : level.px;
    const rowContent = (
      <>
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-y-0 right-0 rounded-r-lg',
            side === 'ask' ? 'bg-negative-tint' : 'bg-positive-tint'
          )}
          style={{ width: `${depthPct(level.sz)}%` }}
        />
        <span
          className={cn(
            'relative z-10 text-badge tabular-nums',
            side === 'ask' ? 'text-negative-tint-ink' : 'text-positive-tint-ink'
          )}
        >
          {displayPx}
        </span>
        <span className="relative z-10 text-badge text-ink tabular-nums">{formatLevelSize(level.sz, szDecimals)}</span>
      </>
    );

    if (!onSelectPrice) {
      return (
        <div
          key={`${side}-${index}-${level.px}`}
          role="group"
          aria-label={`${priceLabel} ${displayPx}, ${sizeLabel} ${formatLevelSize(level.sz, szDecimals)}`}
          className="relative flex w-full items-center justify-between overflow-hidden rounded-lg px-2 py-1 text-left cursor-default"
        >
          {rowContent}
        </div>
      );
    }

    return (
      <button
        key={`${side}-${index}-${level.px}`}
        type="button"
        onClick={() => {
          void hapticSelection();
          onSelectPrice(level.px);
        }}
        aria-label={`${displayPx} ${formatLevelSize(level.sz, szDecimals)}`}
        className="relative flex min-h-11 w-full items-center justify-between overflow-hidden rounded-lg px-2 py-1 text-left outline-none transition-colors hover:bg-fill-pressed focus-visible:ring-2 focus-visible:ring-accent-primary"
      >
        {rowContent}
      </button>
    );
  };

  return (
    <div className={cn('flex flex-col gap-1 rounded-2xl bg-fill p-3', className)} data-testid={dataTestId}>
      <div className="flex items-center justify-between px-2 pb-1 text-badge text-muted">
        <span>{priceLabel}</span>
        <span>{sizeLabel}</span>
      </div>

      <div className="flex flex-col gap-0.5">{asksDisplay.map((level, i) => renderRow(level, 'ask', i))}</div>

      <div className="my-1 flex items-center justify-between rounded-lg bg-page px-2 py-1 text-badge text-muted tabular-nums">
        <span>{spreadLabel}</span>
        <span className="text-ink">{spreadText}</span>
      </div>

      <div className="flex flex-col gap-0.5">{bids.map((level, i) => renderRow(level, 'bid', i))}</div>
    </div>
  );
};
