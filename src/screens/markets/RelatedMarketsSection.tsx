import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { usePageActive } from 'app/layouts/page-active';
import { TokenLogo } from 'components/TokenLogo';
import { CardButton, SectionHeader } from 'components/ui';
import { useEnsurePublicMarketQuotes, usePublicMarketsCatalog } from 'lib/markets/hooks';
import { selectRelatedMarkets } from 'lib/markets/selectors';
import { deltaTextToneClass, formatSignedDeltaPct, venueDotClass } from 'lib/markets/sparkline';
import type { MarketKind, SpotMarketRow } from 'lib/markets/types';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

export interface RelatedMarketsSectionProps {
  kind: MarketKind;
  id: string;
  symbol?: string;
  title?: string;
  priceSymbol?: string;
  spotRows?: SpotMarketRow[];
  /** `cards` (default): a grid of filled cards. `rows`: plain rows led by the token's logo, on a token's page. */
  appearance?: 'cards' | 'rows';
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
  appearance = 'cards',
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

  const rows = appearance === 'rows';

  return (
    <section
      aria-label={t('marketsRelatedTitle')}
      data-testid="related-markets-section"
      className={cn(!rows && 'space-y-2', className)}
    >
      <SectionHeader size={rows ? 'lg' : 'md'} className={rows ? 'px-0 pb-1' : undefined}>
        {t('marketsRelatedTitle')}
      </SectionHeader>
      <div className={rows ? 'flex flex-col' : 'grid grid-cols-1 gap-2 sm:grid-cols-2'}>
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
          if (rows) {
            return (
              // The measures of the activity rows it shares the page with.
              <CardButton
                key={item.key}
                surface="fill"
                padding="none"
                data-testid={`related-market-${item.key}`}
                onClick={() => navigate(item.route)}
                className="flex w-full items-center gap-2 rounded-none bg-transparent py-3 hover:bg-transparent active:bg-transparent"
              >
                <TokenLogo faucetId={item.kind === 'spot' ? item.id : id} size="lg" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-row-title text-ink">{titleText}</span>
                  <span className="flex items-center gap-1.5 text-caption-heading text-muted">
                    <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} />
                    {subtitleText}
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end tabular-nums">
                  {item.metricLabel && <span className="text-value text-ink">{item.metricLabel}</span>}
                  {deltaValid && (
                    <span className={cn('text-caption-heading', deltaTextToneClass(item.deltaPct))}>{deltaText}</span>
                  )}
                </span>
              </CardButton>
            );
          }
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

const verifiedSpotSource = (rows: readonly SpotMarketRow[], sourceId: string): SpotMarketRow | undefined => {
  const normalizedSourceId = normalizedFaucetId(sourceId);
  return rows.find(
    row =>
      row.verified &&
      (normalizedFaucetId(row.canonicalTokenId) === normalizedSourceId ||
        normalizedFaucetId(row.tokenId) === normalizedSourceId)
  );
};

export const RelatedMarketsSection: FC<RelatedMarketsSectionProps> = ({
  kind,
  id,
  symbol,
  title,
  priceSymbol,
  spotRows: explicitSpotRows,
  appearance,
  className
}) => {
  const pageActive = usePageActive();
  const {
    spotRows: catalogSpotRows,
    perpsMarkets,
    predictionMarkets,
    perpsAvailable,
    predictionsAvailable
  } = usePublicMarketsCatalog();
  const spotRows = explicitSpotRows !== undefined ? explicitSpotRows : catalogSpotRows;
  const verifiedSpot =
    kind === 'spot'
      ? ((explicitSpotRows && verifiedSpotSource(explicitSpotRows, id)) ?? verifiedSpotSource(catalogSpotRows, id))
      : undefined;
  const spotSourceReady = kind !== 'spot' || verifiedSpot !== undefined;
  const needsPerps = pageActive && perpsAvailable && kind !== 'perps' && spotSourceReady;
  const needsPredictions = pageActive && predictionsAvailable && kind !== 'predictions' && spotSourceReady;
  useEnsurePublicMarketQuotes({ needsPerps, needsPredictions });

  if (!spotSourceReady) return null;

  return (
    <RelatedMarketsView
      kind={kind}
      id={id}
      symbol={verifiedSpot !== undefined ? verifiedSpot.symbol : symbol}
      title={verifiedSpot !== undefined ? verifiedSpot.title : title}
      priceSymbol={verifiedSpot !== undefined ? verifiedSpot.priceSymbol : priceSymbol}
      className={className}
      appearance={appearance}
      spotRows={spotRows}
      perpsMarkets={perpsMarkets}
      predictionMarkets={predictionMarkets}
      perpsAvailable={perpsAvailable}
      predictionsAvailable={predictionsAvailable}
    />
  );
};
