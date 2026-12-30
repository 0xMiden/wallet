import '../../../../test/jest-mocks';

import React, { useEffect } from 'react';

import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET } from 'lib/epoch/testing/bridge-config';
import { CONNECTIVITY_STATE_KEY, type ConnectivityStateSnapshot } from 'lib/miden/activity/connectivity-state';
import { getNativeAssetIdSync, getNativeAssetMetadataSync } from 'lib/miden-chain/native-asset';
import { isExtension } from 'lib/platform';
import { WalletMessageType, WalletStatus } from 'lib/shared/types';
import { getIntercom, useWalletStore } from 'lib/store';
import { fetchingAddresses } from 'lib/store/utils/fetchBalances';
import { _resetInteractionPriorityForTest, beginInteraction } from 'lib/ui/interaction-priority';

import { useAllBalances, getAllBalanceSWRKey, type TokenBalanceData } from './balance';
import { fetchFromStorage, onStorageChanged } from './storage';
import { __resetSyncFuseStateForTests, noteSyncParked } from './sync-fuse';

// webextension-polyfill auto-mock causes isExtension() to return true in tests.
// Override to return false so balance hooks use the WASM polling path.
// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/miden/swap/bridge-price-allowlist');
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => false)
}));
jest.mock('./storage', () => {
  const actual = jest.requireActual('./storage');
  return {
    ...actual,
    fetchFromStorage: jest.fn(),
    onStorageChanged: jest.fn(() => Object.assign(() => {}, { attached: Promise.resolve(true) }))
  };
});

// Tests assume the native asset ID is already known — simulates the post-
// discovery steady state. Without this, buildDefaultZeroBalance() returns [].
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: jest.fn(() => 'miden-faucet-id'),
  // Read by the swap-token registry the placeholder row is priced through.
  getNativeAssetMetadataSync: jest.fn(() => null),
  getSdkSyncedNativeAssetIdSync: jest.fn(() => null),
  getNativeAssetId: jest.fn(async () => 'miden-faucet-id'),
  primeNativeAssetId: jest.fn(),
  onNativeAssetChanged: jest.fn(() => () => {}),
  resetNativeAssetCache: jest.fn(async () => {})
}));

// Track concurrent calls to detect WASM client abuse
let concurrentCalls = 0;
let maxConcurrentCalls = 0;

// Mock fetchBalances to track concurrent calls
jest.mock('lib/store/utils/fetchBalances', () => ({
  fetchBalances: jest.fn(async () => {
    concurrentCalls++;
    maxConcurrentCalls = Math.max(maxConcurrentCalls, concurrentCalls);
    // Simulate async delay
    await new Promise(resolve => setTimeout(resolve, 50));
    concurrentCalls--;
    return [];
  }),
  fetchingAddresses: new Set<string>()
}));

// The in-flight guard is module state shared by every suite here; a read a test leaves pending would
// otherwise hold its address into the next test.
beforeEach(() => {
  fetchingAddresses.clear();
  useWalletStore.setState({ balanceReadFailed: {}, balanceRefreshFailed: {}, balanceReadInFlight: {} });
});

describe('useAllBalances infinite loop protection', () => {
  let consoleErrorSpy: jest.SpyInstance;
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

  beforeEach(() => {
    // Reset store state before each test
    useWalletStore.setState({
      balances: {},
      balancesLoading: {},
      balancesLastFetched: {},
      assetsMetadata: {}
    });
    // Reset concurrent call tracking
    concurrentCalls = 0;
    maxConcurrentCalls = 0;
    jest.clearAllMocks();
  });

  afterEach(() => {
    // Cleanup React root to prevent cross-test pollution
    if (testRoot) {
      testRoot.unmount();
      testRoot = null;
    }
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  it('useAllBalances should not cause infinite re-renders', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    let renderCount = 0;
    const MAX_RENDERS = 10;

    const BalanceConsumer = () => {
      const { data } = useAllBalances('test-address-1', {});

      useEffect(() => {
        renderCount++;
        if (renderCount > MAX_RENDERS) {
          throw new Error(`Infinite loop detected: useAllBalances caused ${renderCount} renders`);
        }
      });

      return <div data-balance-count={data.length} />;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    // Allow a few renders for initial mount and effects, but not too many
    expect(renderCount).toBeLessThan(MAX_RENDERS);
  });

  it('useAllBalances should return empty array when no balances exist without crashing', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    let finalData: any = null;

    const BalanceConsumer = () => {
      const { data } = useAllBalances('test-address-2', {});
      finalData = data;
      return <div data-length={data.length} />;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    // Wait for effects to settle
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // Should return an empty array, not undefined or null
    expect(Array.isArray(finalData)).toBe(true);
    expect(finalData.length).toBe(0);
  });

  it('useAllBalances should not re-render infinitely when tokenMetadatas changes', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    let renderCount = 0;
    const MAX_RENDERS = 15;

    // Component that passes new tokenMetadatas object on each render
    const BalanceConsumerWithChangingMetadata = () => {
      // This creates a new object reference each render - the old bug would cause infinite loop
      const tokenMetadatas = { token1: { name: 'Test', symbol: 'TST', decimals: 18 } };
      const { data } = useAllBalances('test-address-3', tokenMetadatas);

      useEffect(() => {
        renderCount++;
        if (renderCount > MAX_RENDERS) {
          throw new Error(`Infinite loop detected: ${renderCount} renders with changing tokenMetadatas`);
        }
      });

      return <div data-balance-count={data.length} />;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumerWithChangingMetadata />);
    });

    // Wait for effects to settle
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
    });

    expect(renderCount).toBeLessThan(MAX_RENDERS);
  });

  it('useAllBalances should stabilize after store updates', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    let renderCount = 0;

    const BalanceConsumer = () => {
      const { data } = useAllBalances('test-address-4', {});
      renderCount++;
      return <div data-balance-count={data.length} />;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    const initialCount = renderCount;

    // Simulate store update with balances
    await act(async () => {
      useWalletStore.setState({
        balances: {
          'test-address-4': [
            {
              tokenId: 't1',
              tokenSlug: 'test',
              metadata: { name: 'Test', symbol: 'T', decimals: 18 },
              balance: 100,
              fiatPrice: 1,
              change24h: 0
            }
          ]
        }
      });
    });

    // Should have rendered a few more times, but not infinitely
    expect(renderCount - initialCount).toBeLessThan(5);
  });

  it('multiple components should not trigger concurrent fetches for same address', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);

    // Multiple components using useAllBalances with the same address
    const BalanceConsumer1 = () => {
      const { data } = useAllBalances('same-address-5', {});
      return <div data-id="1" data-count={data.length} />;
    };

    const BalanceConsumer2 = () => {
      const { data } = useAllBalances('same-address-5', {});
      return <div data-id="2" data-count={data.length} />;
    };

    const BalanceConsumer3 = () => {
      const { data } = useAllBalances('same-address-5', {});
      return <div data-id="3" data-count={data.length} />;
    };

    await act(async () => {
      testRoot!.render(
        <>
          <BalanceConsumer1 />
          <BalanceConsumer2 />
          <BalanceConsumer3 />
        </>
      );
    });

    // Wait for fetches to complete
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
    });

    // Should never have more than 1 concurrent call for the same address
    // This prevents "recursive use of an object" errors in WASM client
    expect(maxConcurrentCalls).toBeLessThanOrEqual(1);
  });

  it('keeps prior balances when fetchBalances returns null (WASM-busy skip)', async () => {
    const fetchBalancesMock = jest.requireMock('lib/store/utils/fetchBalances').fetchBalances as jest.Mock;
    fetchBalancesMock.mockClear();
    // The read was skipped mid-fetch (lock became busy) — fetchBalances resolves null.
    fetchBalancesMock.mockResolvedValueOnce(null);

    // Seed a prior balance; it must survive the skipped refresh.
    useWalletStore.setState({
      balances: {
        'null-skip-address': [
          {
            tokenId: 't',
            tokenSlug: 'T',
            metadata: { name: 'T', symbol: 'T', decimals: 8 },
            balance: 7,
            fiatPrice: 1,
            change24h: 0
          }
        ]
      }
    });

    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const BalanceConsumer = () => {
      const { data } = useAllBalances('null-skip-address', {});
      return <div data-count={data.length} />;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
    });

    expect(fetchBalancesMock).toHaveBeenCalled();
    // The null return short-circuits before setState, so the prior balance stays.
    expect(useWalletStore.getState().balances['null-skip-address']).toHaveLength(1);
  });
});

