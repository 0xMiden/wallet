/* eslint-disable import/first */
/**
 * Coverage tests for `lib/miden/back/sync-manager.ts`.
 *
 * `doSync` is mostly orchestration: acquire a WASM lock, read consumable
 * notes + vault assets, resolve metadata via RPC, broadcast and persist.
 * The interesting branches are: wallet-not-setup, no-account, the happy
 * path, the metadata-fetch-fails branch, and the notification path.
 */

// ── Mocks ──────────────────────────────────────────────────────────

const mockIsExist = jest.fn();
const mockGetCurrentAccountPublicKey = jest.fn();
let mockWalletStorageFailure: string | undefined;
let mockStorageStalled = false;
let mockCheckStorageImpl: (() => Promise<boolean>) | undefined;
jest.mock('../storage-health', () => {
  const actual = jest.requireActual('../storage-health');
  return {
    ...actual,
    observeWalletStorageError: jest.fn(actual.observeWalletStorageError),
    getWalletStorageFailure: async () => mockWalletStorageFailure,
    isStorageStalled: () => mockStorageStalled,
    isStorageStalledNow: async () => mockStorageStalled,
    checkStorage: () => (mockCheckStorageImpl ? mockCheckStorageImpl() : Promise.resolve(mockStorageStalled)),
    markWalletStorageUnavailable: async () => {
      mockWalletStorageFailure = 'missing-account';
    }
  };
});
jest.mock('../transaction/claim-fee', () => ({
  ...jest.requireActual('../transaction/claim-fee'),
  readClaimFeeContext: jest.fn(jest.requireActual('../transaction/claim-fee').readClaimFeeContext)
}));

jest.mock('./vault', () => ({
  Vault: {
    isExist: (...args: unknown[]) => mockIsExist(...args),
    getCurrentAccountPublicKey: (...args: unknown[]) => mockGetCurrentAccountPublicKey(...args)
  }
}));

const mockBroadcast = jest.fn();
const mockHasClients = jest.fn(() => true);
jest.mock('./defaults', () => ({
  getIntercom: () => ({
    broadcast: mockBroadcast,
    hasClients: mockHasClients
  })
}));

const mockMergeAndPersistSeenNoteIds = jest.fn();
jest.mock('./note-checker-storage', () => ({
  mergeAndPersistSeenNoteIds: (...args: unknown[]) => mockMergeAndPersistSeenNoteIds(...args)
}));

const mockGetQuarantinedNoteIds = jest.fn(async () => new Set<string>());
jest.mock('lib/miden/note-quarantine', () => ({
  getQuarantinedNoteIds: () => mockGetQuarantinedNoteIds()
}));

const mockFetchTokenMetadata = jest.fn();
jest.mock('lib/miden/metadata', () => ({
  fetchTokenMetadata: (...args: unknown[]) => mockFetchTokenMetadata(...args)
}));

jest.mock('lib/i18n', () => ({
  getMessage: jest.fn((key: string) => key)
}));

jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: (input: any) =>
    typeof input === 'string'
      ? input
      : input && typeof input.toString === 'function'
        ? input.toString()
        : 'bech32-stub',
  // Mirrors the real helper: an account id may carry a `_<suffix>` the other spelling lacks.
  sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0]
}));

// The worker store: its account list, which the native pass reads for a rotation-pending account (#805), and its
// lock state, judged by the store's real predicate. Locked is the state `locked()` builds: no vault and no accounts.
// Uninitialized keeps Ready and a vault, which no store event builds but a check that skips initialization passes.
let mockStoreAccounts: Array<{ publicKey: string; requiresHotKeyRotation?: boolean }> = [];
let mockStoreLocked = false;
let mockStoreUninitialized = false;
jest.mock('./store', () => ({
  isUnlocked: jest.requireActual('./store').isUnlocked,
  store: {
    getState: () => {
      const { WalletStatus } = jest.requireActual('lib/shared/types');
      return mockStoreLocked
        ? { inited: true, status: WalletStatus.Locked, vault: null, accounts: [] }
        : { inited: !mockStoreUninitialized, status: WalletStatus.Ready, vault: {}, accounts: mockStoreAccounts };
    }
  }
}));

const mockMarkConnectivityIssue = jest.fn();
const mockClearReachabilityIssues = jest.fn();
jest.mock('lib/miden/activity/connectivity-state', () => ({
  markConnectivityIssue: (...args: unknown[]) => mockMarkConnectivityIssue(...args),
  clearReachabilityIssues: () => mockClearReachabilityIssues()
}));

const mockClient = {
  syncState: jest.fn(async () => {}),
  getConsumableNoteDtos: jest.fn(async () => [] as any[]),
  getAccount: jest.fn(async () => null as any)
};
// The slice-2 offscreen client proxy reads getAccount through the `lib/...` alias
// of miden-client, which jest mocks separately from the relative specifier below;
// delegate the alias to the same mock so the proxy's flag-off passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
// The options the sync hold is taken with. On the INLINE path (which is what jsdom
// presents — no `chrome.offscreen`) the hold must carry the sync watchdog ceiling,
// because there the timeout's rejection would release the mutex while the abandoned
// `syncState` is still inside this realm's single-threaded client.
const lockOptionsSeen: Array<unknown> = [];
// The hold identity has to be modelled, not stubbed away: the note-read callback
// re-checks `getCurrentWasmLockHold() === hold` after its client build, so a mock that
// passes no hold would make every read look abandoned.
let swLockHold: object | null = null;
const evictSwLockHold = () => {
  swLockHold = null;
};
// Evicts the running hold as the watchdog does: the caller is rejected at once while the abandoned callback runs on.
let watchdogEvictSwLockHold: (() => void) | null = null;
// Overridable so a test can evict the hold from INSIDE the client build, which on the
// inline path is the long await the read's liveness guard exists for.
const mockRunsWasmInThisRealm = jest.fn(() => true);
const mockGetBalanceVaultSnapshot = jest.fn();
jest.mock('./miden-client-proxy', () => {
  const actual = jest.requireActual('./miden-client-proxy');
  return {
    ...actual,
    runsWasmInThisRealm: () => mockRunsWasmInThisRealm(),
    midenClientProxy: {
      ...actual.midenClientProxy,
      getBalanceVaultSnapshot: (...args: unknown[]) => mockGetBalanceVaultSnapshot(...args)
    }
  };
});

const mockGetMidenClient = jest.fn(async () => mockClient);
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: unknown) => {
    lockOptionsSeen.push(options);
    const hold = {};
    swLockHold = hold;
    const evicted = new Promise<never>((_resolve, reject) => {
      watchdogEvictSwLockHold = () => {
        swLockHold = null;
        const { WasmClientPoisonedError: PoisonError } = jest.requireActual('../sdk/wasm-client-poison');
        reject(new PoisonError('watchdog'));
      };
    });
    try {
      const running = fn(hold);
      running.catch(() => {});
      return await Promise.race([running, evicted]);
    } finally {
      watchdogEvictSwLockHold = null;
      if (swLockHold === hold) swLockHold = null;
    }
  },
  tryWithWasmClientLock: async () => ({ ran: false }),
  getCurrentWasmLockHold: () => swLockHold,
  // The swap classification re-checks its hold per lineage read, the way production does.
  assertWasmHoldCurrent: (hold: object, where: string, step?: string): void => {
    if (hold === swLockHold) return;
    const { WasmClientPoisonedError: PoisonError } = jest.requireActual('../sdk/wasm-client-poison');
    throw new PoisonError('watchdog', new Error(`operation abandoned ${where}${step ? `, ${step}` : ''}`));
  },
  runWhenClientIdle: () => {}
}));

// Stub webextension-polyfill (the real one is also stubbed via @serh11p/jest-webextension-mock).
// sync-manager persists via `browser.storage.local.set`; route it through the shared
// `mockStorageSet` spy (lazy wrapper avoids the mock-hoisting TDZ, like the mocks below).
jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    alarms: {
      create: jest.fn()
    },
    storage: {
      local: {
        set: (...args: unknown[]) => mockStorageSet(...args)
      }
    }
  }
}));

// Stub chrome.storage.local (jest-webextension-mock provides a polyfill but
// it may not attach `set` — we explicitly stub here to be deterministic).
const mockStorageSet = jest.fn();
(globalThis as any).chrome = {
  storage: {
    local: {
      set: mockStorageSet
    }
  },
  runtime: {
    lastError: undefined,
    getURL: (path: string) => `chrome-extension://test/${path}`
  }
};

// Native-note auto-consume deps (background pass). Defaults keep the pass a no-op
// for the rest of the suite; the native-note tests below flip them on.
const mockIsAutoConsumeAsync = jest.fn(async (): Promise<boolean> => false);
const mockIsDelegateProofAsync = jest.fn(async (): Promise<boolean> => true);
const mockAreBgMirrored = jest.fn(async (): Promise<boolean> => true);
const mockReadMirroredDelegateProof = jest.fn(async (): Promise<boolean | undefined> => undefined);
jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual('lib/settings/helpers'),
  isAutoConsumeEnabledAsync: () => mockIsAutoConsumeAsync(),
  isDelegateProofEnabledAsync: () => mockIsDelegateProofAsync(),
  areBackgroundSettingsMirrored: () => mockAreBgMirrored(),
  readMirroredDelegateProof: () => mockReadMirroredDelegateProof()
}));

let mockBaseFee: number | null = 0;
let mockFloorFee: number | null | undefined;
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetId: () => mockGetFaucetIdSetting(),
  getVerificationBaseFee: () => Promise.resolve(mockBaseFee),
  refreshVerificationBaseFee: () => Promise.resolve(mockBaseFee),
  getClaimFloorBaseFee: () => Promise.resolve(mockFloorFee === undefined ? mockBaseFee : mockFloorFee)
}));

const mockGetBlockTimestamps = jest.fn(
  async (_blocks: readonly number[], _readScope: string) => new Map<number, number>()
);
jest.mock('lib/miden-chain/block-timestamps', () => ({
  getBlockTimestamps: (blocks: readonly number[], readScope: string) => mockGetBlockTimestamps(blocks, readScope)
}));

// Unset, the real effective RPC URL; a test sets it to move the wallet to another endpoint mid-read.
let mockRpcUrl: string | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  // runSync waits for the realm's first override load, which start() runs in production (#1482). Isolated
  // registries inherit this mock instance, so settling it here covers them too.
  void actual.loadEndpointOverrides();
  return { ...actual, getEffectiveRpcUrl: () => mockRpcUrl ?? actual.getEffectiveRpcUrl() };
});

let mockLegacyFeeIdentity: string | undefined;
const mockGetFaucetIdSetting = jest.fn(async (): Promise<string | null> => null);
jest.mock('../assets', () => ({
  ...jest.requireActual('../assets'),
  getFaucetIdSetting: () =>
    mockLegacyFeeIdentity === undefined ? mockGetFaucetIdSetting() : Promise.resolve(mockLegacyFeeIdentity)
}));

const mockInitiateConsume = jest.fn((..._args: any[]) => Promise.resolve('consume-tx'));
const mockInitiateConsumeBatch = jest.fn((..._args: any[]) => Promise.resolve('consume-batch-tx'));
const mockInitiatePswapReclaim = jest.fn((..._args: any[]) => Promise.resolve('reclaim-tx'));
jest.mock('../transaction/initiate', () => ({
  get ClaimFeeRefusedError() {
    return jest.requireActual('../transaction/initiate').ClaimFeeRefusedError;
  },
  get ClaimCohortRefusedError() {
    return jest.requireActual('../transaction/initiate').ClaimCohortRefusedError;
  },
  initiateConsumeNotesTransaction: (...a: any[]) => mockInitiateConsumeBatch(...a),
  initiatePswapReclaimTransaction: (...a: any[]) => mockInitiatePswapReclaim(...a),
  noteClaimCoverage: async () => ({ rows: [] }),
  // Lazy wrapper (not a direct ref): a direct `mockInitiateConsume` here hits a
  // temporal-dead-zone error because requireActual('../assets') transitively loads this
  // mocked module before the const is initialized. The native pass consumes per-note via
  // initiateConsumeTransaction (single-note), so mock that.
  initiateConsumeTransaction: (...args: any[]) => mockInitiateConsume(...args)
}));

// The unconfirmed reconciler (#1081) owns its own suite; here only whether the lap fires it.
const mockReconcile = jest.fn(async () => {});
jest.mock('./transaction-processor', () => ({
  startTransactionProcessing: jest.fn(async () => {}),
  reconcileUnconfirmedInWorker: () => mockReconcile()
}));

// The private-note delivery sweep rides on every sync tick. Mocked here (it owns a
// dedicated test file) because the real one queries Dexie, which this suite does not
// stand up — an unsettled query would hang `runSync` and, since `doSync` dedupes on
// the in-flight promise, silently turn every later sync in this file into a no-op.
const mockSweepNoteDeliveries = jest.fn(() => Promise.resolve());
jest.mock('../transaction/note-delivery-sweep', () => ({
  sweepNoteDeliveries: () => mockSweepNoteDeliveries()
}));

const mockTrimResultBytes = jest.fn(async () => 0);
jest.mock('../transaction/trim-result-bytes', () => ({
  runTrimTick: () => mockTrimResultBytes()
}));

// The node check of a recovered order whose cancel was refused; its node reads are pinned in its own suite.
const mockTrackRecoveredSwapOrders = jest.fn(async (..._args: unknown[]) => new Map());
jest.mock('../swap/recovered-order-tracking', () => ({
  trackRecoveredSwapOrders: (...args: unknown[]) => mockTrackRecoveredSwapOrders(...args)
}));

// The real settlement, recording what the lap hands it: the lap must pass the classification's own clock and
// prepared reclaims on to the reconcile, or the zero-fill reclaim never reaches the queue.
const mockSettlementSeen: {
  classify: Array<{ args: unknown[]; result: any }>;
  reconcile: unknown[][];
  classifyOverride?: (...args: unknown[]) => Promise<any>;
} = {
  classify: [],
  reconcile: []
};
jest.mock('../swap/settlement', () => {
  const actual = jest.requireActual('../swap/settlement');
  return {
    ...actual,
    classifySwapSettlementSnapshot: async (...args: unknown[]) => {
      const result = mockSettlementSeen.classifyOverride
        ? await mockSettlementSeen.classifyOverride(...args)
        : await actual.classifySwapSettlementSnapshot(...args);
      mockSettlementSeen.classify.push({ args, result });
      return result;
    },
    reconcileSwapOrderNotes: (...args: unknown[]) => {
      mockSettlementSeen.reconcile.push(args);
      return actual.reconcileSwapOrderNotes(...args);
    }
  };
});

