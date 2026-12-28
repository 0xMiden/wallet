import React, { FC, RefObject, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useHiddenTokens } from 'app/hooks/useHiddenTokens';
import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { useClaimFloorBaseFee } from 'app/hooks/useVerificationBaseFee';
import { Icon, IconName } from 'app/icons/v2';
import { takeHomeReveal, takeWalletOpening } from 'app/pages/home-reveal';
import Balance from 'app/templates/Balance';
import { HomeMoveActions } from 'app/templates/HomeMoveActions';
import HomePrompts from 'app/templates/HomePrompts';
import { WalletPostQuantumBadge } from 'app/templates/WalletPostQuantumBadge';
import { AssetRow } from 'components/AssetRow';
import { ConnectivityIssueBanner } from 'components/ConnectivityIssueBanner';
import { Loader } from 'components/Loader';
import { SidebarLogoWarmProvider } from 'components/TokenLogo';
import { AccountsDrawer, AssetListItemSkeleton, BalanceCard, ErrorLine, TextAction } from 'components/ui';
import { TokenAmount } from 'components/ui/TokenAmount';
import { playHomeReveal, springs, useMotion, usePreset } from 'lib/animation';
import { SIDEBAR_HOME_PORT, SIDEBAR_HOME_REFRESH, sidebarVaultKey } from 'lib/extension/sidebar-home-cache';
import type { SidebarHomeStrips } from 'lib/extension/sidebar-home-cache';
import { resolveSidebarPerpsStrip, resolveSidebarPredictionsStrip } from 'lib/extension/sidebar-home-strips';
import { captureSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getNumberSymbols } from 'lib/i18n/core';
import {
  initiateConsumeNotesTransaction,
  initiateConsumeTransaction,
  requestSWTransactionProcessing,
  startBackgroundTransactionProcessing
} from 'lib/miden/activity';
import { readBalanceSnapshot } from 'lib/miden/balance-snapshot';
import { useAccount, useAllBalances, useAllTokensBaseMetadata, useMidenContext } from 'lib/miden/front';
import type { TokenBalanceData } from 'lib/miden/front';
import {
  excludeAutoManagedNotes,
  selectAutoConsumeBatch,
  useFailedClaimNoteIds,
  usePeerSwapPaybackNowSec
} from 'lib/miden/front/auto-managed-notes';
import { useClaimableNotes } from 'lib/miden/front/claimable-notes';
import { isDustBalance } from 'lib/miden/front/dust';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { formatMidenName } from 'lib/miden/name/encoding';
import { useOwnedMidenName } from 'lib/miden/name/registrations';
import { marketLookupPending, priceSymbolFor, quoteMayArrive, tokenQuote } from 'lib/miden/swap/tokens';
import { ClaimFeeRefusedError } from 'lib/miden/transaction/claim-fee';
import { chunkAutoConsumeBatch } from 'lib/miden/transaction/constants';
import {
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  subscribeEffectiveEndpoints
} from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { clearNoteReceivedNotification } from 'lib/mobile/native-notifications';
import { usePerpsStore } from 'lib/perps/store';
import { isExtension, isMobile } from 'lib/platform';
import { usePredictionsStore } from 'lib/predictions/store';
import type { TokenPrices } from 'lib/prices';
import { selectDisplayQuotes, useCachedDisplayQuotes } from 'lib/prices/display-cache';
import { resolvePredictionsAvailability } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useHideDustTokens } from 'lib/settings/dust';
import { isAutoConsumeEnabled, isDelegateProofEnabled } from 'lib/settings/helpers';
import { WalletAccount } from 'lib/shared/types';
import { isWalletReadyNow, useWalletStore } from 'lib/store';
import { onTokenLogoCached, resolveCachedLogoDataUrl, snapshotSidebarLogos } from 'lib/token-list/logo-data-cache';
import { loadTokenLogos, onTokenListUpdated, peekTokenLogos } from 'lib/token-list/runtime';
import type { PendingNoteValue } from 'lib/wallet-prompts';
import { navigate } from 'lib/woozie';
import { PendingDepositHomeRow } from 'screens/deposit-flow/PendingDepositHomeRow';
import { HomeWatchlistStrip } from 'screens/markets/HomeWatchlistStrip';
import { PerpsHomeStrip } from 'screens/perps/PerpsHomeStrip';
import { PredictionsHomeStrip } from 'screens/predictions/PredictionsHomeStrip';
import { RedPacketsHomeStrip } from 'screens/red-packets/RedPacketsHomeStrip';
import { RewardsHomeStrip } from 'screens/rewards/RewardsHomeStrip';
import { isHexAddress } from 'utils/miden';
import { truncateAddress } from 'utils/string';

const PULL_TO_REFRESH_THRESHOLD = 72;
/** Decorative aria-hidden pull-to-refresh arrow glyph (not translatable copy). */
const PULL_TO_REFRESH_ARROW = '↓';
const MAX_PULL_DISTANCE = 104;
const REFRESH_INDICATOR_DISTANCE = 56;
const SIDEBAR_CAPTURE_QUIET_MS = 100;
const SIDEBAR_RECONNECT_BASE_MS = 250;
const SIDEBAR_RECONNECT_MAX_MS = 5000;
const SIDEBAR_RECONNECT_STABLE_MS = 1000;
const SIDEBAR_RECONNECT_MAX_ATTEMPTS = 6;