describe('instant balance loading', () => {
  let consoleErrorSpy: jest.SpyInstance;
  let fetchBalancesMock: jest.Mock;
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

  beforeEach(() => {
    // Reset store state - no cached balances
    useWalletStore.setState({
      balances: {},
      balancesLoading: {},
      balancesLastFetched: {},
      assetsMetadata: {}
    });
    fetchBalancesMock = jest.requireMock('lib/store/utils/fetchBalances').fetchBalances;
    fetchBalancesMock.mockClear();
  });

  afterEach(() => {
    // Cleanup React root to prevent cross-test pollution
    if (testRoot) {
      testRoot.unmount();
      testRoot = null;
    }
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  it('returns default 0 native balance instantly before any async IndexedDB lookup', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);

    // Track data captured on first synchronous render
    let firstRenderData: any = null;
    let fetchStarted = false;

    // Override mock to track when fetch starts
    fetchBalancesMock.mockImplementation(async () => {
      fetchStarted = true;
      // Simulate slow IndexedDB read
      await new Promise(resolve => setTimeout(resolve, 500));
      return [
        {
          tokenId: 'miden-faucet-id',
          tokenSlug: 'MIDEN',
          metadata: { name: 'Miden', symbol: 'MIDEN', decimals: 8 },
          fiatPrice: 1,
          balance: 100
        }
      ];
    });

    const BalanceConsumer = () => {
      const { data, isLoading } = useAllBalances('new-address-instant', {});

      // Capture first render data before any async effects
      if (firstRenderData === null) {
        firstRenderData = { data: [...data], isLoading, fetchStarted };
      }

      return <div data-balance={data[0]?.balance ?? 'none'} />;
    };

    // Render synchronously - first render should have data immediately
    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    // Verify: on first render, we get the default zero native row immediately
    // (the native-asset mock above pretends discovery is already complete).
    // This happens BEFORE fetchBalances is called.
    expect(firstRenderData).not.toBeNull();
    expect(firstRenderData.data).toHaveLength(1);
    expect(firstRenderData.data[0].tokenSlug).toBe('USDCX');
    expect(firstRenderData.data[0].metadata.scaleIsUnknown).toBe(true);
    expect(firstRenderData.data[0].balance).toBe(0);
    // isLoading should be true since we haven't fetched yet
    expect(firstRenderData.isLoading).toBe(true);
  });

  it('prices the placeholder row by its faucet, never by the USDCX symbol (#1131)', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    fetchBalancesMock.mockImplementation(() => new Promise(() => {}));
    let rows: TokenBalanceData[] = [];
    const BalanceConsumer = () => {
      rows = useAllBalances('placeholder-price-address', {}).data;
      return null;
    };

    useWalletStore.setState({ tokenPrices: {} });
    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tokenSlug: 'USDCX', fiatPrice: 0, change24h: 0 });

    await act(async () => {
      useWalletStore.setState({
        tokenPrices: { USDCX: { price: 2, change24h: 0.5, percentageChange24h: 1, kind: 'market' as const } }
      });
    });
    expect(rows[0]).toMatchObject({ tokenSlug: 'USDCX', fiatPrice: 0, change24h: 0 });
  });

  it("gives the placeholder row its faucet's quote when that faucet is priced", async () => {
    jest.mocked(getNativeAssetIdSync).mockImplementation(() => MIDEN_USDC_FAUCET);
    try {
      testContainer = document.createElement('div');
      testRoot = createRoot(testContainer);
      fetchBalancesMock.mockImplementation(() => new Promise(() => {}));
      let rows: TokenBalanceData[] = [];
      const BalanceConsumer = () => {
        rows = useAllBalances('placeholder-priced-faucet-address', {}).data;
        return null;
      };

      useWalletStore.setState({ tokenPrices: {} });
      await act(async () => {
        testRoot!.render(<BalanceConsumer />);
      });
      expect(rows[0]).toMatchObject({ tokenId: MIDEN_USDC_FAUCET, fiatPrice: 0, change24h: 0 });

      await act(async () => {
        useWalletStore.setState({
          tokenPrices: { USDC: { price: 2, change24h: 0.5, percentageChange24h: 1, kind: 'market' as const } }
        });
      });
      expect(rows[0]).toMatchObject({ tokenId: MIDEN_USDC_FAUCET, fiatPrice: 2, change24h: 0.5 });
    } finally {
      jest.mocked(getNativeAssetIdSync).mockImplementation(() => 'miden-faucet-id');
    }
  });

  // A reader with an effect on the rows, such as Send's amount check, re-renders forever on a new array per render.
  it('keeps one placeholder across renders until the prices or the native metadata change', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    fetchBalancesMock.mockImplementation(() => new Promise(() => {}));
    let rows: TokenBalanceData[] = [];
    const BalanceConsumer = ({ pass }: { pass: number }) => {
      rows = useAllBalances('placeholder-identity-address', {}).data;
      return <div data-pass={pass} />;
    };

    useWalletStore.setState({ tokenPrices: {} });
    await act(async () => {
      testRoot!.render(<BalanceConsumer pass={1} />);
    });
    const first = rows;
    await act(async () => {
      testRoot!.render(<BalanceConsumer pass={2} />);
    });
    expect(rows).toBe(first);

    await act(async () => {
      useWalletStore.setState({
        tokenPrices: { ETH: { price: 2, change24h: 0.5, percentageChange24h: 1, kind: 'market' as const } }
      });
    });
    const repriced = rows;
    expect(repriced).not.toBe(first);
    expect(repriced).toEqual(first);

    // The chain's own record of the native faucet: only the scale flag differs from the provisional metadata.
    jest.mocked(getNativeAssetMetadataSync).mockImplementation(() => ({ symbol: 'USDCX', decimals: 6 }));
    try {
      await act(async () => {
        testRoot!.render(<BalanceConsumer pass={3} />);
      });
      expect(rows).not.toBe(repriced);
      expect(rows[0]).toMatchObject({ tokenId: 'miden-faucet-id', balance: 0 });
      expect(rows[0]!.metadata).toEqual({ ...repriced[0]!.metadata, scaleIsUnknown: false });
    } finally {
      jest.mocked(getNativeAssetMetadataSync).mockImplementation(() => null);
    }
  });

  it('transitions from default 0 to actual balance after fetch completes', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);

    // Pre-populate with actual balances to test the transition
    const uniqueAddress = 'test-address-transition-' + Date.now();

    // First verify no cached balances exist
    expect(useWalletStore.getState().balances[uniqueAddress]).toBeUndefined();

    // Track balances at each render
    const capturedBalances: number[] = [];

    const BalanceConsumer = () => {
      const { data } = useAllBalances(uniqueAddress, {});
      capturedBalances.push(data[0]?.balance ?? -1);
      return <div>{data[0]?.balance}</div>;
    };

    // Render the component
    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    // First render should show 0 MIDEN (default before any fetch)
    expect(capturedBalances[0]).toBe(0);

    // Simulate the store being updated (as would happen after IndexedDB read)
    await act(async () => {
      useWalletStore.setState(state => ({
        balances: {
          ...state.balances,
          [uniqueAddress]: [
            {
              tokenId: 'miden-faucet-id',
              tokenSlug: 'MIDEN',
              metadata: { name: 'Miden', symbol: 'MIDEN', decimals: 8 },
              fiatPrice: 1,
              balance: 42,
              change24h: 0
            }
          ]
        },
        balancesLastFetched: {
          ...state.balancesLastFetched,
          [uniqueAddress]: Date.now()
        }
      }));
    });

    // After store update, balance should reflect new value
    expect(capturedBalances[capturedBalances.length - 1]).toBe(42);
  });

  it('uses cached balance from store if available instead of default', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);

    // Pre-populate store with cached balance (simulating data loaded from IndexedDB on previous session)
    useWalletStore.setState({
      balances: {
        'cached-address-instant': [
          {
            tokenId: 'miden-faucet-id',
            tokenSlug: 'MIDEN',
            metadata: { name: 'Miden', symbol: 'MIDEN', decimals: 8 },
            fiatPrice: 1,
            balance: 999,
            change24h: 0
          }
        ]
      },
      balancesLastFetched: {
        'cached-address-instant': Date.now() // Recently fetched, so no new fetch needed
      }
    });

    let firstRenderBalance: number | undefined;

    const BalanceConsumer = () => {
      const { data, isLoading } = useAllBalances('cached-address-instant', {});

      if (firstRenderBalance === undefined) {
        firstRenderBalance = data[0]?.balance;
      }

      return <div data-loading={isLoading}>{data[0]?.balance}</div>;
    };

    await act(async () => {
      testRoot!.render(<BalanceConsumer />);
    });

    // Should immediately show cached balance, not default 0
    expect(firstRenderBalance).toBe(999);
    // fetchBalances should not be called since we have recent data
    expect(fetchBalancesMock).not.toHaveBeenCalled();
  });
});

