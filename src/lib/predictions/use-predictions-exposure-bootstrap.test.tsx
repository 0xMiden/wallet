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
  return { ...actual, isExtension: jest.fn(() => false) };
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

const SNAPSHOT = {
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

describe('Predictions exposure bootstrap snapshot fetcher', () => {
  function setReadyAccount(publicKey: string) {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey } as never });
  }

  beforeEach(async () => {
    jest.mocked(buildWalletPredictionsSigner).mockClear();
    jest.mocked(createPredictionVenueClient).mockClear();
    await getStorageProvider().set({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
    resetUserRoleRateLimiterForTests();
    (Repo as unknown as { __predRows: unknown[] }).__predRows.length = 0;
    usePredictionsStore.getState().resetOnLock();
  });

  it('recovers the mounted preference listener after a successful first read without it', async () => {
    const mode = jest.spyOn(platform, 'isExtension').mockReturnValue(true);
    const attach = jest.mocked(browser.storage.onChanged.addListener);
    const rejectAttachment = () => {
      throw new Error('Extension storage listener is temporarily unavailable');
    };
    attach.mockImplementationOnce(rejectAttachment).mockImplementationOnce(rejectAttachment);
    const account = 'acc-listener-recovery';
    const key = buildPredictionsPrefsStorageKey(account, 'mainnet');
    await getStorageProvider().set({
      [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a',
      [key]: { acceptedTermsVersion: '2026-12-01' }
    });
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
    try {
      const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, account, snapshot));
      await act(async () => jest.advanceTimersByTimeAsync(10));
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('2026-12-01');
      expect(attach.mock.results.map(result => result.type)).toEqual(['throw']);
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(key);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);

      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(attach.mock.results.map(result => result.type)).toEqual(['throw', 'throw']);
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(key);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);

      await getStorageProvider().set({ [key]: {} });
      await act(async () => jest.advanceTimersByTimeAsync(45_000));
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
      expect(attach).toHaveBeenCalledTimes(3);
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(key);
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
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

  it('sets exposure checking according to wallet readiness, configuration and account opt-in', async () => {
    setReadyAccount('acc-gates');
    const { rerender } = renderHook(
      ({ ready, account, snapshot }) => usePredictionsExposureBootstrap(ready, account, snapshot),
      { initialProps: { ready: false, account: 'acc-gates' as string | undefined, snapshot: SNAPSHOT } }
    );
    expect(usePredictionsStore.getState().exposureChecking).toBe(true);

    rerender({ ready: true, account: undefined, snapshot: SNAPSHOT });
    expect(usePredictionsStore.getState().exposureChecking).toBe(false);

    rerender({ ready: true, account: 'acc-gates', snapshot: { ...SNAPSHOT, status: 'loading', config: null } });
    expect(usePredictionsStore.getState().exposureChecking).toBe(true);

    rerender({ ready: true, account: 'acc-gates', snapshot: { ...SNAPSHOT, config: null } });
    expect(usePredictionsStore.getState()).toMatchObject({
      hydratedAccountPublicKey: 'acc-gates',
      hydratedApiUrl: null,
      exposureChecking: false
    });

    rerender({ ready: true, account: 'acc-gates', snapshot: SNAPSHOT });
    await waitFor(() =>
      expect(usePredictionsStore.getState()).toMatchObject({
        hydratedAccountPublicKey: 'acc-gates',
        hydratedApiUrl: 'https://api.example',
        exposureChecking: false
      })
    );
    expect(buildWalletPredictionsSigner).not.toHaveBeenCalled();
  });

  it('reuses exposure already hydrated for the current account and API', () => {
    const store = usePredictionsStore.getState();
    store.setHydratedAccountPublicKey('acc-hydrated', 'https://api.example');
    store.setExposureHydrated(true);

    renderHook(() => usePredictionsExposureBootstrap(true, 'acc-hydrated', SNAPSHOT));

    expect(usePredictionsStore.getState().exposureChecking).toBe(false);
    expect(buildWalletPredictionsSigner).not.toHaveBeenCalled();
  });

  it('preserves a new account when the previous account burner lookup finishes late', async () => {
    const account = 'acc-old';
    setReadyAccount(account);
    const nextAccount = 'acc-new';
    const rows = (Repo as unknown as { __predRows: Array<Record<string, unknown>> }).__predRows;
    rows.push({ id: 'active', accountId: account, status: 'pending' });
    usePredictionsStore.getState().setHydratedAccountPublicKey(account, 'https://api.example');

    const oldBurners = [{ ...BURNER, alias: 'Previous account', createdAt: 1 }];
    let resolveOldBurners!: (burners: typeof oldBurners) => void;
    const oldLookup = new Promise<typeof oldBurners>(resolve => {
      resolveOldBurners = resolve;
    });
    const predictionsListBurners = jest.fn(() => oldLookup);
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });

    const { rerender } = renderHook(({ accountId }) => usePredictionsExposureBootstrap(true, accountId, SNAPSHOT), {
      initialProps: { accountId: account }
    });
    await waitFor(() => expect(predictionsListBurners).toHaveBeenCalledWith(account));
    const oldEpoch = usePredictionsStore.getState().sessionEpoch;

    act(() => setReadyAccount(nextAccount));
    rerender({ accountId: nextAccount });
    await waitFor(() =>
      expect(usePredictionsStore.getState()).toMatchObject({
        hydratedAccountPublicKey: nextAccount,
        exposureChecking: false,
        hasActiveTransfers: false
      })
    );
    await act(async () => {
      resolveOldBurners(oldBurners);
      await oldLookup;
    });

    expect(usePredictionsStore.getState().sessionEpoch).toBeGreaterThan(oldEpoch);
    expect(usePredictionsStore.getState().burners).toEqual([]);
    expect(createPredictionVenueClient).not.toHaveBeenCalled();
  });

  it('reports a missing EVM key without attempting venue reads', async () => {
    const accountId = 'acc-missing-key';
    setReadyAccount(accountId);
    (Repo as unknown as { __predRows: unknown[] }).__predRows.push({ id: 'active', accountId, status: 'settling' });
    const predictionsListBurners = jest.fn().mockRejectedValue(new Error('Account has no EVM key'));
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });

    renderHook(() => usePredictionsExposureBootstrap(true, accountId, SNAPSHOT));

    await waitFor(() =>
      expect(usePredictionsStore.getState()).toMatchObject({
        burnerLoadError: 'no-evm-key',
        exposureChecking: false,
        hasActiveTransfers: false
      })
    );
    expect(predictionsListBurners).toHaveBeenCalledTimes(1);
    expect(createPredictionVenueClient).not.toHaveBeenCalled();
  });

  it('backs off after a temporary signer failure and clears its pending retry on unmount', async () => {
    jest.useFakeTimers();
    try {
      const accountId = 'acc-retry';
      setReadyAccount(accountId);
      (Repo as unknown as { __predRows: unknown[] }).__predRows.push({ id: 'active', accountId, status: 'settling' });
      const predictionsListBurners = jest.fn().mockRejectedValue(new Error('Signer temporarily unavailable'));
      (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });

      const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, accountId, SNAPSHOT));
      await act(async () => jest.advanceTimersByTimeAsync(0));
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().exposureChecking).toBe(true);

      await act(async () => jest.advanceTimersByTimeAsync(1_999));
      expect(predictionsListBurners).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(predictionsListBurners).toHaveBeenCalledTimes(2);

      unmount();
      await act(async () => jest.advanceTimersByTimeAsync(8_000));
      expect(predictionsListBurners).toHaveBeenCalledTimes(2);
      expect(createPredictionVenueClient).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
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

  it('preserves prior spot holdings and orders when only clearinghouse data refreshes', async () => {
    const fetchSpotClearinghouseState = jest.fn().mockResolvedValueOnce({
      balances: [
        { coin: 'USDC', token: 0, total: '12', hold: '2' },
        { coin: '+51', token: 51, total: '10' }
      ]
    });
    const fetchFrontendOpenOrders = jest.fn().mockResolvedValueOnce([{ coin: '#50', oid: 19 }]);
    const fetchClearinghouseState = jest.fn().mockResolvedValue({
      marginSummary: { accountValue: '21' },
      withdrawable: '11',
      assetPositions: []
    });
    const fetchSettledOutcomesForHoldings = jest.fn().mockResolvedValue({});
    const client = {
      fetchClearinghouseState,
      fetchSpotClearinghouseState,
      fetchFrontendOpenOrders,
      fetchSettledOutcomesForHoldings,
      fetchUserRole: jest.fn()
    } as unknown as PredictionVenueClient;

    const first = await fetchPredictionBurnerAccountSnapshot(client, BURNER, [MARKET_5]);
    expect(first.snapshot).toMatchObject({
      spotUsdcAvailableUsd: '10',
      perpWithdrawableUsd: '11',
      perpAccountValueUsd: '21',
      openOrders: [{ oid: 19 }],
      holdings: [{ side: 1, markPx: '0.4', holdShares: '0', marketValueUsd: '4.0000' }]
    });

    fetchSpotClearinghouseState.mockRejectedValueOnce(new Error('Spot unavailable'));
    fetchFrontendOpenOrders.mockRejectedValueOnce(new Error('Orders unavailable'));
    fetchSettledOutcomesForHoldings.mockRejectedValueOnce(new Error('Settlement unavailable'));
    fetchClearinghouseState.mockResolvedValueOnce({
      marginSummary: { accountValue: '30' },
      withdrawable: '14',
      assetPositions: []
    });
    const warm = await fetchPredictionBurnerAccountSnapshot(client, BURNER, [MARKET_5], first.snapshot ?? undefined);

    expect(warm).toMatchObject({
      ok: false,
      settledOutcomes: {},
      snapshot: {
        spotUsdcUsd: '12',
        spotUsdcAvailableUsd: '10',
        openOrders: [{ oid: 19 }],
        perpWithdrawableUsd: '14',
        perpAccountValueUsd: '30'
      }
    });
    expect(warm.snapshot?.holdings).toEqual(first.snapshot?.holdings);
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

  it('uses loaded scalar bounds and conservatively values incomplete balance data', async () => {
    const scalarBounds = { isScalar: true as const, low: 10, high: 30, unit: 'points' };
    const fetchSettledOutcomesForHoldings = jest.fn().mockResolvedValue({
      5: { outcomeId: 5, settledPxBySide: ['0.75', '0.25'], settleFractionSide0: 0.75 }
    });
    const client = {
      fetchClearinghouseState: jest.fn().mockResolvedValue({ marginSummary: {} }),
      fetchSpotClearinghouseState: jest.fn().mockResolvedValue({
        balances: [
          { coin: 'USDC', token: 0, total: 'NaN', hold: 'NaN' },
          { coin: '+50', token: 50, total: '4', hold: 'NaN' },
          { coin: '+71', token: 71, total: '2', hold: '3' }
        ]
      }),
      fetchFrontendOpenOrders: jest.fn().mockResolvedValue([]),
      fetchUserRole: jest.fn(),
      fetchSettledOutcomesForHoldings
    } as unknown as PredictionVenueClient;
    const { snapshot, ok } = await fetchPredictionBurnerAccountSnapshot(client, BURNER, [
      { ...MARKET_5, scalarBounds }
    ]);

    expect(ok).toBe(true);
    expect(fetchSettledOutcomesForHoldings).toHaveBeenCalledWith([5, 7], undefined, { 5: scalarBounds });
    expect(snapshot).toMatchObject({
      spotUsdcAvailableUsd: '0',
      perpAccountValueUsd: '0',
      perpWithdrawableUsd: '0',
      outcomeSharesValueUsd: '4.0000',
      holdings: [
        { outcomeId: 5, availableShares: '4', markPx: '0.75', marketValueUsd: '3.0000' },
        { outcomeId: 7, side: 1, availableShares: '0', markPx: '0.5', marketValueUsd: '1.0000' }
      ]
    });
    expect(client.fetchUserRole).not.toHaveBeenCalled();
  });

  it('keeps a known activated role through empty or temporarily unavailable balance reads', async () => {
    const fetchClearinghouseState = jest.fn().mockResolvedValue({ marginSummary: { accountValue: '0' } });
    const fetchSpotClearinghouseState = jest.fn().mockResolvedValue({});
    const fetchFrontendOpenOrders = jest.fn().mockResolvedValue([]);
    const fetchUserRole = jest.fn().mockResolvedValueOnce('agent').mockRejectedValueOnce(new Error('Role unavailable'));
    const client = {
      fetchClearinghouseState,
      fetchSpotClearinghouseState,
      fetchFrontendOpenOrders,
      fetchUserRole,
      fetchSettledOutcomesForHoldings: jest.fn()
    } as unknown as PredictionVenueClient;

    const initial = await fetchPredictionBurnerAccountSnapshot(client, BURNER, []);
    expect(initial.snapshot).toMatchObject({ userRole: 'agent', activated: true, spotBalances: [] });

    const warm = await fetchPredictionBurnerAccountSnapshot(client, BURNER, [], initial.snapshot ?? undefined);
    expect(warm.snapshot).toMatchObject({ userRole: 'agent', activated: true });
    expect(fetchUserRole).toHaveBeenCalledTimes(1);

    const cold = await fetchPredictionBurnerAccountSnapshot(client, BURNER, []);
    expect(cold.snapshot).toMatchObject({ userRole: 'missing', activated: false });

    fetchClearinghouseState.mockRejectedValueOnce(new Error('Clearinghouse unavailable'));
    fetchSpotClearinghouseState.mockRejectedValueOnce(new Error('Spot unavailable'));
    fetchFrontendOpenOrders.mockRejectedValueOnce(new Error('Orders unavailable'));
    const unavailable = await fetchPredictionBurnerAccountSnapshot(client, BURNER, [], initial.snapshot ?? undefined);
    expect(unavailable).toEqual({ snapshot: initial.snapshot, settledOutcomes: {}, ok: false });
    expect(unavailable.snapshot).toBe(initial.snapshot);
  });

  it('ignores settlement responses from the previous API when switching endpoints', async () => {
    const accountId = 'acc-endpoint-swap';
    setReadyAccount(accountId);
    const nextUrl = 'https://second.example';
    const nextSnapshot: BridgeConfigSnapshot = {
      ...SNAPSHOT,
      config: {
        ...SNAPSHOT.config!,
        predictions: { ...SNAPSHOT.config!.predictions!, apiUrl: nextUrl }
      }
    };
    (Repo as unknown as { __predRows: unknown[] }).__predRows.push({ id: 'active', accountId, status: 'settling' });
    const predictionsListBurners = jest.fn().mockResolvedValue([{ ...BURNER, alias: 'Predictions 1', createdAt: 1 }]);
    (buildWalletPredictionsSigner as jest.Mock).mockReturnValue({ predictionsListBurners });

    const settlement = { 5: { outcomeId: 5, settledPxBySide: ['1', '0'], settleFractionSide0: 1 } };
    let resolvePrevious!: (value: typeof settlement) => void;
    const previousRead = new Promise<typeof settlement>(resolve => {
      resolvePrevious = resolve;
    });
    const fetchOldSettlement = jest.fn((_ids: number[], _signal?: AbortSignal) => previousRead);
    const disposePrevious = jest.fn();
    const commonClient = {
      fetchClearinghouseState: jest.fn().mockResolvedValue({ marginSummary: { accountValue: '0' } }),
      fetchFrontendOpenOrders: jest.fn().mockResolvedValue([]),
      fetchUserRole: jest.fn()
    };
    (createPredictionVenueClient as jest.Mock)
      .mockReturnValueOnce({
        ...commonClient,
        fetchSpotClearinghouseState: jest.fn().mockResolvedValue({ balances: [{ coin: '+50', total: '4' }] }),
        fetchSettledOutcomesForHoldings: fetchOldSettlement,
        dispose: disposePrevious
      })
      .mockReturnValueOnce({
        ...commonClient,
        fetchSpotClearinghouseState: jest.fn().mockResolvedValue({ balances: [{ coin: 'USDC', total: '10' }] }),
        fetchSettledOutcomesForHoldings: jest.fn()
      });

    const { rerender } = renderHook(({ snapshot }) => usePredictionsExposureBootstrap(true, accountId, snapshot), {
      initialProps: { snapshot: SNAPSHOT }
    });
    await waitFor(() => expect(fetchOldSettlement).toHaveBeenCalledTimes(1));
    const previousSignal = fetchOldSettlement.mock.calls[0]?.[1];

    rerender({ snapshot: nextSnapshot });
    await waitFor(() =>
      expect(usePredictionsStore.getState()).toMatchObject({
        hydratedApiUrl: nextUrl,
        exposureHydrated: true,
        burnerSnapshots: { 0: { spotUsdcUsd: '10', holdings: [] } }
      })
    );

    expect(previousSignal?.aborted).toBe(true);
    await act(async () => {
      resolvePrevious(settlement);
      await previousRead;
    });
    expect(disposePrevious).toHaveBeenCalled();
    expect(usePredictionsStore.getState().settledOutcomes).toEqual({});
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('10');
  });

  it('re-resolves cold scalar settlements after fetchMarkets and aborts in-flight bootstrap on unmount', async () => {
    setReadyAccount('acc-scalar');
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

    const { unmount } = renderHook(() => usePredictionsExposureBootstrap(true, 'acc-scalar', SNAPSHOT));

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
    setReadyAccount('acc-api-b');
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
    const readStorage = async (keys: string[]) =>
      Object.fromEntries(keys.filter(key => key in disk).map(key => [key, disk[key]]));
    const readPreferences = jest.fn(readStorage);
    const getSpy = jest
      .spyOn(getStorageProvider(), 'get')
      .mockImplementation(keys => (keys.includes(scopeKey) ? readPreferences(keys) : readStorage(keys)));
    const notify = (key: string, change: { newValue?: unknown }) => {
      const { calls, results } = jest.mocked(browser.storage.onChanged.addListener).mock;
      calls.forEach(([listener], index) => {
        if (results[index]?.type === 'return') listener({ [key]: change }, 'local');
      });
    };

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
      }
      const beforeRecovery = usePredictionsStore.getState().prefsRecoveryGeneration;
      let releaseFirstRead!: (value: Record<string, unknown>) => void;
      let releaseSecondRead: ((value: Record<string, unknown>) => void) | undefined;
      const deleting = recovery === 'concurrent deletion';
      if (recovery === 'concurrent read' || deleting) {
        readPreferences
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
        readPreferences.mockRejectedValueOnce(new Error('temporary wallet preference read failure'));
      }
      if (recovery === 'timer') {
        readPreferences.mockRejectedValueOnce(new Error('temporary wallet preference retry failure'));
      }
      if (recovery === 'exhausted retries' || recovery === 'locked retries') {
        jest.useFakeTimers();
        readPreferences.mockRejectedValue(new Error('preference storage is still unavailable'));
      }
      const { unmount, rerender } = renderHook(
        ({ ready }) => usePredictionsExposureBootstrap(ready, account, snapshot),
        { initialProps: { ready: true } }
      );
      await act(async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });

      expect(readPreferences).toHaveBeenCalledTimes(1);
      expect(predictionsListBurners).not.toHaveBeenCalled();
      const prematureReady = usePredictionsStore.getState().prefsHydratedScopeKey;
      const writesPreferences = recovery === 'locked write' || recovery === 'rejected write';
      const exhausted = recovery === 'exhausted retries' || recovery === 'locked retries';
      let checkingBeforeCurrentRead: boolean | undefined;
      if (recovery === 'notification') {
        readPreferences.mockRejectedValue(new Error('preference reads still unavailable'));
        act(() => notify(scopeKey, { newValue: disk[scopeKey] }));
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
            act(() => notify(scopeKey, { newValue: undefined }));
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
      const readsBeforeRecovery = exhausted ? readPreferences.mock.calls.length : undefined;
      expect(readsBeforeRecovery).toBe(exhausted ? 5 : undefined);
      if (exhausted) {
        if (locked) {
          act(() => {
            useWalletStore.setState({ status: WalletStatus.Locked });
            rerender({ ready: false });
          });
        } else {
          readPreferences.mockImplementation(readStorage);
        }
        await act(async () => jest.advanceTimersByTimeAsync(60_000));
      } else if (!deleting) {
        if (recovery === 'notification') {
          readPreferences.mockResolvedValue({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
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
      expect(locked ? readPreferences.mock.calls.length : undefined).toBe(locked ? 5 : undefined);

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
