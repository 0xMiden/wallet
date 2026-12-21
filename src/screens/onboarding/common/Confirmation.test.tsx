import React from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { OnboardingType } from 'screens/onboarding/types';

import { ConfirmationScreen } from './Confirmation';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// `react-i18next` pulls in the full i18n runtime. Stub `useTranslation` so
// `t(key)` echoes the key back, and additionally append the interpolated
// `count` (used by `biometricAttemptsRemaining`) so the computed
// "attempts remaining" value can be asserted. `Trans` renders its `i18nKey`.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) => (opts && opts.count !== undefined ? `${key}:${opts.count}` : key)
  }),
  Trans: ({ i18nKey }: { i18nKey: string }) => <>{i18nKey}</>
}));

// `Spinner` — replace the canonical, animated Spinner with a simple marker
// so the "creating" branch can be asserted without pulling in its rendering.
jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

// `Button` — render the title and forward the click so each handler wiring,
// the chosen variant, the loading and disabled states, and the forwarded `data-testid` can
// all be verified. Falls back to a `btn-<title>` test id when no explicit
// `data-testid` is provided (the password-fallback buttons).
jest.mock('components/Button', () => ({
  Button: ({
    title,
    onClick,
    variant,
    isLoading,
    disabled,
    tabIndex,
    ...rest
  }: {
    title: string;
    onClick?: () => void;
    variant?: string;
    isLoading?: boolean;
    disabled?: boolean;
    tabIndex?: number;
    'data-testid'?: string;
  }) => (
    <button
      data-testid={rest['data-testid'] ?? `btn-${title}`}
      data-variant={variant ?? 'default'}
      data-loading={isLoading ? 'true' : 'false'}
      data-tabindex={String(tabIndex)}
      disabled={disabled}
      onClick={onClick}
    >
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' }
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const renderComponent = (props: Partial<React.ComponentProps<typeof ConfirmationScreen>> = {}) =>
  render(<ConfirmationScreen {...props} />);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
const privateErrorFixture =
  'failure 0x1234abcd amount 42 abandon ability able about above absent absorb abstract absurd abuse access accident';
const dwellForError = () => {
  act(() => {
    jest.advanceTimersByTime(999);
  });
  expect(reportUserVisibleError).not.toHaveBeenCalled();
  act(() => {
    jest.advanceTimersByTime(1);
  });
};
const expectDisplayReport = (id: string, surface: string) => {
  expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  expect(reportUserVisibleError).toHaveBeenCalledWith(id, surface);
  expect(JSON.stringify(jest.mocked(reportUserVisibleError).mock.calls)).not.toContain(privateErrorFixture);
};

describe('ConfirmationScreen', () => {
  describe('creating (side-panel handoff) branch', () => {
    it('renders the spinner and creating copy while creating', () => {
      renderComponent({ creating: true });

      expect(screen.getByTestId('spinner')).toBeInTheDocument();
      expect(screen.getByText('creatingYourWallet')).toBeInTheDocument();
    });

    it('does not render the ready-state confirmation container while creating', () => {
      renderComponent({ creating: true });

      expect(screen.queryByTestId('onboarding-confirmation')).not.toBeInTheDocument();
      expect(screen.queryByTestId('onboarding-confirmation-submit')).not.toBeInTheDocument();
    });

    it('puts its test id on the creating panel', () => {
      renderComponent({ creating: true, 'data-testid': 'creating-panel' });

      expect(screen.getByTestId('creating-panel')).toHaveTextContent('creatingYourWallet');
    });

    it('shows the restoring copy, not the creating copy, for an import', () => {
      renderComponent({ creating: true, onboardingType: OnboardingType.Import });

      expect(screen.getByText('restoringYourWallet')).toBeInTheDocument();
      expect(screen.queryByText('creatingYourWallet')).not.toBeInTheDocument();
    });

    it('keeps the creating copy for an explicit Create onboardingType', () => {
      renderComponent({ creating: true, onboardingType: OnboardingType.Create });

      expect(screen.getByText('creatingYourWallet')).toBeInTheDocument();
      expect(screen.queryByText('restoringYourWallet')).not.toBeInTheDocument();
    });
  });

  describe('ready state (default, no error)', () => {
    it('renders the confirmation container with its test id', () => {
      renderComponent();
      expect(screen.getByTestId('onboarding-confirmation')).toBeInTheDocument();
    });

    it('renders the hero illustration, decorative and capped at 220px', () => {
      const { container } = renderComponent();
      const img = container.querySelector('img');
      expect(img).toHaveClass('max-w-[220px]');
      expect(img).toHaveAttribute('width', '621');
      expect(img).toHaveAttribute('height', '840');
      expect(img).toHaveAttribute('aria-hidden', 'true');
    });

    it('renders the translated ready heading and reminder copy', () => {
      renderComponent();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('yourWalletIsReady');
      expect(screen.getByText('recoveryPhraseSevenDayReminder')).toBeInTheDocument();
    });

    it('tells an import that opening the wallet finishes the restore, with no create reminder', () => {
      renderComponent({ onboardingType: OnboardingType.Import });

      expect(screen.getByText('finishRestoringOnOpen')).toBeInTheDocument();
      expect(screen.queryByText('recoveryPhraseSevenDayReminder')).not.toBeInTheDocument();
      expect(screen.queryByTestId('onboarding-confirmation-reminder')).not.toBeInTheDocument();
    });

    it('keeps the create reminder copy for an explicit Create onboardingType', () => {
      renderComponent({ onboardingType: OnboardingType.Create });

      expect(screen.getByText('recoveryPhraseSevenDayReminder')).toBeInTheDocument();
      expect(screen.queryByTestId('onboarding-confirmation-reminder')).not.toBeInTheDocument();
    });

    it('renders a single primary submit button titled "openWallet"', () => {
      renderComponent();
      const button = screen.getByTestId('onboarding-confirmation-submit');
      expect(button).toHaveTextContent('openWallet');
      expect(button).toHaveAttribute('data-variant', 'default');
      expect(button).toHaveAttribute('data-tabindex', '0');
    });

    it('does not render the error block when there is no biometric error', () => {
      renderComponent();
      expect(screen.queryByText('biometricFailed')).not.toBeInTheDocument();
    });

    it('does not render the password-fallback buttons in the default state', () => {
      renderComponent();
      expect(screen.queryByTestId('btn-continueWithPassword')).not.toBeInTheDocument();
      expect(screen.queryByTestId('btn-tryBiometricAgain')).not.toBeInTheDocument();
    });

    it('invokes onSubmit when the submit button is clicked', () => {
      const onSubmit = jest.fn();
      renderComponent({ onSubmit });

      fireEvent.click(screen.getByTestId('onboarding-confirmation-submit'));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('does not throw when clicked without an onSubmit handler', () => {
      renderComponent();
      expect(() => fireEvent.click(screen.getByTestId('onboarding-confirmation-submit'))).not.toThrow();
    });

    it('forwards the isLoading flag to the submit button', () => {
      renderComponent({ isLoading: true });
      expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveAttribute('data-loading', 'true');
    });

    it('reflects a non-loading submit button by default', () => {
      renderComponent();
      expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveAttribute('data-loading', 'false');
    });

    it('draws the outcome hero with the reminders and pins the CTA in the footer', () => {
      renderComponent();
      // The xl hero size: the screen's only heading, a step up from the page title.
      expect(screen.getByRole('heading', { level: 1 })).toHaveClass('text-hero-value', 'font-extrabold');
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('yourWalletIsReady');
      // The daily reminder line is gone; the seven-day subtitle is the only reminder.
      expect(screen.queryByTestId('onboarding-confirmation-reminder')).not.toBeInTheDocument();
      expect(screen.getByText('recoveryPhraseSevenDayReminder')).toHaveClass('text-balance');
      expect(screen.getByTestId('onboarding-confirmation-submit').closest('[data-slot="footer"]')).not.toBeNull();
    });
  });

  describe('hasError branch (error present, attempts below fallback threshold)', () => {
    it('shows the biometric failure message and remaining-attempts count', () => {
      renderComponent({ biometricError: 'boom', biometricAttempts: 1 });

      expect(screen.getByText('biometricFailed')).toBeInTheDocument();
      // MAX_BIOMETRIC_ATTEMPTS (3) - 1 = 2 remaining.
      expect(screen.getByText('biometricAttemptsRemaining:2')).toBeInTheDocument();
    });

    it('titles the primary button "retry" when in an error state', () => {
      renderComponent({ biometricError: 'boom', biometricAttempts: 2 });

      const button = screen.getByTestId('onboarding-confirmation-submit');
      expect(button).toHaveTextContent('retry');
      // 3 - 2 = 1 remaining.
      expect(screen.getByText('biometricAttemptsRemaining:1')).toBeInTheDocument();
    });

    it('does NOT treat biometricError as an error while attempts is still 0', () => {
      renderComponent({ biometricError: 'boom', biometricAttempts: 0 });

      expect(screen.queryByText('biometricFailed')).not.toBeInTheDocument();
      expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('openWallet');
    });

    it('does NOT show the error block when biometricError is null despite attempts > 0', () => {
      renderComponent({ biometricError: null, biometricAttempts: 2 });

      expect(screen.queryByText('biometricFailed')).not.toBeInTheDocument();
      expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('openWallet');
    });
  });

  describe('password-fallback branch (attempts reached the max)', () => {
    it('renders the continue-with-password and try-again buttons', () => {
      renderComponent({ biometricAttempts: 3 });

      const passwordBtn = screen.getByTestId('btn-continueWithPassword');
      const tryAgainBtn = screen.getByTestId('btn-tryBiometricAgain');

      expect(passwordBtn).toBeInTheDocument();
      expect(passwordBtn).toHaveAttribute('data-variant', 'default');
      expect(tryAgainBtn).toBeInTheDocument();
      expect(tryAgainBtn).toHaveAttribute('data-variant', 'secondary');
    });

    it('does not render the single submit button when the fallback is shown', () => {
      renderComponent({ biometricAttempts: 3 });
      expect(screen.queryByTestId('onboarding-confirmation-submit')).not.toBeInTheDocument();
    });

    it('shows the failure message but hides the remaining-attempts count at the threshold', () => {
      renderComponent({ biometricError: 'boom', biometricAttempts: 3 });

      expect(screen.getByText('biometricFailed')).toBeInTheDocument();
      expect(screen.queryByText(/biometricAttemptsRemaining/)).not.toBeInTheDocument();
    });

    it('invokes onSwitchToPassword when the continue-with-password button is clicked', () => {
      const onSwitchToPassword = jest.fn();
      renderComponent({ biometricAttempts: 3, onSwitchToPassword });

      fireEvent.click(screen.getByTestId('btn-continueWithPassword'));
      expect(onSwitchToPassword).toHaveBeenCalledTimes(1);
    });

    it('invokes onSubmit when the try-biometric-again button is clicked', () => {
      const onSubmit = jest.fn();
      renderComponent({ biometricAttempts: 3, onSubmit });

      fireEvent.click(screen.getByTestId('btn-tryBiometricAgain'));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('forwards the isLoading flag onto the try-again button only', () => {
      renderComponent({ biometricAttempts: 4, isLoading: true });

      expect(screen.getByTestId('btn-tryBiometricAgain')).toHaveAttribute('data-loading', 'true');
      expect(screen.getByTestId('btn-continueWithPassword')).toHaveAttribute('data-loading', 'false');
    });

    it('does not throw when fallback buttons are clicked without handlers', () => {
      renderComponent({ biometricAttempts: 3 });

      expect(() => {
        fireEvent.click(screen.getByTestId('btn-continueWithPassword'));
        fireEvent.click(screen.getByTestId('btn-tryBiometricAgain'));
      }).not.toThrow();
    });

    describe('recovery error (#630)', () => {
      it('renders the failure reason so a wiped wallet is explained, not silent', () => {
        renderComponent({ recoveryError: 'guardian not found' });

        // The reset that precedes registration is destructive; the reason must be
        // on screen rather than console-only, and selectable so it can be reported.
        expect(screen.getByText('guardian not found')).toBeInTheDocument();
      });

      it('offers Retry rather than Open Wallet while a recovery error is showing', () => {
        renderComponent({ recoveryError: 'boom' });

        expect(screen.queryByText('openWallet')).not.toBeInTheDocument();
      });

      it('renders nothing extra when there is no recovery error', () => {
        renderComponent({});

        expect(screen.queryByText('guardian not found')).not.toBeInTheDocument();
      });
    });

    describe('failure state copy', () => {
      // "Your wallet is ready" above a failure contradicts the reason shown under it.
      it('replaces the ready heading and reminders while a recovery error shows', () => {
        renderComponent({ recoveryError: 'boom' });

        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('smthWentWrong');
        expect(screen.queryByText('yourWalletIsReady')).not.toBeInTheDocument();
        expect(screen.queryByText('recoveryPhraseSevenDayReminder')).not.toBeInTheDocument();
        expect(screen.queryByText('recoveryPhraseDailyReminder')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('boom');
      });

      it('replaces the ready heading and reminders after a failed biometric attempt', () => {
        renderComponent({ biometricError: 'boom', biometricAttempts: 1 });

        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('smthWentWrong');
        expect(screen.queryByText('yourWalletIsReady')).not.toBeInTheDocument();
        expect(screen.queryByText('recoveryPhraseSevenDayReminder')).not.toBeInTheDocument();
        expect(screen.queryByText('recoveryPhraseDailyReminder')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('biometricFailed');
      });

      // The iOS E2E driver recognizes a failed create by this id and presses Retry through the submit button's id.
      it('marks the failure for E2E and keeps the Retry on the submit id', () => {
        renderComponent({ recoveryError: 'Failed to sync state' });

        expect(screen.getByTestId('onboarding-confirmation-failed')).toHaveTextContent('Failed to sync state');
        expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('retry');
      });

      it('has no failure mark while the wallet is ready', () => {
        renderComponent();

        expect(screen.queryByTestId('onboarding-confirmation-failed')).not.toBeInTheDocument();
      });

      it('announces a registration failure that is also a biometric attempt as one alert', () => {
        renderComponent({ recoveryError: 'hardware key rejected', biometricError: 'boom', biometricAttempts: 1 });

        const alerts = screen.getAllByRole('alert');
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toHaveTextContent('hardware key rejected');
        expect(alerts[0]).toHaveTextContent('biometricFailed');
      });
    });

    describe('while the action runs', () => {
      // Confirmation starts a destructive registration; a second tap must not start another.
      it('disables the submit button', () => {
        const onSubmit = jest.fn();
        renderComponent({ onSubmit, isLoading: true });

        const button = screen.getByTestId('onboarding-confirmation-submit');
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(onSubmit).not.toHaveBeenCalled();
      });

      it('disables the try-again button', () => {
        const onSubmit = jest.fn();
        renderComponent({ biometricAttempts: 3, onSubmit, isLoading: true });

        const button = screen.getByTestId('btn-tryBiometricAgain');
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(onSubmit).not.toHaveBeenCalled();
      });

      it('disables Continue with Password', () => {
        const onSwitchToPassword = jest.fn();
        renderComponent({ biometricAttempts: 3, onSwitchToPassword, isLoading: true });

        const button = screen.getByTestId('btn-continueWithPassword');
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(onSwitchToPassword).not.toHaveBeenCalled();
      });
    });
  });
});

describe('user-visible error reporting', () => {
  it('reports one display when recovery and biometric failures share a notice', () => {
    renderComponent({ recoveryError: privateErrorFixture, biometricError: privateErrorFixture, biometricAttempts: 1 });
    expect(screen.getByText('biometricFailed')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-recovery-error')).toHaveTextContent(privateErrorFixture);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    dwellForError();
    expectDisplayReport('raw_onboarding_recovery_failed', 'notice');
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('reports recovery failure using its site identity without leaking the message', () => {
    renderComponent({ recoveryError: privateErrorFixture });
    expect(screen.getByTestId('onboarding-recovery-error')).toHaveTextContent(privateErrorFixture);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    dwellForError();
    expectDisplayReport('raw_onboarding_recovery_failed', 'notice');
  });
  it('reports the translated biometric failure once', () => {
    renderComponent({ biometricError: privateErrorFixture, biometricAttempts: 1 });
    expect(screen.getByText('biometricFailed')).toBeInTheDocument();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    dwellForError();
    expectDisplayReport('biometricFailed', 'notice');
  });
  it.each([
    { creating: true, recoveryError: privateErrorFixture },
    { biometricError: privateErrorFixture, biometricAttempts: 0 },
    {}
  ])('does not report progress or ready state %j', props => {
    renderComponent(props);
    dwellForError();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
  it('cancels a recovery error episode unmounted before dwell', () => {
    const view = renderComponent({ recoveryError: privateErrorFixture });
    act(() => {
      jest.advanceTimersByTime(999);
    });
    view.unmount();
    dwellForError();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('reports an explicit recoveryErrorId instead of raw_onboarding_recovery_failed when provided', () => {
    renderComponent({ recoveryError: 'smthWentWrong', recoveryErrorId: 'smthWentWrong' });
    dwellForError();
    expect(reportUserVisibleError).toHaveBeenCalledWith('smthWentWrong', 'notice');
  });
});

describe('replacing an existing wallet (replacesExistingWallet)', () => {
  it('renders no replace-wallet warning or cancel action by default', () => {
    renderComponent();
    expect(screen.queryByTestId('onboarding-replace-wallet-warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-confirmation-cancel')).not.toBeInTheDocument();
  });

  it('shows honest erase warning, restore submit label, and back-to-unlock action when restoring over an existing wallet', () => {
    const onCancel = jest.fn();
    renderComponent({
      onboardingType: OnboardingType.Import,
      replacesExistingWallet: true,
      onCancel
    });

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('replaceWalletConfirmTitle');
    expect(screen.getByText('replaceWalletRestoreSubtitle')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-replace-wallet-warning')).toHaveTextContent('replaceWalletEraseWarning');
    expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('eraseAndRestoreWallet');

    const cancelButton = screen.getByTestId('onboarding-confirmation-cancel');
    expect(cancelButton).toHaveTextContent('backToUnlock');
    fireEvent.click(cancelButton);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('uses create replacement copy and eraseAndCreateWallet label for OnboardingType.Create', () => {
    renderComponent({
      onboardingType: OnboardingType.Create,
      replacesExistingWallet: true,
      onCancel: jest.fn()
    });

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('replaceWalletConfirmTitle');
    expect(screen.getByText('replaceWalletCreateSubtitle')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-replace-wallet-warning')).toHaveTextContent('replaceWalletEraseWarning');
    expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('eraseAndCreateWallet');
  });

  it('disables the back-to-unlock cancel button while registration is running', () => {
    const onCancel = jest.fn();
    renderComponent({
      onboardingType: OnboardingType.Import,
      replacesExistingWallet: true,
      onCancel,
      isLoading: true
    });

    const cancelButton = screen.getByTestId('onboarding-confirmation-cancel');
    expect(cancelButton).toBeDisabled();
    fireEvent.click(cancelButton);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('switches submit to retry while keeping back-to-unlock reachable after a failed replace attempt', () => {
    const onCancel = jest.fn();
    renderComponent({
      onboardingType: OnboardingType.Import,
      replacesExistingWallet: true,
      recoveryError: 'guardian unreachable',
      onCancel
    });

    expect(screen.getByTestId('onboarding-confirmation-failed')).toHaveTextContent('guardian unreachable');
    expect(screen.getByTestId('onboarding-confirmation-submit')).toHaveTextContent('retry');
    expect(screen.queryByTestId('onboarding-replace-wallet-warning')).not.toBeInTheDocument();

    const cancelButton = screen.getByTestId('onboarding-confirmation-cancel');
    expect(cancelButton).toHaveTextContent('backToUnlock');
    fireEvent.click(cancelButton);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
