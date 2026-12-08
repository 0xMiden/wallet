import { act, renderHook } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';

import { usePerpsAvailability } from './use-perps-availability';

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: jest.fn()
}));

const mockSnapshot = (overrides: Partial<BridgeConfigSnapshot> = {}): BridgeConfigSnapshot => ({
  status: 'ready',
  network: 'mainnet',
  config: {
    features: { perps: true },
    geo: {},
    perps: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: '2026-12-01'
    }
  } as unknown as BridgeConfigSnapshot['config'],
  derived: null,
  lastFetch: null,
  geo: {
    state: 'ready',
    allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: false }
  } as unknown as BridgeConfigSnapshot['geo'],
  ...overrides
});

describe('usePerpsAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.setState({ hasAnyExposure: false, exposureChecking: false });
    useWalletStore.setState({ currentAccount: null });
  });

  it('holds configResolved false while exposureChecking is active under geolock, without blocking full trade mode', () => {
    usePerpsStore.setState({ hasAnyExposure: false, exposureChecking: true });
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(mockSnapshot());
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(true);

    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        geo: {
          state: 'ready',
          allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
        } as unknown as BridgeConfigSnapshot['geo']
      })
    );
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(false);
  });

  it('fails closed when snapshot mock returns undefined', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(undefined as unknown as BridgeConfigSnapshot);
    const { result } = renderHook(() => usePerpsAvailability());
    expect(result.current.tradeAvailable).toBe(false);
    expect(result.current.closeOnly).toBe(false);
    expect(result.current.canOpenPerps).toBe(false);
    expect(result.current.recoveryAvailable).toBe(false);
    expect(result.current.configResolved).toBe(false);
  });

  it('enables full trade mode when endpoints, switches, platform, and geo permit', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(mockSnapshot());
    const { result } = renderHook(() => usePerpsAvailability());
    expect(result.current.tradeAvailable).toBe(true);
    expect(result.current.closeOnly).toBe(false);
    expect(result.current.canOpenPerps).toBe(true);
    expect(result.current.recoveryAvailable).toBe(true);
    expect(result.current.configResolved).toBe(true);
  });

  it('activates Close-Only Safe Mode when geolocked with exposure or active transfers while keeping recovery available', () => {
    usePerpsStore.setState({ hasAnyExposure: true });
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        geo: {
          state: 'ready',
          allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
        } as unknown as BridgeConfigSnapshot['geo']
      })
    );
    const { result } = renderHook(() => usePerpsAvailability());
    expect(result.current.tradeAvailable).toBe(false);
    expect(result.current.closeOnly).toBe(true);
    expect(result.current.canOpenPerps).toBe(true);
    expect(result.current.recoveryAvailable).toBe(true);

    // Cold resetOnLock() holds exposureChecking=true so geolocked configResolved stays false until bootstrap settles.
    act(() => {
      usePerpsStore.getState().resetOnLock();
    });
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(false);

    // Active non-terminal funding transfers also preserve Close-Only access even with $0 burner balance.
    act(() => {
      usePerpsStore.getState().setExposureChecking(false);
      usePerpsStore.getState().setHasActiveTransfers(true);
    });
    const activeTransferResult = renderHook(() => usePerpsAvailability()).result.current;
    expect(activeTransferResult.closeOnly).toBe(true);
    expect(activeTransferResult.canOpenPerps).toBe(true);
    expect(activeTransferResult.configResolved).toBe(true);
  });

  it('holds configResolved false under geolock when active account or apiUrl mismatches hydrated Perps scope', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        geo: {
          state: 'ready',
          allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
        } as unknown as BridgeConfigSnapshot['geo']
      })
    );

    act(() => {
      useWalletStore.setState({
        currentAccount: { publicKey: 'miden-acc-b', name: 'B', type: 0, hdIndex: 1, isPublic: false } as never
      });
      usePerpsStore.setState({
        exposureChecking: false,
        hydratedAccountPublicKey: 'miden-acc-a',
        hydratedApiUrl: 'https://api.hyperliquid.xyz'
      });
    });
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(false);

    // Matching account resolves; mismatched apiUrl keeps configResolved false until aligned.
    act(() => {
      usePerpsStore.setState({
        hydratedAccountPublicKey: 'miden-acc-b',
        hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
      });
    });
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(false);

    act(() => {
      usePerpsStore.setState({
        hydratedAccountPublicKey: 'miden-acc-b',
        hydratedApiUrl: 'https://api.hyperliquid.xyz'
      });
    });
    expect(renderHook(() => usePerpsAvailability()).result.current.configResolved).toBe(true);
  });
});