// ── Imports under test ─────────────────────────────────────────────

import { noteUnknownClaimFloor } from 'lib/miden/fees/spendable';
import * as Repo from 'lib/miden/repo';
import {
  FUSED_SYNC_PROBE_INTERVAL_MS,
  MAX_CONSECUTIVE_WATCHDOG_EVICTIONS,
  MAX_SYNC_BACKOFF_MS
} from 'lib/miden/sync-backoff';
import { SerializedConsumableNote, SyncData, WalletMessageType } from 'lib/shared/types';

import { computeSyncBackoffMs, doSync, setupSyncManager } from './sync-manager';
import { startTransactionProcessing } from './transaction-processor';
import { ITransaction, ITransactionStatus } from '../db/types';
import { __resetSyncFuseStateForTests, isSyncFused, noteSyncWatchdogEviction } from '../front/sync-fuse';
import { WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from '../sdk/wasm-client-poison';

// Helper: build a fake consumable note WASM record
// Since slice 4 (issue #260) getConsumableNoteDtos returns plain DTOs (the live
// InputNoteRecord reach-through + reclaim gate now run inside the reducer), so
// the fixtures are DTOs, not live-record mocks. bech32 encoding already applied
// in the reducer, so faucetId/senderAccountId here are the final surfaced values.
function fakeNote({
  id = 'note-1',
  faucetId = 'faucet-1',
  amount = '100',
  senderId = 'sender-1',
  noteType = 0,
  standardPayment = true
}: {
  id?: string | null;
  faucetId?: string;
  amount?: string;
  senderId?: string | undefined;
  noteType?: number | undefined;
  standardPayment?: boolean;
} = {}): any {
  return {
    noteId: id,
    nullifier: id == null ? null : `null-${id}`,
    noteType,
    senderAccountId: senderId,
    state: 2,
    assets: [{ faucetId, amount }],
    swapAttachment: null,
    standardPayment
  };
}

// The real claim queue behind the consume mocks, for a lap whose outcome is the rows the queue writes; returns the undo.
function useRealClaimQueue(): () => void {
  const queue = jest.requireActual('../transaction/initiate');
  mockInitiateConsumeBatch.mockImplementation(queue.initiateConsumeNotesTransaction);
  mockInitiateConsume.mockImplementation(queue.initiateConsumeTransaction);
  return () => {
    mockInitiateConsumeBatch.mockImplementation(() => Promise.resolve('consume-batch-tx'));
    mockInitiateConsume.mockImplementation(() => Promise.resolve('consume-tx'));
  };
}

const queuedClaimNoteIds = async (): Promise<string[]> =>
  (await Repo.transactions.toArray())
    .filter(row => row.type === 'consume')
    .map(row => (row.noteIds ?? []).join())
    .sort();

beforeEach(() => {
  mockWalletStorageFailure = undefined;
  mockInitiateConsumeBatch.mockClear();
  mockBaseFee = 0;
  mockFloorFee = undefined;
  mockRpcUrl = undefined;
  jest.clearAllMocks();
  mockIsExist.mockResolvedValue(true);
  mockGetCurrentAccountPublicKey.mockResolvedValue('pk-1');
  mockClient.syncState.mockResolvedValue(undefined);
  mockClient.getConsumableNoteDtos.mockResolvedValue([]);
  mockClient.getAccount.mockResolvedValue(null);
  mockGetBalanceVaultSnapshot
    .mockReset()
    .mockImplementation(async () => (mockStoreAccounts.length ? { vaultAssets: [], accountNonce: '0' } : null));
  mockFetchTokenMetadata.mockResolvedValue({
    decimals: 6,
    symbol: 'TOK',
    name: 'Token',
    description: 'A test token'
  });
  mockMergeAndPersistSeenNoteIds.mockResolvedValue([]);
  mockHasClients.mockReturnValue(true);
  mockGetQuarantinedNoteIds.mockResolvedValue(new Set());
  // Reset the native-consume mocks to defaults — jest.clearAllMocks() clears calls but
  // NOT mockResolvedValue impls, so a per-test override (e.g. areBgMirrored=false) would
  // otherwise leak and silently gate off later tests' native path.
  mockAreBgMirrored.mockResolvedValue(true);
  mockReadMirroredDelegateProof.mockResolvedValue(undefined);
  mockIsAutoConsumeAsync.mockResolvedValue(false);
  mockIsDelegateProofAsync.mockResolvedValue(true);
  mockGetFaucetIdSetting.mockResolvedValue(null);
  mockInitiateConsume.mockResolvedValue('consume-tx');
  mockStoreAccounts = [];
  mockStoreLocked = false;
  mockStoreUninitialized = false;
});

describe('computeSyncBackoffMs (gap 14 — exponential backoff + jitter)', () => {
  // rand=0 removes jitter so the exponential base is exact.
  const noJitter = () => 0;

  it('doubles the base interval each consecutive trip', () => {
    expect(computeSyncBackoffMs(1, noJitter)).toBe(30_000);
    expect(computeSyncBackoffMs(2, noJitter)).toBe(60_000);
    expect(computeSyncBackoffMs(3, noJitter)).toBe(120_000);
    expect(computeSyncBackoffMs(4, noJitter)).toBe(240_000);
  });

  it('caps the backoff so a long outage is not probed on an ever-growing interval', () => {
    // 30s * 2^4 = 480s would exceed the 5-min cap.
    expect(computeSyncBackoffMs(5, noJitter)).toBe(300_000);
    expect(computeSyncBackoffMs(50, noJitter)).toBe(300_000);
  });

  it('adds up to 20% jitter on top of the interval (de-syncs lockstep probing)', () => {
    expect(computeSyncBackoffMs(1, () => 1)).toBe(36_000); // +20%
    expect(computeSyncBackoffMs(1, () => 0.5)).toBe(33_000); // +10%
    // Jitter is bounded within [base, base*1.2].
    for (const r of [0, 0.25, 0.75, 1]) {
      const v = computeSyncBackoffMs(2, () => r);
      expect(v).toBeGreaterThanOrEqual(60_000);
      expect(v).toBeLessThanOrEqual(72_000);
    }
  });
});

describe('doSync', () => {
  it('does not publish zero balances when the vault account is missing from IndexedDB', async () => {
    mockStoreAccounts = [{ publicKey: 'pk-1' }];
    mockGetBalanceVaultSnapshot.mockResolvedValueOnce(null);

    await doSync();

    expect(mockStorageSet).not.toHaveBeenCalledWith(expect.objectContaining({ miden_sync_data: expect.any(Object) }));
    expect(mockWalletStorageFailure).toBe('missing-account');
  });

  it('is a no-op when the vault is not set up', async () => {
    mockIsExist.mockResolvedValueOnce(false);
    await doSync();
    expect(mockClient.syncState).not.toHaveBeenCalled();
  });

  it('broadcasts SyncCompleted and skips note work when there is no account', async () => {
    mockGetCurrentAccountPublicKey.mockResolvedValueOnce(undefined);
    await doSync();
    expect(mockClient.syncState).toHaveBeenCalled();
    expect(mockBroadcast).toHaveBeenCalledWith(expect.objectContaining({ type: expect.any(String) }));
    expect(mockClient.getConsumableNoteDtos).not.toHaveBeenCalled();
  });

  it('publishes the selective vault snapshot with enriched notes and balances without loading the full account', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'n1', faucetId: 'f1' })]);
    mockGetBalanceVaultSnapshot.mockResolvedValueOnce({
      accountNonce: '5',
      vaultAssets: [{ faucetId: 'f2', amountBaseUnits: '200' }]
    });
    mockClient.getAccount.mockResolvedValueOnce({
      nonce: () => ({ asInt: () => 5n }),
      vault: () => ({
        fungibleAssets: () => [
          {
            faucetId: () => 'f2',
            amount: () => ({ toString: () => '200' })
          }
        ]
      })
    });
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce([]);

    await doSync();

    // The second argument is the sync's own `stillOurs` check, forwarded into the
    // read so the reach-through past its internal await is guarded too.
    expect(mockClient.getConsumableNoteDtos).toHaveBeenCalledWith('pk-1', expect.any(Function));
    expect(mockGetBalanceVaultSnapshot).toHaveBeenCalledWith('pk-1', expect.any(Function));
    expect(mockClient.getAccount).not.toHaveBeenCalled();
    expect(mockFetchTokenMetadata).toHaveBeenCalledWith('f1');
    expect(mockFetchTokenMetadata).toHaveBeenCalledWith('f2');
    expect(mockStorageSet).toHaveBeenCalledWith(
      expect.objectContaining({
        miden_cached_consumable_notes: expect.any(Array),
        sidebar_sync_vault: {
          accountId: 'pk-1',
          effectiveNetwork: 'testnet',
          rpcUrl: expect.any(String),
          vaultKey: '["f2","200"]'
        },
        miden_sync_data: expect.objectContaining({
          accountPublicKey: 'pk-1',
          balanceSnapshot: expect.objectContaining({
            network: 'testnet',
            accountNonce: '5',
            effectiveNetwork: 'testnet',
            rpcUrl: expect.any(String),
            capturedAt: expect.any(Number)
          })
        })
      })
    );
    // The faucet's name and description go to the frontend with the sync data.
    expect(mockStorageSet).toHaveBeenCalledWith(
      expect.objectContaining({
        miden_sync_data: expect.objectContaining({
          vaultAssets: expect.arrayContaining([
            expect.objectContaining({
              faucetId: 'f2',
              amountBaseUnits: '200',
              metadata: expect.objectContaining({ name: 'Token', description: 'A test token' })
            })
          ])
        })
      })
    );
  });

  it('logs a warning (not silent) but still finishes the sync when the storage write fails (#386)', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'n1', faucetId: 'f1' })]);
    // Simulate a rejected write (e.g. QUOTA_BYTES exceeded / storage unavailable).
    mockStorageSet.mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(doSync()).resolves.toBeUndefined();

    // The failed write must not be swallowed silently.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to persist'), expect.anything());
    // The SyncCompleted signal still fires — it only clears the sync indicator
    // (the data is read from storage), so it must not hang on a write failure.
    expect(mockBroadcast).toHaveBeenCalledWith(expect.objectContaining({ type: WalletMessageType.SyncCompleted }));

    warnSpy.mockRestore();
  });

  it('excludes quarantined notes from the cached consumable-notes write', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'quarantined-note', faucetId: 'f1' }),
      fakeNote({ id: 'visible-note', faucetId: 'f1' })
    ]);
    mockGetQuarantinedNoteIds.mockResolvedValueOnce(new Set(['quarantined-note']));

    await doSync();

    const call = mockStorageSet.mock.calls.find(c => 'miden_cached_consumable_notes' in c[0]);
    const cached = call?.[0]?.miden_cached_consumable_notes as Array<{ id: string }>;
    expect(cached.map(n => n.id)).toEqual(['visible-note']);
  });

  it('dates cached notes on the endpoint they were read from, even if the wallet moves during the read', async () => {
    mockRpcUrl = 'https://rpc-a.test';
    mockClient.getConsumableNoteDtos.mockImplementationOnce(async () => {
      mockRpcUrl = 'https://rpc-b.test';
      return [{ ...fakeNote({ id: 'dated', faucetId: 'f1' }), blockNum: 42 }];
    });

    await doSync();

    expect(mockGetBlockTimestamps).toHaveBeenCalledWith([42], 'https://rpc-a.test');
  });

  it('dates cached notes from their inclusion block after the note read releases the client', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      { ...fakeNote({ id: 'dated', faucetId: 'f1' }), blockNum: 42 },
      { ...fakeNote({ id: 'undated-block', faucetId: 'f1' }), blockNum: 43 },
      fakeNote({ id: 'no-block', faucetId: 'f1' })
    ]);
    let holdDuringLookup: object | null | undefined;
    mockGetBlockTimestamps.mockImplementationOnce(async () => {
      holdDuringLookup = swLockHold;
      return new Map([[42, 1_700_000_000]]);
    });

    await doSync();

    expect(mockGetBlockTimestamps.mock.calls.map(([blocks]) => blocks)).toEqual([[42, 43]]);
    expect(holdDuringLookup).toBeNull();
    const call = mockStorageSet.mock.calls.find(c => 'miden_cached_consumable_notes' in c[0]);
    const cached = call?.[0]?.miden_cached_consumable_notes as Array<{ id: string; receivedAt?: number }>;
    expect(cached.map(n => [n.id, n.receivedAt])).toEqual([
      ['dated', 1_700_000_000],
      ['undated-block', undefined],
      ['no-block', undefined]
    ]);
  });

  it('shows a desktop notification when a new note arrives and no frontends are connected', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'new-note' })]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['new-note']);
    mockHasClients.mockReturnValue(false);
    (globalThis as any).chrome.notifications = {
      create: jest.fn()
    };
    await doSync();
    expect((globalThis as any).chrome.notifications.create).toHaveBeenCalled();
  });

  it('skips partial (metadata-less) notes whose noteId is null', async () => {
    // A partial note reduces to a DTO with noteId null (the reducer keeps it so
    // the caller applies its own skip). sync-manager drops it on !noteId.
    const partialNote = fakeNote({ id: null });
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([partialNote]);
    await doSync();
    // The partial note is filtered; doSync still finishes successfully
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('skips notes with no fungible assets (empty assets array)', async () => {
    // The un-reducible / malformed case is now caught by the reducer itself (see
    // consumable-notes.test.ts). At the sync-manager level the remaining skip is
    // the empty-asset one: a DTO with no assets can't be surfaced.
    const emptyAssetNote = { ...fakeNote({ id: 'no-assets' }), assets: [] };
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([emptyAssetNote]);
    await doSync();
    // The asset-less note is filtered; doSync still finishes successfully
    expect(mockStorageSet).toHaveBeenCalled();
  });

  // The #331 "log a parse failure instead of silently dropping the note" behavior
  // moved with the reduction itself: since slice 4 (#260) sync-manager reads plain
  // DTOs from the proxy and no longer parses raw note records, so the mid-parse
  // failure now originates in — and is logged by — the reducer. That path is
  // covered by consumable-notes.test.ts ('returns null (skips) when a record throws
  // mid-reduction' asserts the '[consumable-notes] skipping un-reducible note' warn).

  it('tolerates fetchTokenMetadata rejections and still writes sync data', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'n1', faucetId: 'f1' })]);
    mockFetchTokenMetadata.mockRejectedValueOnce(new Error('network down'));
    await doSync();
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('broadcasts SyncCompleted even when syncState rejects', async () => {
    mockClient.syncState.mockRejectedValueOnce(new Error('wasm offline'));
    await doSync();
    expect(mockBroadcast).toHaveBeenCalled();
  });

  it('bounds the INLINE sync hold at the watchdog ceiling instead of racing a timeout (#777)', async () => {
    // The 30s `withTimeout` only rejects the OUTER promise: the underlying sync keeps
    // running, and the rejection propagating out of the lock callback releases the
    // mutex. Harmless when the WASM is in the offscreen realm behind its own mutex;
    // on the inline path it hands the mutex to the downstream read path below while
    // the sync is still inside the client — a double borrow. So the inline path takes
    // the eviction route: no JS timeout, and the hold bounded by the ceiling.
    lockOptionsSeen.length = 0;
    await doSync();

    expect(lockOptionsSeen[0]).toEqual({ watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'sw-sync' });
    // And so is the DOWNSTREAM read, which on this path is not the warm re-read it
    // reads as: [Lock 1]'s eviction cleared the client slot, so this hold rebuilds
    // and its genesis fetch goes to the node that just parked. Left on the default
    // backstop it held this realm's only WASM mutex for 300s on top of [Lock 1]'s
    // 120s — worse than the 30s timeout it replaced (#777).
    expect(lockOptionsSeen[1]).toEqual({
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
      label: 'sw-notes-read',
      queueKind: 'note-refresh'
    });
  });

  it('labels both offscreen sync holds without setting the inline watchdog', async () => {
    mockRunsWasmInThisRealm.mockReturnValueOnce(false);
    lockOptionsSeen.length = 0;
    await doSync();

    expect(lockOptionsSeen).toEqual([{ label: 'sw-sync' }, { label: 'sw-notes-read', queueKind: 'note-refresh' }]);
  });

  it('passes sync_notes_read site when notes read fails with an IndexedDB storage error', async () => {
    const storageHealth = await import('../storage-health');
    const observeSpy = jest.mocked(storageHealth.observeWalletStorageError);
    observeSpy.mockClear();
    observeSpy.mockImplementation(() => false);
    const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError');
    mockClient.getConsumableNoteDtos.mockRejectedValueOnce(quotaError);
    try {
      await doSync();
      expect(observeSpy).toHaveBeenCalledWith(quotaError, 'sdk_indexeddb_failure', { site: 'sync_notes_read' });
    } finally {
      const actual = jest.requireActual<typeof import('../storage-health')>('../storage-health');
      observeSpy.mockImplementation(actual.observeWalletStorageError);
      observeSpy.mockClear();
    }
  });

  it('skips the downstream note read for the lap whose INLINE sync hold was evicted (#777)', async () => {
    // That eviction cleared the client slot, so this read would rebuild and send the new
    // client's genesis fetch to the node the sync just gave up on: a second 120s of this
    // realm's only WASM mutex and a second leaked client, for state that cannot have
    // changed since the sync that failed to fetch it.
    jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockReset();
    mockClient.getConsumableNoteDtos.mockClear();
    mockClient.syncState.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));
    lockOptionsSeen.length = 0;

    await doSync();

    // One hold taken, not two: the read never ran.
    expect(lockOptionsSeen).toEqual([{ watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'sw-sync' }]);
    expect(mockClient.getConsumableNoteDtos).not.toHaveBeenCalled();

    // Falsifier: an ORDINARY sync failure still reads. The client is intact there, so
    // the cached state this read surfaces is worth having.
    mockClient.syncState.mockReset();
    mockClient.syncState.mockRejectedValueOnce(new Error('rpc blip'));
    lockOptionsSeen.length = 0;
    await doSync();
    expect(lockOptionsSeen).toHaveLength(2);
    jest.restoreAllMocks();
  });

  it('stops the note read before its WASM calls when the hold is evicted during the client build (#777)', async () => {
    // On the inline path the client build IS the long await (a genesis fetch against a
    // parked node). An abandoned callback resuming past it would make unmutexed inline
    // WASM calls while a successor is inside the client — the double borrow the lock
    // exists to prevent.
    jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockReset();
    mockClient.syncState.mockResolvedValue(undefined);
    mockClient.getConsumableNoteDtos.mockClear();
    mockGetBalanceVaultSnapshot.mockClear();
    // The read's own hold is the second one, so let the sync's build through and evict
    // during the read's.
    let builds = 0;
    mockGetMidenClient.mockImplementation(async () => {
      builds++;
      if (builds === 2) evictSwLockHold();
      return mockClient;
    });

    await doSync();

    // The guard fired instead: no consumable-note read happened on the abandoned hold.
    expect(mockClient.getConsumableNoteDtos).not.toHaveBeenCalled();
    mockGetMidenClient.mockImplementation(async () => mockClient);
    jest.restoreAllMocks();
  });

  it('skips the delivery sweep on the lap whose inline sync hold was evicted (#777)', async () => {
    // The sweep's proxy calls take fresh holds of their own, so after an eviction cleared
    // the client slot each of them rebuilds and sends the new client's genesis fetch to
    // the node that just refused to answer. It is maintenance behind already-landed
    // transactions: a lap later costs nothing, another park of the realm's only WASM
    // mutex costs the whole wallet.
    jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockReset();
    mockSweepNoteDeliveries.mockClear();
    mockClient.syncState.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));

    await doSync();
    expect(mockSweepNoteDeliveries).not.toHaveBeenCalled();

    // Falsifier: an ORDINARY sync failure still sweeps — the client is intact, so its
    // holds are ordinary holds and the sweep is worth running.
    mockClient.syncState.mockReset();
    mockClient.syncState.mockRejectedValueOnce(new Error('rpc blip'));
    await doSync();
    expect(mockSweepNoteDeliveries).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });

  it('fires the unconfirmed reconciler after a successful lap only, never after a failed or evicted one (#1081)', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    mockReconcile.mockClear();
    await doSync();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    mockClient.syncState.mockRejectedValueOnce(new Error('rpc blip'));
    await doSync();
    mockClient.syncState.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));
    await doSync();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });

  it('stops the note read at the FIRST WASM call after an eviction mid-read (#777)', async () => {
    // The build is not the only parking await in this hold: the consumable-note read is
    // itself a network round trip, and an eviction during it releases the mutex while
    // this callback carries on to the vault read. One guard after the build covered the
    // first of the read's calls and none of the rest.
    jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockReset();
    mockClient.syncState.mockResolvedValue(undefined);
    mockClient.getConsumableNoteDtos.mockClear();
    mockGetBalanceVaultSnapshot.mockClear();
    mockClient.getConsumableNoteDtos.mockImplementationOnce(async () => {
      evictSwLockHold();
      return [];
    });

    await doSync();

    expect(mockClient.getConsumableNoteDtos).toHaveBeenCalledTimes(1);
    // The vault read is more WASM on a hold that is no longer ours, so it must not run.
    expect(mockGetBalanceVaultSnapshot).not.toHaveBeenCalled();

    // Falsifier: with the hold intact the same read goes on to the vault.
    mockClient.getConsumableNoteDtos.mockClear();
    mockGetBalanceVaultSnapshot.mockClear();
    await doSync();
    expect(mockGetBalanceVaultSnapshot).toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('names the reader check that parked in the note read eviction message', async () => {
    jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockReset();
    mockClient.syncState.mockResolvedValue(undefined);
    mockClient.getConsumableNoteDtos.mockClear();
    let thrown: unknown;
    mockClient.getConsumableNoteDtos.mockImplementationOnce(async (...called: unknown[]) => {
      const assertLive = called[1] as (step?: string) => void;
      evictSwLockHold();
      try {
        assertLive('after the reader build');
      } catch (e) {
        thrown = e;
        throw e;
      }
      return [];
    });

    await doSync();

    // The interface names the check; the sync read forwards it into its own label.
    expect(thrown).toBeInstanceOf(WasmClientPoisonedError);
    expect(((thrown as Error).cause as Error).message).toBe(
      'sync note read abandoned inside the consumable-note read, after the reader build'
    );
    jest.restoreAllMocks();
  });

  it('lights the sync fuse after repeated watchdog evictions, and only a success puts it out (#777)', async () => {
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      // Every probe evicted: the shape the fuse exists for. Replacing the client
      // cannot reach a sync the SDK has already coalesced onto a dead promise, so
      // this realm would otherwise pay a poison-and-rebuild every window forever —
      // and on the inline path leak the client each time.
      mockClient.syncState.mockRejectedValue(new WasmClientPoisonedError('watchdog'));
      let fakeNow = 5_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const monotonicSpy = jest.spyOn(performance, 'now').mockImplementation(() => fakeNow);
      const randSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const { doSync: isolated } = await import('./sync-manager');

      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
        await isolated();
        // Past the breaker's own window each lap, so the only thing that can be
        // holding the next probe back is the fuse.
        fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      }
      const callsWhenFused = mockClient.syncState.mock.calls.length;
      expect(callsWhenFused).toBe(MAX_CONSECUTIVE_WATCHDOG_EVICTIONS);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sync fuse lit'));

      // The falsifier: a wait that clears the breaker's maximum window but not the
      // fused one is refused. Without the fuse this probe goes through.
      fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(callsWhenFused);

      // A non-eviction failure while LIT does not clear the evidence: it is no proof the
      // parked sync recovered, and zeroing here meant one offline blip mid-fuse bought
      // four fresh evictions to re-reach a conclusion nothing had contradicted. This is
      // the leg that makes "only a success" true rather than decorative.
      fakeNow += FUSED_SYNC_PROBE_INTERVAL_MS;
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('Failed to fetch'));
      await isolated();
      const callsAfterBlip = mockClient.syncState.mock.calls.length;
      expect(callsAfterBlip).toBe(1);
      fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(callsAfterBlip);

      // Serve out the fused wait, then succeed: that is the one observation that
      // clears the evidence.
      fakeNow += FUSED_SYNC_PROBE_INTERVAL_MS;
      mockClient.syncState.mockReset();
      mockClient.syncState.mockResolvedValue(undefined);
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(1);

      // Fuse out: a single later eviction backs off on the BREAKER's short window
      // again, not on half an hour.
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new WasmClientPoisonedError('watchdog'));
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        await isolated();
        fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      }
      const beforeShortWindow = mockClient.syncState.mock.calls.length;
      fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(beforeShortWindow + 1);

      nowSpy.mockRestore();
      monotonicSpy.mockRestore();
      randSpy.mockRestore();
      warnSpy.mockRestore();
    });
  });

  it('never lights the fuse from FORCED probes, and a failed Retry cannot extend a lit one (#777)', async () => {
    // The fuse measures what the AUTOMATIC cadence costs: one probe per 30 minutes until
    // one succeeds. A user tap is neither part of that cadence nor throttled by it, so it
    // must neither add evidence nor push the deadline — without the exemption three
    // Retry taps against a parked node bought the wallet another half hour of silence
    // each, which is the opposite of what pressing Retry asks for.
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new WasmClientPoisonedError('watchdog'));
      let fakeNow = 9_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const monotonicSpy = jest.spyOn(performance, 'now').mockImplementation(() => fakeNow);
      const randSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const { doSync: isolated } = await import('./sync-manager');

      // Twice the threshold in FORCED evictions: the fuse must stay dark.
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS * 2; i++) {
        await isolated(true);
        fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      }
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('sync fuse lit'));

      // And they left no evidence BEHIND either, which the log alone cannot show: one
      // automatic eviction after that burst must not be enough to light the fuse. If
      // forced probes counted, the counter is already over the threshold here and this
      // single automatic failure fuses the realm for half an hour.
      await isolated();
      fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      const callsBeforeNextAuto = mockClient.syncState.mock.calls.length;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(callsBeforeNextAuto + 1);

      // Now light it the only way it can be lit — automatically — and record the
      // deadline it published by finding the lap at which an automatic probe runs again.
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
        await isolated();
        fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      }
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sync fuse lit'));

      // A forced probe goes through the lit fuse (that is Retry's whole job) and FAILS.
      // If that failure re-armed the fused window, the automatic probe due moments later
      // would be turned away.
      fakeNow += FUSED_SYNC_PROBE_INTERVAL_MS - 1_000;
      await isolated(true);
      fakeNow += 1_000;
      const callsBeforeDueProbe = mockClient.syncState.mock.calls.length;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(callsBeforeDueProbe + 1);

      // …and it must not SHORTEN the fuse either, which is the direction that actually
      // hurts: the breaker's arm is unconditional while the fuse's re-arm is not, so with
      // both deadlines in one field two failed Retry taps replaced half an hour of
      // enforced quiet with thirty seconds and put the automatic loop straight back into
      // the park it had concluded to stay out of. The probe above lit the fuse afresh;
      // two forced failures now, then a wait that clears any breaker window, must still
      // find the automatic probe fused.
      await isolated(true);
      await isolated(true);
      fakeNow += MAX_SYNC_BACKOFF_MS + 1_000;
      const callsBeforeFusedProbe = mockClient.syncState.mock.calls.length;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(callsBeforeFusedProbe);

      nowSpy.mockRestore();
      monotonicSpy.mockRestore();
      randSpy.mockRestore();
      warnSpy.mockRestore();
    });
  });

  it('two back-to-back doSync calls only sync once', async () => {
    // Trivial check: two sequential calls (with no slowdown) should each
    // run their own syncState; the re-entrancy guard only catches truly
    // overlapping calls, which we don't try to simulate here.
    await doSync();
    await doSync();
    expect(mockClient.syncState).toHaveBeenCalledTimes(2);
  });

  it('concurrent doSync calls coalesce onto one syncState invocation', async () => {
    let syncResolve: () => void;
    const syncPromise = new Promise<void>(resolve => {
      syncResolve = resolve;
    });
    mockClient.syncState.mockImplementationOnce(() => syncPromise);

    const first = doSync();
    const second = doSync(); // should join the in-flight promise

    syncResolve!();
    await first;
    await second;

    // syncState should only have been called once
    expect(mockClient.syncState).toHaveBeenCalledTimes(1);
  });

  it('does not throw when broadcast fails in the no-account branch', async () => {
    mockGetCurrentAccountPublicKey.mockResolvedValueOnce(undefined);
    mockBroadcast.mockImplementationOnce(() => {
      throw new Error('no ports');
    });
    await expect(doSync()).resolves.toBeUndefined();
  });

  it('does not throw when broadcast fails in the main happy-path branch', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([]);
    mockGetBalanceVaultSnapshot.mockResolvedValueOnce(null);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce([]);
    mockBroadcast.mockImplementationOnce(() => {
      throw new Error('no ports');
    });
    await expect(doSync()).resolves.toBeUndefined();
  });

  it('does not throw when broadcast fails in the error handler', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    mockClient.syncState.mockRejectedValueOnce(new Error('wasm crash'));
    mockBroadcast.mockImplementation(() => {
      throw new Error('no ports');
    });
    await expect(doSync()).resolves.toBeUndefined();
    warnSpy.mockRestore();
    mockBroadcast.mockReset();
  });

  it('handles a note whose firstAsset is null (no fungible assets)', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      { ...fakeNote({ id: 'n-null-asset' }), assets: [] } // empty array means no firstAsset
    ]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce([]);
    await doSync();
    // Note should be filtered out
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('shows single-note notification message', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'solo-note' })]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['solo-note']);
    mockHasClients.mockReturnValue(false);
    const showNotification = jest.fn();
    (globalThis as any).registration = { showNotification };
    await doSync();
    // Should use the single-note message
    expect(showNotification).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: expect.any(String) })
    );
    delete (globalThis as any).registration;
  });
});

