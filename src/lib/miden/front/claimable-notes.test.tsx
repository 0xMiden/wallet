/* eslint-disable import/first */

import { act, renderHook, waitFor } from '@testing-library/react';

import { pagerMotion } from 'lib/animation';
import {
  guardianSyncFuseKey,
  __resetSyncFuseStateForTests,
  isSyncFused,
  noteSyncWatchdogEviction
} from 'lib/miden/front/sync-fuse';
import * as Repo from 'lib/miden/repo';
import { WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } from 'lib/miden/sync-backoff';
import { _resetInteractionPriorityForTest, beginInteraction } from 'lib/ui/interaction-priority';

const _g = globalThis as any;
_g.__cnTest = {
  isExtension: false,
  isIOS: false,
  storage: {} as Record<string, any>,
  consumableNotes: [] as any[],
  uncompletedTxs: [] as any[],
  intercomRequest: jest.fn(),
  metadataCache: {} as Record<string, any>,
  fetchMetadata: jest.fn(async () => ({ decimals: 6, symbol: 'X', name: 'X' })),
  setTokensBaseMetadata: jest.fn(async () => undefined),
  lastFetchPromise: Promise.resolve(),
  lastFetchData: undefined as any,
  walletState: {
    extensionClaimableNotes: null as any,
    assetsMetadata: {} as Record<string, any>,
    tokenMetadataOverrides: {} as Record<string, any>,
    setExtensionClaimableNotes: jest.fn(),
    setAssetsMetadata: jest.fn()
  }
};

jest.mock('lib/platform', () => ({
  isExtension: () => (globalThis as any).__cnTest?.isExtension ?? false,
  // False on an extension page an extension reload or update orphaned.
  hasExtensionRuntime: () =>
    ((globalThis as any).__cnTest?.isExtension ?? false) && ((globalThis as any).__cnTest?.hasExtensionRuntime ?? true),
  isIOS: () => (globalThis as any).__cnTest?.isIOS ?? false
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => (globalThis as any).__cnTest.actualNativeId,
  getNativeAssetMetadataSync: () => (globalThis as any).__cnTest.nativeMetadata
}));

jest.mock('lib/store', () => {
  const fn = (selector: any) => selector((globalThis as any).__cnTest.walletState);
  (fn as any).getState = () => (globalThis as any).__cnTest.walletState;
  return {
    useWalletStore: fn,
    getIntercom: () => ({ request: (globalThis as any).__cnTest.intercomRequest }),
    // As the store's accessor over the same entries the local list reads: an entry no override made is the faucet's record.
    faucetMetadataOf: (faucetId: string) => {
      const t = (globalThis as any).__cnTest;
      return t.walletState.tokenMetadataOverrides[faucetId] === undefined ? t.metadataCache[faucetId] : undefined;
    }
  };
});

// The SWR config is where the #777 gate lives (`isPaused`), so the mock has to keep it
// rather than swallow it — a mock that only calls the fetcher makes the gate untestable.
const swrConfigSeen: any[] = [];
// One stable mutate, so a test can see whether a refresh revalidated.
let latestSwrFetcher: any = null;
let latestSwrKey: any = null;
let latestSwrConfig: any = null;
const mockSwrMutate = jest.fn(() => {
  if (!latestSwrFetcher) return Promise.resolve(undefined);
  const result = latestSwrFetcher();
  if (result instanceof Promise) {
    const p = result
      .then((data: any) => {
        (globalThis as any).__cnTest.lastFetchData = data;
        (globalThis as any).__cnTest.liveDataByKey[JSON.stringify(latestSwrKey)] = data;
        return data;
      })
      .catch((e: any) => {
        latestSwrConfig?.onError?.(e);
        return undefined;
      });
    (globalThis as any).__cnTest.lastFetchPromise = p;
    return p;
  }
  return Promise.resolve(result);
});

jest.mock('lib/swr', () => ({
  useRetryableSWR: jest.fn((_key: any, fetcher: any, config: any) => {
    swrConfigSeen.push(config);
    if (!fetcher) return { data: undefined, mutate: jest.fn(), isLoading: false, isValidating: false };
    latestSwrFetcher = fetcher;
    latestSwrKey = _key;
    latestSwrConfig = config;
    // Run the fetcher and expose its settlement promise so tests can await it.
    // On rejection, drive the onError callback like real SWR would.
    const result = fetcher();
    if (result instanceof Promise) {
      (globalThis as any).__cnTest.lastFetchPromise = result
        .then((data: any) => {
          (globalThis as any).__cnTest.lastFetchData = data;
          (globalThis as any).__cnTest.liveDataByKey[JSON.stringify(_key)] = data;
        })
        .catch((e: any) => {
          config?.onError?.(e);
        });
      // Real SWR serves `fallbackData` while the first read is in flight, and the
      // cache-first path is only observable through that — a mock that always
      // returned `undefined` here would make it untestable. Once a live read has
      // settled it wins for its own key, which is what SWR does on revalidation.
      const settled = (globalThis as any).__cnTest.liveDataByKey[JSON.stringify(_key)];
      const data = settled ?? config?.fallbackData;
      return { data, mutate: mockSwrMutate, isLoading: data === undefined, isValidating: false };
    }
    return { data: result, mutate: jest.fn(), isLoading: false, isValidating: false };
  })
}));

const mockGetMidenClient = jest.fn();
const mockRunWhenClientIdle = jest.fn();
const lockOptionsSeen: any[] = [];
// Models hold OWNERSHIP, not just pass-through. A mock that hands the callback no hold
// and no `getCurrentWasmLockHold` makes every post-await liveness guard in the code under
// test unreachable — including the per-order one inside `classifySwapOrderNotes`, which
// then reads as covered while it is not exercised at all.
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  getCurrentWasmLockHold: () => (globalThis as any).__cnTest.currentHold ?? null,
  withWasmClientLock: async (fn: (hold: object) => Promise<any>, options?: any) => {
    lockOptionsSeen.push(options);
    // One hold, picked by its label, rejects instead of running.
    const reject = (globalThis as any).__cnTest.rejectHold;
    if (reject && reject.label === options?.label) {
      (globalThis as any).__cnTest.rejectHold = undefined;
      throw reject.error;
    }
    const hold = { id: `cn-hold-${lockOptionsSeen.length}` };
    (globalThis as any).__cnTest.currentHold = hold;
    try {
      return await fn(hold);
    } finally {
      if ((globalThis as any).__cnTest.currentHold === hold) (globalThis as any).__cnTest.currentHold = null;
    }
  },
  // Records its arguments, so a test can see the step a forwarded check carries.
  assertWasmHoldCurrent: (...a: unknown[]) => (globalThis as any).__cnTest.assertWasmHoldCurrent(...a),
  runWhenClientIdle: (fn: () => Promise<any>) => mockRunWhenClientIdle(fn)
}));

// Since slice 4 (issue #260) claimable-notes reads consumable notes through the
// proxy (reduced DTOs) rather than getMidenClient().getConsumableNotes; since slice
// Swap classification reads a complete lineage snapshot through the same proxy.
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: {
    getConsumableNotes: (...a: any[]) => (globalThis as any).__cnTest.proxyGetConsumableNotes(...a),
    getPswapLineages: jest.fn(async () => [])
  }
}));

jest.mock('lib/miden/activity', () => ({
  getNoteHoldingTransactions: async (address: string) => {
    const t = (globalThis as any).__cnTest;
    if (t.uncompletedTxsError) throw new Error('dexie unavailable');
    // Captured BEFORE the gate: a parked read must resolve with what the store held when IT was
    // issued, not with whatever a later read installed. Reading after the await made a stale-read
    // test observe fresh data and pass against the very bug it was written for.
    const value = t.uncompletedTxsByAddress?.[address] ?? t.uncompletedTxs;
    if (t.uncompletedTxsGateFor === address) {
      await t.uncompletedTxsGate;
      // Lets a test wait until a parked read has actually returned, rather than asserting before it lands.
      t.onParkedReadReturn?.();
    }
    return value;
  }
}));

jest.mock('lib/miden/note-quarantine', () => ({
  getQuarantinedNoteIds: async () => (globalThis as any).__cnTest.quarantined ?? new Set()
}));

jest.mock('../assets', () => ({
  isMidenFaucet: jest.fn(async (id: string) => id === (globalThis as any).__cnTest.legacyId)
}));

jest.mock('../helpers', () => ({
  toNoteTypeString: () => 'public'
}));

jest.mock('../metadata', () => ({
  MIDEN_METADATA: { decimals: 6, symbol: 'MIDEN', name: 'Miden' }
}));

jest.mock('../sdk/helpers', () => ({
  __esModule: true,
  ...jest.requireActual('../sdk/helpers'),
  getBech32AddressFromAccountId: (x: any) => (typeof x === 'string' ? x : 'bech-stub')
}));

// Path matches the import in `claimable-notes.ts` ('./storage'). Backs the per-account
// cache-first list with a plain in-memory key-value store.
jest.mock('./storage', () => ({
  fetchFromStorage: async (key: string) => (globalThis as any).__cnTest.kv[key] ?? null,
  putToStorage: async (key: string, value: any) => {
    (globalThis as any).__cnTest.puts += 1;
    const override = (globalThis as any).__cnTest.putOverride;
    if (override) return override(key, value);
    (globalThis as any).__cnTest.kv[key] = value;
  }
}));

