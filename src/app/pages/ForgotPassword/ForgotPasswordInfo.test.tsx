import React from 'react';

import { App } from '@capacitor/app';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { MobileBackBridge } from 'app/MobileBackBridge';
import { initMobileBackHandler, registerMobileBackHandler } from 'lib/mobile/back-handler';
import { navigate } from 'lib/woozie';

import ForgotPasswordInfo from './ForgotPasswordInfo';

jest.mock('@capacitor/app', () => ({
  App: { addListener: jest.fn(), minimizeApp: jest.fn() }
}));
jest.mock('lib/platform', () => ({
  isAndroid: () => false,
  isIOS: () => true,
  isMobile: () => true
}));
jest.mock('lib/store', () => ({
  selectIsLocked: (state: { locked: boolean }) => state.locked,
  useWalletStore: { getState: () => ({ locked: true }) }
}));

// `lib/woozie`'s real `navigate` depends on the woozie history/location stack
// and analytics side effects. Stub it so we can assert the exact route each
// callback pushes without touching that machinery.
jest.mock('lib/woozie', () => ({
  goBack: jest.fn(),
  HistoryAction: { Replace: 'replace' },
  navigate: jest.fn(),
  useLocation: () => ({ pathname: '/forgot-password-info', historyPosition: 2 })
}));

// The presentational screen pulls in react-i18next, icons, and the shared
// PageHeader/Message/Button chrome — none of which this container owns.
// Replace it with a lightweight stand-in that surfaces the two callbacks
// (`onClose`, `onSignOut`) as buttons so we can drive them directly and verify
// the wiring `ForgotPasswordInfo` provides.
jest.mock('screens/onboarding/forgot-password-flow/ForgotPasswordInfo', () => ({
  __esModule: true,
  default: ({ onClose, onSignOut }: { onClose: () => void; onSignOut: () => void }) => (
    <div data-testid="forgot-password-info-screen">
      <button type="button" data-testid="close" onClick={onClose}>
        close
      </button>
      <button type="button" data-testid="sign-out" onClick={onSignOut}>
        sign out
      </button>
    </div>
  )
}));

const mockNavigate = navigate as jest.Mock;

describe('ForgotPasswordInfo', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders the ForgotPasswordInfo screen', () => {
    render(<ForgotPasswordInfo />);

    expect(screen.getByTestId('forgot-password-info-screen')).toBeInTheDocument();
    // No navigation happens on mount — only in response to the callbacks.
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('navigates to /unlock when the screen requests close', () => {
    render(<ForgotPasswordInfo />);

    fireEvent.click(screen.getByTestId('close'));

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/unlock');
  });

  it('consumes iOS back on visible locked help and closes it to /unlock once', async () => {
    render(<MobileBackBridge />);
    const fallback = jest.fn(() => false);
    const unregister = registerMobileBackHandler(fallback);

    try {
      render(<ForgotPasswordInfo />);
      expect(screen.getByTestId('forgot-password-info-screen')).toBeVisible();
      await initMobileBackHandler();
      expect(App.addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
      const onBack = jest.mocked(App.addListener).mock.calls[0]?.[1];
      if (!onBack) throw new Error('Expected the Capacitor backButton listener');

      act(() => onBack({ canGoBack: true }));

      expect(mockNavigate.mock.calls).toEqual([['/unlock']]);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('navigates to /forgot-password when the screen requests sign out', () => {
    render(<ForgotPasswordInfo />);

    fireEvent.click(screen.getByTestId('sign-out'));

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/forgot-password');
  });

  it('keeps the two callbacks independent (close does not trigger sign out and vice versa)', () => {
    render(<ForgotPasswordInfo />);

    fireEvent.click(screen.getByTestId('close'));
    fireEvent.click(screen.getByTestId('sign-out'));

    expect(mockNavigate).toHaveBeenCalledTimes(2);
    expect(mockNavigate).toHaveBeenNthCalledWith(1, '/unlock');
    expect(mockNavigate).toHaveBeenNthCalledWith(2, '/forgot-password');
  });
});
