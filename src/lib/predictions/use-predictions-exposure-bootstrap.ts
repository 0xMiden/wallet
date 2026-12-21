import { useEffect } from 'react';

import type { PredictionsTransferStatus } from 'lib/miden/db/types';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import * as Repo from 'lib/miden/repo';
import { tryAcquireUserRoleSlot } from 'lib/perps/user-role-rate-limiter';
import { PREDICTIONS_DUST_EXPOSURE_USD } from 'lib/predictions/config';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import type {
  PerpsUserRole,
  PredictionBurnerAccountSnapshot,
  PredictionHoldingPosition,
  PredictionOutcomeMarket,
  PredictionScalarBounds,
  PredictionSettledOutcome
} from 'lib/predictions/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { outcomeAssetId, outcomeCoin, parseOutcomeBalanceCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPredictionsConfig } from 'lib/remote-config/values';

const MAX_BOOTSTRAP_RETRIES = 3;
const INITIAL_BOOTSTRAP_RETRY_DELAY_MS = 2_000;
const ACTIVE_PREDICTIONS_TRANSFER_STATUSES = new Set<PredictionsTransferStatus>(['pending', 'submitted', 'settling']);

const MISSING_EVM_KEY_ERROR_RE = /Account has no EVM key|EVM key not found/i;

export function isMissingEvmKeyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return MISSING_EVM_KEY_ERROR_RE.test(message);
}

/**
 * Syncs `hasActiveTransfers` from Dexie `predictionsTransfers` for `accountPublicKey`.
 */
export async function syncActivePredictionsTransfers(
  accountPublicKey: string,
  expectedEpoch?: number
): Promise<boolean | undefined> {
  const epochAtStart = expectedEpoch ?? usePredictionsStore.getState().sessionEpoch;
  if (usePredictionsStore.getState().sessionEpoch !== epochAtStart) {
    return undefined;
  }
  try {
    const activeRows = await Repo.predictionsTransfers
      .filter(
        row =>
          row.accountId === accountPublicKey &&
          !row.restoredFromBackup &&
          ACTIVE_PREDICTIONS_TRANSFER_STATUSES.has(row.status)
      )
      .toArray();
    const active = activeRows.length > 0;
    const latest = usePredictionsStore.getState();
    if (latest.sessionEpoch !== epochAtStart) {
      return undefined;
    }
    if (!latest.hydratedAccountPublicKey || latest.hydratedAccountPublicKey === accountPublicKey) {
      latest.setHasActiveTransfers(active);
    }
    return active;
  } catch {
    return undefined;
  }
}

export interface FetchPredictionBurnerSnapshotResult {
  snapshot: PredictionBurnerAccountSnapshot | null;
  settledOutcomes: Record<number, PredictionSettledOutcome>;
  ok: boolean;
}

/**
 * Fetches Spot `+<enc>` outcome shares, Spot USDC, Clearinghouse state, open orders,
 * and strictly scoped `settledOutcome` resolutions for non-zero holdings.
 */
