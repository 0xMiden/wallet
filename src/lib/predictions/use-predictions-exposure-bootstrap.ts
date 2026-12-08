import { useEffect } from 'react';

import type { PredictionsTransferStatus } from 'lib/miden/db/types';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import * as Repo from 'lib/miden/repo';
import { tryAcquireUserRoleSlot } from 'lib/perps/user-role-rate-limiter';
import { PREDICTIONS_DUST_EXPOSURE_USD } from 'lib/predictions/config';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import type {
  PerpsUserRole,
  PredictionBurnerAccountSnapshot,
  PredictionHoldingPosition,
  PredictionOutcomeMarket,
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
export async function syncActivePredictionsTransfers(accountPublicKey: string): Promise<boolean | undefined> {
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
  prevSnapshot?: PredictionBurnerAccountSnapshot
): Promise<FetchPredictionBurnerSnapshotResult> {
  const [chRes, spotRes, ordersRes] = await Promise.allSettled([
    venueClient.fetchClearinghouseState(burner.address),
    venueClient.fetchSpotClearinghouseState(burner.address),
    venueClient.fetchFrontendOpenOrders(burner.address)
  ]);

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

  // Query `settledOutcome` STRICTLY for outcome IDs with non-zero shares!
  const settledOutcomes =
    heldOutcomeIds.length > 0
      ? await venueClient
          .fetchSettledOutcomesForHoldings(heldOutcomeIds)
          .catch(() => ({}) as Record<number, PredictionSettledOutcome>)
      : {};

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
  } else if (tryAcquireUserRoleSlot()) {
    try {
      userRole = await venueClient.fetchUserRole(burner.address);
    } catch {
      userRole = prevSnapshot?.userRole ?? 'missing';
    }
  } else {
    userRole = prevSnapshot?.userRole ?? 'missing';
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
  const cfg = selectPredictionsConfig(snapshot);
  const apiUrl = cfg?.apiUrl;
  const venueId = cfg?.venue ?? 'hyperliquid-hip4';
  const wsUrl = cfg?.wsBaseUrl;

  useEffect(() => {
    let cancelled = false;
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

    const scheduleRetry = (attempt: number) => {
      if (cancelled || attempt >= MAX_BOOTSTRAP_RETRIES) return;
      const delayMs = INITIAL_BOOTSTRAP_RETRY_DELAY_MS * 2 ** attempt;
      retryTimer = setTimeout(() => {
        if (!cancelled) void runAttempt(attempt + 1);
      }, delayMs);
    };

    const runAttempt = async (attempt: number) => {
      if (cancelled) return;
      let shouldRetry = false;
      try {
        await usePredictionsStore.getState().hydratePrefs({
          accountPublicKey,
          networkScope: snapshot.network ?? apiUrl
        });
        if (cancelled) return;

        const activeTransfers = await syncActivePredictionsTransfers(accountPublicKey);
        if (cancelled) return;

        const { acceptedTermsVersion, hasRestoredBurners, exposureHydrated, hydratedAccountPublicKey, hydratedApiUrl } =
          usePredictionsStore.getState();
        if (cancelled) return;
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
          if (cancelled) return;
          if (isMissingEvmKeyError(err)) {
            const latest = usePredictionsStore.getState();
            latest.setBurnerLoadError('no-evm-key');
            latest.setHasActiveTransfers(false);
            shouldRetry = false;
            return;
          }
          throw err;
        }
        if (cancelled) return;
        const predStore = usePredictionsStore.getState();
        predStore.setHydratedAccountPublicKey(accountPublicKey, apiUrl);
        predStore.hydrateBurners(list);

        const client = createPredictionVenueClient(venueId, { apiUrl, wsUrl, signer });
        try {
          const results = await Promise.allSettled(
            list.map(async burner => {
              const existingSnap = usePredictionsStore.getState().burnerSnapshots[burner.index];
              const prevSnapshot =
                existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase()
                  ? existingSnap
                  : undefined;

              const res = await fetchPredictionBurnerAccountSnapshot(
                client,
                burner,
                usePredictionsStore.getState().markets,
                prevSnapshot
              );
              const latest = usePredictionsStore.getState();
              if (
                cancelled ||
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

          if (cancelled) return;
          const postState = usePredictionsStore.getState();
          const hasHoldingsNeedingMarks = Object.values(postState.burnerSnapshots).some(s => s.holdings.length > 0);
          if (postState.markets.length === 0 && hasHoldingsNeedingMarks) {
            try {
              const marketSnapshot = await client.fetchMarkets();
              const latestPost = usePredictionsStore.getState();
              if (
                !cancelled &&
                latestPost.hydratedAccountPublicKey === accountPublicKey &&
                latestPost.hydratedApiUrl === apiUrl
              ) {
                latestPost.applyMarkets(marketSnapshot.outcomes, marketSnapshot.groups);
              }
            } catch {
              // Non-fatal: Holdings still show conservative mark fallback until Predictions opens
            }
          }

          if (cancelled) return;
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
          client.dispose?.();
        }
      } catch {
        shouldRetry = !cancelled;
      } finally {
        if (!cancelled) {
          if (shouldRetry && attempt < MAX_BOOTSTRAP_RETRIES) {
            scheduleRetry(attempt);
          } else {
            usePredictionsStore.getState().setExposureChecking(false);
          }
        }
      }
    };

    void runAttempt(0);

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
  }, [ready, accountPublicKey, snapshot.status, snapshot.network, apiUrl, wsUrl, venueId]);
}
