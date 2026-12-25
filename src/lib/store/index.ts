import BigNumber from 'bignumber.js';
import { Buffer } from 'buffer';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import { fromSimulatedEffectsWire } from 'app/confirm/simulated-wire';
import { onTransactionCompleted } from 'lib/backup/adopt-signal';
import { installFaucetAddressTestHook } from 'lib/e2e/faucet-address';
import { createIntercomClient, IIntercomClient } from 'lib/intercom/client';
import { clearPersistedSeenNoteIds, persistSeenNoteIds } from 'lib/miden/back/note-checker-storage';
import { remapBalanceRows, tagBalanceSnapshot, type BalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { IConsumeBridgeInExtraInputs, IEarnWithdrawExtraInputs, ITransaction } from 'lib/miden/db/types';
import { isSyncFused } from 'lib/miden/front/sync-fuse';
import { setTestSyncPaused } from 'lib/miden/front/test-sync-pause';
import { fetchTokenMetadata } from 'lib/miden/metadata';
import { DEFAULT_TOKEN_METADATA } from 'lib/miden/metadata/defaults';
import {
  applyMetadataOverride,
  applyOverrideFor,
  canOverrideMetadata,
  isNativeFaucetId,
  overrideFor,
  TokenMetadataOverride,
  TokenMetadataOverrides,
  writeTokenMetadataOverride
} from 'lib/miden/metadata/overrides';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import {
  parsePersistedSpendingLimit,
  parseSerializedSpendingLimitAssessment,
  toSerializedSpendingLimitDraft
} from 'lib/miden/spending-limits/types';
import { describeHookError, installSwapTestHooks } from 'lib/miden/swap/test-hooks';
import { MidenMessageType, MidenState } from 'lib/miden/types';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { setEarnCollateralFaucetOverride } from 'lib/remote-config/e2e-overrides';
import { subscribeNominalUnquotedPrice } from 'lib/settings/nominal-price';
import { WalletMessageType, WalletRequest, WalletResponse, WalletStatus } from 'lib/shared/types';
import { burnFeeFailureOf } from 'lib/usdcx/burn-fee-failure';

import { WalletStore } from './types';
import { balancePrice } from './utils/balancePrice';
import { balanceReadStateForTest, fetchBalances, fetchingAddresses } from './utils/fetchBalances';

// Singleton intercom client
let intercom: IIntercomClient | null = null;
// Addresses that requested a lock-waiting balance refresh while another read was already in flight (#2518).
const pendingForcedBalanceRefresh = new Set<string>();
function getIntercom(): IIntercomClient {
  if (!intercom) {
    intercom = createIntercomClient();
  }
  return intercom;
}

// Helper to make requests to backend
async function request<T extends WalletRequest>(req: T, options?: { signal: AbortSignal }): Promise<WalletResponse> {
  const res = options ? await getIntercom().request(req, { signal: options.signal }) : await getIntercom().request(req);
  // An adapter that has no `case` for this message type falls through to its
  // `default:` arm and resolves `undefined`. Name the unhandled type instead of
  // letting `'type' in undefined` throw a bare TypeError — that TypeError used to
  // surface in the UI as e.g. "Cannot read properties of undefined (reading
  // 'type')" under the password field of Reveal Hot Key, reading to the user as a
  // wrong password rather than as a missing handler.
  if (res == null) {
    throw new Error(`No handler for request type: ${String(req.type)}`);
  }
  if (!('type' in res)) {
    throw new Error('Invalid response received.');
  }
  return res as WalletResponse;
}

// Helper to assert response type
function assertResponse(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error('Invalid response received.');
  }
}

type PostActionStateAttempt = { kind: 'response'; response: WalletResponse } | { kind: 'error'; error: unknown };
type PostActionStateWinner = PostActionStateAttempt | { kind: 'deadline' };

const POST_ACTION_STATE_ATTEMPT_MS = 3_000;
const POST_ACTION_STATE_DEADLINE_ATTEMPTS = 2;
const POST_ACTION_STATE_UNINITIALIZED_ATTEMPTS = 8;

