import { useEffect } from 'react';

import type { PerpsTransferStatus } from 'lib/miden/db/types';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import * as Repo from 'lib/miden/repo';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { PERPS_DUST_EXPOSURE_USD } from './config';
import { buildPerpsInfoClient, type PerpsInfoClient } from './info-client';
import { buildWalletPerpsSigner } from './signing';
import { getPerpsLockEpoch, usePerpsStore } from './store';
import type { PerpsBurnerAccountSnapshot, PerpsUserRole } from './types';

const USER_ROLE_WINDOW_MS = 15_000;
const USER_ROLE_MAX_CALLS_PER_WINDOW = 2;
const MAX_BOOTSTRAP_RETRIES = 3;
const INITIAL_BOOTSTRAP_RETRY_DELAY_MS = 2_000;
const ACTIVE_PERPS_TRANSFER_STATUSES = new Set<PerpsTransferStatus>(['pending', 'submitted', 'settling']);

const MISSING_EVM_KEY_ERROR_RE = /Account has no EVM key|EVM key not found/i;

/** Returns true when a Vault error indicates the account permanently lacks an EVM key. */
export function isMissingEvmKeyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return MISSING_EVM_KEY_ERROR_RE.test(message);
}

/** Queries Dexie for whether `accountPublicKey` has any non-restored active Perps transfers. */
export async function queryActivePerpsTransfers(accountPublicKey: string): Promise<boolean | undefined> {
  try {
    const activeRows = await Repo.perpsTransfers
      .filter(
        row =>
          row.accountId === accountPublicKey &&
          !row.restoredFromBackup &&
          ACTIVE_PERPS_TRANSFER_STATUSES.has(row.status)
      )
      .toArray();
    return activeRows.length > 0;
  } catch {
    return undefined;
  }
}

