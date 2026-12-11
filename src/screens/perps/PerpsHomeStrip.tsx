import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { UsdAmount } from 'components/ui';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { usePerpsStore } from 'lib/perps/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { formatGroupedSignedUsd } from './formatters';

export interface PerpsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact active-positions strip displayed on Home overview when any burner holds exposure.
 * Never renders before `loaded` resolves so `$0.00` never flashes on startup.
 */
export const PerpsHomeStrip: FC<PerpsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const loaded = usePerpsStore(state => state.loaded);
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const totalExposureUsd = usePerpsStore(state => state.totalExposureUsd);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);

  if (!loaded || !hasAnyExposure) return null;

  let positionCount = 0;
  let totalUnrealizedPnl = 0;
  for (const snap of Object.values(burnerSnapshots)) {
    const positions = snap.clearinghouse?.assetPositions ?? [];
    for (const item of positions) {
      const szi = Number(item.position.szi);
      if (Number.isFinite(szi) && Math.abs(szi) > 0) {
        positionCount += 1;
        const pnl = Number(item.position.unrealizedPnl);
        if (Number.isFinite(pnl)) totalUnrealizedPnl += pnl;
      }
    }
  }

  const pnlPositive = totalUnrealizedPnl >= 0;
  const hiddenAmountText = formatPrivateAmount('', true);

  return (
    <div data-home-reveal={reveal ? '' : undefined}>
      <button
        type="button"
        data-testid="perps-home-strip"
        onClick={() => navigate('/perps')}
        className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-accent-perps-tint px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-page text-accent-perps">
            <Icon name={IconName.Perps} size="sm" />
          </span>
          <div className="min-w-0">
            <div className="text-row-title font-semibold text-accent-perps-ink">{t('perps')}</div>
            <div className="text-caption text-muted">{t('perpsPositionsCount', { count: positionCount })}</div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
          {hideBalances ? (
            <span className="text-value text-ink">{hiddenAmountText}</span>
          ) : (
            <UsdAmount className="text-value text-ink" amount={totalExposureUsd} />
          )}
          <span
            className={cn(
              'rounded-full px-1.5 py-0.5 text-badge font-semibold',
              hideBalances
                ? 'bg-fill text-muted'
                : pnlPositive
                  ? 'bg-positive-tint text-positive-tint-ink'
                  : 'bg-negative-tint text-negative-tint-ink'
            )}
          >
            {hideBalances ? hiddenAmountText : formatGroupedSignedUsd(totalUnrealizedPnl)}
          </span>
        </div>
      </button>
    </div>
  );
};
