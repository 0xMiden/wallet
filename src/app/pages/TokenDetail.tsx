import React, { FC, useEffect, useId, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import { format } from 'date-fns';
import { useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { Area, AreaChart, ReferenceLine, Tooltip, YAxis } from 'recharts';

import { useAppEnv } from 'app/env';
import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useHiddenTokens } from 'app/hooks/useHiddenTokens';
import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { Icon, IconName } from 'app/icons/v2';
import { ReactComponent as ReceiveIcon } from 'app/icons/v2/receive-new.svg';
import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import History from 'app/templates/history/History';
import type { PendingActivityItem, PendingActivityStatus } from 'app/templates/history/PendingActivityCard';
import { useActivityClaimList } from 'app/templates/history/useActivityClaimList';
import { BasketComposition } from 'components/BasketComposition';
import {
  useCommandWorkbenchHeaderSlots,
  useFlowPresentation,
  useRegisterCommandFlowBack,
  useRegisterCommandFlowTitle
} from 'components/flow/FlowPresentation';
import { NetworkChip } from 'components/NetworkChip';
import { PageHeader } from 'components/PageHeader';
import { TokenLogo } from 'components/TokenLogo';
import { AnimatedNumber } from 'components/ui/AnimatedNumber';
import { Button, ButtonVariant } from 'components/ui/Button';
import { CopyButton } from 'components/ui/CopyButton';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Hero } from 'components/ui/Hero';
import { Notice } from 'components/ui/Notice';
import { Pill, PillTone } from 'components/ui/Pill';
import { SectionHeader } from 'components/ui/SectionHeader';
import { SegmentedControl, SegmentedControlItem } from 'components/ui/SegmentedControl';
import { Skeleton } from 'components/ui/Skeleton';
import { TextAction } from 'components/ui/TextAction';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import { UnverifiedTokenSheet } from 'components/UnverifiedTokenSheet';
import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { durations } from 'lib/animation';
import { isSwapEnabled } from 'lib/feature-flags';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { findMetadataByFaucetId, resolveSpotTokenMetadata } from 'lib/markets/metadata-fallback';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import { classifyMarketDelta, EMPTY_METRIC_DASH, formatSignedDeltaPct } from 'lib/markets/sparkline';
import { buildSpotCatalog } from 'lib/markets/spot-catalog';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { canOverrideMetadata } from 'lib/miden/metadata/overrides';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { getSwapPartners, normalizedFaucetId, priceSymbolFor, quoteMayArrive } from 'lib/miden/swap/tokens';
import { useSwapTokens } from 'lib/miden/swap/use-swap-tokens';
import { getExplorerAccountUrl } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { pricesLoaded, quotedPrice } from 'lib/prices';
import type { BasketComponent, KlinePoint, Timeframe, TokenPriceInfo, TokenPrices } from 'lib/prices';
import { quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { basketChange24h, basketKlines } from 'lib/prices/basket';
import { selectDisplayQuotes, useCachedDisplayQuotes } from 'lib/prices/display-cache';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import { useDisplayKlines } from 'lib/prices/display-klines';
import type { PriceProvider } from 'lib/prices/source';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { isRetiredTransferToken } from 'lib/remote-config/token-availability';
import { midenTokenLabel, testnetTokenInfo } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useTokenVerification } from 'lib/token-list/useTokenVerification';
import { ChartContainer } from 'lib/ui/charts';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';
import { formatRulePriceDisplay } from 'screens/alerts/alert-formatting';
import { AlertBellButton } from 'screens/alerts/AlertBellButton';
import { QuickAlertDrawer } from 'screens/alerts/QuickAlertDrawer';
import { useAlertLocation } from 'screens/alerts/useAlertLocation';
import { EXPLORER_TITLE } from 'screens/generating-transaction/constants';
import { RelatedMarketsSection } from 'screens/markets/RelatedMarketsSection';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';
import { truncateHash } from 'utils/string';

import { EditTokenDetailsDrawer, TokenDetailsValues } from './EditTokenDetailsDrawer';
import { TokenDetailPosition } from './TokenDetailPosition';

/** How many of the token's latest rows the page lists before "See all". */
const RECENT_ACTIVITY_COUNT = 5;

const ALERT_LINE_LABEL_PROPS = {
  position: 'insideTopRight' as const,
  fill: 'var(--ds-pending-ink)',
  fontSize: 10
};

const TIMEFRAMES: Timeframe[] = ['1H', '1D', '1W', '1M', 'YTD'];

// Timeframe codes read the same in every language, so they are their own labels.
const TIMEFRAME_ITEMS: SegmentedControlItem<Timeframe>[] = TIMEFRAMES.map(tf => ({
  id: tf,
  label: tf,
  'data-testid': `token-detail-timeframe-${tf}`
}));

// The chart draws in the brand accent through the chart container's `--color-price`, so the line
// follows the token rather than a hex literal.
const CHART_CONFIG = { price: { color: 'var(--accent-primary)' } };
const CHART_STROKE = 'var(--color-price)';

// The fewest decimals the unit price shows, by price symbol. A stablecoin moves in its fourth to
// sixth decimal, which three would round away (#1239).
const PRICE_MINIMUM_DECIMALS: Record<string, number> = { USDC: 6 };
const DEFAULT_PRICE_MINIMUM_DECIMALS = 3;

function formatTooltipTime(timestamp: number, tf: Timeframe): string {
  const date = new Date(timestamp);
  if (tf === '1H' || tf === '1D') return format(date, 'HH:mm');
  return format(date, 'HH:mm, dd MMM');
}

type TokenDetailProps = {
  tokenId: string;
};

type DisplayQuoteState = 'ready' | 'loading' | 'stale' | 'unavailable';

const BALANCE_STATE_KEYS = {
  unavailable: 'tokenDetailBalanceUnavailable',
  updating: 'tokenDetailBalanceUpdating',
  refreshFailed: 'tokenDetailBalanceRefreshFailed'
} as const;

function findByFaucetId<T>(map: Record<string, T>, tokenId: string, canonicalId: string): T | undefined {
  if (map[tokenId] !== undefined) return map[tokenId];
  for (const [id, value] of Object.entries(map)) {
    if (normalizedFaucetId(id) === canonicalId) return value;
  }
  return undefined;
}

const PROVIDER_LABELS: Record<PriceProvider, string> = {
  binance: 'Binance',
  kraken: 'Kraken'
};

function providerLabel(provider: unknown): string | undefined {
  for (const [key, label] of Object.entries(PROVIDER_LABELS)) {
    if (key === provider) return label;
  }
  return undefined;
}