// Display dates are resolved after the note read; tests hand back a fixed block-to-time map.
jest.mock('lib/miden-chain/block-timestamps', () => ({
  getBlockTimestamps: (...a: any[]) => (globalThis as any).__cnTest.getBlockTimestamps(...a)
}));

// The cache is scoped by endpoint; a test switches endpoints through this value.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => (globalThis as any).__cnTest.rpcUrl,
  getEffectiveNetworkName: () => 'testnet',
  getTestNetworkNameKey: () => 'testnet'
}));

jest.mock('./assets', () => ({
  useTokensMetadata: () => ({
    allTokensBaseMetadataRef: { current: (globalThis as any).__cnTest.metadataCache },
    fetchMetadata: (id: string) => (globalThis as any).__cnTest.fetchMetadata(id),
    setTokensBaseMetadata: (batch: any) => (globalThis as any).__cnTest.setTokensBaseMetadata(batch)
  })
}));

import { excludeAutoManagedNotes, selectAutoConsumeBatch } from './auto-managed-notes';
import { __resetClaimableNotesCacheForTests, ClaimableNoteWithMetadata, useClaimableNotes } from './claimable-notes';
import { requestNotesRefresh } from './note-refresh';
import { midenClientProxy } from '../back/miden-client-proxy';
import { ITransactionStatus } from '../db/types';

// A test can leave a fetch in flight (RTL unmounts the hook, the promise chain keeps
// going). Such a straggler still writes the module-level last-known-list cache, so it
// has to settle BEFORE the next test's reset — otherwise it lands in the next test and
// serves it the previous one's list.
afterEach(async () => {
  await new Promise(resolve => setTimeout(resolve, 0));
});

beforeEach(() => {
  _g.__cnTest.rejectHold = undefined;
  _g.__cnTest.kv = {};
  _g.__cnTest.puts = 0;
  _g.__cnTest.putOverride = undefined;
  _g.__cnTest.liveDataByKey = {};
  _g.__cnTest.rpcUrl = 'https://rpc-a.example';
  _g.__cnTest.getBlockTimestamps = jest.fn(async () => new Map());
  __resetClaimableNotesCacheForTests();
  _g.__cnTest.isExtension = false;
  _g.__cnTest.isIOS = false;
  _g.__cnTest.hasExtensionRuntime = true;
  _g.__cnTest.storage = {};
  _g.__cnTest.consumableNotes = [];
  _g.__cnTest.uncompletedTxs = [];
  _g.__cnTest.quarantined = new Set();
  _g.__cnTest.walletState.extensionClaimableNotes = null;
  _g.__cnTest.walletState.extensionClaimingNoteIds = new Set();
  _g.__cnTest.walletState.assetsMetadata = {};
  _g.__cnTest.walletState.tokenMetadataOverrides = {};
  _g.__cnTest.intercomRequest.mockReset().mockResolvedValue(undefined);
  _g.__cnTest.actualNativeId = 'miden-faucet';
  _g.__cnTest.legacyId = 'miden-faucet';
  _g.__cnTest.nativeMetadata = { symbol: 'MIDEN', decimals: 6 };
  _g.__cnTest.metadataCache = {};
  _g.__cnTest.fetchMetadata = jest.fn(async () => ({ decimals: 6, symbol: 'X', name: 'X' }));
  _g.__cnTest.setTokensBaseMetadata = jest.fn(async () => undefined);
  _g.__cnTest.lastFetchPromise = Promise.resolve();
  _g.__cnTest.lastFetchData = undefined;
  mockRunWhenClientIdle.mockReset();
  mockGetMidenClient.mockReset().mockResolvedValue({});
  // Default proxy read: return the fixture DTO list; individual tests override.
  _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => _g.__cnTest.consumableNotes);
  _g.__cnTest.assertWasmHoldCurrent = jest.fn();
});

