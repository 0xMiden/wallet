import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Pill } from 'components/ui';
import { hapticLight } from 'lib/mobile/haptics';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

export interface PredictionsExploreCardProps {
  closeOnly?: boolean;
}

/**
 * Featured Explore tab entry card launching Bread Wallet's built-in Prediction Markets.
 */
export const PredictionsExploreCard: FC<PredictionsExploreCardProps> = ({ closeOnly = false }) => {
  const { t } = useTranslation();
  const marketsCount = usePredictionsStore(s => s.markets.length);

  return (
    <button
      type="button"
      data-testid="predictions-explore-card"
      onClick={() => {
        hapticLight();
        navigate('/predictions');
      }}
      className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-fill p-4 text-left transition-[background-color,border-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-accent-predictions-tint text-accent-predictions-ink">
          <Icon name={IconName.Predictions} size="md" />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-row-title font-bold text-ink">{t('predictions')}</span>
            <Pill size="tag" tone={closeOnly ? 'warning' : 'page'}>
              {closeOnly ? t('predictionsCloseOnlyBadge') : t('predictionsExploreLiveBadge')}
            </Pill>
          </div>
          <p className="mt-0.5 line-clamp-2 text-caption text-muted">
            {marketsCount > 0
              ? t('predictionsExploreLiveMarketsSubtitle', { count: marketsCount })
              : t('predictionsExploreSubtitleShort')}
          </p>
        </div>
      </div>
      <span className="flex shrink-0 items-center gap-1 rounded-full bg-accent-predictions px-3 py-1.5 text-cta-sm font-semibold text-accent-predictions-on">
        <span>{t('predictionsExploreOpenCta')}</span>
      </span>
    </button>
  );
};
