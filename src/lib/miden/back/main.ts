import { Runtime } from 'webextension-polyfill';

import { ensurePlatformUnlockStartup, getPlatformUnlockAvailability } from 'lib/extension/platform-unlock-startup';
import {
  hiddenTokenStorageKey,
  registerSidebarHomeCache,
  SIDEBAR_HOME_PORT,
  SIDEBAR_SYNC_VAULT_KEY,
  sidebarVaultProof,
  sidebarVisibilityKey
} from 'lib/extension/sidebar-home-cache';
import { WALLET_AUTOLOCK_TIME, WALLET_LAST_PAGE_CLOSURE_KEY } from 'lib/fixed-times';
import { isExtensionPagePort } from 'lib/intercom/extension-page';
import { isOffscreenDocumentSender } from 'lib/intercom/sender';
import { queueNoteImport } from 'lib/miden/activity';
import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import {
  CONNECTIVITY_CATEGORIES,
  applyConnectivityReport,
  hydrateConnectivityState,
  type ConnectivityCategory
} from 'lib/miden/activity/connectivity-state';
import * as Actions from 'lib/miden/back/actions';
import { APPROVAL_CONFIRMATION_TYPES } from 'lib/miden/back/approval-confirmation';
import { intercom, PublicError } from 'lib/miden/back/defaults';
import {
  getOpRecoveryVault,
  handleOffscreenSignRequest,
  handleOffscreenStageEvent,
  handleOffscreenSubmitGate,
  markOpStarted,
  midenClientProxy,
  reloadOffscreenEndpointOverrides,
  setRecoveryVaultReader
} from 'lib/miden/back/miden-client-proxy';
import {
  OFFSCREEN_CONNECTIVITY_EVENT,
  OFFSCREEN_OP_STARTED,
  OFFSCREEN_NATIVE_ASSET_EVENT,
  OFFSCREEN_PROVE_MARKER,
  OFFSCREEN_SIGN_REQUEST,
  OFFSCREEN_STAGE_EVENT,
  OFFSCREEN_SUBMIT_GATE,
  OFFSCREEN_TELEMETRY_EVENT,
  OFFSCREEN_TEST_AUTHORIZATION_STORAGE,
  OFFSCREEN_URL,
  SW_TARGET,
  type OffscreenSignRequest,
  type OffscreenTelemetryEvent
} from 'lib/miden/back/offscreen-codec';
import { isShieldPagePayload, shieldBackRouter, createDisabledShieldSnapshot } from 'lib/miden/back/shield-router';
import { store, toFront } from 'lib/miden/back/store';
import { doSync, resetSyncBackoffForEndpointChange } from 'lib/miden/back/sync-manager';
import { startTransactionProcessing, swSignCallback } from 'lib/miden/back/transaction-processor';
import { clearSyncFuseForEndpointChange } from 'lib/miden/front/sync-fuse';
import { pipelineKillIn, someInCauseChain } from 'lib/miden/sdk/sdk-error-code';
import { OFFSCREEN_RETAIN_RECOVERY_NOTES, OFFSCREEN_STORAGE_FAILURE } from 'lib/miden/sdk/storage-recovery-bridge';
import { parseSubmitEvidence } from 'lib/miden/sdk/submit-evidence';
import { handleTestAuthorizationStorage } from 'lib/miden/sdk/test-authorization-storage';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import {
  assertWalletStorageAvailable,
  beginStartupProbe,
  getWalletStorageFailure,
  markWalletStorageUnavailable,
  onWalletStorageChanged,
  WalletStorageUnavailableError
} from 'lib/miden/storage-health';
import { retireGuardianWritesForEndpointChange } from 'lib/miden/sync-backoff';
import {
  getEffectiveNetworkName,
  loadEndpointOverrides,
  subscribeEffectiveEndpoints
} from 'lib/miden-chain/effective-endpoints';
import {
  cacheScope,
  captureNativeAssetSnapshot,
  primeNativeAssetId,
  recordSyncedFeeFaucetId
} from 'lib/miden-chain/native-asset';
import { isExtension } from 'lib/platform';
import { parsePlatformAuthCredential, parsePlatformUnlockCommand } from 'lib/platform-auth/protocol';
import { PLATFORM_RESET_STORAGE_KEY, type PlatformAuthCredential } from 'lib/platform-auth/types';
import { getBridgeConfigSnapshot, initBridgeConfig, subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';
import {
  ReportTelemetryEventRequest,
  type SyncData,
  WalletMessageType,
  WalletRequest,
  WalletResponse,
  WalletStatus
} from 'lib/shared/types';
import { evaluateHardUpdateBreakpoint, getCurrentWalletVersion } from 'lib/update/hard-breakpoint';
import { logger } from 'shared/logger';

import { TRANSACTION_STAGES, type ITransactionStage } from '../db/types';
import { NoteExportType } from '../sdk/constants';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  resetMidenClient,
  withWasmClientLock
} from '../sdk/miden-client';
import { countNoteDeliveryWrite } from '../transaction/helper';
import { MidenMessageType } from '../types';

// frontStore is initialized lazily inside start() because with Vite's TLA stripping,
// `store` may not be initialized at module scope evaluation time.
let frontStore: ReturnType<typeof store.map> | null = null;

// Settles once start() has hydrated the endpoint override and the bridge config, which handlers read synchronously.
let startupHydration: Promise<void> = Promise.resolve();
let startupHydrated = false;
let sidebarHomeInvalidation: ((revokePublishers?: boolean) => void) | undefined;
let sidebarReadCacheClear: (() => void) | undefined;
let locksPending = 0;
const wiredSidePanelDisconnectPorts = new WeakSet<Runtime.Port>();
let shieldConfigUnsubscribe: (() => void) | null = null;
let lastShieldEnabled = false;

function parseStoredVaultProof(value: unknown): ReturnType<typeof sidebarVaultProof> {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    accountId?: unknown;
    rpcUrl?: unknown;
    effectiveNetwork?: unknown;
    vaultKey?: unknown;
  };
  if (
    typeof candidate.accountId !== 'string' ||
    typeof candidate.rpcUrl !== 'string' ||
    typeof candidate.effectiveNetwork !== 'string' ||
    typeof candidate.vaultKey !== 'string'
  ) {
    return null;
  }
  return {
    accountId: candidate.accountId,
    rpcUrl: candidate.rpcUrl,
    effectiveNetwork: candidate.effectiveNetwork,
    vaultKey: candidate.vaultKey
  };
}

