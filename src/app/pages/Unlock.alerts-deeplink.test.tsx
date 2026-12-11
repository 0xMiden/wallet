import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { consumePendingAlertDeepLink, setPendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import { useAlertsStore } from 'lib/alerts/store';
import { deferred } from 'lib/epoch/testing/earn-locks';
import type { PlatformUnlockState } from 'lib/platform-auth/types';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import Unlock from './Unlock';

const mockUnlock = jest.fn();
const mockPlatformUnlock = jest.fn();
const mockNavigate = jest.fn();
const mockStore = new Map<string, unknown>();
const mockHasPasswordProtector = jest.fn(async () => true);
const mockBridgeSnapshot = { status: 'loading', network: 'mainnet' };
let mockExt = false;
let mockDesktop = false;
let mockMob = false;
let mockHasBioKey = false;
let mockConfirmWin = false;
let mockSidePanel = false;
let mockPlatformUnlockState: PlatformUnlockState = { available: false, hasPassword: false, credential: null };

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, mockStore.get(k)])),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) mockStore.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) mockStore.delete(k);
    }
  })
}));

jest.mock('lib/mobile/native-notifications', () => ({
  getCachedMobilePushToken: () => null,
  registerForMobilePushToken: jest.fn(),
  subscribeMobilePushTokenRefresh: () => () => undefined
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  ...jest.requireActual('lib/remote-config/use-feature-availability'),
  useBridgeConfigSnapshot: () => mockBridgeSnapshot
}));

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
jest.mock('app/hooks/usePlatformUnlock', () => ({
  usePlatformUnlock: () => ({
    state: mockPlatformUnlockState,
    loading: false,
    refresh: jest.fn()
  })
}));
jest.mock('lib/platform-auth/webauthn', () => ({ getPlatformCredential: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
jest.mock('lib/platform', () => ({
  isExtension: () => mockExt,
  isDesktop: () => mockDesktop,
  isMobile: () => mockMob
}));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args)
}));
jest.mock('app/env', () => ({
  openInFullPage: jest.fn(),
  useAppEnv: () => ({ compact: false, sidePanel: mockSidePanel, confirmWindow: mockConfirmWin })
}));
jest.mock('lib/biometric', () => ({
  hasHardwareKey: () => Promise.resolve(mockHasBioKey),
  checkBiometricAvailability: () => Promise.resolve({ biometryType: 'none' })
}));
jest.mock('lib/desktop/secure-storage', () => ({ hasHardwareKey: () => Promise.resolve(mockHasBioKey) }));
jest.mock('lib/miden/back/vault', () => ({
  Vault: { hasPasswordProtector: () => mockHasPasswordProtector() }
}));
jest.mock('lib/miden/front', () => {
  const R = require('react');
  return {
    __esModule: true,
    useMidenContext: () => ({ ready: true, unlock: mockUnlock, platformUnlock: mockPlatformUnlock }),
    readLocalStorage: (_key: string, fallback: unknown) => fallback,
    writeLocalStorage: () => true,
    useLocalStorage: (_key: string, initial: unknown) => R.useState(initial)
  };
});

function CoordinatorHarness() {
  const { useAlertsCoordinator } = jest.requireActual<typeof import('lib/alerts/useAlertsCoordinator')>(
    'lib/alerts/useAlertsCoordinator'
  );
  useAlertsCoordinator();
  return null;
}