async function refreshStateAfterAction(): Promise<{ outcome: 'synced'; state: MidenState } | { outcome: 'pending' }> {
  let backoffMs = 250;
  let deadlineAttempts = 0;
  let uninitializedAttempts = 0;

  for (;;) {
    const controller = new AbortController();
    let deadlineRecorded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Convert to a result before the race so a late rejection is consumed and a late resolution cannot sync.
    const attempt: Promise<PostActionStateAttempt> = request(
      { type: WalletMessageType.GetStateRequest },
      { signal: controller.signal }
    ).then(
      (response): PostActionStateAttempt => ({ kind: 'response', response }),
      (error: unknown): PostActionStateAttempt => ({ kind: 'error', error })
    );
    const winner = await new Promise<PostActionStateWinner>(resolve => {
      timer = setTimeout(() => {
        // Record the deadline while the request is still pending, and only then abort.
        deadlineRecorded = true;
        try {
          controller.abort();
        } catch {
          // A synchronous Error('Aborted') must not clear the deadline or reject the action.
        }
        resolve({ kind: 'deadline' });
      }, POST_ACTION_STATE_ATTEMPT_MS);
      void attempt.then(result => {
        if (deadlineRecorded) return;
        if (timer !== undefined) clearTimeout(timer);
        resolve(result);
      });
    });

    if (winner.kind === 'deadline') {
      deadlineAttempts += 1;
      if (deadlineAttempts >= POST_ACTION_STATE_DEADLINE_ATTEMPTS) return { outcome: 'pending' };
    } else if (winner.kind === 'error') {
      return { outcome: 'pending' };
    } else if (winner.response.type !== WalletMessageType.GetStateResponse) {
      return { outcome: 'pending' };
    } else if (winner.response.state.backendInitialized !== false) {
      return { outcome: 'synced', state: winner.response.state };
    } else {
      uninitializedAttempts += 1;
      if (uninitializedAttempts >= POST_ACTION_STATE_UNINITIALIZED_ATTEMPTS) return { outcome: 'pending' };
    }

    const delayMs = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 3_000);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

/**
 * The faucet's own metadata of each token, as last given to the store.
 * `assetsMetadata` holds it with the user's override applied, so a cleared override needs this copy.
 */
const faucetAssetsMetadata = new Map<string, AssetMetadata>();

/** Exported for tests: the map is module-wide and would otherwise leak between cases. */
export function __resetFaucetAssetsMetadataForTest(): void {
  faucetAssetsMetadata.clear();
}

function faucetMetadataFor(state: WalletStore, faucetId: string): AssetMetadata | undefined {
  const recorded = faucetAssetsMetadata.get(faucetId);
  if (recorded) return recorded;
  // An entry that no override changed is the faucet's own record.
  return state.tokenMetadataOverrides[faucetId] === undefined ? state.assetsMetadata[faucetId] : undefined;
}

/**
 * The faucet's own metadata of a token, never an entry an override made.
 * Whether a faucet's metadata is fetched or adopted depends on this, not on `assetsMetadata`:
 * an override on a faucet with no record makes an entry there, and the faucet's record must still come.
 */
export function faucetMetadataOf(faucetId: string): AssetMetadata | undefined {
  return faucetMetadataFor(useWalletStore.getState(), faucetId);
}

/** The metadata to show. Without the faucet's metadata, an override applies to the unknown-token placeholder. */
function shownMetadata(
  base: AssetMetadata | undefined,
  override: TokenMetadataOverride | undefined
): AssetMetadata | undefined {
  if (base) return applyMetadataOverride(base, override);
  if (override) return applyMetadataOverride(DEFAULT_TOKEN_METADATA, override);
  return undefined;
}

/**
 * Applies `overrides` to the store entries and the balance rows of `faucetIds`.
 * A row's balance was divided by `10 ** row.metadata.decimals`, so a change of decimals shifts it
 * by the difference. Home then shows the new scale at once, with no new read.
 * The native token's rows and each account's display row (`balancesDisplayFaucetId`) keep the reader's build.
 * Any other faucet that cannot be overridden shows its own record, so an override stored before the wallet named it goes.
 */
function withOverrides(
  state: WalletStore,
  overrides: TokenMetadataOverrides,
  faucetIds: string[]
): Pick<WalletStore, 'tokenMetadataOverrides' | 'assetsMetadata' | 'balances'> {
  const assetsMetadata = { ...state.assetsMetadata };
  let balances = state.balances;
  for (const faucetId of faucetIds) {
    if (isNativeFaucetId(faucetId)) continue;
    const shown = shownMetadata(faucetMetadataFor(state, faucetId), overrideFor(overrides, faucetId));
    if (shown) assetsMetadata[faucetId] = shown;
    else delete assetsMetadata[faucetId];
    // Without any metadata, the rows show the placeholder until the next balance read.
    const rowMetadata = shown ?? DEFAULT_TOKEN_METADATA;
    balances = Object.fromEntries(
      Object.entries(balances).map(([account, rows]) => [
        account,
        remapBalanceRows(rows, row =>
          row.tokenId === faucetId && faucetId !== state.balancesDisplayFaucetId[account]
            ? {
                ...row,
                metadata: rowMetadata,
                tokenSlug: rowMetadata.symbol,
                balance: new BigNumber(row.balance).shiftedBy(row.metadata.decimals - rowMetadata.decimals).toNumber(),
                ...balancePrice(state.tokenPrices, faucetId, rowMetadata.symbol)
              }
            : row
        )
      ])
    );
  }
  return { tokenMetadataOverrides: overrides, assetsMetadata, balances };
}

/**
 * Lands an account's balance rows with the overrides current now: a read that began before a save or
 * a reset built its rows from the overrides it read then. It records the account's `midenFaucetId`
 * first, so `withOverrides` leaves that display row as the reader built it, as it does the native
 * row. It re-applies every faucet the read built a row with an override for (`overriddenFaucetIds`),
 * so a reset in flight still lands, and every faucet the store holds a record or an override for.
 * Any other row stays as built: the store could only replace it with the placeholder.
 */
export function withLandedBalances(
  state: WalletStore,
  accountAddress: string,
  rows: WalletStore['balances'][string],
  midenFaucetId: string | null,
  overriddenFaucetIds: ReadonlySet<string>,
  snapshot?: BalanceSnapshot
): Pick<
  WalletStore,
  | 'tokenMetadataOverrides'
  | 'assetsMetadata'
  | 'balances'
  | 'balancesDisplayFaucetId'
  | 'balancesLoading'
  | 'balancesLastFetched'
  | 'balanceRefreshFailed'
> {
  const balancesDisplayFaucetId = { ...state.balancesDisplayFaucetId };
  if (midenFaucetId === null) delete balancesDisplayFaucetId[accountAddress];
  else balancesDisplayFaucetId[accountAddress] = midenFaucetId;
  const landed = { ...state, balances: { ...state.balances, [accountAddress]: rows }, balancesDisplayFaucetId };
  const faucetIds = rows
    .map(row => row.tokenId)
    .filter(
      id =>
        overriddenFaucetIds.has(id) ||
        state.tokenMetadataOverrides[id] !== undefined ||
        faucetMetadataFor(state, id) !== undefined
    );
  const result = {
    ...withOverrides(landed, state.tokenMetadataOverrides, faucetIds),
    balancesDisplayFaucetId,
    balancesLoading: { ...state.balancesLoading, [accountAddress]: false },
    balancesLastFetched: { ...state.balancesLastFetched, [accountAddress]: Date.now() },
    balanceRefreshFailed: { ...state.balanceRefreshFailed, [accountAddress]: false }
  };
  const finalRows = result.balances[accountAddress];
  if (snapshot && finalRows) tagBalanceSnapshot(finalRows, snapshot, accountAddress);
  return result;
}

function withTokenMetadataOverride(
  state: WalletStore,
  faucetId: string,
  override: TokenMetadataOverride | undefined
): Pick<WalletStore, 'tokenMetadataOverrides' | 'assetsMetadata' | 'balances'> {
  const overrides = { ...state.tokenMetadataOverrides };
  if (override === undefined) delete overrides[faucetId];
  else overrides[faucetId] = override;
  return withOverrides(state, overrides, [faucetId]);
}

/**
 * Shows the change at once, then stores it.
 * When the write fails, the previous override of this faucet comes back, and the call rejects.
 */
async function changeTokenMetadataOverride(
  faucetId: string,
  override: TokenMetadataOverride | undefined
): Promise<void> {
  const previous = useWalletStore.getState().tokenMetadataOverrides[faucetId];
  useWalletStore.setState(state => withTokenMetadataOverride(state, faucetId, override));
  try {
    await writeTokenMetadataOverride(faucetId, override);
  } catch (error) {
    useWalletStore.setState(state => withTokenMetadataOverride(state, faucetId, previous));
    throw error;
  }
}

/**
 * Drops the decimals from the override of each faucet whose own record has a known scale.
 * The user stated them while the scale was unknown. Kept, they would come back as a known scale
 * whenever the record is missing again: a failed fetch, a schema clear, a start before the cache loads.
 * Runs wherever a record or an override arrives, after the state that records it.
 */
function retireStatedDecimals(faucetIds: string[]): void {
  const state = useWalletStore.getState();
  for (const faucetId of faucetIds) {
    const override = state.tokenMetadataOverrides[faucetId];
    if (override?.decimals === undefined || !canOverrideMetadata(faucetId)) continue;
    if (!hasKnownScale(faucetMetadataFor(state, faucetId))) continue;
    changeTokenMetadataOverride(faucetId, { name: override.name, symbol: override.symbol }).catch(error =>
      console.warn('Token metadata override update failed', error)
    );
  }
}

let storageHealthEpoch = 0;

export const useWalletStore = create<WalletStore>()(
  subscribeWithSelector((set, get) => ({
    // Initial wallet state
    status: WalletStatus.Idle,
    accounts: [],
    currentAccount: null,
    networks: [],
    settings: null,
    ownMnemonic: null,

    // Initial balance state
    balances: {},
    balancesLoading: {},
    balanceReadFailed: {},
    balanceRefreshFailed: {},
    balanceReadInFlight: {},
    balancesLastFetched: {},
    balancesDisplayFaucetId: {},

    // Initial assets state
    assetsMetadata: {},
    tokenMetadataOverrides: {},

    // Initial UI state
    selectedNetworkId: null,
    confirmation: null,

    // Initial fiat currency state
    selectedFiatCurrency: null,
    fiatRates: null,
    fiatRatesLoading: false,
    tokenPrices: {},
    tokenPricesStatus: 'loading',

    // Initial sync state
    isInitialized: false,
    isSyncing: false,
    lastSyncedAt: null,
    hasCompletedInitialSync: false,

    // Initial transaction and dApp browser UI state
    isDappBrowserOpen: false,
    activeDappSessionId: null,
    lastCompletedTxHash: null,
    isTransactionModalOpen: false,
    isTransactionModalDismissedByUser: false,

    // Initial note toast state (mobile only)
    seenNoteIds: new Set<string>(),
    isNoteToastVisible: false,
    noteToastShownAt: null,

    // Initial extension sync state
    extensionClaimableNotes: null,

    // Sync action - updates store from backend state
    syncFromBackend: (state: MidenState) => {
      const prevStatus = get().status;
      const justBecameReady = state.status === WalletStatus.Ready && prevStatus !== WalletStatus.Ready;

      set({
        status: state.status,
        accounts: state.accounts,
        currentAccount: state.currentAccount,
        networks: state.networks,
        settings: state.settings,
        ownMnemonic: state.ownMnemonic,
        seedPhraseStatus: state.seedPhraseStatus,
        storageUnavailable: state.storageUnavailable,
        storageFailure: state.storageFailure,
        isInitialized: true,
        lastSyncedAt: Date.now()
      });

      // The encrypted backup reads its storage index on unlock (architecture doc 7.3). Here, after the
      // unlock's queue task ended, never inside it: a peer's account rename waits on that same queue.
      // A popup that opens on an unlocked service worker turns Ready too, which is its foreground.
      if (justBecameReady) {
        get()
          .refreshBackup('unlock')
          .catch(err => console.warn('[syncFromBackend] the backup refresh on unlock failed:', err));
      }

      // Immediately fetch balances when wallet becomes Ready (before any React effects).
      // Through the store action: with nothing on screen it queues for the WASM lock rather
      // than skipping, and called here it holds the lock before the first sync tick can, so an
      // import's balance lands in one local read instead of after the sync (#1123).
      // On extension, skip — balances arrive via SyncCompleted broadcast from service worker
      if (justBecameReady && state.currentAccount && !state.storageUnavailable && !isExtension()) {
        const address = state.currentAccount.publicKey;
        get()
          .fetchBalances(address, get().assetsMetadata)
          .catch(err => {
            // Loading is left as it was: with nothing read yet, clearing it would show the
            // zero placeholder as a real "$0.00". The balance poll retries.
            console.warn('[syncFromBackend] Initial balance fetch failed:', err);
          });
      }
    },

    // Auth actions
    registerWallet: async (walletType, password, mnemonic, ownMnemonic, guardianEndpoint, accessCode) => {
      console.log('[WalletStore] registerWallet called with walletType:', walletType);
      const res = await request({
        type: WalletMessageType.NewWalletRequest,
        walletType,
        password,
        mnemonic,
        ownMnemonic,
        guardianEndpoint,
        accessCode
      });
      assertResponse(res.type === WalletMessageType.NewWalletResponse);
      // State will be synced via StateUpdated notification
    },

    registerWalletFromHotKey: async (password, keyPairPayload, guardianEndpoint) => {
      const res = await request({
        type: WalletMessageType.NewWalletFromHotKeyRequest,
        password,
        keyPairPayload,
        guardianEndpoint
      });
      assertResponse(res.type === WalletMessageType.NewWalletFromHotKeyResponse);
      // State will be synced via StateUpdated notification
    },

    importWalletFromClient: async (password, mnemonic, walletAccounts, importedAccounts) => {
      const res = await request({
        type: WalletMessageType.ImportFromClientRequest,
        password,
        mnemonic,
        walletAccounts,
        importedAccounts
      });
      assertResponse(res.type === WalletMessageType.ImportFromClientResponse);
    },

    unlock: async password => {
      const res = await request({
        type: WalletMessageType.UnlockRequest,
        password
      });
      assertResponse(res.type === WalletMessageType.UnlockResponse);
    },

    platformUnlock: async command => {
      const res = await request({ type: WalletMessageType.PlatformUnlockRequest, command });
      assertResponse(res.type === WalletMessageType.PlatformUnlockResponse);
      return res.result;
    },

    // Account actions
    createAccount: async (walletType, name) => {
      const res = await request({
        type: WalletMessageType.CreateAccountRequest,
        walletType,
        name
      });
      assertResponse(res.type === WalletMessageType.CreateAccountResponse);

      // Pull fresh state right away. The StateUpdated broadcast is advisory and can
      // race the CreateAccount response (extension port reconnect, SW waking, etc.),
      // leaving consumers that await createAccount looking at a stale accounts array.
      const refresh = await refreshStateAfterAction();
      if (refresh.outcome === 'pending') return 'pending';
      get().syncFromBackend(refresh.state);
      return 'synced';
    },

    updateCurrentAccount: async accountPublicKey => {
      const { accounts, currentAccount, resetSeenNotes } = get();
      const prevAccount = currentAccount;
      const newAccount = accounts.find(a => a.publicKey === accountPublicKey) || null;

      // Reset seen notes when switching accounts
      resetSeenNotes();

      // Optimistic update
      if (newAccount) {
        set({ currentAccount: newAccount });
      }

      try {
        const res = await request({
          type: WalletMessageType.UpdateCurrentAccountRequest,
          accountPublicKey
        });
        assertResponse(res.type === WalletMessageType.UpdateCurrentAccountResponse);
      } catch (error) {
        // Rollback on error
        set({ currentAccount: prevAccount });
        throw error;
      }
    },

    editAccountName: async (accountPublicKey, name) => {
      const { accounts } = get();
      const prevAccounts = accounts;

      // Optimistic update
      set({
        accounts: accounts.map(a => (a.publicKey === accountPublicKey ? { ...a, name: name.trim() } : a))
      });

      try {
        const res = await request({
          type: WalletMessageType.EditAccountRequest,
          accountPublicKey,
          name
        });
        assertResponse(res.type === WalletMessageType.EditAccountResponse);
      } catch (error) {
        // Rollback on error
        set({ accounts: prevAccounts });
        throw error;
      }
    },

    removeSeedPhrase: async password => {
      const res = await request({ type: WalletMessageType.RemoveSeedPhraseRequest, password });
      assertResponse(res.type === WalletMessageType.RemoveSeedPhraseResponse);
      const refresh = await refreshStateAfterAction();
      if (refresh.outcome === 'synced') {
        get().syncFromBackend(refresh.state);
        return 'synced';
      }
      set({ seedPhraseStatus: 'removed' });
      return 'pending';
    },
    provideRecoverySeed: async (transactionId, mnemonic, action) => {
      const res = await request({
        type: WalletMessageType.ProvideRecoverySeedRequest,
        transactionId,
        mnemonic,
        action
      });
      assertResponse(res.type === WalletMessageType.ProvideRecoverySeedResponse);
    },
    prepareRecoveryTransaction: async transactionId => {
      const res = await request({ type: WalletMessageType.PrepareRecoveryRequest, transactionId });
      assertResponse(res.type === WalletMessageType.PrepareRecoveryResponse);
      return { ready: res.ready, coldPublicKey: res.coldPublicKey };
    },
    releaseRecoveryAuthorization: async transactionId => {
      const res = await request({ type: WalletMessageType.ReleaseRecoveryRequest, transactionId });
      assertResponse(res.type === WalletMessageType.ReleaseRecoveryResponse);
    },
    revealMnemonic: async password => {
      const res = await request({
        type: WalletMessageType.RevealMnemonicRequest,
        password
      });
      assertResponse(res.type === WalletMessageType.RevealMnemonicResponse);
      return res.mnemonic;
    },

    exportWalletBackupMaterial: async password => {
      const res = await request({
        type: WalletMessageType.ExportWalletBackupMaterialRequest,
        password
      });
      assertResponse(res.type === WalletMessageType.ExportWalletBackupMaterialResponse);
      return res.material;
    },

    revealPrivateKey: async (accountPublicKey, password) => {
      const res = await request({
        type: WalletMessageType.RevealPrivateKeyRequest,
        accountPublicKey,
        password
      });
      assertResponse(res.type === WalletMessageType.RevealPrivateKeyResponse);
      return res.privateKey;
    },

    exportAccountFile: async (accountPublicKey, password) => {
      const res = await request({
        type: WalletMessageType.ExportAccountFileRequest,
        accountPublicKey,
        password
      });
      assertResponse(res.type === WalletMessageType.ExportAccountFileResponse);
      // Buffer is IMPORTED, never the bare global, so the decode does not depend on whatever global
      // Buffer a realm has: a stub whose `from()` ignores the encoding (as public/globals.js once
      // installed) returns an EMPTY array, and the user is handed a 0-byte account file with a success message.
      // A VIEW over the decoded buffer, not a copy of it, so the array the export screen zeroes is
      // the only mutable plaintext of the account's auth key this realm holds. The three-argument
      // form is bounded to this buffer's own region, so Node's shared pool is never exposed.
      const decoded = Buffer.from(res.accountFileBase64, 'base64');
      return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    },

    revealHotKey: async (accountPublicKey, password) => {
      const res = await request({
        type: WalletMessageType.RevealHotKeyRequest,
        accountPublicKey,
        password
      });
      assertResponse(res.type === WalletMessageType.RevealHotKeyResponse);
      return res.keyPairPayload;
    },

    importAccount: async (privateKey, name) => {
      const res = await request({
        type: WalletMessageType.ImportAccountRequest,
        privateKey,
        name
      });
      assertResponse(res.type === WalletMessageType.ImportAccountResponse);
      return res.accountPublicKey;
    },

    // Settings actions
    updateSettings: async newSettings => {
      const { settings } = get();
      const prevSettings = settings;
      const optimisticSettings = settings ? { ...settings, ...newSettings } : (newSettings as any);

      // Optimistic update
      set({
        settings: optimisticSettings
      });

      try {
        const res = await request({
          type: WalletMessageType.UpdateSettingsRequest,
          settings: newSettings
        });
        assertResponse(res.type === WalletMessageType.UpdateSettingsResponse);
      } catch (error) {
        // Roll back only keys still holding this call's optimistic value so concurrent updates survive.
        set(state => {
          const currentSettings = state.settings;
          if (!prevSettings) {
            return currentSettings === optimisticSettings ? { settings: prevSettings } : state;
          }
          if (!currentSettings) {
            return state;
          }
          const rolledBack: Record<string, unknown> = { ...currentSettings };
          for (const key of Object.keys(newSettings)) {
            if (
              (currentSettings as Record<string, unknown>)[key] === (optimisticSettings as Record<string, unknown>)[key]
            ) {
              if (key in prevSettings) {
                rolledBack[key] = (prevSettings as Record<string, unknown>)[key];
              } else {
                delete rolledBack[key];
              }
            }
          }
          return { settings: rolledBack as any };
        });
        throw error;
      }
    },

    readSpendingLimit: async accountId => {
      const res = await request({
        type: WalletMessageType.GetSpendingLimitRequest,
        accountId
      });
      assertResponse(res.type === WalletMessageType.GetSpendingLimitResponse);
      return res.configuration === undefined ? undefined : parsePersistedSpendingLimit(res.configuration);
    },

    saveSpendingLimit: async (draft, observedRevision, strictlyAuthenticated) => {
      const res = await request({
        type: WalletMessageType.SaveSpendingLimitRequest,
        draft: toSerializedSpendingLimitDraft(draft),
        observedRevision,
        strictlyAuthenticated
      });
      assertResponse(res.type === WalletMessageType.SaveSpendingLimitResponse);
      return res.configuration === undefined ? undefined : parsePersistedSpendingLimit(res.configuration);
    },

    assessSpendingLimit: async (accountId, spends) => {
      const res = await request({
        type: WalletMessageType.AssessSpendingLimitRequest,
        accountId,
        spends: spends.map(spend => ({ faucetId: spend.faucetId, amount: spend.amount.toString() }))
      });
      assertResponse(res.type === WalletMessageType.AssessSpendingLimitResponse);
      return res.assessment === undefined ? undefined : parseSerializedSpendingLimitAssessment(res.assessment);
    },

    getStrictAuthenticationProtectors: async () => {
      const res = await request({ type: WalletMessageType.GetStrictAuthenticationProtectorsRequest });
      assertResponse(res.type === WalletMessageType.GetStrictAuthenticationProtectorsResponse);
      return res.protectors;
    },

    verifyStrictActionAuthentication: async (credential, purpose) => {
      const res = await request({
        type: WalletMessageType.VerifyStrictActionAuthenticationRequest,
        credential,
        purpose
      });
      assertResponse(res.type === WalletMessageType.VerifyStrictActionAuthenticationResponse);
    },

    // Signing actions
    signTransaction: async (publicKey, signingInputs) => {
      const res = await request({
        type: WalletMessageType.SignTransactionRequest,
        publicKey,
        signingInputs
      });
      assertResponse(res.type === WalletMessageType.SignTransactionResponse);
      const signatureAsHex = res.signature;
      return new Uint8Array(Buffer.from(signatureAsHex, 'hex'));
    },

    signWord: async (publicKey, wordHex, transactionId, rotationProposal) => {
      const res = await request({
        type: WalletMessageType.SignWordRequest,
        transactionId,
        ...(rotationProposal === true && { rotationProposal }),
        publicKey,
        wordHex
      });
      assertResponse(res.type === WalletMessageType.SignWordResponse);
      return res.signature;
    },

    signEvm: async (accountPublicKey, operation) => {
      const res = await request({
        type: WalletMessageType.SignEvmRequest,
        accountPublicKey,
        operation
      });
      assertResponse(res.type === WalletMessageType.SignEvmResponse);
      return res.result;
    },

    signRelay: async (accountPublicKey, relayRequest) => {
      const res = await request({
        type: WalletMessageType.SignRelayRequest,
        accountPublicKey,
        request: relayRequest
      });
      assertResponse(res.type === WalletMessageType.SignRelayResponse);
      return res.result;
    },

    perpsListBurners: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.PerpsListBurnersRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.PerpsListBurnersResponse);
      return res.burners;
    },

    perpsCreateBurner: async (accountPublicKey, alias) => {
      const res = await request({
        type: WalletMessageType.PerpsCreateBurnerRequest,
        accountPublicKey,
        alias
      });
      assertResponse(res.type === WalletMessageType.PerpsCreateBurnerResponse);
      return res.burner;
    },

    perpsRenameBurner: async (accountPublicKey, burnerIndex, alias) => {
      const res = await request({
        type: WalletMessageType.PerpsRenameBurnerRequest,
        accountPublicKey,
        burnerIndex,
        alias
      });
      assertResponse(res.type === WalletMessageType.PerpsRenameBurnerResponse);
      return res.burners;
    },

    perpsRestoreBurners: async (accountPublicKey, discovered) => {
      const res = await request({
        type: WalletMessageType.PerpsRestoreBurnersRequest,
        accountPublicKey,
        discovered
      });
      assertResponse(res.type === WalletMessageType.PerpsRestoreBurnersResponse);
      return res.burners;
    },

    perpsPreviewBurnerAddresses: async (accountPublicKey, startIndex, count) => {
      const res = await request({
        type: WalletMessageType.PerpsPreviewBurnerAddressesRequest,
        accountPublicKey,
        startIndex,
        count
      });
      assertResponse(res.type === WalletMessageType.PerpsPreviewBurnerAddressesResponse);
      return res.addresses;
    },

    perpsEnsureAgent: async (accountPublicKey, burnerIndex, opts) => {
      const res = await request({
        type: WalletMessageType.PerpsEnsureAgentRequest,
        accountPublicKey,
        burnerIndex,
        forceRotate: opts?.forceRotate
      });
      assertResponse(res.type === WalletMessageType.PerpsEnsureAgentResponse);
      return res.result;
    },

    perpsMarkAgentApproved: async (accountPublicKey, burnerIndex, agentAddress) => {
      const res = await request({
        type: WalletMessageType.PerpsMarkAgentApprovedRequest,
        accountPublicKey,
        burnerIndex,
        agentAddress
      });
      assertResponse(res.type === WalletMessageType.PerpsMarkAgentApprovedResponse);
    },

    perpsSignL1Action: async (accountPublicKey, burnerIndex, action, opts) => {
      const res = await request({
        type: WalletMessageType.PerpsSignL1ActionRequest,
        accountPublicKey,
        burnerIndex,
        action,
        vaultAddress: opts?.vaultAddress,
        expiresAfter: opts?.expiresAfter
      });
      assertResponse(res.type === WalletMessageType.PerpsSignL1ActionResponse);
      return res.result;
    },

    perpsSignUserAction: async (accountPublicKey, burnerIndex, action, opts) => {
      const res = await request({
        type: WalletMessageType.PerpsSignUserActionRequest,
        accountPublicKey,
        burnerIndex,
        action,
        credential: opts?.credential,
        platformCredential: opts?.platformCredential,
        authPurpose: opts?.authPurpose
      });
      assertResponse(res.type === WalletMessageType.PerpsSignUserActionResponse);
      return res.result;
    },

    perpsSignBurnerEvmOp: async (accountPublicKey, burnerIndex, evmRequest) => {
      const res = await request({
        type: WalletMessageType.PerpsSignBurnerEvmOpRequest,
        accountPublicKey,
        burnerIndex,
        request: evmRequest
      });
      assertResponse(res.type === WalletMessageType.PerpsSignBurnerEvmOpResponse);
      return res.result;
    },

    predictionsListBurners: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.PredictionsListBurnersRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.PredictionsListBurnersResponse);
      return res.burners;
    },

    predictionsCreateBurner: async (accountPublicKey, alias) => {
      const res = await request({
        type: WalletMessageType.PredictionsCreateBurnerRequest,
        accountPublicKey,
        alias
      });
      assertResponse(res.type === WalletMessageType.PredictionsCreateBurnerResponse);
      return res.burner;
    },

    predictionsRenameBurner: async (accountPublicKey, burnerIndex, alias) => {
      const res = await request({
        type: WalletMessageType.PredictionsRenameBurnerRequest,
        accountPublicKey,
        burnerIndex,
        alias
      });
      assertResponse(res.type === WalletMessageType.PredictionsRenameBurnerResponse);
      return res.burners;
    },

    predictionsRestoreBurners: async (accountPublicKey, discovered) => {
      const res = await request({
        type: WalletMessageType.PredictionsRestoreBurnersRequest,
        accountPublicKey,
        discovered
      });
      assertResponse(res.type === WalletMessageType.PredictionsRestoreBurnersResponse);
      return res.burners;
    },

    predictionsPreviewBurnerAddresses: async (accountPublicKey, startIndex, count) => {
      const res = await request({
        type: WalletMessageType.PredictionsPreviewBurnerAddressesRequest,
        accountPublicKey,
        startIndex,
        count
      });
      assertResponse(res.type === WalletMessageType.PredictionsPreviewBurnerAddressesResponse);
      return res.addresses;
    },

    predictionsEnsureAgent: async (accountPublicKey, burnerIndex, opts) => {
      const res = await request({
        type: WalletMessageType.PredictionsEnsureAgentRequest,
        accountPublicKey,
        burnerIndex,
        forceRotate: opts?.forceRotate
      });
      assertResponse(res.type === WalletMessageType.PredictionsEnsureAgentResponse);
      return res.result;
    },

    predictionsMarkAgentApproved: async (accountPublicKey, burnerIndex, agentAddress) => {
      const res = await request({
        type: WalletMessageType.PredictionsMarkAgentApprovedRequest,
        accountPublicKey,
        burnerIndex,
        agentAddress
      });
      assertResponse(res.type === WalletMessageType.PredictionsMarkAgentApprovedResponse);
    },

    predictionsSignL1Action: async (accountPublicKey, burnerIndex, action, opts) => {
      const res = await request({
        type: WalletMessageType.PredictionsSignL1ActionRequest,
        accountPublicKey,
        burnerIndex,
        action,
        vaultAddress: opts?.vaultAddress,
        expiresAfter: opts?.expiresAfter
      });
      assertResponse(res.type === WalletMessageType.PredictionsSignL1ActionResponse);
      return res.result;
    },

    predictionsSignUserAction: async (accountPublicKey, burnerIndex, action, opts) => {
      const res = await request({
        type: WalletMessageType.PredictionsSignUserActionRequest,
        accountPublicKey,
        burnerIndex,
        action,
        credential: opts?.credential,
        platformCredential: opts?.platformCredential
      });
      assertResponse(res.type === WalletMessageType.PredictionsSignUserActionResponse);
      return res.result;
    },

    predictionsSignBurnerEvmOp: async (accountPublicKey, burnerIndex, evmRequest) => {
      const res = await request({
        type: WalletMessageType.PredictionsSignBurnerEvmOpRequest,
        accountPublicKey,
        burnerIndex,
        request: evmRequest
      });
      assertResponse(res.type === WalletMessageType.PredictionsSignBurnerEvmOpResponse);
      return res.result;
    },

    shieldGetOrCreateBurner: async (accountPublicKey, origin, chainId, mode) => {
      const res = await request({
        type: WalletMessageType.ShieldGetOrCreateBurnerRequest,
        accountPublicKey,
        origin,
        chainId,
        mode
      });
      assertResponse(res.type === WalletMessageType.ShieldGetOrCreateBurnerResponse);
      return res.burner;
    },

    shieldRotateBurner: async (accountPublicKey, origin, chainId) => {
      const res = await request({
        type: WalletMessageType.ShieldRotateBurnerRequest,
        accountPublicKey,
        origin,
        chainId
      });
      assertResponse(res.type === WalletMessageType.ShieldRotateBurnerResponse);
      return res.burner;
    },

    shieldRetireBurner: async (accountPublicKey, origin) => {
      const res = await request({
        type: WalletMessageType.ShieldRetireBurnerRequest,
        accountPublicKey,
        origin
      });
      assertResponse(res.type === WalletMessageType.ShieldRetireBurnerResponse);
      return res.burner;
    },

    shieldListBurners: async (accountPublicKey, includeRetired) => {
      const res = await request({
        type: WalletMessageType.ShieldListBurnersRequest,
        accountPublicKey,
        includeRetired
      });
      assertResponse(res.type === WalletMessageType.ShieldListBurnersResponse);
      return res.burners;
    },

    shieldUpdateBurner: async (accountPublicKey, origin, patch) => {
      const res = await request({
        type: WalletMessageType.ShieldUpdateBurnerRequest,
        accountPublicKey,
        origin,
        patch
      });
      assertResponse(res.type === WalletMessageType.ShieldUpdateBurnerResponse);
      return res.burner;
    },

    shieldPreviewAddresses: async (accountPublicKey, startSiteIndex, siteCount, epochsPerSite, startEpoch) => {
      const res = await request({
        type: WalletMessageType.ShieldDerivePreviewRequest,
        accountPublicKey,
        startSiteIndex,
        siteCount,
        epochsPerSite,
        ...(startEpoch !== undefined ? { startEpoch } : {})
      });
      assertResponse(res.type === WalletMessageType.ShieldDerivePreviewResponse);
      return res.addresses;
    },

    shieldSignEvmOp: async (accountPublicKey, origin, chainId, evmRequest) => {
      const res = await request({
        type: WalletMessageType.ShieldSignEvmOpRequest,
        accountPublicKey,
        origin,
        chainId,
        request: evmRequest
      });
      assertResponse(res.type === WalletMessageType.ShieldSignEvmOpResponse);
      return res.result;
    },

    shieldSignPersonalMessage: async (accountPublicKey, origin, message) => {
      const res = await request({
        type: WalletMessageType.ShieldSignPersonalMessageRequest,
        accountPublicKey,
        origin,
        message
      });
      assertResponse(res.type === WalletMessageType.ShieldSignPersonalMessageResponse);
      return res.result;
    },

    shieldSignTypedData: async (accountPublicKey, origin, chainId, typedData) => {
      const res = await request({
        type: WalletMessageType.ShieldSignTypedDataRequest,
        accountPublicKey,
        origin,
        chainId,
        typedData
      });
      assertResponse(res.type === WalletMessageType.ShieldSignTypedDataResponse);
      return res.result;
    },

    shieldGetTransitRingStatus: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.ShieldGetTransitRingStatusRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.ShieldGetTransitRingStatusResponse);
      return res.status;
    },

    shieldEnsureTransitRing: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.ShieldEnsureTransitRingRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.ShieldEnsureTransitRingResponse);
      return res.status;
    },

    shieldGetActiveTabState: async () => {
      const res = await request({
        type: WalletMessageType.ShieldGetActiveTabStateRequest
      });
      assertResponse(res.type === WalletMessageType.ShieldGetActiveTabStateResponse);
      return res.state;
    },

    shieldSetSidePanelOpen: async open => {
      const res = await request({
        type: WalletMessageType.ShieldSetSidePanelOpenRequest,
        open
      });
      assertResponse(res.type === WalletMessageType.ShieldSetSidePanelOpenResponse);
    },

    shieldResolveConfirm: async (confirmId, approved, clampedCalls) => {
      const res = await request({
        type: WalletMessageType.ShieldResolveConfirmRequest,
        confirmId,
        approved,
        clampedCalls
      });
      assertResponse(res.type === WalletMessageType.ShieldResolveConfirmResponse);
      return res.resolved;
    },

    shieldGetPendingConfirm: async confirmId => {
      const res = await request({
        type: WalletMessageType.ShieldGetPendingConfirmRequest,
        confirmId
      });
      assertResponse(res.type === WalletMessageType.ShieldGetPendingConfirmResponse);
      return res.confirm;
    },

    shieldConnectTab: async (accountPublicKey, origin, chainId, mode) => {
      const res = await request({
        type: WalletMessageType.ShieldConnectTabRequest,
        accountPublicKey,
        origin,
        chainId,
        mode
      });
      assertResponse(res.type === WalletMessageType.ShieldConnectTabResponse);
      return res.state;
    },

    shieldDisconnectTab: async origin => {
      const res = await request({
        type: WalletMessageType.ShieldDisconnectTabRequest,
        origin
      });
      assertResponse(res.type === WalletMessageType.ShieldDisconnectTabResponse);
      return res.state;
    },

    shieldSwitchChain: async (accountPublicKey, origin, chainId) => {
      const res = await request({
        type: WalletMessageType.ShieldSwitchChainRequest,
        accountPublicKey,
        origin,
        chainId
      });
      assertResponse(res.type === WalletMessageType.ShieldSwitchChainResponse);
      return res.state;
    },

    shieldSetMode: async (accountPublicKey, origin, mode) => {
      const res = await request({
        type: WalletMessageType.ShieldSetModeRequest,
        accountPublicKey,
        origin,
        mode
      });
      assertResponse(res.type === WalletMessageType.ShieldSetModeResponse);
      return res.state;
    },

    shieldSubmitInternalBatch: async (accountPublicKey, origin, chainId, calls, target) => {
      const res = await request({
        type: WalletMessageType.ShieldSubmitInternalBatchRequest,
        accountPublicKey,
        origin,
        chainId,
        calls,
        ...(target ? { target } : {})
      });
      assertResponse(res.type === WalletMessageType.ShieldSubmitInternalBatchResponse);
      return { jobId: res.jobId, txHash: res.txHash };
    },

    persistNewHotKey: async (newHotPubKey, newHotCiphertext) => {
      const res = await request({
        type: WalletMessageType.PersistNewHotKeyRequest,
        newHotPubKey,
        newHotCiphertext
      });
      assertResponse(res.type === WalletMessageType.PersistNewHotKeyResponse);
    },

    swapHotKey: async (accountPublicKey, newHotPubKey, expectedHotPubKey) => {
      const res = await request({
        type: WalletMessageType.SwapHotKeyRequest,
        accountPublicKey,
        newHotPubKey,
        expectedHotPubKey
      });
      assertResponse(res.type === WalletMessageType.SwapHotKeyResponse);
    },

    importHotKeyPair: async (accountPublicKey, keyPairPayload) => {
      const res = await request({
        type: WalletMessageType.ImportHotKeyPairRequest,
        accountPublicKey,
        keyPairPayload
      });
      assertResponse(res.type === WalletMessageType.ImportHotKeyPairResponse);
    },

    setGuardianEndpoint: async (accountPublicKey, guardianEndpoint) => {
      const res = await request({
        type: WalletMessageType.SetGuardianEndpointRequest,
        accountPublicKey,
        guardianEndpoint
      });
      assertResponse(res.type === WalletMessageType.SetGuardianEndpointResponse);
    },

    revertGuardianEndpointAfterDiscard: async (accountPublicKey, discardedEndpoint, revertTo) => {
      const res = await request({
        type: WalletMessageType.RevertGuardianEndpointRequest,
        accountPublicKey,
        discardedEndpoint,
        revertTo
      });
      assertResponse(res.type === WalletMessageType.RevertGuardianEndpointResponse);
      return res.outcome;
    },

    setGuardianOperatorCommitment: async (accountPublicKey, guardianOperatorCommitment) => {
      const res = await request({
        type: WalletMessageType.SetGuardianOperatorCommitmentRequest,
        accountPublicKey,
        guardianOperatorCommitment
      });
      assertResponse(res.type === WalletMessageType.SetGuardianOperatorCommitmentResponse);
    },

    setGuardianSyncStatus: async (accountPublicKey, guardianSyncStatus) => {
      const res = await request({
        type: WalletMessageType.SetGuardianSyncStatusRequest,
        accountPublicKey,
        guardianSyncStatus
      });
      assertResponse(res.type === WalletMessageType.SetGuardianSyncStatusResponse);
    },

    markHotKeyRotatedOut: async (accountPublicKey, hotPublicKey, onChainHotCommitment) => {
      const res = await request({
        type: WalletMessageType.MarkHotKeyRotatedOutRequest,
        accountPublicKey,
        hotPublicKey,
        onChainHotCommitment
      });
      assertResponse(res.type === WalletMessageType.MarkHotKeyRotatedOutResponse);
    },

    retireRotatedOutHotKey: async (accountPublicKey, expectedHotPubKey) => {
      const res = await request({
        type: WalletMessageType.RetireRotatedOutHotKeyRequest,
        accountPublicKey,
        expectedHotPubKey
      });
      assertResponse(res.type === WalletMessageType.RetireRotatedOutHotKeyResponse);
    },

    refreshBackup: async reason => {
      const res = await request({ type: WalletMessageType.BackupRefreshRequest, reason });
      assertResponse(res.type === WalletMessageType.BackupRefreshResponse);
      return res.outcome;
    },

    deleteBackup: async () => {
      const res = await request({ type: WalletMessageType.BackupDeleteProfileRequest });
      assertResponse(res.type === WalletMessageType.BackupDeleteProfileResponse);
      return res.outcome;
    },

    checkGuardianDrift: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.CheckGuardianDriftRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.CheckGuardianDriftResponse);
      return res.guardianSyncStatus;
    },

    applyUserGuardianEndpoint: async (accountPublicKey, guardianEndpoint) => {
      const res = await request({
        type: WalletMessageType.ApplyUserGuardianEndpointRequest,
        accountPublicKey,
        guardianEndpoint
      });
      assertResponse(res.type === WalletMessageType.ApplyUserGuardianEndpointResponse);
      return res.outcome;
    },

    startGuardianRecovery: async accountPublicKey => {
      const res = await request({
        type: WalletMessageType.StartGuardianRecoveryRequest,
        accountPublicKey
      });
      assertResponse(res.type === WalletMessageType.StartGuardianRecoveryResponse);
      return res.started;
    },

    getPublicKeyForCommitment: async commitment => {
      const res = await request({
        type: WalletMessageType.GetPublicKeyForCommitmentRequest,
        commitment
      });
      assertResponse(res.type === WalletMessageType.GetPublicKeyForCommitmentResponse);
      return res.publicKey;
    },

    getAuthSecretKey: async key => {
      const res = await request({
        type: WalletMessageType.GetAuthSecretKeyRequest,
        key
      });
      assertResponse(res.type === WalletMessageType.GetAuthSecretKeyResponse);
      return res.key;
    },

    // DApp actions
    getDAppPayload: async id => {
      const res = await request({
        type: MidenMessageType.DAppGetPayloadRequest,
        id
      });
      assertResponse(res.type === MidenMessageType.DAppGetPayloadResponse);
      return res.payload;
    },

    simulateCustomTransaction: async (id: string) => {
      const res = await request({
        type: MidenMessageType.DAppSimulateTransactionRequest,
        id
      });
      assertResponse(res.type === MidenMessageType.DAppSimulateTransactionResponse);
      return { ...(res.effects && fromSimulatedEffectsWire(res.effects)), error: res.error };
    },

    estimateUsdcxBurnFee: async (accountPublicKey, destinationChainId) => {
      const res = await request({
        type: WalletMessageType.EstimateUsdcxBurnFeeRequest,
        accountPublicKey,
        destinationChainId
      });
      assertResponse(res.type === WalletMessageType.EstimateUsdcxBurnFeeResponse);
      const failure = burnFeeFailureOf(res);
      return res.outcome === 'measured'
        ? { outcome: 'measured', reserve: BigInt(res.feeReserve), faucetId: res.faucetId, scope: res.scope }
        : res.outcome === 'failed' && failure
          ? { outcome: 'failed', failure }
          : { outcome: res.outcome };
    },

    confirmDAppPermission: async (id, confirmed, accountId, privateDataPermission, allowedPrivateData) => {
      const res = await request({
        type: MidenMessageType.DAppPermConfirmationRequest,
        id,
        confirmed,
        accountPublicKey: confirmed ? accountId : '',
        privateDataPermission,
        allowedPrivateData
      });
      assertResponse(res.type === MidenMessageType.DAppPermConfirmationResponse);
    },

    confirmDAppSign: async (id, confirmed) => {
      const res = await request({
        type: MidenMessageType.DAppSignConfirmationRequest,
        id,
        confirmed
      });
      assertResponse(res.type === MidenMessageType.DAppSignConfirmationResponse);
    },

    confirmDAppPrivateNotes: async (id, confirmed) => {
      const res = await request({
        type: MidenMessageType.DAppPrivateNotesConfirmationRequest,
        id,
        confirmed
      });
      assertResponse(res.type === MidenMessageType.DAppPrivateNotesConfirmationResponse);
    },

    confirmDAppAssets: async (id, confirmed) => {
      const res = await request({
        type: MidenMessageType.DAppAssetsConfirmationRequest,
        id,
        confirmed
      });
      assertResponse(res.type === MidenMessageType.DAppAssetsConfirmationResponse);
    },

    confirmDAppImportPrivateNote: async (id, confirmed) => {
      const res = await request({
        type: MidenMessageType.DAppImportPrivateNoteConfirmationRequest,
        id,
        confirmed
      });
      assertResponse(res.type === MidenMessageType.DAppImportPrivateNoteConfirmationResponse);
    },

    confirmDAppConsumableNotes: async (id, confirmed) => {
      const res = await request({
        type: MidenMessageType.DAppConsumableNotesConfirmationRequest,
        id,
        confirmed
      });
      assertResponse(res.type === MidenMessageType.DAppConsumableNotesConfirmationResponse);
    },

    confirmDAppUnlock: async id => {
      const res = await request({
        type: MidenMessageType.DAppUnlockConfirmationRequest,
        id
      });
      assertResponse(res.type === MidenMessageType.DAppUnlockConfirmationResponse);
    },

    confirmDAppTransaction: async (id, confirmed, delegate, spendingLimitAuthenticated) => {
      const res = await request({
        type: MidenMessageType.DAppTransactionConfirmationRequest,
        id,
        confirmed,
        delegate,
        ...(spendingLimitAuthenticated === true && { spendingLimitAuthenticated: true as const })
      });
      assertResponse(res.type === MidenMessageType.DAppTransactionConfirmationResponse);
    },

    getAllDAppSessions: async () => {
      const res = await request({
        type: MidenMessageType.DAppGetAllSessionsRequest
      });
      assertResponse(res.type === MidenMessageType.DAppGetAllSessionsResponse);
      return res.sessions;
    },

    removeDAppSession: async origin => {
      const res = await request({
        type: MidenMessageType.DAppRemoveSessionRequest,
        origin
      });
      assertResponse(res.type === MidenMessageType.DAppRemoveSessionResponse);
    },

    // UI actions
    setSelectedNetworkId: networkId => {
      set({ selectedNetworkId: networkId });
    },

    setConfirmation: confirmation => {
      set({ confirmation });
    },

    resetConfirmation: () => {
      set({ confirmation: null });
    },

    // Balance actions
    fetchBalances: async (accountAddress, tokenMetadatas, options) => {
      // The one implementation of a balance read: the Ready-time read, post-transaction refresh (#2518),
      // and the useAllBalances poll all come through here. The in-flight guard, not `balancesLoading`:
      // Home shows its skeleton while loading, so a refresh that set it would swap the figures on screen for it (#1123).
      if (get().storageUnavailable) return;
      const waitForLock = options?.waitForLock === true;
      if (fetchingAddresses.has(accountAddress)) {
        if (waitForLock) pendingForcedBalanceRefresh.add(accountAddress);
        return;
      }
      fetchingAddresses.add(accountAddress);
      const startStorageEpoch = storageHealthEpoch;
      const isStorageEpochCurrent = () => !get().storageUnavailable && storageHealthEpoch === startStorageEpoch;

      try {
        // Before the first await, so a caller that already found this address in flight still sees it.
        set(state => ({
          balanceReadInFlight: { ...state.balanceReadInFlight, [accountAddress]: true }
        }));
        const recordUnlandedRead = (markRefreshFused: boolean) => {
          const hasBalances = get().balances[accountAddress] !== undefined;
          if (hasBalances) {
            set(state => ({
              balanceReadFailed: { ...state.balanceReadFailed, [accountAddress]: false },
              ...(markRefreshFused
                ? { balanceRefreshFailed: { ...state.balanceRefreshFailed, [accountAddress]: true } }
                : {})
            }));
            return;
          }
          if (markRefreshFused) {
            set(state => ({
              balanceReadFailed: { ...state.balanceReadFailed, [accountAddress]: true }
            }));
          }
        };
        const effectiveNetwork = () => `${getEffectiveNetworkName()}:${getEffectiveRpcUrl()}`;
        const network = effectiveNetwork();
        const overridden = new Set<string>();
        // The display faucet setting the read built its MIDEN row for. A reader that reports none leaves no row exempt.
        let midenFaucetId: string | null = null;
        let snapshot: BalanceSnapshot | undefined;
        const balances = await fetchBalances(accountAddress, tokenMetadatas, {
          setAssetsMetadata: get().setAssetsMetadata,
          faucetMetadataOf,
          onOverrideApplied: faucetId => overridden.add(faucetId),
          onDisplayFaucetId: faucetId => {
            midenFaucetId = faucetId;
          },
          onSnapshot: value => {
            snapshot = value;
          },
          tokenPrices: get().tokenPrices,
          waitForLock: waitForLock || get().balances[accountAddress] === undefined,
          isCurrent: isStorageEpochCurrent
        });
        // `null` = a refresh found the lock busy or the balance probe is fused; keep any
        // prior balances. Only a landed read ends loading.
        if (balances === null) {
          if (isStorageEpochCurrent()) recordUnlandedRead(isSyncFused('balances'));
          return;
        }
        // A Developer Settings save repointed this realm while the read was out: these are the old
        // node's balances. The metadata it wrote stays, each faucet's own record on any network.
        if (effectiveNetwork() !== network || snapshot?.network === 'changed') {
          if (isStorageEpochCurrent()) recordUnlandedRead(false);
          return;
        }
        if (!isStorageEpochCurrent()) {
          return;
        }
        if (snapshot && snapshot.accountNonce === undefined) {
          if (get().status === WalletStatus.Ready) {
            const [{ markWalletStorageUnavailableIfUnset }, { sameWalletAccountId }] = await Promise.all([
              import('lib/miden/storage-health'),
              import('lib/miden/sdk/helpers')
            ]);
            const isEligibleMissingNonce = () =>
              isStorageEpochCurrent() &&
              effectiveNetwork() === network &&
              get().status === WalletStatus.Ready &&
              get().accounts.some(account => sameWalletAccountId(account.publicKey, accountAddress));
            if (isEligibleMissingNonce()) {
              const outcome = await markWalletStorageUnavailableIfUnset(
                'balance_snapshot_missing_nonce',
                isEligibleMissingNonce
              );
              if (outcome === 'unreadable' && isStorageEpochCurrent()) {
                set({ storageUnavailable: true });
              }
            }
          }
          if (isStorageEpochCurrent()) recordUnlandedRead(false);
          return;
        }
        set(state => ({
          ...withLandedBalances(state, accountAddress, balances, midenFaucetId, overridden, snapshot),
          balanceReadFailed: { ...state.balanceReadFailed, [accountAddress]: false }
        }));
      } catch (error) {
        if (!isStorageEpochCurrent()) return;
        if (get().balances[accountAddress] === undefined) {
          set(state => ({
            balanceReadFailed: { ...state.balanceReadFailed, [accountAddress]: true }
          }));
        } else {
          set(state => ({
            balanceRefreshFailed: { ...state.balanceRefreshFailed, [accountAddress]: true }
          }));
        }
        throw error;
      } finally {
        set(state => ({
          balanceReadInFlight: { ...state.balanceReadInFlight, [accountAddress]: false }
        }));
        fetchingAddresses.delete(accountAddress);
        if (pendingForcedBalanceRefresh.delete(accountAddress) && isStorageEpochCurrent()) {
          void get()
            .fetchBalances(accountAddress, get().assetsMetadata, { waitForLock: true })
            .catch(error => console.warn('[store] follow-up balance refresh failed:', error));
        }
      }
    },

    setBalancesLoading: (accountAddress, isLoading) => {
      set(state => ({
        balancesLoading: { ...state.balancesLoading, [accountAddress]: isLoading }
      }));
    },

    clearBalances: () => {
      pendingForcedBalanceRefresh.clear();
      set({
        balances: {},
        balancesLoading: {},
        balancesLastFetched: {},
        balanceReadFailed: {},
        balanceRefreshFailed: {},
        balanceReadInFlight: {}
      });
    },

    // Asset actions
    setAssetsMetadata: metadata => {
      // A storage change event gives `undefined` for a removed key.
      const entries = Object.entries(metadata ?? {});
      for (const [faucetId, value] of entries) faucetAssetsMetadata.set(faucetId, value);
      set(state => ({
        assetsMetadata: {
          ...state.assetsMetadata,
          ...Object.fromEntries(
            entries.map(([faucetId, value]) => [
              faucetId,
              applyOverrideFor(faucetId, value, state.tokenMetadataOverrides)
            ])
          )
        }
      }));
      retireStatedDecimals(entries.map(([faucetId]) => faucetId));
    },

    fetchAssetMetadata: async assetId => {
      try {
        const metadata = await fetchTokenMetadata(assetId);
        faucetAssetsMetadata.set(assetId, metadata);
        set(state => ({
          assetsMetadata: {
            ...state.assetsMetadata,
            [assetId]: applyOverrideFor(assetId, metadata, state.tokenMetadataOverrides)
          }
        }));
        retireStatedDecimals([assetId]);
        return metadata;
      } catch {
        return null;
      }
    },

    setTokenMetadataOverride: async (faucetId, override) => {
      if (!canOverrideMetadata(faucetId)) {
        throw new Error('The metadata of this token cannot be overridden');
      }
      await changeTokenMetadataOverride(faucetId, override);
    },

    clearTokenMetadataOverride: async faucetId => {
      if (get().tokenMetadataOverrides[faucetId] === undefined) return;
      await changeTokenMetadataOverride(faucetId, undefined);
    },

    hydrateTokenMetadataOverrides: overrides => {
      set(state => {
        // A faucet that loses its override needs its entry back, so both maps' faucets are applied again.
        const faucetIds = new Set([...Object.keys(state.tokenMetadataOverrides), ...Object.keys(overrides)]);
        return withOverrides(state, overrides, [...faucetIds]);
      });
      retireStatedDecimals(Object.keys(overrides));
    },

    // Fiat currency actions
    setSelectedFiatCurrency: currency => {
      set({ selectedFiatCurrency: currency });
    },

    setFiatRates: rates => {
      set({ fiatRates: rates });
    },

    fetchFiatRates: async () => {
      const { fiatRatesLoading } = get();
      if (fiatRatesLoading) return;

      set({ fiatRatesLoading: true });
      try {
        // TODO: implement real fiat rate fetching
        const rates = { usd: 1 };
        set({ fiatRates: rates, fiatRatesLoading: false });
      } catch {
        set({ fiatRatesLoading: false });
      }
    },

    setTokenPrices: prices => {
      set({ tokenPrices: prices });
    },

    // Sync actions
    setSyncStatus: isSyncing => {
      // When sync completes (isSyncing becomes false), mark initial sync as done
      if (!isSyncing) {
        set({ isSyncing, hasCompletedInitialSync: true });
      } else {
        set({ isSyncing });
      }
    },

    // Transaction UI actions
    setLastCompletedTxHash: (txHash: string | null) => {
      set({ lastCompletedTxHash: txHash });
    },

    openTransactionModal: () => {
      // Reset dismissed flag when explicitly opening the modal (new transaction initiated).
      // `lastCompletedTxHash` is intentionally NOT cleared here — clearing happens on
      // `closeTransactionModal` and at the start of a fresh send.
      set({ isTransactionModalOpen: true, isTransactionModalDismissedByUser: false });
    },

    closeTransactionModal: (dismissedByUser = false) => {
      set({
        isTransactionModalOpen: false,
        isTransactionModalDismissedByUser: dismissedByUser,
        lastCompletedTxHash: null
      });
    },

    resetTransactionModalDismiss: () => {
      set({ isTransactionModalDismissedByUser: false });
    },

    // DApp browser state (mobile only)
    setDappBrowserOpen: (isOpen: boolean) => {
      // Backwards-compat path: clear `activeDappSessionId` if turning off,
      // leave it alone if turning on (the new code path uses
      // `setActiveDappSession` which sets both atomically).
      set(prev => ({
        isDappBrowserOpen: isOpen,
        activeDappSessionId: isOpen ? prev.activeDappSessionId : null
      }));
    },
    setActiveDappSession: (sessionId: string | null) => {
      set({
        activeDappSessionId: sessionId,
        isDappBrowserOpen: sessionId !== null
      });
    },

    // Note toast actions (mobile only)
    checkForNewNotes: (currentNoteIds: string[], notifiableNoteIds?: readonly string[]) => {
      const { seenNoteIds } = get();

      // Find note IDs that weren't previously seen
      const newNoteIds = currentNoteIds.filter(id => !seenNoteIds.has(id));

      if (newNoteIds.length > 0) {
        const updatedSeenNotes = new Set(seenNoteIds);
        for (const id of newNoteIds) {
          updatedSeenNotes.add(id);
        }
        // Every new note is recorded as seen, but only one the user has to claim by hand shows the
        // toast: a note first listed while the wallet was claiming it must not toast later, when a fee
        // or setting change makes it manual (#811).
        const notifiable = notifiableNoteIds ? new Set(notifiableNoteIds) : null;
        const showToast = !notifiable || newNoteIds.some(id => notifiable.has(id));
        set(
          showToast
            ? { seenNoteIds: updatedSeenNotes, isNoteToastVisible: true, noteToastShownAt: Date.now() }
            : { seenNoteIds: updatedSeenNotes }
        );

        // Persist to chrome.storage.local so service worker can read them
        if (isExtension()) {
          persistSeenNoteIds(updatedSeenNotes).catch(() => {});
        }
      }
    },

    dismissNoteToast: () => {
      set({ isNoteToastVisible: false });
    },

    resetSeenNotes: () => {
      set({
        seenNoteIds: new Set<string>(),
        isNoteToastVisible: false,
        noteToastShownAt: null,
        // Drop the previous account's cached consumable notes so they are never
        // shown or auto-consumed under the newly selected account (#280). The
        // account-scoped poll in useExtensionClaimableNotes repopulates this for
        // the new account on its next tick.
        extensionClaimableNotes: null
      });

      if (isExtension()) {
        clearPersistedSeenNoteIds().catch(() => {});
      }
    },

    // Extension sync actions
    setExtensionClaimableNotes: notes => {
      set({ extensionClaimableNotes: notes });
    }
  }))
);