describe('useClaimableNotes (extension mode)', () => {
  beforeEach(() => {
    _g.__cnTest.isExtension = true;
    _g.__cnTest.uncompletedTxsError = false;
    _g.__cnTest.uncompletedTxsGate = undefined;
    _g.__cnTest.uncompletedTxsGateFor = undefined;
    _g.__cnTest.uncompletedTxsByAddress = undefined;
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: jest.fn((key: string, cb: any) => {
            cb({ [key]: (globalThis as any).__cnTest.storage[key] });
          })
        }
      }
    };
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('returns isLoading when no notes have been received yet', () => {
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.isLoading).toBe(true);
  });

  it('gates a note that has a live consume row, and points at that row', async () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    _g.__cnTest.uncompletedTxs = [{ id: 'tx-9', type: 'consume', noteIds: ['n1'] }];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    await waitFor(() => expect(result.current.data?.[0]?.isBeingClaimed).toBe(true));
    expect(result.current.data?.[0]?.claimingTxId).toBe('tx-9');
  });

  it('gates a note whose claim is held while the node decides, and points at that row (#1081)', async () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    // Status 4 is Unconfirmed: the note-holding read returns it while the reconciler still judges it.
    _g.__cnTest.uncompletedTxs = [{ id: 'tx-held', type: 'consume', status: 4, noteIds: ['n1'] }];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    await waitFor(() => expect(result.current.data?.[0]?.isBeingClaimed).toBe(true));
    expect(result.current.data?.[0]?.claimingTxId).toBe('tx-held');
  });

  it('gates a native note a live dApp transaction will consume, so auto-consume leaves it out', async () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'carried',
        faucetId: 'miden-faucet',
        amountBaseUnits: '100000000',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'MIDEN', name: 'Miden' }
      }
    ];
    _g.__cnTest.uncompletedTxs = [{ id: 'tx-dapp', type: 'execute', status: 0, heldNoteIds: ['carried'] }];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    await waitFor(() => expect(result.current.data?.[0]?.claimingTxId).toBe('tx-dapp'));
    expect(selectAutoConsumeBatch(result.current.data ?? [], 'miden-faucet', null)).toEqual([]);
  });

  it('keeps the previous gate when the consume-row read fails', async () => {
    // Better a stale gate for one tick than a Claim button that reappears under a live
    // consume: a failed read must not be read as "nothing is being claimed".
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    _g.__cnTest.uncompletedTxsError = true;

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(result.current.data?.[0]?.isBeingClaimed).toBe(false);
    _g.__cnTest.uncompletedTxsError = false;
  });

  it('drops a consume-row read that resolves after the account changed', async () => {
    // The read is async and runs from both the poll and `mutate`, so one started before an account
    // switch can land after it. Ungated it installs the PREVIOUS account's claim gate over the new
    // account's notes -- the note reads as claimed by a transaction that is not its own.
    let release: () => void = () => {};
    _g.__cnTest.uncompletedTxsGate = new Promise<void>(res => {
      release = res;
    });
    // Park ONLY the old account's read. Gating both would let the new account's read resolve last
    // and clear the map on its own, which is what made an earlier version of this test vacuous.
    _g.__cnTest.uncompletedTxsGateFor = 'pk-old';
    const parkedReturned = new Promise<void>(res => {
      _g.__cnTest.onParkedReadReturn = res;
    });
    // The new account has a live consume of its own. Unguarded, the stale read replaces the map that consume installed,
    // and the render-time generation check then shows no claim at all, which asserting "not claimed" cannot tell apart
    // from the guard working.
    _g.__cnTest.uncompletedTxsByAddress = {
      'pk-old': [{ id: 'tx-old', type: 'consume', noteIds: ['n1'] }],
      'pk-new': [{ id: 'tx-new', type: 'consume', noteIds: ['n1'] }]
    };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];

    const { result, rerender } = renderHook(({ pk }: { pk: string }) => useClaimableNotes(pk), {
      initialProps: { pk: 'pk-old' }
    });

    // Switch accounts while the first read is still parked; the new account's own claim shows first.
    rerender({ pk: 'pk-new' });
    await waitFor(() => expect(result.current.data?.[0]?.claimingTxId).toBe('tx-new'));

    // Then let the stale read land, and wait until it has before asserting it changed nothing.
    await act(async () => {
      release();
      await parkedReturned;
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(result.current.data?.[0]?.claimingTxId).toBe('tx-new');
  });

  it('drops a stale read across an A -> B -> A switch, which an address comparison cannot', async () => {
    // The ABA case. Comparing the resolving read's address against the current one passes here,
    // because the address IS 'pk-a' again by the time the first read lands -- so that guard would
    // install the FIRST A's rows over the second A's. Only a generation distinguishes them.
    let release: () => void = () => {};
    _g.__cnTest.uncompletedTxsGate = new Promise<void>(res => {
      release = res;
    });
    _g.__cnTest.uncompletedTxsGateFor = 'pk-a';
    const parkedReturned = new Promise<void>(res => {
      _g.__cnTest.onParkedReadReturn = res;
    });
    _g.__cnTest.uncompletedTxsByAddress = {
      'pk-a': [{ id: 'tx-stale', type: 'consume', noteIds: ['n1'] }],
      'pk-b': []
    };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];

    const { result, rerender } = renderHook(({ pk }: { pk: string }) => useClaimableNotes(pk), {
      initialProps: { pk: 'pk-a' }
    });

    // The first A's read has already captured [tx-stale] and is parked. From here on the store holds the second A's own
    // live consume, tx-a2, so the parked read landing unguarded would replace that map with a stale one, which the
    // render-time generation check then shows as no claim at all.
    _g.__cnTest.uncompletedTxsGateFor = 'never';
    _g.__cnTest.uncompletedTxsByAddress['pk-a'] = [{ id: 'tx-a2', type: 'consume', noteIds: ['n1'] }];

    // A -> B -> A: the parked read belongs to the FIRST A.
    rerender({ pk: 'pk-b' });
    rerender({ pk: 'pk-a' });
    await waitFor(() => expect(result.current.data?.[0]?.claimingTxId).toBe('tx-a2'));

    await act(async () => {
      release();
      await parkedReturned;
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(result.current.data?.[0]?.claimingTxId).toBe('tx-a2');
  });

  it("does not show the previous account's installed claim map while the new account's read fails", async () => {
    // The generation guard drops stale completions, but a map that already landed is not a completion: untagged, it stayed
    // applied after a switch, and a failed read deliberately keeps the last map, so the new account showed the old
    // account's claim until its own read succeeded.
    _g.__cnTest.uncompletedTxsByAddress = {
      'pk-old': [{ id: 'tx-old', type: 'consume', noteIds: ['n1'] }],
      'pk-new': []
    };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];

    const { result, rerender } = renderHook(({ pk }: { pk: string }) => useClaimableNotes(pk), {
      initialProps: { pk: 'pk-old' }
    });
    // Positive control: the old account's map is installed before the switch.
    await waitFor(() => expect(result.current.data?.[0]?.isBeingClaimed).toBe(true));

    _g.__cnTest.uncompletedTxsError = true;
    rerender({ pk: 'pk-new' });

    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(result.current.data?.[0]?.isBeingClaimed).toBe(false);
  });

  it('re-reads the consume rows when mutate is called, without waiting for the next poll', async () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    _g.__cnTest.uncompletedTxs = [];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(result.current.data?.[0]?.isBeingClaimed).toBe(false);

    // A consume is queued after the last poll. `mutate` must surface it, or a caller that
    // refreshes right after claiming still sees the note as claimable for a whole poll period.
    _g.__cnTest.uncompletedTxs = [{ id: 'tx-9', type: 'consume', noteIds: ['n1'] }];
    await act(async () => {
      await result.current.mutate();
    });

    await waitFor(() => expect(result.current.data?.[0]?.isBeingClaimed).toBe(true));
  });

  it('un-gates a note once no consume row is in flight for it', async () => {
    // A row leaving Queued/GeneratingTransaction is reported by omission from
    // `getNoteHoldingTransactions` -- and that includes a consume that FAILED and holds nothing. The broadcast
    // gate this replaced had no path back from a failure: the note stays consumable, so the
    // note-gone clear never fired and the Claim button did not return.
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    _g.__cnTest.uncompletedTxs = [];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(result.current.data?.[0]?.isBeingClaimed).toBe(false);
    expect(result.current.data?.[0]?.claimingTxId).toBeUndefined();
  });

  it('maps notes from the wallet store when present', () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
      }
    ];
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data).toHaveLength(1);
    expect(result.current.data?.[0]?.id).toBe('n1');
  });

  it('keeps whether a synced note carries more assets than the one it shows', () => {
    const synced = (id: string, carriesMoreAssets?: boolean) => ({
      id,
      faucetId: 'f1',
      amountBaseUnits: '100',
      senderAddress: 's1',
      noteType: 'public',
      standardPayment: true,
      metadata: { decimals: 6, symbol: 'TOK', name: 'Token' },
      carriesMoreAssets
    });
    _g.__cnTest.walletState.extensionClaimableNotes = [synced('a', true), synced('b')];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    expect(result.current.data?.map(note => [note.id, note.carriesMoreAssets])).toEqual([
      ['a', true],
      ['b', undefined]
    ]);
  });

  it('keeps whether a synced note is a standard payment, which the rotation gate claims by (#805)', () => {
    const synced = (id: string, standardPayment?: boolean) => ({
      id,
      faucetId: 'f1',
      amountBaseUnits: '100',
      senderAddress: 's1',
      noteType: 'public',
      metadata: { decimals: 6, symbol: 'TOK', name: 'Token' },
      standardPayment
    });
    const ownPayback = {
      ...synced('own-payback', false),
      swapOrder: { orderId: '9', depth: 1, role: 'payback', lineageState: 'active', expiresAt: 220, autoConsume: false }
    };
    _g.__cnTest.walletState.extensionClaimableNotes = [synced('a', true), ownPayback];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    expect(result.current.data?.map(note => [note.id, note.standardPayment])).toEqual([
      ['a', true],
      ['own-payback', false]
    ]);
  });

  it("drops another trader's PSWAP order from a service worker list stored before the rule (#2118)", () => {
    const synced = (id: string, standardPayment?: boolean) => ({
      id,
      faucetId: 'f1',
      amountBaseUnits: '100',
      senderAddress: 's1',
      noteType: 'public',
      metadata: { decimals: 6, symbol: 'TOK', name: 'Token' },
      standardPayment
    });
    _g.__cnTest.walletState.extensionClaimableNotes = [
      synced('payment', true),
      synced('foreign-order', false),
      synced('unflagged')
    ];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));

    expect(result.current.data?.map(note => note.id)).toEqual(['payment']);
  });

  it('publishes the extension list in the fixed order, however the service worker stored it', () => {
    const metadata = { decimals: 6, symbol: 'TOK', name: 'Token' };
    const note = (id: string, receivedAt?: number) => ({
      id,
      faucetId: 'f1',
      amountBaseUnits: '100',
      senderAddress: 's1',
      noteType: 'public',
      standardPayment: true,
      receivedAt,
      metadata
    });
    _g.__cnTest.walletState.extensionClaimableNotes = [
      note('b', 10),
      note('a', 10),
      note('old', 5),
      note('newest', 20)
    ];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data?.map((n: any) => n.id)).toEqual(['newest', 'a', 'b', 'old']);

    _g.__cnTest.walletState.extensionClaimableNotes = [
      note('old', 5),
      note('a', 10),
      note('newest', 20),
      note('b', 10)
    ];
    rerender();
    expect(result.current.data?.map((n: any) => n.id)).toEqual(['newest', 'a', 'b', 'old']);
  });

  it('hides swap-managed notes while leaving unrelated notes visible', () => {
    const metadata = { decimals: 6, symbol: 'TOK', name: 'Token' };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'swap-tip',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata,
        swapOrder: {
          orderId: '77',
          depth: 2,
          role: 'tip',
          lineageState: 'active',
          expiresAt: 220,
          autoConsume: true
        }
      },
      {
        id: 'manual-swap-tip',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: false,
        metadata,
        swapOrder: {
          orderId: '78',
          depth: 0,
          role: 'tip',
          lineageState: 'active',
          expiresAt: 220,
          autoConsume: false
        }
      },
      {
        id: 'manual-swap-payback',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata,
        swapOrder: {
          orderId: '78',
          depth: 1,
          role: 'payback',
          lineageState: 'active',
          expiresAt: 220,
          autoConsume: false
        }
      },
      {
        id: 'ordinary-same-token-and-amount',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        metadata
      }
    ];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data?.map(note => note.id)).toEqual([
      'manual-swap-payback',
      'ordinary-same-token-and-amount'
    ]);
  });

  it('keeps held peer swap paybacks listed with metadata so Pending Activity can show the wait status (#2665)', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const metadata = { name: 'Token', symbol: 'TOK', decimals: 6 };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'held-peer-payback',
        faucetId: 'f1',
        amountBaseUnits: '250',
        senderAddress: 's1',
        noteType: 'public',
        standardPayment: true,
        peerSwapPayback: true,
        receivedAt: nowSec - 30,
        metadata
      }
    ];

    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([
      expect.objectContaining({
        id: 'held-peer-payback',
        peerSwapPayback: true,
        receivedAt: nowSec - 30
      })
    ]);
  });

  it('mutate triggers a SyncRequest via intercom', async () => {
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await result.current.mutate();
    expect(_g.__cnTest.intercomRequest).toHaveBeenCalled();
  });

  it('skips when enabled is false', () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [{ id: 'n1', faucetId: 'f' }];
    const { result } = renderHook(() => useClaimableNotes('pk-1', false));
    expect(result.current.data).toBeUndefined();
  });

  it('uses asset metadata fallback when note has none', () => {
    _g.__cnTest.walletState.assetsMetadata = {
      f1: { decimals: 6, symbol: 'A', name: 'A' }
    };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's',
        noteType: 'public',
        standardPayment: true
      }
    ];
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data?.[0]?.metadata?.symbol).toBe('A');
  });

  it("shows the user's override over the faucet metadata a note carries", () => {
    _g.__cnTest.walletState.tokenMetadataOverrides = { f1: { name: 'Mine', symbol: 'MN', decimals: 2 } };
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's',
        noteType: 'public',
        standardPayment: true,
        // The faucet could not be read, so its scale is unknown and the user's decimals apply.
        metadata: { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true }
      }
    ];
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data?.[0]?.metadata).toMatchObject({ name: 'Mine', symbol: 'MN', decimals: 2 });
  });

  it('filters notes that have neither metadata in the note nor in assets', () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'unknown',
        amountBaseUnits: '100',
        senderAddress: 's',
        noteType: 'public',
        standardPayment: true
      }
    ];
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([]);
  });

  it('falls back to "unknown" type when a note has no noteType', () => {
    _g.__cnTest.walletState.extensionClaimableNotes = [
      {
        id: 'n1',
        faucetId: 'f1',
        amountBaseUnits: '100',
        senderAddress: 's',
        standardPayment: true,
        metadata: { decimals: 6, symbol: 'TOK', name: 'Token' }
        // noteType intentionally omitted -> nullish coalescing fallback
      }
    ];
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.data?.[0]?.type).toBe('unknown');
  });

  describe('on a page an extension reload or update orphaned', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('stops reading extension storage once the runtime is gone', async () => {
      renderHook(() => useClaimableNotes('A'));
      const get = _g.chrome.storage.local.get as jest.Mock;
      const reads = get.mock.calls.length;
      expect(reads).toBeGreaterThan(0);

      _g.__cnTest.hasExtensionRuntime = false;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(9_000);
      });
      expect(get).toHaveBeenCalledTimes(reads);
    });

    it('never reads extension storage when it mounts after the runtime is gone', () => {
      _g.__cnTest.hasExtensionRuntime = false;
      const get = jest.fn(() => {
        throw new Error('Extension context invalidated.');
      });
      _g.chrome.storage.local.get = get;

      expect(() => renderHook(() => useClaimableNotes('A'))).not.toThrow();
      expect(get).not.toHaveBeenCalled();
    });
  });

  it('serves cached notes only for the matching account (account-scoped poll)', () => {
    _g.__cnTest.storage['miden_sync_data'] = {
      notes: [{ id: 'nX', faucetId: 'f1', amountBaseUnits: '5', senderAddress: 's', noteType: 'public' }],
      vaultAssets: [],
      accountPublicKey: 'A'
    };
    const setSpy = _g.__cnTest.walletState.setExtensionClaimableNotes as jest.Mock;

    // Account B must NOT receive account A's cached notes.
    setSpy.mockClear();
    renderHook(() => useClaimableNotes('B'));
    expect(setSpy).toHaveBeenLastCalledWith([]);

    // Account A receives its own notes.
    setSpy.mockClear();
    renderHook(() => useClaimableNotes('A'));
    expect(setSpy).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'nX' })]);
  });

  describe('isFallback: live sync vs the snapshot an earlier session left', () => {
    const syncFor = (accountPublicKey: string, syncedAt?: number) => ({
      notes: [],
      vaultAssets: [],
      accountPublicKey,
      ...(syncedAt === undefined ? {} : { syncedAt })
    });

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('treats the persisted snapshot as a fallback until a sync written after mount lands', async () => {
      // Written by a previous popup session, before this one opened.
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      const { result } = renderHook(() => useClaimableNotes('A'));
      expect(result.current.isFallback).toBe(true);

      // The service worker finishes a sync for this account after the visit began.
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() + 1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(false);
    });

    it('treats a snapshot with no stamp as a fallback, as written before the stamp existed', async () => {
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A');
      const { result } = renderHook(() => useClaimableNotes('A'));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(true);
    });

    it('does not count a fresh sync written for another account', async () => {
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      const { result } = renderHook(() => useClaimableNotes('A'));
      _g.__cnTest.storage['miden_sync_data'] = syncFor('B', Date.now() + 1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(true);
    });

    it('re-gates on every visit, so A -> B -> A cannot reuse the first visit', async () => {
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      const { result, rerender } = renderHook(({ address }) => useClaimableNotes(address), {
        initialProps: { address: 'A' }
      });
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() + 1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(false);

      rerender({ address: 'B' });
      // Back to A with only the OLD write in storage: nothing new since this visit.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      rerender({ address: 'A' });
      expect(result.current.isFallback).toBe(true);
    });

    it('does not count a write with no stamp as live', async () => {
      // A restarted service worker whose first sync failed has no successful sync to stamp.
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      const { result } = renderHook(() => useClaimableNotes('A'));
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(true);
    });

    it('takes its baseline from the first read that succeeds', async () => {
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      let failNextRead = true;
      _g.chrome.runtime = {};
      _g.chrome.storage.local.get = jest.fn((key: string, cb: (result: unknown) => void) => {
        if (failNextRead) {
          failNextRead = false;
          _g.chrome.runtime.lastError = { message: 'storage unavailable' };
          cb(undefined);
          delete _g.chrome.runtime.lastError;
          return;
        }
        cb({ [key]: _g.__cnTest.storage[key] });
      });
      const { result } = renderHook(() => useClaimableNotes('A'));

      // The old snapshot, read for the first time: still what an earlier session left.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(true);

      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() + 1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.isFallback).toBe(false);
    });

    it('does not read a snapshot stamped ahead of the popup clock as live', async () => {
      // A wall clock stepped back since the service worker wrote this: its stamp is in
      // the popup's future, but nothing has been written since the visit began.
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() + 60_000);
      const { result } = renderHook(() => useClaimableNotes('A'));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(9_000);
      });
      expect(result.current.isFallback).toBe(true);
    });

    it('ignores a storage read that lands after its visit ended', () => {
      // Hold every read, so the first A visit's read is still outstanding after A -> B -> A.
      const pending: Array<() => void> = [];
      _g.chrome.storage.local.get = jest.fn((key: string, cb: (result: unknown) => void) => {
        pending.push(() => cb({ [key]: _g.__cnTest.storage[key] }));
      });
      const setSpy = _g.__cnTest.walletState.setExtensionClaimableNotes as jest.Mock;
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() - 60_000);
      const { result, rerender } = renderHook(({ address }) => useClaimableNotes(address), {
        initialProps: { address: 'A' }
      });
      const firstVisitRead = pending.shift()!;
      rerender({ address: 'B' });
      rerender({ address: 'A' });
      act(() => pending.splice(0).forEach(read => read()));
      setSpy.mockClear();

      // The first visit's read lands last, carrying a sync written after that visit began.
      _g.__cnTest.storage['miden_sync_data'] = syncFor('A', Date.now() + 1);
      act(() => firstVisitRead());

      expect(result.current.isFallback).toBe(true);
      expect(setSpy).not.toHaveBeenCalled();
    });
  });

  it('stays loading (does not overwrite) when no sync data has been cached yet', () => {
    const setSpy = _g.__cnTest.walletState.setExtensionClaimableNotes as jest.Mock;
    setSpy.mockClear();
    renderHook(() => useClaimableNotes('A'));
    // No miden_sync_data present → poll must not push an (empty) result that
    // would flip isLoading off prematurely.
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('does nothing when chrome.storage.local is unavailable', () => {
    (globalThis as any).chrome = {};
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    // No crash; store never populated, so still loading.
    expect(result.current.isLoading).toBe(true);
  });
});

