import { act, renderHook } from '@testing-library/react';

import {
  ITransactionStatus,
  type IPerpsTransfer,
  type IPredictionsTransfer,
  type ITransaction
} from 'lib/miden/db/types';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { useMarketDepositTracking } from './useMarketDepositTracking';

const mockMdtObservers: Array<{ next: (v: unknown) => void; error: (e: unknown) => void }> = [];
const mockMdtUnsubscribes: jest.Mock[] = [];
const mockMdtQueryFns: Array<() => Promise<unknown>> = [];

const mockRunSharedPerpsTransferReconcile = jest.fn(async (..._args: unknown[]) => ({ checked: 1, updated: 0 }));
const mockRunSharedPredictionsTransferReconcile = jest.fn(async (..._args: unknown[]) => ({ checked: 1, updated: 0 }));
const mockPerpsDispose = jest.fn();
const mockVenueClientDispose = jest.fn();
const mockGetPerpsTransfer = jest.fn(async (..._args: unknown[]) => undefined);
const mockGetPredictionsTransfer = jest.fn(async (..._args: unknown[]) => undefined);

const READY_SNAPSHOT = {
  status: 'ready',
  network: 'mainnet',
  geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } },
  config: {
    features: { perps: true, predictions: true },
    perps: { apiUrl: 'https://api.hyperliquid.xyz', isTestnet: false, platforms: { extension: true } },
    predictions: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      venue: 'hyperliquid-hip4',
      isTestnet: false,
      platforms: { extension: true }
    }
  }
} as unknown as BridgeConfigSnapshot;

let mockBridgeSnapshot: BridgeConfigSnapshot = READY_SNAPSHOT;

jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: jest.fn(
    (queryFn: () => Promise<unknown>, observer: { next: (v: unknown) => void; error: (e: unknown) => void }) => {
      mockMdtQueryFns.push(queryFn);
      mockMdtObservers.push(observer);
      const unsubscribe = jest.fn();
      mockMdtUnsubscribes.push(unsubscribe);
      return unsubscribe;
    }
  )
}));

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: { get: (...args: unknown[]) => mockGetPerpsTransfer(...args) },
  predictionsTransfers: { get: (...args: unknown[]) => mockGetPredictionsTransfer(...args) }
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockBridgeSnapshot
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: jest.fn(() => ({ fetchClearinghouseState: jest.fn(), dispose: mockPerpsDispose }))
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: jest.fn(() => ({ mockExchange: true }))
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: jest.fn(() => ({ perpsListBurners: jest.fn(async () => []) }))
}));

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: jest.fn(() => [])
}));

jest.mock('lib/perps/use-perps-transfer-reconciler', () => ({
  runSharedPerpsTransferReconcile: (...args: unknown[]) => mockRunSharedPerpsTransferReconcile(...args)
}));

jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: jest.fn(() => ({ fetchClearinghouseState: jest.fn(), dispose: mockVenueClientDispose }))
}));

jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn(() => ({ predictionsListBurners: jest.fn(async () => []) }))
}));

jest.mock('lib/predictions/funding/default-adapters', () => ({
  buildDefaultPredictionsFundingAdapters: jest.fn(() => [])
}));

jest.mock('lib/predictions/use-predictions-transfer-reconciler', () => ({
  runSharedPredictionsTransferReconcile: (...args: unknown[]) => mockRunSharedPredictionsTransferReconcile(...args)
}));

jest.mock('lib/one-click/tracking', () => ({
  reconcileOneClickSwaps: jest.fn(async () => undefined)
}));

function makeMarketDepositTx(
  venue: 'perps' | 'predictions',
  status: ITransactionStatus,
  rail: 'usdcx-cctp' | 'near-intents' = 'usdcx-cctp'
): ITransaction {
  return {
    id: `miden-${venue}-1`,
    type: 'bridged-send',
    accountId: 'acc-1',
    status,
    initiatedAt: 1,
    displayIcon: 'SEND',
    extraInputs: {
      marketDeposit: {
        venue,
        rail,
        transferId: `transfer-${venue}-1`,
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        amountUsd: '25'
      }
    }
  };
}

describe('useMarketDepositTracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMdtObservers.length = 0;
    mockMdtUnsubscribes.length = 0;
    mockMdtQueryFns.length = 0;
    mockBridgeSnapshot = READY_SNAPSHOT;
    usePerpsStore.getState().resetOnLock();
    usePredictionsStore.getState().resetOnLock();
  });

  it('runs an immediate reconcile pass when txStatus becomes Failed while a Perps or Predictions transfer row is still non-terminal', async () => {
    jest.useFakeTimers();
    try {
      const perpsTx = makeMarketDepositTx('perps', ITransactionStatus.Failed);
      renderHook(() => useMarketDepositTracking(perpsTx));

      const perpsRow: IPerpsTransfer = {
        id: 'transfer-perps-1',
        accountId: 'acc-1',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '25',
        midenTxId: 'miden-perps-1',
        createdAt: 1,
        updatedAt: 1
      };
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(perpsRow);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockRunSharedPerpsTransferReconcile).toHaveBeenCalledTimes(1);

      // One-shot on Failed Miden tx: advancing interval does not keep polling repeatedly.
      await act(async () => {
        jest.advanceTimersByTime(6_000);
        await Promise.resolve();
      });
      expect(mockRunSharedPerpsTransferReconcile).toHaveBeenCalledTimes(1);

      const predTx = makeMarketDepositTx('predictions', ITransactionStatus.Failed);
      renderHook(() => useMarketDepositTracking(predTx));

      const predRow: IPredictionsTransfer = {
        id: 'transfer-predictions-1',
        accountId: 'acc-1',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '25',
        midenTxId: 'miden-predictions-1',
        createdAt: 1,
        updatedAt: 1
      };
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(predRow);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockRunSharedPredictionsTransferReconcile).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
