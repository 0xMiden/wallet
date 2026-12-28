import '../../../../test/jest-mocks';

import { act, renderHook } from '@testing-library/react';

import { useAllBalances } from 'lib/miden/front/balance';
import {
  METADATA_QUEUE_JOB_TIMEOUT_MS,
  TOKENS_BASE_METADATA_STORAGE_KEY,
  TOKENS_METADATA_SCHEMA_STORAGE_KEY
} from 'lib/miden/metadata/storage';
import { __resetFaucetAssetsMetadataForTest, useWalletStore } from 'lib/store';

import { BALANCE_ROWS_TIMEOUT_MS, fetchingAddresses } from './fetchBalances';

/**
 * Repro for #2518: Home keeps the balance from before a withdrawal until the app restarts.
 *
 * Capacitor sends the reply of a native call with `evaluateJavaScript`. When that fails, iOS only logs the
 * error and the JS promise never settles. These tests lose one `Preferences` reply during a balance refresh.
 * The poll, the store action, the read, the metadata write queue and the storage adapter are the real ones.
 */

const ADDRESS = 'guardian-account';
const OTHER_ADDRESS = 'other-account';
const USDCX = 'usdcx-faucet-id';
const NEW_TOKEN = 'new-faucet-id';
const OTHER_NEW_TOKEN = 'other-new-faucet-id';
const BEFORE_BURN = 6_713_681n;
const AFTER_BURN = 1_713_681n;
const POLL_MS = 5_000;
// The time the reporter saw the old balance. A correction with any reasonable time limit lands in this time.
const REPORTED_STALE_MS = 12 * 60_000;

type BridgeMethod = 'get' | 'set';

const mockStored = new Map<string, string>();
let mockLoseNextReply: BridgeMethod | null = null;
const mockLostReplies: (() => void)[] = [];

// The native side does the work each time. Only the reply to JS can be lost.
const mockReply = <T>(method: BridgeMethod, key: string, value: T): Promise<T> => {
  if (mockLoseNextReply !== method || key !== 'tokens_base_metadata') return Promise.resolve(value);
  mockLoseNextReply = null;
  return new Promise<T>(resolve => mockLostReplies.push(() => resolve(value)));
};

jest.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: ({ key }: { key: string }) => mockReply('get', key, { value: mockStored.get(key) ?? null }),
    set: ({ key, value }: { key: string; value: string }) => {
      mockStored.set(key, value);
      return mockReply('set', key, undefined);
    }
  }
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => false,
  isMobile: () => true,
  isIOS: () => true
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => 'miden-faucet-id',
  getNativeAssetMetadataSync: () => ({ symbol: 'MIDEN', decimals: 6 }),
  getSdkSyncedNativeAssetIdSync: () => 'miden-faucet-id'
}));

jest.mock('lib/miden/assets', () => ({
  getFaucetIdSetting: async () => 'miden-faucet-id'
}));

// A token with no cached record makes the refresh write its metadata.
const mockFetchChainTokenMetadata = jest.fn(async (id: string) => ({ name: id, symbol: 'NEW', decimals: 6 }));
jest.mock('lib/miden/metadata', () => ({
  ...jest.requireActual('lib/miden/metadata'),
  fetchChainTokenMetadata: (...args: unknown[]) => mockFetchChainTokenMetadata(...(args as [string])),
  fetchTokenMetadata: (...args: unknown[]) => mockFetchChainTokenMetadata(...(args as [string]))
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  getBech32AddressFromAccountId: (id: string) => id
}));

// What the SDK's own store holds. The burn changes it at once, as in the report.
let mockVault: Record<string, bigint> = {};
const mockGetAccount = jest.fn(async () => {
  const assets = Object.entries(mockVault).map(([id, amount]) => ({ faucetId: () => id, amount: () => amount }));
  return { vault: () => ({ fungibleAssets: () => assets }), nonce: () => ({ asInt: () => 1n }) };
});

// The lock is always free, so a busy lock cannot be the reason that a refresh does not land.
let mockHold: object | null = null;
const mockRunInHold = async <T>(operation: (hold: object) => Promise<T>): Promise<T> => {
  const hold = {};
  mockHold = hold;
  try {
    return await operation(hold);
  } finally {
    mockHold = null;
  }
};
jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: async () => ({ getAccount: mockGetAccount }),
  getCurrentWasmLockHold: () => mockHold,
  withWasmClientLock: <T>(operation: (hold: object) => Promise<T>) => mockRunInHold(operation),
  tryWithWasmClientLock: async <T>(operation: (hold: object) => Promise<T>) => ({
    ran: true,
    value: await mockRunInHold(operation)
  })
}));

const usdcxOf = (address: string) =>
  useWalletStore.getState().balances[address]?.find(row => row.tokenId === USDCX)?.balance;

const releaseLostReplies = () => mockLostReplies.splice(0).forEach(release => release());

const advance = (ms: number) => act(async () => jest.advanceTimersByTimeAsync(ms));