describe('setupSyncManager', () => {
  it('registers the alarm and kicks off an initial sync', async () => {
    const browser = (await import('webextension-polyfill')).default as any;
    setupSyncManager();
    expect(browser.alarms.create).toHaveBeenCalledWith(
      'miden-sync',
      expect.objectContaining({ periodInMinutes: expect.any(Number) })
    );
  });
});

describe('private-note delivery sweep wiring', () => {
  it('runs the sweep on a sync tick', async () => {
    // The sweep lives here rather than in the transaction loop because that loop
    // only runs while a transaction is being processed, and the sweep's whole job is
    // to act minutes to hours after a send finished — when an idle wallet would
    // otherwise never run it.
    mockSweepNoteDeliveries.mockClear();
    await doSync();
    expect(mockSweepNoteDeliveries).toHaveBeenCalled();
  });

  // Fired and forgotten, as the unconfirmed reconcile is: a sweep can push several notes,
  // each bounded only by a gRPC timeout, and none of that is the lap's business.
  it('does not hold the lap or its SyncCompleted on a sweep still running', async () => {
    let finish: () => void = () => {};
    mockSweepNoteDeliveries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    mockBroadcast.mockClear();

    const lap = doSync();
    const settled = await Promise.race([
      lap.then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('still waiting'), 200))
    ]);
    finish();
    await lap;

    expect(settled).toBe('settled');
    expect(mockSweepNoteDeliveries).toHaveBeenCalled();
    expect(mockBroadcast).toHaveBeenCalledWith(expect.objectContaining({ type: WalletMessageType.SyncCompleted }));
  });

  it('does not let a failing sweep break the sync', async () => {
    // Delivery is maintenance behind transactions that already landed, so a
    // transport problem must not fail a sync or trip its circuit breaker.
    jest.spyOn(console, 'warn').mockImplementation();
    mockSweepNoteDeliveries.mockRejectedValueOnce(new Error('transport unreachable'));
    mockClearReachabilityIssues.mockClear();

    await expect(doSync()).resolves.toBeUndefined();
    expect(mockClearReachabilityIssues).toHaveBeenCalled();
  });
});

