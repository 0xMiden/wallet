import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { CardButton, SectionHeader } from 'components/ui';
import { useEnsurePublicMarketQuotes, usePublicMarketsCatalog } from 'lib/markets/hooks';
import { selectRelatedMarkets } from 'lib/markets/selectors';
import { deltaTextToneClass, formatSignedDeltaPct, venueDotClass } from 'lib/markets/sparkline';
import type { MarketKind, SpotMarketRow } from 'lib/markets/types';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

export interface RelatedMarketsSectionProps {
  kind: MarketKind;
  id: string;
  symbol?: string;
  title?: string;
  priceSymbol?: string;
  spotRows?: SpotMarketRow[];
  className?: string;
}

interface RelatedMarketsViewProps extends Omit<RelatedMarketsSectionProps, 'spotRows'> {
  spotRows: SpotMarketRow[];
  perpsMarkets: PerpsMarket[];
  predictionMarkets: PredictionOutcomeMarket[];
  perpsAvailable: boolean;
  predictionsAvailable: boolean;
}

const RelatedMarketsView: FC<RelatedMarketsViewProps> = ({
  kind,
  id,
  symbol,
  title,
  priceSymbol,
  spotRows,
  perpsMarkets,
  predictionMarkets,
  perpsAvailable,
  predictionsAvailable,
  className
}) => {
  const { t } = useTranslation();

  const related = useMemo(
    () =>
      selectRelatedMarkets(
        { kind, id, symbol, title, priceSymbol },
        {
          spot: spotRows,
          perps: perpsMarkets,
          predictions: predictionMarkets,
          perpsAvailable,
          predictionsAvailable,
          limit: 4
        }
      ),
    [
      id,
      kind,
      perpsAvailable,
      perpsMarkets,
      predictionMarkets,
      predictionsAvailable,
      priceSymbol,
      spotRows,
      symbol,
      title
    ]
  );

  if (related.length === 0) return null;

  return (
    <section
      aria-label={t('marketsRelatedTitle')}
      data-testid="related-markets-section"
      className={cn('space-y-2', className)}
    >
      <SectionHeader size="md">{t('marketsRelatedTitle')}</SectionHeader>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {related.map(item => {
          const dotClass = venueDotClass(item.kind);
          const deltaValid = typeof item.deltaPct === 'number' && Number.isFinite(item.deltaPct);
          const deltaText = deltaValid ? formatSignedDeltaPct(item.deltaPct, 2) : '';
          const titleText = item.kind === 'perps' ? t('marketsPerpTicker', { coin: item.id }) : item.title;
          const subtitleText =
            item.subtitleKind === 'spot-swap'
              ? t('marketsRelatedSpotSwap')
              : item.subtitleKind === 'spot'
                ? t('marketsVenueSpot')
                : item.subtitleKind === 'perps'
                  ? t('marketsRelatedUpToLev', { leverage: item.maxLeverage ?? 40 })
                  : item.subtitleKind === 'predictions'
                    ? t('marketsVenuePredict')
                    : item.subtitle;
          return (
            <CardButton
              key={item.key}
              surface="fill"
              padding="none"
              data-testid={`related-market-${item.key}`}
              onClick={() => navigate(item.route)}
              className="flex min-h-11 items-center justify-between gap-3 p-3"
            >
              <div className="min-w-0">
                <div className="truncate text-row-title font-semibold text-ink">{titleText}</div>
                <div className="flex items-center gap-1.5 text-caption text-muted">
                  <span className={cn('size-1.5 rounded-full shrink-0', dotClass)} />
                  <span>{subtitleText}</span>
                </div>
              </div>
              <div className="shrink-0 text-right tabular-nums">
                {item.metricLabel && <div className="text-value font-semibold text-ink">{item.metricLabel}</div>}
                {deltaValid && (
                  <div className={cn('text-caption font-semibold', deltaTextToneClass(item.deltaPct))}>{deltaText}</div>
                )}
              </div>
            </CardButton>
          );
        })}
      </div>
    </section>
  );
};

const RelatedMarketsFromSpot: FC<RelatedMarketsSectionProps & { spotRows: SpotMarketRow[] }> = ({
  spotRows,
  ...rest
}) => {
  const { canOpenPerps } = usePerpsAvailability({ load: false });
  const { canOpenPredictions } = usePredictionsAvailability({ load: false });
  const perpsMarkets = usePerpsStore(s => s.markets);
  const predictionMarkets = usePredictionsStore(s => s.markets);
  useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true });

  return (
    <RelatedMarketsView
      {...rest}
      spotRows={spotRows}
      perpsMarkets={perpsMarkets}
      predictionMarkets={predictionMarkets}
      perpsAvailable={canOpenPerps}
      predictionsAvailable={canOpenPredictions}
    />
  );
};

const RelatedMarketsFromCatalog: FC<RelatedMarketsSectionProps> = props => {
  const { spotRows, perpsMarkets, predictionMarkets, perpsAvailable, predictionsAvailable } = usePublicMarketsCatalog();
  useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true });

  return (
    <RelatedMarketsView
      {...props}
      spotRows={spotRows}
      perpsMarkets={perpsMarkets}
      predictionMarkets={predictionMarkets}
      perpsAvailable={perpsAvailable}
      predictionsAvailable={predictionsAvailable}
    />
  );
};

export const RelatedMarketsSection: FC<RelatedMarketsSectionProps> = props =>
  props.spotRows !== undefined ? (
    <RelatedMarketsFromSpot {...props} spotRows={props.spotRows} />
  ) : (
    <RelatedMarketsFromCatalog {...props} />
  );