export async function fetchPredictionBurnerAccountSnapshot(
  venueClient: Pick<
    PredictionVenueClient,
    | 'fetchClearinghouseState'
    | 'fetchSpotClearinghouseState'
    | 'fetchFrontendOpenOrders'
    | 'fetchUserRole'
    | 'fetchSettledOutcomesForHoldings'
  >,
  burner: Pick<PredictionsBurnerMetadata, 'index' | 'address'>,
  markets: PredictionOutcomeMarket[],
  prevSnapshot?: PredictionBurnerAccountSnapshot,
  signal?: AbortSignal
): Promise<FetchPredictionBurnerSnapshotResult> {
  if (signal?.aborted) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  }

  const [chRes, spotRes, ordersRes] = await Promise.allSettled([
    venueClient.fetchClearinghouseState(burner.address, signal),
    venueClient.fetchSpotClearinghouseState(burner.address, signal),
    venueClient.fetchFrontendOpenOrders(burner.address, signal)
  ]);

  if (signal?.aborted) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  }

  const chOk = chRes.status === 'fulfilled';
  const spotOk = spotRes.status === 'fulfilled';
  const ordersOk = ordersRes.status === 'fulfilled';
  const allOk = chOk && spotOk && ordersOk;

  if ((!chOk && !spotOk && !ordersOk) || (!prevSnapshot && !allOk)) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  }

  const clearinghouse = chOk ? chRes.value : (prevSnapshot?.clearinghouse ?? null);
  const spotBalances = spotOk ? (spotRes.value.balances ?? []) : (prevSnapshot?.spotBalances ?? []);
  const openOrders = ordersOk ? ordersRes.value : (prevSnapshot?.openOrders ?? []);

  const marketByOutcome = new Map(markets.map(m => [m.outcomeId, m]));
  const spotUsdcEntry = spotOk ? spotBalances.find(b => b.coin.toUpperCase() === 'USDC') : undefined;
  const spotUsdcUsd = spotOk ? (spotUsdcEntry?.total ?? '0') : (prevSnapshot?.spotUsdcUsd ?? '0');
  const spotUsdcHoldNum = spotOk ? Number(spotUsdcEntry?.hold ?? '0') : Number.NaN;
  const spotUsdcTotalNum = Number(spotUsdcUsd);
  const spotUsdcAvailableUsd = spotOk
    ? String(
        Math.max(
          0,
          (Number.isFinite(spotUsdcTotalNum) ? spotUsdcTotalNum : 0) -
            (Number.isFinite(spotUsdcHoldNum) ? spotUsdcHoldNum : 0)
        )
      )
    : (prevSnapshot?.spotUsdcAvailableUsd ?? spotUsdcUsd);

  const rawHoldings: PredictionHoldingPosition[] = [];
  const heldOutcomeIds: number[] = [];

  for (const bal of spotBalances) {
    const parsed = parseOutcomeBalanceCoin(bal.coin);
    if (!parsed) continue;
    const sharesNum = Number(bal.total);
    if (!Number.isFinite(sharesNum) || sharesNum <= 0) continue;
    heldOutcomeIds.push(parsed.outcomeId);
    const holdNum = Number(bal.hold ?? '0');
    const availNum = Math.max(0, sharesNum - (Number.isFinite(holdNum) ? holdNum : 0));
    const market = marketByOutcome.get(parsed.outcomeId);
    const markPx = parsed.side === 0 ? (market?.yesPx ?? '0.5') : (market?.noPx ?? '0.5');
    rawHoldings.push({
      outcomeId: parsed.outcomeId,
      side: parsed.side,
      encoding: parsed.encoding,
      balanceCoin: bal.coin,
      coin: outcomeCoin(parsed.encoding),
      assetId: outcomeAssetId(parsed.encoding),
      shares: bal.total,
      holdShares: bal.hold ?? '0',
      availableShares: String(availNum),
      markPx,
      entryNtlUsd: bal.entryNtl,
      marketValueUsd: (sharesNum * Number(markPx)).toFixed(4)
    });
  }

  const scalarBoundsByOutcome: Record<number, PredictionScalarBounds> = {};
  for (const oid of heldOutcomeIds) {
    const bounds = marketByOutcome.get(oid)?.scalarBounds;
    if (bounds?.isScalar) {
      scalarBoundsByOutcome[oid] = bounds;
    }
  }
  const hasScalarBounds = Object.keys(scalarBoundsByOutcome).length > 0;

  // Query `settledOutcome` STRICTLY for outcome IDs with non-zero shares!
  const settledOutcomes =
    heldOutcomeIds.length > 0
      ? await (
          hasScalarBounds
            ? venueClient.fetchSettledOutcomesForHoldings(heldOutcomeIds, signal, scalarBoundsByOutcome)
            : signal !== undefined
              ? venueClient.fetchSettledOutcomesForHoldings(heldOutcomeIds, signal)
              : venueClient.fetchSettledOutcomesForHoldings(heldOutcomeIds)
        ).catch(() => ({}) as Record<number, PredictionSettledOutcome>)
      : {};

  if (signal?.aborted) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  }

  let sharesValueUsd = 0;
  const holdings: PredictionHoldingPosition[] = rawHoldings.map(h => {
    const settled = settledOutcomes[h.outcomeId];
    const effectivePx = settled ? settled.settledPxBySide[h.side] : h.markPx;
    const val = Number(h.shares) * Number(effectivePx);
    if (Number.isFinite(val)) sharesValueUsd += val;
    return {
      ...h,
      markPx: effectivePx,
      marketValueUsd: Number.isFinite(val) ? val.toFixed(4) : h.marketValueUsd,
      ...(settled ? { settled } : {})
    };
  });

  const perpAccountValueUsd = chOk
    ? (clearinghouse?.marginSummary.accountValue ?? '0')
    : (prevSnapshot?.perpAccountValueUsd ?? '0');
  const perpWithdrawableUsd = chOk ? (clearinghouse?.withdrawable ?? '0') : (prevSnapshot?.perpWithdrawableUsd ?? '0');

  const hasWeight4FundsOrOrders =
    (clearinghouse != null &&
      (Math.abs(Number(clearinghouse.marginSummary.accountValue)) > PREDICTIONS_DUST_EXPOSURE_USD ||
        Math.abs(Number(clearinghouse.withdrawable)) > PREDICTIONS_DUST_EXPOSURE_USD ||
        (clearinghouse.assetPositions?.some(p => Math.abs(Number(p.position.szi)) > 0) ?? false))) ||
    Math.abs(Number(spotUsdcUsd)) > PREDICTIONS_DUST_EXPOSURE_USD ||
    holdings.length > 0 ||
    openOrders.length > 0;

  let userRole: PerpsUserRole;
  if (hasWeight4FundsOrOrders || prevSnapshot?.activated) {
    userRole = prevSnapshot?.userRole && prevSnapshot.userRole !== 'missing' ? prevSnapshot.userRole : 'user';
  } else if (signal?.aborted) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  } else if (tryAcquireUserRoleSlot()) {
    try {
      userRole = await venueClient.fetchUserRole(burner.address, signal);
    } catch {
      userRole = prevSnapshot?.userRole ?? 'missing';
    }
  } else {
    userRole = prevSnapshot?.userRole ?? 'missing';
  }

  if (signal?.aborted) {
    return { snapshot: prevSnapshot ?? null, settledOutcomes: {}, ok: false };
  }

  const snapshot: PredictionBurnerAccountSnapshot = {
    burnerIndex: burner.index,
    address: burner.address,
    userRole,
    activated: userRole !== 'missing',
    spotUsdcUsd,
    spotUsdcAvailableUsd,
    perpWithdrawableUsd,
    perpAccountValueUsd,
    outcomeSharesValueUsd: sharesValueUsd.toFixed(4),
    clearinghouse,
    spotBalances,
    holdings,
    openOrders,
    updatedAt: Date.now()
  };

  return { snapshot, settledOutcomes, ok: allOk };
}