describe('doSync — connectivity categorization', () => {
  it('clears reachability issues on a successful sync', async () => {
    mockClearReachabilityIssues.mockClear();
    await doSync();
    expect(mockClearReachabilityIssues).toHaveBeenCalled();
  });

  it('does NOT mark connectivity on a single transient sync failure (debounced)', async () => {
    // A lone slow-but-healthy sync must not flap the "node unreachable" banner.
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockMarkConnectivityIssue.mockClear();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValueOnce(new Error('Sync timeout'));
      const { doSync: isolated } = await import('./sync-manager');
      await isolated();
      expect(mockMarkConnectivityIssue).not.toHaveBeenCalled();
    });
  });

  it('marks node category only after a sustained transport-error streak', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockMarkConnectivityIssue.mockClear();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('rpc error: deadline exceeded'));
      const { doSync: isolated } = await import('./sync-manager');
      // First two failures stay silent (debounced)…
      await isolated();
      await isolated();
      expect(mockMarkConnectivityIssue).not.toHaveBeenCalled();
      // …the 3rd consecutive failure trips the breaker and surfaces the banner.
      await isolated();
      expect(mockMarkConnectivityIssue).toHaveBeenCalled();
      const arg = mockMarkConnectivityIssue.mock.calls[0]?.[0];
      expect(['network', 'node']).toContain(arg);
    });
  });

  it('does NOT mark connectivity for a semantic / non-transport error even when sustained', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockMarkConnectivityIssue.mockClear();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('something completely unrelated'));
      const { doSync: isolated } = await import('./sync-manager');
      await isolated();
      await isolated();
      await isolated();
      expect(mockMarkConnectivityIssue).not.toHaveBeenCalled();
    });
  });
});

describe('doSync — notification getMessage fallback branches', () => {
  it('uses fallback strings when getMessage returns empty (single note)', async () => {
    const { getMessage } = jest.requireMock('lib/i18n');
    getMessage.mockReturnValue('');
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'n-fb' })]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['n-fb']);
    mockHasClients.mockReturnValue(false);
    const showNotification = jest.fn();
    (globalThis as any).registration = { showNotification };
    await doSync();
    expect(showNotification).toHaveBeenCalledWith('You have an incoming transfer', expect.any(Object));
    delete (globalThis as any).registration;
    getMessage.mockImplementation((key: string) => key);
  });

  it('uses fallback strings when getMessage returns empty (multi note)', async () => {
    const { getMessage } = jest.requireMock('lib/i18n');
    getMessage.mockReturnValue('');
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([fakeNote({ id: 'n-m1' }), fakeNote({ id: 'n-m2' })]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['n-m1', 'n-m2']);
    mockHasClients.mockReturnValue(false);
    const showNotification = jest.fn();
    (globalThis as any).registration = { showNotification };
    await doSync();
    expect(showNotification).toHaveBeenCalledWith(
      'You have an incoming transfer',
      expect.objectContaining({ body: 'You have 2 new transfers to accept' })
    );
    delete (globalThis as any).registration;
    getMessage.mockImplementation((key: string) => key);
  });
});

describe('doSync — note metadata branches', () => {
  it('handles a note with no fungible assets (filters it out)', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([{ ...fakeNote({ id: 'n-empty' }), assets: [] }]);
    await doSync();
    // The empty note is filtered; sync still completes
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('handles a note where metadata is null (uses unknown noteType)', async () => {
    // A metadata-less DTO: noteType/senderAccountId undefined (reducer output for
    // a note with no metadata). sync-manager surfaces it with noteType 'unknown'.
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      {
        noteId: 'n-no-meta',
        nullifier: null,
        noteType: undefined,
        senderAccountId: undefined,
        state: 0,
        assets: [{ faucetId: 'f1', amount: '1' }],
        swapAttachment: null
      }
    ]);
    await doSync();
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('carries whether each note is a standard payment into the list it writes (#805)', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      { ...fakeNote({ id: 'standard' }), standardPayment: true },
      { ...fakeNote({ id: 'custom' }), standardPayment: false }
    ]);
    await doSync();
    const written: SyncData = mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data;
    // A custom-script note that is no swap order of this wallet is not this account's
    // to claim (#2118), so the list holds only the standard payment.
    expect(written.notes.map(note => [note.id, note.standardPayment])).toEqual([['standard', true]]);
    expect(
      mockStorageSet.mock.calls.at(-1)?.[0]?.miden_cached_consumable_notes.map((n: SerializedConsumableNote) => n.id)
    ).toEqual(['standard']);
  });

  it('worker single-asset notes preserve explicit asset knowledge', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      {
        ...fakeNote({ id: 'multi' }),
        assets: [
          { faucetId: 'faucet-1', amount: '100' },
          { faucetId: 'faucet-2', amount: '5' }
        ]
      },
      fakeNote({ id: 'single' })
    ]);
    await doSync();
    const written: SyncData = mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data;
    expect(written.notes.map(note => [note.id, note.carriesMoreAssets])).toEqual([
      ['multi', true],
      ['single', false]
    ]);
    expect(written.notes.find(note => note.id === 'single')).toMatchObject({ carriesMoreAssets: false });
    expect(written.notes.find(note => note.id === 'multi')).toMatchObject({ carriesMoreAssets: true });
  });

  it('stamps each sync it writes, so readers can tell a live result from an old snapshot', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([]);
    const before = Date.now();
    await doSync();
    expect(mockStorageSet).toHaveBeenCalledWith(
      expect.objectContaining({
        miden_sync_data: expect.objectContaining({ syncedAt: expect.any(Number) })
      })
    );
    const written = mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data;
    expect(written.syncedAt).toBeGreaterThanOrEqual(before);
  });

  it('repeats the last successful sync stamp on a pass whose sync failed', async () => {
    // A failed pass still writes the client's cached notes, but it is not a sync: a
    // reader must not take it for one.
    const now = jest.spyOn(Date, 'now');
    try {
      mockClient.getConsumableNoteDtos.mockResolvedValue([]);
      now.mockReturnValue(1_000_000);
      await doSync();
      const succeeded = mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data;
      expect(succeeded.syncedAt).toBe(1_000_000);

      now.mockReturnValue(1_009_000);
      mockClient.syncState.mockRejectedValueOnce(new Error('node unreachable'));
      await doSync();
      const failed = mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data;
      expect(failed).not.toBe(succeeded);
      expect(failed.syncedAt).toBe(1_000_000);
    } finally {
      now.mockRestore();
    }
  });

  it('does not publish the stamp of a successful sync whose write never reached storage', async () => {
    const now = jest.spyOn(Date, 'now');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockClient.getConsumableNoteDtos.mockResolvedValue([]);
      now.mockReturnValue(2_000_000);
      await doSync();

      // This sync succeeds, but its note list is never stored, so no reader saw it.
      now.mockReturnValue(2_005_000);
      mockStorageSet.mockRejectedValueOnce(new Error('quota exceeded'));
      await doSync();

      // A later pass whose sync failed re-publishes cached notes: it may carry only a
      // stamp a reader could already have seen.
      now.mockReturnValue(2_009_000);
      mockClient.syncState.mockRejectedValueOnce(new Error('node unreachable'));
      await doSync();
      expect(mockStorageSet.mock.calls.at(-1)?.[0]?.miden_sync_data.syncedAt).toBe(2_000_000);
    } finally {
      now.mockRestore();
      warn.mockRestore();
    }
  });

  it('handles when no account exists in client (assets array stays empty)', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([]);
    mockGetBalanceVaultSnapshot.mockResolvedValueOnce(null);
    await doSync();
    expect(mockStorageSet).toHaveBeenCalledWith(
      expect.objectContaining({
        miden_sync_data: expect.objectContaining({
          vaultAssets: []
        })
      })
    );
  });

  it('shows multi-note notification when multiple new notes arrive', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'n1', faucetId: 'f', amount: '1', senderId: 's' }),
      fakeNote({ id: 'n2', faucetId: 'f', amount: '1', senderId: 's' })
    ]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['n1', 'n2']);
    mockHasClients.mockReturnValue(false);
    (globalThis as any).chrome.notifications = { create: jest.fn() };
    await doSync();
    expect((globalThis as any).chrome.notifications.create).toHaveBeenCalled();
  });

  it('uses ServiceWorkerRegistration.showNotification when available', async () => {
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'n1', faucetId: 'f', amount: '1', senderId: 's' })
    ]);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['n1']);
    mockHasClients.mockReturnValue(false);
    const showNotification = jest.fn();
    (globalThis as any).registration = { showNotification };
    await doSync();
    expect(showNotification).toHaveBeenCalled();
    delete (globalThis as any).registration;
  });
});

