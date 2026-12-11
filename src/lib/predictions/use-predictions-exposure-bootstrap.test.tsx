import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';
import browser from 'webextension-polyfill';

import * as Repo from 'lib/miden/repo';
import { applyEndpointOverride, clearEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { resetUserRoleRateLimiterForTests } from 'lib/perps/user-role-rate-limiter';
import * as platform from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { storageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import {
  fetchPredictionBurnerAccountSnapshot,
  syncActivePredictionsTransfers,
  usePredictionsExposureBootstrap
} from './use-predictions-exposure-bootstrap';

jest.mock('lib/platform', () => {
  const actual = jest.requireActual('lib/platform');
  return { ...actual, isExtension: jest.fn(actual.isExtension) };
});

jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn()
}));

jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: jest.fn()
}));

jest.mock('webextension-polyfill', () => {
  const mock = jest.requireActual('../../../__mocks__/webextension-polyfill').default;
  const storage = { ...mock.storage, onChanged: { addListener: jest.fn() } };
  return { ...mock, __esModule: true, default: { ...mock, storage }, storage };
});

jest.mock('lib/miden/repo', () => {
  const rows: Array<Record<string, unknown>> = [];
  return {
    __predRows: rows,
    predictionsTransfers: {
      filter: (fn: (row: Record<string, unknown>) => boolean) => ({
        toArray: async () => rows.filter(fn)
      })
    }
  };
});

const BURNER = { index: 0, address: '0x1111111111111111111111111111111111111111' as Address };

const MARKET_5: PredictionOutcomeMarket = {
  venue: 'hyperliquid-hip4',
  outcomeId: 5,
  title: 'Test Market',
  shortLabel: 'Test',
  description: 'Desc',
  category: 'crypto',
  sideSpecs: [
    { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 50, coin: '#50', balanceCoin: '+50', assetId: 100_000_050 },
    { side: 1, label: 'No', shortLabel: 'No', encoding: 51, coin: '#51', balanceCoin: '+51', assetId: 100_000_051 }
  ],
  yesPx: '0.6',
  noPx: '0.4',
  prevYesPx: '0.5',
  change24hPct: 20,
  dayNtlVlm: '100',
  midPx: '0.6',
  markPx: '0.6',
  settled: false
};