function createSidebarCanReadStorage(
  getActiveHiddenKey: () => string | null,
  onHiddenTokenChange: () => void,
  onStorageCleared: () => void
) {
  type BatchOutcome = 'ok' | 'raced' | 'cleared' | 'error';
  const BASE_TRACKED_KEYS = [WALLET_LAST_PAGE_CLOSURE_KEY, SIDEBAR_SYNC_VAULT_KEY, PLATFORM_RESET_STORAGE_KEY] as const;
  const trackedKeys = new Set<string>(BASE_TRACKED_KEYS);
  const cache = new Map<string, unknown>();
  const pending = new Map<string, Promise<BatchOutcome>>();
  const keyVersions = new Map<string, number>();
  const inFlightCounts = new Map<string, number>();
  let clearVersion = 0;

  const canCache =
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.onChanged?.addListener === 'function' &&
    typeof chrome.storage?.local?.get === 'function';

  const evictMidenSyncData = () => {
    trackedKeys.delete('miden_sync_data');
    cache.delete('miden_sync_data');
  };

  const pruneStaleHiddenKeys = (activeHiddenKey: string | null) => {
    for (const key of trackedKeys) {
      if (key.startsWith('hidden-tokens:v1:') && key !== activeHiddenKey) {
        trackedKeys.delete(key);
      }
    }
    for (const key of cache.keys()) {
      if (key.startsWith('hidden-tokens:v1:') && key !== activeHiddenKey) {
        cache.delete(key);
      }
    }
  };

  const shouldSkipCaching = (key: string) =>
    (key === 'miden_sync_data' && cache.get(SIDEBAR_SYNC_VAULT_KEY) !== undefined) ||
    (key.startsWith('hidden-tokens:v1:') && key !== getActiveHiddenKey());

  const clear = () => {
    cache.clear();
    pending.clear();
    trackedKeys.clear();
    for (const key of BASE_TRACKED_KEYS) trackedKeys.add(key);
    clearVersion++;
  };

  if (canCache) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || typeof changes !== 'object') return;
      const changedKeys = Object.keys(changes);
      if (changedKeys.length === 0) {
        clear();
        onStorageCleared();
        return;
      }
      const vaultChange = Object.prototype.hasOwnProperty.call(changes, SIDEBAR_SYNC_VAULT_KEY)
        ? Reflect.get(changes, SIDEBAR_SYNC_VAULT_KEY)
        : undefined;
      if (
        vaultChange &&
        typeof vaultChange === 'object' &&
        'newValue' in vaultChange &&
        Reflect.get(vaultChange, 'newValue') !== undefined
      ) {
        evictMidenSyncData();
      }
      const activeHiddenKey = getActiveHiddenKey();
      pruneStaleHiddenKeys(activeHiddenKey);
      let hiddenChanged = false;
      for (const key of changedKeys) {
        if (key === activeHiddenKey) hiddenChanged = true;
        if (inFlightCounts.has(key)) {
          keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
        }
        if (trackedKeys.has(key) || cache.has(key) || key === activeHiddenKey) {
          trackedKeys.add(key);
          const change = Reflect.get(changes, key);
          if (change && typeof change === 'object' && 'newValue' in change) {
            cache.set(key, Reflect.get(change, 'newValue'));
          } else {
            // Removals omit newValue; store undefined so absent stays distinct from uncached.
            cache.set(key, undefined);
          }
        }
      }
      if (hiddenChanged) {
        onHiddenTokenChange();
      }
    });
  }

  const pickRawKeys = (raw: unknown, keys: readonly string[]): Record<string, unknown> | null => {
    if (!raw || typeof raw !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      out[key] = Object.prototype.hasOwnProperty.call(raw, key) ? Reflect.get(raw, key) : undefined;
    }
    return out;
  };

  const readFromCache = (keys: readonly string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of keys) out[key] = cache.get(key);
    return out;
  };

  const readUncachedDirect = async (
    directKeys: readonly string[],
    startClearVersion: number
  ): Promise<Record<string, unknown> | null> => {
    try {
      const picked = pickRawKeys(await chrome.storage.local.get([...directKeys]), directKeys);
      if (!picked || clearVersion !== startClearVersion) return null;
      return picked;
    } catch {
      return null;
    }
  };

  const fetchBatch = (keys: string[], batchClearVersion: number): Promise<BatchOutcome> => {
    const batchKeyVersions = new Map<string, number>();
    for (const key of keys) {
      batchKeyVersions.set(key, keyVersions.get(key) ?? 0);
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1);
    }
    let promise!: Promise<BatchOutcome>;
    let settled = false;
    promise = (async () => {
      try {
        const picked = pickRawKeys(await chrome.storage.local.get(keys), keys);
        if (!picked) return 'error';
        if (clearVersion !== batchClearVersion) return 'cleared';
        let hasUncachedRace = false;
        for (const key of keys) {
          if (shouldSkipCaching(key)) {
            trackedKeys.delete(key);
            cache.delete(key);
            continue;
          }
          if ((keyVersions.get(key) ?? 0) !== batchKeyVersions.get(key)) {
            if (!cache.has(key)) {
              hasUncachedRace = true;
            }
            continue;
          }
          cache.set(key, picked[key]);
        }
        return hasUncachedRace ? 'raced' : 'ok';
      } catch {
        return 'error';
      } finally {
        settled = true;
        for (const key of keys) {
          const remaining = (inFlightCounts.get(key) ?? 1) - 1;
          if (remaining > 0) {
            inFlightCounts.set(key, remaining);
          } else {
            inFlightCounts.delete(key);
            keyVersions.delete(key);
          }
          if (pending.get(key) === promise) {
            pending.delete(key);
          }
        }
      }
    })();
    if (!settled && clearVersion === batchClearVersion) {
      for (const key of keys) {
        pending.set(key, promise);
      }
    }
    return promise;
  };

  const read = async (keys: readonly string[]): Promise<Record<string, unknown> | null> => {
    if (!canCache) {
      if (typeof chrome === 'undefined' || typeof chrome.storage?.local?.get !== 'function') return null;
      try {
        return pickRawKeys(await chrome.storage.local.get([...keys]), keys);
      } catch {
        return null;
      }
    }

    const startClearVersion = clearVersion;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cacheableKeys: string[] = [];
      for (const key of keys) {
        if (!shouldSkipCaching(key)) {
          trackedKeys.add(key);
          cacheableKeys.push(key);
        }
      }

      const waitBatches = new Set<Promise<BatchOutcome>>();
      for (const key of cacheableKeys) {
        if (!cache.has(key)) {
          const inflight = pending.get(key);
          if (inflight) waitBatches.add(inflight);
        }
      }
      if (waitBatches.size > 0) {
        const outcomes = await Promise.all(waitBatches);
        if (clearVersion !== startClearVersion || outcomes.includes('cleared') || outcomes.includes('error')) {
          return null;
        }
      }

      const missing: string[] = [];
      for (const key of keys) {
        if (shouldSkipCaching(key)) {
          trackedKeys.delete(key);
        } else if (!cache.has(key)) {
          missing.push(key);
        }
      }
      if (missing.length > 0) {
        const outcome = await fetchBatch(missing, startClearVersion);
        if (clearVersion !== startClearVersion || outcome === 'cleared' || outcome === 'error') {
          return null;
        }
        if (outcome === 'raced') {
          continue;
        }
      }

      const cachedKeys = keys.filter(key => cache.has(key));
      const uncachedKeys = keys.filter(key => !cache.has(key));
      const result = readFromCache(cachedKeys);
      if (uncachedKeys.length > 0) {
        const direct = await readUncachedDirect(uncachedKeys, startClearVersion);
        if (!direct) return null;
        Object.assign(result, direct);
      }
      return result;
    }
    return null;
  };

  const prime = (keys: readonly string[]) => {
    if (!canCache) return;
    void read(keys);
  };

  return { read, prime, clear };
}

function afterInitialStartup(action: () => void) {
  if (startupHydrated) action();
  else void startupHydration.then(action).catch(() => undefined);
}

export async function start() {
  console.log('Miden background script started');
  // Before any await: the probe must not queue behind Dexie work a stalled browser never finishes.
  beginStartupProbe();
  startupHydrated = false;
  let hydrated: () => void = () => undefined;
  let startupFailed: (error: unknown) => void = () => undefined;
  startupHydration = new Promise<void>((resolve, reject) => {
    hydrated = () => {
      startupHydrated = true;
      resolve();
    };
    startupFailed = reject;
  });
  void startupHydration.catch(() => undefined);
  // Registered first so no message is missed; it dispatches only once startupHydration settles.
  shieldBackRouter.setBroadcast(state => {
    if (!isBurnerShieldEnabled()) return;
    intercom.broadcast({ type: WalletMessageType.ShieldTabStateUpdated, state });
  });
  intercom.onRequest(dispatchWhenHydrated);
  intercom.onNotFound(confirmationRequestNotFound);
  registerOffscreenSignHandler();
  onWalletStorageChanged(() => intercom.broadcast({ type: WalletMessageType.StateUpdated }));
  try {
    await ensurePlatformUnlockStartup();
  } catch (error) {
    startupFailed(error);
    throw error;
  }

  // The connectivity snapshot is in-memory and therefore empty on every MV3 wake,
  // but its storage mirror — the copy the popup actually renders — is durable. Seed
  // the snapshot FROM the mirror so the two agree: otherwise the mutators' "already
  // clear" short-circuit swallows the clear that would repair a stale mirrored issue
  // and the banner latches an outage that has already recovered.
  //
  // Hydrating rather than blanking the mirror, because the categories cannot be
  // re-established quickly. `node`/`network` need THREE more consecutive sync
  // failures (sync-manager's MAX_CONSECUTIVE_SYNC_FAILURES), each up to its 30s
  // watchdog and spaced by the circuit breaker's 30s–5min backoff — and that streak
  // counter is SW-module state this same wake resets to zero, against at most TWO
  // syncs per wake with the popup closed (setupSyncManager's initial one and the
  // alarm's, which `doSync` may even coalesce into one), so three is never reached.
  // `prover` is worse: nothing probes it, so a blanked prover banner returns only on
  // the user's next delegated prove, which may never come — while
  // `transaction/index.ts` requeues a guardian send on a prover outage and relies on
  // that banner to explain the wait. Blanking would also un-dismiss a banner the user
  // dismissed, via the `!merged[category].active` cleanup in `use-connectivity-state`.
  //
  // Runs AFTER `registerOffscreenSignHandler()` — which must stay synchronous with SW
  // start so an inbound message can't miss it — and hydration yields a category to any
  // observation that lands during its read, so an offscreen report arriving mid-load
  // wins over the pre-restart mirror.
  await hydrateConnectivityState();

  // NOTE: The Vite sw-patches plugin injects await init_*() calls here
  // (between intercom registration and Actions.init)

  // Apply any developer endpoint override before any client/vault init reads
  // endpoints. Must run before primeNativeAssetId() below — its cache keys
  // are derived from getEffectiveNetworkName() at call time.
  // Then the bridge config, which synchronous readers here (bridge-in matching, spend valuation) need. Requests wait
  // for both through dispatchWhenHydrated; both read storage only and never wait for the network.
  try {
    await loadEndpointOverrides();
    await initBridgeConfig();
    lastShieldEnabled = isBurnerShieldEnabled();
    shieldConfigUnsubscribe?.();
    shieldConfigUnsubscribe = subscribeBridgeConfig(() => {
      const nextEnabled = isBurnerShieldEnabled();
      if (lastShieldEnabled && !nextEnabled) {
        shieldBackRouter.resetSession();
      }
      lastShieldEnabled = nextEnabled;
    });
  } finally {
    hydrated();
  }

  await Actions.init();

  // E2E-only (dead-stripped in prod): expose the swap taker discovery + fill in
  // the SW, where the vault signs through the realm signer Actions.init installed.
  if (process.env.MIDEN_E2E_TEST === 'true') {
    const { installSwapConsumeHooks } = await import('lib/miden/swap/test-hooks');
    installSwapConsumeHooks();
    const { installBridgeInTestHooks } = await import('lib/miden/activity/bridge-in-test-hooks');
    installBridgeInTestHooks();
    const { installEarnTestHooks } = await import('lib/miden/activity/earn-test-hooks');
    installEarnTestHooks();
    const { setFeeFaucetIdForTest } = await import('lib/miden-chain/effective-endpoints');
    (globalThis as { __TEST_SET_FEE_FAUCET__?: (id: string) => Promise<void> }).__TEST_SET_FEE_FAUCET__ = async (
      id: string
    ) => {
      await setFeeFaucetIdForTest(id);
      // The SW and offscreen each have their own client singleton, built with
      // the fee faucet at create time. Both may already exist (boot discovery,
      // idle sync) before the harness injects the genesis id.
      await resetMidenClient();
      await reloadOffscreenEndpointOverrides();
      primeNativeAssetId();
    };
  }

  // Native asset ID is network-wide on-chain state — prime discovery here so
  // the first balance / metadata consumer after SW start already has it cached.
  // Cheap (one RPC round-trip on cache miss, no-op on hit).
  primeNativeAssetId();

  sidebarHomeInvalidation = undefined;
  sidebarReadCacheClear = undefined;
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.onConnect?.addListener === 'function') {
    let storageUnavailableForSidebar = false;
    let notifyInvalidate: (revokePublishers?: boolean) => void = () => undefined;
    const syncSidebarStorageHealth = () => {
      void getWalletStorageFailure()
        .then(failure => {
          const unavailable = Boolean(failure);
          if (unavailable === storageUnavailableForSidebar) return;
          storageUnavailableForSidebar = unavailable;
          if (unavailable) notifyInvalidate(true);
        })
        .catch(() => {
          if (storageUnavailableForSidebar) return;
          storageUnavailableForSidebar = true;
          notifyInvalidate(true);
        });
    };
    syncSidebarStorageHealth();
    onWalletStorageChanged(syncSidebarStorageHealth);
    const getSidebarScope = () => {
      const state = store.getState();
      const config = getBridgeConfigSnapshot();
      if (
        locksPending ||
        storageUnavailableForSidebar ||
        state.status !== WalletStatus.Ready ||
        !state.vault ||
        !state.currentAccount ||
        !config.hydrated ||
        !config.config ||
        (config.geo?.state === 'ready' && !config.geo.allowed.wallet) ||
        evaluateHardUpdateBreakpoint(getCurrentWalletVersion(), config.config.updates?.hardBreakpoints)
      ) {
        return null;
      }
      return {
        accountId: state.currentAccount.publicKey,
        session: state.vault,
        network: cacheScope(),
        networkName: getEffectiveNetworkName()
      };
    };

    const sidebarStorage = createSidebarCanReadStorage(
      () => {
        const accountId = store.getState().currentAccount?.publicKey;
        return accountId ? hiddenTokenStorageKey(getEffectiveNetworkName(), accountId) : null;
      },
      () => notifyInvalidate(false),
      () => notifyInvalidate(true)
    );
    sidebarReadCacheClear = sidebarStorage.clear;

    const handleSidebarHomeConnect = registerSidebarHomeCache(
      getSidebarScope,
      invalidate => {
        notifyInvalidate = invalidate;
        const handleInvalidate = (revokePublishers = true) => {
          if (revokePublishers) sidebarStorage.clear();
          invalidate(revokePublishers);
        };
        sidebarHomeInvalidation = handleInvalidate;
        store.watch(() => {
          const state = store.getState();
          if (state.status !== WalletStatus.Ready || !state.vault) {
            sidebarStorage.clear();
          }
          invalidate(false);
        });
        subscribeEffectiveEndpoints(() => handleInvalidate(true));
        subscribeBridgeConfig(() => invalidate(false));
      },
      async (accountId, vaultKey, visibilityKey) => {
        const hiddenKey = hiddenTokenStorageKey(getEffectiveNetworkName(), accountId);
        const stored = await sidebarStorage.read([
          WALLET_LAST_PAGE_CLOSURE_KEY,
          SIDEBAR_SYNC_VAULT_KEY,
          PLATFORM_RESET_STORAGE_KEY,
          hiddenKey
        ]);
        if (!stored || stored[PLATFORM_RESET_STORAGE_KEY] !== undefined) return false;
        // Older stores have no compact proof until the next successful sync write.
        let proof = parseStoredVaultProof(stored[SIDEBAR_SYNC_VAULT_KEY]);
        if (stored[SIDEBAR_SYNC_VAULT_KEY] === undefined) {
          const fallback = await sidebarStorage.read(['miden_sync_data']);
          if (!fallback) return false;
          proof = sidebarVaultProof(fallback.miden_sync_data as SyncData | undefined);
        }
        const age = Date.now() - Number(stored[WALLET_LAST_PAGE_CLOSURE_KEY]);
        return (
          Number.isFinite(age) &&
          age >= 0 &&
          age < WALLET_AUTOLOCK_TIME &&
          proof?.accountId === accountId &&
          `${proof.rpcUrl}|${proof.effectiveNetwork}` === cacheScope() &&
          proof.vaultKey === vaultKey &&
          sidebarVisibilityKey(stored[hiddenKey]) === visibilityKey
        );
      }
    );

    const connectSidebarHome = (port: chrome.runtime.Port) => {
      const connectResult = handleSidebarHomeConnect(port);
      if (
        port.name === SIDEBAR_HOME_PORT &&
        chrome.runtime.id &&
        port.sender?.id === chrome.runtime.id &&
        port.sender.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL('sidepanel.html')
      ) {
        const scope = getSidebarScope();
        if (scope) {
          sidebarStorage.prime([
            WALLET_LAST_PAGE_CLOSURE_KEY,
            SIDEBAR_SYNC_VAULT_KEY,
            PLATFORM_RESET_STORAGE_KEY,
            hiddenTokenStorageKey(scope.networkName, scope.accountId)
          ]);
        }
      }
      return connectResult;
    };
    Reflect.set(globalThis, '__midenSidebarHomeConnect', connectSidebarHome);
  }

  frontStore = store.map(toFront);
  frontStore.watch(() => {
    intercom.broadcast({ type: WalletMessageType.StateUpdated });
  });
  // Force frontend to re-fetch state now that everything is initialized
  intercom.broadcast({ type: WalletMessageType.StateUpdated });
}