// The circuit-breaker state (`consecutiveSyncFailures`, `syncBackoffUntilMs`)
// is module-level. Each test isolates the module so the counter starts at 0
// and the backoff window is closed at the start of every case.
describe('doSync — syncState timeout + circuit breaker', () => {
  it('queues one forced retry when a sync is already in flight', async () => {
    await jest.isolateModulesAsync(async () => {
      mockClient.syncState.mockReset();
      let signalStarted!: () => void;
      let releaseSync!: () => void;
      const started = new Promise<void>(resolve => {
        signalStarted = resolve;
      });
      const syncGate = new Promise<void>(resolve => {
        releaseSync = resolve;
      });
      mockClient.syncState
        .mockImplementationOnce(async () => {
          signalStarted();
          await syncGate;
        })
        .mockResolvedValueOnce(undefined);

      const { doSync: isolated } = await import('./sync-manager');
      const active = isolated();
      await started;
      const forced = isolated(true);
      releaseSync();
      await Promise.all([active, forced]);

      expect(mockClient.syncState).toHaveBeenCalledTimes(2);
    });
  });

  it('a stalled-storage failure is no node outage: no failure streak, breaker window or banner, and nothing past it runs', async () => {
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const { StorageStalledError } = jest.requireActual('lib/miden/storage-health');
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new StorageStalledError());

      const { doSync: isolated } = await import('./sync-manager');
      for (let i = 0; i < 5; i++) await isolated();

      expect(mockMarkConnectivityIssue).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker open'));
      expect(mockClient.getConsumableNoteDtos).not.toHaveBeenCalled();
      expect(mockBroadcast).toHaveBeenCalledTimes(5);
      warnSpy.mockRestore();
    });
  });

  it('a watchdog eviction is probed afresh, and a stall is no node failure', async () => {
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      const probe = jest.fn(async () => true);
      mockCheckStorageImpl = probe;
      const { WasmClientPoisonedError } = jest.requireActual('../sdk/wasm-client-poison');
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new WasmClientPoisonedError('watchdog'));

      const { doSync: isolated } = await import('./sync-manager');
      try {
        for (let i = 0; i < 4; i++) await isolated();
      } finally {
        mockCheckStorageImpl = undefined;
      }

      expect(probe).toHaveBeenCalledTimes(4);
      expect(mockMarkConnectivityIssue).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker open'));
      warnSpy.mockRestore();
    });
  });

  it('while storage is stalled a lap neither reads the vault, syncs nor runs the reaper', async () => {
    await jest.isolateModulesAsync(async () => {
      mockStorageStalled = true;
      mockClient.syncState.mockReset();

      const { doSync: isolated } = await import('./sync-manager');
      try {
        await isolated();
      } finally {
        mockStorageStalled = false;
      }

      expect(mockIsExist).not.toHaveBeenCalled();
      expect(mockClient.syncState).not.toHaveBeenCalled();
      expect(mockTrimResultBytes).not.toHaveBeenCalled();
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });
  });

  it('increments the failure counter when syncState rejects and trips the breaker after consecutive failures', async () => {
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('persistent rpc failure'));

      const { doSync: isolated } = await import('./sync-manager');

      // 3 back-to-back failures should trip the breaker on the 3rd.
      await isolated();
      await isolated();
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(3);

      // Breaker is now open — subsequent doSync should short-circuit without
      // calling syncState.
      await isolated();
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(3);

      await isolated(true);
      expect(mockClient.syncState).toHaveBeenCalledTimes(4);

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('circuit breaker open'));
      warnSpy.mockRestore();
    });
  });

  it('a successful syncState resets the failure counter mid-streak', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();

      const { doSync: isolated } = await import('./sync-manager');

      // Two failures + one success → counter back to 0.
      mockClient.syncState.mockRejectedValueOnce(new Error('blip 1'));
      await isolated();
      mockClient.syncState.mockRejectedValueOnce(new Error('blip 2'));
      await isolated();
      mockClient.syncState.mockResolvedValueOnce(undefined);
      await isolated();

      // A single subsequent failure must NOT trip the breaker (previously it
      // would have been the 3rd consecutive failure before the reset).
      mockClient.syncState.mockRejectedValueOnce(new Error('blip 3'));
      await isolated();

      // All four calls reached syncState; breaker never opened.
      expect(mockClient.syncState).toHaveBeenCalledTimes(4);
    });
  });

  it('failing forced probes re-arm the window but never escalate it (#777)', async () => {
    await jest.isolateModulesAsync(async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('node down'));
      // Driving the monotonic clock (the deadline's clock) is what lets an
      // automatic probe past the open window at the end; jitter pinned off so
      // "advance past the window" is a fact rather than a coin flip.
      let fakeNow = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const monotonicSpy = jest.spyOn(performance, 'now').mockImplementation(() => fakeNow);
      const randSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const { doSync: isolated } = await import('./sync-manager');

      // Three automatic failures open the first window: trip 1.
      await isolated();
      await isolated();
      await isolated();

      // Now the user taps Retry three times against the same down node. Each one
      // probes straight through the open window and fails, reaching the same arm.
      // The trip count must not move: escalation measures how long the node has
      // been failing, not how many times the user asked, and letting taps count
      // walked the user's own wallet from 30s to 240s of enforced silence.
      // The taps are SPACED, which is what makes the re-arm observable: at one
      // instant the re-armed deadline and the inherited one coincide, so a forced
      // failure that never touched the deadline predicts exactly the same timings.
      // Three taps 8s apart put the re-armed deadline 24s past the original.
      for (let tap = 0; tap < 3; tap++) {
        fakeNow += 8_000;
        await isolated(true);
      }

      const openings = () =>
        warnSpy.mock.calls.map(args => String(args[0])).filter(msg => msg.includes('circuit breaker open'));
      expect(openings()).toEqual([expect.stringContaining('trip 1'), expect.stringContaining('trip 1')]);
      expect(mockClient.syncState).toHaveBeenCalledTimes(6);

      // Past the ORIGINAL deadline but inside the re-armed one: the automatic probe
      // must be skipped, never reaching the node. This is the assertion the re-arm
      // actually owns — without it the timer is through here and already escalating.
      fakeNow += 11_000;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(6);
      expect(openings()).toHaveLength(2);

      // And the exemption must not become a way to STOP escalating: a forced
      // failure does not spend the automatic streak, so the next automatic failure
      // past the re-armed window is still the one that walks the curve.
      fakeNow += 20_000;
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(7);
      expect(openings()).toHaveLength(3);
      expect(openings()[2]).toContain('trip 2');

      warnSpy.mockRestore();
      nowSpy.mockRestore();
      monotonicSpy.mockRestore();
      randSpy.mockRestore();
    });
  });

  it('a successful forced probe closes the existing backoff window', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      mockClient.syncState
        .mockRejectedValueOnce(new Error('offline 1'))
        .mockRejectedValueOnce(new Error('offline 2'))
        .mockRejectedValueOnce(new Error('offline 3'))
        .mockResolvedValue(undefined);

      const { doSync: isolated } = await import('./sync-manager');
      await isolated();
      await isolated();
      await isolated();
      await isolated(true);
      await isolated();

      expect(mockClient.syncState).toHaveBeenCalledTimes(5);
    });
  });

  it('awaits init_vault when present (SW bundle simulation)', async () => {
    // Cover the `typeof init_vault === 'function'` true arm of the lazy
    // getVault() accessor. In the Jest env init_vault is undefined; we install
    // a stub on globalThis and re-import the module to drive the factory-await
    // path.
    const initVaultStub = jest.fn(async () => {});
    (globalThis as any).init_vault = initVaultStub;
    try {
      await jest.isolateModulesAsync(async () => {
        const { doSync: isolated } = await import('./sync-manager');
        await isolated();
        expect(initVaultStub).toHaveBeenCalled();
        // A second sync should not re-await the factory (the `_vault` cache hits).
        initVaultStub.mockClear();
        await isolated();
        expect(initVaultStub).not.toHaveBeenCalled();
      });
    } finally {
      delete (globalThis as any).init_vault;
    }
  });

  it('the breaker closes after the backoff window elapses', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(console, 'warn').mockImplementation();
      mockClient.syncState.mockReset();
      mockClient.syncState.mockRejectedValue(new Error('rpc offline'));

      let fakeNow = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      // The backoff deadline is held on the MONOTONIC clock (#777 — a wall-clock
      // deadline stepped backwards keeps the window open for the size of the
      // step, and every attempt inside it is skipped), so driving this test's
      // clock means driving `performance.now` too, not just `Date.now`.
      const monotonicSpy = jest.spyOn(performance, 'now').mockImplementation(() => fakeNow);
      // Pin the jitter. `computeSyncBackoffMs` adds 0-20% of the base to
      // de-sync wallets, so the real backoff is 30_000-36_000ms — and the 35s
      // this test advances by lands INSIDE that range whenever Math.random()
      // exceeds ~0.833. That made this test fail one run in six, regardless of
      // machine or load; it failed exactly that way on CI while passing eight
      // times locally. Zero jitter makes the window exactly BACKOFF_BASE_MS, so
      // "advance past it" is a fact rather than a coin flip.
      const randSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const { doSync: isolated } = await import('./sync-manager');

      // Trip the breaker.
      await isolated();
      await isolated();
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(3);

      // Inside backoff window — skipped.
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(3);

      // Advance past the 30s backoff. Next doSync should probe syncState again.
      fakeNow += 35_000;
      mockClient.syncState.mockReset();
      mockClient.syncState.mockResolvedValueOnce(undefined);
      await isolated();
      expect(mockClient.syncState).toHaveBeenCalledTimes(1);

      nowSpy.mockRestore();
      monotonicSpy.mockRestore();
      randSpy.mockRestore();
    });
  });
});