export function usePredictionsExposureBootstrap(
  ready: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot
): void {
  const resetGeneration = usePredictionsStore(s => s.resetGeneration);
  const prefsRecoveryGeneration = usePredictionsStore(s => s.prefsRecoveryGeneration);
  const cfg = selectPredictionsConfig(snapshot);
  const apiUrl = cfg?.apiUrl;
  const venueId = cfg?.venue ?? 'hyperliquid-hip4';
  const wsUrl = cfg?.wsBaseUrl;

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const { signal } = controller;
    let activeClient: PredictionVenueClient | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const store = usePredictionsStore.getState();

    if (!ready) {
      store.setExposureChecking(true);
      return undefined;
    }
    if (!accountPublicKey) {
      store.setExposureChecking(false);
      return undefined;
    }
    if (
      (store.hydratedAccountPublicKey && store.hydratedAccountPublicKey !== accountPublicKey) ||
      (store.hydratedAccountPublicKey === accountPublicKey &&
        store.hydratedApiUrl &&
        store.hydratedApiUrl !== apiUrl &&
        (snapshot.status === 'ready' || Boolean(apiUrl)))
    ) {
      store.resetOnLock();
      return undefined;
    }
    const currentStore = usePredictionsStore.getState();
    if (
      currentStore.exposureHydrated &&
      currentStore.hydratedAccountPublicKey === accountPublicKey &&
      currentStore.hydratedApiUrl === apiUrl
    ) {
      store.setExposureChecking(false);
      return undefined;
    }
    if (snapshot.status !== 'ready') {
      store.setExposureChecking(true);
      return undefined;
    }
    if (!apiUrl) {
      store.setHydratedAccountPublicKey(accountPublicKey, null);
      store.setExposureChecking(false);
      return undefined;
    }

    store.setExposureChecking(true);

    const runAttempt = async (attempt: number) => {
      const attemptEpoch = usePredictionsStore.getState().sessionEpoch;
      const isAttemptStale = () =>
        cancelled || signal.aborted || usePredictionsStore.getState().sessionEpoch !== attemptEpoch;

      const scheduleRetry = () => {
        if (isAttemptStale() || attempt >= MAX_BOOTSTRAP_RETRIES) return;
        const delayMs = INITIAL_BOOTSTRAP_RETRY_DELAY_MS * 2 ** attempt;
        retryTimer = setTimeout(() => {
          if (!isAttemptStale()) void runAttempt(attempt + 1);
        }, delayMs);
      };

      if (isAttemptStale()) return;
      let shouldRetry = false;
      let waitingForPrefs = false;
      try {
        await usePredictionsStore.getState().hydratePrefs({
          accountPublicKey,
          networkScope: snapshot.network ?? apiUrl
        });
        if (isAttemptStale()) return;
        const prefsScopeKey = buildPredictionsPrefsStorageKey(accountPublicKey, snapshot.network ?? apiUrl);
        const prefsState = usePredictionsStore.getState();
        if (prefsState.prefsScopeKey !== prefsScopeKey || prefsState.prefsHydratedScopeKey !== prefsScopeKey) {
          waitingForPrefs = true;
          return;
        }

        const activeTransfers = await syncActivePredictionsTransfers(accountPublicKey, attemptEpoch);
        if (isAttemptStale()) return;

        const { acceptedTermsVersion, hasRestoredBurners, exposureHydrated, hydratedAccountPublicKey, hydratedApiUrl } =
          usePredictionsStore.getState();
        if (isAttemptStale()) return;
        if (!acceptedTermsVersion && !hasRestoredBurners && !activeTransfers) {
          usePredictionsStore.getState().setHydratedAccountPublicKey(accountPublicKey, apiUrl);
          return;
        }
        if (exposureHydrated && hydratedAccountPublicKey === accountPublicKey && hydratedApiUrl === apiUrl) {
          return;
        }

        const signer = buildWalletPredictionsSigner();
        let list: PredictionsBurnerMetadata[];
        try {
          list = await signer.predictionsListBurners(accountPublicKey);
        } catch (err) {
          if (isAttemptStale()) return;
          if (isMissingEvmKeyError(err)) {
            const latest = usePredictionsStore.getState();
            latest.setBurnerLoadError('no-evm-key');
            latest.setHasActiveTransfers(false);
            shouldRetry = false;
            return;
          }
          throw err;
        }
        if (isAttemptStale()) return;
        const predStore = usePredictionsStore.getState();
        predStore.setHydratedAccountPublicKey(accountPublicKey, apiUrl);
        if (usePredictionsStore.getState().sessionEpoch !== attemptEpoch) return;
        predStore.hydrateBurners(list);

        const client = createPredictionVenueClient(venueId, { apiUrl, wsUrl, signer });
        activeClient = client;
        try {
          const results = await Promise.allSettled(
            list.map(async burner => {
              if (isAttemptStale()) return false;
              const existingSnap = usePredictionsStore.getState().burnerSnapshots[burner.index];
              const prevSnapshot =
                existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase()
                  ? existingSnap
                  : undefined;

              const latestForSnapshot = usePredictionsStore.getState();
              const compatibleMarkets = latestForSnapshot.marketsApiUrl === apiUrl ? latestForSnapshot.markets : [];

              const res = await fetchPredictionBurnerAccountSnapshot(
                client,
                burner,
                compatibleMarkets,
                prevSnapshot,
                signal
              );
              const latest = usePredictionsStore.getState();
              if (
                isAttemptStale() ||
                latest.hydratedAccountPublicKey !== accountPublicKey ||
                latest.hydratedApiUrl !== apiUrl
              ) {
                return false;
              }
              if (res.snapshot && res.snapshot !== prevSnapshot) {
                latest.applyBurnerSnapshot(res.snapshot);
              }
              if (Object.keys(res.settledOutcomes).length > 0) {
                latest.applySettledOutcomes(res.settledOutcomes);
              }
              return res.ok;
            })
          );

          if (isAttemptStale()) return;
          const postState = usePredictionsStore.getState();
          const hasHoldingsNeedingMarks = Object.values(postState.burnerSnapshots).some(s => s.holdings.length > 0);
          const hasCompatibleMarkets = postState.markets.length > 0 && postState.marketsApiUrl === apiUrl;
          if (!hasCompatibleMarkets && hasHoldingsNeedingMarks) {
            try {
              const marketSnapshot = await client.fetchMarkets(signal);
              const latestPost = usePredictionsStore.getState();
              if (
                !isAttemptStale() &&
                latestPost.hydratedAccountPublicKey === accountPublicKey &&
                latestPost.hydratedApiUrl === apiUrl
              ) {
                latestPost.applyMarkets(marketSnapshot.outcomes, marketSnapshot.groups, apiUrl);

                // Re-resolve holdings whose settlement requires market-derived scalar bounds (or settled flag).
                const marketById = new Map(marketSnapshot.outcomes.map(m => [m.outcomeId, m]));
                const unresolvedIds = new Set<number>();
                const scalarBoundsByOutcome: Record<number, PredictionScalarBounds> = {};
                const postMarketsState = usePredictionsStore.getState();
                for (const snap of Object.values(postMarketsState.burnerSnapshots)) {
                  for (const h of snap.holdings) {
                    if (postMarketsState.settledOutcomes[h.outcomeId]) continue;
                    const market = marketById.get(h.outcomeId);
                    if (market && (market.scalarBounds?.isScalar || market.settled)) {
                      unresolvedIds.add(h.outcomeId);
                      if (market.scalarBounds?.isScalar) {
                        scalarBoundsByOutcome[h.outcomeId] = market.scalarBounds;
                      }
                    }
                  }
                }
                if (unresolvedIds.size > 0) {
                  const reResolved = await client.fetchSettledOutcomesForHoldings(
                    [...unresolvedIds],
                    signal,
                    Object.keys(scalarBoundsByOutcome).length > 0 ? scalarBoundsByOutcome : undefined
                  );
                  const latestAfterSettle = usePredictionsStore.getState();
                  if (
                    !isAttemptStale() &&
                    latestAfterSettle.hydratedAccountPublicKey === accountPublicKey &&
                    latestAfterSettle.hydratedApiUrl === apiUrl &&
                    Object.keys(reResolved).length > 0
                  ) {
                    latestAfterSettle.applySettledOutcomes(reResolved);
                  }
                }
              }
            } catch {
              // Non-fatal: Holdings still show conservative mark fallback until Predictions opens
            }
          }

          if (isAttemptStale()) return;
          const latestState = usePredictionsStore.getState();
          if (latestState.hydratedAccountPublicKey !== accountPublicKey || latestState.hydratedApiUrl !== apiUrl) {
            return;
          }

          const allOk = results.every(r => r.status === 'fulfilled' && r.value === true);
          if (allOk) {
            latestState.setExposureHydrated(true);
          } else {
            shouldRetry = true;
          }
        } finally {
          if (activeClient === client) {
            activeClient = null;
          }
          client.dispose?.();
        }
      } catch {
        shouldRetry = !isAttemptStale();
      } finally {
        if (!isAttemptStale()) {
          if (waitingForPrefs) {
            usePredictionsStore.getState().setExposureChecking(true);
          } else if (shouldRetry && attempt < MAX_BOOTSTRAP_RETRIES) {
            scheduleRetry();
          } else {
            usePredictionsStore.getState().setExposureChecking(false);
          }
        }
      }
    };

    void runAttempt(0);

    return () => {
      cancelled = true;
      controller.abort();
      activeClient?.dispose?.();
      activeClient = null;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
  }, [
    ready,
    accountPublicKey,
    snapshot.status,
    snapshot.network,
    apiUrl,
    wsUrl,
    venueId,
    resetGeneration,
    prefsRecoveryGeneration
  ]);
}