// Invalidate in-flight balance reads permanently once storage turns unavailable or changes failure id.
useWalletStore.subscribe(
  state => [Boolean(state.storageUnavailable), state.storageFailure] as const,
  ([unavailable, failure], [prevUnavailable, prevFailure]) => {
    if ((unavailable && !prevUnavailable) || failure !== prevFailure) {
      storageHealthEpoch += 1;
      pendingForcedBalanceRefresh.clear();
    }
  },
  { equalityFn: (a, b) => a[0] === b[0] && a[1] === b[1] }
);

// The switch changes what the price helpers return for the same tokenPrices, so a memo or selector
// keyed on tokenPrices would keep its old figure. The same prices as a new object make each recompute;
// nothing is refetched.
subscribeNominalUnquotedPrice(() => {
  useWalletStore.setState(state => ({ tokenPrices: { ...state.tokenPrices } }));
});

// After a transaction completes on mobile/desktop, queue a lock-waiting balance read for the
// active account so Home does not keep showing a pre-transaction figure if the 5 s poll hits
// a busy WASM lock (#2518). No-op on extension, which pushes balances via SyncCompleted.
if (typeof onTransactionCompleted === 'function') {
  onTransactionCompleted(() => {
    if (isExtension()) return;
    const state = useWalletStore.getState();
    if (state.storageUnavailable || state.status !== WalletStatus.Ready) return;
    const address = state.currentAccount?.publicKey;
    if (!address) return;
    useWalletStore.setState(current => ({
      balancesLastFetched: { ...current.balancesLastFetched, [address]: 0 }
    }));
    void state
      .fetchBalances(address, state.assetsMetadata, { waitForLock: true })
      .catch(error => console.warn('[store] post-transaction balance refresh failed:', error));
  });
}