describe('doSync — native-note auto-consume', () => {
  it('fee-refused native batch has no single-note fallback or processing kick', async () => {
    const { ClaimFeeRefusedError } =
      jest.requireActual<typeof import('../transaction/initiate')>('../transaction/initiate');
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockInitiateConsumeBatch.mockRejectedValueOnce(new ClaimFeeRefusedError());
    mockClient.getConsumableNoteDtos.mockResolvedValue([fakeNote({ id: 'native-note', faucetId: 'native-faucet' })]);
    const clear = jest.fn();
    const notificationHost = Reflect.get(globalThis, 'chrome');
    const previousNotifications = Reflect.get(notificationHost, 'notifications');
    Reflect.set(notificationHost, 'notifications', { clear });
    try {
      await doSync();

      expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
      expect(mockInitiateConsume).not.toHaveBeenCalled();
      expect(startTransactionProcessing).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect(mockStorageSet).toHaveBeenCalledWith(
        expect.objectContaining({
          miden_cached_consumable_notes: [expect.objectContaining({ id: 'native-note' })]
        })
      );

      mockInitiateConsumeBatch.mockRejectedValueOnce(new Error('batch enqueue failed'));
      mockInitiateConsume.mockRejectedValueOnce(new ClaimFeeRefusedError());
      await doSync();
      expect(mockInitiateConsume).toHaveBeenCalledTimes(1);
      expect(startTransactionProcessing).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();

      mockClient.getConsumableNoteDtos.mockResolvedValue([
        fakeNote({ id: 'native-note', faucetId: 'native-faucet' }),
        fakeNote({ id: 'other-native', faucetId: 'native-faucet' })
      ]);
      mockInitiateConsumeBatch.mockRejectedValueOnce(new Error('batch enqueue failed'));
      mockInitiateConsume.mockRejectedValueOnce(new ClaimFeeRefusedError());
      await doSync();
      expect(mockInitiateConsume).toHaveBeenCalledTimes(3);
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
      expect(clear).not.toHaveBeenCalled();
    } finally {
      Reflect.set(notificationHost, 'notifications', previousNotifications);
    }
  });

  it('does not auto-consume a native backlog worth less than the fee to claim it', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockIsDelegateProofAsync.mockResolvedValue(false);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 10000;
    // The backlog is claimed as ONE transaction paying ONE fee, so the BATCH TOTAL is
    // what has to clear the cost. Dust that sums to less than one transaction's cost
    // must not be swept on the user's behalf by an unattended pass.
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'dust', faucetId: 'native-faucet', amount: '1' }),
      fakeNote({ id: 'overBaseFee', faucetId: 'native-faucet', amount: String(10000 + 1) })
    ]);

    await doSync();

    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
  });

  it('leaves a note whose claim is held while the node decides out of the value check (#1081)', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockIsDelegateProofAsync.mockResolvedValue(false);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 10000;
    const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
    // Real Dexie: an Unconfirmed consume with an unjudged, provable entry holds its note (`holdsNotes`).
    await Repo.transactions.put({
      id: 'held-claim',
      accountId: 'pk-1',
      type: 'consume',
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: 1,
      displayIcon: 'RECEIVE',
      noteId: 'held',
      noteIds: ['held'],
      submitEvidence: [
        {
          attemptId: 'a1',
          capturedAt: Math.floor(Date.now() / 1000),
          source: 'stage',
          transactionId: hex(1),
          initialCommitment: hex(2),
          finalCommitment: hex(3),
          initialNonce: '1',
          outputNoteIds: [],
          nullifiers: [hex(4)],
          refBlock: 10,
          refBlockCommitment: hex(5)
        }
      ]
    });
    try {
      // Counted, the held note's value would carry the dust past the fee, and the dedup would then claim the
      // dust alone for a full fee.
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
        fakeNote({ id: 'held', faucetId: 'native-faucet', amount: String(10000 * 50) }),
        fakeNote({ id: 'dust', faucetId: 'native-faucet', amount: '1' })
      ]);

      await doSync();

      expect(mockGetFaucetIdSetting).toHaveBeenCalled();
      expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
    } finally {
      await Repo.transactions.clear();
    }
  });

  const putLiveDappTransaction = (heldNoteIds: string[], overrides: Partial<ITransaction> = {}) =>
    Repo.transactions.put({
      id: 'dapp-tx',
      accountId: 'pk-1',
      type: 'execute',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      displayIcon: 'DEFAULT',
      heldNoteIds,
      ...overrides
    });

  it('leaves a native note a dApp transaction completed moments ago out of the batch', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    await putLiveDappTransaction(['carried'], {
      status: ITransactionStatus.Completed,
      completedAt: Math.floor(Date.now() / 1000) - 10
    });
    try {
      // Completed with no local apply: the note stays listed until a sync reads its nullifier.
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
        fakeNote({ id: 'carried', faucetId: 'native-faucet', amount: '1000000' }),
        fakeNote({ id: 'other-native', faucetId: 'native-faucet', amount: '1000000' })
      ]);

      await doSync();

      expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'other-native' })]);
    } finally {
      await Repo.transactions.clear();
    }
  });

  it('leaves a native note a live dApp transaction will consume out of the batch', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    await putLiveDappTransaction(['carried']);
    try {
      // The carried note reaches the list the moment the confirm releases its quarantine; a consume of it races the
      // dApp's transaction for the note and one of the two fails.
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
        fakeNote({ id: 'carried', faucetId: 'native-faucet', amount: '1000000' }),
        fakeNote({ id: 'other-native', faucetId: 'native-faucet', amount: '1000000' })
      ]);

      await doSync();

      expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
      expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'other-native' })]);
    } finally {
      await Repo.transactions.clear();
    }
  });

  it('raises no "click to claim" notification for a native note a live dApp transaction will consume', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockHasClients.mockReturnValue(false);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['carried']);
    const create = jest.fn();
    Reflect.set(Reflect.get(globalThis, 'chrome'), 'notifications', { create });
    await putLiveDappTransaction(['carried']);
    try {
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
        fakeNote({ id: 'carried', faucetId: 'native-faucet', amount: '1000000' })
      ]);

      await doSync();

      expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      await Repo.transactions.clear();
    }
  });

  it('auto-consumes a backlog of individually-marginal native notes, at most MAX_NOTES_PER_UNATTENDED_CLAIM to a transaction', async () => {
    // Judged per note these were ALL refused; together they are comfortably worth one
    // transaction, which is what the wallet actually pays for. A pile over the claim cap
    // is several transactions (#1644), each measured against the floor on its own: the
    // two full chunks of 8 are worth 40 fees each and go, the 4 left over are worth
    // exactly the floor (20 fees) and wait for more notes, as the pile did below it.
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockIsDelegateProofAsync.mockResolvedValue(false);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 10000;
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce(
      Array.from({ length: 20 }, (_unused, index) =>
        fakeNote({ id: `n${index}`, faucetId: 'native-faucet', amount: String(10000 * 5) })
      )
    );

    await doSync();

    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(2);
    expect(mockInitiateConsumeBatch.mock.calls[0]![1] as { id: string }[]).toHaveLength(8);
    expect(mockInitiateConsumeBatch.mock.calls[1]![1] as { id: string }[]).toHaveLength(8);
    const queued = mockInitiateConsumeBatch.mock.calls.flatMap(call => (call[1] as { id: string }[]).map(n => n.id));
    expect(new Set(queued).size).toBe(16);
  });

  it("claims only standard payments, never another trader's PSWAP order (#2118)", async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 7;
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'payment', faucetId: 'native-faucet', amount: '1000000' }),
      fakeNote({ id: 'pswap-order', faucetId: 'native-faucet', amount: '1000000', standardPayment: false }),
      { ...fakeNote({ id: 'unflagged', faucetId: 'native-faucet', amount: '1000000' }), standardPayment: undefined }
    ]);
    await doSync();
    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'payment' })]);
  });

  it('never claims the payback of a swap order that another device of the account placed', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 7;
    // A native standard payment with the order's attachment. This device holds no such order, so the device that
    // placed it settles the payback, and here it stays a transfer to accept by hand.
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'payment', faucetId: 'native-faucet', amount: '1000000' }),
      {
        ...fakeNote({ id: 'peer-payback', faucetId: 'native-faucet', amount: '1000000' }),
        swapAttachment: { orderId: '77', depth: 1 }
      }
    ]);
    await doSync();
    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'payment' })]);
  });

  it('does not record a held-back peer swap payback as seen, so it is announced only after its hold', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const peerPayback = (id: string, blockNum: number) => ({
      ...fakeNote({ id, faucetId: 'f1' }),
      swapAttachment: { orderId: '901', depth: 1 },
      blockNum
    });
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'payment', faucetId: 'f1' }),
      peerPayback('fresh-payback', 10),
      peerPayback('old-payback', 11)
    ]);
    mockGetBlockTimestamps.mockResolvedValueOnce(
      new Map([
        [10, nowSec - 30],
        [11, nowSec - 3600]
      ])
    );

    await doSync();

    expect(mockMergeAndPersistSeenNoteIds).toHaveBeenCalledWith(['payment', 'old-payback']);
  });

  it('fee identity: service worker auto-consumes actual native A instead of legacy B', async () => {
    mockLegacyFeeIdentity = 'legacy-B';
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockBaseFee = 7;
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'actual-note', faucetId: 'native-faucet', amount: '1000000' }),
      fakeNote({ id: 'legacy-note', faucetId: 'legacy-B', amount: '1000000' })
    ]);
    await doSync();
    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'actual-note' })]);
  });

  it('auto-consumes native notes in ONE transaction, following the user delegated-proving setting', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockIsDelegateProofAsync.mockResolvedValue(false); // user picked LOCAL proving
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-a', faucetId: 'native-faucet' }),
      fakeNote({ id: 'native-b', faucetId: 'native-faucet' }),
      fakeNote({ id: 'other-note', faucetId: 'other-faucet' })
    ]);

    await doSync();

    // One consume tx PER native note (not a batch, so a poison note can't block its
    // mates), and proving honors the user's LOCAL choice rather than forced delegated.
    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    const call = mockInitiateConsumeBatch.mock.calls[0]!;
    expect((call[1] as { id: string }[]).map(n => n.id).sort()).toEqual(['native-a', 'native-b']);
    expect(call[0]).toBe('pk-1');
    expect(call[2]).toBe(false); // delegate follows the user setting
    expect(call[6]).toBe('auto_consume');
  });

  it('queues each note of a failed batch enqueue as auto-consume too', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockInitiateConsumeBatch.mockRejectedValueOnce(new Error('batch enqueue failed'));
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-a', faucetId: 'native-faucet' }),
      fakeNote({ id: 'native-b', faucetId: 'native-faucet' })
    ]);

    await doSync();

    expect(mockInitiateConsume.mock.calls.map(call => [call[1].id, call[4]])).toEqual([
      ['native-a', 'auto_consume'],
      ['native-b', 'auto_consume']
    ]);
  });

  it('leaves the native notes of a rotation-pending account to its rotation gate (#805)', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockStoreAccounts = [{ publicKey: 'pk-1', requiresHotKeyRotation: true }];
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
    expect(mockInitiateConsume).not.toHaveBeenCalled();
    expect(mockStorageSet).toHaveBeenCalled();
  });

  it('matches the worker store account however its id is spelled', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockStoreAccounts = [{ publicKey: 'pk-1_suffix', requiresHotKeyRotation: true }];
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
  });

  it('still claims for an account the worker store lists without the rotation flag', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockStoreAccounts = [
      { publicKey: 'pk-1', requiresHotKeyRotation: false },
      { publicKey: 'pk-other', requiresHotKeyRotation: true }
    ];
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
  });

  it('does not auto-consume when the toggle is off', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(false);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
  });

  it('suppresses the "click to claim" notification for a native note it is auto-consuming', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockHasClients.mockReturnValue(false); // popup closed
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['native-note']); // note is "new" this tick
    (globalThis as any).chrome.notifications = { create: jest.fn() };
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    // It is being auto-consumed, so it is excluded from newIds and must NOT also raise a
    // "click to claim" prompt — while still being consumed.
    expect((globalThis as any).chrome.notifications.create).not.toHaveBeenCalled();
    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    expect((mockInitiateConsumeBatch.mock.calls[0]![1] as { id: string }[])[0]!.id).toBe('native-note');
  });

  it('holds off until the popup has mirrored the user settings (migration window)', async () => {
    mockAreBgMirrored.mockResolvedValue(false); // settings not yet mirrored into the SW store
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await doSync();

    // Never act on read-miss defaults for a user who may have opted out.
    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
  });

  it('queues no claim while the vault is locked, and the first lap after unlock queues it', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockHasClients.mockReturnValue(false);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['native-note']);
    const create = jest.fn();
    Reflect.set(Reflect.get(globalThis, 'chrome'), 'notifications', { create });
    mockClient.getConsumableNoteDtos.mockResolvedValue([fakeNote({ id: 'native-note', faucetId: 'native-faucet' })]);

    // Locked, the claim's first signing step fails and the row is deferred until it expires as a failure.
    mockStoreLocked = true;
    await doSync();

    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
    expect(mockInitiateConsume).not.toHaveBeenCalled();
    expect(startTransactionProcessing).not.toHaveBeenCalled();
    // Still auto-consume's note, so it raises no "click to claim" prompt either.
    expect(create).not.toHaveBeenCalled();
    expect(mockStorageSet).toHaveBeenCalled();

    mockStoreLocked = false;
    await doSync();

    expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(1);
    expect(mockInitiateConsumeBatch.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'native-note' })]);
    expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
  });

  it('queues no claim when the vault locks while the lap reads the proving setting, and does on a lap unlocked throughout', async () => {
    const undoRealQueue = useRealClaimQueue();
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockClient.getConsumableNoteDtos.mockResolvedValue([fakeNote({ id: 'native-note', faucetId: 'native-faucet' })]);
    // After the gate in front of the enqueue let the lap through.
    mockIsDelegateProofAsync.mockImplementationOnce(async () => {
      mockStoreLocked = true;
      return true;
    });
    try {
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual([]);
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      mockStoreLocked = false;
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual(['native-note']);
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
    } finally {
      undoRealQueue();
      await Repo.transactions.clear();
    }
  });

  it('queues no native auto-consume while the fee is unknown, and asks the user instead', async () => {
    const undoRealQueue = useRealClaimQueue();
    mockBaseFee = null;
    mockFloorFee = null;
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockHasClients.mockReturnValue(false);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['native-note']);
    const notificationHost = Reflect.get(globalThis, 'chrome');
    const previousNotifications = Reflect.get(notificationHost, 'notifications');
    const create = jest.fn();
    Reflect.set(notificationHost, 'notifications', { create });
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet', amount: '1000000000' })
    ]);
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    // A known fee first, so the shared latch starts clear whatever ran before.
    noteUnknownClaimFloor('sync:pk-1', 0, false);
    try {
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual([]);
      expect(create).toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith('[claim-floor] claim skipped, fee unknown', 'sync:pk-1');
    } finally {
      debug.mockRestore();
      Reflect.set(notificationHost, 'notifications', previousNotifications);
      undoRealQueue();
      await Repo.transactions.clear();
    }
  });

  it('auto-consumes on a chain whose fee is proven absent', async () => {
    const undoRealQueue = useRealClaimQueue();
    mockBaseFee = null;
    mockFloorFee = 0;
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      fakeNote({ id: 'native-dust', faucetId: 'native-faucet', amount: '1' })
    ]);
    try {
      await doSync();

      const claims = (await Repo.transactions.toArray()).filter(row => row.type === 'consume');
      expect(claims).toHaveLength(1);
      expect(claims[0]?.noteIds).toEqual(['native-dust']);
      expect(claims[0]?.consumeEntryPoint).toBe('auto_consume');
    } finally {
      undoRealQueue();
      await Repo.transactions.clear();
    }
  });

  it('resolves cleanly when the eligibility resolve (getFaucetIdSetting) rejects', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockRejectedValue(new Error('storage boom'));
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await expect(doSync()).resolves.toBeUndefined();
    expect(mockGetFaucetIdSetting).toHaveBeenCalled(); // the rejecting path WAS exercised
    expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
    expect(mockStorageSet).toHaveBeenCalled(); // sync still completed
  });

  it('resolves cleanly when the per-note enqueue rejects', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    mockInitiateConsume.mockRejectedValueOnce(new Error('enqueue boom'));
    mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
      fakeNote({ id: 'native-note', faucetId: 'native-faucet' })
    ]);

    await expect(doSync()).resolves.toBeUndefined();
    expect(mockInitiateConsumeBatch).toHaveBeenCalled(); // the rejecting path WAS exercised
  });
});