describe('useClaimableNotes (local mode — mobile/desktop)', () => {
  beforeEach(() => {
    _g.__cnTest.isExtension = false;
  });

  // DTO fixtures (issue #260, slice 4): the proxy returns reduced ConsumableNoteDtos,
  // so bech32 encoding is already applied — faucetId/senderAccountId are final values.
  function makeMockNote({
    id = 'note-1',
    faucetId = 'miden-faucet',
    amount = '100',
    senderId = 'sender-1',
    noteType = 0
  }: {
    id?: string;
    faucetId?: string;
    amount?: string;
    senderId?: string;
    noteType?: number;
  } = {}): any {
    return {
      noteId: id,
      nullifier: `null-${id}`,
      noteType,
      senderAccountId: senderId,
      state: 2,
      assets: [{ faucetId, amount }],
      swapAttachment: null,
      standardPayment: true
    };
  }

  it('dates notes on the endpoint they were read from, even if the wallet moves during the read', async () => {
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => {
      _g.__cnTest.rpcUrl = 'https://rpc-b.example';
      return [{ ...makeMockNote({ id: 'dated' }), blockNum: 42 }];
    });
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.getBlockTimestamps).toHaveBeenCalledWith([42], 'https://rpc-a.example');
  });

  it('fetches notes from the WASM client and parses them', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'local-1' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalled();
    });
  });

  it('handles a note with no fungible assets by skipping it', async () => {
    const badNote = { ...makeMockNote({ id: 'empty', senderId: 's' }), assets: [] };
    _g.__cnTest.consumableNotes = [badNote, makeMockNote({ id: 'good' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalled();
    });
  });

  it('skips a partial note whose noteId is null', async () => {
    const partialNote = { ...makeMockNote({ id: 'partial' }), noteId: null };
    _g.__cnTest.consumableNotes = [partialNote, makeMockNote({ id: 'full-note' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalled();
    });
  });

  it('excludes quarantined notes (simulation dry-run imports) from the result', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'quarantined-note' }), makeMockNote({ id: 'visible-note' })];
    _g.__cnTest.quarantined = new Set(['quarantined-note']);
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData.map((n: any) => n.id)).toEqual(['visible-note']);
  });

  it('never shows a carried note unheld when a dApp confirm lands between the quarantine and holding reads', async () => {
    // The confirm queues the dApp transaction holding the note, then releases its quarantine. Whichever of the two
    // reads runs first sees the state before it and the other the state after.
    let confirmed = false;
    const readThenConfirm = <T,>(before: T, after: T) => ({
      configurable: true,
      get: () => {
        const value = confirmed ? after : before;
        confirmed = true;
        return value;
      }
    });
    const holder = { id: 'tx-dapp', type: 'execute', status: 0, heldNoteIds: ['carried'] };
    Object.defineProperty(_g.__cnTest, 'quarantined', readThenConfirm(new Set(['carried']), new Set()));
    Object.defineProperty(_g.__cnTest, 'uncompletedTxs', readThenConfirm([], [holder]));
    try {
      _g.__cnTest.consumableNotes = [makeMockNote({ id: 'carried', amount: '100000000' })];
      renderHook(() => useClaimableNotes('pk-1'));
      await _g.__cnTest.lastFetchPromise;
      const notes: ClaimableNoteWithMetadata[] = _g.__cnTest.lastFetchData;
      const carried = notes.find(note => note.id === 'carried');
      expect(carried === undefined || carried.isBeingClaimed).toBe(true);
      expect(selectAutoConsumeBatch(notes, 'miden-faucet', null)).toEqual([]);
    } finally {
      Object.defineProperty(_g.__cnTest, 'quarantined', { value: new Set(), writable: true, configurable: true });
      Object.defineProperty(_g.__cnTest, 'uncompletedTxs', { value: [], writable: true, configurable: true });
    }
  });

  // Order 77 asks 50 of `requestedFaucetId`, and its lineage at round `depth` says `filled` of it were filled.
  const readOrder = async (requestedFaucetId: string, depth: number, filled: number) => {
    await Repo.transactions.put({
      id: 'swap-1',
      accountId: 'pk-1',
      type: 'swap',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      completedAt: 2,
      displayIcon: 'SWAP',
      faucetId: 'offer',
      amount: 50n,
      extraInputs: { requestedFaucetId, requestedAmount: 50n, orderId: '77', expiresAt: 220 }
    });
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip',
        currentDepth: depth,
        state: 0,
        remainingOffered: '20',
        remainingRequested: String(50 - filled)
      }
    ]);
  };
  const payback = (id: string, faucetId: string, depth: number, amount: string) => ({
    ...makeMockNote({ id, faucetId, amount }),
    swapAttachment: { orderId: '77', depth }
  });
  const readList = async (): Promise<ClaimableNoteWithMetadata[]> => {
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    return _g.__cnTest.lastFetchData;
  };
  const forgetOrder = async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([]);
    await Repo.transactions.clear();
  };

  it("lists a payback short of its order's fill to accept by hand, which the native auto-consume leaves", async () => {
    await readOrder('miden-faucet', 1, 30);
    _g.__cnTest.consumableNotes = [payback('payback-1', 'miden-faucet', 1, '10'), makeMockNote({ id: 'payment' })];
    try {
      const notes = await readList();

      // It keeps its order, so no auto-consumer takes it: the native one claims only the payment.
      expect(selectAutoConsumeBatch(notes, 'miden-faucet', 0).map(note => note.id)).toEqual(['payment']);
      expect(excludeAutoManagedNotes(notes, 'miden-faucet', true, 0)?.map(note => note.id)).toEqual(['payback-1']);
      expect(notes.find(note => note.id === 'payback-1')?.swapOrder).toEqual(
        expect.objectContaining({ role: 'payback', autoConsume: true, coverageShort: true })
      );
    } finally {
      await forgetOrder();
    }
  });

  it("leaves a payback that covers its order's fill out of the list, for settlement to claim", async () => {
    await readOrder('miden-faucet', 1, 10);
    _g.__cnTest.consumableNotes = [payback('payback-1', 'miden-faucet', 1, '10'), makeMockNote({ id: 'payment' })];
    try {
      expect((await readList()).map(note => note.id)).toEqual(['payment']);
    } finally {
      await forgetOrder();
    }
  });

  // The notes and the lineages come from two holds, so a sync between them can show a fill whose payback the note read
  // missed. The earlier payback is listed for that poll, still on its order; settlement, reading both in one hold,
  // claims it on its own read.
  it('lists an earlier payback, still on its order, when the lineage shows a fill its note read missed', async () => {
    await readOrder('requested', 2, 30);
    // Known metadata, which the list needs to show a note.
    _g.__cnTest.metadataCache = { requested: { decimals: 6, symbol: 'REQ', name: 'Requested' } };
    _g.__cnTest.consumableNotes = [payback('payback-1', 'requested', 1, '10'), makeMockNote({ id: 'payment' })];
    try {
      const notes = await readList();

      expect(notes.map(note => note.id).sort()).toEqual(['payback-1', 'payment']);
      expect(notes.find(note => note.id === 'payback-1')?.swapOrder).toEqual(
        expect.objectContaining({ orderId: '77', role: 'payback', depth: 1, coverageShort: true })
      );
    } finally {
      await forgetOrder();
    }
  });

  it('hides tip notes of an Auto accept off order while listing its paybacks on the live read', async () => {
    await Repo.transactions.put({
      id: 'swap-manual',
      accountId: 'pk-1',
      type: 'swap',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      completedAt: 2,
      displayIcon: 'SWAP',
      faucetId: 'offer',
      amount: 50n,
      extraInputs: {
        requestedFaucetId: 'miden-faucet',
        requestedAmount: 50n,
        orderId: '77',
        expiresAt: 220,
        autoConsume: false
      }
    });
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip',
        currentDepth: 1,
        state: 0,
        remainingOffered: '20',
        remainingRequested: '20'
      }
    ]);
    _g.__cnTest.metadataCache = { offer: { decimals: 6, symbol: 'OFF', name: 'Offer' } };
    _g.__cnTest.consumableNotes = [
      { ...makeMockNote({ id: 'tip', faucetId: 'offer' }), standardPayment: false },
      payback('payback-1', 'miden-faucet', 1, '30'),
      makeMockNote({ id: 'payment' })
    ];
    try {
      const notes = await readList();

      expect(notes.map(note => note.id).sort()).toEqual(['payback-1', 'payment']);
      expect(notes.find(note => note.id === 'payback-1')?.swapOrder).toEqual(
        expect.objectContaining({ role: 'payback', autoConsume: false })
      );
    } finally {
      await forgetOrder();
    }
  });

  it('uses the in-progress consume transactions to mark notes as being claimed', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'note-being-claimed' })];
    _g.__cnTest.uncompletedTxs = [{ type: 'consume', noteId: 'note-being-claimed' }];
    renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalled();
    });
  });

  it('attaches cached metadata for a non-miden faucet present in the cache', async () => {
    _g.__cnTest.metadataCache = { 'other-faucet': { decimals: 8, symbol: 'OTH', name: 'Other' } };
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'cached-note', faucetId: 'other-faucet' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([
      expect.objectContaining({ id: 'cached-note', faucetId: 'other-faucet' })
    ]);
    // Non-miden faucet that is already cached must NOT be queued for prefetch.
    expect(mockRunWhenClientIdle).not.toHaveBeenCalled();
  });

  it('discovers an uncached foreign legacy display faucet while retaining actual native metadata', async () => {
    _g.__cnTest.actualNativeId = 'actual-A';
    _g.__cnTest.legacyId = 'legacy-B';
    _g.__cnTest.nativeMetadata = { symbol: 'USDCX', decimals: 6 };
    _g.__cnTest.consumableNotes = [
      makeMockNote({ id: 'actual-note', faucetId: 'actual-A', amount: '1000000' }),
      makeMockNote({ id: 'legacy-note', faucetId: 'legacy-B', amount: '125' })
    ];
    const legacyMetadata = { symbol: 'LEGACY', name: 'Legacy', decimals: 2 };
    _g.__cnTest.fetchMetadata.mockResolvedValue(legacyMetadata);
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([
      expect.objectContaining({
        id: 'actual-note',
        metadata: expect.objectContaining({ symbol: 'USDCX', decimals: 6 })
      })
    ]);
    await waitFor(() => expect(mockRunWhenClientIdle).toHaveBeenCalledTimes(1));
    await mockRunWhenClientIdle.mock.calls[0]![0]();
    expect(_g.__cnTest.fetchMetadata).toHaveBeenCalledTimes(1);
    expect(_g.__cnTest.fetchMetadata).toHaveBeenCalledWith('legacy-B');
    expect(_g.__cnTest.setTokensBaseMetadata).toHaveBeenCalledWith({ 'legacy-B': legacyMetadata });
  });

  it.each([false, true])(
    'uses actual native note metadata under a divergent legacy selector, cached=%s',
    async cached => {
      _g.__cnTest.actualNativeId = 'actual-A';
      _g.__cnTest.legacyId = 'legacy-B';
      _g.__cnTest.nativeMetadata = { symbol: 'USDCX', decimals: 6 };
      if (cached) _g.__cnTest.metadataCache['actual-A'] = { symbol: 'MIDEN', name: 'Miden', decimals: 8 };
      _g.__cnTest.consumableNotes = [makeMockNote({ id: 'actual-note', faucetId: 'actual-A', amount: '1000000' })];
      renderHook(() => useClaimableNotes('pk-1'));
      await _g.__cnTest.lastFetchPromise;
      expect(_g.__cnTest.lastFetchData).toEqual([
        expect.objectContaining({
          id: 'actual-note',
          metadata: expect.objectContaining({ symbol: 'USDCX', decimals: 6 })
        })
      ]);
      expect(mockRunWhenClientIdle).not.toHaveBeenCalled();
    }
  );

  it('preserves known foreign legacy note metadata without discovery', async () => {
    _g.__cnTest.actualNativeId = 'actual-A';
    _g.__cnTest.legacyId = 'legacy-B';
    _g.__cnTest.nativeMetadata = { symbol: 'USDCX', decimals: 6 };
    const legacyMetadata = { symbol: 'LEGACY', name: 'Legacy', decimals: 2 };
    _g.__cnTest.metadataCache['legacy-B'] = legacyMetadata;
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'legacy-note', faucetId: 'legacy-B', amount: '125' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([
      expect.objectContaining({ id: 'legacy-note', metadata: legacyMetadata })
    ]);
    expect(mockRunWhenClientIdle).not.toHaveBeenCalled();
  });

  it('fetches the metadata of a faucet whose store entry only an override made', async () => {
    const override = { name: 'Mine', symbol: 'MN', decimals: 3 };
    // What the store holds for a faucet with no record: the placeholder with the override on top.
    _g.__cnTest.metadataCache = {
      'overridden-faucet': { name: 'Mine', symbol: 'MN', decimals: 3, scaleIsUnknown: false, scaleFromOverride: true }
    };
    _g.__cnTest.walletState.tokenMetadataOverrides = { 'overridden-faucet': override };
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'overridden-note', faucetId: 'overridden-faucet' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    await waitFor(() => expect(mockRunWhenClientIdle).toHaveBeenCalledTimes(1));
    await mockRunWhenClientIdle.mock.calls[0]![0]();
    expect(_g.__cnTest.fetchMetadata).toHaveBeenCalledWith('overridden-faucet');
    expect(_g.__cnTest.setTokensBaseMetadata).toHaveBeenCalledWith({
      'overridden-faucet': { decimals: 6, symbol: 'X', name: 'X' }
    });
  });

  it('queues a background fetch for an unknown faucet and persists the fetched metadata', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'unknown-note', faucetId: 'unknown-faucet' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    await waitFor(() => expect(mockRunWhenClientIdle).toHaveBeenCalledTimes(1));
    // Run the scheduled idle callback to exercise the prefetch + persist path.
    const idleCb = mockRunWhenClientIdle.mock.calls[0]![0];
    await idleCb();
    expect(_g.__cnTest.fetchMetadata).toHaveBeenCalledWith('unknown-faucet');
    expect(_g.__cnTest.setTokensBaseMetadata).toHaveBeenCalledWith({
      'unknown-faucet': { decimals: 6, symbol: 'X', name: 'X' }
    });
  });

  it('swallows a metadata fetch error in the background prefetch and skips persisting', async () => {
    _g.__cnTest.fetchMetadata = jest.fn(async () => {
      throw new Error('rpc down');
    });
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'unknown-note', faucetId: 'unknown-faucet' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    await waitFor(() => expect(mockRunWhenClientIdle).toHaveBeenCalledTimes(1));
    const idleCb = mockRunWhenClientIdle.mock.calls[0]![0];
    await idleCb();
    expect(_g.__cnTest.fetchMetadata).toHaveBeenCalledWith('unknown-faucet');
    // Nothing fetched successfully → persist must be skipped.
    expect(_g.__cnTest.setTokensBaseMetadata).not.toHaveBeenCalled();
  });

  it('records a debug error and rethrows when getConsumableNotes throws', async () => {
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => {
      throw new Error('client exploded');
    });
    renderHook(() => useClaimableNotes('pk-1'));
    // The fetch rejects → onError fires (covered by the SWR mock).
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalled();
  });

  it('forwards the reader check that parked into its own read label', async () => {
    let forwarded: ((step?: string) => void) | undefined;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async (...called: unknown[]) => {
      forwarded = called[1] as (step?: string) => void;
      return [];
    });
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(forwarded).toBeDefined();
    forwarded?.('after the reader build');
    expect(_g.__cnTest.assertWasmHoldCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.stringMatching(/^cn-hold-/) }),
      'inside the claimable-notes read',
      'after the reader build'
    );
  });

  it('bounds and labels BOTH of its WASM holds, not just the note read (#777)', async () => {
    // Two holds per lap on the same 5s cadence: the DTO read and the swap-lineage
    // classification that follows it. Flag-OFF both are inline WASM that rebuild the
    // client when the slot is empty — which after any eviction it is — so leaving the
    // second on the 5-minute backstop reopened the same 300s park the first no longer
    // takes, one hold further down the same function.
    lockOptionsSeen.length = 0;
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;

    expect(lockOptionsSeen).toEqual([
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'claimable-notes' },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'claimable-notes-swap-lineage' }
    ]);
  });

  it('pauses its poll while its own fuse is lit, keeping the last note list on screen', async () => {
    // Bounding capped each park at 120s; only the fuse stops a 5s poll re-entering that
    // park — and leaking the client it poisoned — every other lap, indefinitely, on a
    // wallet the user is not even touching. `isPaused` rather than an early return so the
    // notes already displayed stay displayed: returning [] would read as "they're gone".
    __resetSyncFuseStateForTests();
    swrConfigSeen.length = 0;
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    const isPaused = swrConfigSeen[0].isPaused;

    expect(isPaused()).toBe(false);
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');
    expect(isPaused()).toBe(true);

    // Keyed per probe: a fuse lit on some OTHER probe must not silence this poll, which
    // is the aliasing that made one shared counter useless.
    __resetSyncFuseStateForTests();
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++)
      noteSyncWatchdogEviction(guardianSyncFuseKey('0xother', 'https://guardian.test'));
    expect(isPaused()).toBe(false);
    __resetSyncFuseStateForTests();
  });

  it('feeds its own evictions to the fuse and clears them on a completed read', async () => {
    __resetSyncFuseStateForTests();
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
      _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog');
      });
      renderHook(() => useClaimableNotes('pk-1'));
      await _g.__cnTest.lastFetchPromise;
    }
    expect(isSyncFused('claimable-notes')).toBe(true);

    // An ordinary failure is not proof of a parked call, so it must not light the fuse.
    __resetSyncFuseStateForTests();
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS + 1; i++) {
      _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => {
        throw new Error('rpc down');
      });
      renderHook(() => useClaimableNotes('pk-1'));
      await _g.__cnTest.lastFetchPromise;
    }
    expect(isSyncFused('claimable-notes')).toBe(false);

    // And a read that completes withdraws the evidence outright.
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => []);
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(isSyncFused('claimable-notes')).toBe(false);
    __resetSyncFuseStateForTests();
  });

  // A trap in either hold abandons the probe without learning anything about the node.
  it.each(['claimable-notes', 'claimable-notes-swap-lineage'])(
    'books a realm-error eviction of the %s hold as abandoned, never erasing eviction evidence',
    async label => {
      __resetSyncFuseStateForTests();
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) noteSyncWatchdogEviction('claimable-notes');
      _g.__cnTest.rejectHold = { label, error: new WasmClientPoisonedError('realm-error') };

      renderHook(() => useClaimableNotes('pk-1'));
      await _g.__cnTest.lastFetchPromise;
      noteSyncWatchdogEviction('claimable-notes');

      expect(lockOptionsSeen.map(options => options?.label)).toContain(label);
      expect(isSyncFused('claimable-notes')).toBe(true);
      __resetSyncFuseStateForTests();
    }
  );

  it('exposes debugInfo only on iOS', () => {
    _g.__cnTest.isIOS = true;
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.debugInfo).toBeDefined();
    expect(result.current.debugInfo?.lastFetchTime).toBeDefined();
  });

  it('returns undefined debugInfo when not on iOS', () => {
    _g.__cnTest.isIOS = false;
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    expect(result.current.debugInfo).toBeUndefined();
  });

  it('skips a note whose first fungible asset is falsy', async () => {
    // A DTO whose assets[0] is falsy -> hits `if (!firstAsset)` in parseNotes.
    const noteWithFalsyAsset = { ...makeMockNote({ id: 'falsy-asset', senderId: 's' }), assets: [null] };
    _g.__cnTest.consumableNotes = [noteWithFalsyAsset];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([]);
  });

  it('parses a note with no metadata using empty sender and unknown type', async () => {
    // Metadata-less DTO: noteType/senderAccountId undefined (reducer output).
    const noMetaNote = {
      noteId: 'no-meta',
      nullifier: null,
      noteType: undefined,
      senderAccountId: undefined,
      state: 0,
      assets: [{ faucetId: 'miden-faucet', amount: '42' }],
      swapAttachment: null,
      standardPayment: true
    };
    _g.__cnTest.consumableNotes = [noMetaNote];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([
      expect.objectContaining({ id: 'no-meta', senderAddress: '', type: 'unknown' })
    ]);
  });

  // -------------------- Cache-first list --------------------

  const CACHE_KEY = 'claimable_notes:v1:https://rpc-a.example|testnet:pk-1';

  function makeCachedNote(id: string, receivedAt?: number): any {
    return {
      id,
      faucetId: 'miden-faucet',
      amount: '100',
      senderAddress: 'sender-1',
      isBeingClaimed: false,
      type: 'public',
      standardPayment: true,
      receivedAt,
      metadata: { decimals: 6, symbol: 'MIDEN', name: 'Miden' }
    };
  }

  /** A live read that never settles, so only the cached list can be observed. */
  function neverSettlingRead() {
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(() => new Promise(() => {}));
  }

  it('serves the persisted list on the first render, before the live read lands', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('cached-1', 20), makeCachedNote('cached-2', 10)];
    neverSettlingRead();
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['cached-1', 'cached-2']);
    });
  });

  it('drops a cached entry that is no payment to the account and no note of its own swap order (#2118)', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [
      makeCachedNote('pay'),
      { ...makeCachedNote('foreign'), standardPayment: false },
      { ...makeCachedNote('legacy'), standardPayment: undefined }
    ];
    neverSettlingRead();
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['pay']);
    });
  });

  it('keeps a cached manual payback while dropping a cached swap tip note', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [
      {
        ...makeCachedNote('tip'),
        standardPayment: false,
        swapOrder: { orderId: '7', depth: 1, role: 'tip', lineageState: 'active', expiresAt: 220, autoConsume: false }
      },
      {
        ...makeCachedNote('payback'),
        standardPayment: true,
        swapOrder: {
          orderId: '7',
          depth: 1,
          role: 'payback',
          lineageState: 'active',
          expiresAt: 220,
          autoConsume: false
        }
      }
    ];
    neverSettlingRead();
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['payback']);
    });
  });

  it('marks cached entries fromCache so every claim gate drops them, and live entries not at all', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('cached-1')];
    let resolveRead!: (notes: any[]) => void;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data).toHaveLength(1);
    });
    expect(result.current.data?.every((n: any) => n.fromCache === true)).toBe(true);

    // The live read carries no flag, so the same gates admit it.
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'live-1' })];
    resolveRead(_g.__cnTest.consumableNotes);
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData.map((n: any) => [n.id, n.fromCache])).toEqual([['live-1', undefined]]);
  });

  it('reports the persisted list as a fallback until a live read replaces it', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('cached-1')];
    let resolveRead!: (notes: any[]) => void;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['cached-1']);
    });
    expect(result.current.isFallback).toBe(true);

    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'live-1' })];
    resolveRead(_g.__cnTest.consumableNotes);
    await _g.__cnTest.lastFetchPromise;
    rerender();
    expect(result.current.data?.map((n: any) => n.id)).toEqual(['live-1']);
    expect(result.current.isFallback).toBe(false);
  });

  it('keeps whether a note is a standard payment in the list and in the cache (#805)', async () => {
    _g.__cnTest.consumableNotes = [{ ...makeMockNote({ id: 'standard' }), standardPayment: true }];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();

    const flags = (notes: Array<{ id: string; standardPayment?: boolean }> | undefined) =>
      Object.fromEntries((notes ?? []).map(note => [note.id, note.standardPayment]));
    expect(flags(result.current.data)).toEqual({ standard: true });
    await waitFor(() => expect(flags(_g.__cnTest.kv[CACHE_KEY])).toEqual({ standard: true }));
  });

  it('drops a note that is neither a payment to this account nor of its own swap order, from the list and the cache (#2118)', async () => {
    // Another trader's public PSWAP order on a tracked pair tag, and a note whose script could not be read.
    _g.__cnTest.consumableNotes = [
      makeMockNote({ id: 'payment' }),
      { ...makeMockNote({ id: 'foreign-order' }), standardPayment: false },
      { ...makeMockNote({ id: 'unflagged' }), standardPayment: undefined }
    ];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();

    const ids = (notes: Array<{ id: string }> | undefined) => (notes ?? []).map(note => note.id);
    expect(ids(result.current.data)).toEqual(['payment']);
    await waitFor(() => expect(ids(_g.__cnTest.kv[CACHE_KEY])).toEqual(['payment']));
  });

  it('keeps a held peer swap payback listed with peerSwapPayback and receivedAt so Pending Activity can show its wait (#2665)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    _g.__cnTest.getBlockTimestamps = jest.fn(
      async () =>
        new Map([
          [10, nowSec - 30],
          [11, nowSec - 3600]
        ])
    );
    // This device holds no order 901, so each payback of it is a peer's.
    const peerPayback = (id: string, blockNum?: number) => ({
      ...makeMockNote({ id }),
      swapAttachment: { orderId: '901', depth: 1 },
      blockNum
    });
    _g.__cnTest.consumableNotes = [
      makeMockNote({ id: 'payment' }),
      peerPayback('fresh-payback', 10),
      peerPayback('old-payback', 11),
      // No receive time is known, so the note is shown without a wait: a failed block-time read never holds a note.
      peerPayback('undated-payback')
    ];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();

    const ids = (result.current.data ?? []).map(note => note.id).sort();
    expect(ids).toEqual(['fresh-payback', 'old-payback', 'payment', 'undated-payback']);
    expect(result.current.data?.find(note => note.id === 'fresh-payback')).toMatchObject({
      peerSwapPayback: true,
      receivedAt: nowSec - 30
    });
    expect(result.current.data?.find(note => note.id === 'old-payback')).toMatchObject({ peerSwapPayback: true });
    expect(result.current.data?.find(note => note.id === 'payment')?.peerSwapPayback).toBeUndefined();
  });

  it('live single-asset notes preserve explicit asset knowledge', async () => {
    // The claim fee gate fails open on such a note: one of the hidden assets may pay the fee.
    _g.__cnTest.consumableNotes = [
      {
        ...makeMockNote({ id: 'multi' }),
        assets: [
          { faucetId: 'miden-faucet', amount: '100' },
          { faucetId: 'token-faucet', amount: '5' }
        ]
      },
      makeMockNote({ id: 'single' })
    ];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();

    const flags = Object.fromEntries((result.current.data ?? []).map(note => [note.id, note.carriesMoreAssets]));
    expect(flags).toEqual({ multi: true, single: false });
    expect(result.current.data?.find(note => note.id === 'single')).toMatchObject({ carriesMoreAssets: false });
    expect(result.current.data?.find(note => note.id === 'multi')).toMatchObject({ carriesMoreAssets: true });
  });

  it('replaces the cached list with the live result and rewrites the cache', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('stale-1')];
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'live-1' })];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    expect(result.current.data?.map((n: any) => n.id)).toEqual(['live-1']);
    // The cache now holds the live list, stored as plain JSON with no cache flag.
    expect(_g.__cnTest.kv[CACHE_KEY].map((n: any) => n.id)).toEqual(['live-1']);
    expect(_g.__cnTest.kv[CACHE_KEY][0].fromCache).toBeUndefined();
  });

  it('never serves one account cached notes belonging to another', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('cached-1')];
    neverSettlingRead();
    const { result, rerender } = renderHook(({ address }) => useClaimableNotes(address), {
      initialProps: { address: 'pk-1' }
    });
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['cached-1']);
    });
    // The fallback state still holds pk-1's list during the render that switches accounts.
    rerender({ address: 'pk-2' });
    expect(result.current.data).toBeUndefined();
    await Promise.resolve();
    expect(result.current.data).toBeUndefined();
  });

  it('keeps the cached list per endpoint, so a switch neither serves nor overwrites the previous chain list', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('chain-a')];
    neverSettlingRead();
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['chain-a']);
    });

    let resolveChainB!: (notes: any[]) => void;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(
      () =>
        new Promise(resolve => {
          resolveChainB = resolve;
        })
    );
    _g.__cnTest.rpcUrl = 'https://rpc-b.example';
    rerender();
    expect(result.current.data).toBeUndefined();
    await Promise.resolve();
    expect(result.current.data).toBeUndefined();

    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'chain-b' })];
    resolveChainB(_g.__cnTest.consumableNotes);
    await _g.__cnTest.lastFetchPromise;
    rerender();
    const chainBKey = 'claimable_notes:v1:https://rpc-b.example|testnet:pk-1';
    await waitFor(() => expect(_g.__cnTest.kv[chainBKey]?.map((n: any) => n.id)).toEqual(['chain-b']));
    expect(_g.__cnTest.kv[CACHE_KEY].map((n: any) => n.id)).toEqual(['chain-a']);
  });

  it('does not serve the previous endpoint live list while the new endpoint is read', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'chain-a' })];
    const { result, rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    expect(result.current.data?.map((n: any) => n.id)).toEqual(['chain-a']);

    _g.__cnTest.rpcUrl = 'https://rpc-b.example';
    neverSettlingRead();
    rerender();
    expect(result.current.data).toBeUndefined();
  });

  it('publishes at most 300 cached notes, newest first, however many were stored', async () => {
    _g.__cnTest.kv[CACHE_KEY] = Array.from({ length: 305 }, (_, index) => makeCachedNote(`cached-${index}`, index + 1));
    neverSettlingRead();
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => expect(result.current.data).toHaveLength(300));
    expect(result.current.data?.[0]?.id).toBe('cached-304');
  });

  it('drops persisted entries whose fields would throw or misorder while rendering', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [
      makeCachedNote('valid', 20),
      { ...makeCachedNote('bad-amount'), amount: 'not-a-number' },
      { ...makeCachedNote('string-decimals'), metadata: { decimals: '6', symbol: 'X', name: 'X' } },
      { ...makeCachedNote('fractional-decimals'), metadata: { decimals: 1.5, symbol: 'X', name: 'X' } },
      { ...makeCachedNote('negative-decimals'), metadata: { decimals: -1, symbol: 'X', name: 'X' } },
      { ...makeCachedNote('numeric-name'), metadata: { decimals: 6, symbol: 'X', name: 7 } },
      { ...makeCachedNote('huge-decimals'), metadata: { decimals: 1_000_000_000, symbol: 'X', name: 'X' } },
      { ...makeCachedNote('string-received-at'), receivedAt: 'yesterday' },
      { ...makeCachedNote('string-recallable-at'), recallableAtMs: 'soon' }
    ];
    neverSettlingRead();
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['valid']);
    });
  });

  it('overwrites the cache with an empty list when the published live read finds no notes', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('stale-1')];
    _g.__cnTest.consumableNotes = [];
    const { rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    await waitFor(() => expect(_g.__cnTest.kv[CACHE_KEY]).toEqual([]));
  });

  it('leaves the cache alone for a live read the hook has not published', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [makeCachedNote('stale-1')];
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'live-1' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.kv[CACHE_KEY].map((n: any) => n.id)).toEqual(['stale-1']);
    expect(_g.__cnTest.puts).toBe(0);
  });

  it('writes the published list once, however many refreshes return it unchanged', async () => {
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'live-1' })];
    const { rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    await waitFor(() => expect(_g.__cnTest.puts).toBe(1));

    await _g.__cnTest.lastFetchPromise;
    rerender();
    await _g.__cnTest.lastFetchPromise;
    rerender();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(_g.__cnTest.puts).toBe(1);
  });

  it('keeps a newer write marker when an older write fails, so an equal list is not written again', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let failFirstWrite: (error: Error) => void = () => {};
    _g.__cnTest.putOverride = (key: string, value: any) => {
      if (_g.__cnTest.puts === 1) {
        return new Promise<void>((_resolve, reject) => {
          failFirstWrite = reject;
        });
      }
      _g.__cnTest.kv[key] = value;
      return Promise.resolve();
    };
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'first' })];
    const { rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    await waitFor(() => expect(_g.__cnTest.puts).toBe(1));
    await _g.__cnTest.lastFetchPromise;
    await Promise.resolve();
    await Promise.resolve();

    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'second' })];
    rerender();
    await _g.__cnTest.lastFetchPromise;
    await Promise.resolve();
    await Promise.resolve();
    rerender();
    await waitFor(() => expect(_g.__cnTest.puts).toBe(2));

    failFirstWrite(new Error('Storage unavailable'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await _g.__cnTest.lastFetchPromise;
    await Promise.resolve();
    await Promise.resolve();
    rerender();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(_g.__cnTest.puts).toBe(2);
    expect(_g.__cnTest.kv[CACHE_KEY].map((n: any) => n.id)).toEqual(['second']);
    warn.mockRestore();
  });

  it('keeps only the first 300 notes of the published order in the cache', async () => {
    _g.__cnTest.consumableNotes = Array.from({ length: 305 }, (_, index) =>
      makeMockNote({ id: `note-${String(index).padStart(3, '0')}` })
    );
    const { rerender } = renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    rerender();
    await waitFor(() => expect(_g.__cnTest.kv[CACHE_KEY]).toHaveLength(300));
    const ids = _g.__cnTest.kv[CACHE_KEY].map((n: any) => n.id);
    expect([ids[0], ids[299]]).toEqual(['note-000', 'note-299']);
  });

  it('orders both the cached and the live list by receivedAt, then by note id', async () => {
    _g.__cnTest.kv[CACHE_KEY] = [
      makeCachedNote('b-note', 10),
      makeCachedNote('newest', 30),
      makeCachedNote('a-note', 10)
    ];
    let resolveRead!: (notes: any[]) => void;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(
      () =>
        new Promise(resolve => {
          resolveRead = resolve;
        })
    );
    const { result } = renderHook(() => useClaimableNotes('pk-1'));
    await waitFor(() => {
      expect(result.current.data?.map((n: any) => n.id)).toEqual(['newest', 'a-note', 'b-note']);
    });

    // Same order out of the live read, whatever order the client returned them in. Dates come from
    // each note's block once the read is done; a block with no known time leaves its note undated.
    _g.__cnTest.consumableNotes = [
      { ...makeMockNote({ id: 'b-note' }), blockNum: 1 },
      { ...makeMockNote({ id: 'undated' }), blockNum: 3 },
      { ...makeMockNote({ id: 'a-note' }), blockNum: 1 },
      { ...makeMockNote({ id: 'newest' }), blockNum: 2 }
    ];
    _g.__cnTest.getBlockTimestamps = jest.fn(
      async () =>
        new Map([
          [1, 10],
          [2, 30]
        ])
    );
    resolveRead(_g.__cnTest.consumableNotes);
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.getBlockTimestamps).toHaveBeenCalledWith([1, 3, 1, 2], 'https://rpc-a.example');
    expect(_g.__cnTest.lastFetchData.map((n: any) => [n.id, n.receivedAt])).toEqual([
      ['newest', 30],
      ['a-note', 10],
      ['b-note', 10],
      ['undated', undefined]
    ]);
  });

  it('tolerates a null metadata cache ref', async () => {
    _g.__cnTest.metadataCache = null;
    _g.__cnTest.consumableNotes = [makeMockNote({ id: 'null-cache-note' })];
    renderHook(() => useClaimableNotes('pk-1'));
    await _g.__cnTest.lastFetchPromise;
    expect(_g.__cnTest.lastFetchData).toEqual([expect.objectContaining({ id: 'null-cache-note' })]);
  });
});

