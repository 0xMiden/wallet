import { useEffect, useMemo, useRef } from 'react';

import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import { perpsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig } from 'lib/remote-config/values';

import { buildPerpsExchangeClient, type PerpsExchangeClient } from './exchange-client';
import type { PerpsFundingAdapter } from './funding/adapter';
import { buildDefaultPerpsFundingAdapters } from './funding/default-adapters';
import { reconcilePerpsTransfers } from './funding/reconciler';
import { buildPerpsInfoClient, type PerpsInfoClient } from './info-client';
import { buildWalletPerpsSigner } from './signing';
import { getPerpsLockEpoch, usePerpsStore } from './store';
import { createPendingSnapshotRefreshTracker } from './transfer-reconciler-core';
import {
  applyActivePerpsTransfers,
  isPerpsAccountScopeActive,
  queryActivePerpsTransfers,
  refreshPerpsBurnerSnapshots,
  syncActivePerpsTransfers
} from './use-perps-exposure-bootstrap';

const PERPS_RECONCILE_INTERVAL_MS = 15_000;

const inFlightReconcileByAccount = new Map<string, Promise<{ checked: number; updated: number }>>();
const pendingSnapshotRefreshAccounts = createPendingSnapshotRefreshTracker(getPerpsLockEpoch);
export interface SharedPerpsTransferReconcileInput {
  accountId: string;
  network: HyperliquidNetwork;
  closeOnly: boolean;
  adapters: readonly PerpsFundingAdapter[];
  infoClient: PerpsInfoClient;
  exchangeClient: PerpsExchangeClient;
  snapshot?: BridgeConfigSnapshot;
}

function shouldEnforceCloseOnlyFromSnapshot(snapshot?: BridgeConfigSnapshot): boolean {
  if (
    !snapshot ||
    snapshot.status !== 'ready' ||
    !snapshot.config?.features ||
    !snapshot.config.perps?.platforms ||
    !snapshot.geo
  ) {
    return false;
  }
  const availability = perpsTradeAvailability(snapshot);
  // Hold off Close-Only escalation while startup geo eligibility is still pending; enforce Safe Mode once settled or explicitly disabled.
  return availability.state === 'unavailable' && availability.reason !== 'pending';
}

async function refreshReconciledAccountSnapshots(opts: {
  accountId: string;
  infoClient: PerpsInfoClient;
  snapshot?: BridgeConfigSnapshot;
  lockEpoch: number;
}): Promise<boolean> {
  if (typeof opts.infoClient.fetchClearinghouseState !== 'function') {
    return true;
  }
  if (!isPerpsAccountScopeActive(opts.accountId, opts.lockEpoch)) {
    return true;
  }
  const initialStore = usePerpsStore.getState();
  const apiUrl = selectPerpsConfig(opts.snapshot)?.apiUrl ?? null;
  if (apiUrl && initialStore.hydratedApiUrl && initialStore.hydratedApiUrl !== apiUrl) {
    return true;
  }
  let burners = initialStore.burners;
  if (burners.length === 0) {
    const signer = buildWalletPerpsSigner();
    if (typeof signer.perpsListBurners !== 'function') {
      return true;
    }
    try {
      const list = await signer.perpsListBurners(opts.accountId);
      const latest = usePerpsStore.getState();
      if (
        !isPerpsAccountScopeActive(opts.accountId, opts.lockEpoch) ||
        (apiUrl && latest.hydratedApiUrl && latest.hydratedApiUrl !== apiUrl)
      ) {
        return true;
      }
      if (!latest.hydratedAccountPublicKey) {
        latest.setHydratedAccountPublicKey(opts.accountId, apiUrl);
      }
      latest.hydrateBurners(list);
      burners = list;
    } catch {
      return false;
    }
  }
  if (burners.length === 0) {
    return true;
  }
  return refreshPerpsBurnerSnapshots({
    accountPublicKey: opts.accountId,
    infoClient: opts.infoClient,
    burners,
    apiUrl
  });
}