// Guard so a repeated start() (defensive) doesn't stack duplicate listeners.
let offscreenSignHandlerRegistered = false;

/**
 * The stage names as a runtime set, for validating a stamp that arrived over the
 * extension message bus.
 *
 * Built from {@link TRANSACTION_STAGES} — the tuple `ITransactionStage` is derived
 * from — so a stage added to the union is accepted here with no second edit and
 * cannot drift.
 */
const TRANSACTION_STAGE_NAMES: ReadonlySet<string> = new Set<string>(TRANSACTION_STAGES);

/**
 * Runtime membership test for an inbound stage stamp.
 *
 * The listener below types its message loosely, declaring `stage?: ITransactionStage`
 * — a claim about a value the compiler never saw, since it arrives off the message
 * bus. A bare `typeof m.stage === 'string'` therefore type-checks as a narrowing but
 * validates nothing: ANY string would be written to the transaction row as its stage,
 * where the generating-transaction screen reads it to pick the active step and (on a
 * Failed row) to pin the step that failed. Check the value, not just its type.
 */
const isTransactionStage = (value: unknown): value is ITransactionStage =>
  typeof value === 'string' && TRANSACTION_STAGE_NAMES.has(value);

/**
 * The connectivity categories as a runtime set, for validating a report that
 * arrived over the extension message bus. Built from the canonical
 * {@link CONNECTIVITY_CATEGORIES} list so a new category needs no second edit.
 */
const CONNECTIVITY_CATEGORY_NAMES: ReadonlySet<string> = new Set<string>(CONNECTIVITY_CATEGORIES);

/**
 * Runtime membership test for an inbound connectivity report — a VALUE check for
 * the same reason {@link isTransactionStage} is one: the message's declared type
 * is a claim about bytes the compiler never saw, and an unchecked string would be
 * written into the snapshot as a category the banner then has to render.
 */
const isConnectivityCategory = (value: unknown): value is ConnectivityCategory =>
  typeof value === 'string' && CONNECTIVITY_CATEGORY_NAMES.has(value);

/**
 * Register the SW-side reverse-IPC sign listener (issue #260, slice 5, design §2.4).
 *
 * When the flag-on offscreen write reaches its execute step, the offscreen
 * client's `keystore.sign` stub posts an `OFFSCREEN_SIGN_REQUEST` (targeted at
 * the SW). The SW signs via `swSignCallback` — the SAME vault signer the inline
 * path uses — and responds with raw signature bytes; the reverse-IPC handler
 * also pauses/re-arms the op's deadline and records a locked-mid-sign reason so
 * the consume DEFERS (issue #313). Only bytes cross; no SDK handle.
 *
 * This rides a raw `chrome.runtime.onMessage` listener (like the offscreen
 * prover's `OFFSCREEN_READY`), distinct from the intercom hub. The tight
 * `target === 'sw' && type === OFFSCREEN_SIGN_REQUEST` guard means every other
 * message (intercom traffic, `OFFSCREEN_READY`, `OFFSCREEN_CALL` responses)
 * falls straight through. No-op when `chrome.runtime.onMessage` is unavailable
 * (non-extension bundles), where the offscreen flag is hardcoded off anyway.
 */
/** Storage key holding the offscreen realm's `[prove-timing]` trail. Mirrors
 * `proveMarkerStorageKey('offscreen')` in `lib/miden/sdk/prove-telemetry`, and is
 * read by the E2E harness's prove-telemetry probe. */
const OFFSCREEN_PROVE_MARKER_KEY = 'miden_prove_markers_offscreen';
/** Bound matching the recording realm's own ring, so the key cannot grow without limit. */
const OFFSCREEN_PROVE_MARKER_CAPACITY = 200;

/** Serializes the read-append-write cycles so a burst of markers cannot have two
 * of them interleave and drop each other's additions. */
let proveMarkerQueue: Promise<void> = Promise.resolve();

/**
 * Append one offscreen marker to the SW-owned trail.
 *
 * Best-effort throughout — this is diagnostics arriving from the prove path, and it
 * must never be able to fail a write.
 */
function appendOffscreenProveMarker(ts: number, line: string): void {
  proveMarkerQueue = proveMarkerQueue
    .then(async () => {
      const local = chrome?.storage?.local;
      if (!local?.get || !local?.set) return;
      const raw = (await local.get(OFFSCREEN_PROVE_MARKER_KEY))?.[OFFSCREEN_PROVE_MARKER_KEY];
      const existing = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
      const next = [...existing, `${ts}|${line}`].slice(-OFFSCREEN_PROVE_MARKER_CAPACITY);
      await local.set({ [OFFSCREEN_PROVE_MARKER_KEY]: next });
    })
    .catch(() => {});
}

setRecoveryVaultReader(() => store.getState().vault);

