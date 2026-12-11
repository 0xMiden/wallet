import { useEffect, useMemo, useRef, useState } from 'react';

import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import { useMidenContext } from 'lib/miden/front';
import { onStorageChanged } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import {
  getCachedMobilePushToken,
  registerForMobilePushToken,
  subscribeMobilePushTokenRefresh
} from 'lib/mobile/native-notifications';
import { buildPerpsInfoClient } from 'lib/perps/info-client';
import { computeDistanceToLiqPct, lookupPerpsMid } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { fetchBurnerAccountSnapshot } from 'lib/perps/use-perps-exposure-bootstrap';
import { isDesktop, isExtension, isMobile } from 'lib/platform';
import { predictionsProviderKey } from 'lib/predictions/config';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import { fetchPredictionBurnerAccountSnapshot } from 'lib/predictions/use-predictions-exposure-bootstrap';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import {
  detectPerpsPlatform,
  perpsCloseOnlyAvailability,
  perpsTradeAvailability,
  resolvePredictionsAvailability
} from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig, selectPredictionsConfig } from 'lib/remote-config/values';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import {
  accountRefForPublicKey,
  decryptRemoteAlertPayload,
  hashPushTokenForState,
  isActiveAlertsDevice,
  isRemoteAlertsEligible,
  isRuleAllowedByPreferences,
  normalizeAlertsEndpoint,
  readRemoteInboxPages,
  resolveAlertsApiUrl,
  sharedAlertsApiClient,
  type RemoteInboxContinuation
} from './api-client';
import {
  ALERT_MIDEN_NOTETAG_MAX_BITS,
  ALERTS_PENDING_DEEP_LINK_KEY,
  PERPS_CAUTION_DISTANCE_PCT,
  PERPS_URGENT_DISTANCE_PCT
} from './constants';
import { tAlert } from './copy';
import {
  cacheAccountScopeRefs,
  dispatchAlertEvent,
  persistRemoteInboxPage,
  setAlertsRuntimeContext,
  settlePendingOsSnoozes,
  stageRemoteInboxItem,
  type StagedRemoteInboxItem
} from './dispatcher';
import {
  buildMarginHealthDispatch,
  evaluatePerpsPctRule,
  evaluatePerpsPriceRule,
  evaluatePredictionOddsRule,
  evaluateSpotPctRule,
  evaluateSpotPriceRule,
  isQuoteStale
} from './engine';
import { consumePendingAlertDeepLink } from './pending-deep-link';
import { spotQuoteProjection, spotRuleQuote } from './spot-quotes';
import { buildAlertScopeKey, captureDurableAlertsSnapshot, ensureAlertsStorageListener, useAlertsStore } from './store';
import type { AlertPreferences, AlertRule, PendingAlertDeepLink } from './types';

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const MAX_REMOTE_RULES_PER_PROFILE = 50;
const REMOTE_RULE_LIMIT_ERROR = `Max ${MAX_REMOTE_RULES_PER_PROFILE} rules allowed per profile`;

/** Derives a k-anonymous 14-bit Miden NoteTag prefix from an account's public key. */
export function deriveMidenNoteTagPrefix14(accountPublicKey: string): number {
  const digest = sha256(utf8ToBytes(accountPublicKey));
  return ((digest[0]! << 8) | digest[1]!) >>> 2;
}

export function buildEffectiveSyncRules(params: {
  allRules: AlertRule[];
  preferences: AlertPreferences;
  accountPublicKey: string | null;
  network: string;
  perpsBurners: Array<{ address: string }>;
  predictionsBurners: Array<{ index: number; address: string }>;
  predictionsBurnerSnapshots: Record<
    number,
    { holdings?: Array<{ outcomeId: number; shares: string; settled?: unknown }> }
  >;
  watchUpdatedAt?: number;
}): AlertRule[] {
  const {
    allRules,
    preferences,
    accountPublicKey,
    network,
    perpsBurners,
    predictionsBurners,
    predictionsBurnerSnapshots,
    watchUpdatedAt = Math.max(1, Date.now())
  } = params;
  const out = allRules
    .filter(rule => isRuleAllowedByPreferences(rule, preferences))
    .map(rule => {
      if (rule.kind !== 'spot_price_target' && rule.kind !== 'spot_pct_move_24h') return rule;
      const quote = spotQuoteProjection(rule.params, rule.network, network);
      return quote.symbol === rule.params.symbol && quote.quoteState === undefined
        ? rule
        : { ...rule, params: { ...rule.params, ...quote } };
    });
  if (!accountPublicKey || out.length >= MAX_REMOTE_RULES_PER_PROFILE) return out;
  const seenKeys = new Set<string>();
  const seenBurners = new Set<string>();
  for (const rule of out) {
    if ('burnerAddress' in rule.params && typeof rule.params.burnerAddress === 'string') {
      const lower = rule.params.burnerAddress.trim().toLowerCase();
      if (lower) seenBurners.add(lower);
      seenKeys.add(`${rule.kind}:${lower}`);
    } else if (rule.kind === 'miden_notetag_wakeup') {
      seenKeys.add('miden_notetag_wakeup');
    }
  }

  const pushWatchRule = (dedupKey: string, rule: AlertRule) => {
    if (out.length >= MAX_REMOTE_RULES_PER_PROFILE || seenKeys.has(dedupKey)) return;
    if ('burnerAddress' in rule.params && typeof rule.params.burnerAddress === 'string') {
      const lower = rule.params.burnerAddress.trim().toLowerCase();
      if (lower && !seenBurners.has(lower) && seenBurners.size >= MAX_OFF_TAB_BURNERS) return;
      if (lower) seenBurners.add(lower);
    }
    seenKeys.add(dedupKey);
    out.push({ ...rule, accountPublicKey });
  };

  const safeNet = network.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 12) || 'mainnet';

  if (preferences.burnerWatchOptIn && accountPublicKey) {
    if (preferences.categories.perps) {
      for (const burner of perpsBurners.slice(0, MAX_OFF_TAB_BURNERS)) {
        const addr = burner.address?.trim();
        if (!addr || !EVM_ADDR_RE.test(addr)) continue;
        const lower = addr.toLowerCase();
        const addrTag = bytesToHex(sha256(utf8ToBytes(lower))).slice(0, 20);
        pushWatchRule(`perps_margin_health:${lower}`, {
          id: `watch_pm_${safeNet}_${addrTag}`,
          kind: 'perps_margin_health',
          category: 'perps',
          network,
          accountPublicKey,
          status: 'active',
          params: {
            burnerAddress: addr,
            cautionDistancePct: PERPS_CAUTION_DISTANCE_PCT,
            urgentDistancePct: PERPS_URGENT_DISTANCE_PCT
          },
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: watchUpdatedAt,
          updatedAt: watchUpdatedAt
        });
        pushWatchRule(`perps_fill:${lower}`, {
          id: `watch_pf_${safeNet}_${addrTag}`,
          kind: 'perps_fill',
          category: 'perps',
          network,
          accountPublicKey,
          status: 'active',
          params: { burnerAddress: addr },
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: watchUpdatedAt,
          updatedAt: watchUpdatedAt
        });
      }
    }
    if (preferences.categories.predictions) {
      for (const burner of predictionsBurners.slice(0, MAX_OFF_TAB_BURNERS)) {
        const addr = burner.address?.trim();
        if (!addr || !EVM_ADDR_RE.test(addr)) continue;
        const lower = addr.toLowerCase();
        const addrTag = bytesToHex(sha256(utf8ToBytes(lower))).slice(0, 20);
        pushWatchRule(`prediction_fill:${lower}`, {
          id: `watch_prf_${safeNet}_${addrTag}`,
          kind: 'prediction_fill',
          category: 'predictions',
          network,
          accountPublicKey,
          status: 'active',
          params: { venue: 'hyperliquid-hip4', burnerAddress: addr },
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: watchUpdatedAt,
          updatedAt: watchUpdatedAt
        });
        const heldOutcomeIds = Array.from(
          new Set(
            (predictionsBurnerSnapshots[burner.index]?.holdings ?? [])
              .filter(h => Number.isInteger(h.outcomeId) && h.outcomeId >= 0 && Number(h.shares) > 0 && !h.settled)
              .map(h => h.outcomeId)
          )
        )
          .sort((a, b) => a - b)
          .slice(0, 50);
        pushWatchRule(`prediction_settlement:${lower}`, {
          id: `watch_prs_${safeNet}_${addrTag}`,
          kind: 'prediction_settlement',
          category: 'predictions',
          network,
          accountPublicKey,
          status: 'active',
          params: {
            venue: 'hyperliquid-hip4',
            burnerAddress: addr,
            ...(heldOutcomeIds.length > 0 ? { outcomeIds: heldOutcomeIds } : {})
          },
          cooldownSec: 60,
          triggerCount: 0,
          createdAt: watchUpdatedAt,
          updatedAt: watchUpdatedAt
        });
      }
    }
  }

  if (preferences.noteTagWakeupOptIn && preferences.categories.wallet) {
    pushWatchRule('miden_notetag_wakeup', {
      id: `watch_nt_${safeNet}`,
      kind: 'miden_notetag_wakeup',
      category: 'wallet',
      network,
      status: 'active',
      params: {
        prefix: deriveMidenNoteTagPrefix14(accountPublicKey),
        bitLength: ALERT_MIDEN_NOTETAG_MAX_BITS
      },
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: watchUpdatedAt,
      updatedAt: watchUpdatedAt
    });
  }

  return out;
}

