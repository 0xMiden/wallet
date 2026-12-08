import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Pill, Skeleton } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { usePredictionsStore } from 'lib/predictions/store';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { formatSignedUsd } from './formatters';

export interface PredictionsHomeStripProps {
  variant?: 'portfolio' | 'discovery';
  reveal?: boolean;
}

/**
 * Compact Predictions strip for Home overview (`Explore` and `CommandPortfolio`):
 * - `portfolio` renders beside `PerpsHomeStrip` when exposed (using a `<Skeleton>` before initial
 *   exposure snapshot completes so `$0.00` never flashes on startup).
 * - `discovery` renders a quiet compact entry row below Assets for unexposed users with trading enabled.
 */
export const PredictionsHomeStrip: FC<PredictionsHomeStripProps> = ({ variant = 'portfolio', reveal }) => {
  const { t } = useTranslation();
  const { configResolved, tradeAvailable, closeOnly, canOpenPredictions } = usePredictionsAvailability({ load: false });

  const loaded = usePredictionsStore(state => state.loaded);
  const exposureChecking = usePredictionsStore(state => state.exposureChecking);
  const hasAnyExposure = usePredictionsStore(state => state.hasAnyExposure);
  const hasActiveTransfers = usePredictionsStore(state => state.hasActiveTransfers);
  const totalExposureUsd = usePredictionsStore(state => state.totalExposureUsd);
  const burnerSnapshots = usePredictionsStore(state => state.burnerSnapshots);

  if (variant === 'discovery') {
    if (!configResolved || !tradeAvailable || closeOnly || hasAnyExposure || exposureChecking) {
      return null;
    }

    return (
      <div data-home-reveal={reveal ? '' : undefined}>
        <button
          type="button"
          data-testid="predictions-discovery-strip"
          onClick={() => navigate('/predictions')}
          className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-fill px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-predictions-tint text-accent-predictions-ink">
              <Icon name={IconName.Predictions} size="sm" />
            </span>
            <div className="min-w-0">
              <div className="text-row-title font-semibold text-ink">{t('predictions')}</div>
              <div className="truncate text-caption text-muted">{t('predictionsDiscoverySubtitle')}</div>
            </div>
          </div>
          <span className="flex shrink-0 items-center gap-1 text-caption font-semibold text-accent-predictions-ink">
            <span>{t('predictionsBrowseCta')}</span>
            <Icon name={IconName.ChevronRight} size="xs" />
          </span>
        </button>
      </div>
    );
  }

  // Portfolio variant: never flash `$0.00` while initial exposure check is in flight
  if (!canOpenPredictions && !hasAnyExposure && !hasActiveTransfers) {
    return null;
  }

  if (!loaded && (exposureChecking || hasAnyExposure || hasActiveTransfers)) {
    if (!hasAnyExposure && !hasActiveTransfers) return null;
    return (
      <div data-home-reveal={reveal ? '' : undefined} data-testid="predictions-home-strip-skeleton">
        <div className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-accent-predictions-tint px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Skeleton className="size-8 rounded-full" />
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-4 w-24 rounded" />
              <Skeleton className="h-3 w-32 rounded" />
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <Skeleton className="h-4 w-16 rounded" />
            <Skeleton className="h-3 w-12 rounded" />
          </div>
        </div>
      </div>
    );
  }

  if (!loaded || !hasAnyExposure) {
    return null;
  }

  let positionCount = 0;
  let totalUnrealizedPnl = 0;
  let hasCostBasis = false;
  for (const snap of Object.values(burnerSnapshots)) {
    for (const h of snap.holdings) {
      const sharesNum = Number(h.shares);
      if (!Number.isFinite(sharesNum) || sharesNum <= 0) continue;
      positionCount += 1;
      const val = Number(h.marketValueUsd);
      const entry = h.entryNtlUsd !== undefined ? Number(h.entryNtlUsd) : NaN;
      if (Number.isFinite(val) && Number.isFinite(entry) && entry > 0) {
        hasCostBasis = true;
        totalUnrealizedPnl += val - entry;
      }
    }
  }

  const pnlPositive = totalUnrealizedPnl >= 0;

  return (
    <div data-home-reveal={reveal ? '' : undefined}>
      <button
        type="button"
        data-testid="predictions-home-strip"
        onClick={() => navigate('/predictions')}
        className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-accent-predictions-tint px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-page text-accent-predictions">
            <Icon name={IconName.Predictions} size="sm" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-row-title font-semibold text-accent-predictions-ink">{t('predictions')}</span>
              {closeOnly && (
                <Pill size="xs" tone="warning">
                  {t('predictionsCloseOnlyBadge')}
                </Pill>
              )}
            </div>
            <div className="text-caption text-muted">
              {positionCount > 0
                ? positionCount === 1
                  ? t('predictionsPositionsCountOne')
                  : t('predictionsPositionsCount', { count: positionCount })
                : t('predictionsCashAvailableLabel')}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
          <span className="text-value text-ink">{formatUsdDisplay(totalExposureUsd.toFixed(2))}</span>
          {hasCostBasis && (
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 text-badge font-semibold',
                pnlPositive ? 'bg-positive-tint text-positive-tint-ink' : 'bg-negative-tint text-negative-tint-ink'
              )}
            >
              {formatSignedUsd(totalUnrealizedPnl)}
            </span>
          )}
        </div>
      </button>
    </div>
  );
};