function isPerpsWalletScopeActive(
  accountPublicKey: string,
  expectedLockEpoch?: number,
  isCancelled?: () => boolean
): boolean {
  if (isCancelled?.()) return false;
  if (expectedLockEpoch !== undefined && getPerpsLockEpoch() !== expectedLockEpoch) {
    return false;
  }
  const walletState = typeof useWalletStore?.getState === 'function' ? useWalletStore.getState() : undefined;
  if (walletState) {
    if (walletState.status === WalletStatus.Locked) {
      return false;
    }
    if (walletState.status === WalletStatus.Ready && walletState.currentAccount?.publicKey !== accountPublicKey) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when async Perps work for `accountPublicKey` still matches the
 * active lock epoch, live wallet lock/account state, and Perps store scope.
 */
export function isPerpsAccountScopeActive(
  accountPublicKey: string,
  expectedLockEpoch?: number,
  isCancelled?: () => boolean
): boolean {
  if (!isPerpsWalletScopeActive(accountPublicKey, expectedLockEpoch, isCancelled)) {
    return false;
  }
  const hydratedAccountPublicKey = usePerpsStore.getState().hydratedAccountPublicKey;
  return !hydratedAccountPublicKey || hydratedAccountPublicKey === accountPublicKey;
}

/** Updates `hasActiveTransfers` when `accountPublicKey` scope is still active. */
export function applyActivePerpsTransfers(
  accountPublicKey: string,
  active: boolean | undefined,
  expectedLockEpoch?: number,
  isCancelled?: () => boolean
): void {
  if (active === undefined) return;
  if (!isPerpsAccountScopeActive(accountPublicKey, expectedLockEpoch, isCancelled)) return;
  usePerpsStore.getState().setHasActiveTransfers(active);
}

/** Queries Dexie and syncs `hasActiveTransfers` for `accountPublicKey`, returning whether active transfers exist. */
export async function syncActivePerpsTransfers(
  accountPublicKey: string,
  expectedLockEpoch = getPerpsLockEpoch(),
  isCancelled?: () => boolean
): Promise<boolean | undefined> {
  if (!isPerpsAccountScopeActive(accountPublicKey, expectedLockEpoch, isCancelled)) {
    return undefined;
  }
  const active = await queryActivePerpsTransfers(accountPublicKey);
  if (!isPerpsAccountScopeActive(accountPublicKey, expectedLockEpoch, isCancelled)) {
    return undefined;
  }
  if (active !== undefined) {
    usePerpsStore.getState().setHasActiveTransfers(active);
  }
  return active;
}

/**
 * Runs a funding execution and keeps `hasActiveTransfers` synchronized across both
 * active submissions (before subsequent snapshot refreshes) and ambiguous failures
 * that may have already persisted a pending transfer record in Dexie.
 */
export async function runTrackedPerpsTransfer<T extends { transfer?: { status: PerpsTransferStatus } }>(
  accountPublicKey: string,
  execute: () => Promise<T>
): Promise<T> {
  const lockEpoch = getPerpsLockEpoch();
  try {
    const result = await execute();
    if (result.transfer && ACTIVE_PERPS_TRANSFER_STATUSES.has(result.transfer.status)) {
      applyActivePerpsTransfers(accountPublicKey, true, lockEpoch);
    } else {
      await syncActivePerpsTransfers(accountPublicKey, lockEpoch).catch(() => undefined);
    }
    return result;
  } catch (error) {
    await syncActivePerpsTransfers(accountPublicKey, lockEpoch).catch(() => undefined);
    throw error;
  }
}

const userRoleCallTimestamps: number[] = [];

/** Clears the module-level fetchUserRole rate-limiter window for unit tests. */
export function resetFetchUserRoleRateLimiterForTests(): void {
  userRoleCallTimestamps.length = 0;
}

function tryAcquireUserRoleSlot(now = Date.now()): boolean {
  while (
    userRoleCallTimestamps.length > 0 &&
    (now < userRoleCallTimestamps[0]! || now - userRoleCallTimestamps[0]! >= USER_ROLE_WINDOW_MS)
  ) {
    userRoleCallTimestamps.shift();
  }
  if (userRoleCallTimestamps.length >= USER_ROLE_MAX_CALLS_PER_WINDOW) {
    return false;
  }
  userRoleCallTimestamps.push(now);
  return true;
}

export interface FetchBurnerSnapshotResult {
  snapshot: PerpsBurnerAccountSnapshot | null;
  ok: boolean;
}

/**
 * Fetches clearinghouse, spot, open-order, and role state for a burner while
 * preserving prior or unknown state on /info failures and limiting $0 userRole checks.
 */
export async function fetchBurnerAccountSnapshot(
  infoClient: PerpsInfoClient,
  burner: Pick<PerpsBurnerMetadata, 'index' | 'address'>,
  prevSnapshot?: PerpsBurnerAccountSnapshot
): Promise<FetchBurnerSnapshotResult> {
  const [chRes, spotRes, ordersRes] = await Promise.allSettled([
    infoClient.fetchClearinghouseState(burner.address),
    infoClient.fetchSpotClearinghouseState(burner.address),
    infoClient.fetchFrontendOpenOrders(burner.address)
  ]);

  const chOk = chRes.status === 'fulfilled';
  const spotOk = spotRes.status === 'fulfilled';
  const ordersOk = ordersRes.status === 'fulfilled';
  const allOk = chOk && spotOk && ordersOk;

  if (!chOk && !spotOk && !ordersOk) {
    return { snapshot: prevSnapshot ?? null, ok: false };
  }

  if (!allOk && !prevSnapshot) {
    return { snapshot: null, ok: false };
  }

  const clearinghouse = chOk ? chRes.value : prevSnapshot!.clearinghouse;
  const spot = spotOk ? spotRes.value : null;
  const openOrders = ordersOk ? ordersRes.value : prevSnapshot!.openOrders;
  const spotUsdcUsd = spotOk
    ? (spot?.balances.find(b => b.coin.toUpperCase() === 'USDC')?.total ?? '0')
    : prevSnapshot!.spotUsdcUsd;
  const accountValueUsd = chOk ? (clearinghouse?.marginSummary.accountValue ?? '0') : prevSnapshot!.accountValueUsd;
  const withdrawableUsd = chOk ? (clearinghouse?.withdrawable ?? '0') : prevSnapshot!.withdrawableUsd;

  const hasWeight4FundsOrOrders =
    (clearinghouse != null &&
      (Math.abs(Number(clearinghouse.marginSummary.accountValue)) > PERPS_DUST_EXPOSURE_USD ||
        Math.abs(Number(clearinghouse.withdrawable)) > PERPS_DUST_EXPOSURE_USD ||
        (clearinghouse.assetPositions?.some(p => Math.abs(Number(p.position.szi)) > 0) ?? false))) ||
    (spot != null && (spot.balances?.some(b => Math.abs(Number(b.total)) > PERPS_DUST_EXPOSURE_USD) ?? false)) ||
    Math.abs(Number(spotUsdcUsd)) > PERPS_DUST_EXPOSURE_USD ||
    openOrders.length > 0;

  let userRole: PerpsUserRole;
  if (hasWeight4FundsOrOrders || prevSnapshot?.activated) {
    userRole = prevSnapshot?.userRole && prevSnapshot.userRole !== 'missing' ? prevSnapshot.userRole : 'user';
  } else if (tryAcquireUserRoleSlot()) {
    try {
      userRole = await infoClient.fetchUserRole(burner.address);
    } catch {
      userRole = prevSnapshot?.userRole ?? 'missing';
    }
  } else {
    userRole = prevSnapshot?.userRole ?? 'missing';
  }

  const snapshot: PerpsBurnerAccountSnapshot = {
    burnerIndex: burner.index,
    address: burner.address,
    userRole,
    activated: userRole !== 'missing',
    accountValueUsd,
    withdrawableUsd,
    spotUsdcUsd,
    clearinghouse,
    openOrders,
    updatedAt: Date.now()
  };

  return { snapshot, ok: allOk };
}

export interface RefreshBurnerSnapshotsInput {
  accountPublicKey: string;
  infoClient: PerpsInfoClient;
  burners: readonly PerpsBurnerMetadata[];
  apiUrl?: string | null;
  expectedLockEpoch?: number;
  isCancelled?: () => boolean;
}

/**
 * Fetches and applies fresh clearinghouse/spot/order snapshots for `burners`,
 * dropping stale writes when account or API URL scope changes.
 */
export async function refreshPerpsBurnerSnapshots({
  accountPublicKey,
  infoClient,
  burners,
  apiUrl,
  expectedLockEpoch = getPerpsLockEpoch(),
  isCancelled
}: RefreshBurnerSnapshotsInput): Promise<boolean> {
  if (!isPerpsAccountScopeActive(accountPublicKey, expectedLockEpoch, isCancelled)) {
    return false;
  }
  const results = await Promise.allSettled(
    burners.map(async burner => {
      const existingSnap = usePerpsStore.getState().burnerSnapshots[burner.index];
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;

      const result = await fetchBurnerAccountSnapshot(infoClient, burner, prevSnapshot);
      const latest = usePerpsStore.getState();
      const apiMismatch = Boolean(apiUrl) && Boolean(latest.hydratedApiUrl) && latest.hydratedApiUrl !== apiUrl;
      if (!isPerpsAccountScopeActive(accountPublicKey, expectedLockEpoch, isCancelled) || apiMismatch) {
        return false;
      }
      if (result.snapshot && result.snapshot !== prevSnapshot) {
        latest.applyBurnerSnapshot(result.snapshot);
      }
      return result.ok;
    })
  );

  return results.every(r => r.status === 'fulfilled' && r.value === true);
}

/**
 * Hydrates Perps burner exposure at router root once the wallet is unlocked so
 * Close-Only Safe Mode and Home position strips survive full browser reloads
 * without issuing Vault or HyperCore traffic for users who never opted in.
 */
export function usePerpsExposureBootstrap(
  ready: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot
): void {
  const perpsConfig = selectPerpsConfig(snapshot);
  const apiUrl = perpsConfig?.apiUrl;

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const store = usePerpsStore.getState();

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
    const currentStore = usePerpsStore.getState();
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
      store.setExposureChecking(false);
      return undefined;
    }

    const lockEpoch = getPerpsLockEpoch();
    const isWalletScopeActive = () => isPerpsWalletScopeActive(accountPublicKey, lockEpoch, () => cancelled);
    const isScopeActive = () => isPerpsAccountScopeActive(accountPublicKey, lockEpoch, () => cancelled);
    store.setExposureChecking(true);

    const scheduleRetry = (attempt: number) => {
      if (cancelled || attempt >= MAX_BOOTSTRAP_RETRIES) return;
      const delayMs = INITIAL_BOOTSTRAP_RETRY_DELAY_MS * 2 ** attempt;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (!isScopeActive()) return;
        void runAttempt(attempt + 1);
      }, delayMs);
    };

    const runAttempt = async (attempt: number): Promise<void> => {
      let shouldRetry = false;
      try {
        await usePerpsStore.getState().hydratePrefs();

        const activeTransfers = await syncActivePerpsTransfers(accountPublicKey, lockEpoch, () => cancelled);
        if (!isWalletScopeActive()) return;

        const { acceptedTermsVersion, hasRestoredBurners, exposureHydrated, hydratedAccountPublicKey, hydratedApiUrl } =
          usePerpsStore.getState();
        if (cancelled) return;
        if (!acceptedTermsVersion && !hasRestoredBurners && !activeTransfers) {
          usePerpsStore.getState().setHydratedAccountPublicKey(accountPublicKey, apiUrl);
          return;
        }
        if (exposureHydrated && hydratedAccountPublicKey === accountPublicKey && hydratedApiUrl === apiUrl) {
          return;
        }

        const signer = buildWalletPerpsSigner();
        let list: PerpsBurnerMetadata[];
        try {
          list = await signer.perpsListBurners(accountPublicKey);
        } catch (err) {
          if (!isWalletScopeActive()) return;
          if (isMissingEvmKeyError(err)) {
            const latest = usePerpsStore.getState();
            latest.setHydratedAccountPublicKey(accountPublicKey, apiUrl);
            latest.setBurnerLoadError('no-evm-key');
            latest.setHasActiveTransfers(false);
            shouldRetry = false;
            return;
          }
          throw err;
        }
        if (!isWalletScopeActive()) return;
        const perpsStore = usePerpsStore.getState();
        perpsStore.setHydratedAccountPublicKey(accountPublicKey, apiUrl);
        perpsStore.hydrateBurners(list);

        const infoClient = buildPerpsInfoClient({ apiUrl });
        const allOk = await refreshPerpsBurnerSnapshots({
          accountPublicKey,
          infoClient,
          burners: list,
          apiUrl,
          isCancelled: () => cancelled
        });

        if (!isScopeActive()) return;
        const latestState = usePerpsStore.getState();
        if (latestState.hydratedAccountPublicKey !== accountPublicKey || latestState.hydratedApiUrl !== apiUrl) {
          return;
        }

        if (allOk) {
          latestState.setExposureHydrated(true);
        } else {
          shouldRetry = true;
        }
      } catch {
        // Fail closed on network/Vault errors and retry up to MAX_BOOTSTRAP_RETRIES
        shouldRetry = !cancelled;
      } finally {
        if (isScopeActive()) {
          if (shouldRetry && attempt < MAX_BOOTSTRAP_RETRIES) {
            scheduleRetry(attempt);
          } else {
            usePerpsStore.getState().setExposureChecking(false);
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
  }, [ready, accountPublicKey, snapshot.status, apiUrl]);
}