describe('useClaimableNotes note refresh while the pager moves', () => {
  const mutate = () => mockSwrMutate;
  const setup = async () => {
    jest.useFakeTimers();
    _resetInteractionPriorityForTest();
    _g.__cnTest.isExtension = false;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => []);
    const view = renderHook(() => useClaimableNotes('pk-1'));
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
    });
    mutate().mockClear();
    _g.__cnTest.proxyGetConsumableNotes.mockClear();
    return view;
  };

  afterEach(() => {
    _resetInteractionPriorityForTest();
    jest.useRealTimers();
  });

  it('revalidates at once when idle', async () => {
    await setup();
    await act(async () => {
      requestNotesRefresh();
      await _g.__cnTest.lastFetchPromise;
    });
    expect(mutate()).toHaveBeenCalledTimes(1);
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);
  });

  it('holds the revalidation while an interaction is active, then runs it once the interaction ends', async () => {
    await setup();
    const end = beginInteraction();
    await act(async () => {
      requestNotesRefresh();
      jest.advanceTimersByTime(1000);
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();

    await act(async () => {
      end();
      jest.advanceTimersByTime(50);
    });
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);
  });

  it('revalidates at the cap when the interaction never ends', async () => {
    await setup();
    beginInteraction();
    await act(async () => {
      requestNotesRefresh();
      jest.advanceTimersByTime(1400);
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);
  });

  it('coalesces refreshes that arrive during one wait into a single revalidation', async () => {
    await setup();
    const end = beginInteraction();
    await act(async () => {
      requestNotesRefresh();
      requestNotesRefresh();
      requestNotesRefresh();
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();
    await act(async () => {
      end();
      jest.advanceTimersByTime(50);
    });
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);

    await act(async () => {
      requestNotesRefresh();
      await _g.__cnTest.lastFetchPromise;
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(2);
  });

  it('does not revalidate a deferred refresh after unmount', async () => {
    const { unmount } = await setup();
    const end = beginInteraction();
    await act(async () => {
      requestNotesRefresh();
    });
    unmount();
    await act(async () => {
      end();
      jest.advanceTimersByTime(50);
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();
  });

  it('holds a read, the 5s poll included, until the pager gesture ends', async () => {
    jest.useFakeTimers();
    _resetInteractionPriorityForTest();
    _g.__cnTest.isExtension = false;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => []);
    const end = beginInteraction();
    renderHook(() => useClaimableNotes('pk-1'));
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();

    await act(async () => {
      end();
      jest.advanceTimersByTime(50);
    });
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);
  });

  it('runs a held read at the cap while the gesture continues', async () => {
    jest.useFakeTimers();
    _resetInteractionPriorityForTest();
    _g.__cnTest.isExtension = false;
    _g.__cnTest.proxyGetConsumableNotes = jest.fn(async () => []);
    beginInteraction();
    renderHook(() => useClaimableNotes('pk-1'));
    await act(async () => {
      jest.advanceTimersByTime(pagerMotion.interactionDeferCapMs - 100);
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    await act(async () => {
      await _g.__cnTest.lastFetchPromise;
    });
    expect(_g.__cnTest.proxyGetConsumableNotes).toHaveBeenCalledTimes(1);
  });
});
