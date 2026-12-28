import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { IconButton } from 'components/ui/IconButton';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { useMarketsCatalog, useEnsurePublicMarketQuotes } from 'lib/markets/hooks';
import { resolvePerpsChange24hPct, selectUnifiedSearchResults } from 'lib/markets/selectors';
import { deltaTextToneClass, formatCentsOrDash, formatPriceOrDash, formatSignedDeltaPct } from 'lib/markets/sparkline';
import { hapticSelection } from 'lib/mobile/haptics';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRedPacketsEnabled, selectRewardsConfig } from 'lib/remote-config/values';
import { navigate } from 'lib/woozie';

import type { CommandAction } from './command-routes';
import { COMMAND_ACTION_ICONS, COMMAND_DESTINATIONS } from './CommandDock';

type PaletteAction = CommandAction | 'explore' | 'redPackets' | 'rewards';

const PALETTE_DESTINATIONS: Record<PaletteAction, string> = {
  ...COMMAND_DESTINATIONS,
  explore: '/browser',
  redPackets: '/red-packets',
  rewards: '/rewards'
};

type PaletteEntry = {
  id: string;
  label: string;
  priceText?: string;
  deltaText?: string;
  deltaTone?: string;
  icon: IconName;
  route: string;
};

export function CommandPalette(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
}): React.ReactElement | null {
  if (!props.open) return null;
  return <CommandPaletteContent {...props} />;
}

