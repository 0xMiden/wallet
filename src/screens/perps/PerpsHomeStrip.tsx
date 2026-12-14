import React, { FC, useEffect } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { UsdAmount } from 'components/ui';
import {
  clearWarmSidebarStrips,
  isSidebarStripLiveSettled,
  readWarmSidebarPerpsStrip,
  summarizePerpsBurnerSnapshots
} from 'lib/extension/sidebar-home-strips';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePerpsStore } from 'lib/perps/store';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { formatGroupedSignedUsd } from './formatters';

export interface PerpsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact active-positions strip displayed on Home overview when any burner holds exposure.
 * Uses RAM-only warm sidebar strip data across reopen hydration so Perps does not flicker away.
 */
export const PerpsHomeStrip: FC<PerpsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const loaded = usePerpsStore(state => state.loaded);
  const exposureChecking = usePerpsStore(state => state.exposureChecking);
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const totalExposureUsd = usePerpsStore(state => state.totalExposureUsd);
  const burners = usePerpsStore(state => state.burners);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const accountPublicKey = useWalletStore(state => state?.currentAccount?.publicKey ?? null);
  const networkName = getEffectiveNetworkName();

  const settledLive = isSidebarStripLiveSettled({ loaded, exposureChecking, burners, burnerSnapshots });
  const warm = settledLive ? null : readWarmSidebarPerpsStrip(accountPublicKey, networkName);

  useEffect(() => {
    if (settledLive) {
      clearWarmSidebarStrips('perps');
    }
  }, [settledLive]);

  const summary = warm
    ? warm
    : loaded && hasAnyExposure
      ? summarizePerpsBurnerSnapshots(burnerSnapshots, totalExposureUsd)
      : null;

  if (!summary) return null;

  const { totalExposureUsd: displayExposureUsd, positionCount, totalUnrealizedPnl } = summary;
  const pnlPositive = totalUnrealizedPnl >= 0;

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
          <UsdAmount className="text-value text-ink" amount={displayExposureUsd} />
          <span
            className={cn(
              'rounded-full px-1.5 py-0.5 text-badge font-semibold',
              pnlPositive ? 'bg-positive-tint text-positive-tint-ink' : 'bg-negative-tint text-negative-tint-ink'
            )}
          >
            {formatGroupedSignedUsd(totalUnrealizedPnl)}
          </span>
        </div>
      </button>
    </div>
  );
};