async function finalizeSharedPerpsTransferReconcile(opts: {
  accountId: string;
  infoClient: PerpsInfoClient;
  snapshot?: BridgeConfigSnapshot;
  lockEpoch: number;
  reconciledUpdated: number;
  hadActiveTransfers: boolean;
}): Promise<void> {
  if (!isPerpsAccountScopeActive(opts.accountId, opts.lockEpoch)) {
    return;
  }
  if (
    !opts.reconciledUpdated &&
    !opts.hadActiveTransfers &&
    !pendingSnapshotRefreshAccounts.has(opts.accountId, opts.lockEpoch)
  ) {
    await syncActivePerpsTransfers(opts.accountId, opts.lockEpoch);
    return;
  }
  const nextActive = await queryActivePerpsTransfers(opts.accountId);
  if (!isPerpsAccountScopeActive(opts.accountId, opts.lockEpoch)) {
    return;
  }
  const clearedActive = opts.hadActiveTransfers && nextActive === false;
  if (
    opts.reconciledUpdated > 0 ||
    clearedActive ||
    pendingSnapshotRefreshAccounts.has(opts.accountId, opts.lockEpoch)
  ) {
    pendingSnapshotRefreshAccounts.mark(opts.accountId, opts.lockEpoch);
    // Refresh settled HyperCore balances before clearing hasActiveTransfers so hasAnyExposure/canOpenPerps never drop to false.
    const refreshOk = await refreshReconciledAccountSnapshots({
      accountId: opts.accountId,
      infoClient: opts.infoClient,
      snapshot: opts.snapshot,
      lockEpoch: opts.lockEpoch
    });
    if (isPerpsAccountScopeActive(opts.accountId, opts.lockEpoch)) {
      if (refreshOk) {
        pendingSnapshotRefreshAccounts.clear(opts.accountId, opts.lockEpoch);
      } else {
        usePerpsStore.getState().setExposureHydrated(false);
      }
    }
  }
  applyActivePerpsTransfers(opts.accountId, nextActive, opts.lockEpoch);
}
export function hasPendingPerpsSnapshotRefresh(accountId: string, lockEpoch = getPerpsLockEpoch()): boolean {
  return pendingSnapshotRefreshAccounts.has(accountId, lockEpoch);
}

/**
 * Serializes per-account Perps transfer reconciliation across router root and `/perps*`
 * screens and refreshes `hasActiveTransfers` after each pass.
 */
export function runSharedPerpsTransferReconcile(
  input: SharedPerpsTransferReconcileInput
): Promise<{ checked: number; updated: number }> {
  const lockEpoch = getPerpsLockEpoch();
  if (!isPerpsAccountScopeActive(input.accountId, lockEpoch)) {
    return Promise.resolve({ checked: 0, updated: 0 });
  }
  const effectiveCloseOnly = input.closeOnly || shouldEnforceCloseOnlyFromSnapshot(input.snapshot);
  const key = `${lockEpoch}:${input.accountId}:${effectiveCloseOnly ? 'closeOnly' : 'open'}`;
  const oppositeKey = `${lockEpoch}:${input.accountId}:${effectiveCloseOnly ? 'open' : 'closeOnly'}`;
  const existing = inFlightReconcileByAccount.get(key);
  if (existing) return existing;

  const oppositeInFlight = inFlightReconcileByAccount.get(oppositeKey);
  const effectiveInput = effectiveCloseOnly === input.closeOnly ? input : { ...input, closeOnly: effectiveCloseOnly };
  const hadActiveTransfers = usePerpsStore.getState().hasActiveTransfers;

  let reconciledUpdated = 0;
  let task!: Promise<{ checked: number; updated: number }>;
  task = (async () => {
    try {
      if (oppositeInFlight) {
        await oppositeInFlight.catch(() => undefined);
      }
      if (!isPerpsAccountScopeActive(input.accountId, lockEpoch)) {
        return { checked: 0, updated: 0 };
      }
      const result = await reconcilePerpsTransfers(effectiveInput);
      reconciledUpdated = result.updated;
      return result;
    } finally {
      try {
        await finalizeSharedPerpsTransferReconcile({
          accountId: input.accountId,
          infoClient: input.infoClient,
          snapshot: input.snapshot,
          lockEpoch,
          reconciledUpdated,
          hadActiveTransfers
        });
      } finally {
        if (inFlightReconcileByAccount.get(key) === task) {
          inFlightReconcileByAccount.delete(key);
        }
      }
    }
  })();

  inFlightReconcileByAccount.set(key, task);
  return task;
}