function CommandPaletteContent({
  open,
  onOpenChange,
  container
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
}): React.ReactElement {
  const { t } = useTranslation();
  const { spotRows, perpsMarkets, predictionMarkets, perpsAvailable, predictionsAvailable } = useMarketsCatalog();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsEnabled = isRewardsUiEnabled() && selectRewardsConfig(bridgeSnapshot)?.enabled !== false;
  const redPacketsEnabled = selectRedPacketsEnabled(bridgeSnapshot);
  useEnsurePublicMarketQuotes({ needsPerps: open, needsPredictions: open });
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null | false>(null);
  const input = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);

  const entries = useMemo<PaletteEntry[]>(() => {
    const labelForAction = (action: PaletteAction) => {
      if (action === 'bridge') return t('commandBridge');
      if (action === 'predictions') return t('commandPredictions');
      if (action === 'redPackets') return t('redPacketsTitle');
      if (action === 'rewards') return t('rewardsTitle');
      return t(action);
    };
    const navActions: readonly (readonly [PaletteAction, IconName])[] = [
      ...COMMAND_ACTION_ICONS,
      ...(perpsAvailable ? [['perps', IconName.Perps] as const] : []),
      ...(predictionsAvailable ? [['predictions', IconName.Predictions] as const] : []),
      ...(rewardsEnabled ? [['rewards', IconName.ProfileBadge] as const] : []),
      ...(redPacketsEnabled ? [['redPackets', IconName.Send] as const] : []),
      ['explore', IconName.Explore]
    ];
    const q = query.trim().toLowerCase();
    const items: PaletteEntry[] = navActions
      .map(([action, icon]) => ({
        id: action,
        label: labelForAction(action),
        icon,
        route: PALETTE_DESTINATIONS[action]
      }))
      .filter(
        entry =>
          entry.label.toLowerCase().includes(q) ||
          (entry.id === 'predictions' && t('predictions').toLowerCase().includes(q))
      );

    if (q.length > 0) {
      items.sort((a, b) => Number(b.label.toLowerCase().startsWith(q)) - Number(a.label.toLowerCase().startsWith(q)));
      const search = selectUnifiedSearchResults(q, {
        spot: spotRows,
        perps: perpsMarkets,
        predictions: predictionMarkets,
        perpsAvailable,
        predictionsAvailable
      });
      for (const hit of search.results.slice(0, 6)) {
        if (hit.kind === 'spot') {
          const priceStr = formatPriceOrDash(hit.spot.priceUsd);
          const hasDelta = typeof hit.spot.change24hPct === 'number';
          const deltaStr = hasDelta ? formatSignedDeltaPct(hit.spot.change24hPct) : undefined;
          items.push({
            id: hit.key,
            label: hit.spot.title,
            priceText: deltaStr ? priceStr : `${t('marketsVenueSpot')} · ${priceStr}`,
            deltaText: deltaStr,
            deltaTone: hasDelta ? deltaTextToneClass(hit.spot.change24hPct) : undefined,
            icon: IconName.Convert,
            route: `/token-detail/${encodeURIComponent(hit.spot.tokenId)}?from=markets`
          });
        } else if (hit.kind === 'perps') {
          const priceStr = formatPriceOrDash(hit.perp.markPx);
          const delta = resolvePerpsChange24hPct(hit.perp);
          const deltaStr = typeof delta === 'number' ? formatSignedDeltaPct(delta) : undefined;
          items.push({
            id: hit.key,
            label: t('marketsPerpTicker', { coin: hit.perp.coin }),
            priceText: deltaStr ? priceStr : `${t('perps')} · ${priceStr}`,
            deltaText: deltaStr,
            deltaTone: typeof delta === 'number' ? deltaTextToneClass(delta) : undefined,
            icon: IconName.Perps,
            route: `/perps/market/${encodeURIComponent(hit.perp.coin)}`
          });
        } else {
          const hasDelta = Number.isFinite(hit.prediction.change24hPct);
          items.push({
            id: hit.key,
            label: hit.prediction.shortLabel || hit.prediction.title,
            priceText: `${t('marketsVenuePredict')} · ${formatCentsOrDash(hit.prediction.yesPx)}`,
            deltaText: hasDelta ? formatSignedDeltaPct(hit.prediction.change24hPct, 2) : undefined,
            deltaTone: hasDelta ? deltaTextToneClass(hit.prediction.change24hPct) : undefined,
            icon: IconName.Predictions,
            route: `/predictions/event/${hit.prediction.outcomeId}`
          });
        }
      }
    }

    return items;
  }, [
    perpsAvailable,
    perpsMarkets,
    predictionMarkets,
    predictionsAvailable,
    query,
    redPacketsEnabled,
    rewardsEnabled,
    spotRows,
    t
  ]);

  const selected = entries.findIndex(entry => entry.id === selectedId);
  const activeId = entries[selected]?.id;
  useLayoutEffect(() => {
    if (open && activeId !== undefined) activeOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId, selected]);

  useEffect(() => {
    if (typeof selectedId === 'string' && selected === -1) setSelectedId(false);
  }, [selected, selectedId]);

  const choose = (entry: PaletteEntry) => {
    hapticSelection();
    onOpenChange(false);
    navigate(entry.route);
  };

  return (
    <Dialog.Portal container={container ?? undefined}>
      <Dialog.Overlay className="fixed inset-0 z-80 bg-scrim" />
      <Dialog.Content
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          input.current?.focus();
        }}
        className="fixed left-1/2 top-[15dvh] z-80 flex max-h-[75dvh] w-[min(35rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-3xl border border-accent-tint-ink/35 bg-page bg-linear-to-br from-fill to-page text-ink shadow-2xl"
      >
        <Dialog.Title className="sr-only">{t('commandSearch')}</Dialog.Title>
        <div className="flex shrink-0 items-center gap-3 border-b border-hairline p-4">
          <Icon name={IconName.Search} size="sm" className="shrink-0 text-accent-tint-ink" aria-hidden="true" />
          <input
            ref={input}
            role="combobox"
            aria-label={t('commandSearch')}
            aria-expanded="true"
            aria-controls="command-palette-options"
            aria-activedescendant={activeId === undefined ? undefined : `command-palette-${activeId}`}
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setSelectedId(null);
            }}
            onKeyDown={event => {
              if (event.key === 'ArrowDown' && entries.length) {
                event.preventDefault();
                const entry = entries[(selected + 1) % entries.length];
                if (entry) setSelectedId(entry.id);
              }
              if (event.key === 'ArrowUp' && entries.length) {
                event.preventDefault();
                const entry = entries[selected > 0 ? selected - 1 : entries.length - 1];
                if (entry) setSelectedId(entry.id);
              }
              if (event.key === 'Enter' && entries.length) {
                event.preventDefault();
                if (selectedId !== null && selected < 0) return;
                choose(entries[Math.max(0, selected)]!);
              }
            }}
            placeholder={t('commandSearch')}
            className="min-w-0 flex-1 rounded-xl border border-hairline bg-page p-3 text-body text-ink outline-none placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-tint-ink dark:focus-visible:ring-accent-primary"
          />
          <Dialog.Close asChild>
            <IconButton
              icon={IconName.Close}
              label={t('close')}
              className="focus-visible:ring-accent-tint-ink dark:focus-visible:ring-accent-primary"
            />
          </Dialog.Close>
        </div>
        <div
          id="command-palette-options"
          role="listbox"
          aria-label={t('commandActions')}
          className="min-h-0 overflow-y-auto p-2"
        >
          {entries.map((entry, index) => (
            <button
              id={`command-palette-${entry.id}`}
              ref={index === selected ? activeOption : undefined}
              role="option"
              aria-selected={index === selected}
              key={entry.id}
              type="button"
              onClick={() => choose(entry)}
              className="flex w-full items-center gap-3 rounded-xl p-2.5 text-left text-body text-ink hover:bg-fill aria-selected:bg-accent-tint focus-visible:outline-2 focus-visible:outline-accent-tint-ink dark:focus-visible:outline-accent-primary"
            >
              <span
                className={`grid size-9 shrink-0 place-items-center rounded-xl border bg-fill text-accent-tint-ink ${
                  index === selected ? 'border-accent-tint-ink dark:border-hairline' : 'border-hairline'
                }`}
              >
                <Icon name={entry.icon} size="sm" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {entry.priceText && (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-caption text-muted tabular-nums">
                  <span>{entry.priceText}</span>
                  {entry.deltaText && <span className={entry.deltaTone}>{entry.deltaText}</span>}
                </span>
              )}
            </button>
          ))}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