interface PullGesture {
  startX: number;
  startY: number;
  distance: number;
}

const Explore: FC<{ balanceAction?: React.ReactNode }> = ({ balanceAction }) => {
  const { t } = useTranslation();
  // The load-in: Home's pieces rise into place, top to bottom, on the first mount after an unlock
  // (see `home-reveal.ts`), played on the compositor (`lib/animation/home-reveal`).
  const reduceMotion = useReducedMotion();
  const [reveal] = useState(() => {
    const armed = takeHomeReveal();
    const cachedHome = typeof document !== 'undefined' && document.querySelector('[data-sidebar-cached-home]') !== null;
    // Cached Home is already settled on screen; rising the pieces on handoff shifts layout.
    return armed && !reduceMotion && !cachedHome;
  });
  const isMobileApp = isMobile();
  const account = useAccount();
  const midenFaucetId = useMidenFaucetId();
  const feeFaucetId = useNativeFeeFaucetId();
  const claimFloorBaseFee = useClaimFloorBaseFee();
  const { signTransaction } = useMidenContext();
  const allTokensBaseMetadata = useAllTokensBaseMetadata();
  const {
    data: allTokenBalances = [],
    isLoading: balancesLoading,
    mutate: mutateBalances
  } = useAllBalances(account.publicKey, allTokensBaseMetadata);
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const cachedQuotes = useCachedDisplayQuotes();
  const displayQuotes = selectDisplayQuotes(tokenPrices, cachedQuotes);
  useBridgeConfigSnapshot({ load: false });

  const {
    data: claimableNotes,
    isFallback: claimableNotesAreCached,
    mutate: mutateClaimableNotes
  } = useClaimableNotes(account.publicKey);
  const isDelegatedProvingEnabled = isDelegateProofEnabled();
  const shouldAutoConsume = isAutoConsumeEnabled();

  const address = account.publicKey;

  const { isHidden, unhide, loaded: hiddenReady, visibilityKey } = useHiddenTokens(address);
  const hideDust = useHideDustTokens();

  const [pullDistance, setPullDistance] = useState(0);
  const [isPulling, setIsPulling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const pullGestureRef = useRef<PullGesture | null>(null);

  // A rotation-pending account's native notes are the rotation gate's to claim (#805).
  // Narrower than consumeServiceFor's check (flag AND no hotPublicKey) -- deliberate:
  // the only cost is one auto-claim delayed a sync lap, never a wrong consume.
  const rotationPending = account.requiresHotKeyRotation === true;
  const midenNotes = useMemo(() => {
    if (!shouldAutoConsume || !claimableNotes || rotationPending) {
      return [];
    }
    return selectAutoConsumeBatch(claimableNotes, feeFaucetId, claimFloorBaseFee);
  }, [claimableNotes, feeFaucetId, rotationPending, shouldAutoConsume, claimFloorBaseFee]);

  const hasAutoConsumableNotes = useMemo(() => {
    return midenNotes.length > 0;
  }, [midenNotes]);

  // What the "You have transfers to accept" card may ask the user to act on: the notes this
  // page, the SW and NativeNoteAutoConsumeManager will NOT claim for them. Feeding it
  // the raw list surfaced a card, with a USD total, for native notes that were already
  // being auto-consumed (#811). A note whose last claim failed stays on the card.
  const peerHoldNowSec = usePeerSwapPaybackNowSec(claimableNotes);
  const failedClaimNoteIds = useFailedClaimNoteIds(account.publicKey, claimableNotes);
  const manuallyClaimableNotes = useMemo(
    () =>
      excludeAutoManagedNotes(
        claimableNotes,
        feeFaucetId,
        shouldAutoConsume,
        claimFloorBaseFee,
        failedClaimNoteIds,
        peerHoldNowSec
      ),
    [claimableNotes, feeFaucetId, shouldAutoConsume, claimFloorBaseFee, failedClaimNoteIds, peerHoldNowSec]
  );

  const autoConsumeMidenNotes = useCallback(async () => {
    if (!shouldAutoConsume || !hasAutoConsumableNotes) {
      return;
    }

    // Already filtered for `isBeingClaimed` by `selectAutoConsumeBatch`, where the value
    // check needs the same set. Re-filtering here would let the two diverge again.
    const notesToClaim = midenNotes;
    if (notesToClaim.length === 0) {
      return;
    }

    // ONE transaction per batch, matching the other native auto-consumers
    // (`NativeNoteAutoConsumeManager`, the SW sync pass): every consume pays its own
    // fee, so a backlog claimed note-by-note charges N fees for what settles in one.
    // This consumer runs on Home and fires on render, so it usually WINS the race
    // against the others -- leaving it per-note meant the batching those two do was
    // defeated in the common case. For the same reason it takes the same claim cap:
    // a backlog over MAX_NOTES_PER_UNATTENDED_CLAIM is several batches (#1644), each
    // measured against the floor on its own (`chunkAutoConsumeBatch`).
    //
    // Poison-note isolation is the `true` argument, not this catch: an un-consumable note
    // fails at generation time, long after this queue write returned, so the catch here
    // sees enqueue errors, not execution failures. See `initiateConsumeNotesTransaction`.
    //
    // The queue asks `isWalletReadyNow` right before each row it writes, so a lock that lands meanwhile queues
    // nothing. A lock refuses every note alike, so it ends the pass: no per-note fallback, no processing request.
    const batches = chunkAutoConsumeBatch(notesToClaim, claimFloorBaseFee);
    const batchedNotes = batches.reduce((count, batch) => count + batch.length, 0);
    if (batchedNotes === 0) return;
    let feeRefusedNotes = 0;
    for (const batch of batches) {
      try {
        await initiateConsumeNotesTransaction(
          account.publicKey,
          batch,
          isDelegatedProvingEnabled,
          false,
          true,
          claimFloorBaseFee,
          'auto_consume',
          isWalletReadyNow
        );
      } catch (batchErr) {
        if (batchErr instanceof ClaimFeeRefusedError) {
          console.debug('[native-auto-consume] batch waiting for fee funding', batchErr);
          feeRefusedNotes += batch.length;
          continue;
        }
        if (!isWalletReadyNow()) return;
        console.warn('[native-auto-consume] batch enqueue failed, falling back to per-note enqueue', batchErr);
        for (const note of batch) {
          try {
            await initiateConsumeTransaction(
              account.publicKey,
              note,
              isDelegatedProvingEnabled,
              false,
              'auto_consume',
              isWalletReadyNow,
              claimFloorBaseFee
            );
          } catch (noteErr) {
            if (noteErr instanceof ClaimFeeRefusedError) {
              console.debug('[native-auto-consume] note waiting for fee funding', note.id, noteErr);
              feeRefusedNotes += 1;
              continue;
            }
            if (!isWalletReadyNow()) return;
            console.warn('[native-auto-consume] enqueue failed for note', note.id, noteErr);
          }
        }
      }
    }
    if (feeRefusedNotes === batchedNotes) return;
    // The wallet is now auto-claiming these notes, so the "click to claim"
    // notification is stale — dismiss it so it doesn't linger (#459).
    clearNoteReceivedNotification();
    mutateClaimableNotes();

    if (isExtension()) {
      requestSWTransactionProcessing();
    } else {
      startBackgroundTransactionProcessing(signTransaction, false, zustandProvider);
    }
  }, [
    midenNotes,
    isDelegatedProvingEnabled,
    mutateClaimableNotes,
    account.publicKey,
    shouldAutoConsume,
    hasAutoConsumableNotes,
    signTransaction,
    claimFloorBaseFee
  ]);

  useEffect(() => {
    if (hasAutoConsumableNotes) {
      autoConsumeMidenNotes();
    }
  }, [autoConsumeMidenNotes, hasAutoConsumableNotes]);

  useEffect(() => {
    if (isHexAddress(address)) {
      navigate('/reset-required');
    }
  }, [address]);

  // Read the current verified price assets on each render.
  // A token with no price, or whose balance was scaled by guessed decimals, ranks as worth
  // nothing, never as its token count at $1 a unit.
  const fiatValues = new Map(
    allTokenBalances.map(token => [
      token,
      hasKnownScale(token.metadata)
        ? token.balance * (tokenQuote(displayQuotes, token.tokenId, token.metadata.symbol)?.price ?? 0)
        : 0
    ])
  );
  const sorted = [...allTokenBalances].sort((a, b) => {
    const aIsNative = a.tokenId === midenFaucetId;
    const bIsNative = b.tokenId === midenFaucetId;
    if (aIsNative !== bIsNative) return aIsNative ? -1 : 1;
    return fiatValues.get(b)! - fiatValues.get(a)!;
  });
  // Put hidden tokens in a separate list. A dust token is in neither list while the setting is on.
  const sortedTokens = sorted.filter(
    token => !isHidden(token.tokenId) && !(hideDust && isDustBalance(token, displayQuotes, midenFaucetId))
  );
  const hiddenTokens = sorted.filter(token => isHidden(token.tokenId));

  const totalTokens = allTokenBalances.filter(
    token => token.balance > 0 && !isHidden(token.tokenId) && hasKnownScale(token.metadata)
  );
  const totalPriceSymbols = totalTokens.map(token => priceSymbolFor(token.tokenId, token.metadata.symbol));
  // Only a held token whose quote may still arrive holds the total for the feed: one no source can price (MICO on
  // mainnet), a fixed rate, or one already valued holds it back for nothing.
  const awaitingQuote = totalTokens.some(
    token =>
      !tokenQuote(displayQuotes, token.tokenId, token.metadata.symbol) &&
      quoteMayArrive(token.tokenId, token.metadata.symbol)
  );
  const marketLookupHolding = totalTokens.some(
    token =>
      !tokenQuote(displayQuotes, token.tokenId, token.metadata.symbol) &&
      marketLookupPending(token.tokenId, token.metadata.symbol)
  );

  const refreshExplore = useCallback(async () => {
    if (isRefreshing) return;

    setIsRefreshing(true);
    setPullDistance(REFRESH_INDICATOR_DISTANCE);
    try {
      await Promise.all([mutateBalances(), mutateClaimableNotes()]);
    } catch (error) {
      console.error('Failed to refresh Explore:', error);
    } finally {
      setIsRefreshing(false);
      setPullDistance(0);
    }
  }, [isRefreshing, mutateBalances, mutateClaimableNotes]);

  const handleTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      const isDarkMode = typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
      if (isDarkMode || isRefreshing || event.touches.length !== 1 || event.currentTarget.scrollTop > 0) return;

      const touch = event.touches[0]!;
      pullGestureRef.current = { startX: touch.clientX, startY: touch.clientY, distance: 0 };
    },
    [isRefreshing]
  );

  const handleTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const gesture = pullGestureRef.current;
    if (!gesture || event.touches.length !== 1 || event.currentTarget.scrollTop > 0) return;

    const touch = event.touches[0]!;
    const deltaY = touch.clientY - gesture.startY;
    const deltaX = Math.abs(touch.clientX - gesture.startX);

    // Leave horizontal gestures to the content under the finger and upward
    // gestures to the native scroller. We only take over once the intent is clearly down.
    if (deltaY <= 0 || deltaX > deltaY) {
      pullGestureRef.current = null;
      setIsPulling(false);
      setPullDistance(0);
      return;
    }

    event.preventDefault();
    const distance = Math.min(MAX_PULL_DISTANCE, deltaY * 0.5);
    gesture.distance = distance;
    setIsPulling(true);
    setPullDistance(distance);
  }, []);

  const finishPullGesture = useCallback(() => {
    const shouldRefresh = (pullGestureRef.current?.distance ?? 0) >= PULL_TO_REFRESH_THRESHOLD;
    pullGestureRef.current = null;
    setIsPulling(false);

    if (shouldRefresh) {
      void refreshExplore();
    } else {
      setPullDistance(0);
    }
  }, [refreshExplore]);

  if (isHexAddress(address)) {
    return null;
  }

  return (
    <div className="flex flex-col h-full overflow-hidden bg-app-bg font-inter" data-testid="explore-page">
      <div className="shrink-0">
        <ConnectivityIssueBanner />
      </div>

      <div
        className="relative flex-1 min-h-0 overflow-y-auto overscroll-y-contain"
        data-testid="explore-scroll-container"
        onTouchStart={isMobileApp ? handleTouchStart : undefined}
        onTouchMove={isMobileApp ? handleTouchMove : undefined}
        onTouchEnd={isMobileApp ? finishPullGesture : undefined}
        onTouchCancel={isMobileApp ? finishPullGesture : undefined}
      >
        {isMobileApp && (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 flex h-14 items-center justify-center text-muted"
            data-testid="pull-to-refresh-indicator"
            aria-live="polite"
          >
            {isRefreshing ? (
              <Loader size="sm" aria-label={t('loading')} />
            ) : (
              <span
                aria-hidden="true"
                className={`text-xl transition-transform ${pullDistance >= PULL_TO_REFRESH_THRESHOLD ? 'rotate-180' : ''}`}
              >
                {PULL_TO_REFRESH_ARROW}
              </span>
            )}
          </div>
        )}

        <div
          className={`relative flex flex-col gap-3 bg-app-bg px-4 pt-3 pb-24 ${isPulling ? '' : 'transition-transform duration-200 ease-out'}`}
          style={{ transform: `translateY(${pullDistance}px)` }}
        >
          <HomeOverview
            address={address}
            tokenPrices={tokenPrices}
            displayQuotes={displayQuotes}
            balances={allTokenBalances}
            sortedTokens={sortedTokens}
            hiddenTokens={hiddenTokens}
            totalPriceSymbols={totalPriceSymbols}
            awaitingQuote={awaitingQuote}
            marketLookupHolding={marketLookupHolding}
            onUnhide={unhide}
            account={account}
            balancesLoading={balancesLoading}
            hiddenReady={hiddenReady}
            visibilityKey={visibilityKey}
            balanceAction={balanceAction}
            reveal={reveal}
            claimableNotes={manuallyClaimableNotes}
            // A faucet baseline has to be a LIVE list: the hook serves the list
            // saved last session first, and a native note newer than that cache
            // would otherwise count as this request's mint arriving.
            fundingNotes={claimableNotesAreCached ? undefined : claimableNotes}
          />
        </div>
      </div>
    </div>
  );
};