describe('getAllBalanceSWRKey', () => {
  it('returns correctly formatted SWR key', () => {
    const key = getAllBalanceSWRKey('test-address-123');
    expect(key).toBe('allBalance_test-address-123');
  });

  it('handles different address formats', () => {
    expect(getAllBalanceSWRKey('0xabc123')).toBe('allBalance_0xabc123');
    expect(getAllBalanceSWRKey('')).toBe('allBalance_');
    expect(getAllBalanceSWRKey('very-long-address-string-here')).toBe('allBalance_very-long-address-string-here');
  });
});

describe('the first read for an address (#1123)', () => {
  let consoleErrorSpy: jest.SpyInstance;
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;
  const fetchBalancesMock = () => jest.requireMock('lib/store/utils/fetchBalances').fetchBalances as jest.Mock;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

  beforeEach(() => {
    useWalletStore.setState({ balances: {}, balancesLoading: {}, balancesLastFetched: {}, assetsMetadata: {} });
    fetchBalancesMock().mockReset();
    fetchBalancesMock().mockResolvedValue([]);
  });

  afterEach(() => {
    if (testRoot) {
      testRoot.unmount();
      testRoot = null;
    }
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  const mount = async (
    address: string,
    onRender?: (isLoading: boolean, readFailed: boolean, balanceReadInFlight: boolean) => void
  ) => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      const { isLoading, readFailed, balanceReadInFlight } = useAllBalances(address, {});
      onRender?.(isLoading, readFailed, balanceReadInFlight);
      return <div />;
    };
    await act(async () => {
      testRoot!.render(<Consumer />);
    });
  };

  it('queues for the WASM lock while the address has no balances', async () => {
    await mount('fresh-address');

    expect(fetchBalancesMock()).toHaveBeenCalledWith(
      'fresh-address',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
  });

  it('stores a first read that lands after its component unmounted', async () => {
    // Every other reader skipped the address in favour of this read, so dropping it would leave
    // Home with no read at all until the next poll tick.
    const row = {
      tokenId: 't',
      tokenSlug: 'T',
      metadata: { name: 'T', symbol: 'T', decimals: 8 },
      balance: 7,
      fiatPrice: 1,
      change24h: 0
    };
    let land!: (rows: (typeof row)[]) => void;
    fetchBalancesMock().mockImplementation(() => new Promise(resolve => (land = resolve)));

    await mount('unmounted-address');
    await act(async () => {
      testRoot!.unmount();
    });
    testRoot = null;
    await act(async () => {
      land([row]);
      await Promise.resolve();
    });

    expect(useWalletStore.getState().balances['unmounted-address']).toEqual([row]);
    expect(useWalletStore.getState().balancesLoading['unmounted-address']).toBe(false);
  });

  it("reports the owner's read failure to a consumer that skipped the in-flight address", async () => {
    jest.useFakeTimers();
    let rejectRead!: (error: Error) => void;
    let rejectRetry!: (error: Error) => void;
    fetchBalancesMock()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectRead = reject)))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectRetry = reject)));
    const ownerContainer = document.createElement('div');
    const siblingContainer = document.createElement('div');
    const ownerRoot = createRoot(ownerContainer);
    const siblingRoot = createRoot(siblingContainer);
    let siblingIsLoading = false;
    let siblingReadFailed = false;
    let siblingReadInFlight = false;
    const Owner = () => {
      useAllBalances('shared-address', {});
      return <div />;
    };
    const Sibling = () => {
      const { isLoading, readFailed, balanceReadInFlight } = useAllBalances('shared-address', {});
      siblingIsLoading = isLoading;
      siblingReadFailed = readFailed;
      siblingReadInFlight = balanceReadInFlight;
      return <div />;
    };

    try {
      await act(async () => {
        ownerRoot.render(<Owner />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchingAddresses.has('shared-address')).toBe(true);

      await act(async () => {
        siblingRoot.render(<Sibling />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectRead(new Error('evicted'));
        await Promise.resolve();
      });
      expect(siblingReadFailed).toBe(true);
      expect(siblingIsLoading).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(5_000);
        await Promise.resolve();
      });
      expect(siblingReadFailed).toBe(true);
      expect(siblingReadInFlight).toBe(true);

      await act(async () => {
        rejectRetry(new Error('evicted'));
        await Promise.resolve();
      });
      expect(siblingReadFailed).toBe(true);
      expect(siblingReadInFlight).toBe(false);
    } finally {
      try {
        ownerRoot.unmount();
        siblingRoot.unmount();
      } finally {
        ownerContainer.remove();
        siblingContainer.remove();
        jest.useRealTimers();
      }
    }
  });

  it('publishes a rejected native read to the sibling that stayed mounted', async () => {
    let rejectRead!: (error: Error) => void;
    fetchBalancesMock().mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectRead = reject)));
    const ownerContainer = document.createElement('div');
    const siblingContainer = document.createElement('div');
    const ownerRoot = createRoot(ownerContainer);
    const siblingRoot = createRoot(siblingContainer);
    let siblingIsLoading = false;
    let siblingReadFailed = true;
    let siblingReadInFlight = false;
    const Owner = () => {
      useAllBalances('owner-unmount-address', {});
      return <div />;
    };
    const Sibling = () => {
      const { isLoading, readFailed, balanceReadInFlight } = useAllBalances('owner-unmount-address', {});
      siblingIsLoading = isLoading;
      siblingReadFailed = readFailed;
      siblingReadInFlight = balanceReadInFlight;
      return <div />;
    };

    try {
      await act(async () => {
        ownerRoot.render(<Owner />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchingAddresses.has('owner-unmount-address')).toBe(true);
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);

      await act(async () => {
        siblingRoot.render(<Sibling />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(siblingReadInFlight).toBe(true);
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);

      await act(async () => {
        ownerRoot.render(null);
      });
      expect(siblingReadInFlight).toBe(true);
      expect(siblingReadFailed).toBe(false);

      await act(async () => {
        rejectRead(new Error('evicted'));
        await Promise.resolve();
      });

      expect(siblingReadFailed).toBe(true);
      expect(siblingReadInFlight).toBe(false);
      expect(siblingIsLoading).toBe(true);
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
    } finally {
      ownerRoot.unmount();
      siblingRoot.unmount();
      ownerContainer.remove();
      siblingContainer.remove();
    }
  });

  it('does not queue a second read behind a Ready-time read that is still in flight', async () => {
    // The import path: the store's Ready-time read is queued, then Home mounts before it lands.
    fetchBalancesMock().mockImplementation(() => new Promise(() => {}));
    const account = { publicKey: 'import-address', name: 'Account 1', isPublic: true, hdIndex: 0 };
    useWalletStore.setState({ status: WalletStatus.Locked });
    useWalletStore.getState().syncFromBackend({
      status: WalletStatus.Ready,
      accounts: [account],
      currentAccount: account,
      networks: [],
      settings: { contacts: [] },
      ownMnemonic: true
    } as any);

    await mount('import-address');

    expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
  });

  it('shows a Ready-time rejection on a hook that mounted while that read was in flight', async () => {
    let rejectRead!: (error: Error) => void;
    fetchBalancesMock().mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectRead = reject)));
    const account = { publicKey: 'ready-time-address', name: 'Account 1', isPublic: true, hdIndex: 0 };
    useWalletStore.setState({ status: WalletStatus.Locked });
    useWalletStore.getState().syncFromBackend({
      status: WalletStatus.Ready,
      accounts: [account],
      currentAccount: account,
      networks: [],
      settings: { contacts: [] },
      ownMnemonic: true
    } as any);
    let isLoading = false;
    let readFailed = false;
    let balanceReadInFlight = false;

    await mount('ready-time-address', (loading, failed, inFlight) => {
      isLoading = loading;
      readFailed = failed;
      balanceReadInFlight = inFlight;
    });
    expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
    expect(balanceReadInFlight).toBe(true);
    expect(readFailed).toBe(false);
    expect(isLoading).toBe(true);

    await act(async () => {
      rejectRead(new Error('evicted'));
      await Promise.resolve();
    });

    expect(readFailed).toBe(true);
    expect(balanceReadInFlight).toBe(false);
    expect(isLoading).toBe(true);
    expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
  });

  it('keeps the first native balance read busy until it settles', async () => {
    let settleRead!: (rows: TokenBalanceData[]) => void;
    fetchBalancesMock().mockImplementationOnce(() => new Promise(resolve => (settleRead = resolve)));
    let balanceReadInFlight = false;

    await mount('pending-address', (_isLoading, _readFailed, inFlight) => {
      balanceReadInFlight = inFlight;
    });
    expect(balanceReadInFlight).toBe(true);

    await act(async () => {
      settleRead([]);
      await Promise.resolve();
    });
    expect(balanceReadInFlight).toBe(false);
  });

  it('does not ask a refresh to wait once the address has balances', async () => {
    useWalletStore.setState({
      balances: {
        'known-address': [
          {
            tokenId: 't',
            tokenSlug: 'T',
            metadata: { name: 'T', symbol: 'T', decimals: 8 },
            balance: 7,
            fiatPrice: 1,
            change24h: 0
          }
        ]
      }
    });

    await mount('known-address');

    expect(fetchBalancesMock()).toHaveBeenCalledWith(
      'known-address',
      expect.anything(),
      expect.objectContaining({ waitForLock: false })
    );
  });

  it('stays loading after a first read fails, and a later tick reads again', async () => {
    jest.useFakeTimers();
    try {
      let lastIsLoading: boolean | undefined;
      let lastReadFailed: boolean | undefined;
      fetchBalancesMock().mockRejectedValueOnce(new Error('evicted'));

      await mount('failing-address', (isLoading, readFailed) => {
        lastIsLoading = isLoading;
        lastReadFailed = readFailed;
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
      expect(lastIsLoading).toBe(true);
      expect(lastReadFailed).toBe(true);
      expect(useWalletStore.getState().balancesLoading['failing-address']).toBeUndefined();

      // The poll interval is 5s; the failed read took no dedupe slot, so the next tick reads.
      await act(async () => {
        jest.advanceTimersByTime(5_000);
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  describe('poll ticks while the Home pager is moving', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      _resetInteractionPriorityForTest();
    });
    afterEach(() => {
      _resetInteractionPriorityForTest();
      jest.useRealTimers();
    });

    const mountSettled = async (address: string) => {
      await mount(address);
      await act(async () => {
        await Promise.resolve();
      });
      fetchBalancesMock().mockClear();
      // The mount read took a dedupe slot; let the next tick read.
      useWalletStore.setState({ balancesLastFetched: {} });
    };

    it('reads on the tick when idle', async () => {
      await mountSettled('idle-address');
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
    });

    it('holds the tick read while an interaction is active, then reads once it ends', async () => {
      await mountSettled('busy-address');
      const end = beginInteraction();
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();

      await act(async () => {
        end();
        jest.advanceTimersByTime(50);
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
    });

    it('reads at the cap when the interaction never ends', async () => {
      await mountSettled('held-address');
      // The interaction begins just before the tick, so the 1500 ms cap lands after it.
      await act(async () => {
        jest.advanceTimersByTime(4_000);
      });
      beginInteraction();
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
    });

    it('skips a deferred tick when sync was paused during the wait', async () => {
      await mountSettled('paused-address');
      const end = beginInteraction();
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      (globalThis as { __TEST_SYNC_PAUSED__?: boolean }).__TEST_SYNC_PAUSED__ = true;
      process.env.MIDEN_E2E_TEST = 'true';
      try {
        await act(async () => {
          end();
          jest.advanceTimersByTime(50);
        });
        expect(fetchBalancesMock()).not.toHaveBeenCalled();
      } finally {
        delete (globalThis as { __TEST_SYNC_PAUSED__?: boolean }).__TEST_SYNC_PAUSED__;
        delete process.env.MIDEN_E2E_TEST;
      }
    });

    it('does not read after unmount when the tick was deferred', async () => {
      await mountSettled('gone-address');
      const end = beginInteraction();
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      testRoot!.unmount();
      testRoot = null;
      await act(async () => {
        end();
        jest.advanceTimersByTime(50);
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();
    });

    it('does not fetch the previous address when the address changes during a deferred tick', async () => {
      testContainer = document.createElement('div');
      testRoot = createRoot(testContainer);
      const Consumer = ({ address }: { address: string }) => {
        useAllBalances(address, {});
        return <div />;
      };
      await act(async () => {
        testRoot!.render(<Consumer address="first-address" />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      fetchBalancesMock().mockClear();
      useWalletStore.setState({ balancesLastFetched: {} });

      await act(async () => {
        jest.advanceTimersByTime(4_000);
      });
      const end = beginInteraction();
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();

      await act(async () => {
        testRoot!.render(<Consumer address="second-address" />);
      });
      expect(fetchBalancesMock()).toHaveBeenCalledWith('second-address', expect.anything(), expect.anything());

      await act(async () => {
        end();
        jest.advanceTimersByTime(50);
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalledWith('first-address', expect.anything(), expect.anything());
    });
  });

  it('stays loading when the read is skipped by the WASM lock', async () => {
    let lastIsLoading: boolean | undefined;
    let lastReadFailed: boolean | undefined;
    fetchBalancesMock().mockResolvedValue(null);

    await mount('busy-address', (isLoading, readFailed) => {
      lastIsLoading = isLoading;
      lastReadFailed = readFailed;
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(fetchBalancesMock()).toHaveBeenCalled();
    expect(lastIsLoading).toBe(true);
    expect(lastReadFailed).toBe(false);
    expect(useWalletStore.getState().balances['busy-address']).toBeUndefined();
  });

  it('shows the failure state when a resolved null follows a fused balance probe', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let lastIsLoading: boolean | undefined;
    let lastReadFailed: boolean | undefined;
    fetchBalancesMock().mockResolvedValue(null);
    noteSyncParked('balances');

    try {
      await mount('fused-address', (isLoading, readFailed) => {
        lastIsLoading = isLoading;
        lastReadFailed = readFailed;
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(fetchBalancesMock()).toHaveBeenCalled();
      expect(lastIsLoading).toBe(true);
      expect(lastReadFailed).toBe(true);
      expect(useWalletStore.getState().balances['fused-address']).toBeUndefined();
    } finally {
      __resetSyncFuseStateForTests();
      warn.mockRestore();
    }
  });

  it('exposes balanceRefreshFailed when a refresh rejects over landed balances and clears once landed', async () => {
    const landedRow: TokenBalanceData = {
      tokenId: 'tok-1',
      tokenSlug: 'TOK',
      metadata: { name: 'Token', symbol: 'TOK', decimals: 8 },
      balance: 4,
      fiatPrice: 1,
      change24h: 0
    };
    useWalletStore.setState({
      balances: { 'refresh-fail-address': [landedRow] },
      balancesLoading: { 'refresh-fail-address': false },
      balancesLastFetched: { 'refresh-fail-address': 0 }
    });
    fetchBalancesMock().mockRejectedValueOnce(new Error('offline'));

    let lastView: ReturnType<typeof useAllBalances> | undefined;
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      lastView = useAllBalances('refresh-fail-address', {});
      return <div />;
    };
    await act(async () => {
      testRoot!.render(<Consumer />);
      await Promise.resolve();
    });

    expect(lastView?.readFailed).toBe(false);
    expect(lastView?.balanceRefreshFailed).toBe(true);
    expect(lastView?.data[0]?.balance).toBe(4);

    fetchBalancesMock().mockResolvedValueOnce([{ ...landedRow, balance: 6 }]);
    await act(async () => {
      await lastView!.mutate();
    });
    expect(lastView?.balanceRefreshFailed).toBe(false);
    expect(lastView?.data[0]?.balance).toBe(6);
  });

  it('pauses mount, poll, and mutate reads while storage is unavailable and resumes after recovery', async () => {
    jest.useFakeTimers();
    const address = 'storage-unavailable-address';
    useWalletStore.setState({
      storageUnavailable: true,
      balancesLastFetched: { [address]: 12_345 }
    });
    let lastView: ReturnType<typeof useAllBalances> | undefined;
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      lastView = useAllBalances(address, {});
      return <div />;
    };

    try {
      await act(async () => {
        testRoot!.render(<Consumer />);
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();

      await act(async () => {
        await lastView!.mutate();
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();
      expect(useWalletStore.getState().balancesLastFetched[address]).toBe(12_345);

      await act(async () => {
        useWalletStore.setState({ storageUnavailable: false });
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).toHaveBeenCalledTimes(1);
      expect(fetchBalancesMock()).toHaveBeenCalledWith(address, expect.anything(), expect.anything());
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
      jest.useRealTimers();
    }
  });

  it('skips an already-fired non-extension poll interval when storageUnavailable flipped true before effects flush', async () => {
    jest.useFakeTimers();
    const address = 'storage-unavailable-interval-flip';
    useWalletStore.setState({
      storageUnavailable: false,
      balancesLastFetched: { [address]: Date.now() }
    });
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      useAllBalances(address, {});
      return <div />;
    };
    try {
      await act(async () => {
        testRoot!.render(<Consumer />);
        await Promise.resolve();
      });
      fetchBalancesMock().mockClear();
      await act(async () => {
        useWalletStore.setState({ storageUnavailable: true });
        jest.advanceTimersByTime(5_000);
        await Promise.resolve();
      });
      expect(fetchBalancesMock()).not.toHaveBeenCalled();
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
      jest.useRealTimers();
    }
  });

  it('skips non-extension mutate when storageUnavailable flips true before re-render', async () => {
    const address = 'storage-unavailable-sync-flip';
    useWalletStore.setState({
      storageUnavailable: false,
      balancesLastFetched: { [address]: Date.now() }
    });
    let lastView: ReturnType<typeof useAllBalances> | undefined;
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      lastView = useAllBalances(address, {});
      return <div />;
    };

    try {
      await act(async () => {
        testRoot!.render(<Consumer />);
        await Promise.resolve();
      });
      const lastFetchedBefore = useWalletStore.getState().balancesLastFetched[address];
      fetchBalancesMock().mockClear();

      useWalletStore.setState({ storageUnavailable: true });
      await lastView!.mutate();

      expect(fetchBalancesMock()).not.toHaveBeenCalled();
      expect(useWalletStore.getState().balancesLastFetched[address]).toBe(lastFetchedBefore);
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });
});

describe('extension balance read failures and retries', () => {
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;
  let requestSpy: jest.SpyInstance;
  let currentView: ReturnType<typeof useAllBalances> | undefined;
  const address = 'extension-balance-address';
  const fetchBalancesMock = () => jest.requireMock('lib/store/utils/fetchBalances').fetchBalances as jest.Mock;

  const connectivitySnapshot = (
    active: Partial<Record<'network' | 'node' | 'prover' | 'resolving', boolean>> = {}
  ): ConnectivityStateSnapshot => ({
    network: { active: active.network ?? false, since: active.network ? 1 : null },
    node: { active: active.node ?? false, since: active.node ? 1 : null },
    prover: { active: active.prover ?? false, since: active.prover ? 1 : null },
    resolving: { active: active.resolving ?? false, since: active.resolving ? 1 : null }
  });

  const mount = async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = () => {
      currentView = useAllBalances(address, {});
      return <div />;
    };
    await act(async () => {
      testRoot!.render(<Consumer />);
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const advance = async (milliseconds: number) => {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(milliseconds);
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.mocked(isExtension).mockReturnValue(true);
    jest.mocked(fetchFromStorage).mockResolvedValue(null);
    jest.mocked(onStorageChanged).mockReturnValue(Object.assign(() => {}, { attached: Promise.resolve(true) }));
    useWalletStore.setState({
      balances: {},
      balancesLoading: {},
      balancesLastFetched: {},
      hasCompletedInitialSync: false,
      isSyncing: false,
      assetsMetadata: {}
    });
    fetchBalancesMock().mockClear();
    requestSpy = jest
      .spyOn(getIntercom(), 'request')
      .mockResolvedValue({ type: WalletMessageType.SyncResponse } as any);
    currentView = undefined;
  });

  afterEach(async () => {
    if (testRoot) {
      await act(async () => {
        testRoot!.unmount();
      });
      testRoot = null;
    }
    testContainer?.remove();
    testContainer = null;
    requestSpy?.mockRestore();
    jest.mocked(isExtension).mockReturnValue(false);
    __resetSyncFuseStateForTests();
    jest.useRealTimers();
  });

  it('keeps a connectivity-derived first-read failure visible while retry runs', async () => {
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(connectivitySnapshot({ node: true }));
    await mount();

    expect(currentView?.readFailed).toBe(true);
    expect(currentView?.isLoading).toBe(true);
    expect(fetchBalancesMock()).not.toHaveBeenCalled();
    expect(fetchFromStorage).toHaveBeenCalledWith(CONNECTIVITY_STATE_KEY);
    expect(onStorageChanged).toHaveBeenCalledWith(CONNECTIVITY_STATE_KEY, expect.any(Function));

    await act(async () => {
      await currentView!.mutate();
    });
    expect(requestSpy).toHaveBeenCalledWith({ type: WalletMessageType.SyncRequest, force: true });
    expect(currentView?.readFailed).toBe(true);
    expect(currentView?.balanceReadInFlight).toBe(true);
  });

  it('does not treat a prover-only connectivity snapshot as a balance read failure', async () => {
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(connectivitySnapshot({ prover: true }));
    await mount();
    await advance(3_000);

    expect(currentView?.readFailed).toBe(false);
    expect(currentView?.isLoading).toBe(true);
    expect(fetchBalancesMock()).not.toHaveBeenCalled();
  });

  it('ignores a malformed connectivity snapshot and a rejected storage read', async () => {
    jest.mocked(fetchFromStorage).mockResolvedValueOnce({ network: { active: true, since: 1 } });
    await mount();
    expect(currentView?.readFailed).toBe(false);

    await act(async () => {
      testRoot!.unmount();
    });
    testRoot = null;
    testContainer?.remove();
    testContainer = null;
    currentView = undefined;

    jest.mocked(fetchFromStorage).mockRejectedValueOnce(new Error('storage unavailable'));
    await mount();
    const remountedView = currentView as ReturnType<typeof useAllBalances> | undefined;
    expect(remountedView?.readFailed).toBe(false);
  });

  it('keeps a newer connectivity event when the initial storage read settles late', async () => {
    let settleRead!: (value: unknown) => void;
    const pendingRead = new Promise<unknown>(resolve => (settleRead = resolve));
    jest.mocked(fetchFromStorage).mockReturnValueOnce(pendingRead);
    await mount();

    const onChange = jest.mocked(onStorageChanged).mock.calls[0]?.[1] as ((value: unknown) => void) | undefined;
    expect(onChange).toBeDefined();
    await act(async () => {
      onChange!(connectivitySnapshot());
    });
    await act(async () => {
      settleRead(connectivitySnapshot({ node: true }));
      await Promise.resolve();
    });

    expect(currentView?.readFailed).toBe(false);
  });

  it('does not mark the extension read failed before initial sync completes', async () => {
    await mount();
    await advance(3_000);

    expect(useWalletStore.getState().isSyncing).toBe(false);
    expect(currentView?.readFailed).toBe(false);
  });

  it('marks the extension read failed after initial sync completes', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false });
    await mount();
    await advance(2_999);
    expect(currentView?.readFailed).toBe(false);
    await advance(1);

    expect(currentView?.readFailed).toBe(true);
    expect(currentView?.isLoading).toBe(true);
  });

  it('keeps a deposit retry busy through a balance poll and clears it on a later landing', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false });
    let settleRequest!: (response: { type: WalletMessageType }) => void;
    requestSpy.mockImplementationOnce(() => new Promise<any>(resolve => (settleRequest = resolve)));
    await mount();

    let retry: Promise<unknown> | undefined;
    await act(async () => {
      retry = currentView!.mutate();
      await Promise.resolve();
    });
    expect(requestSpy).toHaveBeenCalledWith({ type: WalletMessageType.SyncRequest, force: true });
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.readFailed).toBe(false);

    // A storage poll can run while the forced request is still pending.
    await advance(3_000);
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.readFailed).toBe(false);

    await act(async () => {
      settleRequest({ type: WalletMessageType.SyncResponse });
      await retry;
    });
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.readFailed).toBe(false);

    await act(async () => {
      await currentView!.mutate();
    });
    expect(requestSpy).toHaveBeenCalledTimes(1);
    await advance(2_999);
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.readFailed).toBe(false);
    await advance(1);
    expect(currentView?.balanceReadInFlight).toBe(false);
    expect(currentView?.readFailed).toBe(true);

    requestSpy.mockResolvedValueOnce({ type: WalletMessageType.SyncResponse } as any);
    await act(async () => {
      await currentView!.mutate();
    });
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.readFailed).toBe(true);

    await advance(1_000);
    await act(async () => {
      useWalletStore.setState({
        balancesLoading: { [address]: false },
        balancesLastFetched: { [address]: Date.now() },
        balances: {
          [address]: [
            {
              tokenId: 'token',
              tokenSlug: 'TOK',
              metadata: { name: 'Token', symbol: 'TOK', decimals: 8 },
              balance: 1,
              fiatPrice: 1,
              change24h: 0
            }
          ]
        }
      });
    });
    expect(currentView?.balanceReadInFlight).toBe(false);
    expect(currentView?.readFailed).toBe(false);
    await advance(2_000);
    expect(currentView?.balanceReadInFlight).toBe(false);
    expect(currentView?.readFailed).toBe(false);
  });

  it('surfaces connectivity-derived refresh failures once balances have landed and clears them when restored', async () => {
    useWalletStore.setState({
      balancesLoading: { [address]: false },
      balancesLastFetched: { [address]: Date.now() },
      balances: {
        [address]: [
          {
            tokenId: 'token',
            tokenSlug: 'TOK',
            metadata: { name: 'Token', symbol: 'TOK', decimals: 8 },
            balance: 3,
            fiatPrice: 1,
            change24h: 0
          }
        ]
      }
    });
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(connectivitySnapshot({ node: true }));
    await mount();

    expect(currentView?.readFailed).toBe(false);
    expect(currentView?.balanceRefreshFailed).toBe(true);

    const onChange = jest.mocked(onStorageChanged).mock.calls[0]?.[1] as ((value: unknown) => void) | undefined;
    await act(async () => {
      onChange?.(connectivitySnapshot());
    });
    expect(currentView?.balanceRefreshFailed).toBe(false);
  });

  it('keeps connectivity-derived balanceRefreshFailed true during an extension retry over fresh landed rows', async () => {
    const { tagBalanceSnapshot } =
      jest.requireActual<typeof import('lib/miden/balance-snapshot')>('lib/miden/balance-snapshot');
    const { getEffectiveNetworkName, getEffectiveRpcUrl } = jest.requireActual<
      typeof import('lib/miden-chain/effective-endpoints')
    >('lib/miden-chain/effective-endpoints');
    const now = Date.now();
    const landedRows = [
      {
        tokenId: 'token',
        tokenSlug: 'TOK',
        metadata: { name: 'Token', symbol: 'TOK', decimals: 8 },
        balance: 3,
        fiatPrice: 1,
        change24h: 0
      }
    ];
    tagBalanceSnapshot(
      landedRows,
      {
        network: getEffectiveNetworkName(),
        effectiveNetwork: getEffectiveNetworkName(),
        rpcUrl: getEffectiveRpcUrl(),
        accountNonce: '1',
        capturedAt: now
      },
      address
    );
    useWalletStore.setState({
      hasCompletedInitialSync: true,
      isSyncing: false,
      balancesLoading: { [address]: false },
      balancesLastFetched: { [address]: now },
      balances: { [address]: landedRows }
    });
    let resolveSync!: (value: { type: WalletMessageType }) => void;
    requestSpy.mockImplementationOnce(() => new Promise(resolve => (resolveSync = resolve)));
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(connectivitySnapshot({ node: true }));
    await mount();

    expect(currentView?.readFailed).toBe(false);
    expect(currentView?.balanceRefreshFailed).toBe(true);

    let retryPromise!: Promise<unknown>;
    await act(async () => {
      retryPromise = currentView!.mutate();
      await Promise.resolve();
    });
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.balanceRefreshFailed).toBe(true);

    await act(async () => {
      resolveSync({ type: WalletMessageType.SyncResponse });
      await retryPromise;
    });
    // Still stale and outage still active during the 3s poll window.
    expect(currentView?.balanceReadInFlight).toBe(true);
    expect(currentView?.balanceRefreshFailed).toBe(true);

    const onChange = jest.mocked(onStorageChanged).mock.calls[0]?.[1] as ((value: unknown) => void) | undefined;
    await act(async () => {
      onChange?.(connectivitySnapshot());
    });
    expect(currentView?.balanceRefreshFailed).toBe(false);
  });

  it('pauses extension mutate and timeout reads while storage is unavailable and resumes on recovery', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false, storageUnavailable: true });
    try {
      await mount();
      await advance(3_000);
      expect(currentView?.readFailed).toBe(false);

      await act(async () => {
        await currentView!.mutate();
      });
      expect(requestSpy).not.toHaveBeenCalled();
      expect(currentView?.balanceReadInFlight).toBe(false);
      expect(currentView?.readFailed).toBe(false);

      await act(async () => {
        useWalletStore.setState({ storageUnavailable: false });
        await Promise.resolve();
      });
      await advance(2_999);
      expect(currentView?.readFailed).toBe(false);
      await advance(1);
      expect(currentView?.readFailed).toBe(true);
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });

  it('ignores an already-fired passive extension poll timeout when storageUnavailable flipped true before effects flush', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false, storageUnavailable: false });
    try {
      await mount();
      await act(async () => {
        useWalletStore.setState({ storageUnavailable: true });
        jest.advanceTimersByTime(3_000);
        await Promise.resolve();
      });
      expect(currentView?.readFailed).toBe(false);
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });

  it('skips extension mutate and retry timer when storageUnavailable flips true before re-render', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: false, isSyncing: false, storageUnavailable: false });
    try {
      await mount();
      let resolveSync!: (value: { type: WalletMessageType }) => void;
      requestSpy.mockImplementationOnce(() => new Promise(resolve => (resolveSync = resolve)));

      useWalletStore.setState({ storageUnavailable: true });
      await currentView!.mutate();
      expect(requestSpy).not.toHaveBeenCalled();
      expect(currentView?.balanceReadInFlight).toBe(false);

      await act(async () => {
        useWalletStore.setState({ storageUnavailable: false });
        await Promise.resolve();
      });
      let retryPromise!: Promise<unknown>;
      await act(async () => {
        retryPromise = currentView!.mutate();
        await Promise.resolve();
      });
      expect(requestSpy).toHaveBeenCalledTimes(1);
      const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
      try {
        await act(async () => {
          useWalletStore.setState({ storageUnavailable: true });
          resolveSync({ type: WalletMessageType.SyncResponse });
          await retryPromise;
          // Before React flushes passive effects, the .then guard must have skipped arming the timer.
          expect(setTimeoutSpy).not.toHaveBeenCalled();
        });
      } finally {
        setTimeoutSpy.mockRestore();
      }
      expect(currentView?.balanceReadInFlight).toBe(false);
      await advance(3_000);
      expect(currentView?.readFailed).toBe(false);
    } finally {
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });

  it('ignores an already-fired extension retry timer when storageUnavailable flipped true before effects flush', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false, storageUnavailable: false });
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    try {
      await mount();
      let resolveSync!: (value: { type: WalletMessageType }) => void;
      requestSpy.mockImplementationOnce(() => new Promise(resolve => (resolveSync = resolve)));

      let retryPromise!: Promise<unknown>;
      await act(async () => {
        retryPromise = currentView!.mutate();
        await Promise.resolve();
      });
      setTimeoutSpy.mockClear();
      await act(async () => {
        resolveSync({ type: WalletMessageType.SyncResponse });
        await retryPromise;
      });
      expect(currentView?.balanceReadInFlight).toBe(true);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        useWalletStore.setState({ storageUnavailable: true });
        jest.advanceTimersByTime(3_000);
        await Promise.resolve();
      });
      expect(currentView?.balanceReadInFlight).toBe(false);
      expect(currentView?.readFailed).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });

  it('cancels and ignores an armed extension retry timer when storageUnavailable turns true', async () => {
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false, storageUnavailable: false });
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
    try {
      await mount();
      let resolveSync!: (value: { type: WalletMessageType }) => void;
      requestSpy.mockImplementationOnce(() => new Promise(resolve => (resolveSync = resolve)));

      let retryPromise!: Promise<unknown>;
      await act(async () => {
        retryPromise = currentView!.mutate();
        await Promise.resolve();
      });
      setTimeoutSpy.mockClear();
      await act(async () => {
        resolveSync({ type: WalletMessageType.SyncResponse });
        await retryPromise;
      });
      expect(currentView?.balanceReadInFlight).toBe(true);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      const retryTimerId = setTimeoutSpy.mock.results[0]?.value;
      expect(retryTimerId).toBeDefined();
      clearTimeoutSpy.mockClear();

      await act(async () => {
        useWalletStore.setState({ storageUnavailable: true });
        await Promise.resolve();
      });
      expect(clearTimeoutSpy).toHaveBeenCalledWith(retryTimerId);
      expect(currentView?.balanceReadInFlight).toBe(false);
      await advance(3_000);
      expect(currentView?.readFailed).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      useWalletStore.setState({ storageUnavailable: undefined });
    }
  });

  it('keeps balanceReadInFlight true on extension mutate when only stale landed rows exist until fresh data lands', async () => {
    const { tagBalanceSnapshot } =
      jest.requireActual<typeof import('lib/miden/balance-snapshot')>('lib/miden/balance-snapshot');
    const { getEffectiveNetworkName, getEffectiveRpcUrl } = jest.requireActual<
      typeof import('lib/miden-chain/effective-endpoints')
    >('lib/miden-chain/effective-endpoints');
    const makeRows = (capturedAt: number) => {
      const rows = [
        {
          tokenId: 'token',
          tokenSlug: 'TOK',
          metadata: { name: 'Token', symbol: 'TOK', decimals: 8 },
          balance: 3,
          fiatPrice: 1,
          change24h: 0
        }
      ];
      tagBalanceSnapshot(
        rows,
        {
          network: getEffectiveNetworkName(),
          effectiveNetwork: getEffectiveNetworkName(),
          rpcUrl: getEffectiveRpcUrl(),
          accountNonce: '1',
          capturedAt
        },
        address
      );
      return rows;
    };
    const priorFetchedAt = Date.now();
    const staleRows = makeRows(priorFetchedAt);
    useWalletStore.setState({
      hasCompletedInitialSync: true,
      isSyncing: false,
      balancesLoading: { [address]: false },
      balancesLastFetched: { [address]: priorFetchedAt },
      balances: { [address]: staleRows }
    });
    requestSpy.mockResolvedValueOnce({ type: WalletMessageType.SyncResponse } as any);
    await mount();
    await act(async () => {
      await currentView!.mutate();
    });
    expect(currentView?.balanceReadInFlight).toBe(true);

    // An unrelated account update replaces the balances map while this address still holds staleRows.
    await act(async () => {
      useWalletStore.setState({
        balances: { [address]: staleRows, 'other-account': staleRows }
      });
    });
    expect(currentView?.balanceReadInFlight).toBe(true);

    // Re-landing a new array with a bumped balancesLastFetched but the same capturedAt must stay in flight.
    await act(async () => {
      useWalletStore.setState({
        balancesLastFetched: { [address]: priorFetchedAt + 500 },
        balances: { [address]: makeRows(priorFetchedAt) }
      });
    });
    expect(currentView?.balanceReadInFlight).toBe(true);

    await act(async () => {
      useWalletStore.setState({
        balancesLastFetched: { [address]: priorFetchedAt + 1_000 },
        balances: { [address]: makeRows(priorFetchedAt + 1_000) }
      });
    });
    expect(currentView?.balanceReadInFlight).toBe(false);
  });

  it('clears balanceReadInFlight and extensionRetryActive when switching accounts during a pending extension retry', async () => {
    const addrA = 'extension-retry-account-a';
    const addrB = 'extension-retry-account-b';
    let resolveSync!: (value: { type: WalletMessageType }) => void;
    requestSpy.mockImplementationOnce(() => new Promise(resolve => (resolveSync = resolve)));
    useWalletStore.setState({ hasCompletedInitialSync: true, isSyncing: false });
    jest.mocked(fetchFromStorage).mockResolvedValue(connectivitySnapshot({ node: true }));

    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const Consumer = ({ target }: { target: string }) => {
      currentView = useAllBalances(target, {});
      return <div />;
    };
    await act(async () => {
      testRoot!.render(<Consumer target={addrA} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentView?.readFailed).toBe(true);

    let retryPromise!: Promise<unknown>;
    await act(async () => {
      retryPromise = currentView!.mutate();
      await Promise.resolve();
    });
    expect(currentView?.balanceReadInFlight).toBe(true);

    await act(async () => {
      testRoot!.render(<Consumer target={addrB} />);
      await Promise.resolve();
    });
    await act(async () => {
      resolveSync({ type: WalletMessageType.SyncResponse });
      await retryPromise;
    });
    await act(async () => {
      testRoot!.render(<Consumer target={addrA} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentView?.balanceReadInFlight).toBe(false);
    expect(currentView?.readFailed).toBe(true);
  });
});
