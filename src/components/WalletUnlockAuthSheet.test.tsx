import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { PlatformUnlockState } from 'lib/platform-auth/types';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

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
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual<typeof import('lib/telemetry/user-visible-error')>('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open: boolean;
    onOpenChange?: (next: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        <button type="button" data-testid="drawer-dismiss" onClick={() => onOpenChange?.(false)} />
        {children}
      </div>
    ) : null,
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

  it('forwards errorDiagnostics to PasscodeEntry on mobile passcode surface', () => {
    jest.useFakeTimers();
    try {
      mockIsExtension = false;
      mockIsMobile = true;
      jest.mocked(reportUserVisibleError).mockClear();
      const diagnostics = {
        kind: 'predictions_withdraw',
        predictionsWithdrawProducer: 'execute_withdraw_sheet',
        predictionsErrorCode: 'rate_limited'
      } as const;
      render(
        <WalletUnlockAuthSheet
          open
          onOpenChange={jest.fn()}
          title="Withdraw USDC"
          subtitle="Confirm withdrawal"
          error="Failed"
          errorId="predictionsWithdrawFailed"
          errorDiagnostics={diagnostics}
          onConfirm={jest.fn()}
        />
      );
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(reportUserVisibleError).toHaveBeenCalledWith('predictionsWithdrawFailed', 'passcode', diagnostics);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores aborted passkey rejection after close/reopen and does not block a new attempt', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let firstSignal!: AbortSignal;
    mockGet.mockImplementationOnce((_id, _salt, signal) => {
      firstSignal = signal!;
      return new Promise((_resolve, reject) => {
        rejectFirst = reject;
      });
    });

    const onConfirm = jest.fn().mockResolvedValue(undefined);
    const props = {
      onOpenChange: jest.fn(),
      title: 'Withdraw USDC',
      subtitle: 'Confirm withdrawal',
      onConfirm,
      passwordTestId: 'auth-password',
      confirmTestId: 'auth-confirm',
      passkeyTestId: 'auth-passkey'
    };

    const { rerender } = render(<WalletUnlockAuthSheet open {...props} />);
    const passkeyBtn = await screen.findByTestId('auth-passkey');
    fireEvent.click(passkeyBtn);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));

    // Closing while ceremony is pending aborts signal; late AbortError after close must not leak onto reopen.
    rerender(<WalletUnlockAuthSheet open={false} {...props} />);
    expect(firstSignal.aborted).toBe(true);

    // Reopen quickly BEFORE the stale aborted promise settles, and start a fresh passkey ceremony.
    let resolveSecond!: (value: { credentialId: string; prfSecret: string }) => void;
    mockGet.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSecond = resolve;
        })
    );
    rerender(<WalletUnlockAuthSheet open {...props} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    const reopenedPasskeyBtn = await screen.findByTestId('auth-passkey');
    fireEvent.click(reopenedPasskeyBtn);
    expect(mockGet).toHaveBeenCalledTimes(2);

    // Late rejection of the first aborted ceremony must not write passkeyCanceled or break the live attempt.
    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Completing the second ceremony succeeds cleanly.
    await act(async () => {
      resolveSecond({ credentialId: 'AQIDBA', prfSecret: 'C'.repeat(43) });
    });
    expect(onConfirm).toHaveBeenCalledWith({
      platformCredential: { credentialId: 'AQIDBA', prfSecret: 'C'.repeat(43) }
    });

    // Also verify rejecting after close followed by later reopen never surfaces passkeyCanceled.
    let rejectThird!: (reason?: unknown) => void;
    mockGet.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectThird = reject;
        })
    );
    fireEvent.click(await screen.findByTestId('auth-passkey'));
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(3));
    rerender(<WalletUnlockAuthSheet open={false} {...props} />);
    await act(async () => {
      rejectThird(new DOMException('Aborted', 'AbortError'));
    });
    rerender(<WalletUnlockAuthSheet open {...props} />);
    await waitFor(() => expect(screen.getByTestId('auth-password')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Dismissing via Drawer onOpenChange(false) while passkey + password visibility are active resets both synchronously.
    let rejectFourth!: (reason?: unknown) => void;
    let fourthSignal!: AbortSignal;
    mockGet.mockImplementationOnce((_id, _salt, signal) => {
      fourthSignal = signal!;
      return new Promise((_resolve, reject) => {
        rejectFourth = reject;
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'show' }));
    expect((screen.getByTestId('auth-password') as HTMLInputElement).type).toBe('text');
    fireEvent.click(await screen.findByTestId('auth-passkey'));
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(4));
    expect(screen.getByTestId('auth-passkey')).toBeDisabled();

    fireEvent.click(screen.getByTestId('drawer-dismiss'));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    expect(fourthSignal.aborted).toBe(true);
    // Even before parent updates open={false}, busy & visibility reset and a new passkey tap works immediately.
    expect((screen.getByTestId('auth-password') as HTMLInputElement).type).toBe('password');
    expect(screen.getByTestId('auth-passkey')).toBeEnabled();
    mockGet.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByTestId('auth-passkey'));
    expect(mockGet).toHaveBeenCalledTimes(5);
    await act(async () => {
      rejectFourth(new DOMException('Aborted', 'AbortError'));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