function registerOffscreenSignHandler(): void {
  if (offscreenSignHandlerRegistered) return;
  if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage?.addListener) return;
  offscreenSignHandlerRegistered = true;
  chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse: (r?: unknown) => void) => {
    // A SW-targeted message is an OFFSCREEN_SIGN_REQUEST, an OFFSCREEN_OP_STARTED,
    // an OFFSCREEN_STAGE_EVENT or an OFFSCREEN_CONNECTIVITY_EVENT (distinct `type`
    // literals), so type `m` loosely and discriminate on `type` below.
    const m = msg as
      | {
          target?: string;
          type?: string;
          op_id?: string;
          sign_id?: string;
          publicKeyB64?: unknown;
          signingInputsB64?: unknown;
          stage?: ITransactionStage;
          action?: unknown;
          evidence?: unknown;
          category?: ConnectivityCategory;
          active?: boolean;
          ts?: number;
          line?: string;
          id?: unknown;
          scope?: unknown;
          notes?: unknown;
        }
      | undefined;
    if (m?.target !== SW_TARGET) return false;
    // Only this extension's offscreen document, the one sender of `target: 'sw'`
    // messages, so another extension, a content script or another extension page
    // is refused. `chrome.runtime.onMessage` is not private to the extension: with
    // no `externally_connectable` declared, other EXTENSIONS may send here, and our
    // own content scripts carry our id. Everything below this line trusts its
    // message (the op-started signal arms a write deadline, the sign request
    // reaches the vault), so the check sits above all branches rather than on the
    // one that happens to be newest.
    //
    // Fails CLOSED, including on a sender with no id or no url at all. Chrome
    // populates both on every message from the offscreen document, so an absent
    // one is not a legitimate caller this would be excluding, and a security check
    // whose default is to allow is one that stops working the moment something
    // upstream changes shape.
    if (!isOffscreenDocumentSender(sender, chrome.runtime.id, chrome.runtime.getURL(OFFSCREEN_URL))) return false;
    if (m.type === OFFSCREEN_STORAGE_FAILURE) {
      void markWalletStorageUnavailable().then(() => sendResponse(true));
      return true;
    }
    if (m.type === OFFSCREEN_RETAIN_RECOVERY_NOTES) {
      const { notes, scope, op_id } = m;
      if (
        typeof op_id !== 'string' ||
        typeof scope !== 'string' ||
        !Array.isArray(notes) ||
        notes.length > 32 ||
        notes.some(note => typeof note !== 'string' || note.length > 1024 * 1024)
      )
        return false;
      const expectedVault = getOpRecoveryVault(op_id);
      if (!expectedVault) {
        sendResponse(false);
        return true;
      }
      void startupHydration
        .then(() => import('./storage-recovery'))
        .then(({ retainWalletNotes }) => retainWalletNotes(notes, scope, expectedVault))
        .then(
          () => sendResponse(true),
          () => sendResponse(false)
        );
      return true;
    }
    if (m.type === OFFSCREEN_TEST_AUTHORIZATION_STORAGE) {
      if (process.env.MIDEN_E2E_TEST !== 'true' || sender.url !== chrome.runtime.getURL(OFFSCREEN_URL)) return false;
      void handleTestAuthorizationStorage(msg).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (m.type === OFFSCREEN_NATIVE_ASSET_EVENT) {
      if (typeof m.id !== 'string' || !/^0x[0-9a-fA-F]{30}$/.test(m.id) || typeof m.scope !== 'string') return false;
      const id = m.id;
      const scope = m.scope;
      void startupHydration
        .then(async () => {
          if (scope !== cacheScope()) return false;
          return recordSyncedFeeFaucetId(id, captureNativeAssetSnapshot(scope));
        })
        .then(
          ok => sendResponse({ ok }),
          error => {
            console.warn('offscreen fee identity publication failed', error);
            sendResponse({ ok: false });
          }
        );
      return true;
    }
    // Execution-start signal (issue #260 flip-prep #3): the op named by `op_id`
    // has won the offscreen WASM mutex and is about to execute — arm its write
    // deadline now. Fire-and-forget: no async response, so don't hold the port.
    if (m.type === OFFSCREEN_OP_STARTED) {
      if (typeof m.op_id === 'string') {
        const opId = m.op_id;
        afterInitialStartup(() => markOpStarted(opId));
      }
      return false;
    }
    // Per-step stage stamp (PR #524): the offscreen write named by `op_id` entered
    // `stage`. Forward it to that op's registered callback, which stamps the
    // transaction row so the generating-transaction screen can show a duration per
    // step. Fire-and-forget like the start signal — no response, so don't hold the
    // port; the handler itself swallows an unknown op and a throwing callback.
    // `isTransactionStage` is a VALUE check, not just a type check — see its doc.
    if (m.type === OFFSCREEN_STAGE_EVENT) {
      if (typeof m.op_id === 'string' && isTransactionStage(m.stage)) {
        // Malformed evidence parses to undefined and the crossing is still recorded, as an evidence-less entry (#1081).
        const { op_id, stage } = m;
        const evidence = parseSubmitEvidence(m.evidence);
        afterInitialStartup(() => handleOffscreenStageEvent(op_id, stage, evidence));
      }
      return false;
    }
    // Connectivity report from the offscreen realm. That realm executes the writes,
    // so it — not the SW — observes prover health, but the connectivity snapshot is
    // module-scoped and mirrors to ONE storage key, so it reports here instead of
    // writing that key itself (issue #260; see `setConnectivityReporter`). Applying
    // it ONE CATEGORY at a time keeps the SW the single writer, so the two realms'
    // observations accumulate per category rather than overwriting each other.
    // `applyConnectivityReport`, not the ordinary mark/clear: those short-circuit on
    // "already active / already clear" and so would skip the storage mirror, which
    // is exactly what a re-sent report after an SW eviction has to repair. See its
    // doc. Fire-and-forget like the two signals above — no response, port not held.
    // The category is a VALUE check (see `isConnectivityCategory`), and `active` must
    // be a real boolean: a missing field would otherwise read as "clear".
    if (m.type === OFFSCREEN_CONNECTIVITY_EVENT) {
      if (isConnectivityCategory(m.category) && typeof m.active === 'boolean') {
        const { category, active } = m;
        afterInitialStartup(() => applyConnectivityReport(category, active));
      }
      return false;
    }
    // E2E-only prove breadcrumb from the offscreen realm (#718). Same single-writer
    // reasoning as the connectivity report above, for the same reason: that realm has
    // no `chrome.storage`. Appending here is what makes a stalled write legible — the
    // last marker to arrive names the call the realm is still inside.
    if (m.type === OFFSCREEN_PROVE_MARKER) {
      if (typeof m.ts === 'number' && typeof m.line === 'string') {
        const { ts, line } = m;
        afterInitialStartup(() => appendOffscreenProveMarker(ts, line));
      }
      return false;
    }
    // A telemetry event the offscreen document reported. It has a `window` and
    // never loads the React app, so it is the one realm that can neither install
    // a page transport nor be detected as the worker — and proving happens there
    // by default, so without this forward every prove event is dropped. Handled
    // exactly like a page's: straight to the same consent-gated sink.
    // Fire-and-forget, so don't hold the port.
    if (m.type === OFFSCREEN_TELEMETRY_EVENT) {
      const { event } = msg as OffscreenTelemetryEvent;
      // The sink's serializer builds the payload from an allowlist, so a
      // malformed event cannot widen the wire — but it can throw, and this
      // listener is shared with signing, which must not fail because of it.
      afterInitialStartup(() => {
        void Actions.handleReportTelemetryEvent({ event } as ReportTelemetryEventRequest).catch(() => {});
      });
      return false;
    }
    // An offscreen leaf's submit gate (#1644): answered only once the crossing is recorded, and refused on any fault, so
    // the leaf never submits on an answer that did not come from the handler.
    if (m.type === OFFSCREEN_SUBMIT_GATE) {
      if (typeof m.op_id !== 'string') return false;
      const opId = m.op_id;
      const action = m.action === 'retract' ? 'retract' : m.action === 'enter' ? 'enter' : undefined;
      if (m.action !== undefined && action === undefined) {
        sendResponse({ ok: false, error: 'Invalid submit gate action' });
        return true;
      }
      const evidence = parseSubmitEvidence(m.evidence);
      startupHydration
        .then(assertWalletStorageAvailable)
        .then(() =>
          handleOffscreenSubmitGate({
            target: SW_TARGET,
            type: OFFSCREEN_SUBMIT_GATE,
            op_id: opId,
            ...(action ? { action } : {}),
            evidence
          })
        )
        .then(sendResponse, (err: unknown) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
        );
      return true;
    }
    if (m.type !== OFFSCREEN_SIGN_REQUEST) return false;
    if (
      typeof m.op_id !== 'string' ||
      typeof m.sign_id !== 'string' ||
      typeof m.publicKeyB64 !== 'string' ||
      typeof m.signingInputsB64 !== 'string'
    ) {
      sendResponse({ ok: false, sign_id: m.sign_id ?? '', error: 'Invalid sign request', reason: 'internal' });
      return true;
    }
    const request: OffscreenSignRequest = {
      target: SW_TARGET,
      type: OFFSCREEN_SIGN_REQUEST,
      op_id: m.op_id,
      sign_id: m.sign_id,
      publicKeyB64: m.publicKeyB64,
      signingInputsB64: m.signingInputsB64
    };
    startupHydration
      .then(() => handleOffscreenSignRequest(request, swSignCallback))
      .then(sendResponse, (err: unknown) => {
        // The handler already classifies vault errors; a throw here is an
        // unexpected internal fault. Respond ok:false so the offscreen sign stub
        // rejects (failing the write) rather than hanging on a dropped response.
        sendResponse({
          ok: false,
          sign_id: m.sign_id ?? '',
          error: err instanceof Error ? err.message : String(err),
          reason: 'internal'
        });
      });
    // Returning true tells Chrome we'll call sendResponse asynchronously.
    return true;
  });
}

// What an approval window asks for; one that no live handler answered is an approval this worker no longer holds.
const CONFIRMATION_REQUEST_TYPES: ReadonlySet<unknown> = new Set([
  MidenMessageType.DAppGetPayloadRequest,
  MidenMessageType.DAppSimulateTransactionRequest,
  ...APPROVAL_CONFIRMATION_TYPES
]);

function confirmationRequestNotFound(req: unknown): Error | undefined {
  const type: unknown = typeof req === 'object' && req !== null && 'type' in req ? req.type : undefined;
  return CONFIRMATION_REQUEST_TYPES.has(type) ? Actions.confirmationNotFound(req) : undefined;
}

async function dispatchWhenHydrated(req: WalletRequest, port: Runtime.Port): Promise<WalletResponse | void> {
  await ensurePlatformUnlockStartup();
  await startupHydration;
  return processRequest(req, port);
}

async function resolveAuthorizedPlatformCredential(raw: unknown): Promise<PlatformAuthCredential | undefined> {
  if (raw === undefined) return undefined;
  const parsed = parsePlatformAuthCredential(raw);
  if (parsed === null) throw new Error('Invalid platform credential');
  const available = await getPlatformUnlockAvailability();
  if (!available) throw new Error('Platform authentication unavailable');
  return parsed;
}