const OFF_TAB_POLL_INTERVAL_MS = 30_000;
const REMOTE_INBOX_POLL_INTERVAL_MS = 60_000;
const REMOTE_INBOX_RESUME_MIN_GAP_MS = 5_000;
const SCOPED_REGISTRATION_RETRY_MS = 5 * 60_000;
const MAX_OFF_TAB_BURNERS = 5;

function applyRuleEvaluationOutcome(
  scope: string,
  rule: AlertRule,
  outcome: ReturnType<typeof evaluateSpotPriceRule>,
  nowMs: number,
  canDeliver?: () => boolean
): void {
  if (canDeliver?.() === false) return;
  const status = outcome.nextStatus !== rule.status ? outcome.nextStatus : undefined;
  const patch = { ...(status ? { status } : {}), updatedAt: nowMs };
  if (!outcome.dispatch) {
    const store = useAlertsStore.getState();
    if (status || outcome.nextArmed !== store.isRuleArmed(rule.id)) {
      store.applyRuleOutcome(scope, rule, patch, outcome.nextArmed);
    }
    return;
  }

  void dispatchAlertEvent(
    { ...outcome.dispatch, ruleArmRev: rule.armRevision },
    { nowMs, canDeliver, ruleOutcome: { observed: rule, nextStatus: status, nextArmed: outcome.nextArmed } }
  ).catch(() => undefined);
}

export function evaluateActiveSpotRules(scope: string, spotUpdatedAtMs: number, nowMs = Date.now()): void {
  const store = useAlertsStore.getState();
  const rules = store.rulesByScope[scope];
  if (!rules || rules.length === 0 || !store.preferences.enabled || !store.preferences.categories.prices) return;

  const { tokenPrices, tokenPricesStatus } = useWalletStore.getState();
  if (tokenPricesStatus !== 'ready') return;

  for (const rule of rules) {
    if (rule.kind === 'spot_price_target') {
      const quote = spotRuleQuote(tokenPrices, rule.params);
      const outcome = evaluateSpotPriceRule(
        rule,
        quote ? { price: quote.price, updatedAtMs: spotUpdatedAtMs } : undefined,
        store.isRuleArmed(rule.id),
        nowMs
      );
      applyRuleEvaluationOutcome(scope, rule, outcome, nowMs);
    } else if (rule.kind === 'spot_pct_move_24h') {
      const quote = spotRuleQuote(tokenPrices, rule.params);
      const outcome = evaluateSpotPctRule(
        rule,
        quote
          ? { price: quote.price, percentageChange24h: quote.percentageChange24h, updatedAtMs: spotUpdatedAtMs }
          : undefined,
        nowMs
      );
      applyRuleEvaluationOutcome(scope, rule, outcome, nowMs);
    }
  }
}

export function evaluateActivePerpsMarketRules(
  scope: string,
  nowMs = Date.now(),
  marketContexts?: PerpsMarket[] | null,
  canDeliver?: () => boolean
): void {
  const store = useAlertsStore.getState();
  const rules = store.rulesByScope[scope];
  if (!rules || rules.length === 0 || !store.preferences.enabled || !store.preferences.categories.perps) return;

  const config = selectPerpsConfig(getBridgeConfigSnapshot());
  if (!config) return;
  const { mids, markets, marketsApiUrl, midsSource, lastMidUpdateAt, feedStale, wsStatus } = usePerpsStore.getState();
  const liveMarkets = marketsApiUrl === config.apiUrl ? markets : [];
  const liveMids = midsSource?.apiUrl === config.apiUrl && midsSource.wsUrl === config.wsBaseUrl;
  const observedAt = marketContexts ? nowMs : liveMids ? lastMidUpdateAt : null;
  if ((!marketContexts && feedStale) || observedAt === null) return;

  for (const rule of rules) {
    if (rule.kind === 'perps_price_target') {
      const basis = rule.params.priceBasis;
      if (basis !== undefined && basis !== 'mark' && basis !== 'mid' && basis !== 'oracle') continue;
      const usesContext = basis === 'mark' || basis === 'oracle';
      if (usesContext !== Boolean(marketContexts)) continue;
      const upper = rule.params.coin.toUpperCase();
      const market = (marketContexts ?? liveMarkets).find(item => item.coin.toUpperCase() === upper);
      const rawPx = usesContext
        ? market?.[basis === 'oracle' ? 'oraclePx' : 'markPx']
        : (lookupPerpsMid(mids, market?.coin, rule.params.coin) ?? (basis === undefined ? market?.markPx : undefined));
      const numericPx = rawPx !== undefined ? Number(rawPx) : NaN;
      const outcome = evaluatePerpsPriceRule(
        rule,
        Number.isFinite(numericPx) && numericPx > 0 ? numericPx : undefined,
        observedAt,
        store.isRuleArmed(rule.id),
        nowMs
      );
      applyRuleEvaluationOutcome(scope, rule, outcome, nowMs, canDeliver);
    } else if (
      rule.kind === 'perps_pct_move_24h' &&
      (marketContexts === undefined || (marketContexts && wsStatus === 'disconnected' && !feedStale))
    ) {
      const upper = rule.params.coin.toUpperCase();
      const market = (marketContexts ?? liveMarkets).find(item => item.coin.toUpperCase() === upper);
      const rawPx = marketContexts
        ? (market?.midPx ?? market?.markPx)
        : (lookupPerpsMid(mids, market?.coin, rule.params.coin) ?? market?.markPx);
      const price = rawPx !== undefined ? Number(rawPx) : NaN;
      const prevDayPx = market?.prevDayPx !== undefined ? Number(market.prevDayPx) : NaN;
      const pct24h =
        Number.isFinite(price) && Number.isFinite(prevDayPx) && prevDayPx > 0
          ? ((price - prevDayPx) / prevDayPx) * 100
          : undefined;
      const outcome = evaluatePerpsPctRule(
        rule,
        Number.isFinite(price) && price > 0 ? price : undefined,
        pct24h,
        observedAt,
        nowMs
      );
      applyRuleEvaluationOutcome(scope, rule, outcome, nowMs, canDeliver);
    }
  }
}

