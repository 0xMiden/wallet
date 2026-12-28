import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { Pill, SearchInput } from 'components/ui';
import { EmptyState } from 'components/ui/EmptyState';
import { getSwapTokens, normalizedFaucetId } from 'lib/miden/swap/tokens';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { useWalletStore } from 'lib/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { formatRulePriceDisplay } from './alert-formatting';
import type { QuickAlertTarget } from './QuickAlertDrawer';
import { useVenueVisibility } from './venue-visibility';

export interface AlertAssetPickerDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectTarget: (target: QuickAlertTarget) => void;
}

interface PickerEntry {
  key: string;
  title: string;
  subtitle: string;
  badge: string;
  target: QuickAlertTarget;
}

/**
 * Searchable selector used inside Alerts Hub (`+ Add Alert`) to pick any Spot token,
 * Perps contract, or Prediction outcome and open `QuickAlertDrawer`.
 */
export const AlertAssetPickerDrawer: FC<AlertAssetPickerDrawerProps> = ({ open, onOpenChange, onSelectTarget }) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const perpsHasExposure = usePerpsStore(s => s.hasAnyExposure);
  const predictionsHasExposure = usePredictionsStore(s => s.hasAnyExposure);
  const { showPerps, showPredictions } = useVenueVisibility(perpsHasExposure, predictionsHasExposure);

  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const perpsMarkets = usePerpsStore(s => s.markets);
  const predictionMarkets = usePredictionsStore(s => s.markets);

  const entries = useMemo<PickerEntry[]>(() => {
    if (!open) return [];
    const out: PickerEntry[] = [];
    const seenSymbols = new Set<string>();
    const seenFaucets = new Set<string>();
    const swapTokens = (() => {
      try {
        return getSwapTokens();
      } catch {
        return [];
      }
    })();

    for (const [symbolKey, quote] of Object.entries(tokenPrices)) {
      const priceNum = typeof quote?.price === 'number' ? quote.price : undefined;
      if (!priceNum || !Number.isFinite(priceNum) || priceNum <= 0) continue;
      const upper = symbolKey.toUpperCase();
      if (seenSymbols.has(upper)) continue;
      seenSymbols.add(upper);

      const matchingTokens = swapTokens.filter(token => token.priceSymbol?.toUpperCase() === upper);
      const subtitle = `$${formatRulePriceDisplay(priceNum)}`;
      const badge = t('alertsCategoryPrices');
      for (const token of matchingTokens) {
        const tokenId = normalizedFaucetId(token.faucetId);
        if (seenFaucets.has(tokenId)) continue;
        seenFaucets.add(tokenId);
        const symbol = token.symbol.toUpperCase();
        out.push({
          key: `spot:faucet:${tokenId}`,
          title: symbol,
          subtitle,
          badge,
          target: { kind: 'spot', symbol, tokenId, currentPrice: priceNum }
        });
      }
      if (matchingTokens.length === 0 || upper === 'MIDEN') {
        out.push({
          key: `spot:${upper}`,
          title: upper,
          subtitle,
          badge,
          target: {
            kind: 'spot',
            symbol: upper,
            ...(upper === 'MIDEN' ? { tokenId: 'MIDEN' } : {}),
            currentPrice: priceNum
          }
        });
      }
    }

    if (showPerps) {
      for (const market of perpsMarkets) {
        const priceNum = Number(market.markPx);
        out.push({
          key: `perps:${market.coin}`,
          title: `${market.coin}-USD`,
          subtitle: Number.isFinite(priceNum) && priceNum > 0 ? `$${formatRulePriceDisplay(priceNum)}` : '',
          badge: t('alertsCategoryPerps'),
          target: {
            kind: 'perps',
            coin: market.coin,
            currentPrice: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : undefined
          }
        });
      }
    }

    if (showPredictions) {
      for (const market of predictionMarkets.slice(0, 40)) {
        const prob = Number(market.yesPx);
        out.push({
          key: `pred:${market.outcomeId}`,
          title: market.title,
          subtitle: Number.isFinite(prob) ? `${Math.round(prob * 100)}%` : '',
          badge: t('alertsCategoryPredictions'),
          target: {
            kind: 'prediction',
            outcomeId: market.outcomeId,
            eventId: market.outcomeId,
            title: market.title,
            side: 0,
            sideLabel: market.sideSpecs[0]?.shortLabel || t('predictionsYes'),
            currentProbability: Number.isFinite(prob) ? prob : undefined
          }
        });
      }
    }

    return out;
  }, [open, perpsMarkets, predictionMarkets, showPerps, showPredictions, t, tokenPrices]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(
      item => item.title.toLowerCase().includes(needle) || item.badge.toLowerCase().includes(needle)
    );
  }, [entries, query]);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="alert-asset-picker">
      <DrawerContent data-testid="alert-asset-picker-drawer">
        <DrawerHeader>
          <DrawerTitle>{t('alertsPickAssetTitle')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-3 px-4 pb-6 max-h-[75vh]">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={t('alertsPickAssetSearchPlaceholder')}
            data-testid="alert-picker-search"
          />
          <div className="flex flex-col gap-1.5 overflow-y-auto pr-0.5">
            {filtered.length === 0 ? (
              <EmptyState size="compact" icon={IconName.Search} title={t('alertsPickAssetEmpty')} />
            ) : (
              filtered.map(item => (
                <button
                  key={item.key}
                  type="button"
                  data-testid={`alert-picker-item-${item.key}`}
                  onClick={() => {
                    onOpenChange(false);
                    onSelectTarget(item.target);
                  }}
                  className="flex items-center justify-between gap-2 rounded-2xl bg-fill px-3.5 py-2.5 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-row-title font-semibold text-ink">{item.title}</div>
                    {item.subtitle && <div className="text-caption text-muted tabular-nums">{item.subtitle}</div>}
                  </div>
                  <Pill size="xs" tone="neutral">
                    {item.badge}
                  </Pill>
                </button>
              ))
            )}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