function resolveQuoteContext(
  state: DisplayQuoteState,
  quote: TokenPriceInfo | undefined,
  priceSymbol: string | undefined,
  networkLabel: string,
  tokenPricesStatus: 'loading' | 'ready' | 'error' | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string
): { tone: 'neutral' | 'warning'; role: 'note' | 'status'; title?: string; body: string } | null {
  if (state === 'loading') return null;

  if (state === 'ready' && quote?.kind === 'fixed' && priceSymbol) {
    return {
      tone: 'neutral',
      role: 'note',
      body: t('tokenDetailFixedQuoteContext', { symbol: priceSymbol, network: networkLabel })
    };
  }

  if (state === 'ready' || state === 'stale') {
    const isStale = state === 'stale';
    const meta: { tone: 'neutral' | 'warning'; role: 'note' | 'status'; title?: string } = isStale
      ? { tone: 'warning', role: 'status', title: t('tokenDetailQuoteStaleTitle') }
      : { tone: 'neutral', role: 'note' };
    const retrievedAt =
      quote?.observedAt !== undefined && Number.isFinite(quote.observedAt)
        ? new Date(quote.observedAt).toLocaleString()
        : undefined;
    const provider = quote?.kind === 'market' ? providerLabel(quote.provider) : undefined;

    if (retrievedAt && quote?.kind === 'market' && provider && priceSymbol) {
      return {
        ...meta,
        body: t(isStale ? 'tokenDetailQuoteStaleMarketBody' : 'tokenDetailMarketQuoteContext', {
          symbol: priceSymbol,
          provider,
          network: networkLabel,
          retrievedAt
        })
      };
    }
    if (retrievedAt && quote?.kind === 'basket') {
      return {
        ...meta,
        body: t(isStale ? 'tokenDetailQuoteStaleBasketBody' : 'tokenDetailBasketQuoteContext', {
          network: networkLabel,
          retrievedAt
        })
      };
    }
    if (isStale) {
      return { ...meta, body: t('tokenDetailQuoteStaleBody') };
    }
  }

  if (priceSymbol && tokenPricesStatus === 'error') {
    return {
      tone: 'warning',
      role: 'status',
      title: t('tokenDetailQuoteUnavailableTitle'),
      body: t('tokenDetailQuoteLoadError')
    };
  }

  return {
    tone: 'neutral',
    role: 'status',
    title: t('tokenDetailQuoteUnavailableTitle'),
    body: t('tokenDetailQuoteUnavailableBody', { network: networkLabel })
  };
}

function resolveSendDisabledReason(params: {
  retired: boolean;
  balance: number | null;
  balanceReadFailed: boolean;
  scaleIsKnown: boolean;
  hasPendingNotes: boolean;
}): { tone: 'neutral' | 'warning'; messageKey: string } | null {
  if (params.retired) return { tone: 'warning', messageKey: 'tokenDetailSendRetired' };
  if (params.balance === null) {
    return params.balanceReadFailed ? { tone: 'warning', messageKey: 'tokenDetailSendBalanceUnavailable' } : null;
  }
  if (!params.scaleIsKnown) return { tone: 'neutral', messageKey: 'tokenDetailSendUnknownScale' };
  if (params.balance <= 0) {
    return {
      tone: 'neutral',
      messageKey: params.hasPendingNotes ? 'tokenDetailSendPendingOnly' : 'tokenDetailSendNoBalance'
    };
  }
  return null;
}

/** A hairline between two of the page's sections, with the body's 20px either side. */
const SectionDivider: FC = () => (
  <div aria-hidden="true" className="h-px shrink-0 bg-hairline" data-testid="token-detail-section-divider" />
);

/**
 * The summed amount of one token's claim notes in the given states, each note once. A note whose
 * scale is unknown has no honest amount, so it adds nothing and, if it is the only one, no line.
 */
function pendingTotal(
  items: PendingActivityItem[],
  statuses: PendingActivityStatus[]
): { amount: string; symbol: string } | undefined {
  const seen = new Set<string>();
  let total = 0n;
  let decimals = 0;
  let symbol = '';
  for (const { note, status } of items) {
    if (!statuses.includes(status) || seen.has(note.id) || !hasKnownScale(note.metadata)) continue;
    seen.add(note.id);
    total += BigInt(note.amount);
    decimals = note.metadata.decimals;
    symbol = note.metadata.symbol;
  }
  if (seen.size === 0) return undefined;
  return {
    amount: formatAmountDisplay(total, {
      decimals,
      rounding: 'down',
      minimumFractionDigits: 2,
      trimTrailingZeros: false
    }),
    symbol
  };
}

