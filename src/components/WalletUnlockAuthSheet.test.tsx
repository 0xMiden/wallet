import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { PlatformUnlockState } from 'lib/platform-auth/types';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';

import { WalletUnlockAuthSheet } from './WalletUnlockAuthSheet';

let mockIsExtension = true;
let mockIsMobile = false;
let mockAppEnv = { sidePanel: true, confirmWindow: false };
let mockSupport = true;
let mockPlatformState: PlatformUnlockState = {
  available: true,
  hasPassword: true,
  credential: { credentialId: 'AQIDBA', prfSalt: 'A'.repeat(43), backupEligible: true }
};
const mockPlatformUnlock = jest.fn(async () => ({ action: 'state' as const, state: mockPlatformState }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k })
}));
jest.mock('app/env', () => ({
  useOptionalAppEnv: () => mockAppEnv
}));
jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExtension,
  isMobile: () => mockIsMobile
}));
jest.mock('lib/platform-auth/capabilities', () => ({
  getPlatformUnlockSupport: () => Promise.resolve(mockSupport)
}));
jest.mock('lib/platform-auth/webauthn', () => ({
  getPlatformCredential: jest.fn()
}));
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: { platformUnlock: typeof mockPlatformUnlock }) => unknown) =>
    selector({ platformUnlock: mockPlatformUnlock })
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('WalletUnlockAuthSheet', () => {
  const mockGet = jest.mocked(getPlatformCredential);

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsExtension = true;
    mockIsMobile = false;
    mockAppEnv = { sidePanel: true, confirmWindow: false };
    mockSupport = true;
    mockPlatformState = {
      available: true,
      hasPassword: true,
      credential: { credentialId: 'AQIDBA', prfSalt: 'A'.repeat(43), backupEligible: true }
    };
    mockPlatformUnlock.mockResolvedValue({ action: 'state', state: mockPlatformState });
    mockGet.mockResolvedValue({ credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) });
  });

  it('submits password credentials with visibility toggle and shows passkey option in sidePanel', async () => {
    const onConfirm = jest.fn().mockResolvedValue(undefined);
    render(
      <WalletUnlockAuthSheet
        open
        onOpenChange={jest.fn()}
        title="Withdraw USDC"
        subtitle="Confirm withdrawal"
        accent="perps"
        onConfirm={onConfirm}
        passwordTestId="auth-password"
        confirmTestId="auth-confirm"
        passkeyTestId="auth-passkey"
      />
    );

    const passwordInput = screen.getByTestId('auth-password') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'show' }));
    expect(passwordInput.type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(passwordInput.type).toBe('password');

    fireEvent.change(passwordInput, { target: { value: 'secret-pw' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('auth-confirm'));
    });
    expect(onConfirm).toHaveBeenCalledWith({ credential: 'secret-pw' });

    const passkeyBtn = await screen.findByTestId('auth-passkey');
    await act(async () => {
      fireEvent.click(passkeyBtn);
    });
    expect(mockGet).toHaveBeenCalledWith('AQIDBA', 'A'.repeat(43), expect.any(AbortSignal));
    expect(onConfirm).toHaveBeenCalledWith({
      platformCredential: { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) }
    });
  });

  it('hides passkey option outside sidePanel/confirmWindow and maps canceled ceremonies cleanly', async () => {
    mockAppEnv = { sidePanel: false, confirmWindow: false };
    const { rerender } = render(
      <WalletUnlockAuthSheet
        open
        onOpenChange={jest.fn()}
        title="Withdraw USDC"
        subtitle="Confirm withdrawal"
        onConfirm={jest.fn()}
        passwordTestId="auth-password"
        confirmTestId="auth-confirm"
        passkeyTestId="auth-passkey"
      />
    );
    expect(mockPlatformUnlock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('auth-passkey')).not.toBeInTheDocument();

    mockAppEnv = { sidePanel: false, confirmWindow: true };
    rerender(
      <WalletUnlockAuthSheet
        open
        onOpenChange={jest.fn()}
        title="Withdraw USDC"
        subtitle="Confirm withdrawal"
        onConfirm={jest.fn()}
        passwordTestId="auth-password"
        confirmTestId="auth-confirm"
        passkeyTestId="auth-passkey"
      />
    );
    const passkeyBtn = await screen.findByTestId('auth-passkey');
    mockGet.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await act(async () => {
      fireEvent.click(passkeyBtn);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('passkeyCanceled');
  });

  it('renders PasscodeEntry on mobile without password or passkey UI', async () => {
    mockIsExtension = false;
    mockIsMobile = true;
    const onConfirm = jest.fn().mockResolvedValue(undefined);
    render(
      <WalletUnlockAuthSheet
        open
        onOpenChange={jest.fn()}
        title="Withdraw USDC"
        subtitle="Confirm withdrawal"
        onConfirm={onConfirm}
        passwordTestId="auth-password"
        confirmTestId="auth-confirm"
        passkeyTestId="auth-passkey"
      />
    );

    expect(screen.queryByTestId('auth-password')).not.toBeInTheDocument();
    expect(screen.queryByTestId('auth-passkey')).not.toBeInTheDocument();
    for (const digit of ['1', '2', '3', '4', '5', '6']) {
      fireEvent.click(screen.getByRole('button', { name: digit }));
    }
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({ credential: '123456' }));
  });
});
