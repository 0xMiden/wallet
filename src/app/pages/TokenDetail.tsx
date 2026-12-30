import React, { FC, useEffect, useId, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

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
import { FlowFooter } from 'components/flow/FlowFooter';
import {
  useCommandWorkbenchHeaderSlots,
  useFlowPresentation,
  useRegisterCommandFlowBack,
  useRegisterCommandFlowTitle
} from 'components/flow/FlowPresentation';
import { NetworkChip } from 'components/NetworkChip';
import { PageHeader } from 'components/PageHeader';
import { Button, ButtonVariant } from 'components/ui/Button';
import { CopyButton } from 'components/ui/CopyButton';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Notice } from 'components/ui/Notice';
import { SectionHeader } from 'components/ui/SectionHeader';
import { TextAction } from 'components/ui/TextAction';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { isSwapEnabled } from 'lib/feature-flags';
import { formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';
import { findMetadataByFaucetId, resolveSpotTokenMetadata } from 'lib/markets/metadata-fallback';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import { EMPTY_METRIC_DASH } from 'lib/markets/sparkline';
import { buildSpotCatalog } from 'lib/markets/spot-catalog';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { canOverrideMetadata } from 'lib/miden/metadata/overrides';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { getSwapPartners, normalizedFaucetId, priceSymbolFor, quoteMayArrive } from 'lib/miden/swap/tokens';
import { useSwapTokens } from 'lib/miden/swap/use-swap-tokens';
import { getExplorerAccountUrl } from 'lib/miden-chain/constants';
import { provenBadgeNetwork, getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { pricesLoaded, quotedPrice } from 'lib/prices';
import type { TokenPriceInfo } from 'lib/prices';
import { quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { selectDisplayQuotes, useCachedDisplayQuotes } from 'lib/prices/display-cache';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import type { PriceProvider } from 'lib/prices/source';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { isRetiredTransferToken } from 'lib/remote-config/token-availability';
import { midenTokenLabel, testnetTokenInfo } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useTokenVerification } from 'lib/token-list/useTokenVerification';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';
import { AlertBellButton } from 'screens/alerts/AlertBellButton';
import { QuickAlertDrawer } from 'screens/alerts/QuickAlertDrawer';
import { useAlertLocation } from 'screens/alerts/useAlertLocation';
import { EXPLORER_TITLE } from 'screens/generating-transaction/constants';
import { RelatedMarketsSection } from 'screens/markets/RelatedMarketsSection';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';
import { truncateHash } from 'utils/string';

import { EditTokenDetailsDrawer, TokenDetailsValues } from './EditTokenDetailsDrawer';
import {
  TokenDetailBalanceLines,
  TokenDetailCell,
  TokenDetailFigure,
  TokenDetailIdentity,
  TokenDetailUnder,
  TokenDetailUnverified
} from './TokenDetailParts';
import { TokenDetailHoldingsGate, TokenDetailPosition } from './TokenDetailPosition';
import { TokenDetailPrice } from './TokenDetailPrice';

/** How many of the token's latest rows the page lists before "See all". */
const RECENT_ACTIVITY_COUNT = 5;

type TokenDetailProps = {
  tokenId: string;
};

type DisplayQuoteState = 'ready' | 'loading' | 'stale' | 'unavailable';

// Rounded down, so the page never shows more than there is to send.
const BALANCE_DISPLAY = { rounding: 'down', trimTrailingZeros: false } as const;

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
      ? // Decimal, not float: 4.35 at $100 is 434.99999999999994 in floats, which rounds down to $434.99.
        new BigNumber(balance).times(quote.price).toNumber()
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

  // Three labels share one row, so each gives up its side padding; two keep the usual gap.
  const actionClass = hasThreeActions ? 'min-w-0 flex-1 max-w-none px-0' : 'min-w-0 flex-1 max-w-none';
  const actions = (
    <>
      {sendReason && !marketDiscovery && (
        <Notice
          id={sendReasonId}
          variant="inline"
          tone={sendReason.tone}
          errorId={null}
          role="status"
          className="mb-3"
          data-testid="token-detail-send-reason"
        >
          {t(sendReason.messageKey)}
        </Notice>
      )}
      <div className={classNames('flex', hasThreeActions ? 'gap-2' : 'gap-2.5')}>
        {showSend && (
          <Button
            variant={ButtonVariant.Primary}
            accent="send"
            disabled={balance === null || sendReason !== null}
            aria-describedby={sendReason ? sendReasonId : undefined}
            onClick={() => navigate({ pathname: '/send', search: `?tokenId=${tokenId}` })}
            data-testid="token-detail-send"
            className={actionClass}
          >
            <SendIcon aria-hidden="true" className="h-4 w-4 shrink-0 [&_path]:fill-current" />
            <span className="truncate">{t('send')}</span>
          </Button>
        )}
        {showSwap && (
          <Button
            variant={ButtonVariant.Primary}
            accent="swap"
            onClick={() => navigate(`/swap?to=${encodeURIComponent(tokenId)}`)}
            data-testid="token-detail-swap"
            className={actionClass}
          >
            <Icon name={IconName.Convert} size="sm" className="shrink-0" />
            <span className="truncate">{t('swap')}</span>
          </Button>
        )}
        <Button
          variant={ButtonVariant.Primary}
          accent="receive"
          onClick={() => navigate('/receive')}
          data-testid="token-detail-receive"
          className={actionClass}
        >
          <ReceiveIcon aria-hidden="true" className="h-4 w-4 shrink-0 [&_path]:fill-current" />
          <span className="truncate">{t('receive')}</span>
        </Button>
      </div>
    </>
  );

  // The price is the page's hero while there is a line to draw for it, or when the user came to look at a token they do
  // not hold. Otherwise the balance is.
  const composition = quoteVisible && quote?.kind === 'basket' ? quote.composition : undefined;
  const charted =
    quoteVisible &&
    priceSymbol !== undefined &&
    (quote?.kind === 'market' || quote?.kind === 'fixed' || composition !== undefined);
  const priceIsHero = charted || marketDiscovery;
  // A warning is always said on the page; a plain source waits behind the price's (i), or in Token info.
  const quoteWarning = quoteContext?.tone === 'warning' ? quoteContext : null;
  const quoteSource = quoteContext?.tone === 'neutral' ? quoteContext : null;

  const unverified = verification === 'unverified';
  const identity = (
    <TokenDetailIdentity tokenId={tokenId} title={title} heading={command ? 'h2' : 'h1'} unverified={unverified} />
  );
  const unverifiedMark = unverified && (
    <TokenDetailUnverified open={unverifiedSheetOpen} onOpenChange={setUnverifiedSheetOpen} />
  );
  const balanceLines = <TokenDetailBalanceLines toClaim={toClaim} claiming={claiming} state={balanceState} />;

  const shownBalance = scaleIsKnown ? balance : null;
  // The hero, the holdings and the page are drawn by functions: their JSX branches would overflow the hooks checker's
  // path count.
  const renderHero = () =>
    charted && quote && priceSymbol ? (
      <TokenDetailPrice
        key={`${scopeKey}:${priceSymbol}`}
        symbol={priceSymbol}
        tokenId={canonicalTokenId}
        priceInfo={quote}
        identity={identity}
        flag={unverifiedMark}
        bleed={!command}
        basket={
          // A basket priced from its vault: its line and move are its tokens', weighted by the vault's mix.
          composition && {
            composition,
            prices: showingLastKnown ? displayPrices : tokenPrices,
            lastKnown: showingLastKnown
          }
        }
      />
    ) : (
      <div className="flex flex-col items-center" data-testid="token-detail-hero">
        {identity}
        {marketDiscovery ? (
          <>
            <TokenDetailFigure text={quoteVisible && quote ? formatUsdDisplay(quote.price) : EMPTY_METRIC_DASH}>
              <UsdAmount
                amount={quoteVisible && quote ? quote.price : null}
                placeholder={EMPTY_METRIC_DASH}
                data-testid="token-detail-market-price"
              />
            </TokenDetailFigure>
            <TokenDetailUnder>{t('tokenDetailMarketPrice')}</TokenDetailUnder>
          </>
        ) : (
          <>
            <TokenDetailFigure
              text={shownBalance === null ? EMPTY_METRIC_DASH : formatAmountDisplay(shownBalance, BALANCE_DISPLAY)}
            >
              <TokenAmount amount={shownBalance} animated {...BALANCE_DISPLAY} />
            </TokenDetailFigure>
            <TokenDetailUnder>
              {fiatValue !== null
                ? t('tokenDetailAvailableValue', { value: formatUsdDisplay(fiatValue, { rounding: 'down' }) })
                : t('available')}
            </TokenDetailUnder>
            {balanceLines}
          </>
        )}
        {unverifiedMark}
      </div>
    );

  // The balance's page says its price here, unless a warning above already says why there is none.
  const priceCell = !priceIsHero && !quoteWarning;
  const positionQuote = liveQuote?.kind === 'nominal' ? undefined : liveQuote;
  const positionIsBasket = positionQuote?.kind === 'basket';
  const canTrackPosition =
    positionHeld !== undefined &&
    metadata !== undefined &&
    !positionIsBasket &&
    provenBadgeNetwork() === MIDEN_NETWORK_NAME.MAINNET;
  const hasBaseCells = charted || priceCell;
  const holdingsClass = classNames('grid grid-cols-2 gap-2', !command && '-mt-3');
  const holdingsCells = (
    <>
      {charted && (
        <>
          <TokenDetailCell label={t('available')} sub={balanceLines} data-testid="token-detail-available">
            {/* The unit is text, not the formatter's symbol, which pads ETH to six decimals. */}
            <TokenAmount amount={shownBalance} animated rounding="down" renderText={text => `${text} ${symbol}`} />
          </TokenDetailCell>
          <TokenDetailCell label={t('tokenDetailValue')} data-testid="token-detail-value">
            <UsdAmount amount={fiatValue} animated rounding="down" />
          </TokenDetailCell>
        </>
      )}
      {priceCell && (
        <TokenDetailCell
          label={t('marketsColPrice')}
          hint={quoteSource?.body}
          hintTestId="token-detail-quote-context"
          data-testid="token-detail-unit-price"
        >
          {quoteVisible && quote ? (
            <UsdAmount amount={quote.price} />
          ) : displayQuoteState === 'loading' ? (
            EMPTY_METRIC_DASH
          ) : (
            t('tokenDetailPnlUnknown')
          )}
        </TokenDetailCell>
      )}
    </>
  );
  const renderHoldings = () => {
    if (marketDiscovery) return null;
    if (canTrackPosition && positionHeld !== undefined && metadata !== undefined) {
      return (
        <TokenDetailHoldingsGate
          key={scopeKey}
          accountId={account.publicKey}
          network={effectiveNetwork}
          faucetId={canonicalTokenId}
          held={positionHeld}
          decimals={metadata.decimals}
          quote={positionQuote}
          cellsBefore={charted ? 2 : priceCell ? 1 : 0}
          hasBaseCells={hasBaseCells}
          className={holdingsClass}
        >
          {holdingsCells}
        </TokenDetailHoldingsGate>
      );
    }
    const showBasket = positionHeld !== undefined && metadata !== undefined && positionIsBasket;
    if (!hasBaseCells && !showBasket) return null;
    return (
      // Closer to the price above than a section of its own: 20px, not the page's 32.
      <div className={holdingsClass} data-testid="token-detail-holdings">
        {holdingsCells}
        {showBasket && (
          <TokenDetailPosition
            key={scopeKey}
            accountId={account.publicKey}
            network={effectiveNetwork}
            faucetId={canonicalTokenId}
            held={positionHeld}
            decimals={metadata.decimals}
            quote={positionQuote}
            cellsBefore={charted ? 2 : priceCell ? 1 : 0}
          />
        )}
      </div>
    );
  };

  const renderContent = () => (
    <div className={classNames(containerClass, 'mx-auto overflow-hidden flex flex-col bg-page')}>
      {command ? (
        commandHeaderSlot.node
      ) : (
        <PageHeader className="px-4" onBack={handleBack} actions={headerActions} rule={false} />
      )}

      {/* The header has no title, so the token's logo starts in the 8px under its buttons. */}
      <div className={classNames('flex-1 min-h-0 overflow-y-auto', !command && '-mt-2')} ref={scrollParentRef}>
        <div className={classNames('flex flex-col gap-8 pb-8', command ? 'px-6 pt-4' : 'px-4')}>
          {(() => {
            const leadNode = (
              <>
                {renderHero()}
                {quoteWarning && (
                  <Notice
                    variant="inline"
                    tone={quoteWarning.tone}
                    errorId={null}
                    role={quoteWarning.role}
                    title={quoteWarning.title}
                    data-testid="token-detail-quote-context"
                  >
                    {quoteWarning.body}
                  </Notice>
                )}
                {command && <div>{actions}</div>}
              </>
            );
            const compositionNode = composition && charted ? <BasketComposition components={composition} /> : null;

            const infoNode = (
              <TokenInfo
                key={scopeKey}
                tokenId={tokenId}
                address={account.publicKey}
                metadata={metadata}
                quoteSource={priceIsHero ? quoteSource : undefined}
                startOpen={verification === 'unverified' || !scaleIsKnown}
              />
            );

            const relatedNode = (
              <RelatedMarketsSection
                kind="spot"
                id={tokenId}
                symbol={symbol}
                priceSymbol={priceSymbol}
                spotRows={spotRows}
                appearance="rows"
              />
            );

            const activityNode = (
              // See all's 44px target makes the heading's row taller than its text: this takes the extra back.
              <section className="-mt-2.5" data-testid="token-detail-activity">
                <SectionHeader
                  size="lg"
                  className="px-0 pb-1"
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
                  // The page spaces its own sections.
                  className="pb-0!"
                  // One card of rows, each with its own date.
                  dateStyle="row"
                  scrollParentRef={scrollParentRef}
                  pendingItems={representedItems}
                  drawnPendingItems={drawnTokenPendingItems}
                  renderPendingItem={renderPendingItem}
                  externalLoading={isLoadingNotes}
                />
              </section>
            );

            if (!command) {
              return (
                <>
                  {leadNode}
                  {renderHoldings()}
                  {compositionNode}
                  {activityNode}
                  {relatedNode}
                  {infoNode}
                </>
              );
            }
            return (
              <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,62fr)_minmax(0,38fr)] lg:items-start">
                <div className="flex min-w-0 flex-col gap-8">
                  {leadNode}
                  {compositionNode}
                  {relatedNode}
                </div>
                <div className="flex min-w-0 flex-col gap-8">
                  {renderHoldings()}
                  {activityNode}
                  {infoNode}
                </div>
              </div>
            );
          })()}
        </div>
      </div>
      {!command && <FlowFooter className="px-4">{actions}</FlowFooter>}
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

type TokenInfoProps = {
  tokenId: string;
  address: string;
  /** The metadata the page shows: the faucet's, with the user's override applied. The page resolves it once. */
  metadata?: AssetMetadata;
  /** Where the page's price comes from, when the price is its hero. */
  quoteSource?: { title?: string; body: string } | null;
  /** Open until the user folds it: an unverified token's details are what tells it from the real one. */
  startOpen: boolean;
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

const TokenInfo: FC<TokenInfoProps> = ({ tokenId, address, metadata, quoteSource, startOpen }) => {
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
  // Null until the user folds or unfolds it, so a token found unverified after mount still opens.
  const [openChoice, setOpenChoice] = useState<boolean | null>(null);
  const open = openChoice ?? startOpen;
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
    // Half the page's gap from the activity card above: the two read as a pair.
    <section className="-mt-4" data-testid="token-detail-info">
      <DetailCard surface="outline" face="heading">
        <DetailDisclosure
          title={t('tokenInfo')}
          // It says that the name, symbol and decimals on this page are the user's, not the faucet's.
          summary={edited ? t('tokenMetadataEdited') : truncateHash(tokenId, 8)}
          summaryPlacement="end"
          titleStyle="row"
          open={open}
          onOpenChange={setOpenChoice}
          data-testid="token-detail-info-fold"
        >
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
            summaryPlacement="end"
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
            <DetailRow
              label={quoteSource.title ?? t('marketsColPrice')}
              stacked
              data-testid="token-detail-quote-context"
            >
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
              className="flex w-full items-center justify-between px-4 py-4 text-left text-action text-accent-tint-ink"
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
              className="flex w-full items-center justify-between px-4 py-4 text-left text-action text-accent-tint-ink"
            >
              <span>
                {t('editTokenDetails')}
                {edited && (
                  <span className="text-muted" data-testid="token-detail-edited">
                    {' · '}
                    {t('tokenMetadataEdited')}
                  </span>
                )}
              </span>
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
              className="flex w-full items-center justify-between px-4 py-4 text-left text-action text-accent-tint-ink disabled:opacity-50"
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
        </DetailDisclosure>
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
