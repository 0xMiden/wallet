import React, { FC, useEffect } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Pill, Skeleton, UsdAmount } from 'components/ui';
import {
  clearWarmSidebarStrips,
  isSidebarStripLiveSettled,
  readWarmSidebarPredictionsStrip,
  summarizePredictionsBurnerSnapshots
} from 'lib/extension/sidebar-home-strips';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePredictionsStore } from 'lib/predictions/store';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { formatSignedUsd } from './formatters';

export interface PredictionsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact Predictions portfolio strip for Home overview (`Explore` and `CommandPortfolio`).
 * Uses RAM-only warm sidebar strip data across reopen hydration and `<Skeleton>` for un-cached exposure loads.
 */
export const PredictionsHomeStrip: FC<PredictionsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const { canOpenPredictions, closeOnly } = usePredictionsAvailability({ load: false });

  const loaded = usePredictionsStore(state => state.loaded);
  const exposureChecking = usePredictionsStore(state => state.exposureChecking);
  const hasAnyExposure = usePredictionsStore(state => state.hasAnyExposure);
  const hasActiveTransfers = usePredictionsStore(state => state.hasActiveTransfers);
  const totalExposureUsd = usePredictionsStore(state => state.totalExposureUsd);
  const burners = usePredictionsStore(state => state.burners);
  const burnerSnapshots = usePredictionsStore(state => state.burnerSnapshots);
  const accountPublicKey = useWalletStore(state => state?.currentAccount?.publicKey ?? null);
  const networkName = getEffectiveNetworkName();

  const settledLive = isSidebarStripLiveSettled({ loaded, exposureChecking, burners, burnerSnapshots });
  const warm = settledLive ? null : readWarmSidebarPredictionsStrip(accountPublicKey, networkName);

  useEffect(() => {
    if (settledLive) {
      clearWarmSidebarStrips('predictions');
    }
  }, [settledLive]);

  const summary = warm
    ? warm
    : loaded && hasAnyExposure
      ? summarizePredictionsBurnerSnapshots(burnerSnapshots, totalExposureUsd, closeOnly)
      : null;

  if (!summary) {
    // Never flash `$0.00` while initial exposure check is in flight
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

    return null;
  }

  const {
    totalExposureUsd: displayExposureUsd,
    positionCount,
    totalUnrealizedPnl,
    hasCostBasis,
    closeOnly: effectiveCloseOnly
  } = summary;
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
              {effectiveCloseOnly && (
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
          <UsdAmount amount={displayExposureUsd} rounding="down" className="text-value text-ink" />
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