export function evaluateActivePredictionMarketRules(
  scope: string,
  nowMs = Date.now(),
  canDeliver?: () => boolean
): void {
  const store = useAlertsStore.getState();
  const rules = store.rulesByScope[scope];
  if (!rules || rules.length === 0 || !store.preferences.enabled || !store.preferences.categories.predictions) return;

  const config = selectPredictionsConfig(getBridgeConfigSnapshot());
  const { markets, marketsApiUrl, lastMarketSnapshotAt } = usePredictionsStore.getState();
  if (
    !config ||
    marketsApiUrl !== config.apiUrl ||
    lastMarketSnapshotAt === null ||
    isQuoteStale(lastMarketSnapshotAt, nowMs)
  ) {
    return;
  }

  for (const rule of rules) {
    if (rule.kind !== 'prediction_odds_target') continue;
    const market = markets.find(item => item.outcomeId === rule.params.outcomeId);
    if (market?.settled) continue;
    const observed = market?.observedYesProbability;
    const yesProbPct = typeof observed === 'number' && observed >= 0 && observed <= 1 ? observed * 100 : undefined;
    const outcome = evaluatePredictionOddsRule(
      rule,
      yesProbPct,
      lastMarketSnapshotAt,
      store.isRuleArmed(rule.id),
      nowMs
    );
    applyRuleEvaluationOutcome(scope, rule, outcome, nowMs, canDeliver);
  }
}

function isCurrentMarketAlertScope(accountPublicKey: string | null, network: string): boolean {
  const wallet = useWalletStore.getState();
  return (
    wallet.status === WalletStatus.Ready &&
    (wallet.currentAccount?.publicKey ?? null) === accountPublicKey &&
    getEffectiveNetworkName() === network
  );
}

function currentPredictionsProviderKey(): string | null {
  return predictionsProviderKey(selectPredictionsConfig(getBridgeConfigSnapshot()));
}

function getIncompleteWatchCategories(
  preferences: AlertPreferences,
  perpsReady: boolean,
  predictionsReady: boolean
): ('perps' | 'predictions')[] {
  const incomplete: ('perps' | 'predictions')[] = [];
  if (!preferences.burnerWatchOptIn) return incomplete;
  if (preferences.categories.perps && !perpsReady) incomplete.push('perps');
  if (preferences.categories.predictions && !predictionsReady) incomplete.push('predictions');
  return incomplete;
}

function stableRulesSignature(rules: AlertRule[], incompleteWatchCategories: readonly string[]): string {
  return JSON.stringify([
    incompleteWatchCategories,
    rules.map(r => ({
      id: r.id,
      kind: r.kind,
      category: r.category,
      network: r.network,
      accountPublicKey: r.accountPublicKey,
      status: r.status,
      params: r.params,
      cooldownSec: r.cooldownSec,
      expiresAt: r.expiresAt ?? null,
      snoozedUntilMs: r.snoozedUntilMs ?? null,
      reactivatedAt: r.reactivatedAt ?? null,
      clientRevision: r.clientRevision ?? null,
      armRevision: r.armRevision ?? null
    }))
  ]);
}

function isKnownWatchScope(
  state: { hydratedAccountPublicKey: string | null; hydratedApiUrl: string | null; burnerLoadError: unknown },
  accountPublicKey: string | null,
  apiUrl: string | undefined
): boolean {
  return Boolean(
    accountPublicKey &&
    apiUrl &&
    !state.burnerLoadError &&
    state.hydratedAccountPublicKey === accountPublicKey &&
    state.hydratedApiUrl === apiUrl
  );
}

/**
 * Wallet-wide alerts runtime coordinator:
 * - Hydrates local persisted rules/inbox/dedup state and clears session on vault lock.
 * - Consumes one pending alert deep-link on an already-Ready startup. Unlock owns Locked-to-Ready navigation.
 * - Evaluates Spot (with real quote observation timestamps), Perps, and Predictions rules off-tab.
 * - Enforces triple-gate remote push sync across all scopes + E2EE inbox hydration + opt-out cleanup.
 */
function sameAlertsEndpoint(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  try {
    return normalizeAlertsEndpoint(left) === normalizeAlertsEndpoint(right);
  } catch {
    return false;
  }
}

/**
 * Wallet-wide alerts runtime coordinator:
 * - Hydrates local persisted rules/inbox/dedup state and clears session on vault lock.
 * - Consumes one pending alert deep-link on an already-Ready startup. Unlock owns Locked-to-Ready navigation.
 * - Evaluates Spot (with real quote observation timestamps), Perps, and Predictions rules off-tab.
 * - Enforces triple-gate remote push sync across all scopes + E2EE inbox hydration + opt-out cleanup.
 */