export default Explore;

interface HomeOverviewProps {
  address: string;
  tokenPrices: TokenPrices;
  displayQuotes: TokenPrices;
  balances: TokenBalanceData[];
  sortedTokens: TokenBalanceData[];
  hiddenTokens: TokenBalanceData[];
  totalPriceSymbols: readonly (string | undefined)[];
  awaitingQuote: boolean;
  marketLookupHolding: boolean;
  onUnhide: (tokenId: string) => Promise<boolean>;
  account: WalletAccount;
  balancesLoading: boolean;
  hiddenReady: boolean;
  visibilityKey: string | null;
  balanceAction?: React.ReactNode;
  /** Play the load-in: each piece rises into place in turn. */
  reveal: boolean;
  claimableNotes: readonly PendingNoteValue[] | undefined;
  fundingNotes: readonly PendingNoteValue[] | undefined;
}

function SidebarHomePublisher({
  accountId,
  balances,
  visibilityKey
}: {
  accountId: string;
  balances: TokenBalanceData[];
  visibilityKey: string | null;
}) {
  const vaultKey = useMemo(() => sidebarVaultKey(balances.map(row => [row.tokenId, row.balanceBaseUnits])), [balances]);
  useEffect(() => {
    if (
      vaultKey === null ||
      visibilityKey === null ||
      !isExtension() ||
      window.location.pathname !== '/sidepanel.html' ||
      !chrome.runtime?.id
    ) {
      return;
    }
    const root = document.getElementById('root');
    const view = root?.querySelector('[data-sidebar-home-view]');
    if (!root || !view) return;

    let disposed = false;
    let activePort: chrome.runtime.Port | null = null;
    let published = false;
    let frame = 0;
    let captureTimer: number | undefined;
    let reconnectTimer: number | undefined;
    let stabilityTimer: number | undefined;
    let reconnectDelayMs = SIDEBAR_RECONNECT_BASE_MS;
    let reconnectAttempts = 0;

    const resetBackoff = () => {
      reconnectDelayMs = SIDEBAR_RECONNECT_BASE_MS;
      reconnectAttempts = 0;
      clearTimeout(stabilityTimer);
      stabilityTimer = undefined;
    };

    const stopPending = () => {
      cancelAnimationFrame(frame);
      clearTimeout(captureTimer);
      captureTimer = undefined;
      clearTimeout(stabilityTimer);
      stabilityTimer = undefined;
    };

    const disconnectPort = (port: chrome.runtime.Port) => {
      try {
        port.disconnect?.();
      } catch {
        // Ignore already-closed ports.
      }
    };

    const scheduleReconnect = () => {
      if (
        disposed ||
        reconnectTimer !== undefined ||
        reconnectAttempts >= SIDEBAR_RECONNECT_MAX_ATTEMPTS ||
        !chrome.runtime?.id
      ) {
        return;
      }
      reconnectAttempts += 1;
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, SIDEBAR_RECONNECT_MAX_MS);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        connect();
      }, delay);
    };

    const handleDisconnect = (port: chrome.runtime.Port, closePort: boolean) => {
      if (activePort !== port) return;
      activePort = null;
      published = false;
      stopPending();
      if (closePort) disconnectPort(port);
      if (!disposed) scheduleReconnect();
    };

    const publish = () => {
      const port = activePort;
      if (disposed || !port || !view.isConnected || !view.hasAttribute('data-sidebar-home-view')) return;
      const layers = view.querySelectorAll('[data-page-layer]');
      const layer = layers[0];
      if (
        layers.length !== 1 ||
        layer?.getAttribute('data-page-layer') !== '/' ||
        layer.getAttribute('aria-hidden') === 'true' ||
        layer.hasAttribute('inert') ||
        !layer.querySelector('[data-sidebar-home-prompts-ready]') ||
        layer.querySelector('[data-sidebar-home-card-pending]')
      ) {
        return;
      }
      const networkName = getEffectiveNetworkName();
      const logos = snapshotSidebarLogos(networkName, peekTokenLogos(networkName));
      const activeDataUrls = new Set(Object.values(logos ?? {}).map(entry => entry.dataUrl));
      const visual = captureSidebarVisual(view, chrome.runtime.getURL(''), resolveCachedLogoDataUrl, value =>
        activeDataUrls.has(value)
      );
      if (visual) {
        const perpsState = typeof usePerpsStore?.getState === 'function' ? usePerpsStore.getState() : undefined;
        const predState =
          typeof usePredictionsStore?.getState === 'function' ? usePredictionsStore.getState() : undefined;
        const { summary: perpsStrip } = resolveSidebarPerpsStrip(perpsState, accountId, networkName, {
          requireSnapshots: true
        });
        const { summary: predStrip } = resolveSidebarPredictionsStrip(
          predState,
          accountId,
          networkName,
          () =>
            resolvePredictionsAvailability(getBridgeConfigSnapshot(), {
              hasAnyExposure: true,
              exposureChecking: Boolean(predState?.exposureChecking),
              accountMismatch: false,
              apiUrlMismatch: false
            }).closeOnly,
          { requireSnapshots: true }
        );
        const strips: SidebarHomeStrips | undefined =
          perpsStrip || predStrip
            ? {
                ...(perpsStrip ? { perps: perpsStrip } : {}),
                ...(predStrip ? { predictions: predStrip } : {})
              }
            : undefined;
        try {
          port.postMessage({
            accountId,
            visual,
            vaultKey,
            visibilityKey,
            ...(strips ? { strips } : {}),
            ...(logos ? { logos } : {})
          });
          published = true;
        } catch {
          handleDisconnect(port, true);
        }
      }
    };

    const schedulePublish = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(publish);
    };

    const connect = () => {
      if (disposed || !chrome.runtime?.id) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      if (activePort) {
        const prevPort = activePort;
        activePort = null;
        published = false;
        stopPending();
        disconnectPort(prevPort);
      }
      let port: chrome.runtime.Port;
      try {
        port = chrome.runtime.connect({ name: SIDEBAR_HOME_PORT });
      } catch {
        scheduleReconnect();
        return;
      }
      activePort = port;
      published = false;
      clearTimeout(stabilityTimer);
      stabilityTimer = window.setTimeout(() => {
        stabilityTimer = undefined;
        reconnectDelayMs = SIDEBAR_RECONNECT_BASE_MS;
        reconnectAttempts = 0;
      }, SIDEBAR_RECONNECT_STABLE_MS);
      port.onMessage.addListener(message => {
        if (disposed || activePort !== port) return;
        if (message === SIDEBAR_HOME_REFRESH) {
          resetBackoff();
          schedulePublish();
        }
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        handleDisconnect(port, false);
      });
      schedulePublish();
    };

    const queuePublish = () => {
      if (disposed || !activePort) return;
      if (!published) {
        schedulePublish();
        return;
      }
      clearTimeout(captureTimer);
      captureTimer = window.setTimeout(schedulePublish, SIDEBAR_CAPTURE_QUIET_MS);
    };

    const observer = new MutationObserver(queuePublish);
    observer.observe(view, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ['data-sidebar-home-view', 'aria-hidden', 'inert', 'src']
    });
    observer.observe(root, { attributeFilter: ['hidden'] });

    const unsubscribeLogos = typeof onTokenLogoCached === 'function' ? onTokenLogoCached(queuePublish) : undefined;
    const unsubscribeTokenList =
      typeof onTokenListUpdated === 'function'
        ? onTokenListUpdated(updatedNetwork => {
            if (updatedNetwork === getEffectiveNetworkName()) queuePublish();
          })
        : undefined;
    const watchTokenList = () => {
      const activeNetwork = getEffectiveNetworkName();
      if (peekTokenLogos(activeNetwork) === undefined && typeof loadTokenLogos === 'function') {
        void loadTokenLogos(activeNetwork).then(
          () => {
            if (!disposed && getEffectiveNetworkName() === activeNetwork) queuePublish();
          },
          () => undefined
        );
      }
    };
    watchTokenList();

    const unsubscribeEndpoints =
      typeof subscribeEffectiveEndpoints === 'function'
        ? subscribeEffectiveEndpoints(() => {
            if (disposed) return;
            resetBackoff();
            watchTokenList();
            connect();
          })
        : undefined;

    connect();

    return () => {
      disposed = true;
      unsubscribeLogos?.();
      unsubscribeTokenList?.();
      unsubscribeEndpoints?.();
      observer.disconnect();
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      stopPending();
      const prevPort = activePort;
      activePort = null;
      if (prevPort) disconnectPort(prevPort);
    };
  }, [accountId, vaultKey, visibilityKey]);

  return null;
}

