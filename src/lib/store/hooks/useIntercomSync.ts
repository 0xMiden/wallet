import { useEffect, useRef } from 'react';

import { MidenState } from 'lib/miden/types';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { hasExtensionRuntime, isExtension } from 'lib/platform';
import { primeCachedDisplayQuotes } from 'lib/prices/display-cache';
import { SyncData, WalletMessageType, WalletNotification, WalletStatus } from 'lib/shared/types';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';
import { loadTokenPriceAssets } from 'lib/token-list/runtime';

import { getIntercom, useWalletStore } from '../index';
import { updateBalancesFromSyncData } from '../utils/updateBalancesFromSyncData';

/**
 * Retry config for GetStateRequest. The MV3 service worker's cold-start
 * (WASM init + initial chain sync) can take tens of seconds on slow machines;
 * a fixed budget was the cause of #113 (popup white-screens with no recovery).
 */
const INITIAL_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 3_000; // cap of the exponential growth
const PER_ATTEMPT_TIMEOUT_MS = 3_000;
const WARN_AFTER_ATTEMPTS = 20; // ~1 min of failed retries — indicates a wedged SW

/**
 * Keep trying `fetchStateFromBackend` until it succeeds or `isCancelled`
 * returns true. Emits a single `console.warn` once `WARN_AFTER_ATTEMPTS` is
 * crossed so a permanently-wedged SW surfaces in logs / analytics instead of
 * spinning invisibly.
 */
async function retryFetchState(isCancelled: () => boolean): Promise<MidenState | null> {
  let backoffMs = INITIAL_BACKOFF_MS;
  let attempt = 0;
  let warned = false;
  while (!isCancelled()) {
    try {
      return await fetchStateFromBackend();
    } /* c8 ignore next 11 -- retry path exercised by fake-timers test */ catch (error) {
      if (isCancelled()) return null;
      attempt += 1;
      if (!warned && attempt >= WARN_AFTER_ATTEMPTS) {
        warned = true;
        console.warn(
          `[useIntercomSync] backend unresponsive after ${WARN_AFTER_ATTEMPTS} attempts; still retrying:`,
          error
        );
      }
      const wait = backoffMs;
      await new Promise(resolve => setTimeout(resolve, wait));
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    }
  }
  return null;
}

/**
 * Read the SW's last-broadcast sync snapshot from chrome.storage.local and
 * invoke `onData` with it if present and for the current account.
 */
/* c8 ignore start -- extension-only chrome.storage bridge */
function readSyncData(accountPublicKey: string, onData: (d?: SyncData) => void): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  // An extension reload or update orphans this page and its extension APIs throw from then on (#1593).
  if (!g.chrome?.storage?.local || !hasExtensionRuntime()) return onData();
  g.chrome.storage.local.get('miden_sync_data', (result: any) => {
    const syncData: SyncData | undefined = result?.miden_sync_data;
    onData(syncData?.accountPublicKey === accountPublicKey && matchesBalanceScope(syncData) ? syncData : undefined);
  });
}

function matchesBalanceScope({ balanceSnapshot: snapshot }: SyncData): boolean {
  return (
    snapshot?.network !== 'changed' &&
    snapshot?.effectiveNetwork === getEffectiveNetworkName() &&
    snapshot?.rpcUrl === getEffectiveRpcUrl() &&
    snapshot?.accountNonce !== undefined
  );
}

/**
 * One-shot balance rehydration from the SW's last sync snapshot.
 * Used on app mount so `useAllBalances` has something real to render
 * instead of falling back to DEFAULT_ZERO_MIDEN_BALANCE while the 3s poll
 * catches up.
 */
function traceBalancePrime<T>(stage: string, result: Promise<T>): Promise<T> {
  return result.finally(() => markSidebarStartup(`balance-prime-${stage}-end`));
}

async function rehydrateBalancesFromStorage(accountPublicKey: string, isCurrent: () => boolean): Promise<void> {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>(resolve => {
        readSyncData(accountPublicKey, syncData => {
          markSidebarStartup('balance-prime-storage-end');
          if (!syncData || !active || !isCurrent()) return resolve();
          const network = getEffectiveNetworkName();
          const current = () => active && isCurrent() && matchesBalanceScope(syncData);
          void Promise.all([
            traceBalancePrime(
              'balances',
              updateBalancesFromSyncData(accountPublicKey, syncData.vaultAssets, syncData.balanceSnapshot, current)
            ),
            traceBalancePrime(
              'quotes',
              primeCachedDisplayQuotes(isCurrent).catch(() => undefined)
            ),
            traceBalancePrime(
              'hidden',
              import('app/hooks/useHiddenTokens').then(({ primeHiddenTokens }) =>
                primeHiddenTokens(network, accountPublicKey)
              )
            ),
            traceBalancePrime(
              'token-list',
              loadTokenPriceAssets(network).catch(() => undefined)
            ),
            traceBalancePrime(
              'bridge-config',
              import('lib/remote-config/runtime').then(({ initBridgeConfig }) => initBridgeConfig())
            )
          ]).then(
            () => resolve(),
            error => {
              console.warn('[useIntercomSync] Initial balance rehydrate failed:', error);
              resolve();
            }
          );
        });
      }),
      new Promise<void>(resolve => (timer = setTimeout(resolve, 1_000)))
    ]);
  } catch (error) {
    console.warn('[useIntercomSync] Initial balance storage read failed:', error);
  } finally {
    active = false;
    clearTimeout(timer);
  }
}
/* c8 ignore stop */