describe('doSync - zero-fill swap reclaim', () => {
  const reclaimBytes = new Uint8Array([7, 4, 7, 6]);
  const zeroFillLineage = {
    orderId: () => '77',
    currentTipNoteId: () => 'zero-fill-tip',
    currentDepth: () => 0,
    state: () => 0,
    remainingOffered: () => 50n,
    remainingRequested: () => 50n
  };
  const zeroFillOrderRow: ITransaction = {
    id: 'swap-1',
    accountId: 'pk-1',
    type: 'swap',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    completedAt: 2,
    displayIcon: 'SWAP',
    faucetId: 'offer',
    amount: 50n,
    outputNoteIds: ['zero-fill-tip'],
    extraInputs: { requestedFaucetId: 'requested', requestedAmount: 50n, orderId: '77', expiresAt: 220 }
  };

  it('queues the reclaim of an expired zero-fill order with the request and clock its classification used', async () => {
    mockSettlementSeen.classify.length = 0;
    mockSettlementSeen.reconcile.length = 0;
    const buildPswapCancelRequest = jest.fn(async () => reclaimBytes);
    const realmClient = {
      ...mockClient,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest
    };
    mockGetMidenClient.mockImplementation(async () => realmClient);
    await Repo.transactions.put(zeroFillOrderRow);
    try {
      await doSync();

      expect(buildPswapCancelRequest).toHaveBeenCalledWith('pk-1', 'zero-fill-tip', expect.any(Function), {
        allowNodeNote: false
      });
      expect(mockInitiatePswapReclaim).toHaveBeenCalledWith(
        'pk-1',
        expect.objectContaining({ id: 'zero-fill-tip' }),
        reclaimBytes,
        'swap-1',
        // The mirrored delegated-proving setting (`true` here), not the row's own (#1644).
        true,
        expect.any(Function)
      );
      const [classified] = mockSettlementSeen.classify;
      const [reconciled] = mockSettlementSeen.reconcile;
      const clock = classified!.args[4];
      expect(clock).toEqual(expect.any(Number));
      expect(reconciled![2]).toBe(true);
      expect(reconciled![3]).toBe(clock);
      expect(reconciled![5]).toBe(classified!.result.zeroFillReclaims);
      expect((await Repo.transactions.get('swap-1'))?.extraInputs?.expiryTriggeredAt).toBe(clock);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it("settles with the order's saved proving choice until the popup has mirrored the settings", async () => {
    // A read miss answers the delegated default, which would prove remotely for a user who chose local proving.
    mockAreBgMirrored.mockResolvedValue(false);
    mockSettlementSeen.reconcile.length = 0;
    const realmClient = {
      ...mockClient,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest: jest.fn(async () => reclaimBytes)
    };
    mockGetMidenClient.mockImplementation(async () => realmClient);
    await Repo.transactions.put({ ...zeroFillOrderRow, delegateTransaction: false });
    try {
      await doSync();

      const [reconciled] = mockSettlementSeen.reconcile;
      expect(reconciled![2]).toBeUndefined();
      expect(mockInitiatePswapReclaim).toHaveBeenCalledWith(
        'pk-1',
        expect.objectContaining({ id: 'zero-fill-tip' }),
        reclaimBytes,
        'swap-1',
        false,
        expect.any(Function)
      );
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it.each([
    { mirror: false, order: true },
    { mirror: true, order: false }
  ])('uses local reclaim proving with an unpublished present mirror $mirror and saved choice $order', async choice => {
    mockAreBgMirrored.mockResolvedValue(false);
    mockReadMirroredDelegateProof.mockResolvedValue(choice.mirror);
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest: jest.fn(async () => reclaimBytes)
    }));
    await Repo.transactions.put({ ...zeroFillOrderRow, delegateTransaction: choice.order });
    try {
      await doSync();
      expect(mockInitiatePswapReclaim.mock.calls[0]?.[4]).toBe(false);
      expect(mockInitiatePswapReclaim).toHaveBeenCalledTimes(1);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('keeps the saved remote reclaim choice when the unpublished delegate key is absent', async () => {
    mockAreBgMirrored.mockResolvedValue(false);
    mockSettlementSeen.reconcile.length = 0;
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest: jest.fn(async () => reclaimBytes)
    }));
    await Repo.transactions.put({ ...zeroFillOrderRow, delegateTransaction: true });
    try {
      await doSync();
      expect(mockSettlementSeen.reconcile[0]?.[2]).toBeUndefined();
      expect(mockInitiatePswapReclaim.mock.calls[0]?.[4]).toBe(true);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('builds and queues no reclaim while the vault is locked, and the first lap after unlock does', async () => {
    const buildPswapCancelRequest = jest.fn(async () => reclaimBytes);
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest
    }));
    await Repo.transactions.put(zeroFillOrderRow);
    try {
      // The build is a node call: made while locked, it would be thrown away and made again every lap.
      mockStoreLocked = true;
      await doSync();

      expect(buildPswapCancelRequest).not.toHaveBeenCalled();
      expect(mockInitiatePswapReclaim).not.toHaveBeenCalled();
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      mockStoreLocked = false;
      await doSync();

      expect(buildPswapCancelRequest).toHaveBeenCalledTimes(1);
      expect(mockInitiatePswapReclaim).toHaveBeenCalledWith(
        'pk-1',
        expect.objectContaining({ id: 'zero-fill-tip' }),
        reclaimBytes,
        'swap-1',
        true,
        expect.any(Function)
      );
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  // Only a page closed a spent recovered order, so the service worker kept rebuilding its refused cancel inside its
  // WASM hold, with a wait every restart forgot (#1487). It now asks the node itself, once that hold is released.
  it("checks a refused recovered order's note on the node after the note-read hold, from the service worker", async () => {
    const recoveredOrderRow: ITransaction = {
      id: 'recovered-swap',
      accountId: 'pk-1',
      type: 'swap',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      completedAt: 2,
      displayIcon: 'SWAP',
      faucetId: 'offer',
      amount: 50n,
      outputNoteIds: ['order-note'],
      restoredFromBackup: true,
      recovered: true,
      recovery: {
        version: 5,
        network: 'testnet',
        operators: [],
        nonce: 2,
        inputNotes: [],
        outputNotes: [
          {
            id: 'order-note',
            assets: [],
            visibility: 'public',
            swap: { orderId: '77', requestedAsset: { faucetId: 'requested', amount: '50' } }
          }
        ],
        completeness: 'decoded',
        reclaimed: false
      },
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        orderId: '77',
        autoConsume: false,
        expiresAt: 220,
        expiryTriggeredAt: 220
      }
    };
    const buildPswapCancelRequest = jest.fn(async () => {
      throw new Error('already consumed on chain');
    });
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [] } },
      buildPswapCancelRequest
    }));
    let holdAtCheck: object | null | 'unchecked' = 'unchecked';
    mockTrackRecoveredSwapOrders.mockImplementationOnce(async () => {
      holdAtCheck = swLockHold;
      return new Map();
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await Repo.transactions.put(recoveredOrderRow);
    try {
      await doSync();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(buildPswapCancelRequest).toHaveBeenCalledWith('pk-1', 'order-note', expect.any(Function), {
        allowNodeNote: true
      });
      expect(mockTrackRecoveredSwapOrders).toHaveBeenCalledWith([
        expect.objectContaining({ txId: 'recovered-swap', noteId: 'order-note', tipNoteId: 'order-note' })
      ]);
      expect(holdAtCheck).toBeNull();
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
      warn.mockRestore();
    }
  });

  // One lap whose note-read hold the watchdog evicts from inside `parkedCall`, a realm call that never answers.
  const evictedLap = async (parkedCall: 'getConsumableNoteDtos' | 'buildPswapCancelRequest') => {
    const parked = jest.fn(() => {
      watchdogEvictSwLockHold!();
      return new Promise<never>(() => undefined);
    });
    const realmClient = {
      ...mockClient,
      getConsumableNoteDtos: parkedCall === 'getConsumableNoteDtos' ? parked : mockClient.getConsumableNoteDtos,
      client: { pswap: { lineages: async () => [zeroFillLineage] } },
      buildPswapCancelRequest: parkedCall === 'buildPswapCancelRequest' ? parked : jest.fn(async () => reclaimBytes)
    };
    mockGetMidenClient.mockImplementation(async () => realmClient);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await Repo.transactions.put(zeroFillOrderRow);
    try {
      await doSync();
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
      warn.mockRestore();
    }
    return { parked, build: realmClient.buildPswapCancelRequest };
  };

  describe('a lap whose note-read hold is evicted', () => {
    beforeEach(() => __resetSyncFuseStateForTests());
    afterEach(() => __resetSyncFuseStateForTests());

    it('books a zero-fill build parked until the eviction once on its own key and none on claimable-notes', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 2; i++) noteSyncWatchdogEviction('swap-zero-fill-build');
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) noteSyncWatchdogEviction('claimable-notes');

      const { parked } = await evictedLap('buildPswapCancelRequest');

      expect(parked).toHaveBeenCalledTimes(1);
      expect(mockInitiatePswapReclaim).not.toHaveBeenCalled();
      // Exactly one: still one short of the threshold, which the next eviction reaches.
      expect(isSyncFused('swap-zero-fill-build')).toBe(false);
      noteSyncWatchdogEviction('swap-zero-fill-build');
      expect(isSyncFused('swap-zero-fill-build')).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('books an eviction during the consumable-note read on neither key', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        noteSyncWatchdogEviction('swap-zero-fill-build');
        noteSyncWatchdogEviction('claimable-notes');
      }

      const { parked, build } = await evictedLap('getConsumableNoteDtos');

      expect(parked).toHaveBeenCalledTimes(1);
      expect(build).not.toHaveBeenCalled();
      // Untouched rather than withdrawn: one more eviction on either key still lights it.
      expect(isSyncFused('swap-zero-fill-build')).toBe(false);
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('swap-zero-fill-build');
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('swap-zero-fill-build')).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    // Laps over `orders`, whose realm answers each cancel-request build with `build`; `afterLap` lets a parked build go.
    const zeroFillLaps = async (
      laps: number,
      build: jest.Mock,
      orders: ITransaction[] = [zeroFillOrderRow],
      lineages: unknown[] = [zeroFillLineage],
      afterLap: () => void = () => undefined
    ) => {
      const realmClient = {
        ...mockClient,
        client: { pswap: { lineages: async () => lineages } },
        buildPswapCancelRequest: build
      };
      mockGetMidenClient.mockImplementation(async () => realmClient);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const order of orders) await Repo.transactions.put(order);
      try {
        for (let i = 0; i < laps; i++) {
          await doSync();
          afterLap();
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      } finally {
        mockGetMidenClient.mockImplementation(async () => mockClient);
        await Repo.transactions.clear();
        warn.mockRestore();
      }
    };

    it('books no success from the build before one refused on the data after its eviction, so laps light the key', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) noteSyncWatchdogEviction('claimable-notes');
      const secondOrderRow: ITransaction = {
        ...zeroFillOrderRow,
        id: 'swap-2',
        outputNoteIds: ['second-tip'],
        extraInputs: { ...zeroFillOrderRow.extraInputs, orderId: '88' }
      };
      const secondLineage = { ...zeroFillLineage, orderId: () => '88', currentTipNoteId: () => 'second-tip' };
      let refuse = (): void => undefined;
      const build = jest.fn((_accountId: string, noteId: string) => {
        if (noteId === 'zero-fill-tip') return Promise.resolve(reclaimBytes);
        watchdogEvictSwLockHold!();
        return new Promise<Uint8Array>((_resolve, reject) => {
          refuse = () => reject(new Error('note not found'));
        });
      });
      const orders = [zeroFillOrderRow, secondOrderRow];
      const lineages = [zeroFillLineage, secondLineage];

      await zeroFillLaps(MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1, build, orders, lineages, () => refuse());
      expect(isSyncFused('swap-zero-fill-build')).toBe(false);
      await zeroFillLaps(1, build, orders, lineages, () => refuse());

      expect(build).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_WATCHDOG_EVICTIONS);
      expect(isSyncFused('swap-zero-fill-build')).toBe(true);
      expect(mockInitiatePswapReclaim).not.toHaveBeenCalled();
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('books a build evicted in the tick it is refused on the data on its own key, not on claimable-notes', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        noteSyncWatchdogEviction('swap-zero-fill-build');
        noteSyncWatchdogEviction('claimable-notes');
      }
      // Queued, not run in the call: the proxy's hop delays the refusal, and an eviction run in the call would reach
      // the hold's handler before the refusal reaches the build's catch.
      const refused = jest.fn(() => {
        queueMicrotask(() => watchdogEvictSwLockHold!());
        return Promise.reject(new Error('note not found'));
      });

      await zeroFillLaps(1, refused);

      expect(refused).toHaveBeenCalledTimes(1);
      expect(isSyncFused('swap-zero-fill-build')).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });
  });
});