const HomeOverview: FC<HomeOverviewProps> = ({
  address,
  tokenPrices,
  displayQuotes,
  balances,
  sortedTokens,
  hiddenTokens,
  totalPriceSymbols,
  awaitingQuote,
  marketLookupHolding,
  onUnhide,
  account,
  balancesLoading,
  hiddenReady,
  visibilityKey,
  balanceAction,
  reveal,
  claimableNotes,
  fundingNotes
}) => {
  const [accountsOpen, setAccountsOpen] = useState(false);
  const { t } = useTranslation();
  // The pieces of the load-in, in order: each element marked `data-home-reveal` in this column.
  const firstPieceRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const column = firstPieceRef.current?.parentElement;
    if (!reveal || !column) return undefined;
    const pieces = Array.from(column.querySelectorAll<HTMLElement>(':scope > [data-home-reveal]'));
    // From the passcode, its dot opens into the balance card and the rest follows.
    return takeWalletOpening()?.openInto(pieces) ?? playHomeReveal(pieces);
    // Once, on the mount that took the reveal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Undefined on a network with no Miden Name deployment.
  const ownedMidenName = useOwnedMidenName(address);
  // Handed to HiddenAssets so an unhide that empties the section can still land focus somewhere.
  const assetListRef = useRef<HTMLDivElement>(null);
  const assetsHeadingId = useId();
  const numberSymbols = getNumberSymbols();
  const pricesStatus = useWalletStore(s => s.tokenPricesStatus);
  const livePricesReady = !marketLookupHolding && (!awaitingQuote || pricesStatus === 'ready');
  const usesCachedTotal = totalPriceSymbols.some(
    symbol => symbol !== undefined && displayQuotes[symbol] !== tokenPrices[symbol]
  );
  const snapshot = usesCachedTotal
    ? readBalanceSnapshot(balances, {
        accountId: address,
        network: getEffectiveNetworkName(),
        rpcUrl: getEffectiveRpcUrl()
      })
    : null;
  const now = Date.now();
  const totalReady = usesCachedTotal
    ? !balancesLoading && hiddenReady && snapshot?.capturedAt !== undefined && snapshot.capturedAt <= now
    : livePricesReady;
  return (
    <>
      <div ref={firstPieceRef} data-home-reveal="">
        <Balance>
          {(balance, change) => (
            <>
              {balance !== null && totalReady && !balancesLoading && (
                <SidebarHomePublisher accountId={account.publicKey} balances={balances} visibilityKey={visibilityKey} />
              )}
              <BalanceCard
                accountNumber={truncateAddress(address, false, 8)}
                accountId={address}
                accountName={account.name}
                accountAlias={ownedMidenName ? formatMidenName(ownedMidenName) : undefined}
                // The dash when there is no total to show: the live feed has not loaded and a cached
                // total is not ready (balances still loading, hidden tokens unread, or the rows are
                // not this account's snapshot), or tokens are held and none can be valued (Balance
                // hands null). Once any live price lands (stale-but-real via keepPreviousData
                // counts), the total shows.
                amount={
                  balance !== null && totalReady ? (
                    // Keyed by the account: a switch lands on the new account's total instead of
                    // counting from the old one's (AnimatedNumber counts only within one subject).
                    <TokenAmount
                      key={address}
                      amount={balance.toNumber()}
                      // Never more than is held, and the same figure the token rows and pages show.
                      rounding="down"
                      animated
                      grouping
                      trimTrailingZeros={false}
                      separators={{ group: numberSymbols.group, decimal: numberSymbols.decimal }}
                    />
                  ) : (
                    '—'
                  )
                }
                // Until the first balance read lands the store has no entry for this
                // address and `useAllBalances` hands back a zero placeholder, so the
                // card shows its skeleton, not a "0.00" that reads as lost funds (#844).
                state={balancesLoading ? 'loading' : 'default'}
                currency="USD"
                // The total's 24h move from the same quotes the asset rows show theirs with.
                delta={
                  change &&
                  totalReady &&
                  !awaitingQuote &&
                  Number.isFinite(change.absolute) &&
                  Number.isFinite(change.percentage)
                    ? {
                        absolute: `${change.absolute < 0 ? '-' : '+'}${formatUsdDisplay(Math.abs(change.absolute), {
                          separators: { group: numberSymbols.group, decimal: numberSymbols.decimal }
                        })}`,
                        percentage: `${change.percentage < 0 ? '-' : '+'}${Math.abs(change.percentage).toFixed(2)}%`
                      }
                    : undefined
                }
                onMore={() => setAccountsOpen(true)}
                balanceAction={balanceAction}
              />
            </>
          )}
        </Balance>
      </div>

      {/* `empty:hidden`: a piece that renders nothing must not leave a gap in the column. */}
      <div data-home-reveal="" className="empty:hidden">
        <HomeMoveActions />
      </div>
      <RedPacketsHomeStrip reveal={reveal} />
      <RewardsHomeStrip reveal={reveal} />

      {/* A deposit the user left, under the Deposit and Withdraw tiles (mock-up `.pend`). */}
      <PendingDepositHomeRow accountPublicKey={address} />
      <PerpsHomeStrip reveal={reveal} />
      <PredictionsHomeStrip reveal={reveal} />

      <AccountsDrawer open={accountsOpen} onOpenChange={setAccountsOpen} />

      <HomePrompts
        account={account}
        balances={balances}
        balancesLoading={balancesLoading}
        claimableNotes={claimableNotes}
        fundingNotes={fundingNotes}
        tokenPrices={tokenPrices}
      />

      <div data-home-reveal="" className="-mb-1.5 flex items-center justify-between pt-2">
        <span id={assetsHeadingId} className="font-heading text-2xl font-extrabold text-text-primary-token">
          {t('assets')}
        </span>
      </div>

      <div
        data-home-reveal=""
        className="flex flex-col divide-y divide-rule-default"
        data-testid="asset-list"
        role="group"
        aria-busy={balancesLoading}
        aria-labelledby={assetsHeadingId}
        // Focusable so an unhide that empties the Hidden assets section has somewhere to land.
        ref={assetListRef}
        tabIndex={-1}
      >
        {/* The hook's zero placeholder is not a balance: under the loading card it read as an empty wallet (#1123). */}
        {balancesLoading ? (
          <AssetListItemSkeleton data-testid="asset-row-skeleton" />
        ) : (
          <SidebarLogoWarmProvider value={true}>
            {sortedTokens.map(asset => (
              <AssetRow
                // Keyed by the account too, for the same reason as the total: a new account's row lands.
                key={`${address}:${asset.tokenId}`}
                asset={asset}
                tokenPrices={displayQuotes}
                liveTokenPrices={tokenPrices}
                onClick={() => navigate(`/token-detail/${asset.tokenId}`)}
              />
            ))}
          </SidebarLogoWarmProvider>
        )}
      </div>

      {!balancesLoading && (
        <HiddenAssets
          key={address}
          tokens={hiddenTokens}
          tokenPrices={displayQuotes}
          liveTokenPrices={tokenPrices}
          onUnhide={onUnhide}
          assetListRef={assetListRef}
        />
      )}
      <SidebarLogoWarmProvider value={true}>
        <HomeWatchlistStrip reveal={reveal} />
      </SidebarLogoWarmProvider>
      <WalletPostQuantumBadge account={account} />
    </>
  );
};