async function processRequest(req: WalletRequest, _port: Runtime.Port): Promise<WalletResponse | void> {
  if (
    req?.type === WalletMessageType.NewWalletRequest ||
    req?.type === WalletMessageType.NewWalletFromHotKeyRequest ||
    req?.type === WalletMessageType.ImportFromClientRequest ||
    req?.type === WalletMessageType.PlatformUnlockRequest ||
    req?.type === WalletMessageType.RebuildWalletStorageRequest ||
    req?.type === WalletMessageType.PlatformResetRequest ||
    ((req?.type === WalletMessageType.PerpsSignUserActionRequest ||
      req?.type === WalletMessageType.PredictionsSignUserActionRequest) &&
      req.platformCredential !== undefined)
  ) {
    if (!isExtension()) throw new Error('Extension page required');
    const browser = (await import('webextension-polyfill')).default;
    if (!isExtensionPagePort(_port, browser.runtime.getURL(''), browser.runtime.id)) {
      throw new Error('Untrusted extension page');
    }
  }
  switch (req?.type) {
    case WalletMessageType.RebuildWalletStorageRequest: {
      const { rebuildWalletStorage } = await import('./storage-recovery');
      const result = await rebuildWalletStorage();
      void doSync(true).catch(error => console.warn('[SyncManager] Post-recovery sync failed:', error));
      return { type: WalletMessageType.RebuildWalletStorageResponse, result };
    }
    case WalletMessageType.PlatformResetRequest: {
      const { performAuthorizedExtensionReset } = await import('lib/miden/platform-reset');
      let resetStarted = false;
      try {
        await performAuthorizedExtensionReset(req.nonce, () => {
          resetStarted = true;
          locksPending++;
          sidebarHomeInvalidation?.();
        });
      } finally {
        if (resetStarted) {
          locksPending--;
          sidebarReadCacheClear?.();
        }
      }
      if (!intercom.isConnected(_port)) (await import('webextension-polyfill')).default.runtime.reload();
      return { type: WalletMessageType.PlatformResetResponse };
    }
    case WalletMessageType.PlatformUnlockRequest: {
      const command = parsePlatformUnlockCommand(req.command);
      if (command === null) throw new Error('Invalid platform request');
      const available = await getPlatformUnlockAvailability();
      if (!available && ['begin', 'commit', 'unlock'].includes(command.action)) {
        throw new Error('Platform authentication unavailable');
      }
      const result = await Actions.platformUnlock(command, _port, available);
      if (command.action === 'unlock') {
        startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      }
      return { type: WalletMessageType.PlatformUnlockResponse, result };
    }
    case WalletMessageType.SyncRequest:
      if (req.force) {
        try {
          await doSync(true);
        } catch (err) {
          console.warn('[SyncManager] Error:', err);
        }
      } else {
        doSync(req.force).catch(err => console.warn('[SyncManager] Error:', err));
      }
      return { type: WalletMessageType.SyncResponse };
    case WalletMessageType.NoteClaimStarted:
      intercom.broadcast({ type: WalletMessageType.NoteClaimStarted, noteId: req.noteId });
      return { type: WalletMessageType.NoteClaimStartedResponse };
    case WalletMessageType.ProcessTransactionsRequest:
      // Fire-and-forget — start processing asynchronously
      startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      return { type: WalletMessageType.ProcessTransactionsResponse };
    case WalletMessageType.NoteDeliveryWrittenRequest:
      // Counted, never a cleared idle finding: a running pass took its count before its query and writes that finding
      // back when it ends, so only a count past the one it took makes the next sweep query.
      countNoteDeliveryWrite();
      return { type: WalletMessageType.NoteDeliveryWrittenResponse };
    case WalletMessageType.ReloadEndpointOverridesRequest:
      // Re-hydrate the override cache in THIS (service-worker) realm, then invalidate
      // every client that baked the old endpoints in at creation time. All three steps
      // are needed because the override cache and the client singleton are BOTH
      // module-scoped, and module scope is per realm:
      //   - loadEndpointOverrides() refreshes the SW realm's cache
      //     (lib/miden-chain/effective-endpoints.ts).
      //   - resetMidenClient() disposes ONLY the SW realm's MidenClientInterface
      //     singleton, so the next SW-side getMidenClient() rebuilds on the new
      //     endpoints.
      //   - reloadOffscreenEndpointOverrides() does the equivalent inside the offscreen
      //     document, which flag-on (MIDEN_USE_OFFSCREEN_CLIENT, the service worker's
      //     default) owns the client that actually executes writes, syncs and talks to
      //     the node — resetMidenClient() cannot reach it. No-op when the flag is off,
      //     when chrome.offscreen is absent, or when no document is open.
      //   - resetSyncBackoffForEndpointChange() drops the breaker window and the
      //     watchdog-eviction fuse, both of which are findings about the OLD node. A
      //     fused SW otherwise syncs once per 30 min against the new one, which reads
      //     as "the repoint did nothing" and withholds the successful sync that is the
      //     fuse's only exit condition (#777).
      //   - clearSyncFuseForEndpointChange() drops the shared per-probe ledger, which
      //     this realm now writes to as well: the note-import pass runs in the service
      //     worker on the extension, so a fuse lit there would otherwise outlive the node
      //     it was earned against with nothing in this realm able to clear it.
      //   - primeNativeAssetId() rediscovers the native faucet and its base fee for the
      //     new node. The caches invalidate themselves lazily on the next read, but this
      //     realm's auto-consume decides what to claim from that fee, so leaving the
      //     rediscovery to whoever happens to ask next means the first sync after a
      //     repoint judges notes against the old chain's fee.
      await loadEndpointOverrides();
      //   - initBridgeConfig() hydrates the remote bridge config of the network the override selects; this realm has
      //     no scheduler to notice the switch on its own.
      await initBridgeConfig();
      resetSyncBackoffForEndpointChange();
      clearSyncFuseForEndpointChange();
      //   - retireGuardianWritesForEndpointChange() retires guardian writes DECIDED against the
      //     old node but not yet committed. The frontend retires its own loop, but the discard
      //     rollback runs in THIS realm, takes no token, and spends a chain read and two operator
      //     probes before it rebinds the account, so the loop's check lands after the write. An
      //     endpoint save never moves `guardianEpoch` either, so the epoch CAS cannot see it.
      retireGuardianWritesForEndpointChange();
      await resetMidenClient();
      primeNativeAssetId();
      await reloadOffscreenEndpointOverrides();
      return { type: WalletMessageType.ReloadEndpointOverridesResponse };
    case WalletMessageType.ImportNoteBytesRequest: {
      const noteBytes = new Uint8Array(Buffer.from(req.noteBytes, 'base64'));
      // Byte-identical twin of the `importAllNotes` site slice 7a already routed:
      // under the flag the note MUST land in the OFFSCREEN store (the realm that
      // syncs + consumes), or a private note whose bytes are its only copy is
      // stranded in the dormant SW store. Both the import and the trailing sync
      // route through the proxy (reusing its existing methods); flag-OFF each is a
      // pass-through to the same inline client under this lock, so the behavior is
      // byte-identical to before.
      try {
        const noteId = await withWasmClientLock(async hold => {
          const id = await midenClientProxy.importNoteBytes(noteBytes, hold);
          // The import is a network round trip, and an eviction during it releases the
          // mutex without stopping this callback — so the sync below would run with no
          // mutex held, concurrently with whoever holds it now. Throwing instead takes
          // the catch below, which queues the bytes: the note is preserved either way,
          // and the queue's own pass re-imports it under a hold that is actually ours.
          if (getCurrentWasmLockHold() !== hold) {
            throw new WasmClientPoisonedError('watchdog', new Error('manual note import abandoned after the import'));
          }
          await midenClientProxy.syncState();
          return id;
        });
        return { type: WalletMessageType.ImportNoteBytesResponse, noteId };
      } catch (e) {
        // Don't lose the note on a transient blip (resilience gap 1): queue the
        // bytes for the background import loop (wall-clock retry + dead-letter)
        // before surfacing the error, so a manual import isn't lost to one blip.
        // Every kill shape counts anywhere in the cause chain, not just a network blip.
        // A watchdog eviction, an offscreen deadline kill and a terminated client say the same thing this queue
        // exists for, "we do not know whether this landed", and `isLikelyNetworkError`
        // cannot be relied on for any of them, since its tokens are transport text: the poison message
        // is closed wallet-authored text. So an eviction took the not-transient path
        // and dropped the bytes from the one mechanism built to preserve them, which
        // for a private note can be the only copy of the funds it carries. Matches
        // the queue's own classifier (`notes.ts`, `transient`).
        if (
          isLikelyNetworkError(e) ||
          pipelineKillIn(e) !== undefined ||
          someInCauseChain(e, link => link instanceof WalletStorageUnavailableError)
        ) {
          // Logged rather than swallowed: the throw below reports the IMPORT
          // failure, which says nothing about whether the background retry was
          // actually armed. Losing both silently is what made this look like a
          // blip the loop would clean up when nothing had been queued at all.
          await queueNoteImport(req.noteBytes).catch(queueError =>
            logger.error('[ImportNoteBytesRequest] failed to queue the note for background retry', queueError)
          );
        }
        throw e;
      }
    }
    case WalletMessageType.RetryDeadletteredNotesRequest: {
      const { requeued } = await Actions.retryDeadletteredNotes();
      return { type: WalletMessageType.RetryDeadletteredNotesResponse, requeued };
    }
    case WalletMessageType.ExportNoteRequest: {
      const exportedBytes = await withWasmClientLock(async hold =>
        midenClientProxy.exportNote(req.noteId, NoteExportType.DETAILS, () =>
          assertWasmHoldCurrent(hold, 'inside the note export, before serializing the export')
        )
      );
      const exportedB64 = Buffer.from(exportedBytes).toString('base64');
      return { type: WalletMessageType.ExportNoteResponse, noteBytes: exportedB64 };
    }
    case WalletMessageType.GetInputNoteDetailsRequest: {
      if (!req.noteIds.length) {
        return { type: WalletMessageType.GetInputNoteDetailsResponse, notes: [] };
      }
      // Route through the proxy so flag-ON the invalid-note detection reads the
      // OFFSCREEN client's canonical synced state, not the dormant SW store (issue
      // #260, slice 7-reads). Flag-OFF the proxy runs the exact same per-id
      // getInputNote loop + reach-through reduction inline under this lock, so the
      // response is byte-identical to before. The caller owns the WASM lock (as with
      // the other flag-off proxy reads), so keep the withWasmClientLock wrapper.
      const notes = await withWasmClientLock(async () => midenClientProxy.getSerializedInputNoteDetails(req.noteIds));
      return { type: WalletMessageType.GetInputNoteDetailsResponse, notes };
    }
    case WalletMessageType.ReportTelemetryEventRequest:
      return Actions.handleReportTelemetryEvent(req);
    case WalletMessageType.EstimateUsdcxBurnFeeRequest:
      return Actions.estimateUsdcxBurnFee(req);
    case WalletMessageType.GetStateRequest:
      const state = await Actions.getFrontState();
      return {
        type: WalletMessageType.GetStateResponse,
        state
      };
    case WalletMessageType.NewWalletRequest:
      console.log('[processRequest] NEW_WALLET_REQUEST received, calling registerNewWallet...');
      try {
        await Actions.registerNewWallet(
          req.walletType,
          req.password,
          req.mnemonic,
          req.ownMnemonic,
          req.guardianEndpoint,
          req.accessCode
        );
        console.log('[processRequest] registerNewWallet completed successfully');
      } catch (err: unknown) {
        console.error('[processRequest] registerNewWallet FAILED:', err);
        throw err;
      }
      return { type: WalletMessageType.NewWalletResponse };
    case WalletMessageType.NewWalletFromHotKeyRequest:
      await Actions.registerWalletFromHotKey(req.password, req.keyPairPayload, req.guardianEndpoint);
      return { type: WalletMessageType.NewWalletFromHotKeyResponse };
    case WalletMessageType.ImportFromClientRequest:
      await Actions.registerImportedWallet(req.password, req.mnemonic, req.walletAccounts, req.importedAccounts);
      return { type: WalletMessageType.ImportFromClientResponse };
    case WalletMessageType.UnlockRequest:
      await Actions.unlock(req.password);
      // Claims requeued while the vault was locked have nothing else to restart them (#924).
      startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      return { type: WalletMessageType.UnlockResponse };
    case WalletMessageType.LockRequest:
      locksPending++;
      sidebarHomeInvalidation?.();
      try {
        await Actions.lock();
        return { type: WalletMessageType.LockResponse };
      } finally {
        locksPending--;
        sidebarReadCacheClear?.();
      }
    case WalletMessageType.CreateAccountRequest:
      await Actions.createHDAccount(req.walletType, req.name);
      return { type: WalletMessageType.CreateAccountResponse };
    // case WalletMessageType.DecryptCiphertextsRequest:
    //   const texts = await Actions.decryptCiphertexts(req.accPublicKey, req.ciphertexts);
    //   return { type: WalletMessageType.DecryptCiphertextsResponse, texts: texts };
    case WalletMessageType.UpdateCurrentAccountRequest:
      await Actions.updateCurrentAccount(req.accountPublicKey);
      return { type: WalletMessageType.UpdateCurrentAccountResponse };
    // case WalletMessageType.RevealPublicKeyRequest:
    //   const publicKey = await Actions.revealPublicKey(req.accountPublicKey);
    //   return {
    //     type: WalletMessageType.RevealPublicKeyResponse,
    //     publicKey
    //   };
    // case WalletMessageType.RevealViewKeyRequest:
    //   const viewKey = await Actions.revealViewKey(req.accountPublicKey, req.password);
    //   return {
    //     type: WalletMessageType.RevealViewKeyResponse,
    //     viewKey
    //   };
    case WalletMessageType.RevealPrivateKeyRequest:
      const privateKey = await Actions.revealPrivateKey(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RevealPrivateKeyResponse,
        privateKey: privateKey ?? ''
      };
    case WalletMessageType.ExportAccountFileRequest: {
      const accountFileBase64 = await Actions.exportAccountFile(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.ExportAccountFileResponse,
        accountFileBase64
      };
    }
    case WalletMessageType.RevealHotKeyRequest: {
      const keyPairPayload = await Actions.revealHotKey(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RevealHotKeyResponse,
        keyPairPayload: keyPairPayload ?? ''
      };
    }
    case WalletMessageType.RemoveSeedPhraseRequest:
      await Actions.removeSeedPhrase(req.password);
      return { type: WalletMessageType.RemoveSeedPhraseResponse };
    case WalletMessageType.ProvideRecoverySeedRequest:
      await Actions.provideRecoverySeed(req.transactionId, req.mnemonic, req.action);
      return { type: WalletMessageType.ProvideRecoverySeedResponse };
    case WalletMessageType.GuardianSignatureSchemeStatusRequest:
      return {
        type: WalletMessageType.GuardianSignatureSchemeStatusResponse,
        status: await Actions.getGuardianSignatureSchemeStatus(req.accountPublicKey)
      };
    case WalletMessageType.SwitchGuardianSignatureSchemeRequest: {
      const transactionId = await Actions.switchGuardianSignatureScheme(req.accountPublicKey, req.reviewToken);
      startTransactionProcessing().catch(err => console.error('[TransactionProcessor] Error:', err));
      return { type: WalletMessageType.SwitchGuardianSignatureSchemeResponse, transactionId };
    }
    case WalletMessageType.PrepareRecoveryRequest:
      return {
        type: WalletMessageType.PrepareRecoveryResponse,
        ...(await Actions.prepareRecoveryTransaction(req.transactionId))
      };
    case WalletMessageType.ReleaseRecoveryRequest:
      await Actions.releaseRecoveryAuthorization(req.transactionId);
      return { type: WalletMessageType.ReleaseRecoveryResponse };

    case WalletMessageType.RevealMnemonicRequest:
      const mnemonic = await Actions.revealMnemonic(req.password);
      return {
        type: WalletMessageType.RevealMnemonicResponse,
        mnemonic
      };
    case WalletMessageType.ExportWalletBackupMaterialRequest:
      const material = await Actions.exportWalletBackupMaterial(req.password);
      return {
        type: WalletMessageType.ExportWalletBackupMaterialResponse,
        material
      };
    case WalletMessageType.RemoveAccountRequest:
      await Actions.removeAccount(req.accountPublicKey, req.password);
      return {
        type: WalletMessageType.RemoveAccountResponse
      };
    case WalletMessageType.EditAccountRequest:
      await Actions.editAccount(req.accountPublicKey, req.name);
      return {
        type: WalletMessageType.EditAccountResponse
      };
    case WalletMessageType.ImportAccountRequest:
      const importedAccountPublicKey = await Actions.importAccount(req.privateKey, req.name);
      return {
        type: WalletMessageType.ImportAccountResponse,
        accountPublicKey: importedAccountPublicKey ?? ''
      };
    // case WalletMessageType.ImportWatchOnlyAccountRequest:
    //   await Actions.importWatchOnlyAccount(req.viewKey);
    //   return {
    //     type: WalletMessageType.ImportWatchOnlyAccountResponse
    //   };
    // case WalletMessageType.ImportMnemonicAccountRequest:
    //   await Actions.importMnemonicAccount(req.mnemonic, req.password, req.derivationPath);
    //   return {
    //     type: WalletMessageType.ImportMnemonicAccountResponse
    //   };
    case WalletMessageType.UpdateSettingsRequest:
      await Actions.updateSettings(req.settings);
      return {
        type: WalletMessageType.UpdateSettingsResponse
      };
    case WalletMessageType.GetSpendingLimitRequest: {
      const configuration = await Actions.getSpendingLimit(req.accountId);
      return {
        type: WalletMessageType.GetSpendingLimitResponse,
        ...(configuration !== undefined && { configuration })
      };
    }
    case WalletMessageType.SaveSpendingLimitRequest: {
      const configuration = await Actions.saveSpendingLimit(req.draft, req.observedRevision, req.strictlyAuthenticated);
      return {
        type: WalletMessageType.SaveSpendingLimitResponse,
        ...(configuration !== undefined && { configuration })
      };
    }
    case WalletMessageType.AssessSpendingLimitRequest: {
      const assessment = await Actions.assessOutgoingSpendingLimit(req.accountId, req.spends);
      return {
        type: WalletMessageType.AssessSpendingLimitResponse,
        ...(assessment !== undefined && { assessment })
      };
    }
    case WalletMessageType.GetStrictAuthenticationProtectorsRequest:
      return {
        type: WalletMessageType.GetStrictAuthenticationProtectorsResponse,
        protectors: await Actions.getStrictAuthenticationProtectors()
      };
    case WalletMessageType.VerifyStrictActionAuthenticationRequest:
      await Actions.verifyStrictActionAuthentication(req.credential, req.purpose);
      return { type: WalletMessageType.VerifyStrictActionAuthenticationResponse };
    case WalletMessageType.SignTransactionRequest:
      const signature = await Actions.signTransaction(req.publicKey, req.signingInputs);
      return {
        type: WalletMessageType.SignTransactionResponse,
        signature
      };
    case WalletMessageType.SignWordRequest:
      const wordSignature = await Actions.signWord(req.publicKey, req.wordHex, req.transactionId, req.rotationProposal);
      return {
        type: WalletMessageType.SignWordResponse,
        signature: wordSignature
      };
    case WalletMessageType.SignEvmRequest:
      const evmSignResult = await Actions.signEvm(req.accountPublicKey, req.operation);
      return {
        type: WalletMessageType.SignEvmResponse,
        result: evmSignResult
      };
    case WalletMessageType.SignRelayRequest:
      const relaySignResult = await Actions.signRelay(req.accountPublicKey, req.request);
      return {
        type: WalletMessageType.SignRelayResponse,
        result: relaySignResult
      };
    case WalletMessageType.PerpsListBurnersRequest:
      return {
        type: WalletMessageType.PerpsListBurnersResponse,
        burners: await Actions.perpsListBurners(req.accountPublicKey)
      };
    case WalletMessageType.PerpsCreateBurnerRequest:
      return {
        type: WalletMessageType.PerpsCreateBurnerResponse,
        burner: await Actions.perpsCreateBurner(req.accountPublicKey, req.alias)
      };
    case WalletMessageType.PerpsRenameBurnerRequest:
      return {
        type: WalletMessageType.PerpsRenameBurnerResponse,
        burners: await Actions.perpsRenameBurner(req.accountPublicKey, req.burnerIndex, req.alias)
      };
    case WalletMessageType.PerpsRestoreBurnersRequest:
      return {
        type: WalletMessageType.PerpsRestoreBurnersResponse,
        burners: await Actions.perpsRestoreBurners(req.accountPublicKey, req.discovered)
      };
    case WalletMessageType.PerpsPreviewBurnerAddressesRequest:
      return {
        type: WalletMessageType.PerpsPreviewBurnerAddressesResponse,
        addresses: await Actions.perpsPreviewBurnerAddresses(req.accountPublicKey, req.startIndex, req.count)
      };
    case WalletMessageType.PerpsEnsureAgentRequest:
      return {
        type: WalletMessageType.PerpsEnsureAgentResponse,
        result: await Actions.perpsEnsureAgent(req.accountPublicKey, req.burnerIndex, {
          forceRotate: req.forceRotate
        })
      };
    case WalletMessageType.PerpsMarkAgentApprovedRequest:
      await Actions.perpsMarkAgentApproved(req.accountPublicKey, req.burnerIndex, req.agentAddress);
      return {
        type: WalletMessageType.PerpsMarkAgentApprovedResponse
      };
    case WalletMessageType.PerpsSignL1ActionRequest:
      return {
        type: WalletMessageType.PerpsSignL1ActionResponse,
        result: await Actions.perpsSignL1Action(req.accountPublicKey, req.burnerIndex, req.action, {
          vaultAddress: req.vaultAddress,
          expiresAfter: req.expiresAfter
        })
      };
    case WalletMessageType.PerpsSignUserActionRequest: {
      const platformCredential = await resolveAuthorizedPlatformCredential(req.platformCredential);
      return {
        type: WalletMessageType.PerpsSignUserActionResponse,
        result: await Actions.perpsSignUserAction(req.accountPublicKey, req.burnerIndex, req.action, {
          credential: req.credential,
          ...(platformCredential !== undefined ? { platformCredential } : {}),
          authPurpose: req.authPurpose
        })
      };
    }
    case WalletMessageType.PerpsSignBurnerEvmOpRequest:
      return {
        type: WalletMessageType.PerpsSignBurnerEvmOpResponse,
        result: await Actions.perpsSignBurnerEvmOp(req.accountPublicKey, req.burnerIndex, req.request)
      };
    case WalletMessageType.PredictionsListBurnersRequest:
      return {
        type: WalletMessageType.PredictionsListBurnersResponse,
        burners: await Actions.predictionsListBurners(req.accountPublicKey)
      };
    case WalletMessageType.PredictionsCreateBurnerRequest:
      return {
        type: WalletMessageType.PredictionsCreateBurnerResponse,
        burner: await Actions.predictionsCreateBurner(req.accountPublicKey, req.alias)
      };
    case WalletMessageType.PredictionsRenameBurnerRequest:
      return {
        type: WalletMessageType.PredictionsRenameBurnerResponse,
        burners: await Actions.predictionsRenameBurner(req.accountPublicKey, req.burnerIndex, req.alias)
      };
    case WalletMessageType.PredictionsRestoreBurnersRequest:
      return {
        type: WalletMessageType.PredictionsRestoreBurnersResponse,
        burners: await Actions.predictionsRestoreBurners(req.accountPublicKey, req.discovered)
      };
    case WalletMessageType.PredictionsPreviewBurnerAddressesRequest:
      return {
        type: WalletMessageType.PredictionsPreviewBurnerAddressesResponse,
        addresses: await Actions.predictionsPreviewBurnerAddresses(req.accountPublicKey, req.startIndex, req.count)
      };
    case WalletMessageType.PredictionsEnsureAgentRequest:
      return {
        type: WalletMessageType.PredictionsEnsureAgentResponse,
        result: await Actions.predictionsEnsureAgent(req.accountPublicKey, req.burnerIndex, {
          forceRotate: req.forceRotate
        })
      };
    case WalletMessageType.PredictionsMarkAgentApprovedRequest:
      await Actions.predictionsMarkAgentApproved(req.accountPublicKey, req.burnerIndex, req.agentAddress);
      return {
        type: WalletMessageType.PredictionsMarkAgentApprovedResponse
      };
    case WalletMessageType.PredictionsSignL1ActionRequest:
      return {
        type: WalletMessageType.PredictionsSignL1ActionResponse,
        result: await Actions.predictionsSignL1Action(req.accountPublicKey, req.burnerIndex, req.action, {
          vaultAddress: req.vaultAddress,
          expiresAfter: req.expiresAfter
        })
      };
    case WalletMessageType.PredictionsSignUserActionRequest: {
      const platformCredential = await resolveAuthorizedPlatformCredential(req.platformCredential);
      return {
        type: WalletMessageType.PredictionsSignUserActionResponse,
        result: await Actions.predictionsSignUserAction(req.accountPublicKey, req.burnerIndex, req.action, {
          credential: req.credential,
          ...(platformCredential !== undefined ? { platformCredential } : {})
        })
      };
    }
    case WalletMessageType.PredictionsSignBurnerEvmOpRequest:
      return {
        type: WalletMessageType.PredictionsSignBurnerEvmOpResponse,
        result: await Actions.predictionsSignBurnerEvmOp(req.accountPublicKey, req.burnerIndex, req.request)
      };
    case MidenMessageType.ShieldEnabledRequest:
      return {
        type: MidenMessageType.ShieldEnabledResponse,
        enabled: isBurnerShieldEnabled()
      };
    case WalletMessageType.ShieldGetOrCreateBurnerRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetOrCreateBurnerResponse,
        burner: await Actions.shieldGetOrCreateBurner(req.accountPublicKey, req.origin, req.chainId, req.mode)
      };
    case WalletMessageType.ShieldRotateBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const rotated = await Actions.shieldRotateBurner(req.accountPublicKey, req.origin, req.chainId);
      await shieldBackRouter.onBurnerRotated(req.accountPublicKey, req.origin, rotated);
      return {
        type: WalletMessageType.ShieldRotateBurnerResponse,
        burner: rotated
      };
    }
    case WalletMessageType.ShieldRetireBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const retired = await Actions.shieldRetireBurner(req.accountPublicKey, req.origin);
      await shieldBackRouter.onBurnerRetired(req.accountPublicKey, req.origin);
      return {
        type: WalletMessageType.ShieldRetireBurnerResponse,
        burner: retired
      };
    }
    case WalletMessageType.ShieldListBurnersRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldListBurnersResponse,
        burners: await Actions.shieldListBurners(req.accountPublicKey, req.includeRetired)
      };
    case WalletMessageType.ShieldUpdateBurnerRequest: {
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      const burner = await Actions.shieldUpdateBurner(req.accountPublicKey, req.origin, req.patch);
      await shieldBackRouter.onBurnerUpdated(req.accountPublicKey, req.origin, burner);
      return {
        type: WalletMessageType.ShieldUpdateBurnerResponse,
        burner
      };
    }
    case WalletMessageType.ShieldDerivePreviewRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldDerivePreviewResponse,
        addresses: await Actions.shieldPreviewAddresses(
          req.accountPublicKey,
          req.startSiteIndex,
          req.siteCount,
          req.epochsPerSite,
          req.startEpoch
        )
      };
    case WalletMessageType.ShieldSignEvmOpRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignEvmOpResponse,
        result: await Actions.shieldSignEvmOp(req.accountPublicKey, req.origin, req.chainId, req.request)
      };
    case WalletMessageType.ShieldSignPersonalMessageRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignPersonalMessageResponse,
        result: await Actions.shieldSignPersonalMessage(req.accountPublicKey, req.origin, req.message)
      };
    case WalletMessageType.ShieldSignTypedDataRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSignTypedDataResponse,
        result: await Actions.shieldSignTypedData(req.accountPublicKey, req.origin, req.chainId, req.typedData)
      };
    case WalletMessageType.ShieldGetTransitRingStatusRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetTransitRingStatusResponse,
        status: await Actions.shieldGetTransitRingStatus(req.accountPublicKey)
      };
    case WalletMessageType.ShieldEnsureTransitRingRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldEnsureTransitRingResponse,
        status: await Actions.shieldEnsureTransitRing(req.accountPublicKey)
      };
    case WalletMessageType.ShieldGetActiveTabStateRequest:
      if (!isBurnerShieldEnabled()) {
        return {
          type: WalletMessageType.ShieldGetActiveTabStateResponse,
          state: createDisabledShieldSnapshot()
        };
      }
      await shieldBackRouter.ensureSessionHydrated();
      return {
        type: WalletMessageType.ShieldGetActiveTabStateResponse,
        state: shieldBackRouter.getActiveTabState()
      };
    case WalletMessageType.ShieldSetSidePanelOpenRequest: {
      if (!isBurnerShieldEnabled()) {
        return {
          type: WalletMessageType.ShieldSetSidePanelOpenResponse
        };
      }
      if (_port && typeof intercom.onDisconnect === 'function' && !wiredSidePanelDisconnectPorts.has(_port)) {
        wiredSidePanelDisconnectPorts.add(_port);
        intercom.onDisconnect(_port, () => {
          shieldBackRouter.setSidePanelOpen(false, _port);
        });
      }
      shieldBackRouter.setSidePanelOpen(req.open, _port);
      return {
        type: WalletMessageType.ShieldSetSidePanelOpenResponse
      };
    }
    case WalletMessageType.ShieldResolveConfirmRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldResolveConfirmResponse,
        resolved: shieldBackRouter.resolveConfirm(req.confirmId, req.approved, req.clampedCalls)
      };
    case WalletMessageType.ShieldGetPendingConfirmRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldGetPendingConfirmResponse,
        confirm: shieldBackRouter.getPendingConfirm(req.confirmId)
      };
    case WalletMessageType.ShieldConnectTabRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldConnectTabResponse,
        state: await shieldBackRouter.connectTabFromPanel(req.accountPublicKey, req.origin, req.chainId, req.mode)
      };
    case WalletMessageType.ShieldDisconnectTabRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldDisconnectTabResponse,
        state: await shieldBackRouter.disconnectTabFromPanel(req.origin)
      };
    case WalletMessageType.ShieldSwitchChainRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSwitchChainResponse,
        state: await shieldBackRouter.switchChainFromPanel(req.accountPublicKey, req.origin, req.chainId)
      };
    case WalletMessageType.ShieldSetModeRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSetModeResponse,
        state: await shieldBackRouter.setModeFromPanel(req.accountPublicKey, req.origin, req.mode)
      };
    case WalletMessageType.ShieldSubmitInternalBatchRequest:
      if (!isBurnerShieldEnabled()) throw new PublicError('Burner Shield is disabled');
      return {
        type: WalletMessageType.ShieldSubmitInternalBatchResponse,
        ...(await shieldBackRouter.submitInternalBatch(
          req.accountPublicKey,
          req.origin,
          req.chainId,
          req.calls,
          req.target
        ))
      };
    case WalletMessageType.PersistNewHotKeyRequest:
      await Actions.persistNewHotKey(req.newHotPubKey, req.newHotCiphertext);
      return {
        type: WalletMessageType.PersistNewHotKeyResponse
      };
    case WalletMessageType.SwapHotKeyRequest:
      await Actions.swapHotKey(req.accountPublicKey, req.newHotPubKey, req.expectedHotPubKey);
      return {
        type: WalletMessageType.SwapHotKeyResponse
      };
    case WalletMessageType.ImportHotKeyPairRequest:
      await Actions.importHotKeyPair(req.accountPublicKey, req.keyPairPayload);
      return {
        type: WalletMessageType.ImportHotKeyPairResponse
      };
    case WalletMessageType.SetGuardianEndpointRequest:
      await Actions.setGuardianEndpoint(req.accountPublicKey, req.guardianEndpoint);
      return {
        type: WalletMessageType.SetGuardianEndpointResponse
      };
    case WalletMessageType.RevertGuardianEndpointRequest:
      return {
        type: WalletMessageType.RevertGuardianEndpointResponse,
        outcome: await Actions.revertGuardianEndpointAfterDiscard(
          req.accountPublicKey,
          req.discardedEndpoint,
          req.revertTo
        )
      };
    case WalletMessageType.SetGuardianOperatorCommitmentRequest:
      await Actions.setGuardianOperatorCommitment(req.accountPublicKey, req.guardianOperatorCommitment);
      return {
        type: WalletMessageType.SetGuardianOperatorCommitmentResponse
      };
    case WalletMessageType.SetGuardianSyncStatusRequest:
      await Actions.setGuardianSyncStatus(req.accountPublicKey, req.guardianSyncStatus);
      return {
        type: WalletMessageType.SetGuardianSyncStatusResponse
      };
    case WalletMessageType.MarkHotKeyRotatedOutRequest:
      await Actions.markHotKeyRotatedOut(req.accountPublicKey, req.hotPublicKey, req.onChainHotCommitment);
      return {
        type: WalletMessageType.MarkHotKeyRotatedOutResponse
      };
    case WalletMessageType.RetireRotatedOutHotKeyRequest:
      await Actions.retireRotatedOutHotKey(req.accountPublicKey, req.expectedHotPubKey);
      return {
        type: WalletMessageType.RetireRotatedOutHotKeyResponse
      };
    case WalletMessageType.BackupRefreshRequest:
      return {
        type: WalletMessageType.BackupRefreshResponse,
        outcome: await Actions.refreshBackup(req.reason)
      };
    case WalletMessageType.BackupDeleteProfileRequest:
      return {
        type: WalletMessageType.BackupDeleteProfileResponse,
        outcome: await Actions.deleteBackup()
      };
    case WalletMessageType.CheckGuardianDriftRequest:
      const driftStatus = await Actions.checkGuardianDrift(req.accountPublicKey);
      return {
        type: WalletMessageType.CheckGuardianDriftResponse,
        guardianSyncStatus: driftStatus
      };
    case WalletMessageType.ApplyUserGuardianEndpointRequest:
      const outcome = await Actions.applyUserGuardianEndpoint(req.accountPublicKey, req.guardianEndpoint);
      return {
        type: WalletMessageType.ApplyUserGuardianEndpointResponse,
        outcome
      };
    case WalletMessageType.StartGuardianRecoveryRequest:
      const recoveryStarted = await Actions.startGuardianRecovery(req.accountPublicKey);
      return {
        type: WalletMessageType.StartGuardianRecoveryResponse,
        started: recoveryStarted
      };
    case WalletMessageType.GetPublicKeyForCommitmentRequest:
      const commitmentPublicKey = await Actions.getPublicKeyForCommitment(req.commitment);
      return {
        type: WalletMessageType.GetPublicKeyForCommitmentResponse,
        publicKey: commitmentPublicKey
      };
    case WalletMessageType.GetAuthSecretKeyRequest:
      const key = await Actions.getAuthSecretKey(req.key);
      return {
        type: WalletMessageType.GetAuthSecretKeyResponse,
        key
      };
    case WalletMessageType.GetAlertsPublicKeyRequest:
      return {
        type: WalletMessageType.GetAlertsPublicKeyResponse,
        publicKey: await Actions.getAlertsPublicKey()
      };
    case WalletMessageType.SignAlertsLoginRequest:
      return {
        type: WalletMessageType.SignAlertsLoginResponse,
        signatureHex: await Actions.signAlertsLogin(req.message)
      };
    case WalletMessageType.GetAlertsE2eePublicKeyRequest:
      return {
        type: WalletMessageType.GetAlertsE2eePublicKeyResponse,
        publicKeyB64Url: await Actions.getAlertsE2eePublicKey()
      };
    case WalletMessageType.DecryptAlertEnvelopeRequest:
      return {
        type: WalletMessageType.DecryptAlertEnvelopeResponse,
        payload: await Actions.decryptAlertEnvelope(req.envelopeB64Url, req.context)
      };
    case WalletMessageType.GetClaimPacketSecretRequest:
      return {
        type: WalletMessageType.GetClaimPacketSecretResponse,
        bundle: await Actions.getClaimPacketSecret(req.packId)
      };
    case WalletMessageType.StageEphemeralClaimSecretRequest:
      await Actions.stageEphemeralClaimSecret(req.txId, req.secretBase64, req.fallbackCandidates);
      return {
        type: WalletMessageType.StageEphemeralClaimSecretResponse
      };
    case WalletMessageType.DeleteEphemeralClaimSecretRequest:
      await Actions.deleteEphemeralClaimSecretByTxId(req.txId);
      return {
        type: WalletMessageType.DeleteEphemeralClaimSecretResponse
      };
    case WalletMessageType.QueueClaimPacketCreateRequest:
      return {
        type: WalletMessageType.QueueClaimPacketCreateResponse,
        result: await Actions.buildClaimPacketCreate(req.input, req.options, () => {
          if (!intercom.isConnected(_port))
            throw new PublicError('Wallet connection closed before the packet was queued');
        })
      };
    case WalletMessageType.GetClaimPacketSyncHeightRequest:
      return {
        type: WalletMessageType.GetClaimPacketSyncHeightResponse,
        syncHeight: await Actions.getClaimPacketSyncHeight()
      };
    case MidenMessageType.DAppGetAllSessionsRequest:
      const allSessions = await Actions.getAllDAppSessions();
      return {
        type: MidenMessageType.DAppGetAllSessionsResponse,
        sessions: allSessions
      };
    case MidenMessageType.DAppRemoveSessionRequest:
      const sessions = await Actions.removeDAppSession(req.origin);
      return {
        type: MidenMessageType.DAppRemoveSessionResponse,
        sessions
      };
    case MidenMessageType.PageRequest:
      if (isShieldPagePayload(req.payload)) {
        if (!isBurnerShieldEnabled()) {
          return {
            type: MidenMessageType.PageResponse,
            payload: { error: { code: 4100, message: 'Burner Shield is disabled' } }
          };
        }
        const dAppEnabledForShield = await Actions.isDAppEnabled();
        if (!dAppEnabledForShield) {
          return {
            type: MidenMessageType.PageResponse,
            payload: { error: { code: 4100, message: 'dApp connections are disabled in settings' } }
          };
        }
        const senderUrl = _port?.sender?.url ?? (_port?.sender as { origin?: string } | undefined)?.origin;
        if (!senderUrl) {
          return {
            type: MidenMessageType.PageResponse,
            payload: { error: { code: 4100, message: 'Missing sender origin' } }
          };
        }
        let senderOrigin: string;
        try {
          const parsedSenderOrigin = new URL(senderUrl).origin.toLowerCase();
          if (req.origin && new URL(req.origin).origin.toLowerCase() !== parsedSenderOrigin) {
            return {
              type: MidenMessageType.PageResponse,
              payload: { error: { code: 4100, message: 'Sender origin mismatch' } }
            };
          }
          senderOrigin = parsedSenderOrigin;
        } catch {
          return {
            type: MidenMessageType.PageResponse,
            payload: { error: { code: 4100, message: 'Invalid sender origin' } }
          };
        }
        try {
          const resPayload = await shieldBackRouter.handlePageRequest(senderOrigin, req.payload, _port);
          return {
            type: MidenMessageType.PageResponse,
            payload: resPayload ?? null
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Burner Shield request failed';
          return {
            type: MidenMessageType.PageResponse,
            payload: { error: { code: 4900, message } }
          };
        }
      }
      const dAppEnabled = await Actions.isDAppEnabled();
      if (dAppEnabled) {
        if (req.payload === 'PING') {
          return {
            type: MidenMessageType.PageResponse,
            payload: 'PONG'
          };
        }
        // PR-4 chunk 8: thread sessionId through (extension flow leaves
        // it undefined; mobile/desktop multi-instance pass it).
        const resPayload = await Actions.processDApp(req.origin, req.payload, (req as any).sessionId);
        return {
          type: MidenMessageType.PageResponse,
          payload: resPayload ?? null
        };
      }
      break;
    // case WalletMessageType.GetOwnedRecordsRequest:
    // const records = await Actions.getOwnedRecords(req.accPublicKey);
    // return {
    //   type: WalletMessageType.GetOwnedRecordsResponse,
    //   records
    // };
  }
}