/**
 * Runs background transfer reconciliation at router root while unlocked so active
 * deposits/withdrawals and Hop 2 sweeps finish even after navigating off `/perps*`.
 */
export function usePerpsTransferReconciler(
  enabled: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot,
  closeOnly: boolean
): void {
  const perpsConfig = selectPerpsConfig(snapshot);
  const apiUrl = perpsConfig?.apiUrl;
  const isTestnet = Boolean(perpsConfig?.isTestnet);
  const activeApiUrl = enabled && accountPublicKey && snapshot.status === 'ready' ? apiUrl : undefined;

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const infoClient = useMemo(
    () => (activeApiUrl ? buildPerpsInfoClient({ apiUrl: activeApiUrl }) : null),
    [activeApiUrl]
  );

  const exchangeClient = useMemo(
    () =>
      infoClient && activeApiUrl
        ? buildPerpsExchangeClient({
            apiUrl: activeApiUrl,
            infoClient,
            signer: buildWalletPerpsSigner()
          })
        : null,
    [activeApiUrl, infoClient]
  );

  const fundingAdapters = useMemo(
    () => (infoClient && exchangeClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );

  useEffect(() => {
    if (!enabled || !accountPublicKey || snapshot.status !== 'ready' || !infoClient || !exchangeClient) {
      return undefined;
    }

    let cancelled = false;
    const lockEpoch = getPerpsLockEpoch();
    const network: HyperliquidNetwork = isTestnet ? 'testnet' : 'mainnet';
    const isScopeActive = () => isPerpsAccountScopeActive(accountPublicKey, lockEpoch, () => cancelled);

    const runPass = async () => {
      if (!isScopeActive()) return;
      let hasAcceptedTerms = Boolean(usePerpsStore.getState().acceptedTermsVersion);
      if (!hasAcceptedTerms) {
        await usePerpsStore.getState().hydratePrefs();
        if (!isScopeActive()) return;
        hasAcceptedTerms = Boolean(usePerpsStore.getState().acceptedTermsVersion);
      }

      const hadActiveTransfers = usePerpsStore.getState().hasActiveTransfers;
      const activeTransfers = await queryActivePerpsTransfers(accountPublicKey);
      if (!isScopeActive()) return;
      if (
        !hasAcceptedTerms &&
        !activeTransfers &&
        !hadActiveTransfers &&
        !pendingSnapshotRefreshAccounts.has(accountPublicKey, lockEpoch)
      ) {
        await syncActivePerpsTransfers(accountPublicKey, lockEpoch, () => cancelled);
        return;
      }

      await runSharedPerpsTransferReconcile({
        accountId: accountPublicKey,
        network,
        closeOnly,
        adapters: fundingAdapters,
        infoClient,
        exchangeClient,
        snapshot: snapshotRef.current
      }).catch(() => undefined);
    };

    void runPass();
    const timer = setInterval(() => {
      void runPass();
    }, PERPS_RECONCILE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [accountPublicKey, closeOnly, enabled, exchangeClient, fundingAdapters, infoClient, isTestnet, snapshot.status]);
}