const TokenDetail: FC<TokenDetailProps> = ({ tokenId }) => {
  const { t } = useTranslation();
  const { fullPage, sidePanel } = useAppEnv();
  const account = useAccount();
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const sendReasonId = useId();
  const command = useFlowPresentation() === 'command';
  const allTokensMetadata = useAllTokensBaseMetadata();
  const swapTokens = useSwapTokens();
  const {
    data: balances,
    isLoading: balancesLoading,
    readFailed: balanceReadFailed,
    balanceRefreshFailed,
    balanceReadInFlight
  } = useAllBalances(account.publicKey, allTokensMetadata);
  const { representedItems, listItems, renderPendingItem, isLoadingNotes } = useActivityClaimList('', 'all');
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const tokenPricesStatus = useWalletStore(s => s.tokenPricesStatus);
  const cachedQuotes = useCachedDisplayQuotes();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const nativeFaucetId = useMidenFaucetId();

  const { search } = useLocation();
  const fromMarkets = new URLSearchParams(search).get('from') === 'markets';
  const canonicalTokenId = normalizedFaucetId(tokenId);
  const effectiveNetwork = getEffectiveNetworkName();
  const scopeKey = `${account.publicKey}:${effectiveNetwork}:${canonicalTokenId}`;
  const token = balances?.find(b => normalizedFaucetId(b.tokenId) === canonicalTokenId);
  const metadata =
    fromMarkets || balances !== null
      ? resolveSpotTokenMetadata(tokenId, {
          balanceMeta: token?.metadata,
          allTokensMetadata,
          swapTokens,
          network: effectiveNetwork
        })
      : findMetadataByFaucetId(allTokensMetadata, tokenId, canonicalTokenId);
  const swappable = isSwapEnabled() && getSwapPartners(tokenId).length > 0;
  const spotRows = useMemo(
    () =>
      buildSpotCatalog({
        balances,
        allTokensMetadata,
        swapTokens,
        tokenPrices,
        cachedQuotes,
        bridgeConfig,
        network: effectiveNetwork
      }),
    [allTokensMetadata, balances, bridgeConfig, cachedQuotes, effectiveNetwork, swapTokens, tokenPrices]
  );
  const symbol = metadata?.symbol || t('unknown');
  const title = midenTokenLabel(bridgeConfig, tokenId, symbol);
  useRegisterCommandFlowTitle(title);
  // No figure until the balances have been read: the page shows the placeholder, not a made-up
  // 0.00. Once read, a token with no entry holds nothing.
  const balance = !balancesLoading && balances ? (token?.balance ?? 0) : null;
  // The developer-only nominal rate is not an asset valuation.
  const priceSymbol = priceSymbolFor(tokenId, symbol);
  const now = Date.now();
  const displayPrices = selectDisplayQuotes(tokenPrices, cachedQuotes, now);
  const liveQuote = quotedPrice(tokenPrices, priceSymbol);
  const selectedQuote = quotedPrice(displayPrices, priceSymbol);
  const displayQuote =
    selectedQuote?.kind === 'market' && providerLabel(selectedQuote.provider) === undefined ? liveQuote : selectedQuote;
  const quote = displayQuote?.kind === 'nominal' ? undefined : displayQuote;
  const fromCache = quote !== undefined && quote !== liveQuote;
  const rawQuoteStatus = usdQuoteStatus(quote, now);
  const verifiedSource = quote?.kind !== 'market' || providerLabel(quote.provider) !== undefined;
  const quoteReady = rawQuoteStatus === 'ready' && verifiedSource && !fromCache;
  const quoteStale = verifiedSource && (rawQuoteStatus === 'stale' || (fromCache && rawQuoteStatus === 'ready'));
  const storedQuote = priceSymbol === undefined ? undefined : cachedQuotes?.[priceSymbol];
  const observedAt = storedQuote?.observedAt;
  const retainedObservation =
    observedAt !== undefined &&
    storedQuote?.kind === quote?.kind &&
    observedAt === quote?.observedAt &&
    observedAt <= now &&
    now - observedAt <= DISPLAY_QUOTE_MAX_AGE_MS;
  const showingLastKnown = quoteStale && (fromCache || retainedObservation);
  const quoteVisible = quoteReady || showingLastKnown;
  useQuoteClock(quoteReady ? quoteExpiryMs(quote) : undefined);

  const quoteLoading =
    !quote &&
    Boolean(priceSymbol) &&
    tokenPricesStatus !== 'error' &&
    tokenPricesStatus !== 'ready' &&
    quoteMayArrive(tokenId, symbol) &&
    !pricesLoaded(tokenPrices, [priceSymbol]);
  const displayQuoteState: DisplayQuoteState = quoteReady
    ? 'ready'
    : quoteLoading
      ? 'loading'
      : quoteStale
        ? 'stale'
        : 'unavailable';

  // `balance` was divided by the placeholder's guessed decimals upstream, so for
  // an unresolved faucet it is not this user's holding -- and the fiat figure
  // below is that same wrong number multiplied by a price. The hero is the most
  // emphatic number in the wallet; an em dash says "not known" where a rendered
  // quantity would say "this is what you have".
  const scaleIsKnown = hasKnownScale(metadata);
  const rawFiatValue =
    scaleIsKnown && balance !== null && balance >= 0 && Number.isFinite(balance) && quoteVisible && quote
      ? balance * quote.price
      : null;
  const fiatValue = rawFiatValue !== null && Number.isFinite(rawFiatValue) ? rawFiatValue : null;
  // Profit and loss is recorded on mainnet only, for a priced token this account holds.
  const positionHeld =
    effectiveNetwork === MIDEN_NETWORK_NAME.MAINNET &&
    scaleIsKnown &&
    priceSymbol &&
    !balancesLoading &&
    token?.balanceBaseUnits !== undefined &&
    /^\d+$/.test(token.balanceBaseUnits) &&
    BigInt(token.balanceBaseUnits) > 0n
      ? BigInt(token.balanceBaseUnits)
      : undefined;
  const verification = useTokenVerification(tokenId);
  const [unverifiedSheetOpen, setUnverifiedSheetOpen] = useState(false);
  const [alertDrawerOpen, setAlertDrawerOpen] = useState(false);
  const handledDeepLinkRef = useRef<string | null>(null);
  const location = useAlertLocation();
  const alertScope = buildAlertScopeKey(account.publicKey, effectiveNetwork);
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const markInboxRead = useAlertsStore(s => s.markInboxRead);
  const alertSymbol = (priceSymbol ?? symbol).toUpperCase();
  const activeSpotRules = useMemo(
    () =>
      (rulesByScope[alertScope] ?? []).filter(
        r =>
          r.status === 'active' &&
          (r.kind === 'spot_price_target' || r.kind === 'spot_pct_move_24h') &&
          ((r.params.tokenId && r.params.tokenId === canonicalTokenId) || r.params.symbol.toUpperCase() === alertSymbol)
      ),
    [alertScope, alertSymbol, canonicalTokenId, rulesByScope]
  );

  useEffect(() => {
    const rawRoute = `${location.pathname}${location.search ?? ''}`;
    const parsed = parseAlertDeepLink(rawRoute);
    if (parsed.alertId) {
      markInboxRead(alertScope, parsed.alertId);
    }
    if (parsed.action === 'trade' && handledDeepLinkRef.current !== rawRoute) {
      handledDeepLinkRef.current = rawRoute;
      navigate(location.pathname, HistoryAction.Replace);
      if (isSwapEnabled()) {
        navigate({ pathname: '/swap', search: `?to=${tokenId}` });
      }
    }
  }, [alertScope, location.pathname, location.search, markInboxRead, tokenId]);

  useEffect(() => {
    setUnverifiedSheetOpen(false);
  }, [scopeKey]);

  // History hides the consume row of every represented note, so all of them go to it; only this
  // token's cards are drawn on this page.
  const isThisToken = (item: PendingActivityItem) => normalizedFaucetId(item.note.faucetId) === canonicalTokenId;
  const drawnTokenPendingItems = listItems.filter(isThisToken);
  const toClaim = pendingTotal(
    representedItems.filter(item => isThisToken(item) && item.peerPaybackHoldUntil === undefined),
    ['pending', 'failed']
  );
  const claiming = pendingTotal(representedItems.filter(isThisToken), ['claiming']);
  const hasClaimingNote = representedItems.some(item => isThisToken(item) && item.status === 'claiming');
  // The amount stays the last confirmed one. Before any amount has landed (the skeleton) a failed first
  // read says so plainly. Once an amount shows, an active refresh reports updating and a failed refresh
  // warns that the shown figure comes from the last confirmed read.
  const balanceState =
    balance === null
      ? balanceReadFailed
        ? 'unavailable'
        : undefined
      : balanceReadInFlight || hasClaimingNote
        ? 'updating'
        : balanceRefreshFailed
          ? 'refreshFailed'
          : undefined;
  const quoteContext = resolveQuoteContext(
    displayQuoteState,
    quote,
    priceSymbol,
    t(effectiveNetwork),
    tokenPricesStatus,
    t
  );
  const showInlineQuoteNotice = Boolean(quoteContext && (!fromMarkets || quoteContext.tone === 'warning'));
  const sendReason = resolveSendDisabledReason({
    retired: isRetiredTransferToken(bridgeConfig, tokenId, nativeFaucetId),
    balance,
    balanceReadFailed,
    scaleIsKnown,
    hasPendingNotes: Boolean(toClaim || claiming)
  });

  const handleBack = useBackWithFallback(fromMarkets ? '/markets' : '/');

  const zeroBalance =
    balance === 0 &&
    (!token || (token.balanceBaseUnits === undefined ? scaleIsKnown : /^0+$/.test(token.balanceBaseUnits)));
  const hasPendingClaims = Boolean(toClaim || claiming);
  const retired = isRetiredTransferToken(bridgeConfig, tokenId, nativeFaucetId);
  const marketDiscovery = fromMarkets && zeroBalance && !hasPendingClaims && !retired;
  const rawChange24h =
    quoteVisible && quote
      ? quote.kind === 'basket' && quote.composition && !showingLastKnown
        ? basketChange24h(quote.composition, tokenPrices)
        : quote.percentageChange24h
      : undefined;
  const change24hPct = typeof rawChange24h === 'number' && Number.isFinite(rawChange24h) ? rawChange24h : null;
  const marketDeltaClass = classifyMarketDelta(change24hPct ?? undefined);
  const marketDeltaTone: PillTone =
    marketDeltaClass === 'positive' ? 'positive' : marketDeltaClass === 'negative' ? 'negative' : 'neutral';
  const marketDeltaText = change24hPct !== null ? formatSignedDeltaPct(change24hPct, 2) : null;
  const watchRow = spotRows.find(row => row.canonicalTokenId === canonicalTokenId);
  const watchVenue = t('marketsVenueSpot');
  const watchSnapshot = watchRow
    ? buildCanonicalWatchlistSnapshot({ kind: 'spot', row: watchRow, venueLabel: watchVenue })
    : metadata?.symbol
      ? { title, subtitle: watchVenue }
      : undefined;
  const watchAction = (
    <WatchlistStarButton
      kind="spot"
      id={tokenId}
      label={title}
      snapshot={watchSnapshot}
      data-testid="token-detail-watchlist-btn"
    />
  );
  useRegisterCommandFlowBack(handleBack);
  const headerActions = (
    <>
      {watchAction}
      {priceSymbol && (
        <AlertBellButton
          activeRuleCount={activeSpotRules.length}
          onClick={() => setAlertDrawerOpen(true)}
          testId="token-detail-alert-bell"
        />
      )}
    </>
  );
  const commandHeaderSlot = useCommandWorkbenchHeaderSlots(null, command ? headerActions : null);

  const containerClass =
    command || isMobile() || sidePanel
      ? 'h-full w-full'
      : fullPage
        ? 'h-[640px] max-h-[640px] w-[600px] max-w-[600px]'
        : 'h-[600px] max-h-[600px] w-[360px] max-w-[360px]';

  const showSend = !marketDiscovery;
  const showSwap = fromMarkets && swappable && !retired;
  const hasThreeActions = showSend && showSwap;

  const sendActionBtn = showSend ? (
    <Button
      key="send"
      variant={ButtonVariant.Primary}
      accent="send"
      disabled={balance === null || sendReason !== null}
      aria-describedby={sendReason ? sendReasonId : undefined}
      onClick={() => navigate({ pathname: '/send', search: `?tokenId=${tokenId}` })}
      data-testid="token-detail-send"
      className={hasThreeActions ? 'min-w-0 max-w-none' : 'min-w-0 flex-1 max-w-none'}
    >
      <SendIcon aria-hidden="true" className="h-4 w-4 shrink-0 [&_path]:fill-current" />
      <span className="truncate">{t('send')}</span>
    </Button>
  ) : null;

  const swapActionBtn = showSwap ? (
    <Button
      key="swap"
      variant={ButtonVariant.Primary}
      accent="swap"
      onClick={() => navigate(`/swap?to=${encodeURIComponent(tokenId)}`)}
      data-testid="token-detail-swap"
      className={hasThreeActions ? 'col-span-2 min-w-0 max-w-none md:col-span-1' : 'min-w-0 flex-1 max-w-none'}
    >
      <Icon name={IconName.Convert} size="sm" className="shrink-0" />
      <span className="truncate">{t('swap')}</span>
    </Button>
  ) : null;

  const receiveActionBtn = (
    <Button
      key="receive"
      variant={ButtonVariant.Primary}
      accent="receive"
      onClick={() => navigate('/receive')}
      data-testid="token-detail-receive"
      className={hasThreeActions ? 'min-w-0 max-w-none' : 'min-w-0 flex-1 max-w-none'}
    >
      <ReceiveIcon aria-hidden="true" className="h-4 w-4 shrink-0 [&_path]:fill-current" />
      <span className="truncate">{t('receive')}</span>
    </Button>
  );

  // Keep the JSX branches out of the hooks checker's path count.
  const renderContent = () => (
    <div className={classNames(containerClass, 'mx-auto overflow-hidden flex flex-col bg-page')}>
      {command ? (
        commandHeaderSlot.node
      ) : (
        <PageHeader className="px-4" title={title} onBack={handleBack} actions={headerActions} />
      )}

      <div className="flex-1 min-h-0 overflow-y-auto" ref={scrollParentRef}>
        <div className={classNames('flex flex-col gap-5 pb-6', command ? 'px-6' : 'px-4')}>
          <Hero
            data-testid="token-detail-hero"
            valueClassName="font-extrabold"
            visual={
              <TokenLogo
                faucetId={tokenId}
                size="2xl"
                // An unverified token carries the warning on its own mark, where the eye already is.
                badge={
                  verification === 'unverified' ? (
                    <span
                      className="flex size-7 items-center justify-center rounded-full bg-page"
                      data-testid="token-detail-unverified-badge"
                    >
                      <Icon
                        name={IconName.WarningFill}
                        size="sm"
                        fill="currentColor"
                        className="text-pending-tint-ink"
                      />
                    </span>
                  ) : undefined
                }
              />
            }
            value={
              marketDiscovery ? (
                <div className="flex flex-col items-center gap-1">
                  <span className="text-caption font-normal text-muted">{t('tokenDetailMarketPrice')}</span>
                  {quoteVisible && quote ? (
                    <UsdAmount amount={quote.price} className="tabular-nums" data-testid="token-detail-market-price" />
                  ) : (
                    <span className="tabular-nums" data-testid="token-detail-market-price">
                      {EMPTY_METRIC_DASH}
                    </span>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-center gap-1">
                  <span className="text-caption font-normal text-muted">{t('available')}</span>
                  <TokenAmount
                    amount={scaleIsKnown ? balance : null}
                    animated
                    rounding="down"
                    trimTrailingZeros={false}
                  />
                </div>
              )
            }
            subtitle={
              marketDiscovery ? (
                marketDeltaText !== null ? (
                  <Pill size="sm" tone={marketDeltaTone} className="tabular-nums">
                    {marketDeltaText}
                  </Pill>
                ) : undefined
              ) : scaleIsKnown && (quoteVisible || displayQuoteState === 'loading') ? (
                <UsdAmount amount={fiatValue} animated grouping={false} className="font-medium" />
              ) : undefined
            }
          />

          {(balanceState || toClaim || claiming) && (
            // Pending amounts are their own lines, never added to Available.
            <div className="-mt-3 flex flex-col items-center gap-1 text-caption text-muted">
              {toClaim && (
                <p data-testid="token-detail-pending-claim">
                  {t('tokenDetailToClaim', {
                    amount: toClaim.amount,
                    symbol: toClaim.symbol
                  })}
                </p>
              )}
              {claiming && (
                <p data-testid="token-detail-pending-claiming">
                  {t('tokenDetailClaiming', {
                    amount: claiming.amount,
                    symbol: claiming.symbol
                  })}
                </p>
              )}
              {balanceState && (
                <p
                  role="status"
                  className={balanceState === 'refreshFailed' ? 'text-center text-pending-tint-ink' : undefined}
                  data-testid="token-detail-balance-state"
                >
                  {t(BALANCE_STATE_KEYS[balanceState])}
                </p>
              )}
            </div>
          )}

          {verification === 'unverified' && (
            // A token's name and logo are whatever its creator chose; only the list vouches for it. One
            // outline pill names it, and opens the sheet that says why.
            // 8px closer to the hero than the body's gap, so the pill reads as part of the figure above.
            <div className="-mt-2 flex justify-center" data-testid="token-detail-unverified">
              <Pill
                size="md"
                tone="warning"
                onClick={() => setUnverifiedSheetOpen(true)}
                aria-haspopup="dialog"
                aria-expanded={unverifiedSheetOpen}
                icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
                trailingIcon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}
                data-testid="token-detail-unverified-pill"
              >
                {t('unverifiedTokenTitle')}
              </Pill>
              <UnverifiedTokenSheet open={unverifiedSheetOpen} onOpenChange={setUnverifiedSheetOpen} />
            </div>
          )}

          {showInlineQuoteNotice && quoteContext && (
            <Notice
              variant="inline"
              tone={quoteContext.tone}
              errorId={null}
              role={quoteContext.role}
              title={quoteContext.title}
              className="-mt-2"
              data-testid="token-detail-quote-context"
            >
              {quoteContext.body}
            </Notice>
          )}

          {hasThreeActions ? (
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3">
              {swapActionBtn}
              {sendActionBtn}
              {receiveActionBtn}
            </div>
          ) : (
            <div className="flex gap-2.5">
              {sendActionBtn}
              {swapActionBtn}
              {receiveActionBtn}
            </div>
          )}

          {sendReason && !marketDiscovery && (
            <Notice
              id={sendReasonId}
              variant="inline"
              tone={sendReason.tone}
              errorId={null}
              role="status"
              className="-mt-3"
              data-testid="token-detail-send-reason"
            >
              {t(sendReason.messageKey)}
            </Notice>
          )}

          <SectionDivider />

          {(() => {
            const chartNode = (
              <>
                {quoteVisible && quote?.kind === 'market' && priceSymbol && (
                  <>
                    <PriceChart
                      key={`${scopeKey}:${priceSymbol}`}
                      symbol={priceSymbol}
                      tokenId={canonicalTokenId}
                      priceInfo={quote}
                      hideHeader={marketDiscovery}
                      marketsStyle={fromMarkets}
                    />
                    <SectionDivider />
                  </>
                )}

                {/* A basket priced from its vault: its line and move are its tokens', weighted by the vault's mix, and the
                    mix itself follows. */}
                {quoteVisible && quote?.kind === 'basket' && quote.composition && priceSymbol && (
                  <>
                    <PriceChart
                      key={`${scopeKey}:${priceSymbol}`}
                      symbol={priceSymbol}
                      tokenId={canonicalTokenId}
                      priceInfo={quote}
                      hideHeader={marketDiscovery}
                      marketsStyle={fromMarkets}
                      basket={{
                        composition: quote.composition,
                        prices: showingLastKnown ? displayPrices : tokenPrices,
                        lastKnown: showingLastKnown
                      }}
                    />
                    <SectionDivider />
                    <BasketComposition components={quote.composition} />
                    <SectionDivider />
                  </>
                )}
              </>
            );

            const positionNode =
              positionHeld !== undefined && metadata ? (
                <>
                  <TokenDetailPosition
                    key={scopeKey}
                    accountId={account.publicKey}
                    network={effectiveNetwork}
                    faucetId={canonicalTokenId}
                    held={positionHeld}
                    decimals={metadata.decimals}
                    symbol={metadata.symbol}
                    quote={liveQuote?.kind === 'nominal' ? undefined : liveQuote}
                  />
                  <SectionDivider />
                </>
              ) : null;

            const infoNode = (
              <TokenInfo
                key={scopeKey}
                tokenId={tokenId}
                address={account.publicKey}
                metadata={metadata}
                quoteSource={fromMarkets && !showInlineQuoteNotice ? quoteContext : undefined}
              />
            );

            const relatedNode = (
              <RelatedMarketsSection
                kind="spot"
                id={tokenId}
                symbol={symbol}
                priceSymbol={priceSymbol}
                spotRows={spotRows}
              />
            );

            const activityNode = (
              <section data-testid="token-detail-activity">
                <SectionHeader
                  size="2xl"
                  className="px-0 pb-3"
                  action={
                    <TextAction onClick={() => navigate('/history')} data-testid="token-detail-see-all">
                      {t('seeAll')}
                    </TextAction>
                  }
                >
                  {t('recentActivity')}
                </SectionHeader>
                <History
                  address={account.publicKey}
                  tokenId={tokenId}
                  fullHistory={true}
                  numItems={RECENT_ACTIVITY_COUNT}
                  // The section's heading names the list; each day is a quiet caption under it.
                  dateStyle="caption"
                  scrollParentRef={scrollParentRef}
                  pendingItems={representedItems}
                  drawnPendingItems={drawnTokenPendingItems}
                  renderPendingItem={renderPendingItem}
                  externalLoading={isLoadingNotes}
                />
              </section>
            );

            if (command && fromMarkets) {
              return (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,62fr)_minmax(0,38fr)] lg:items-start">
                  <div className="flex min-w-0 flex-col gap-5">
                    {chartNode}
                    {relatedNode}
                  </div>
                  <div className="flex min-w-0 flex-col gap-5">
                    {positionNode}
                    {infoNode}
                    {activityNode}
                  </div>
                </div>
              );
            }

            const primarySections = (
              <>
                {chartNode}
                {positionNode}
                {infoNode}
              </>
            );
            const secondarySections = (
              <>
                {relatedNode}
                {activityNode}
              </>
            );

            return command ? (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="flex flex-col gap-5 lg:col-span-7">{primarySections}</div>
                <div className="flex flex-col gap-5 lg:col-span-5">{secondarySections}</div>
              </div>
            ) : (
              <>
                {primarySections}
                {secondarySections}
              </>
            );
          })()}
        </div>
      </div>
      {priceSymbol && (
        <QuickAlertDrawer
          open={alertDrawerOpen}
          onOpenChange={setAlertDrawerOpen}
          target={{
            kind: 'spot',
            symbol: priceSymbol.toUpperCase(),
            tokenId: canonicalTokenId,
            currentPrice: quote?.price,
            displayName: title
          }}
        />
      )}
    </div>
  );
  return renderContent();
};

