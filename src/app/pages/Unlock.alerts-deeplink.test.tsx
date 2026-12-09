import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { setPendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import type { PlatformUnlockState } from 'lib/platform-auth/types';

import Unlock from './Unlock';

const mockUnlock = jest.fn();
const mockPlatformUnlock = jest.fn();
const mockNavigate = jest.fn();
const mockStore = new Map<string, unknown>();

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

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
jest.mock('app/hooks/usePlatformUnlock', () => ({
  usePlatformUnlock: () => ({
    state: { available: false, hasPassword: false, credential: null } as PlatformUnlockState,
    loading: false,
    refresh: jest.fn()
  })
}));
jest.mock('lib/platform-auth/webauthn', () => ({ getPlatformCredential: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
jest.mock('lib/platform', () => ({
  isExtension: () => false,
  isDesktop: () => false,
  isMobile: () => false
}));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args)
}));
jest.mock('app/env', () => ({
  openInFullPage: jest.fn(),
  useAppEnv: () => ({ compact: false, sidePanel: false, confirmWindow: false })
}));
jest.mock('lib/biometric', () => ({
  hasHardwareKey: () => Promise.resolve(false),
  checkBiometricAvailability: () => Promise.resolve({ biometryType: 'none' })
}));
jest.mock('lib/miden/front', () => {
  const R = require('react');
  return {
    __esModule: true,
    useMidenContext: () => ({ unlock: mockUnlock, platformUnlock: mockPlatformUnlock }),
    readLocalStorage: (_key: string, fallback: unknown) => fallback,
    writeLocalStorage: () => true,
    useLocalStorage: (_key: string, initial: unknown) => R.useState(initial)
  };
});

describe('Unlock alert deep-link consumption', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStore.clear();
    mockUnlock.mockResolvedValue(undefined);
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
      expect(mockNavigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin');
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
});