describe('Predictions exposure bootstrap snapshot fetcher', () => {
  beforeEach(async () => {
    await getStorageProvider().set({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
    resetUserRoleRateLimiterForTests();
    (Repo as unknown as { __predRows: unknown[] }).__predRows.length = 0;
    usePredictionsStore.getState().resetOnLock();
  });

  it('recovers the mounted preference listener after a successful first read without it', async () => {
    const mode = jest.spyOn(platform, 'isExtension').mockReturnValue(true);
    const attach = jest.mocked(browser.storage.onChanged.addListener);
    attach.mockImplementationOnce(() => {
      throw new Error('Extension storage listener is temporarily unavailable');
    });
    const account = 'acc-listener-recovery';
    const key = buildPredictionsPrefsStorageKey(account, 'mainnet');
    await getStorageProvider().set({ [key]: { acceptedTermsVersion: '2026-12-01' } });
    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: { predictions: { venue: 'hyperliquid-hip4', apiUrl: 'https://api.example', termsVersion: '2026-12-01' } },
      geo: { state: 'ready', allowed: { predictions: true } }
    } as unknown as BridgeConfigSnapshot;
    const predictionsListBurners = jest.fn().mockResolvedValue([]);
    jest.mocked(buildWalletPredictionsSigner).mockReturnValue({ predictionsListBurners } as never);
    jest.mocked(createPredictionVenueClient).mockReturnValue({ dispose: jest.fn() } as never);
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: account } as never });

    jest.useFakeTimers();
    const timer = jest.spyOn(globalThis, "setTimeout");
    const storage = getStorageProvider();
    const read = jest.spyOn(storage, "get");
    try {
      const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, account, snapshot));
      await act(async () => jest.advanceTimersByTimeAsync(10));
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('2026-12-01');
      expect(attach).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(key);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      expect(timer.mock.calls.map(([, delay]) => delay)).toContain(30_000);

      await storage.set({ [key]: {} });
      expect((await storage.get([key]))[key]).toEqual({});
      read.mockClear();
      await act(async () => jest.advanceTimersByTimeAsync(45_000));
      expect({
        attachCalls: attach.mock.calls.length,
        readKeys: read.mock.calls
      }).toEqual({
        attachCalls: 2,
        readKeys: [[key, VAULT_KEY_PASSWORD_STORAGE_KEY]]
      });
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(key);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      timer.mockRestore();
      read.mockRestore();
      jest.useRealTimers();
      mode.mockRestore();
    }
  });

  it('syncs hasActiveTransfers from Repo.predictionsTransfers while ignoring restored backup rows', async () => {
    const rows = (Repo as unknown as { __predRows: Array<Record<string, unknown>> }).__predRows;
    rows.push({ id: 'restored', accountId: 'acc1', status: 'pending', restoredFromBackup: true });
    expect(await syncActivePredictionsTransfers('acc1')).toBe(false);
    expect(usePredictionsStore.getState().hasActiveTransfers).toBe(false);

    rows.push({ id: 'live', accountId: 'acc1', status: 'settling', restoredFromBackup: false });
    expect(await syncActivePredictionsTransfers('acc1')).toBe(true);
    expect(usePredictionsStore.getState().hasActiveTransfers).toBe(true);
  });

  it('queries settledOutcome strictly for non-zero +<enc> holdings and respects shared userRole rate limiter', async () => {
    const fetchSettledOutcomesForHoldings = jest.fn(async (ids: number[]) => ({
      5: {
        outcomeId: ids[0]!,
        settledPxBySide: ['1', '0'] as [string, string],
        settleFractionSide0: 1,
        winningSide: 0 as const
      }
    }));

    const venueClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [
          { coin: 'USDC', token: 0, total: '10', hold: '0' },
          { coin: '+50', token: 50, total: '20', hold: '0' },
          { coin: '+90', token: 90, total: '0', hold: '0' }
        ]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings
    } as unknown as PredictionVenueClient;

    const res = await fetchPredictionBurnerAccountSnapshot(venueClient, BURNER, [MARKET_5]);
    expect(res.ok).toBe(true);
    expect(fetchSettledOutcomesForHoldings).toHaveBeenCalledWith([5]);
    expect(res.snapshot?.holdings).toHaveLength(1);
    expect(res.snapshot?.holdings[0]).toMatchObject({
      outcomeId: 5,
      shares: '20',
      markPx: '1',
      marketValueUsd: '20.0000'
    });
    expect(venueClient.fetchUserRole).not.toHaveBeenCalled();

    // Unfunded burner uses throttled shared userRole slot (max 2 per 15s).
    const emptyClient = {
      ...venueClient,
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({})),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;

    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    const third = await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    expect(emptyClient.fetchUserRole).toHaveBeenCalledTimes(2);
    expect(third.snapshot?.userRole).toBe('missing');
  });

  it('requires allOk on cold start while preserving prevSnapshot on warm partial failures', async () => {
    const partialFailClient = {
      fetchClearinghouseState: jest.fn(async () => {
        throw new Error('HTTP 500');
      }),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({}))
    } as unknown as PredictionVenueClient;

    const cold = await fetchPredictionBurnerAccountSnapshot(partialFailClient, BURNER, []);
    expect(cold.ok).toBe(false);
    expect(cold.snapshot).toBeNull();

    const prevSnap = {
      burnerIndex: 0,
      address: BURNER.address,
      userRole: 'user' as const,
      activated: true,
      spotUsdcUsd: '5',
      perpWithdrawableUsd: '12',
      perpAccountValueUsd: '12',
      outcomeSharesValueUsd: '0',
      clearinghouse: null,
      spotBalances: [],
      holdings: [],
      openOrders: [],
      updatedAt: 1
    };
    const warm = await fetchPredictionBurnerAccountSnapshot(partialFailClient, BURNER, [], prevSnap);
    expect(warm.ok).toBe(false);
    expect(warm.snapshot?.perpAccountValueUsd).toBe('12');
    expect(warm.snapshot?.spotUsdcUsd).toBe('5');
  });

  it('guards syncActivePredictionsTransfers against resetOnLock and avoids burning userRole slots when aborted', async () => {
    const rowsDeferred: { resolve?: (rows: Array<Record<string, unknown>>) => void } = {};
    const filterSpy = jest.spyOn(Repo.predictionsTransfers, 'filter').mockImplementationOnce((() => ({
      toArray: () =>
        new Promise<Array<Record<string, unknown>>>(resolve => {
          rowsDeferred.resolve = resolve;
        })
    })) as unknown as typeof Repo.predictionsTransfers.filter);

    try {
      const initialEpoch = usePredictionsStore.getState().sessionEpoch;
      const syncPromise = syncActivePredictionsTransfers('acc1', initialEpoch);
      usePredictionsStore.getState().resetOnLock();
      rowsDeferred.resolve?.([{ id: 'live', accountId: 'acc1', status: 'settling', restoredFromBackup: false }]);
      const synced = await syncPromise;
      expect(synced).toBeUndefined();
      expect(usePredictionsStore.getState().hasActiveTransfers).toBe(false);
    } finally {
      filterSpy.mockRestore();
    }

    const emptyClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({}))
    } as unknown as PredictionVenueClient;

    const ac = new AbortController();
    ac.abort();
    const abortedRes = await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, [], undefined, ac.signal);
    expect(abortedRes.ok).toBe(false);
    expect(emptyClient.fetchUserRole).not.toHaveBeenCalled();

    // Two subsequent non-aborted calls should both receive userRole rate-limit slots.
    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    expect(emptyClient.fetchUserRole).toHaveBeenCalledTimes(2);
  });

  it('re-resolves cold scalar settlements after fetchMarkets and aborts in-flight bootstrap on unmount', async () => {
    const scalarMarket: PredictionOutcomeMarket = {
      venue: 'hyperliquid-hip4',
      outcomeId: 9,
      title: 'ETH Q4 Range',
      shortLabel: 'ETH Q4',
      description: 'Desc',
      category: 'crypto',
      sideSpecs: [
        {
          side: 0,
          label: 'Long',
          shortLabel: 'Long',
          encoding: 90,
          coin: '#90',
          balanceCoin: '+90',
          assetId: 100_000_090
        },
        {
          side: 1,
          label: 'Short',
          shortLabel: 'Short',
          encoding: 91,
          coin: '#91',
          balanceCoin: '+91',
          assetId: 100_000_091
        }
      ],
      scalarBounds: { isScalar: true, low: 2000, high: 6000, unit: 'USD' },
      yesPx: '0.5',
      noPx: '0.5',
      prevYesPx: '0.5',
      change24hPct: 0,
      dayNtlVlm: '100',
      midPx: '0.5',
      markPx: '0.5',
      settled: true
    };

    const dispose = jest.fn();
    const fetchMarkets = jest.fn(async () => ({ outcomes: [scalarMarket], groups: [] }));
    const fetchSettledOutcomesForHoldings = jest.fn(
      async (
        outcomeIds: number[],
        _signal?: AbortSignal,
        scalarBoundsByOutcome?: Record<number, { isScalar: boolean; low: number; high: number }>
      ) => {
        if (outcomeIds.includes(9) && scalarBoundsByOutcome?.[9]?.isScalar) {
          return {
            9: {
              outcomeId: 9,
              settledPxBySide: ['0.75', '0.25'] as [string, string],
              settleFractionSide0: 0.75
            }
          };
        }
        return {};
      }
    );

    const mockClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: '+90', token: 90, total: '10', hold: '0' }]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings,
      fetchMarkets,
      dispose
    } as unknown as PredictionVenueClient;

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsListBurners: jest.fn(async () => [
        { index: 0, address: BURNER.address, alias: 'Predictions 1', createdAt: 1 }
      ])
    });
    (createPredictionVenueClient as jest.Mock).mockReturnValue(mockClient);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-scalar' } as never });
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'acc-scalar', networkScope: 'mainnet' });
    usePredictionsStore.getState().acceptTerms('2026-12-01');

    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { predictions: true },
        geo: {},
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api.example',
          wsBaseUrl: 'wss://api.example/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 5,
          minOrderNotionalUsd: 10,
          termsVersion: '2026-12-01'
        }
      },
      derived: null,
      lastFetch: null,
      geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } }
    } as unknown as BridgeConfigSnapshot;

    const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, 'acc-scalar', snapshot));

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    });

    expect(fetchMarkets).toHaveBeenCalledTimes(1);
    expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api.example');
    expect(usePredictionsStore.getState().settledOutcomes[9]).toMatchObject({
      outcomeId: 9,
      settleFractionSide0: 0.75
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.holdings[0]?.marketValueUsd).toBe('7.5000');

    unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('ignores cached markets from a different apiUrl and fetches fresh markets for the active apiUrl', async () => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-api-b' } as never });
    usePredictionsStore.getState().applyMarkets(
      [
        {
          ...MARKET_5,
          scalarBounds: { isScalar: true, low: 1, high: 2, unit: 'USD' },
          yesPx: '0.95',
          noPx: '0.05',
          midPx: '0.95',
          markPx: '0.95'
        }
      ],
      [],
      'https://api-a.example'
    );

    const freshMarket5: PredictionOutcomeMarket = {
      ...MARKET_5,
      yesPx: '0.45',
      noPx: '0.55',
      midPx: '0.45',
      markPx: '0.45'
    };
    const dispose = jest.fn();
    const fetchMarkets = jest.fn(async () => ({ outcomes: [freshMarket5], groups: [] }));
    const fetchSettledOutcomesForHoldings = jest.fn(async () => ({}));
    const mockClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: '+50', token: 50, total: '10', hold: '0' }]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings,
      fetchMarkets,
      dispose
    } as unknown as PredictionVenueClient;

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({
      predictionsListBurners: jest.fn(async () => [
        { index: 0, address: BURNER.address, alias: 'Predictions 1', createdAt: 1 }
      ])
    });
    (createPredictionVenueClient as jest.Mock).mockReturnValue(mockClient);

    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'acc-api-b', networkScope: 'mainnet' });
    usePredictionsStore.getState().acceptTerms('2026-12-01');

    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { predictions: true },
        geo: {},
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api-b.example',
          wsBaseUrl: 'wss://api-b.example/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 5,
          minOrderNotionalUsd: 10,
          termsVersion: '2026-12-01'
        }
      },
      derived: null,
      lastFetch: null,
      geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } }
    } as unknown as BridgeConfigSnapshot;

    const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, 'acc-api-b', snapshot));

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    });

    expect(fetchMarkets).toHaveBeenCalledTimes(1);
    expect(fetchSettledOutcomesForHoldings).toHaveBeenCalledWith([5], expect.anything());
    expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api-b.example');
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.holdings[0]?.markPx).toBe('0.45');
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.holdings[0]?.marketValueUsd).toBe('4.5000');

    unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('re-hydrates mounted bootstrap after subscribeEffectiveEndpoints reset and blocks pre-reset work', async () => {
    const account = 'acc-endpoint-reset';
    const scopeKey = buildPredictionsPrefsStorageKey(account, 'mainnet');
    const disk: Record<string, unknown> = {
      [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a',
      [scopeKey]: {
        proMode: true,
        slippageBps: 250,
        builderFeeConsentedBps: 5,
        acceptedTermsVersion: '2026-12-01'
      }
    };
    const provider = getStorageProvider();
    const getSpy = jest.spyOn(provider, 'get').mockImplementation(async keys => {
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (k in disk) out[k] = disk[k];
      }
      return out;
    });
    const setSpy = jest.spyOn(provider, 'set').mockImplementation(async items => {
      Object.assign(disk, items);
    });
    const removeSpy = jest.spyOn(provider, 'remove').mockImplementation(async keys => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        delete disk[k];
      }
    });

    let resolveHeldList!: (list: Array<{ index: number; address: Address; alias: string; createdAt: number }>) => void;
    let holdNextList = false;
    const predictionsListBurners = jest.fn(async () => {
      if (holdNextList) {
        holdNextList = false;
        return new Promise<Array<{ index: number; address: Address; alias: string; createdAt: number }>>(resolve => {
          resolveHeldList = resolve;
        });
      }
      return [{ index: 0, address: BURNER.address, alias: 'Predictions 1', createdAt: 1 }];
    });
    const dispose = jest.fn();
    const mockClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: 'USDC', token: 0, total: '12', hold: '0' }]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({})),
      fetchMarkets: jest.fn(async () => ({ outcomes: [MARKET_5], groups: [] })),
      dispose
    } as unknown as PredictionVenueClient;

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });
    (createPredictionVenueClient as jest.Mock).mockReturnValue(mockClient);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: account } as never });
    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { predictions: true },
        geo: {},
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api.example',
          wsBaseUrl: 'wss://api.example/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 5,
          minOrderNotionalUsd: 10,
          termsVersion: '2026-12-01'
        }
      },
      derived: null,
      lastFetch: null,
      geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } }
    } as unknown as BridgeConfigSnapshot;

    try {
      const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, account, snapshot));
      await act(async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(usePredictionsStore.getState().exposureChecking).toBe(false);
      expect(usePredictionsStore.getState().exposureHydrated).toBe(true);
      expect(usePredictionsStore.getState().prefsScopeKey).toBe(scopeKey);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);

      holdNextList = true;
      const baseOverride = {
        rpcUrl: 'https://rpc-override.example',
        proverUrl: '',
        noteTransportUrl: '',
        faucetUrl: '',
        faucetApiUrl: '',
        explorerUrl: '',
        guardianUrl: '',
        allowNoGuardian: false,
        networkName: MIDEN_NETWORK_NAME.MAINNET,
        presetName: 'custom'
      };
      await act(async () => {
        await applyEndpointOverride(baseOverride);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(usePredictionsStore.getState().prefsScopeKey).toBe(scopeKey);
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('2026-12-01');
      expect(usePredictionsStore.getState().exposureHydrated).toBe(false);
      expect(predictionsListBurners).toHaveBeenCalledTimes(2);

      // An overlapping external reset cancels the held list request; stale resolution cannot publish.
      await act(async () => {
        await applyEndpointOverride({ ...baseOverride, rpcUrl: 'https://rpc-override-2.example' });
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
      await act(async () => {
        resolveHeldList([{ index: 9, address: BURNER.address, alias: 'Stale', createdAt: 1 }]);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(usePredictionsStore.getState().exposureChecking).toBe(false);
      expect(usePredictionsStore.getState().exposureHydrated).toBe(true);
      expect(usePredictionsStore.getState().prefsScopeKey).toBe(scopeKey);
      expect(usePredictionsStore.getState().burners[0]?.alias).toBe('Predictions 1');
      expect(predictionsListBurners).toHaveBeenCalledTimes(3);

      unmount();
    } finally {
      await clearEndpointOverride();
      getSpy.mockRestore();
      setSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it.each([
    ['extension', 'timer'],
    ['desktop', 'timer'],
    ['bound extension', 'timer'],
    ['bound extension', 'notification'],
    ['bound extension', 'locked write'],
    ['bound extension', 'rejected write'],
    ['bound extension', 'concurrent read'],
    ['bound extension', 'concurrent deletion'],
    ['desktop', 'exhausted retries'],
    ['desktop', 'locked retries']
  ])('%s recovers mounted exposure through a %s after a preference read failure', async (runtime, recovery) => {
    const mode = jest.spyOn(platform, 'isExtension').mockReturnValue(runtime !== 'desktop');
    const previousWallet = useWalletStore.getState();
    const account = 'acc-storage-clear';
    const scopeKey = buildPredictionsPrefsStorageKey(account, 'mainnet');
    const disk: Record<string, unknown> = {
      [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a',
      [scopeKey]: {
        proMode: true,
        acceptedTermsVersion: '2026-12-01'
      }
    };
    const getSpy = jest.spyOn(getStorageProvider(), 'get').mockImplementation(async keys => {
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (k in disk) out[k] = disk[k];
      }
      return out;
    });

    const predictionsListBurners = jest.fn(async () => [
      { index: 0, address: BURNER.address, alias: 'Predictions 1', createdAt: 1 }
    ]);
    const dispose = jest.fn();
    const mockClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '12',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({})),
      fetchMarkets: jest.fn(async () => ({ outcomes: [], groups: [] })),
      dispose
    } as unknown as PredictionVenueClient;

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });
    (createPredictionVenueClient as jest.Mock).mockReturnValue(mockClient);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: account } as never });
    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { predictions: true },
        geo: {},
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api.example',
          wsBaseUrl: 'wss://api.example/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 5,
          minOrderNotionalUsd: 10,
          termsVersion: '2026-12-01'
        }
      },
      derived: null,
      lastFetch: null,
      geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } }
    } as unknown as BridgeConfigSnapshot;

    const put = jest.spyOn(getStorageProvider(), 'set').mockImplementation(async items => {
      Object.assign(disk, items);
    });
    try {
      storageCleared();
      if (runtime === 'bound extension') {
        const previousAccount = 'acct-initial-binding';
        useWalletStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: previousAccount } as never
        });
        await usePredictionsStore
          .getState()
          .hydratePrefs({ accountPublicKey: previousAccount, networkScope: 'mainnet' });
        useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: account } as never });
        getSpy.mockClear();
      }
      const beforeRecovery = usePredictionsStore.getState().prefsRecoveryGeneration;
      let releaseFirstRead!: (value: Record<string, unknown>) => void;
      let releaseSecondRead: ((value: Record<string, unknown>) => void) | undefined;
      const deleting = recovery === 'concurrent deletion';
      if (recovery === 'concurrent read' || deleting) {
        getSpy
          .mockImplementationOnce(
            () =>
              new Promise(resolve => {
                releaseFirstRead = resolve;
              })
          )
          .mockImplementationOnce(
            () =>
              new Promise(resolve => {
                releaseSecondRead = resolve;
              })
          );
      } else {
        getSpy.mockRejectedValueOnce(new Error('temporary wallet preference read failure'));
      }
      if (recovery === 'timer') {
        getSpy.mockRejectedValueOnce(new Error('temporary wallet preference retry failure'));
      }
      const readPreferences = getSpy.getMockImplementation()!;
      if (recovery === 'exhausted retries' || recovery === 'locked retries') {
        jest.useFakeTimers();
        getSpy.mockRejectedValue(new Error('preference storage is still unavailable'));
      }
      const { unmount, rerender } = renderHook(
        ({ ready }) => usePredictionsExposureBootstrap(ready, account, snapshot),
        { initialProps: { ready: true } }
      );
      await act(async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(predictionsListBurners).not.toHaveBeenCalled();
      const prematureReady = usePredictionsStore.getState().prefsHydratedScopeKey;
      const writesPreferences = recovery === 'locked write' || recovery === 'rejected write';
      const exhausted = recovery === 'exhausted retries' || recovery === 'locked retries';
      let checkingBeforeCurrentRead: boolean | undefined;
      if (recovery === 'notification') {
        getSpy.mockRejectedValue(new Error('preference reads still unavailable'));
        const [notify] = jest.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)!;
        act(() => notify({ [scopeKey]: { newValue: disk[scopeKey] } }, 'local'));
      } else if (writesPreferences) {
        if (recovery === 'rejected write') put.mockRejectedValueOnce(new Error('preference write rejected'));
        act(() => usePredictionsStore.getState().setProMode(false));
      } else if (recovery === 'concurrent read' || deleting) {
        const screenHydration = usePredictionsStore
          .getState()
          .hydratePrefs({ accountPublicKey: account, networkScope: 'mainnet' });
        await act(async () => {
          releaseFirstRead({ ...disk, ...(releaseSecondRead ? { [scopeKey]: undefined } : {}) });
        });
        if (releaseSecondRead) {
          checkingBeforeCurrentRead = usePredictionsStore.getState().exposureChecking;
          if (deleting) {
            delete disk[scopeKey];
            const [notify] = jest.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)!;
            act(() => notify({ [scopeKey]: { newValue: undefined } }, 'local'));
          }
          await act(async () => {
            releaseSecondRead?.(disk);
            await screenHydration;
          });
        } else {
          await screenHydration;
        }
      } else if (exhausted) {
        await act(async () => jest.advanceTimersByTimeAsync(10_000));
      }
      const initialExposure = !exhausted && !deleting;
      await waitFor(
        () =>
          expect(usePredictionsStore.getState()).toMatchObject({
            hasAnyExposure: initialExposure,
            exposureChecking: exhausted
          }),
        { timeout: 2_500 }
      );
      expect(put).toHaveBeenCalledTimes(writesPreferences ? 1 : 0);
      expect(checkingBeforeCurrentRead).toBe(releaseSecondRead ? true : undefined);
      expect(prematureReady).toBeNull();
      const expectedRecovery = exhausted || (recovery === 'concurrent read' && !releaseSecondRead) ? 0 : 1;
      expect(usePredictionsStore.getState().prefsRecoveryGeneration).toBe(beforeRecovery + expectedRecovery);
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(exhausted ? null : scopeKey);
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe(initialExposure ? '2026-12-01' : undefined);
      expect(usePredictionsStore.getState().proMode).toBe(initialExposure && recovery !== 'locked write');
      expect(usePredictionsStore.getState().burnerSnapshots[0]?.perpWithdrawableUsd).toBe(
        initialExposure ? '12' : undefined
      );
      expect(predictionsListBurners).toHaveBeenCalledTimes(initialExposure ? 1 : 0);

      const locked = recovery === 'locked retries';
      const readsBeforeRecovery = exhausted ? getSpy.mock.calls.length : undefined;
      expect(readsBeforeRecovery).toBe(exhausted ? 5 : undefined);
      if (exhausted) {
        if (locked) {
          act(() => {
            useWalletStore.setState({ status: WalletStatus.Locked });
            rerender({ ready: false });
          });
        } else {
          getSpy.mockImplementation(readPreferences);
        }
        await act(async () => jest.advanceTimersByTimeAsync(60_000));
      } else if (!deleting) {
        if (recovery === 'notification') {
          getSpy.mockResolvedValue({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
        }
        delete disk[scopeKey];
        await act(async () => {
          storageCleared();
          for (let i = 0; i < 10; i += 1) await Promise.resolve();
        });
      }

      const recoveredExposure = exhausted && !locked;
      await waitFor(() => expect(usePredictionsStore.getState().exposureChecking).toBe(locked));
      expect(usePredictionsStore.getState()).toMatchObject({
        prefsScopeKey: locked ? null : scopeKey,
        acceptedTermsVersion: recoveredExposure ? '2026-12-01' : undefined,
        hydratedAccountPublicKey: locked ? null : account,
        hasAnyExposure: recoveredExposure,
        burnerSnapshots: recoveredExposure ? { 0: { perpWithdrawableUsd: '12' } } : {}
      });
      expect(Object.keys(usePredictionsStore.getState().burnerSnapshots)).toEqual(recoveredExposure ? ['0'] : []);
      expect(predictionsListBurners).toHaveBeenCalledTimes(locked || deleting ? 0 : 1);
      expect(locked ? getSpy.mock.calls.length : undefined).toBe(locked ? 5 : undefined);

      unmount();
    } finally {
      jest.useRealTimers();
      useWalletStore.setState({ status: previousWallet.status, currentAccount: previousWallet.currentAccount });
      put.mockRestore();
      mode.mockRestore();
      getSpy.mockRestore();
    }
  });

  it('launches only one storage read and bootstrap attempt after internal scope mismatch reset', async () => {
    const account = 'acc-internal-reset';
    const scopeKey = buildPredictionsPrefsStorageKey(account, 'mainnet');

    const predictionsListBurners = jest.fn(async () => [
      { index: 0, address: BURNER.address, alias: 'Predictions 1', createdAt: 1 }
    ]);
    const dispose = jest.fn();
    const mockClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({})),
      fetchMarkets: jest.fn(async () => ({ outcomes: [], groups: [] })),
      dispose
    } as unknown as PredictionVenueClient;

    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });
    (createPredictionVenueClient as jest.Mock).mockReturnValue(mockClient);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: account } as never });
    usePredictionsStore.getState().setHydratedAccountPublicKey(account, 'https://api-old.example');

    let resolveGet!: (val: Record<string, unknown>) => void;
    const getSpy = jest.spyOn(getStorageProvider(), 'get').mockImplementation(
      () =>
        new Promise<Record<string, unknown>>(resolve => {
          resolveGet = resolve;
        })
    );

    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { predictions: true },
        geo: {},
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api-new.example',
          wsBaseUrl: 'wss://api-new.example/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 5,
          minOrderNotionalUsd: 10,
          termsVersion: '2026-12-01'
        }
      },
      derived: null,
      lastFetch: null,
      geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } }
    } as unknown as BridgeConfigSnapshot;

    try {
      const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, account, snapshot));
      await act(async () => {
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(predictionsListBurners).toHaveBeenCalledTimes(0);

      await act(async () => {
        resolveGet({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a', [scopeKey]: { acceptedTermsVersion: '2026-12-01' } });
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().hydratedApiUrl).toBe('https://api-new.example');
      expect(usePredictionsStore.getState().exposureChecking).toBe(false);

      unmount();
    } finally {
      getSpy.mockRestore();
    }
  });
});