interface HiddenAssetsProps {
  tokens: TokenBalanceData[];
  tokenPrices: TokenPrices;
  liveTokenPrices: TokenPrices;
  onUnhide: (tokenId: string) => Promise<boolean>;
  assetListRef: RefObject<HTMLDivElement>;
}

/** The held tokens the user hid (#813), folded under the asset list: each opens its page or comes back. */
const HiddenAssets: FC<HiddenAssetsProps> = ({ tokens, tokenPrices, liveTokenPrices, onUnhide, assetListRef }) => {
  const { t } = useTranslation();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const [open, setOpen] = useState(false);
  // The last Unhide's own result (#813): the hook reports none, only what each call resolves with.
  const [unhideFailed, setUnhideFailed] = useState(false);
  // Unhides started here and not yet resolved: their optimistic empty state is not the section emptying.
  const [pendingUnhides, setPendingUnhides] = useState(0);
  const listId = useId();
  const reveal = usePreset('reveal');
  const turn = useMotion(springs.standard);
  const unhideButtons = useRef<Map<string, HTMLButtonElement>>(new Map());
  // A tapped row counts as gone, for the focus hand-off and for further taps, until its Unhide settles:
  // it stays listed until the store's optimistic entry lands.
  const inFlightUnhides = useRef<Set<string>>(new Set());

  // The section stays mounted (returning null) while `tokens` is empty, so a hidden token
  // reappearing later would otherwise come back open with a stale error: collapse and drop it now.
  // Not while an unhide of its own is pending: a failed one rolls back into the open section with its error.
  useEffect(() => {
    if (tokens.length === 0 && pendingUnhides === 0) {
      setOpen(false);
      setUnhideFailed(false);
    }
  }, [tokens.length, pendingUnhides]);

  if (tokens.length === 0) return null;

  return (
    <section data-testid="hidden-assets" className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        data-testid="hidden-assets-toggle"
        onClick={() => {
          hapticLight();
          setOpen(value => !value);
        }}
        className="flex min-h-11 w-full items-center justify-between px-1 text-left text-label text-muted focus-visible:outline-accent-primary"
      >
        {t('hiddenAssetsCount', { count: tokens.length })}
        {/* `initial={false}` mounts the chevron at rest, so it turns only in answer to a tap. */}
        <motion.span
          aria-hidden
          className="flex h-6 w-6 shrink-0 items-center justify-center"
          initial={false}
          animate={{ rotate: open ? 180 : 0 }}
          transition={turn}
        >
          <Icon name={IconName.ChevronDown} size="sm" fill="currentColor" />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="hidden-asset-list"
            id={listId}
            role="region"
            aria-label={t('hiddenAssets')}
            {...reveal}
            className="overflow-hidden"
          >
            <div className="flex flex-col divide-y divide-rule-default" data-testid="hidden-asset-list">
              {tokens.map((asset, index) => (
                <div key={asset.tokenId} className="flex items-center gap-2">
                  {/* No sparkline: beside Unhide at the popup's width it would leave the name about 25px. */}
                  <div className="min-w-0 flex-1">
                    <AssetRow
                      asset={asset}
                      tokenPrices={tokenPrices}
                      liveTokenPrices={liveTokenPrices}
                      sparkline={false}
                      onClick={() => navigate(`/token-detail/${asset.tokenId}`)}
                    />
                  </div>
                  <TextAction
                    ref={el => {
                      if (el) unhideButtons.current.set(asset.tokenId, el);
                      else unhideButtons.current.delete(asset.tokenId);
                    }}
                    className="shrink-0"
                    aria-label={t('unhideTokenLabel', {
                      name: midenTokenLabel(bridgeConfig, asset.tokenId, asset.metadata.name || asset.metadata.symbol)
                    })}
                    onClick={() => {
                      const inFlight = inFlightUnhides.current;
                      if (inFlight.has(asset.tokenId)) return;
                      // Focus moves now: this button unmounts with its row, and both targets exist at the click.
                      const neighbour =
                        tokens.slice(index + 1).find(token => !inFlight.has(token.tokenId)) ??
                        tokens
                          .slice(0, index)
                          .reverse()
                          .find(token => !inFlight.has(token.tokenId));
                      if (neighbour) unhideButtons.current.get(neighbour.tokenId)?.focus();
                      else assetListRef.current?.focus();
                      inFlight.add(asset.tokenId);
                      setPendingUnhides(count => count + 1);
                      void onUnhide(asset.tokenId)
                        .then(succeeded => {
                          setUnhideFailed(!succeeded);
                          setPendingUnhides(count => count - 1);
                        })
                        .finally(() => inFlight.delete(asset.tokenId));
                    }}
                  >
                    {t('unhide')}
                  </TextAction>
                </div>
              ))}
            </div>
            <ErrorLine data-testid="hidden-assets-error" errorId="hiddenTokensError">
              {unhideFailed ? t('hiddenTokensError') : null}
            </ErrorLine>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
};
