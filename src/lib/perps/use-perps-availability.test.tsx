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

  it('holds configResolved and closeOnly false while startup geo is pending, without delaying explicit config kill-switches', () => {
    usePerpsStore.setState({ hasAnyExposure: true, exposureChecking: false });

    for (const pendingGeo of [undefined, { state: 'loading' } as BridgeConfigSnapshot['geo']]) {
      jest.mocked(useBridgeConfigSnapshot).mockReturnValue(mockSnapshot({ geo: pendingGeo }));
      const pendingResult = renderHook(() => usePerpsAvailability()).result.current;
      expect(pendingResult.tradeAvailable).toBe(false);
      expect(pendingResult.closeOnly).toBe(false);
      expect(pendingResult.canOpenPerps).toBe(false);
      expect(pendingResult.configResolved).toBe(false);
    }

    // Explicit config kill-switch (features.perps: false) resolves immediately to Close-Only without waiting on geo.
    const baseCfg = mockSnapshot().config!;
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        config: {
          ...(baseCfg as unknown as Record<string, unknown>),
          features: { perps: false }
        } as unknown as BridgeConfigSnapshot['config'],
        geo: { state: 'loading' } as BridgeConfigSnapshot['geo']
      })
    );
    const killSwitchResult = renderHook(() => usePerpsAvailability()).result.current;
    expect(killSwitchResult.tradeAvailable).toBe(false);
    expect(killSwitchResult.closeOnly).toBe(true);
    expect(killSwitchResult.canOpenPerps).toBe(true);
    expect(killSwitchResult.configResolved).toBe(true);

    // Settled eligibility failure fails closed into Safe Mode when exposure exists.
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        geo: { state: 'failed' } as BridgeConfigSnapshot['geo']
      })
    );
    const failedGeoResult = renderHook(() => usePerpsAvailability()).result.current;
    expect(failedGeoResult.tradeAvailable).toBe(false);
    expect(failedGeoResult.closeOnly).toBe(true);
    expect(failedGeoResult.canOpenPerps).toBe(true);
    expect(failedGeoResult.configResolved).toBe(true);
  });

  it('forwards optional snapshot options such as { load: false } to useBridgeConfigSnapshot', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(mockSnapshot());
    renderHook(() => usePerpsAvailability({ load: false }));
    expect(useBridgeConfigSnapshot).toHaveBeenCalledWith({ load: false });
  });

  it('denies closeOnly and canOpenPerps when accountMismatch or apiUrlMismatch holds under stale exposure (including default mainnet apiUrl)', () => {
    const base = mockSnapshot();
    const basePerpsCfg = (base.config as unknown as { perps: Record<string, unknown> }).perps;
    const { apiUrl: _omittedApiUrl, ...perpsWithoutApiUrl } = basePerpsCfg;
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(
      mockSnapshot({
        config: {
          ...(base.config as unknown as Record<string, unknown>),
          perps: perpsWithoutApiUrl
        } as unknown as BridgeConfigSnapshot['config'],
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
        hasAnyExposure: true,
        exposureChecking: false,
        hydratedAccountPublicKey: 'miden-acc-a',
        hydratedApiUrl: 'https://api.hyperliquid.xyz'
      });
    });
    const acctMismatch = renderHook(() => usePerpsAvailability()).result.current;
    expect(acctMismatch.closeOnly).toBe(false);
    expect(acctMismatch.canOpenPerps).toBe(false);

    act(() => {
      usePerpsStore.setState({
        hydratedAccountPublicKey: 'miden-acc-b',
        hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
      });
    });
    const urlMismatch = renderHook(() => usePerpsAvailability()).result.current;
    expect(urlMismatch.closeOnly).toBe(false);
    expect(urlMismatch.canOpenPerps).toBe(false);
    expect(urlMismatch.configResolved).toBe(false);
  });
});
