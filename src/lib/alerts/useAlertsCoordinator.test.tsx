import React from 'react';

import { act, render, waitFor } from '@testing-library/react';

import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { registerPlatformNotificationSink } from './dispatcher';
import { buildAlertScopeKey, useAlertsStore } from './store';
import {
  evaluateActivePerpsMarketRules,
  evaluateActivePredictionMarketRules,
  evaluateActiveSpotRules,
  useAlertsCoordinator
} from './useAlertsCoordinator';

const mockRegisterDevice = jest.fn(async (..._args: unknown[]) => ({ registered: true, deviceId: 'dev_1' }));
const mockUnregisterDevice = jest.fn(async (..._args: unknown[]) => true);
const mockSyncRules = jest.fn(async (..._args: unknown[]) => ({ synced: 0 }));
const mockFetchInbox = jest.fn(async (..._args: unknown[]) => ({ items: [] }));
const mockAckInbox = jest.fn(async (..._args: unknown[]) => true);
const mockClearSession = jest.fn();

let mockSnapshot: any = {
  status: 'ready',
  network: 'mainnet',
  config: {
    features: { alertsPush: true },
    alerts: {
      serviceUrl: 'https://alerts.bread.example',
      platforms: { ios: true, android: true, extension: true, desktop: true }
    }
  }
};

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ ready: true })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'mainnet'
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockSnapshot
}));
jest.mock('lib/remote-config/availability', () => ({
  detectPerpsPlatform: () => 'extension',
  perpsTradeAvailability: () => ({ state: 'unavailable', reason: 'disabled' }),
  perpsCloseOnlyAvailability: () => ({ state: 'unavailable', reason: 'disabled' }),
  resolvePredictionsAvailability: () => ({ canOpenPredictions: false })
}));
jest.mock('./api-client', () => {
  const actual = jest.requireActual('./api-client');
  return {
    ...actual,
    sharedAlertsApiClient: {
      registerDevice: (...args: unknown[]) => mockRegisterDevice(...args),
      unregisterDevice: (...args: unknown[]) => mockUnregisterDevice(...args),
      syncRules: (...args: unknown[]) => mockSyncRules(...args),
      fetchInbox: (...args: unknown[]) => mockFetchInbox(...args),
      ackInbox: (...args: unknown[]) => mockAckInbox(...args),
      clearSession: () => mockClearSession(),
      getProfileId: () => 'prof_1'
    }
  };
});

function CoordinatorHarness() {
  useAlertsCoordinator();
  return null;
}

describe('useAlertsCoordinator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'pk_coord', name: 'Main' } as any,
      tokenPrices: {
        MIDEN: { price: 1.5, change24h: 0.1, percentageChange24h: 5, kind: 'market' }
      },
      tokenPricesStatus: 'ready'
    });
  });

  it('evaluates spot price rules with zero network requests when remote push is opted out', async () => {
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);

    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().addRule({
      id: 'spot_rule_1',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.2', tokenId: 'MIDEN' }
    });

    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    // Stale quote (>60s) must NOT trigger rule
    evaluateActiveSpotRules(scope, Date.now() - 120_000);
    expect(sink).not.toHaveBeenCalled();

    // Fresh quote triggers cleanly
    evaluateActiveSpotRules(scope, Date.now());

    expect(sink).toHaveBeenCalledTimes(1);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.status).toBe('triggered');
    expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);

    render(<CoordinatorHarness />);
    await act(async () => {
      await new Promise(r => setTimeout(r, 450));
    });
    // remotePushOptIn defaults false -> ZERO backend auth/device/rule calls!
    expect(mockRegisterDevice).not.toHaveBeenCalled();
    expect(mockSyncRules).not.toHaveBeenCalled();
  });

  it('registers device + syncs rules when remote push opted in, and unregisters upon opt-out', async () => {
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, privacyMode: 'private' });

    render(<CoordinatorHarness />);
    await waitFor(() => expect(mockRegisterDevice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockSyncRules).toHaveBeenCalledTimes(1));

    // Flip privacyMode to rich -> triggers re-registration when store reflects previous register
    act(() => {
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private'
      });
      useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
    });
    await waitFor(() => expect(mockRegisterDevice).toHaveBeenCalledTimes(2));

    // Turn off remotePushOptIn -> cleanly unregisters device
    act(() => {
      useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
    });
    await waitFor(() => expect(mockUnregisterDevice).toHaveBeenCalledTimes(1));

    // Non-crashing calls when Perps / Predictions stores empty
    evaluateActivePerpsMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
    evaluateActivePredictionMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
  });
});