// Export the intercom getter for use in sync hook
export { getIntercom };

// `reloadEndpointOverridesInSW`'s request must always settle so it can't wedge a caller
// that awaits it before navigating (e.g. Developer Settings' handleSave) — see below.
const RELOAD_ENDPOINT_OVERRIDES_SW_TIMEOUT_MS = 4000;

/**
 * Tell the service worker to reload its endpoint-override cache and dispose
 * its Miden client singleton(s), so the next `getMidenClient()` call there
 * rebuilds against the just-saved override. No-op on mobile/desktop, which
 * share the frontend's JS realm — `applyEndpointOverride` alone already
 * takes effect there. Awaitable so callers (Developer Settings' handleSave)
 * can order navigation after the SW has re-hydrated; best-effort otherwise —
 * a failed nudge just means the override applies after the next SW restart.
 *
 * Bounded to `RELOAD_ENDPOINT_OVERRIDES_SW_TIMEOUT_MS`: `IntercomClient.request`
 * never rejects if the SW port disconnects mid-request, so an un-bounded await
 * here could hang forever and wedge a caller's UI (e.g. leave Developer
 * Settings' `pending` stuck).
 * The underlying request keeps running and its own `.catch` still swallows a
 * late failure — this just stops the caller from waiting on it past the timeout.
 */
