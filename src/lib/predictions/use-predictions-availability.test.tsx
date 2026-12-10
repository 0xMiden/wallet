import { act, renderHook } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';

import { usePredictionsAvailability } from './use-predictions-availability';

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: jest.fn()
}));

const mockSnapshot = (overrides: Partial<BridgeConfigSnapshot> = {}): BridgeConfigSnapshot => ({
  status: 'ready',
  network: 'mainnet',
  config: {
    features: { predictions: true },
    geo: {},
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 5,
      minOrderNotionalUsd: 10,
      termsVersion: '2026-12-01'
    }
  } as unknown as BridgeConfigSnapshot['config'],
  derived: null,
  lastFetch: null,
  geo: {
    state: 'ready',
    allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true }
  } as unknown as BridgeConfigSnapshot['geo'],
  ...overrides
});

describe('usePredictionsAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.setState({ hasAnyExposure: false, exposureChecking: false });
    useWalletStore.setState({ currentAccount: null });
  });

  it('resolves tradeAvailable vs closeOnly when geo blocked with exposure', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(mockSnapshot());
    const open = renderHook(() => usePredictionsAvailability()).result.current;
    expect(open.tradeAvailable).toBe(true);
    expect(open.closeOnly).toBe(false);
    expect(open.canOpenPredictions).toBe(true);

    act(() => {
      usePredictionsStore.setState({ hasAnyExposure: true, exposureChecking: false });
    });
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        geo: {
          state: 'ready',
          allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
        } as unknown as BridgeConfigSnapshot['geo']
      })
    );
    const closeOnly = renderHook(() => usePredictionsAvailability()).result.current;
    expect(closeOnly.tradeAvailable).toBe(false);
    expect(closeOnly.closeOnly).toBe(true);
    expect(closeOnly.canOpenPredictions).toBe(true);
  });

  it('fails closed when snapshot is unavailable', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(undefined as unknown as BridgeConfigSnapshot);
    const res = renderHook(() => usePredictionsAvailability()).result.current;
    expect(res.tradeAvailable).toBe(false);
    expect(res.canOpenPredictions).toBe(false);
    expect(res.configResolved).toBe(false);
  });

  it('detects apiUrlMismatch against default mainnet apiUrl when predictions config omits apiUrl', () => {
    const base = mockSnapshot();
    const basePred = (base.config as unknown as { predictions: Record<string, unknown> }).predictions;
    const { apiUrl: _omitted, ...predWithoutUrl } = basePred;
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        config: {
          ...(base.config as unknown as Record<string, unknown>),
          predictions: predWithoutUrl
        } as unknown as BridgeConfigSnapshot['config'],
        geo: {
          state: 'ready',
          allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
        } as unknown as BridgeConfigSnapshot['geo']
      })
    );
    act(() => {
      usePredictionsStore.setState({
        hasAnyExposure: true,
        exposureChecking: false,
        hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
      });
    });

    const mismatch = renderHook(() => usePredictionsAvailability()).result.current;
    expect(mismatch.closeOnly).toBe(false);
    expect(mismatch.canOpenPredictions).toBe(false);
    expect(mismatch.configResolved).toBe(false);
  });
});