describe('doSync - expired swap order settlement', () => {
  // An expired order a solver part-filled: its payback and its remainder tip are both consumable.
  const partFilledOrderRow: ITransaction = {
    id: 'swap-1',
    accountId: 'pk-1',
    type: 'swap',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    completedAt: 2,
    displayIcon: 'SWAP',
    faucetId: 'offer',
    amount: 50n,
    outputNoteIds: ['first-tip'],
    extraInputs: { requestedFaucetId: 'requested', requestedAmount: 50n, orderId: '77', expiresAt: 220 }
  };
  const partFilledLineage = {
    orderId: () => '77',
    currentTipNoteId: () => 'remainder-tip',
    currentDepth: () => 1,
    state: () => 0,
    remainingOffered: () => 25n,
    remainingRequested: () => 25n
  };

  it('queues no settlement consume while the vault is locked, and the first lap after unlock queues it', async () => {
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [partFilledLineage] } }
    }));
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      { ...fakeNote({ id: 'payback', faucetId: 'requested' }), swapAttachment: { orderId: '77', depth: 1 } },
      fakeNote({ id: 'remainder-tip', faucetId: 'offer' })
    ]);
    await Repo.transactions.put(partFilledOrderRow);
    try {
      mockStoreLocked = true;
      await doSync();

      expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      mockStoreLocked = false;
      await doSync();

      // The payback first, then the remainder, each in a consume of its own.
      const queuedNoteIds = mockInitiateConsumeBatch.mock.calls.map(call =>
        (call[1] as { id: string }[]).map(n => n.id)
      );
      expect(queuedNoteIds).toEqual([['payback'], ['remainder-tip']]);
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  const seedPartFilledOrder = async (otherNotes: unknown[] = []): Promise<void> => {
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [partFilledLineage] } }
    }));
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      { ...fakeNote({ id: 'payback', faucetId: 'requested' }), swapAttachment: { orderId: '77', depth: 1 } },
      fakeNote({ id: 'remainder-tip', faucetId: 'offer' }),
      ...otherNotes
    ]);
    await Repo.transactions.put(partFilledOrderRow);
  };

  it.each([
    { mirror: false, order: true },
    { mirror: true, order: false }
  ])('uses local payback proving with an unpublished present mirror $mirror and saved choice $order', async choice => {
    mockAreBgMirrored.mockResolvedValue(false);
    mockReadMirroredDelegateProof.mockResolvedValue(choice.mirror);
    await seedPartFilledOrder();
    await Repo.transactions.update(partFilledOrderRow.id, { delegateTransaction: choice.order });
    try {
      await doSync();
      expect(mockInitiateConsumeBatch.mock.calls[0]?.[2]).toBe(false);
      expect(mockInitiateConsumeBatch.mock.calls[1]?.[2]).toBe(false);
      expect(mockInitiateConsumeBatch.mock.calls.map(call => call[1])).toEqual([
        [expect.objectContaining({ id: 'payback' })],
        [expect.objectContaining({ id: 'remainder-tip' })]
      ]);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('worker settlement refuses token-only payback and remainder and still settles a funded order', async () => {
    const undoRealQueue = useRealClaimQueue();
    const feeContext = jest.mocked(
      jest.requireMock<typeof import('../transaction/claim-fee')>('../transaction/claim-fee').readClaimFeeContext
    );
    feeContext.mockResolvedValue({ vaultFeeAsset: 0n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
    mockBaseFee = 10000;
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    await seedPartFilledOrder();
    try {
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual([]);
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      const fundedOrder: ITransaction = {
        ...partFilledOrderRow,
        id: 'swap-funded',
        extraInputs: { ...partFilledOrderRow.extraInputs, orderId: '88', requestedFaucetId: 'native-faucet' }
      };
      await Repo.transactions.put(fundedOrder);
      mockGetMidenClient.mockImplementation(async () => ({
        ...mockClient,
        client: {
          pswap: {
            lineages: async () => [
              partFilledLineage,
              { ...partFilledLineage, orderId: () => '88', currentTipNoteId: () => 'funded-tip', state: () => 1 }
            ]
          }
        }
      }));
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        { ...fakeNote({ id: 'payback', faucetId: 'requested' }), swapAttachment: { orderId: '77', depth: 1 } },
        fakeNote({ id: 'remainder-tip', faucetId: 'offer' }),
        {
          ...fakeNote({ id: 'native-payback', faucetId: 'native-faucet', amount: '10000' }),
          swapAttachment: { orderId: '88', depth: 1 }
        }
      ]);

      await doSync();

      expect(await queuedClaimNoteIds()).toEqual(['native-payback']);
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
      const refusedOrder = await Repo.transactions.get(partFilledOrderRow.id);
      expect(refusedOrder?.extraInputs).toHaveProperty('expiryTriggeredAt');
      expect(refusedOrder?.extraInputs).not.toHaveProperty('settledAt');
      expect(refusedOrder?.extraInputs).not.toHaveProperty('reclaimedAt');
      expect(feeContext).toHaveBeenCalledWith('pk-1');
    } finally {
      feeContext.mockReset();
      feeContext.mockImplementation(jest.requireActual('../transaction/claim-fee').readClaimFeeContext);
      undoRealQueue();
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  // The order id is public, so anyone can copy a payback's attachment onto a note of their own (#2147).
  it('takes a copy of a settled payback for the ordinary payment it is, under the native claim floor', async () => {
    const undoRealQueue = useRealClaimQueue();
    const feeContext = jest.mocked(
      jest.requireMock<typeof import('../transaction/claim-fee')>('../transaction/claim-fee').readClaimFeeContext
    );
    feeContext.mockResolvedValue({ vaultFeeAsset: 0n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
    mockBaseFee = 10000;
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    await Repo.transactions.put({
      ...partFilledOrderRow,
      extraInputs: { ...partFilledOrderRow.extraInputs, requestedFaucetId: 'native-faucet' }
    });
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [{ ...partFilledLineage, state: () => 1 }] } }
    }));
    const attached = (note: ReturnType<typeof fakeNote>) => ({ ...note, swapAttachment: { orderId: '77', depth: 1 } });
    const cachedNotes = () =>
      mockStorageSet.mock.calls.filter(call => 'miden_cached_consumable_notes' in call[0]).at(-1)?.[0]
        .miden_cached_consumable_notes;
    try {
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        attached(fakeNote({ id: 'payback', faucetId: 'native-faucet', amount: '10000' }))
      ]);
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual(['payback']);
      const [claim] = await Repo.transactions.where('noteIds').equals('payback').toArray();
      expect(claim?.extraInputs).toEqual(
        expect.objectContaining({
          swapOrderTxId: 'swap-1',
          swapSettleKind: 'settle',
          swapPaybackDepths: { payback: 1 }
        })
      );
      await Repo.transactions.update(claim!.id, { status: ITransactionStatus.Completed });

      // The payback is spent, and copies of its attachment arrive: one on dust of the fee token, one on another token.
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        attached(fakeNote({ id: 'copy-dust', faucetId: 'native-faucet', amount: '1' })),
        attached(fakeNote({ id: 'copy-token', faucetId: 'worthless', amount: '1' }))
      ]);
      await doSync();

      // Neither settles: the dust is worth less than its fee, and another token is the user's to accept.
      expect(await queuedClaimNoteIds()).toEqual(['payback']);
      expect(cachedNotes()).toEqual([
        expect.objectContaining({ id: 'copy-dust', swapOrder: undefined }),
        expect.objectContaining({ id: 'copy-token', swapOrder: undefined })
      ]);

      // Beside enough of the fee token, the native auto-consume claims the copy with it, as a payment.
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        attached(fakeNote({ id: 'copy-dust', faucetId: 'native-faucet', amount: '1' })),
        fakeNote({ id: 'payment', faucetId: 'native-faucet', amount: '1000000' })
      ]);
      await doSync();

      const [autoClaim] = await Repo.transactions.where('noteIds').equals('copy-dust').toArray();
      expect([...(autoClaim?.noteIds ?? [])].sort()).toEqual(['copy-dust', 'payment']);
      expect(autoClaim?.extraInputs?.swapOrderTxId).toBeUndefined();
    } finally {
      feeContext.mockReset();
      feeContext.mockImplementation(jest.requireActual('../transaction/claim-fee').readClaimFeeContext);
      undoRealQueue();
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it("leaves a payback that falls short of its order's fill to the claim list, and a native one to the claim floor", async () => {
    const undoRealQueue = useRealClaimQueue();
    const feeContext = jest.mocked(
      jest.requireMock<typeof import('../transaction/claim-fee')>('../transaction/claim-fee').readClaimFeeContext
    );
    feeContext.mockResolvedValue({ vaultFeeAsset: 0n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
    mockBaseFee = 10000;
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    // The order asked 50 and its lineage says 25 of it were filled.
    await Repo.transactions.put({
      ...partFilledOrderRow,
      extraInputs: { ...partFilledOrderRow.extraInputs, requestedFaucetId: 'native-faucet' }
    });
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [partFilledLineage] } }
    }));
    const attached = (note: ReturnType<typeof fakeNote>) => ({ ...note, swapAttachment: { orderId: '77', depth: 1 } });
    const cachedNotes = () =>
      mockStorageSet.mock.calls.filter(call => 'miden_cached_consumable_notes' in call[0]).at(-1)?.[0]
        .miden_cached_consumable_notes;
    try {
      mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['short']);
      mockHasClients.mockReturnValue(false);
      const notify = jest.fn();
      Object.assign(globalThis.chrome, { notifications: { create: notify } });
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        attached(fakeNote({ id: 'short', faucetId: 'native-faucet', amount: '1' }))
      ]);
      await doSync();

      // It pays 1 of the 25 filled, so it is no payback to settle: it is listed and announced as a transfer to accept.
      expect(await queuedClaimNoteIds()).toEqual([]);
      expect(cachedNotes()).toEqual([expect.objectContaining({ id: 'short', swapOrder: undefined })]);
      expect(notify).toHaveBeenCalled();

      // Beside enough of the fee token, the native auto-consume claims it with that, as a payment.
      mockClient.getConsumableNoteDtos.mockResolvedValue([
        attached(fakeNote({ id: 'short', faucetId: 'native-faucet', amount: '1' })),
        fakeNote({ id: 'payment', faucetId: 'native-faucet', amount: '1000000' })
      ]);
      await doSync();

      const claims = (await Repo.transactions.toArray()).filter(row => row.type === 'consume');
      expect(claims).toHaveLength(1);
      expect([...(claims[0]?.noteIds ?? [])].sort()).toEqual(['payment', 'short']);
      expect(claims[0]?.consumeEntryPoint).toBe('auto_consume');
      expect(claims[0]?.extraInputs?.swapOrderTxId).toBeUndefined();
    } finally {
      feeContext.mockReset();
      feeContext.mockImplementation(jest.requireActual('../transaction/claim-fee').readClaimFeeContext);
      undoRealQueue();
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  // Paybacks of an order with Auto accept off are the user's to accept, and a claim by hand records no amount.
  it('keeps a later payback of an order with Auto accept off on its order, out of the native auto-consume', async () => {
    const undoRealQueue = useRealClaimQueue();
    const feeContext = jest.mocked(
      jest.requireMock<typeof import('../transaction/claim-fee')>('../transaction/claim-fee').readClaimFeeContext
    );
    feeContext.mockResolvedValue({ vaultFeeAsset: 0n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
    mockBaseFee = 10000;
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    // Two fills paid 6000000 of the 10000000 asked; the user accepted round 1 by hand.
    await Repo.transactions.put({
      ...partFilledOrderRow,
      extraInputs: {
        ...partFilledOrderRow.extraInputs,
        requestedFaucetId: 'native-faucet',
        requestedAmount: 10_000_000n,
        autoConsume: false
      }
    });
    await Repo.transactions.put({
      id: 'accepted-by-hand',
      accountId: 'pk-1',
      type: 'consume',
      status: ITransactionStatus.Completed,
      initiatedAt: 3,
      completedAt: 4,
      displayIcon: 'RECEIVE',
      noteId: 'payback-1',
      noteIds: ['payback-1'],
      consumeEntryPoint: 'claim'
    });
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: {
        pswap: {
          lineages: async () => [{ ...partFilledLineage, currentDepth: () => 2, remainingRequested: () => 4_000_000n }]
        }
      }
    }));
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      {
        ...fakeNote({ id: 'payback-2', faucetId: 'native-faucet', amount: '3000000' }),
        swapAttachment: { orderId: '77', depth: 2 }
      }
    ]);
    const cachedNotes = () =>
      mockStorageSet.mock.calls.filter(call => 'miden_cached_consumable_notes' in call[0]).at(-1)?.[0]
        .miden_cached_consumable_notes;
    try {
      await doSync();

      expect(cachedNotes()).toEqual([
        expect.objectContaining({
          id: 'payback-2',
          swapOrder: expect.objectContaining({ role: 'payback', depth: 2, autoConsume: false })
        })
      ]);
      expect(await Repo.transactions.where('noteIds').equals('payback-2').toArray()).toEqual([]);
    } finally {
      feeContext.mockReset();
      feeContext.mockImplementation(jest.requireActual('../transaction/claim-fee').readClaimFeeContext);
      undoRealQueue();
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('excludes swap tip notes from incoming-transfer notifications even when autoConsume is false', async () => {
    await Repo.transactions.put({
      ...partFilledOrderRow,
      extraInputs: { ...partFilledOrderRow.extraInputs, expiresAt: 2_000_000_000, autoConsume: false }
    });
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [partFilledLineage] } }
    }));
    mockClient.getConsumableNoteDtos.mockResolvedValue([
      fakeNote({ id: 'remainder-tip', faucetId: 'offer', standardPayment: false })
    ]);
    mockHasClients.mockReturnValue(false);
    mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['remainder-tip']);
    const notify = jest.fn();
    const notificationHost = Reflect.get(globalThis, 'chrome');
    const previousNotifications = Reflect.get(notificationHost, 'notifications');
    Reflect.set(notificationHost, 'notifications', { create: notify });
    try {
      await doSync();
      expect(notify).not.toHaveBeenCalled();

      // Even if a tip arrives classified with autoConsume: false (e.g. an uncancelled recovered tip),
      // managedAutoConsumeIds still excludes role: 'tip' from incoming-transfer notifications.
      mockSettlementSeen.classifyOverride = async () => ({
        classified: new Map([
          [
            'tip-false',
            {
              orderId: '77',
              depth: 0,
              role: 'tip',
              lineageState: 'active',
              expiresAt: 2_000_000_000,
              autoConsume: false
            }
          ]
        ]),
        zeroFillReclaims: new Map(),
        refusedRecoveredOrders: [],
        filledOrderIds: new Set()
      });
      try {
        mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
          fakeNote({ id: 'tip-false', faucetId: 'offer', standardPayment: false })
        ]);
        mockMergeAndPersistSeenNoteIds.mockResolvedValueOnce(['tip-false']);
        await doSync();
        expect(notify).not.toHaveBeenCalled();
      } finally {
        delete mockSettlementSeen.classifyOverride;
      }
    } finally {
      Reflect.set(notificationHost, 'notifications', previousNotifications);
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('clears expiryTriggeredAt via doSync from filled lineage only when no tip or open reclaim remains', async () => {
    mockGetMidenClient.mockImplementation(async () => ({
      ...mockClient,
      client: { pswap: { lineages: async () => [{ ...partFilledLineage, state: () => 1 }] } }
    }));
    const filledManualOrder: ITransaction = {
      ...partFilledOrderRow,
      extraInputs: { ...partFilledOrderRow.extraInputs, autoConsume: false, expiryTriggeredAt: 220 }
    };
    try {
      // Tip note still consumable: keep expiryTriggeredAt.
      await Repo.transactions.put(filledManualOrder);
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([
        fakeNote({ id: 'remainder-tip', faucetId: 'offer', standardPayment: false })
      ]);
      await doSync();
      expect((await Repo.transactions.get('swap-1'))?.extraInputs?.expiryTriggeredAt).toBe(220);

      // Open reclaim consume exists: keep expiryTriggeredAt.
      await Repo.transactions.put({
        id: 'reclaim-open',
        accountId: 'pk-1',
        type: 'consume',
        status: ITransactionStatus.Unconfirmed,
        initiatedAt: 5,
        displayIcon: 'RECEIVE',
        noteId: 'remainder-tip',
        noteIds: ['remainder-tip'],
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      });
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([]);
      await doSync();
      expect((await Repo.transactions.get('swap-1'))?.extraInputs?.expiryTriggeredAt).toBe(220);

      // Neither tip nor open reclaim remains: clear expiryTriggeredAt from filled lineage.
      await Repo.transactions.delete('reclaim-open');
      mockClient.getConsumableNoteDtos.mockResolvedValueOnce([]);
      await doSync();
      expect((await Repo.transactions.get('swap-1'))?.extraInputs).not.toHaveProperty('expiryTriggeredAt');

      // When Lock 2 sees no client, the early return still threads an empty filledOrderIds set.
      mockSettlementSeen.reconcile.length = 0;
      await Repo.transactions.put(filledManualOrder);
      mockGetMidenClient.mockResolvedValueOnce(mockClient).mockResolvedValueOnce(null as any);
      await doSync();
      expect(mockSettlementSeen.reconcile.at(-1)?.[7]).toEqual(new Set());
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('queues no native claim and no settlement consume while the store is not initialized', async () => {
    mockIsAutoConsumeAsync.mockResolvedValue(true);
    mockGetFaucetIdSetting.mockResolvedValue('native-faucet');
    await seedPartFilledOrder([fakeNote({ id: 'native-note', faucetId: 'native-faucet' })]);
    try {
      mockStoreUninitialized = true;
      await doSync();

      expect(mockInitiateConsumeBatch).not.toHaveBeenCalled();
      expect(mockInitiateConsume).not.toHaveBeenCalled();
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      mockStoreUninitialized = false;
      await doSync();

      // The payback, the remainder and the native batch.
      expect(mockInitiateConsumeBatch).toHaveBeenCalledTimes(3);
    } finally {
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });

  it('queues no settlement consume when the vault locks while the lap stamps the expiry, and does on a lap unlocked throughout', async () => {
    const undoRealQueue = useRealClaimQueue();
    // The stamp is the last await before the first claim, after the gate in front of the settlement let the lap through.
    let lockArmed = true;
    const lockOnStamp = (_mods: unknown, primKey: string) => {
      if (!lockArmed || primKey !== partFilledOrderRow.id) return;
      lockArmed = false;
      mockStoreLocked = true;
    };
    Repo.transactions.hook('updating', lockOnStamp);
    await seedPartFilledOrder();
    try {
      await doSync();

      expect(lockArmed).toBe(false);
      expect(await queuedClaimNoteIds()).toEqual([]);
      expect(startTransactionProcessing).not.toHaveBeenCalled();

      mockStoreLocked = false;
      await doSync();

      expect(await queuedClaimNoteIds()).toEqual(['payback', 'remainder-tip']);
      expect(startTransactionProcessing).toHaveBeenCalledTimes(1);
    } finally {
      Repo.transactions.hook('updating').unsubscribe(lockOnStamp);
      undoRealQueue();
      mockGetMidenClient.mockImplementation(async () => mockClient);
      await Repo.transactions.clear();
    }
  });
});

// The `miden-sync` alarm can call doSync before start() has loaded the override (#1482).
describe('doSync waits for the first override load', () => {
  it('dispatches no sync and reads no endpoint until the load settles, then runs the same lap', async () => {
    // The suite settles the real load at start, so the pending load is held at the module boundary.
    let settleLoad!: () => void;
    const pendingLoad = new Promise<void>(resolve => {
      settleLoad = resolve;
    });
    const endpoints = jest.requireMock('lib/miden-chain/effective-endpoints');
    const loadWait = jest.spyOn(endpoints, 'whenEndpointOverridesLoaded').mockReturnValue(pendingLoad);
    const rpcReads = jest.spyOn(endpoints, 'getEffectiveRpcUrl');
    try {
      // Isolated for a sync manager with no breaker or in-flight state from earlier tests; it shares the spied mock.
      await jest.isolateModulesAsync(async () => {
        const { doSync: isolated } = await import('./sync-manager');

        const lap = isolated();
        for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
        expect(mockClient.syncState).not.toHaveBeenCalled();
        expect(rpcReads).not.toHaveBeenCalled();

        settleLoad();
        await lap;
        expect(mockClient.syncState).toHaveBeenCalledTimes(1);
        expect(rpcReads).toHaveBeenCalled();
      });
    } finally {
      loadWait.mockRestore();
      rpcReads.mockRestore();
    }
  });
});

describe('doSync drives the resultBytes reaper', () => {
  // The extension's only periodic driver for the reaper is this one, so it must reach the reaper
  // even on the laps where it does no network work at all.
  beforeEach(() => {
    mockTrimResultBytes.mockClear();
  });

  it('runs the reaper on a normal lap', async () => {
    await doSync();

    expect(mockTrimResultBytes).toHaveBeenCalled();
  });

  it('runs the reaper even when the lap is short-circuited before any sync work', async () => {
    // doSync coalesces onto an in-flight pass and returns early; the reaper is pure local Dexie
    // maintenance and must not be gated behind that, or an extension whose node is unreachable
    // would never reclaim a byte.
    const first = doSync();
    const second = doSync();
    await Promise.all([first, second]);

    expect(mockTrimResultBytes).toHaveBeenCalledTimes(2);
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
});