export function reloadEndpointOverridesInSW(): Promise<void> {
  const request = getIntercom()
    .request({ type: WalletMessageType.ReloadEndpointOverridesRequest })
    .then(() => {})
    .catch(err => {
      console.warn('[reloadEndpointOverridesInSW] failed to nudge SW:', err);
    });

  const timeout = new Promise<void>(resolve => {
    setTimeout(resolve, RELOAD_ENDPOINT_OVERRIDES_SW_TIMEOUT_MS);
  });

  return Promise.race([request, timeout]);
}

// Derived selectors for common patterns
export const selectIsReady = (state: WalletStore) => state.status === WalletStatus.Ready;
export const selectIsLocked = (state: WalletStore) => state.status === WalletStatus.Locked;
export const selectIsIdle = (state: WalletStore) => state.status === WalletStatus.Idle;

/**
 * The claim guard of a page's unattended claim writers: the claim queue asks it right before each row it writes, so a
 * lock that lands mid-pass queues nothing. Every page realm keeps this store's status in step with the backend's lock.
 */
export const isWalletReadyNow = (): boolean => selectIsReady(useWalletStore.getState());

// Expose store and intercom for E2E test introspection (only in E2E builds).
// Use globalThis (not window) so this works in both extension pages and the
// service worker context where window is undefined.
if (process.env.MIDEN_E2E_TEST === 'true') {
  Reflect.set(globalThis, '__TEST_BALANCE_READ_STATE__', balanceReadStateForTest);
  Reflect.set(globalThis, '__TEST_NO_TRANSACTIONS__', process.env.MIDEN_E2E_NO_TRANSACTIONS === 'true');
  (globalThis as any).__TEST_STORE__ = useWalletStore;
  (globalThis as any).__TEST_INTERCOM__ = getIntercom();
  installSwapTestHooks();
  Reflect.set(
    globalThis,
    '__TEST_RUN_SPENDING_LIMIT_RACE__',
    async (input: { recipientAddress: string; faucetId: string; amountBaseUnits: string }) => {
      const [{ SendTransaction, ITransactionStatus }, { NoteTypeEnum }, { queueOutgoingTransaction, spendsOf }, Repo] =
        await Promise.all([
          import('lib/miden/db/types'),
          import('lib/miden/types'),
          import('lib/miden/spending-limits/queue'),
          import('lib/miden/repo')
        ]);
      const accountId = useWalletStore.getState().currentAccount?.publicKey;
      if (accountId === undefined) throw new Error('Spending-limit race hook found no current account');
      const amount = BigInt(input.amountBaseUnits);
      const candidates = [
        new SendTransaction(accountId, amount, input.recipientAddress, input.faucetId, NoteTypeEnum.Public),
        new SendTransaction(accountId, amount, input.recipientAddress, input.faucetId, NoteTypeEnum.Public)
      ];
      const now = Math.floor(Date.now() / 1000);
      for (const candidate of candidates) {
        candidate.status = ITransactionStatus.Completed;
        candidate.completedAt = now;
      }

      try {
        const results = await Promise.allSettled(
          candidates.map(candidate => queueOutgoingTransaction(candidate, spendsOf(candidate)))
        );
        const inserted = await Repo.transactions.bulkGet(candidates.map(candidate => candidate.id));
        return {
          fulfilledCount: results.filter(result => result.status === 'fulfilled').length,
          rejectedCount: results.filter(result => result.status === 'rejected').length,
          insertedCount: inserted.filter(row => row !== undefined).length,
          rejectionCodes: results.flatMap(result => {
            if (result.status !== 'rejected') return [];
            const reason = result.reason as { code?: unknown };
            return typeof reason?.code === 'string' ? [reason.code] : [];
          })
        };
      } finally {
        await Repo.transactions.bulkDelete(candidates.map(candidate => candidate.id));
      }
    }
  );
  // The Slow bridge-out E2E reads the real registry for the bridge's own faucet, then bridges a runtime
  // faucet the registry never lists. The send flow checks the registry in this (page) realm, so both
  // the check and the allowlist entry run here.
  Reflect.set(globalThis, '__TEST_CHECK_AGGLAYER_FAUCET__', async (faucetRef: string) => {
    const [{ isAgglayerFaucetAllowed }, { getEffectiveRpcUrl }] = await Promise.all([
      import('lib/agglayer/allowed-faucets'),
      import('lib/miden-chain/effective-endpoints')
    ]);
    return isAgglayerFaucetAllowed(faucetRef, getEffectiveRpcUrl());
  });
  Reflect.set(globalThis, '__TEST_ALLOW_AGGLAYER_FAUCET__', async (faucetRef: string) => {
    const [{ allowAgglayerFaucetForE2E }, { getEffectiveRpcUrl }] = await Promise.all([
      import('lib/agglayer/allowed-faucets'),
      import('lib/miden-chain/effective-endpoints')
    ]);
    await allowAgglayerFaucetForE2E(faucetRef, getEffectiveRpcUrl());
  });
  // A dApp custom/execute request is opaque base64 `TransactionRequest` bytes, which only the SDK
  // can produce - a fixture dApp page has no SDK and no vault. Built here through the very builder
  // every wallet send uses, so the bytes the suite hands to `requestTransaction` are the shape a
  // real dApp sends: one P2ID output note moving `amountBaseUnits` out of the current account.
  Reflect.set(
    globalThis,
    '__TEST_BUILD_CUSTOM_TRANSACTION_REQUEST__',
    async (input: { recipientAddress: string; faucetId: string; amountBaseUnits: string }) => {
      const [
        { NoteType },
        { accountRefToSdk, buildSendTransactionRequest, feeAwareRequestBuilder, randomFeeSalt, walletAccountIdToSdk },
        { assertWasmHoldCurrent, getMidenClient, withWasmClientLock },
        { u8ToB64 },
        { EXPIRATION_DELTA_BLOCKS }
      ] = await Promise.all([
        import('@miden-sdk/miden-sdk/lazy'),
        import('lib/miden/sdk/helpers'),
        import('lib/miden/sdk/miden-client'),
        import('lib/shared/helpers'),
        import('lib/miden/helpers')
      ]);
      const accountId = useWalletStore.getState().currentAccount?.publicKey;
      if (accountId === undefined) throw new Error('Custom-request hook found no current account');

      const requestBytes = await withWasmClientLock(
        async hold => {
          const client = await getMidenClient();
          assertWasmHoldCurrent(hold, 'e2e-custom-request after the client build');
          const account = await client.getAccount(walletAccountIdToSdk(accountId).toString());
          // The Account is borrowed from the client's RefCell and the build reads its vault.
          assertWasmHoldCurrent(hold, 'e2e-custom-request after the account read');
          const baseBuilder = await feeAwareRequestBuilder(
            client.client,
            walletAccountIdToSdk(accountId).toString(),
            randomFeeSalt()
          );
          assertWasmHoldCurrent(hold, 'e2e-custom-request after the fee-aware builder');
          return buildSendTransactionRequest(
            account ?? undefined,
            walletAccountIdToSdk(accountId),
            accountRefToSdk(input.recipientAddress),
            input.faucetId,
            BigInt(input.amountBaseUnits),
            NoteType.Public,
            EXPIRATION_DELTA_BLOCKS,
            undefined,
            baseBuilder
          ).serialize();
        },
        { label: 'e2e-custom-request' }
      );
      return u8ToB64(requestBytes);
    }
  );
  Reflect.set(globalThis, '__TEST_SIGN_ACCOUNT_WORD__', async (accountPublicKey: string, wordHex: string) => {
    setTestSyncPaused(true);
    try {
      const [{ assertWasmHoldCurrent, getMidenClient, withWasmClientLock }, { resolvePublicKeyCommitments }] =
        await Promise.all([
          import('lib/miden/sdk/miden-client'),
          import('lib/miden/sdk/resolve-public-key-commitments')
        ]);
      const publicKeyCommitment = await withWasmClientLock(
        async hold => {
          const client = await getMidenClient();
          assertWasmHoldCurrent(hold, 'e2e-account-sign after the client build');
          const account = await client.getAccount(accountPublicKey);
          assertWasmHoldCurrent(hold, 'e2e-account-sign after the account read');
          if (!account) throw new Error('Account not found');

          const commitments = resolvePublicKeyCommitments(account);
          if (commitments.length !== 1) throw new Error('Account does not have exactly one signing key');
          return commitments[0]!.toHex().replace(/^0x/, '');
        },
        { label: 'e2e-account-sign' }
      );
      return await useWalletStore.getState().signWord(publicKeyCommitment, wordHex);
    } finally {
      setTestSyncPaused(false);
    }
  });
  // Point the earn (Epoch lending) collateral faucet at a runtime-created test faucet.
  // The Earn screens, `openEarnPosition` and the price allowlist read it page-side, so the
  // override must be set in THIS (page) realm; a served document cannot name a faucet the
  // suite creates at runtime. Zero prod impact.
  (globalThis as any).__TEST_SET_EARN_FAUCET__ = async (faucetHex: string): Promise<void> => {
    setEarnCollateralFaucetOverride({ faucetId: faucetHex });
  };
  (globalThis as any).__TEST_SET_FEE_FAUCET__ = async (faucetId: string): Promise<void> => {
    const { setFeeFaucetIdForTest } = await import('lib/miden-chain/effective-endpoints');
    await setFeeFaucetIdForTest(faucetId);
  };
  // Earn WITHDRAW read hooks live in the PAGE realm (here), NOT the SW-side
  // earn-test-hooks: the `earn-withdraw` tracking row is created AND advanced
  // page-side (gaslessEarnWithdrawalToMiden runs in EarnWithdrawReview, and the
  // note-id reconcile flips it), so the SW's Repo view never sees it. The e2e
  // reads these via `walletA.page.evaluate` (the deposit rows, created SW-side,
  // stay on the SW hooks). Lazy Repo import — E2E-gated, zero prod impact.
  const toEarnWithdrawView = async (row: ITransaction | undefined) => {
    if (!row || row.type !== 'earn-withdraw') return null;
    const inputs: IEarnWithdrawExtraInputs | undefined = row.extraInputs;
    const Repo = await import('lib/miden/repo');
    const consumes = await Repo.transactions
      .filter(tx => {
        const extra: IConsumeBridgeInExtraInputs | undefined = tx.extraInputs;
        return tx.type === 'consume' && extra?.bridgeIn?.earnWithdrawTxId === row.id;
      })
      .toArray();
    return {
      id: row.id,
      phase: inputs?.phase,
      displayMessage: row.displayMessage,
      submissionState: inputs?.submissionState,
      withdrawIntentNonce: inputs?.withdrawIntentNonce,
      preparedExecution: inputs?.preparedExecution,
      midenNoteId: inputs?.midenNoteId,
      receipts: consumes.map(tx => {
        const extra: IConsumeBridgeInExtraInputs | undefined = tx.extraInputs;
        return {
          id: tx.id,
          status: tx.status,
          transactionId: tx.transactionId,
          noteIds: tx.inputNoteIds ?? tx.noteIds ?? (tx.noteId ? [tx.noteId] : []),
          intentOwner: extra?.bridgeIn?.intentOwner,
          intentNonce: extra?.bridgeIn?.intentNonce,
          attemptId: extra?.bridgeIn?.earnWithdrawAttemptId,
          midenNoteId: extra?.bridgeIn?.midenNoteId
        };
      })
    };
  };
  Reflect.set(globalThis, '__TEST_LATEST_EARN_WITHDRAW__', async () => {
    const Repo = await import('lib/miden/repo');
    const rows = await Repo.transactions.filter(tx => tx.type === 'earn-withdraw').toArray();
    rows.sort((a, b) => b.initiatedAt - a.initiatedAt);
    return toEarnWithdrawView(rows[0]);
  });
  Reflect.set(globalThis, '__TEST_EARN_WITHDRAW_STATE__', async (txId: string) => {
    const Repo = await import('lib/miden/repo');
    return toEarnWithdrawView(await Repo.transactions.where({ id: txId }).first());
  });
  // Hex-to-bech32 faucet-id conversion. iOS E2E needs this to inject
  // synthetic metadata for the CLI-deployed test faucet (whose on-chain
  // procedure layout the SDK can't parse, so the real metadata RPC fails
  // and the wallet's `attachMetadataToNotes` hides the consumable note).
  // The CLI returns hex; the wallet's parsed note `faucetId` is bech32;
  // mismatch → injection misses. Eager-import the SDK at module-init so
  // by the time the test runs, the hook is sync and the WASM is ready.
  // Dynamic-import inside the call (used to live here) contended with the
  // wallet's own WASM lock and serialized behind in-flight SDK calls,
  // blowing past the 30s WebDriver execute_async_script budget.
  void installFaucetAddressTestHook().catch(e => {
    // E2E-only path; failure here just means the iOS metadata-injection
    // workaround won't work and we'd hit the original symptom (note
    // hidden by attachMetadataToNotes filter).
    console.error('[E2E] Failed to expose __TEST_HEX_TO_BECH32_FAUCET__:', e);
  });

  // Guardian on-chain auth structure (overall threshold + signer set + procedure
  // thresholds + the active guardian-operator commitment) for E2E assertions —
  // the harness's balance checks can't see the 3-key shape. The guardian
  // commitment (`GUARDIAN_SLOT_NAMES.PUBLIC_KEY`) is a SEPARATE storage slot
  // from the multisig `signerCommitments` (hot keys and cold, in any order) — a guardian switch
  // changes the former while the latter (and its threshold) stay put, so it's
  // the field E2E specs need to verify a switch actually landed. Dynamic
  // imports avoid a static cycle.
  (globalThis as any).__TEST_GUARDIAN_AUTH__ = async (accountPublicKey: string) => {
    // Fast path: the balance poll (`fetchBalances`, which reliably completes in
    // the wallet's own flow) stashes this account's auth structure on
    // `__TEST_GUARDIAN_AUTH_STRUCTURE__`. Serving it here is a plain object read
    // with NO WASM call, so it can't be starved by other main-thread WASM
    // activity on the single-threaded iOS WASM (the live read below otherwise
    // times out: the auth eval was observed taking 60s with the WebView main
    // thread saturated even after all the wallet's own pollers were paused).
    const stashStore = (
      globalThis as {
        __TEST_GUARDIAN_AUTH_STRUCTURE__?: Record<
          string,
          {
            threshold: number;
            signerCommitments: string[];
            signerSchemes?: Array<'ecdsa' | 'falcon' | null>;
            guardianScheme?: 'ecdsa' | 'falcon' | null;
            procedureThresholds: Record<string, number>;
            guardianCommitment?: string;
          }
        >;
      }
    ).__TEST_GUARDIAN_AUTH_STRUCTURE__;
    // Prefer the exact-key match; fall back to the single stashed entry. The
    // balance poll keys the stash by the address it's called with, which can be
    // a different encoding of the same account than the publicKey the test
    // passes here — and a wallet instance only ever has one Guardian account, so
    // any stashed multisig structure on this page belongs to it.
    const stashed = stashStore?.[accountPublicKey] ?? (stashStore ? Object.values(stashStore)[0] : undefined);
    if (stashed) {
      return stashed;
    }

    // Read the structure with a PURE storage parse (`AccountInspector.fromAccount`),
    // not the transaction-oriented MultisigService. Going through
    // `getOrCreateMultisigService` → `MultisigClient.load` drove a re-sign/realign
    // loop (~48 `signWithHotKey` calls vs. 26 for a full consume) when loading
    // against the post-consume state where the guardian's stored blob lags the
    // on-chain account — on the single-threaded mobile WASM that loop hung the
    // read past the eval budget. The inspector only reads the account's storage
    // maps (signers, threshold_config, procedure_thresholds): no signing, no
    // guardian HTTP, no load. A single `getAccount` (the same read the balance
    // poll already does) plus the parse is cheap and correct — the structure is
    // immutable.
    // The read still needs one `getAccount`, and on the single-threaded mobile
    // WASM even that lone call queues behind an in-flight background sync
    // (`syncState` can hold the SDK's internal call-queue for tens of seconds).
    // So quiesce the always-on frontend WASM pollers (`useSyncTrigger`, the
    // balance poll — which bypasses the wallet mutex — and the claimable-notes
    // SWR) via `__TEST_SYNC_PAUSED__` for the read, restored in `finally`. Gated
    // on MIDEN_E2E_TEST, tree-shaken from production.
    setTestSyncPaused(true);
    try {
      const [
        { AccountInspector },
        { assertWasmHoldCurrent, getMidenClient, withWasmClientLock },
        { getGuardianCommitmentFromAccount }
      ] = await Promise.all([
        import('@openzeppelin/miden-multisig-client'),
        import('lib/miden/sdk/miden-client'),
        import('lib/miden/guardian/account')
      ]);
      // One hold from the read through the inspection of the account it returned
      // (borrowed from the client's RefCell): this realm's reads and writes share one
      // client, and the transaction loop holds this lock on mobile and desktop (#878).
      return await withWasmClientLock(
        async hold => {
          const mc = await getMidenClient();
          assertWasmHoldCurrent(hold, 'e2e-guardian-auth after the client build');
          const account = await mc.getAccount(accountPublicKey);
          assertWasmHoldCurrent(hold, 'e2e-guardian-auth after the account read');
          if (!account) {
            return { error: `Guardian account ${accountPublicKey} not found in local client` };
          }
          const config = AccountInspector.fromAccount(account);
          return {
            threshold: config.threshold,
            signerCommitments: config.signerCommitments,
            signerSchemes: config.signerCommitments.map((commitment, index) => {
              const signer = config.signers?.[index];
              return signer?.commitment === commitment ? signer.scheme : null;
            }),
            guardianScheme: config.guardianScheme,
            procedureThresholds: Object.fromEntries(config.procedureThresholds),
            // Active guardian-operator commitment — a SEPARATE storage slot
            // (`GUARDIAN_SLOT_NAMES.PUBLIC_KEY`) from `signerCommitments` above.
            // A guardian switch changes this while the signer set / threshold
            // stay put, so this is the field that actually verifies a switch.
            guardianCommitment: getGuardianCommitmentFromAccount(account)
          };
        },
        { label: 'e2e-guardian-auth' }
      );
    } catch (e) {
      return { error: describeHookError(e) };
    } finally {
      setTestSyncPaused(false);
    }
  };
  // What a guardian OPERATOR holds for an account (#1233), for the switch E2E: the commitment of its
  // stored state, and whether it released the account. Signed with this device's hot key, which both
  // operators' allowlists carry across a switch. Release is read off a mutation the operator refuses
  // for a released account before anything else: signing a proposal that cannot exist answers
  // `account_released` once released and "not found" before, and writes nothing either way.
  Reflect.set(globalThis, '__TEST_GUARDIAN_OPERATOR_VIEW__', async (accountPublicKey: string, endpoint: string) => {
    setTestSyncPaused(true);
    try {
      const [
        { GuardianHttpClient },
        { assertWasmHoldCurrent, getMidenClient, withWasmClientLock },
        { findOwnSignerCommitment },
        { isGuardianAccountReleased },
        { WalletSigner },
        { registerGuardianOrigin },
        { canonicalWalletAccountId, sameWalletAccountId }
      ] = await Promise.all([
        import('@openzeppelin/miden-multisig-client'),
        import('lib/miden/sdk/miden-client'),
        import('lib/miden/guardian/account'),
        import('lib/miden/guardian/direct-switch'),
        import('lib/miden/guardian/signer'),
        import('lib/miden/guardian/native-http'),
        import('lib/miden/sdk/helpers')
      ]);
      const walletAccount = useWalletStore
        .getState()
        .accounts.find(account => sameWalletAccountId(account.publicKey, accountPublicKey));
      if (!walletAccount?.hotPublicKey) return { error: `No hot key for ${accountPublicKey}` };
      const hotPublicKey = walletAccount.hotPublicKey;
      const hotCommitment = await withWasmClientLock(
        async hold => {
          const client = await getMidenClient();
          assertWasmHoldCurrent(hold, 'e2e-guardian-operator-view after the client build');
          const account = await client.getAccount(walletAccount.publicKey);
          assertWasmHoldCurrent(hold, 'e2e-guardian-operator-view after the account read');
          if (!account) throw new Error(`Guardian account ${accountPublicKey} not found in local client`);
          // This device's hot signer, found by membership: its slot is not fixed.
          const own = await findOwnSignerCommitment(account, hotPublicKey);
          if (own === undefined) throw new Error(`No on-chain signer holds the hot key of ${accountPublicKey}`);
          return own.replace(/^0x/, '');
        },
        { label: 'e2e-guardian-operator-view' }
      );
      registerGuardianOrigin(endpoint);
      const guardian = new GuardianHttpClient(endpoint);
      guardian.setSigner(
        new WalletSigner(`0x${hotPublicKey}`, `0x${hotCommitment}`, (publicKey: string, wordHex: string) =>
          useWalletStore.getState().signWord(publicKey, wordHex)
        )
      );
      const accountId = canonicalWalletAccountId(walletAccount.publicKey);
      const { commitment } = await guardian.getState(accountId);
      let released = false;
      try {
        await guardian.signDeltaProposal({
          accountId,
          commitment: `0x${'ab'.repeat(32)}`,
          signature: { scheme: 'ecdsa', signature: '00' }
        });
      } catch (probeError) {
        released = isGuardianAccountReleased(probeError);
      }
      return { commitment, released };
    } catch (e) {
      return { error: describeHookError(e) };
    } finally {
      setTestSyncPaused(false);
    }
  });
  // Proves an abandon on the Guardian under test: pushes a 1-unit public send as a candidate (signing the proposal
  // pushes its delta), never executes it, abandons it and polls the quarantine to its end. The sleeps run outside the
  // WASM lock; the proposal steps take it themselves.
  Reflect.set(
    globalThis,
    '__TEST_GUARDIAN_ABANDON_PROBE__',
    async (accountPublicKey: string, recipient: string, faucetId: string) => {
      setTestSyncPaused(true);
      try {
        const [{ NoteType }, { getOrCreateMultisigService }, { zustandProvider }, { sameWalletAccountId }] =
          await Promise.all([
            import('@miden-sdk/miden-sdk/lazy'),
            import('lib/miden/front/guardian-manager'),
            import('lib/miden/front/guardian-sync'),
            import('lib/miden/sdk/helpers')
          ]);
        const walletAccount = useWalletStore
          .getState()
          .accounts.find(account => sameWalletAccountId(account.publicKey, accountPublicKey));
        if (!walletAccount) return { error: `No wallet account ${accountPublicKey}` };
        const service = await getOrCreateMultisigService(walletAccount.publicKey, zustandProvider);
        const proposal = await service.createSendProposal(recipient, faucetId, 1n, NoteType.Public);
        await service.signAndCreateTransactionRequest(proposal.id);
        const ticket = await service.abandonCandidate(proposal.nonce, proposal.id);
        const deadline = Date.now() + 150_000;
        for (;;) {
          const status = await service.abandonStatus(proposal.nonce, ticket);
          if (status !== 'waiting') return { legacy: ticket.legacy, status };
          if (Date.now() >= deadline) return { error: 'abandon still waiting after 150 s' };
          await new Promise(resolve => setTimeout(resolve, 3_000));
        }
      } catch (e) {
        return { error: describeHookError(e) };
      } finally {
        setTestSyncPaused(false);
      }
    }
  );
}