export function useAlertsCoordinator(): void {
  const { ready } = useMidenContext();
  const walletStatus = useWalletStore(s => s.status);
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const tokenPricesStatus = useWalletStore(s => s.tokenPricesStatus);

  const snapshot = useBridgeConfigSnapshot();
  const perpsApiUrl = selectPerpsConfig(snapshot)?.apiUrl;
  const predictionsApiUrl = selectPredictionsConfig(snapshot)?.apiUrl;

  const perpsMids = usePerpsStore(s => s.mids);
  const perpsMarkets = usePerpsStore(s => s.markets);
  const perpsMarketsApiUrl = usePerpsStore(s => s.marketsApiUrl);
  const perpsMidsSource = usePerpsStore(s => s.midsSource);
  const perpsLastMidUpdateAt = usePerpsStore(s => s.lastMidUpdateAt);
  const perpsHasExposure = usePerpsStore(s => s.hasAnyExposure);
  const perpsWsStatus = usePerpsStore(s => s.wsStatus);
  const perpsBurners = usePerpsStore(s => s.burners);
  const perpsBurnersKnown = usePerpsStore(s => s.loaded && isKnownWatchScope(s, accountPublicKey, perpsApiUrl));

  const predictionsMarkets = usePredictionsStore(s => s.markets);
  const predictionsMarketsApiUrl = usePredictionsStore(s => s.marketsApiUrl);
  const predictionsLastMarketSnapshotAt = usePredictionsStore(s => s.lastMarketSnapshotAt);
  const predictionsHasExposure = usePredictionsStore(s => s.hasAnyExposure);
  const predictionsWsStatus = usePredictionsStore(s => s.wsStatus);
  const predictionsBurners = usePredictionsStore(s => s.burners);
  const predictionsBurnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const predictionsBurnersKnown = usePredictionsStore(
    s => s.exposureHydrated && isKnownWatchScope(s, accountPublicKey, predictionsApiUrl)
  );

  const hydrated = useAlertsStore(s => s.hydrated);
  const preferences = useAlertsStore(s => s.preferences);
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const retiredDevices = useAlertsStore(s => s.remoteSyncState.retiredDevices);
  const [mobilePushToken, setMobilePushToken] = useState<string | null>(() => getCachedMobilePushToken());

  const network = getEffectiveNetworkName();
  const scope = useMemo(() => buildAlertScopeKey(accountPublicKey, network), [accountPublicKey, network]);
  const allRules = useMemo(() => Object.values(rulesByScope).flat(), [rulesByScope]);
  const effectiveSyncRules = useMemo(
    () =>
      buildEffectiveSyncRules({
        allRules,
        preferences,
        accountPublicKey,
        network,
        perpsBurners: perpsBurnersKnown ? perpsBurners : [],
        predictionsBurners: predictionsBurnersKnown ? predictionsBurners : [],
        predictionsBurnerSnapshots
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- quote mappings come from the live registry and price feed
    [
      accountPublicKey,
      allRules,
      network,
      perpsBurners,
      perpsBurnersKnown,
      predictionsBurnerSnapshots,
      predictionsBurners,
      predictionsBurnersKnown,
      preferences,
      snapshot,
      tokenPrices
    ]
  );
  const currentRules = useMemo(() => rulesByScope[scope] ?? [], [rulesByScope, scope]);
  const rulesSignature = useMemo(
    () =>
      stableRulesSignature(
        effectiveSyncRules,
        getIncompleteWatchCategories(preferences, perpsBurnersKnown, predictionsBurnersKnown)
      ),
    [effectiveSyncRules, preferences, perpsBurnersKnown, predictionsBurnersKnown]
  );
  const remotePreferencesSignature = JSON.stringify({ ...preferences, focusMuteUntilMs: null });
  const hasActivePerpsRules = useMemo(
    () => currentRules.some(r => r.category === 'perps' && r.status === 'active'),
    [currentRules]
  );
  const hasActivePerpsPctRules = currentRules.some(
    rule => rule.kind === 'perps_pct_move_24h' && rule.status === 'active'
  );
  const hasActivePerpsContextRules = currentRules.some(
    rule =>
      rule.kind === 'perps_price_target' &&
      rule.status === 'active' &&
      (rule.params.priceBasis === 'mark' || rule.params.priceBasis === 'oracle')
  );
  const hasActivePredictionsRules = useMemo(
    () => currentRules.some(r => r.category === 'predictions' && r.status === 'active'),
    [currentRules]
  );

  const prevRuleSigRef = useRef<string>('');
  const pausedRulesRef = useRef<{ binding: string; revisions: Map<string, number> }>();
  const remoteLifecycleChainRef = useRef<Promise<void>>(Promise.resolve());
  const scopeRegistrationAttemptAtRef = useRef<number>();
  const inboxContinuationRef = useRef<{ binding: string; continuation: RemoteInboxContinuation } | undefined>(
    undefined
  );
  const spotPricesObservedAtRef = useRef<number>(Date.now());
  const latestPreferencesRef = useRef(preferences);
  latestPreferencesRef.current = preferences;
  const isLocked = !ready || walletStatus !== WalletStatus.Ready;
  const extensionFullpage = isExtension() && window.location.pathname.endsWith('/fullpage.html');

  useEffect(() => {
    ensureAlertsStorageListener();
    if (!hydrated) {
      void useAlertsStore.getState().hydrate();
    }
  }, [hydrated]);

  useEffect(() => {
    return subscribeMobilePushTokenRefresh(token => {
      setMobilePushToken(token);
    });
  }, []);

  useEffect(() => {
    setAlertsRuntimeContext({
      accountPublicKey,
      network,
      locked: isLocked
    });
    if (isLocked || !accountPublicKey) {
      prevRuleSigRef.current = '';
    }
    if (isLocked) {
      sharedAlertsApiClient.clearSession();
    }
  }, [accountPublicKey, network, isLocked]);

  // Unlock owns Locked-to-Ready transitions. An extension fullpage already has
  // its destination in the URL, so it only settles a matching handoff below.
  const sawLockedRef = useRef(walletStatus === WalletStatus.Locked);
  useEffect(() => {
    if (walletStatus === WalletStatus.Locked) {
      sawLockedRef.current = true;
      return;
    }
    if (isLocked || !hydrated || sawLockedRef.current || extensionFullpage) return;
    void consumePendingAlertDeepLink()
      .then(pending => {
        if (pending && pending.route && pending.route !== '/') {
          if (pending.accountPublicKey && accountPublicKey && pending.accountPublicKey !== accountPublicKey) {
            useAlertsStore.getState().setPendingMismatchAccount(pending.accountPublicKey);
          }
          if (!isExtension() || window.location.hash !== `#${pending.route}`) navigate(pending.route);
        }
      })
      .catch(() => {});
  }, [hydrated, isLocked, accountPublicKey, walletStatus, extensionFullpage]);

  useEffect(() => {
    if (isLocked || !hydrated || !extensionFullpage || sawLockedRef.current) return;
    const settleDirectLink = () => {
      const hash = window.location.hash;
      const route = hash.slice(1);
      if (!route.startsWith('/')) return;
      void consumePendingAlertDeepLink(
        Date.now(),
        pending =>
          pending.route === route &&
          window.location.hash === hash &&
          !sawLockedRef.current &&
          useWalletStore.getState().status === WalletStatus.Ready
      )
        .then(pending => {
          const account = useWalletStore.getState().currentAccount?.publicKey;
          if (pending?.accountPublicKey && account && pending.accountPublicKey !== account) {
            useAlertsStore.getState().setPendingMismatchAccount(pending.accountPublicKey);
          }
        })
        .catch(() => {});
    };

    window.addEventListener('hashchange', settleDirectLink);
    const stop = onStorageChanged<PendingAlertDeepLink | undefined>(ALERTS_PENDING_DEEP_LINK_KEY, pending => {
      if (pending) settleDirectLink();
    });
    settleDirectLink();
    return () => {
      window.removeEventListener('hashchange', settleDirectLink);
      stop();
    };
  }, [extensionFullpage, hydrated, isLocked]);

  useEffect(() => {
    if (isLocked || !hydrated || !isExtension() || !window.location.pathname.endsWith('/fullpage.html')) return;
    const settleDirectLink = () => {
      const route = window.location.hash.slice(1);
      if (!route.startsWith('/')) return;
      void consumePendingAlertDeepLink(
        Date.now(),
        pending =>
          pending.route === route &&
          window.location.hash === `#${route}` &&
          useWalletStore.getState().status === WalletStatus.Ready
      )
        .then(pending => {
          const account = useWalletStore.getState().currentAccount?.publicKey;
          if (pending?.accountPublicKey && account && pending.accountPublicKey !== account) {
            useAlertsStore.getState().setPendingMismatchAccount(pending.accountPublicKey);
          }
        })
        .catch(() => {});
    };

    window.addEventListener('hashchange', settleDirectLink);
    const stop = onStorageChanged<PendingAlertDeepLink | undefined>(ALERTS_PENDING_DEEP_LINK_KEY, pending => {
      if (pending && window.location.hash === `#${pending.route}`) settleDirectLink();
    });
    return () => {
      window.removeEventListener('hashchange', settleDirectLink);
      stop();
    };
  }, [hydrated, isLocked]);

  useEffect(() => {
    spotPricesObservedAtRef.current = Date.now();
  }, [tokenPrices]);

  useEffect(() => {
    if (!hydrated || isLocked || tokenPricesStatus !== 'ready') return;
    evaluateActiveSpotRules(scope, spotPricesObservedAtRef.current);
  }, [hydrated, isLocked, tokenPricesStatus, tokenPrices, scope, snapshot]);

  useEffect(() => {
    if (!hydrated || isLocked || perpsLastMidUpdateAt === null) return;
    const provider = selectPerpsConfig(getBridgeConfigSnapshot());
    // Off-tab percentage rules use a current and previous-day price from the same response.
    evaluateActivePerpsMarketRules(scope, undefined, perpsWsStatus === 'disconnected' ? null : undefined, () => {
      const current = selectPerpsConfig(getBridgeConfigSnapshot());
      return (
        current?.apiUrl === provider?.apiUrl &&
        current?.wsBaseUrl === provider?.wsBaseUrl &&
        isCurrentMarketAlertScope(accountPublicKey, network)
      );
    });
  }, [
    hydrated,
    isLocked,
    perpsMids,
    perpsMarkets,
    perpsMarketsApiUrl,
    perpsMidsSource,
    perpsLastMidUpdateAt,
    perpsWsStatus,
    scope,
    snapshot,
    accountPublicKey,
    network
  ]);

  useEffect(() => {
    if (!hydrated || isLocked || predictionsLastMarketSnapshotAt === null) return;
    const provider = currentPredictionsProviderKey();
    evaluateActivePredictionMarketRules(
      scope,
      undefined,
      () => currentPredictionsProviderKey() === provider && isCurrentMarketAlertScope(accountPublicKey, network)
    );
  }, [
    hydrated,
    isLocked,
    predictionsMarkets,
    predictionsMarketsApiUrl,
    predictionsLastMarketSnapshotAt,
    scope,
    snapshot,
    accountPublicKey,
    network
  ]);

  // The allMids stream has no mark or oracle quote, so active rules for those bases also need a fresh context on-tab.
  useEffect(() => {
    if (!hydrated || isLocked || !preferences.enabled || !preferences.categories.perps) return;
    if (!perpsHasExposure && !hasActivePerpsRules) return;
    const pollOffTab = perpsWsStatus === 'disconnected';
    if (!hasActivePerpsContextRules && (!pollOffTab || usePerpsStore.getState().feedStale)) return;

    const perpsConfig = selectPerpsConfig(snapshot);
    if (!perpsConfig) return;
    const tradeAvail = perpsTradeAvailability(snapshot);
    const closeOnlyAvail = perpsCloseOnlyAvailability(snapshot, perpsHasExposure);
    if (tradeAvail.state !== 'available' && closeOnlyAvail.state !== 'available') return;

    const infoClient = buildPerpsInfoClient({ apiUrl: perpsConfig.apiUrl });
    let cancelled = false;
    let inFlight = false;
    const canDeliver = () => {
      const current = selectPerpsConfig(getBridgeConfigSnapshot());
      return (
        current !== null &&
        current.apiUrl === perpsConfig.apiUrl &&
        current.wsBaseUrl === perpsConfig.wsBaseUrl &&
        isCurrentMarketAlertScope(accountPublicKey, network)
      );
    };
    const isCurrentPoll = () => !cancelled && usePerpsStore.getState().wsStatus === perpsWsStatus && canDeliver();
    const isCurrentOffTabPoll = () => pollOffTab && !usePerpsStore.getState().feedStale && isCurrentPoll();

    const pollOnce = async () => {
      if (inFlight || !isCurrentPoll()) return;
      const fetchMids = isCurrentOffTabPoll();
      const fetchContexts = hasActivePerpsContextRules || (fetchMids && hasActivePerpsPctRules);
      if (!fetchMids && !fetchContexts) return;
      inFlight = true;
      try {
        const [mids, contexts] = await Promise.all([
          fetchMids ? infoClient.fetchAllMids().catch(() => null) : null,
          fetchContexts ? infoClient.fetchMetaAndAssetCtxs().catch(() => null) : null
        ]);
        if (!isCurrentPoll()) return;
        if (contexts) evaluateActivePerpsMarketRules(scope, Date.now(), contexts.markets, canDeliver);
        if (!mids || !isCurrentOffTabPoll()) return;
        const perpsStore = usePerpsStore.getState();
        perpsStore.applyMids(mids, { apiUrl: perpsConfig.apiUrl, wsUrl: perpsConfig.wsBaseUrl });
        if (perpsHasExposure && perpsStore.burners.length > 0) {
          for (const burner of perpsStore.burners.slice(0, MAX_OFF_TAB_BURNERS)) {
            if (!isCurrentOffTabPoll()) break;
            const snapRes = await fetchBurnerAccountSnapshot(
              infoClient,
              burner,
              perpsStore.burnerSnapshots[burner.index]
            );
            if (!isCurrentOffTabPoll()) break;
            if (!snapRes.snapshot) continue;
            perpsStore.applyBurnerSnapshot(snapRes.snapshot);
            const clearinghouse = snapRes.snapshot.clearinghouse;
            if (!clearinghouse) continue;
            for (const entry of clearinghouse.assetPositions) {
              const pos = entry.position;
              const szi = Number(pos.szi);
              const markPx = lookupPerpsMid(mids, pos.coin) ?? pos.entryPx;
              if (!Number.isFinite(szi) || szi === 0 || !markPx) continue;
              const distancePct = computeDistanceToLiqPct(markPx, pos.liquidationPx, szi >= 0);
              if (distancePct === null || distancePct >= PERPS_CAUTION_DISTANCE_PCT) continue;
              const urgent = distancePct < PERPS_URGENT_DISTANCE_PCT;
              if (!isCurrentOffTabPoll()) break;
              void dispatchAlertEvent(
                buildMarginHealthDispatch({
                  coin: pos.coin,
                  distancePct,
                  urgent,
                  accountPublicKey: accountPublicKey ?? undefined,
                  network,
                  burnerAddress: burner.address
                }),
                { canDeliver }
              );
            }
          }
        }
      } catch {
        // Non-fatal off-tab background poll failure
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => {
      void pollOnce();
    }, OFF_TAB_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    hydrated,
    isLocked,
    accountPublicKey,
    network,
    scope,
    preferences.enabled,
    preferences.categories.perps,
    perpsHasExposure,
    hasActivePerpsRules,
    hasActivePerpsPctRules,
    hasActivePerpsContextRules,
    perpsWsStatus,
    snapshot
  ]);

  // Gated off-tab Predictions poll: ZERO network traffic unless feature/geo eligible AND user has exposure or active rules
  useEffect(() => {
    if (!hydrated || isLocked || !preferences.enabled || !preferences.categories.predictions) return;
    if (!predictionsHasExposure && !hasActivePredictionsRules) return;
    if (predictionsWsStatus === 'connected') return;

    const predConfig = selectPredictionsConfig(snapshot);
    if (!predConfig) return;
    const predAvail = resolvePredictionsAvailability(snapshot, {
      hasAnyExposure: predictionsHasExposure,
      exposureChecking: false
    });
    if (!predAvail.canOpenPredictions) return;

    const client = createPredictionVenueClient(predConfig.venue ?? 'hyperliquid-hip4', {
      apiUrl: predConfig.apiUrl,
      wsUrl: predConfig.wsBaseUrl,
      signer: buildWalletPredictionsSigner()
    });
    let cancelled = false;
    let inFlight = false;
    const provider = predictionsProviderKey(predConfig);
    const canDeliver = () =>
      currentPredictionsProviderKey() === provider && isCurrentMarketAlertScope(accountPublicKey, network);
    const isCurrentScope = () => !cancelled && usePredictionsStore.getState().wsStatus !== 'connected' && canDeliver();

    const pollOnce = async () => {
      if (inFlight || !isCurrentScope()) return;
      inFlight = true;
      try {
        const marketSnap = await client.fetchMarkets();
        if (!isCurrentScope()) return;
        usePredictionsStore.getState().applyMarkets(marketSnap.outcomes, marketSnap.groups, predConfig.apiUrl);
        const predStore = usePredictionsStore.getState();
        if (predictionsHasExposure && predStore.burners.length > 0) {
          for (const burner of predStore.burners.slice(0, MAX_OFF_TAB_BURNERS)) {
            if (!isCurrentScope()) break;
            const snapRes = await fetchPredictionBurnerAccountSnapshot(
              client,
              burner,
              predStore.markets,
              predStore.burnerSnapshots[burner.index]
            );
            if (!isCurrentScope()) break;
            if (!snapRes.snapshot) continue;
            predStore.applyBurnerSnapshot(snapRes.snapshot);
            for (const holding of snapRes.snapshot.holdings) {
              const settled = holding.settled ?? predStore.settledOutcomes[holding.outcomeId];
              const shares = Number(holding.shares);
              if (!settled || !Number.isFinite(shares) || shares <= 0) continue;
              if (!accountPublicKey || !isCurrentScope()) break;
              const route = `/predictions/event/${holding.outcomeId}`;
              const settlementKey = `predictions_settled:${accountPublicKey}:${network}:${holding.outcomeId}`;
              void dispatchAlertEvent(
                {
                  entityKey: settlementKey,
                  dedupKey: settlementKey,
                  kind: 'prediction_settled',
                  category: 'predictions',
                  severity: 'normal',
                  accountPublicKey,
                  network,
                  redactedTitle: tAlert('alertsEngineSettledRedactedTitle', 'Prediction market settled'),
                  redactedBody: tAlert('alertsEngineSettledRedactedBody', 'Open Bread to check your settled outcome.'),
                  detailedTitle: tAlert('alertsEngineSettledDetailedTitle', `Outcome #${holding.outcomeId} settled`, {
                    id: holding.outcomeId
                  }),
                  detailedBody: tAlert('alertsEngineSettledDetailedBody', 'Tap to review settlement status.'),
                  route,
                  primaryAction: {
                    id: 'claim',
                    labelKey: 'alertsActionViewMarket',
                    fallbackLabel: 'View Market',
                    route
                  },
                  cooldownMs: 365 * 24 * 60 * 60 * 1000,
                  isPublicMarketAlert: false
                },
                { canDeliver }
              );
            }
          }
        }
      } catch {
        // Non-fatal off-tab background poll failure
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => {
      void pollOnce();
    }, OFF_TAB_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (typeof client.dispose === 'function') client.dispose();
      else client.getWsConnection().reset();
    };
  }, [
    hydrated,
    isLocked,
    accountPublicKey,
    network,
    preferences.enabled,
    preferences.categories.predictions,
    predictionsHasExposure,
    hasActivePredictionsRules,
    predictionsWsStatus,
    snapshot
  ]);

  useEffect(() => {
    if (!hydrated || isLocked || !accountPublicKey || !retiredDevices?.length) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1_000;
    const stillCurrent = () => {
      const wallet = useWalletStore.getState();
      return (
        !cancelled &&
        wallet.status === WalletStatus.Ready &&
        wallet.currentAccount?.publicKey === accountPublicKey &&
        getEffectiveNetworkName() === network
      );
    };
    const retryRetirements = async () => {
      if (!stillCurrent()) return;
      const state = useAlertsStore.getState().remoteSyncState;
      const pending = state.retiredDevices?.filter(record => !isActiveAlertsDevice(state, record)) ?? [];
      await Promise.all(
        pending.map(record =>
          sharedAlertsApiClient
            .unregisterDevice(
              undefined,
              record.deviceId,
              detectPerpsPlatform(),
              undefined,
              stillCurrent,
              record.endpoint,
              record
            )
            .catch(() => false)
        )
      );
      if (!stillCurrent()) return;
      const current = useAlertsStore.getState().remoteSyncState;
      if (current.retiredDevices?.some(record => !isActiveAlertsDevice(current, record))) {
        timer = setTimeout(() => void retryRetirements(), delay);
        delay = Math.min(delay * 2, 60_000);
      }
    };
    void retryRetirements();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [accountPublicKey, hydrated, isLocked, network, retiredDevices]);

  // Triple-gate remote push sync across all scopes + Vault E2EE inbox fetch + opt-out unregister
  useEffect(() => {
    if (!hydrated || isLocked || !accountPublicKey) {
      inboxContinuationRef.current = undefined;
      return;
    }
    const platform = detectPerpsPlatform();
    const currentPreferences = latestPreferencesRef.current;
    const context = { remoteConfig: snapshot, preferences: currentPreferences, platform };
    const eligible = isRemoteAlertsEligible(context);
    if (!eligible) inboxContinuationRef.current = undefined;
    const isCurrentWalletScope = () => {
      const wallet = useWalletStore.getState();
      return (
        wallet.status === WalletStatus.Ready &&
        wallet.currentAccount?.publicKey === accountPublicKey &&
        getEffectiveNetworkName() === network
      );
    };

    if (!eligible) {
      prevRuleSigRef.current = '';
      let optOutCancelled = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let retryDelay = 1_000;
      let removingDeviceId: string | undefined;
      const stillOptedOut = () =>
        !optOutCancelled &&
        isCurrentWalletScope() &&
        !isRemoteAlertsEligible({
          ...context,
          remoteConfig: getBridgeConfigSnapshot(),
          preferences: useAlertsStore.getState().preferences
        });
      const removeRegistration = () => {
        const optOutTask = remoteLifecycleChainRef.current.then(async () => {
          if (!stillOptedOut() || snapshot.status !== 'ready') return;
          const store = useAlertsStore.getState();
          const { deviceId, pendingUnregisterDeviceId, profileRegistered, registeredEndpoint, registrationId } =
            store.remoteSyncState;
          const targetDeviceId = pendingUnregisterDeviceId ?? (profileRegistered ? deviceId : undefined);
          // An unbound legacy registration has no host to delete. Do not send that DELETE to the current host.
          if (!targetDeviceId || targetDeviceId !== deviceId || !registeredEndpoint) return;
          const stillOwner = (current = useAlertsStore.getState().remoteSyncState) =>
            current.deviceId === targetDeviceId &&
            current.registrationId === registrationId &&
            current.registeredEndpoint === registeredEndpoint;
          removingDeviceId = targetDeviceId;
          if (!pendingUnregisterDeviceId) {
            store.setRemoteSyncState({ pendingUnregisterDeviceId: targetDeviceId });
          }

          const unregistered = await sharedAlertsApiClient
            .unregisterDevice(
              snapshot,
              targetDeviceId,
              platform,
              undefined,
              () => stillOptedOut() && stillOwner(),
              registeredEndpoint
            )
            .catch(() => false);
          if (!unregistered) {
            if (stillOptedOut()) {
              retryTimer = setTimeout(removeRegistration, retryDelay);
              retryDelay = Math.min(retryDelay * 2, 60_000);
            }
            return;
          }

          if (stillOwner()) {
            prevRuleSigRef.current = '';
            sharedAlertsApiClient.clearSession();
            store.setRemoteSyncState(current =>
              stillOwner(current)
                ? {
                    profileRegistered: false,
                    pendingUnregisterDeviceId: undefined,
                    deviceId: undefined,
                    registrationId: undefined,
                    pushTokenHash: undefined,
                    lastSyncedPrivacyMode: undefined,
                    lastSyncedQuietHoursJson: undefined,
                    lastSyncedCategoriesJson: undefined
                  }
                : undefined
            );
          }
        });
        remoteLifecycleChainRef.current = optOutTask
          .catch(() => undefined)
          .finally(() => {
            removingDeviceId = undefined;
          });
      };
      const unsubscribePendingCleanup = useAlertsStore.subscribe(
        state => state.remoteSyncState.pendingUnregisterDeviceId,
        pendingDeviceId => {
          if (pendingDeviceId && pendingDeviceId !== removingDeviceId) {
            clearTimeout(retryTimer);
            removeRegistration();
          }
        }
      );
      removeRegistration();
      return () => {
        optOutCancelled = true;
        unsubscribePendingCleanup();
        clearTimeout(retryTimer);
      };
    }

    const liveEndpoint = resolveAlertsApiUrl(snapshot, platform);
    let cancelled = false;
    let inFlight = false;
    let lastSyncAttemptAt = 0;
    const liveContext = {
      ...context,
      isCurrentWalletScope,
      resolveCurrentRemoteConfig: getBridgeConfigSnapshot,
      resolveCurrentPreferences: () => useAlertsStore.getState().preferences
    };
    const allowsRequest = () =>
      !cancelled &&
      isCurrentWalletScope() &&
      sameAlertsEndpoint(resolveAlertsApiUrl(getBridgeConfigSnapshot(), platform), liveEndpoint) &&
      isRemoteAlertsEligible({ ...liveContext, preferences: liveContext.resolveCurrentPreferences() });
    const allowsInbox = () => {
      const current = useAlertsStore.getState().remoteSyncState;
      return (
        allowsRequest() &&
        current.profileRegistered &&
        Boolean(current.deviceId) &&
        sameAlertsEndpoint(current.registeredEndpoint, liveEndpoint) &&
        current.registeredAccountPublicKey === accountPublicKey
      );
    };
    const quietJson = JSON.stringify(currentPreferences.quietHours);
    const categoryJson = JSON.stringify(currentPreferences.categories);
    const syncRemote = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      lastSyncAttemptAt = Date.now();
      const op = remoteLifecycleChainRef.current.then(async () => {
        if (!allowsRequest()) return;
        try {
          let effectiveToken: string | undefined;
          if (isMobile()) {
            const cached = mobilePushToken ?? getCachedMobilePushToken();
            if (cached) {
              effectiveToken = cached;
            } else {
              const reg = await registerForMobilePushToken().catch(() => null);
              effectiveToken = reg?.token?.trim() || undefined;
            }
            if (!allowsRequest()) return;
          }
          const tokenHash = effectiveToken ? hashPushTokenForState(platform, effectiveToken) : undefined;
          const previous = useAlertsStore.getState().remoteSyncState;
          const lastScopeAttempt = scopeRegistrationAttemptAtRef.current ?? previous.lastSyncAt;
          const recheckScope =
            network !== 'devnet' &&
            !previous.registeredScopeConfirmed &&
            lastScopeAttempt !== undefined &&
            Date.now() - lastScopeAttempt >= SCOPED_REGISTRATION_RETRY_MS;
          const needsRegister =
            !previous.profileRegistered ||
            !previous.deviceId ||
            previous.registrationId === undefined ||
            !sameAlertsEndpoint(previous.registeredEndpoint, liveEndpoint) ||
            previous.registeredAccountPublicKey !== accountPublicKey ||
            previous.registeredNetwork !== network ||
            previous.lastSyncedPrivacyMode !== currentPreferences.privacyMode ||
            previous.lastSyncedQuietHoursJson !== quietJson ||
            previous.lastSyncedCategoriesJson !== categoryJson ||
            Boolean(tokenHash && previous.pushTokenHash !== tokenHash) ||
            recheckScope;
          if (needsRegister) {
            scopeRegistrationAttemptAtRef.current = Date.now();
            const registration = await sharedAlertsApiClient.registerDevice(liveContext, {
              platform,
              privacyMode: currentPreferences.privacyMode,
              quietHours: currentPreferences.quietHours,
              categories: currentPreferences.categories,
              accountPublicKey,
              network,
              canStart: allowsRequest,
              ...(effectiveToken ? { pushToken: effectiveToken } : {})
            });
            if (!registration.registered) return;
          }
          if (!allowsInbox()) return;
          const registration = useAlertsStore.getState().remoteSyncState;
          const stillFetchingForRegistration = () => {
            const current = useAlertsStore.getState().remoteSyncState;
            return (
              allowsInbox() &&
              current.deviceId === registration.deviceId &&
              current.registrationId === registration.registrationId &&
              current.registeredEndpoint === registration.registeredEndpoint
            );
          };
          const inboxContext = {
            ...liveContext,
            resolveCurrentPreferences: () => {
              const preferences = liveContext.resolveCurrentPreferences();
              return stillFetchingForRegistration() ? preferences : { ...preferences, remotePushOptIn: false };
            }
          };
          if (!stillFetchingForRegistration()) return;
          if (needsRegister || prevRuleSigRef.current !== rulesSignature) {
            const durable = await captureDurableAlertsSnapshot();
            const perps = usePerpsStore.getState();
            const predictions = usePredictionsStore.getState();
            const liveConfig = getBridgeConfigSnapshot();
            const perpsKnown =
              perps.loaded && isKnownWatchScope(perps, accountPublicKey, selectPerpsConfig(liveConfig)?.apiUrl);
            const predictionsKnown =
              predictions.exposureHydrated &&
              isKnownWatchScope(predictions, accountPublicKey, selectPredictionsConfig(liveConfig)?.apiUrl);
            const incompleteWatchCategories = getIncompleteWatchCategories(
              durable.preferences,
              perpsKnown,
              predictionsKnown
            );
            const syncContext = {
              ...inboxContext,
              preferences: durable.preferences,
              snapshotRevision: durable.snapshotRevision,
              registrationId: registration.registrationId,
              incompleteWatchCategories
            };
            if (!stillFetchingForRegistration() || !isRemoteAlertsEligible(syncContext)) return;
            const capturedRules = buildEffectiveSyncRules({
              allRules: Object.values(durable.rulesByScope).flat(),
              preferences: durable.preferences,
              accountPublicKey,
              network,
              perpsBurners: perpsKnown ? perps.burners : [],
              predictionsBurners: predictionsKnown ? predictions.burners : [],
              predictionsBurnerSnapshots: predictions.burnerSnapshots
            });
            if (capturedRules.length > MAX_REMOTE_RULES_PER_PROFILE) {
              prevRuleSigRef.current = '';
              const store = useAlertsStore.getState();
              if (store.remoteSyncState.lastError !== REMOTE_RULE_LIMIT_ERROR) {
                store.setRemoteSyncState({ lastError: REMOTE_RULE_LIMIT_ERROR });
              }
              const { deviceId, registrationId } = registration;
              if (deviceId && registrationId) {
                const binding = JSON.stringify([registration.registeredEndpoint, deviceId, registrationId]);
                if (pausedRulesRef.current?.binding !== binding) {
                  pausedRulesRef.current = { binding, revisions: new Map() };
                }
                const { revisions } = pausedRulesRef.current;
                let remaining = MAX_REMOTE_RULES_PER_PROFILE;
                for (const rule of capturedRules) {
                  if (remaining <= 0 || !stillFetchingForRegistration()) break;
                  const revision = rule.clientRevision;
                  if (
                    rule.status !== 'paused' ||
                    revision === undefined ||
                    (rule.editedAt ?? rule.updatedAt) < (registration.lastSyncAt ?? 0) ||
                    revisions.get(rule.id) === revision
                  ) {
                    continue;
                  }
                  remaining -= 1;
                  const outcome = await sharedAlertsApiClient.pauseRule(syncContext, rule.id, {
                    deviceId,
                    registrationId,
                    clientRevision: revision
                  });
                  if (outcome) revisions.set(rule.id, revision);
                }
              }
            } else {
              const sync = await sharedAlertsApiClient.syncRules(syncContext, capturedRules);
              if (!stillFetchingForRegistration() || sync?.skipped === 'stale_registration') return;
              if (!sync?.skipped) {
                prevRuleSigRef.current = stableRulesSignature(capturedRules, incompleteWatchCategories);
                pausedRulesRef.current = undefined;
              }
            }
          }
          if (isExtension() || !stillFetchingForRegistration()) return;
          await settlePendingOsSnoozes();
          if (!stillFetchingForRegistration()) return;
          const binding = JSON.stringify([
            registration.registeredEndpoint,
            registration.deviceId,
            registration.registrationId,
            scope
          ]);
          const pending = inboxContinuationRef.current;
          if (pending?.binding !== binding) inboxContinuationRef.current = undefined;
          const next = await readRemoteInboxPages(
            before => sharedAlertsApiClient.fetchInbox(inboxContext, undefined, before),
            pending?.binding === binding ? pending.continuation : undefined,
            stillFetchingForRegistration,
            async inboxRes => {
              if (inboxRes.items.length === 0) return;
              const { deviceId } = registration;
              const { profileId } = inboxRes;
              const inboxState = useAlertsStore.getState();
              const active = { accountPublicKey, network };
              const scopeRefs = cacheAccountScopeRefs(
                inboxState.rulesByScope,
                inboxState.inboxByScope,
                active,
                accountRefForPublicKey
              );
              const accepted: StagedRemoteInboxItem[] = [];
              for (const rawItem of inboxRes.items) {
                let decrypted: Record<string, unknown> | null = null;
                if (rawItem.e2eeEnvelope && profileId && deviceId) {
                  decrypted = await decryptRemoteAlertPayload(rawItem.e2eeEnvelope, {
                    profileId,
                    deviceId,
                    eventId: rawItem.id
                  });
                }
                if (!stillFetchingForRegistration()) return;
                const staged = stageRemoteInboxItem(rawItem, decrypted, scopeRefs);
                if (!staged) continue;
                accepted.push(staged);
              }
              if (accepted.length > 0 && stillFetchingForRegistration()) {
                const persistedIds = await persistRemoteInboxPage(accepted, stillFetchingForRegistration, isDesktop());
                if (persistedIds.length && stillFetchingForRegistration()) {
                  await sharedAlertsApiClient.ackInbox(inboxContext, persistedIds);
                }
              }
            }
          );
          if (stillFetchingForRegistration()) {
            inboxContinuationRef.current = next ? { binding, continuation: next } : undefined;
          }
        } catch (err) {
          if (!cancelled) {
            useAlertsStore.getState().setRemoteSyncState({
              lastError: err instanceof Error ? err.message : 'sync_failed'
            });
          }
        } finally {
          inFlight = false;
        }
      });
      remoteLifecycleChainRef.current = op.catch(() => undefined);
      return op;
    };

    const debounceTimer = setTimeout(() => {
      void syncRemote();
    }, 350);

    const inboxTimer = setInterval(() => {
      void syncRemote();
    }, REMOTE_INBOX_POLL_INTERVAL_MS);

    const handleResumeSync = () => {
      if (cancelled || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastSyncAttemptAt < REMOTE_INBOX_RESUME_MIN_GAP_MS) return;
      void syncRemote();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleResumeSync);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleResumeSync);
    }

    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
      clearInterval(inboxTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleResumeSync);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleResumeSync);
      }
    };
  }, [
    hydrated,
    isLocked,
    accountPublicKey,
    network,
    scope,
    snapshot,
    remotePreferencesSignature,
    mobilePushToken,
    rulesSignature
  ]);
}