export default TokenDetail;

/**
 * The 24h change as a status pill. Toned by the change as it is SHOWN (one decimal), so a move
 * that rounds to 0.0% reads neutral, not as a green "+0.0%" or a red "-0.0%". The sign carries the
 * direction too, so it is never color alone.
 *
 * The input is the quote's PERCENT change (`percentageChange24h`), never its `change24h`: that
 * field is the change in USD, so a BTC move of -$335 read as "-335.3%".
 */
function priceChange(percentageChange24h: number): { tone: PillTone; label: string } {
  const shown = Number(percentageChange24h.toFixed(1));
  if (shown > 0) return { tone: 'positive', label: `+${shown.toFixed(1)}` };
  if (shown < 0) return { tone: 'negative', label: shown.toFixed(1) };
  return { tone: 'neutral', label: (0).toFixed(1) };
}

/** The line bending from one range's shape to the next. */
const LINE_BEND_MS = durations.normal * 1000;

const PriceChart: FC<{
  symbol: string;
  tokenId?: string;
  priceInfo: TokenPriceInfo;
  hideHeader?: boolean;
  marketsStyle?: boolean;
  basket?: { composition: BasketComponent[]; prices: TokenPrices; lastKnown: boolean };
}> = ({ symbol, tokenId, priceInfo, hideHeader = false, marketsStyle = false, basket }) => {
  const { t } = useTranslation();
  const [timeframe, setTimeframe] = useState<Timeframe>('1D');
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const alertScope = buildAlertScopeKey(accountPublicKey, getEffectiveNetworkName());
  const spotAlertTargets = useMemo(
    () =>
      (rulesByScope[alertScope] ?? []).flatMap(r => {
        if (r.status !== 'active' || r.kind !== 'spot_price_target') return [];
        const matches =
          (tokenId && r.params.tokenId === tokenId) || r.params.symbol.toUpperCase() === symbol.toUpperCase();
        if (!matches) return [];
        const price = Number(r.params.targetPrice);
        if (!Number.isFinite(price) || price <= 0) return [];
        const arrow = r.params.direction === 'above' ? '↑' : '↓';
        return [{ id: r.id, price, label: `${arrow} $${formatRulePriceDisplay(price)}` }];
      }),
    [alertScope, rulesByScope, symbol, tokenId]
  );

  const symbols = basket ? [...new Set(basket.composition.map(component => component.priceSymbol))].sort() : [symbol];
  const candles = useDisplayKlines(symbols, timeframe, basket?.prices ?? { [symbol]: priceInfo });
  const chartData: KlinePoint[] = useMemo(
    () =>
      basket
        ? basketKlines(
            basket.composition,
            basket.composition.flatMap(component => candles?.get(component.priceSymbol) ?? []),
            priceInfo.price,
            basket.prices
          )
        : (candles?.get(symbol)?.points ?? []),
    [basket, candles, priceInfo.price, symbol]
  );
  const loading = candles === undefined;
  const seriesId = symbols.join();
  // The last line drawn. A tapped range that is still loading keeps it, dimmed, until its own line can move in.
  const drawn = useRef<{ seriesId: string; timeframe: Timeframe; points: KlinePoint[] } | null>(null);
  const held = loading && drawn.current?.seriesId === seriesId ? drawn.current : null;
  const line = held?.points ?? chartData;
  const hasChartData = line.length > 0;
  useEffect(() => {
    if (!loading) drawn.current = chartData.length > 0 ? { seriesId, timeframe, points: chartData } : null;
  }, [chartData, loading, seriesId, timeframe]);
  // Only a tapped range bends the line: the first draw and a price refresh are drawn at once.
  const reduceMotion = useReducedMotion();
  const [bendTo, setBendTo] = useState<Timeframe | null>(null);
  const bending = bendTo === timeframe && !loading && !reduceMotion;
  useEffect(() => {
    if (!bending) return;
    const timer = setTimeout(() => setBendTo(null), LINE_BEND_MS + 100);
    return () => clearTimeout(timer);
  }, [bending]);
  const visibleSpotAlertTargets = useMemo(() => {
    if (!hasChartData || spotAlertTargets.length === 0) return [];
    const values = line.map(d => d.value);
    const low = Math.min(...values) * 0.7;
    const high = Math.max(...values) * 1.35;
    return spotAlertTargets.filter(target => target.price >= low && target.price <= high);
  }, [hasChartData, line, spotAlertTargets]);
  const yDomain: [number, number] | undefined = hasChartData
    ? (() => {
        const values = line.map(d => d.value);
        for (const target of visibleSpotAlertTargets) {
          values.push(target.price);
        }
        const minVal = Math.min(...values);
        const maxVal = Math.max(...values);
        const padding = (maxVal - minVal) * 0.05 || maxVal * 0.01;
        return [minVal - padding, maxVal + padding] as [number, number];
      })()
    : undefined;

  const percentage =
    basket && !basket.lastKnown ? basketChange24h(basket.composition, basket.prices) : priceInfo.percentageChange24h;
  const change = percentage !== undefined && Number.isFinite(percentage) ? priceChange(percentage) : undefined;
  // Pinned to the destination so the count keeps one shape.
  const minimumFormatDecimals = PRICE_MINIMUM_DECIMALS[symbol] ?? DEFAULT_PRICE_MINIMUM_DECIMALS;

  // Sits on `page`, not a `Card`: the chart reads better at the full content width than inset in a
  // card, and a neutral `Pill` on a `fill` card would not show at all.
  return (
    <section data-testid="token-detail-price">
      {!hideHeader && (
        <>
          <SectionHeader size="2xl" className="px-0 pb-3">
            {t('tokenPrice')}
          </SectionHeader>
          <div className="flex items-center justify-between gap-3 px-1">
            <UsdAmount
              className="min-w-0 truncate text-hero-value text-ink"
              amount={priceInfo.price}
              minimumFractionDigits={minimumFormatDecimals}
              grouping={false}
              animated
            />
            {/* The tone is the SHOWN change's, read once from the destination, so the pill does not
                change colour on its way there; the label follows each frame. */}
            {change && percentage !== undefined && (
              <Pill size="md" tone={change.tone} data-testid="token-detail-price-change">
                <AnimatedNumber
                  value={percentage}
                  format={value => t('tokenDetailChange24h', { change: priceChange(value).label })}
                />
              </Pill>
            )}
          </div>
        </>
      )}
      <div
        className={classNames(
          hideHeader ? 'h-32' : 'mt-4 h-28',
          'transition-opacity duration-180 motion-reduce:transition-none',
          held && 'pointer-events-none opacity-40'
        )}
        aria-busy={loading || undefined}
      >
        {loading && !held ? (
          <Skeleton className="h-full w-full rounded-2xl" />
        ) : !hasChartData ? (
          <div
            className="flex h-full items-center justify-center rounded-2xl bg-fill text-sm text-muted"
            role="status"
            data-testid="token-detail-chart-unavailable"
          >
            {t('unavailable')}
          </div>
        ) : (
          <ChartContainer config={CHART_CONFIG} className="h-full w-full aspect-auto">
            <AreaChart data={line}>
              <defs>
                {/* The line's own colour fading to nothing: an area, not a second colour. */}
                <linearGradient id="token-price-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={CHART_STROKE} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={CHART_STROKE} stopOpacity={0} />
                </linearGradient>
              </defs>
              <YAxis domain={yDomain} hide />
              <Tooltip
                content={({ active, payload }) => {
                  // A dimmed line is the range before: its prices are not read out as the new one's.
                  if (held || !active || !payload?.[0]) return null;
                  const point = payload[0].payload;
                  return (
                    <div className="rounded-xl bg-ink px-2 py-1 text-xs text-page">
                      <div className="text-badge">
                        <UsdAmount
                          amount={point.value}
                          minimumFractionDigits={minimumFormatDecimals}
                          grouping={false}
                        />
                      </div>
                      {point.time && <div>{formatTooltipTime(point.time, timeframe)}</div>}
                    </div>
                  );
                }}
              />
              <Area
                type="monotone"
                dataKey="value"
                stroke={CHART_STROKE}
                strokeWidth={2}
                fill="url(#token-price-fill)"
                dot={false}
                isAnimationActive={bending}
                animationDuration={LINE_BEND_MS}
                animationEasing="ease-in-out"
                activeDot={{ r: 4, stroke: CHART_STROKE, fill: 'var(--ds-page)', strokeWidth: 2 }}
              />
              {visibleSpotAlertTargets.map(target => (
                <ReferenceLine
                  key={target.id}
                  y={target.price}
                  stroke="var(--ds-pending-ink)"
                  strokeDasharray="4 4"
                  label={{
                    ...ALERT_LINE_LABEL_PROPS,
                    value: target.label
                  }}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </div>
      <SegmentedControl
        items={TIMEFRAME_ITEMS}
        value={timeframe}
        onChange={next => {
          setBendTo(next);
          setTimeframe(next);
        }}
        size={marketsStyle ? 'lg' : 'md'}
        bubble={marketsStyle ? 'tint' : 'solid'}
        layout="fill"
        aria-label={t('chartTimeframe')}
        className="mt-2"
      />
    </section>
  );
};

type TokenInfoProps = {
  tokenId: string;
  address: string;
  /** The metadata the page shows: the faucet's, with the user's override applied. The page resolves it once. */
  metadata?: AssetMetadata;
  /** Optional market quote attribution rendered quietly inside the Info card on Market Discovery views. */
  quoteSource?: { title?: string; body: string } | null;
};

/** The decimals are the user's to set while the faucet's scale is unknown: no known scale, or one the user stated. */
function decimalsAreUsers(metadata: AssetMetadata | undefined): boolean {
  return !hasKnownScale(metadata) || metadata?.scaleFromOverride === true;
}

/** The sheet's starting values. Decimals that are a guess are left empty, so the user must state them. */
function tokenDetailsValues(metadata: AssetMetadata | undefined): TokenDetailsValues {
  return {
    name: metadata?.name ?? '',
    symbol: metadata?.symbol ?? '',
    decimals: metadata?.scaleFromOverride ? String(metadata.decimals) : ''
  };
}

const TokenInfo: FC<TokenInfoProps> = ({ tokenId, address, metadata, quoteSource }) => {
  const { t } = useTranslation();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  // Testnet iETH is a test asset, not ETH: the wallet says so itself instead of trusting its faucet's words.
  const info = testnetTokenInfo(bridgeConfig, tokenId);
  const description = info ? t(info.descriptionKey) : metadata?.description;
  const canonicalTokenId = normalizedFaucetId(tokenId);
  const nativeFaucetId = useMidenFaucetId();
  // The native token's chain metadata is authoritative. Until its id is known, no token can be edited.
  const canEdit =
    nativeFaucetId !== null && canonicalTokenId !== normalizedFaucetId(nativeFaucetId) && canOverrideMetadata(tokenId);
  const hasOverride = useWalletStore(
    s => findByFaucetId(s.tokenMetadataOverrides, tokenId, canonicalTokenId) !== undefined
  );
  const edited = canEdit && hasOverride;
  const [editOpen, setEditOpen] = useState(false);
  const [editSession, setEditSession] = useState(0);
  const [faucetOpen, setFaucetOpen] = useState(false);
  // Undefined on a build with no explorer configured for the effective network (e.g. a custom
  // dev-settings override with a blank explorer URL) — the row below degrades by not rendering,
  // the same way history's explorer links do (`TransactionStatus.tsx`'s `ExternalLinkValue`).
  const explorerUrl = getExplorerAccountUrl(tokenId);
  const hiddenTokens = useHiddenTokens(address);
  const canHide = hiddenTokens.canHide(tokenId);
  const hidden = hiddenTokens.isHidden(tokenId);
  // This page's own last hide/unhide result, as Home's HiddenAssets keeps its unhideFailed: the hook
  // reports none, only what each call resolves with.
  const [saveFailed, setSaveFailed] = useState(false);

  const handleViewExplorer = () => {
    if (!explorerUrl) return;
    hapticLight();
    void openExternalUrl({ url: explorerUrl, title: EXPLORER_TITLE });
  };

  const handleToggleHidden = () => {
    hapticMedium();
    const result = hidden ? hiddenTokens.unhide(tokenId) : hiddenTokens.hide(tokenId);
    void result.then(succeeded => setSaveFailed(!succeeded));
  };

  const handleEdit = () => {
    hapticLight();
    setEditSession(session => session + 1);
    setEditOpen(true);
  };

  return (
    <section data-testid="token-detail-info">
      <SectionHeader
        size="2xl"
        className="px-0 pb-3"
        action={
          // On the page, not in the card: a neutral pill on the `fill` card would not show.
          // It says that the name, symbol and decimals on this page are the user's, not the faucet's.
          edited ? (
            <Pill size="sm" tone="neutral" data-testid="token-detail-edited">
              {t('tokenMetadataEdited')}
            </Pill>
          ) : undefined
        }
      >
        {t('tokenInfo')}
      </SectionHeader>
      <DetailCard>
        {metadata?.name && metadata.name !== metadata.symbol && (
          <DetailRow label={t('tokenNameLabel')} stacked data-testid="token-detail-name">
            <span className="break-normal wrap-break-word">{metadata.name}</span>
          </DetailRow>
        )}
        {description && (
          <DetailRow label={t('tokenDescription')} stacked data-testid="token-detail-description">
            <span className="break-normal wrap-break-word">{description}</span>
          </DetailRow>
        )}
        <DetailDisclosure
          title={t('faucetId')}
          summary={truncateHash(tokenId, 8)}
          open={faucetOpen}
          onOpenChange={setFaucetOpen}
          data-testid="token-detail-contract"
        >
          <DetailRow label={t('faucetId')} stacked>
            <div className="flex min-w-0 w-full flex-col gap-2">
              <span dir="ltr" className="select-text break-all" data-testid="token-detail-full-faucet-id">
                {tokenId}
              </span>
              <CopyButton
                text={tokenId}
                aria-label={copied => (copied ? t('copied') : t('copyToClipboard'))}
                icon="leading"
                className="min-h-11 self-start text-ink"
                contentClassName="text-value"
                data-testid="token-detail-copy-contract"
              />
            </div>
          </DetailRow>
        </DetailDisclosure>
        <DetailRow label={t('type')}>{t('fungible')}</DetailRow>
        {/* Centred on the chip, which is taller than the label's line. */}
        <DetailRow label={t('network')} className="items-center">
          {/* The effective network, not the legacy selection, which never names mainnet. */}
          <NetworkChip kind="miden" label={t(getEffectiveNetworkName())} />
        </DetailRow>
        {quoteSource && (
          <DetailRow label={quoteSource.title ?? t('marketsColPrice')} stacked data-testid="token-detail-quote-context">
            <span className="text-caption text-muted">{quoteSource.body}</span>
          </DetailRow>
        )}
        {explorerUrl && (
          // An `accent-tint-ink` text action, not a nested `ListRow`: a `ListRow` draws its own
          // hairline via a `before:` pseudo-element, which would double up with `DetailCard`'s
          // `divide-y` on every row after the first. This reuses the same action styling as the
          // "Copy" row above and the success receipt's "View on Midenscan" link
          // (`generating-transaction/success/TransactionSuccessLayout.tsx`).
          <button
            type="button"
            onClick={handleViewExplorer}
            data-testid="token-detail-explorer"
            className="flex w-full items-center justify-between px-4 py-3 text-left text-action text-accent-tint-ink"
          >
            {t('viewOnMidenscan')}
            <Icon name={IconName.ArrowRightUp} fill="currentColor" aria-hidden className="h-4 w-4 shrink-0" />
          </button>
        )}
        {canEdit && (
          // The explorer row's text action. It opens a sheet, so it says so to assistive technology.
          <button
            type="button"
            onClick={handleEdit}
            aria-haspopup="dialog"
            aria-expanded={editOpen}
            data-testid="token-detail-edit"
            className="flex w-full items-center justify-between px-4 py-3 text-left text-action text-accent-tint-ink"
          >
            {t('editTokenDetails')}
            <Icon name={IconName.Edit} fill="currentColor" aria-hidden className="h-4 w-4 shrink-0" />
          </button>
        )}
        {canHide && (
          // The explorer row's text action. Disabled only until the set is read (or when it cannot
          // be): a rolled-back save leaves it usable, so the user can try again.
          <button
            type="button"
            onClick={handleToggleHidden}
            disabled={!hiddenTokens.loaded}
            data-testid="token-detail-hide-toggle"
            className="flex w-full items-center justify-between px-4 py-3 text-left text-action text-accent-tint-ink disabled:opacity-50"
          >
            {hidden ? t('unhideToken') : t('hideToken')}
            <Icon
              name={hidden ? IconName.Eye : IconName.EyeOff}
              fill="currentColor"
              aria-hidden
              className="h-4 w-4 shrink-0"
            />
          </button>
        )}
      </DetailCard>
      {canHide && hidden && (
        <Notice variant="inline" role="status" className="mt-2" data-testid="token-detail-hidden-notice">
          {t('tokenHiddenNotice')}
        </Notice>
      )}
      {canHide && saveFailed && (
        <ErrorLine className="mt-2" data-testid="token-detail-hidden-error" errorId="hiddenTokensError">
          {t('hiddenTokensError')}
        </ErrorLine>
      )}
      {canHide && hiddenTokens.unreadable && (
        <ErrorLine
          role="note"
          className="mt-2"
          data-testid="token-detail-hidden-unreadable"
          errorId="hiddenTokensUnreadable"
        >
          {t('hiddenTokensUnreadable')}
        </ErrorLine>
      )}
      {canEdit && (
        <EditTokenDetailsDrawer
          open={editOpen}
          onOpenChange={setEditOpen}
          faucetId={tokenId}
          initialValues={tokenDetailsValues(metadata)}
          decimalsEditable={decimalsAreUsers(metadata)}
          edited={edited}
          sessionKey={editSession}
        />
      )}
    </section>
  );
};