describe('a balance refresh whose native storage reply is lost (#2518)', () => {
  beforeEach(() => {
    // The queue and the promise chains need the real microtasks.
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    mockStored.clear();
    mockStored.set(TOKENS_METADATA_SCHEMA_STORAGE_KEY, '2');
    mockStored.set(
      TOKENS_BASE_METADATA_STORAGE_KEY,
      JSON.stringify({ [USDCX]: { name: 'USDCx', symbol: 'USDCX', decimals: 6 } })
    );
    mockVault = { [USDCX]: BEFORE_BURN };
    mockGetAccount.mockClear();
    useWalletStore.getState().clearBalances();
    // A record from the test before this one would stop the lookup, and thus the write, of the new token.
    __resetFaucetAssetsMetadataForTest();
    useWalletStore.setState({ assetsMetadata: {} });
  });

  afterEach(async () => {
    // The write queue belongs to the module: release the held replies so that a test cannot block the next one.
    mockLoseNextReply = null;
    releaseLostReplies();
    await advance(0);
    jest.useRealTimers();
  });

  it('control: shows the new balance after the burn when each reply arrives', async () => {
    const { unmount } = renderHook(() => useAllBalances(ADDRESS, {}));
    await advance(0);
    expect(usdcxOf(ADDRESS)).toBe(6.713681);

    mockVault = { [USDCX]: AFTER_BURN };
    await advance(3 * POLL_MS);

    expect(usdcxOf(ADDRESS)).toBe(1.713681);
    unmount();
  });

  it.each<BridgeMethod>(['get', 'set'])(
    'shows the new balance after the burn when one Preferences.%s reply was lost',
    async method => {
      const { Preferences } = jest.requireMock<typeof import('@capacitor/preferences')>('@capacitor/preferences');
      const setAssetsSpy = jest.spyOn(useWalletStore.getState(), 'setAssetsMetadata');
      const prefsSetSpy = jest.spyOn(Preferences, 'set');
      const prefsGetSpy = jest.spyOn(Preferences, 'get');
      const { unmount } = renderHook(() => useAllBalances(ADDRESS, {}));
      await advance(0);
      expect(usdcxOf(ADDRESS)).toBe(6.713681);

      // One refresh before the burn loses its reply. A new token makes that refresh write metadata.
      mockLoseNextReply = method;
      mockVault = { [USDCX]: BEFORE_BURN, [NEW_TOKEN]: 1n };
      await advance(3 * POLL_MS);
      expect(mockLostReplies).toHaveLength(1);

      mockVault = { [USDCX]: AFTER_BURN, [NEW_TOKEN]: 1n };
      // Queue timeout releases a lost 'set' reply well before BALANCE_ROWS_TIMEOUT_MS; a lost 'get' waits for it.
      const waitMs =
        method === 'set' ? METADATA_QUEUE_JOB_TIMEOUT_MS + 2 * POLL_MS : BALANCE_ROWS_TIMEOUT_MS + 2 * POLL_MS;
      expect(METADATA_QUEUE_JOB_TIMEOUT_MS + 2 * POLL_MS).toBeLessThan(BALANCE_ROWS_TIMEOUT_MS);
      await advance(waitMs);
      expect({ usdcx: usdcxOf(ADDRESS), inFlight: fetchingAddresses.has(ADDRESS) }).toEqual({
        usdcx: 1.713681,
        inFlight: false
      });

      // Capture counts right before releasing the abandoned reply: for 'get', isLive() must stop all post-timeout
      // side effects; for 'set', the write queue has already timed out and released so counts stay stable.
      const setAssetsBefore = setAssetsSpy.mock.calls.length;
      const prefsSetBefore = prefsSetSpy.mock.calls.length;
      const prefsGetBefore = prefsGetSpy.mock.calls.length;
      releaseLostReplies();
      await advance(0);
      expect(setAssetsSpy.mock.calls.length).toBe(setAssetsBefore);
      expect(prefsSetSpy.mock.calls.length).toBe(prefsSetBefore);
      expect(prefsGetSpy.mock.calls.length).toBe(prefsGetBefore);
      expect(usdcxOf(ADDRESS)).toBe(1.713681);

      // Still correct after the full 12 minutes reported in #2518.
      await advance(REPORTED_STALE_MS);
      expect(usdcxOf(ADDRESS)).toBe(1.713681);
      setAssetsSpy.mockRestore();
      prefsSetSpy.mockRestore();
      prefsGetSpy.mockRestore();
      unmount();
    }
  );

  it('reads the balance of a different account after a metadata write lost its reply', async () => {
    const first = renderHook(() => useAllBalances(ADDRESS, {}));
    await advance(0);
    mockLoseNextReply = 'set';
    mockVault = { [USDCX]: BEFORE_BURN, [NEW_TOKEN]: 1n };
    await advance(3 * POLL_MS);
    expect(mockLostReplies).toHaveLength(1);
    first.unmount();

    // This account has its own in-flight entry, and its token needs a write. Only the shared queue can stop its read.
    mockVault = { [USDCX]: BEFORE_BURN, [OTHER_NEW_TOKEN]: 1n };
    const second = renderHook(() => useAllBalances(OTHER_ADDRESS, {}));
    await advance(METADATA_QUEUE_JOB_TIMEOUT_MS + 2 * POLL_MS);

    expect(usdcxOf(OTHER_ADDRESS)).toBe(6.713681);
    second.unmount();
  });

  it('does not write token metadata that did not change on each refresh', async () => {
    const { unmount } = renderHook(() => useAllBalances(ADDRESS, {}));
    await advance(0);
    const { Preferences } = jest.requireMock<typeof import('@capacitor/preferences')>('@capacitor/preferences');
    const set = jest.spyOn(Preferences, 'set');

    await advance(60_000);

    expect(mockGetAccount.mock.calls.length).toBeGreaterThan(1);
    expect(set.mock.calls.filter(([{ key }]) => key === TOKENS_BASE_METADATA_STORAGE_KEY)).toHaveLength(0);
    set.mockRestore();
    unmount();
  });
});