describe('Unlock alert deep-link consumption', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStore.clear();
    mockExt = false;
    mockDesktop = false;
    mockMob = false;
    mockHasBioKey = false;
    mockConfirmWin = false;
    mockSidePanel = false;
    mockHasPasswordProtector.mockResolvedValue(true);
    mockPlatformUnlockState = { available: false, hasPassword: false, credential: null };
    useAlertsStore.getState().reset();
    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: null });
    window.location.hash = '#/';
    mockUnlock.mockResolvedValue(undefined);
    mockPlatformUnlock.mockResolvedValue({ action: 'unlock' });
  });

  it('consumes a valid pending alert deep-link after password unlock', async () => {
    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      alertId: 'alrt_1'
    });

    render(<Unlock />);
    const input = await screen.findByPlaceholderText('enterPassword');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'correct-horse-battery' } });
      fireEvent.click(screen.getByRole('button', { name: /unlock/i }));
    });

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin&alertId=alrt_1');
    });
  });

  it('falls back to / when no valid pending alert deep-link exists or link is expired', async () => {
    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      createdAt: Date.now() - 11 * 60 * 1000
    });

    render(<Unlock />);
    const input = await screen.findByPlaceholderText('enterPassword');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'correct-horse-battery' } });
      fireEvent.click(screen.getByRole('button', { name: /unlock/i }));
    });

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/');
    });
  });

  it('guards confirmWindow from consuming or overriding route on passkey and password unlock, and persists pendingMismatchAccount across extension reload', async () => {
    mockExt = true;
    mockConfirmWin = true;
    mockPlatformUnlockState = {
      available: true,
      hasPassword: true,
      credential: { credentialId: 'cred_1', prfSalt: 'salt_1' } as any
    };
    jest.mocked(getPlatformCredential).mockResolvedValue({
      credentialId: 'cred_1',
      prfOutput: 'prf_1'
    } as any);

    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      accountPublicKey: 'pk_mismatch_target',
      alertId: 'alrt_cw'
    });
    window.location.hash = '#/confirm-tx?id=42';

    const { rerender, unmount } = render(<Unlock />);
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'unlockWithPasskey' }));
    });
    await waitFor(() => expect(mockPlatformUnlock).toHaveBeenCalledTimes(1));
    expect(window.location.hash).toBe('#/confirm-tx?id=42');

    // Password unlock inside confirmWindow also preserves route and leaves pending link intact
    const input = await screen.findByPlaceholderText('enterPassword');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'pw-123456' } });
      fireEvent.click(screen.getByRole('button', { name: 'unlock' }));
    });
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(window.location.hash).toBe('#/confirm-tx?id=42');

    const preservedLink = await consumePendingAlertDeepLink();
    expect(preservedLink?.route).toBe('/perps/position/BTC?action=add-margin&alertId=alrt_cw');
    unmount();

    // Non-confirmWindow extension unlock sets hash, flushes pendingMismatchAccount, and survives simulated reload
    mockConfirmWin = false;
    mockSidePanel = true;
    useWalletStore.setState({ currentAccount: { publicKey: 'pk_active_wallet' } } as any);
    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      accountPublicKey: 'pk_mismatch_target',
      alertId: 'alrt_reload'
    });
    window.location.hash = '#/';
    render(<Unlock />);
    const input2 = await screen.findByPlaceholderText('enterPassword');
    await act(async () => {
      fireEvent.change(input2, { target: { value: 'pw-123456' } });
      fireEvent.click(screen.getByRole('button', { name: 'unlock' }));
    });
    await waitFor(() =>
      expect(window.location.hash).toBe('#/perps/position/BTC?action=add-margin&alertId=alrt_reload')
    );

    // Simulate extension reload wiping in-memory Zustand state before re-hydrating from storage
    useAlertsStore.getState().reset();
    expect(useAlertsStore.getState().pendingMismatchAccount).toBeNull();
    await useAlertsStore.getState().hydrate();
    expect(useAlertsStore.getState().pendingMismatchAccount).toBe('pk_mismatch_target');
    void rerender;
  });

  it('keeps the alert route when wallet readiness precedes the native unlock reply', async () => {
    mockMob = true;
    mockHasBioKey = true;
    const alertRoute = '/perps/position/BTC?action=add-margin';
    const reply = deferred<void>();
    const originalStatus = useWalletStore.getState().status;
    mockUnlock.mockReturnValueOnce(reply.promise);
    useWalletStore.setState({ status: WalletStatus.Locked });
    useAlertsStore.getState().setPreferences({ enabled: false, remotePushOptIn: false });
    await setPendingAlertDeepLink({ route: alertRoute, alertId: 'alrt_ready_before_reply' });

    const { unmount } = render(
      <>
        <CoordinatorHarness />
        <Unlock />
      </>
    );
    try {
      await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));

      await act(async () => {
        useWalletStore.setState({ status: WalletStatus.Ready });
      });

      await act(async () => {
        reply.resolve();
        await reply.promise;
      });

      await waitFor(() => expect(mockNavigate.mock.calls).toEqual([[`${alertRoute}&alertId=alrt_ready_before_reply`]]));
    } finally {
      reply.resolve();
      unmount();
      useWalletStore.setState({ status: originalStatus });
    }
  });

  it('falls back to home after hardware unlock when no alert link is pending', async () => {
    mockMob = true;
    mockHasBioKey = true;
    const originalStatus = useWalletStore.getState().status;
    useWalletStore.setState({ status: WalletStatus.Locked });
    try {
      render(<Unlock />);
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledTimes(1));
      expect(mockNavigate).toHaveBeenCalledWith('/');
    } finally {
      useWalletStore.setState({ status: originalStatus });
    }
  });

  it.each(['mobile', 'desktop'])(
    'does not consume a pending link when %s hardware unlock starts ready',
    async platform => {
      mockMob = platform === 'mobile';
      mockDesktop = platform === 'desktop';
      mockHasBioKey = true;
      const reply = deferred<void>();
      mockUnlock.mockReturnValueOnce(reply.promise);
      const originalStatus = useWalletStore.getState().status;
      const alertRoute = '/perps/position/BTC?action=add-margin';
      useWalletStore.setState({ status: WalletStatus.Ready });
      useAlertsStore.getState().setPreferences({ enabled: false, remotePushOptIn: false });
      await setPendingAlertDeepLink({ route: alertRoute, alertId: 'already_ready' });
      window.location.hash = '#/markets/spot';

      const { unmount } = render(
        <>
          <CoordinatorHarness />
          <Unlock />
        </>
      );
      try {
        await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(mockNavigate.mock.calls).toEqual([[`${alertRoute}&alertId=already_ready`]]));
        await act(async () => {
          reply.resolve();
          await reply.promise;
        });
        expect(mockNavigate.mock.calls).toEqual([[`${alertRoute}&alertId=already_ready`]]);
        expect(window.location.hash).toBe('#/markets/spot');
        expect(await consumePendingAlertDeepLink()).toBeNull();
      } finally {
        reply.resolve();
        unmount();
        useWalletStore.setState({ status: originalStatus });
      }
    }
  );

  it('guards confirmWindow on onRetryHardwareUnlock across rerender and consumes deep-link in normal window', async () => {
    mockExt = false;
    mockMob = true;
    mockHasBioKey = true;
    mockConfirmWin = false;
    mockHasPasswordProtector.mockResolvedValue(false);
    mockUnlock.mockRejectedValueOnce(new Error('cancelled')).mockResolvedValue(undefined);

    const { container, rerender, unmount } = render(<Unlock />);
    const retryBtn = await waitFor(() => {
      const btn = container.querySelector('#retry-biometric') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });

    // Update confirmWindow to true after initial mount so onRetryHardwareUnlock dependency array is also verified
    mockConfirmWin = true;
    rerender(<Unlock />);
    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      alertId: 'alrt_hw_cw'
    });

    await act(async () => {
      fireEvent.click(retryBtn);
      await Promise.resolve();
    });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/'));
    expect((await consumePendingAlertDeepLink())?.route).toBe(
      '/perps/position/BTC?action=add-margin&alertId=alrt_hw_cw'
    );
    unmount();

    // Normal window control: confirmWindow=false consumes pending alert deep-link and navigates to it
    mockConfirmWin = false;
    mockNavigate.mockClear();
    mockUnlock.mockRejectedValueOnce(new Error('cancelled')).mockResolvedValue(undefined);
    await setPendingAlertDeepLink({
      route: '/perps/position/BTC?action=add-margin',
      alertId: 'alrt_hw_norm'
    });
    const normRender = render(<Unlock />);
    const normRetry = await waitFor(() => {
      const btn = normRender.container.querySelector('#retry-biometric') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(normRetry);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin&alertId=alrt_hw_norm')
    );
    expect(await consumePendingAlertDeepLink()).toBeNull();
    normRender.unmount();
  });
});