async function publishState(state: MidenState, isCurrent: () => boolean, syncFromBackend: (state: MidenState) => void) {
  markSidebarStartup('intercom-state-received');
  const address = state.currentAccount?.publicKey;
  if (isExtension() && state.status === WalletStatus.Ready && address && !useWalletStore.getState().balances[address]) {
    markSidebarStartup('balance-preload-start');
    await rehydrateBalancesFromStorage(address, isCurrent);
    markSidebarStartup('balance-preload-end');
  }
  if (isCurrent()) {
    markSidebarStartup('intercom-state-published');
    syncFromBackend(state);
  }
}

/**
 * Hook that sets up synchronization between the Zustand store and the backend.
 * Should be used once at the root of the app.
 */
export function useIntercomSync() {
  const syncFromBackend = useWalletStore(s => s.syncFromBackend);
  const updateRevision = useRef(0);

  useEffect(() => {
    // The backend broadcasts `StateUpdated` once SW init completes (see
    // main.ts:start), which is caught by the subscriber below — either path
    // hydrates the store. Unbounded retry here is a belt-and-braces guarantee
    // that a missed broadcast or slow port setup never leaves the popup
    // permanently stuck (the failure mode in #113).
    let cancelled = false;
    const initialRevision = updateRevision.current;

    (async () => {
      markSidebarStartup('intercom-state-requested');
      const state = await retryFetchState(() => cancelled || initialRevision !== updateRevision.current);
      const isCurrent = () => !cancelled && initialRevision === updateRevision.current;
      if (state && isCurrent()) await publishState(state, isCurrent, syncFromBackend);
    })();

    return () => {
      cancelled = true;
    };
  }, [syncFromBackend]);

  useEffect(() => {
    // Subscribe to state updates from backend
    const intercom = getIntercom();

    const setSyncStatus = useWalletStore.getState().setSyncStatus;

    // Each StateUpdated broadcast launches a retry-wrapped refetch. A slow
    // retry from an earlier broadcast must not clobber the newer state, so we
    // cancel the previous loop's token on every new broadcast (and on unmount).
    let currentRefetchToken = { cancelled: false };

    const unsubscribe = intercom.subscribe((msg: WalletNotification) => {
      if (msg?.type === WalletMessageType.StateUpdated) {
        updateRevision.current += 1;
        currentRefetchToken.cancelled = true;
        const token = { cancelled: false };
        currentRefetchToken = token;
        void retryFetchState(() => token.cancelled).then(async state => {
          if (state && !token.cancelled) await publishState(state, () => !token.cancelled, syncFromBackend);
        });
      } else if (msg?.type === WalletMessageType.SyncCompleted) {
        // Service worker finished a sync cycle — update sync status
        setSyncStatus(false);
      }
    });

    return () => {
      currentRefetchToken.cancelled = true;
      unsubscribe();
    };
  }, [syncFromBackend]);

  // Poll balance data from chrome.storage.local (vault assets).
  // Notes are polled separately by useExtensionClaimableNotes.
  // Re-run when currentAccount changes so the first poll isn't wasted
  // (on mount, currentAccount is null until initial state fetch completes).
  const currentAccount = useWalletStore(s => s.currentAccount);

  /* c8 ignore start -- extension-only chrome.storage.local polling */
  useEffect(() => {
    if (!isExtension()) return;
    if (!currentAccount) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (!g.chrome?.storage?.local) return;
    // An extension reload or update orphans this page and its extension APIs throw from then on (#1593).
    if (!hasExtensionRuntime()) return;

    const accountPublicKey = currentAccount.publicKey;
    let active = true;
    const poll = () => {
      readSyncData(accountPublicKey, syncData => {
        if (!syncData || !active) return;
        // Note: we used to call `store().checkForNewNotes(noteIds)` here too.
        // `useNoteToastMonitor` (driven by `useClaimableNotes`) is now the single
        // authoritative source for new-note detection — having two racing paths
        // caused flaky toasts (spurious toasts when this poll landed before the
        // async `seenNoteIds` hydration resolved; missing toasts when custom-faucet
        // metadata arrived after Path A's notes had already been marked seen).
        // Convert vault assets → balances, update Zustand
        updateBalancesFromSyncData(
          accountPublicKey,
          syncData.vaultAssets,
          syncData.balanceSnapshot,
          () => active && matchesBalanceScope(syncData)
        ).catch(err => console.warn('[useIntercomSync] Balance update failed:', err));
      });
    };

    poll();
    const timer = setInterval(() => {
      if (!hasExtensionRuntime()) {
        clearInterval(timer);
        return;
      }
      poll();
    }, 3_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [currentAccount]);
  /* c8 ignore stop */
}

/**
 * Fetch state from backend — single attempt, bounded by
 * `PER_ATTEMPT_TIMEOUT_MS`. On timeout the underlying intercom request is
 * aborted via AbortController so the port listener is removed (otherwise the
 * extension port would accumulate dead listeners across retries — the intercom
 * port is long-lived and only recycled on disconnect).
 *
 * Callers that want to keep trying until the SW is ready should wrap this in
 * `retryFetchState` (see above).
 */
async function fetchStateFromBackend(): Promise<MidenState> {
  const intercom = getIntercom();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PER_ATTEMPT_TIMEOUT_MS);
  try {
    const res = await intercom.request({ type: WalletMessageType.GetStateRequest }, { signal: controller.signal });
    if (res?.type !== WalletMessageType.GetStateResponse) {
      throw new Error('Invalid response type');
    }
    if (res.state.backendInitialized === false) {
      throw new Error('Backend initialization pending');
    }
    return res.state;
  } finally {
    clearTimeout(timer);
  }
}

export { fetchStateFromBackend, retryFetchState };
