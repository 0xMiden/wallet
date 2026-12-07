import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { usePerpsStore } from 'lib/perps/store';
import { navigate } from 'lib/woozie';

export interface PerpsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact active-positions strip displayed on Home overview when any burner holds exposure.
 * Never renders before `loaded` resolves so `$0.00` never flashes on startup.
 */
export const PerpsHomeStrip: FC<PerpsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const loaded = usePerpsStore(state => state.loaded);
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const totalExposureUsd = usePerpsStore(state => state.totalExposureUsd);

  if (!loaded || !hasAnyExposure) return null;

  return (
    <div data-home-reveal={reveal ? '' : undefined}>
      <button
        type="button"
        data-testid="perps-home-strip"
        onClick={() => navigate('/perps')}
        className="flex w-full items-center justify-between rounded-2xl bg-accent-perps-tint px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
      >
        <span className="text-row-title font-semibold text-accent-perps-ink">{t('perps')}</span>
        <span className="text-value text-ink tabular-nums">${totalExposureUsd.toFixed(2)}</span>
      </button>
    </div>
  );
};
