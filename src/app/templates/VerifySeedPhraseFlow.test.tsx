import React from 'react';

import { App } from '@capacitor/app';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PROTECTOR_PROBE_DEADLINE_MS } from 'app/hooks/useHardwareProtector';
import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import { SubPageHeaderProvider } from 'components/ui/SubPageLayout';
import { SECRET_REVEAL_MS } from 'components/ui/TextField';
import { initMobileBackHandler } from 'lib/mobile/back-handler';
import { useEdgeSwipePauseHost } from 'lib/mobile/useEdgeSwipeBack';
import type { SeedPhraseStatus } from 'lib/shared/types';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import VerifySeedPhraseFlow from './VerifySeedPhraseFlow';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

// ---------------------------------------------------------------------------
// Mutable state the mocks read at call time (must be `mock`-prefixed for jest).
// ---------------------------------------------------------------------------
const mockRevealMnemonic = jest.fn();
const mockRemoveSeedPhrase = jest.fn();
const mockSeedState: { seedPhraseStatus?: SeedPhraseStatus } = {};
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (state: typeof mockSeedState) => SeedPhraseStatus | undefined) => selector(mockSeedState)
}));
// Hardware back runs through the real hook and registry; only the native listener is stubbed, so a
// test presses the handler the page registered under its deps (#1042).
let mockBackButton: ((payload?: { canGoBack?: boolean; source?: string }) => void) | undefined;
jest.mock('@capacitor/app', () => ({
  App: {
    addListener: jest.fn((event: string, callback: (payload?: { canGoBack?: boolean; source?: string }) => void) => {
      if (event === 'backButton') mockBackButton = callback;
      return Promise.resolve({ remove: jest.fn() });
    }),
    minimizeApp: jest.fn()
  }
}));
const mockHasHardwareProtector = jest.fn();
const mockHasPasswordProtector = jest.fn();
const mockCompleteWalletPrompt = jest.fn();
const mockNavigate = jest.fn();
const mockGoBack = jest.fn();
const mockHapticLight = jest.fn();
const mockHapticMedium = jest.fn();
const mockClipboardWrite = jest.fn();
const mockWriteSecret = jest.fn();
let mockIsMobile = false;
let mockIsAndroid = true;
let mockIsIOS = false;

// ---------------------------------------------------------------------------
// Module mocks. Each external/native dependency is replaced with a light stub
// so the flow renders in jsdom without pulling in Capacitor / wasm / woozie.
// ---------------------------------------------------------------------------
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ i18nKey }: { i18nKey: string }) => <>{i18nKey}</>
}));

// The native ScreenshotGuard plugin doesn't exist in jsdom, so the real hook
// would (correctly) keep the phrase hidden forever on the mobile path. This
// suite covers flow logic, not the guard — report the screen as protected.
jest.mock('lib/mobile/screenshot-guard', () => ({
  useScreenshotGuard: () => true
}));

jest.mock('components/Button', () => ({
  Button: ({
    onClick,
    title,
    disabled,
    isLoading,
    variant
  }: {
    onClick?: () => void;
    title: string;
    disabled?: boolean;
    isLoading?: boolean;
    variant?: string;
  }) => (
    <button onClick={onClick} disabled={disabled} data-loading={String(!!isLoading)} data-variant={variant}>
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary', Destructive: 'Destructive' }
}));

jest.mock('components/PageHeader', () => ({
  PageHeader: ({
    title,
    onBack,
    backDisabled,
    className
  }: {
    title: string;
    onBack?: () => void;
    backDisabled?: boolean;
    className?: string;
  }) => (
    <div data-testid="nav-header" className={className}>
      <span data-testid="nav-title">{title}</span>
      {onBack ? (
        <button data-testid="nav-back" disabled={backDisabled} onClick={backDisabled ? undefined : onBack}>
          back
        </button>
      ) : null}
    </div>
  )
}));

// Mobile passcode-protected vaults render the numpad instead of a password
// field. Mock it so we can drive its onChange/onSubmit callbacks.
let mockRenderActualPasscode = false;
jest.mock('components/PasscodeEntry', () => {
  const stub = {
    PasscodeEntry: ({
      onSubmit,
      onChange,
      error,
      isSubmitting
    }: {
      onSubmit: (code: string) => void;
      onChange: (code: string) => void;
      error?: string | null;
      isSubmitting?: boolean;
    }) => (
      <div>
        <span data-testid="passcode-error">{error ?? ''}</span>
        <span data-testid="passcode-submitting">{String(!!isSubmitting)}</span>
        <button data-testid="passcode-change" onClick={() => onChange('1')}>
          passcode-change
        </button>
        <button data-testid="passcode-submit" onClick={() => onSubmit('123456')}>
          passcode-submit
        </button>
      </div>
    )
  };
  return {
    PasscodeEntry: (
      props: import('components/PasscodeEntry').PasscodeEntryProps & { onChange: (code: string) => void }
    ) => {
      const RealPasscodeEntry =
        jest.requireActual<typeof import('components/PasscodeEntry')>('components/PasscodeEntry').PasscodeEntry;
      return (
        <>
          <stub.PasscodeEntry {...props} />
          {mockRenderActualPasscode && <RealPasscodeEntry {...props} />}
        </>
      );
    }
  };
});

jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

jest.mock('lib/ui/secret-clipboard', () => ({
  writeSecretToClipboard: (...args: unknown[]) => mockWriteSecret(...args)
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { Eye: 'Eye', EyeOff: 'EyeOff' }
}));

jest.mock('lib/miden/back/vault', () => ({
  Vault: {
    hasHardwareProtector: () => mockHasHardwareProtector(),
    hasPasswordProtector: () => mockHasPasswordProtector()
  }
}));

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ revealMnemonic: mockRevealMnemonic, removeSeedPhrase: mockRemoveSeedPhrase })
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticError: jest.fn(),
  hapticLight: () => mockHapticLight(),
  hapticMedium: () => mockHapticMedium()
}));

jest.mock('lib/platform', () => ({
  isMobile: () => mockIsMobile,
  isAndroid: () => mockIsAndroid,
  isIOS: () => mockIsIOS
}));

jest.mock('lib/wallet-prompts', () => ({
  completeWalletPrompt: (...args: unknown[]) => mockCompleteWalletPrompt(...args),
  WalletPromptType: { VerifySeedPhrase: 'verifySeedPhrase' }
}));

jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args),
  goBack: (...args: unknown[]) => mockGoBack(...args)
}));

// The quiz step delegates to the onboarding VerifySeedPhraseScreen. Mock it to
// expose the words it received plus a button that fires its onSubmit.
jest.mock('screens/onboarding/create-wallet-flow/VerifySeedPhrase', () => ({
  VerifySeedPhraseScreen: ({ seedPhrase, onSubmit }: { seedPhrase: string[]; onSubmit?: () => void }) => (
    <div data-testid="quiz-screen" data-words={seedPhrase.join(',')}>
      <button data-testid="quiz-submit" onClick={() => onSubmit?.()}>
        quiz-submit
      </button>
    </div>
  )
}));

const TWELVE = 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12';

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

// Render, then flush the Vault.hasHardwareProtector() promise so the warning
// view settles into a known hasHardwareProtector state.
const renderFlow = async () => {
  const utils = render(<VerifySeedPhraseFlow />);
  await flush();
  return utils;
};

const clickText = (text: string) => {
  fireEvent.click(screen.getByText(text));
};

describe('VerifySeedPhraseFlow', () => {
  beforeAll(async () => {
    mockIsMobile = true;
    await initMobileBackHandler();
  });

  beforeEach(() => {
    mockRenderActualPasscode = false;
    jest.clearAllMocks();
    mockIsMobile = false;
    mockIsAndroid = true;
    mockIsIOS = false;
    mockHasHardwareProtector.mockResolvedValue(false);
    mockHasPasswordProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue(TWELVE);
    mockCompleteWalletPrompt.mockResolvedValue(undefined);
    mockClipboardWrite.mockResolvedValue(undefined);
    mockWriteSecret.mockResolvedValue(undefined);
  });

  it('keeps the required backup flow open on hardware back and has no close action', async () => {
    mockIsMobile = true;
    render(<VerifySeedPhraseFlow required />);
    await flush();
    expect(within(screen.getByTestId('verify-seed-warning')).getByRole('status')).toHaveClass('mb-3');
    expect(screen.getByText('seedBackupRequiredBody')).toBeInTheDocument();
    expect(screen.queryByText('close')).not.toBeInTheDocument();
    hardwareBack();
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(screen.getByTestId('verify-seed-warning')).toBeInTheDocument();
  });

  it('keeps the quiz open and shows an error if saving fails', async () => {
    mockCompleteWalletPrompt.mockRejectedValueOnce(new Error('storage failed'));
    await reachReview();
    clickText('continue');
    fireEvent.click(screen.getByTestId('quiz-submit'));
    await screen.findByText('seedBackupSaveFailed');
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('seedBackupSaveFailed', 'inline');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('quiz-screen')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quiz-submit'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/'));
  });

  const presentCopyLabel = () =>
    screen.getByTestId('verify-seed-copy').querySelector('[data-copy-label] [data-present="true"]')!.textContent;

  // Presses the Android back button; the app minimizes only when no handler consumed the press.
  const hardwareBack = () => {
    expect(mockBackButton).toBeDefined();
    act(() => {
      mockBackButton!();
    });
    expect(App.minimizeApp).not.toHaveBeenCalled();
  };

  const reachReviewOnMobile = async () => {
    await renderFlow();
    clickText('continue');
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await screen.findByText('w1');
  };

  // #1042: hardware back does what the header back does on the step showing.
  it('hardware back on the warning leaves the flow', async () => {
    mockIsMobile = true;
    await renderFlow();
    hardwareBack();
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('hardware back on the auth step returns to the warning, as the header back does', async () => {
    mockIsMobile = true;
    await renderFlow();
    clickText('continue');
    expect(screen.getByTestId('verify-seed-auth')).toBeTruthy();
    hardwareBack();
    expect(screen.getByTestId('verify-seed-warning')).toBeTruthy();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('hardware back on the quiz step returns to the review, as the header back does', async () => {
    mockIsMobile = true;
    await reachReviewOnMobile();
    clickText('continue');
    expect(screen.getByTestId('verify-seed-quiz')).toBeTruthy();
    hardwareBack();
    expect(screen.getByTestId('verify-seed-review')).toBeTruthy();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('hardware back leaves once the phrase is removed while the auth step shows', async () => {
    mockIsMobile = true;
    const { rerender } = await renderFlow();
    clickText('continue');
    expect(screen.getByTestId('verify-seed-auth')).toBeTruthy();
    mockSeedState.seedPhraseStatus = 'removed';
    try {
      rerender(<VerifySeedPhraseFlow />);
      hardwareBack();
      expect(mockGoBack).toHaveBeenCalledTimes(1);
    } finally {
      mockSeedState.seedPhraseStatus = undefined;
    }
  });

  it('hardware back while the reveal is pending returns to the warning, and the phrase it returns is dropped', async () => {
    mockIsMobile = true;
    let resolveReveal: (v: string) => void = () => {};
    mockRevealMnemonic.mockImplementation(
      () =>
        new Promise<string>(res => {
          resolveReveal = res;
        })
    );
    await renderFlow();
    clickText('continue');
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await flush();
    expect(mockRevealMnemonic).toHaveBeenCalledTimes(1);
    hardwareBack();
    await act(async () => {
      resolveReveal(TWELVE);
      await Promise.resolve();
    });
    expect(screen.getByTestId('verify-seed-warning')).toBeTruthy();
    expect(screen.queryByTestId('verify-seed-review')).toBeNull();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('delegates idle warning iOS edge_swipe to parent and pauses parent swipe on auth/submit/required', async () => {
    mockIsMobile = true;
    mockIsAndroid = false;
    mockIsIOS = true;
    mockHasHardwareProtector.mockResolvedValue(false);

    function Host({ required = false }: { required?: boolean }) {
      const { paused, EdgeSwipePauseProvider } = useEdgeSwipePauseHost();
      return (
        <div data-testid="pause-host" data-paused={String(paused)}>
          <EdgeSwipePauseProvider>
            <VerifySeedPhraseFlow required={required} />
          </EdgeSwipePauseProvider>
        </div>
      );
    }

    const { rerender } = render(<Host />);
    await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
    expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'false');

    // Idle warning delegates native edge_swipe rather than calling onExit() directly.
    act(() => mockBackButton!({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();

    // Stepping into auth pauses parent edge swipe; native edge_swipe steps back to warning.
    clickText('continue');
    expect(screen.getByTestId('verify-seed-auth')).toBeInTheDocument();
    expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'true');
    act(() => mockBackButton!({ canGoBack: true, source: 'edge_swipe' }));
    expect(screen.getByTestId('verify-seed-warning')).toBeInTheDocument();
    expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'false');

    // Required mode keeps parent edge swipe paused on warning.
    rerender(<Host required />);
    expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'true');
    act(() => mockBackButton!({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  const reachReview = async () => {
    await renderFlow();
    clickText('continue');
    fireEvent.change(screen.getByLabelText('password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('continue'));
    await screen.findByTestId('verify-seed-review');
  };

  it('copies the phrase through the shared clipboard and confirms only once the write lands', async () => {
    await reachReview();

    await act(async () => {
      fireEvent.click(screen.getByTestId('verify-seed-copy'));
    });

    expect(mockWriteSecret).toHaveBeenCalledWith(TWELVE);
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    expect(presentCopyLabel()).toBe('copied');
  });

  it('keeps the copy label when the clipboard write is refused', async () => {
    mockWriteSecret.mockRejectedValue(new Error('write refused'));
    await reachReview();

    await act(async () => {
      fireEvent.click(screen.getByTestId('verify-seed-copy'));
    });

    expect(mockWriteSecret).toHaveBeenCalledTimes(1);
    expect(presentCopyLabel()).toBe('copyToClipboard');
  });

  it('disables the continue button while the hardware-protector probe is pending', async () => {
    // Never-resolving probe keeps hasHardwareProtector === null.
    mockHasHardwareProtector.mockReturnValue(new Promise(() => {}));
    render(<VerifySeedPhraseFlow />);

    expect((screen.getByText('continue') as HTMLButtonElement).disabled).toBe(true);
    // Warning view has no authError alert on first render.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // #1056: a failed hardware read is resolved through the password protector, never guessed.
  it('takes the password step when the hardware read fails and a password key exists', async () => {
    mockHasHardwareProtector.mockRejectedValue(new Error('hw-boom'));
    mockHasPasswordProtector.mockResolvedValue(true);
    await renderFlow();

    await waitFor(() => expect(screen.getByText('continue')).toBeEnabled());
    clickText('continue');
    expect(screen.getByTestId('verify-seed-auth')).toBeTruthy();
    expect(mockRevealMnemonic).not.toHaveBeenCalled();
  });

  it('reveals through the hardware protector when the hardware read fails and no password key exists', async () => {
    mockHasHardwareProtector.mockRejectedValue(new Error('hw-boom'));
    mockHasPasswordProtector.mockResolvedValue(false);
    await renderFlow();

    await waitFor(() => expect(screen.getByText('continue')).toBeEnabled());
    clickText('continue');
    await flush();
    expect(mockRevealMnemonic).toHaveBeenCalledWith(undefined);
    expect(screen.queryByTestId('verify-seed-auth')).toBeNull();
  });

  it.each([false, true])(
    'shows an error and offers no credential step when both protector reads fail (remove: %s)',
    async remove => {
      mockHasHardwareProtector.mockRejectedValue(new Error('hw-boom'));
      mockHasPasswordProtector.mockRejectedValue(new Error('pw-boom'));
      render(<VerifySeedPhraseFlow remove={remove} />);

      const notice = await screen.findByTestId('protector-probe-error');
      expect(within(notice).getByText('couldNotCheckUnlockMethod')).toBeInTheDocument();
      expect(screen.getByText('continue')).toBeDisabled();
      expect(screen.queryByTestId('verify-seed-auth')).toBeNull();
      expect(mockRevealMnemonic).not.toHaveBeenCalled();
    }
  );

  it('shows an error and no passcode entry on mobile when both protector reads fail', async () => {
    mockIsMobile = true;
    mockHasHardwareProtector.mockRejectedValue(new Error('hw-boom'));
    mockHasPasswordProtector.mockRejectedValue(new Error('pw-boom'));
    render(<VerifySeedPhraseFlow />);

    const notice = await screen.findByTestId('protector-probe-error');
    expect(within(notice).getByText('couldNotCheckUnlockMethod')).toBeInTheDocument();
    expect(screen.getByText('continue')).toBeDisabled();
    expect(screen.queryByTestId('verify-seed-auth')).toBeNull();
    expect(mockRevealMnemonic).not.toHaveBeenCalled();
  });

  it('shows the error with Retry when the protector probe does not answer in time, and Retry reaches the credential step (#1241)', async () => {
    jest.useFakeTimers();
    try {
      mockHasHardwareProtector.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValueOnce(false);
      mockHasPasswordProtector.mockResolvedValue(true);
      render(<VerifySeedPhraseFlow />);

      await act(async () => {
        jest.advanceTimersByTime(PROTECTOR_PROBE_DEADLINE_MS);
      });
      expect(screen.getByText('couldNotCheckUnlockMethod')).toBeInTheDocument();
      expect(screen.getByText('continue')).toBeDisabled();

      fireEvent.click(screen.getByTestId('protector-probe-retry'));
      await waitFor(() => expect(screen.getByText('continue')).toBeEnabled());
      expect(screen.queryByTestId('protector-probe-error')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('renders each step through SubPageLayout, its actions in the footer', async () => {
    await renderFlow();

    const warning = screen.getByTestId('verify-seed-warning');
    expect(warning.querySelector('[data-slot="body"]')).toHaveClass('px-4', 'gap-5');
    const footer = warning.querySelector('[data-slot="footer"]')!;
    expect(footer).toContainElement(screen.getByText('close'));
    expect(footer).toContainElement(screen.getByText('continue'));
    // The privacy note is the shared Hero, not a hand-styled heading.
    expect(screen.getByRole('heading', { level: 2, name: 'viewThisInPrivatePlace' })).toHaveClass('text-hero-name');
    expect(screen.getByText('anyoneWithRecoveryPhrase')).toHaveClass('text-muted');

    clickText('continue');
    const auth = screen.getByTestId('verify-seed-auth');
    expect(auth.querySelector('[data-slot="footer"]')).toContainElement(screen.getByText('continue'));
    expect(screen.getByRole('heading', { name: 'enterPassword' })).toHaveClass('text-row-title');
    expect(screen.getByLabelText('password')).toHaveAttribute('id', 'verify-seed-phrase-password');

    fireEvent.change(screen.getByLabelText('password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('continue'));
    const review = await screen.findByTestId('verify-seed-review');
    fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
    // The words sit on the shared fill; the copy action is a Pill.
    expect(screen.getByTestId('seed-word-0').closest('.bg-fill')).not.toBeNull();
    expect(screen.getByTestId('verify-seed-copy')).toHaveClass('rounded-full');
    expect(review.querySelector('[data-slot="footer"]')).toContainElement(screen.getByText('continue'));
  });

  it('labels the mobile passcode step with the 16px section title (#1279)', async () => {
    mockIsMobile = true;
    await renderFlow();
    clickText('continue');

    expect(screen.getByRole('heading', { name: 'enterYourPasscode' })).toHaveClass('text-row-title');
  });

  it('exits from the warning header back button', async () => {
    await renderFlow();
    fireEvent.click(screen.getByTestId('nav-back'));
    expect(mockHapticLight).toHaveBeenCalledTimes(1);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('gives the warning header its own horizontal padding', async () => {
    // PageHeader has no horizontal padding of its own — the page supplies it,
    // or the back button's hit area is clipped by an overflow-hidden ancestor.
    await renderFlow();
    expect(screen.getByTestId('nav-header')).toHaveClass('px-4');
  });

  it('exits from the warning close button', async () => {
    await renderFlow();
    clickText('close');
    expect(mockHapticLight).toHaveBeenCalledTimes(1);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('goes to the desktop password step when no hardware protector is present', async () => {
    mockIsMobile = false;
    await renderFlow();
    clickText('continue');
    expect(mockHapticMedium).toHaveBeenCalledTimes(1);
    expect(screen.getByText('enterPassword')).toBeTruthy();
    // Password empty -> submit disabled.
    expect((screen.getByText('continue') as HTMLButtonElement).disabled).toBe(true);
  });

  it('returns to the warning step from the auth header back button', async () => {
    await renderFlow();
    clickText('continue');
    fireEvent.click(screen.getByTestId('nav-back'));
    // Back on the warning step: the private-place heading is shown again.
    expect(screen.getByText('viewThisInPrivatePlace')).toBeTruthy();
  });

  it('reveals the phrase with a typed password and advances to review', async () => {
    await renderFlow();
    clickText('continue');

    const input = screen.getByPlaceholderText('********') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'my-password' } });

    const submit = screen.getByText('continue') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await flush();

    expect(mockRevealMnemonic).toHaveBeenCalledWith('my-password');
    // Review step lists all 12 words once shown.
    fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
    expect(screen.getByText('w1')).toBeTruthy();
    expect(screen.getByText('w12')).toBeTruthy();
  });

  describe('masking the phrase', () => {
    const openReview = async () => {
      await renderFlow();
      clickText('continue');
      fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'my-password' } });
      fireEvent.click(screen.getByText('continue'));
      await flush();
      await screen.findByTestId('verify-seed-review');
    };

    it('off mobile the phrase is not in the DOM while masked, and Show reveals it', async () => {
      await openReview();

      expect(screen.queryByTestId('seed-word-0')).toBeNull();
      expect(screen.queryByText('w1')).toBeNull();
      const toggle = screen.getByTestId('seed-reveal-toggle');
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(toggle).toHaveTextContent('show');

      fireEvent.click(toggle);

      expect(screen.getByTestId('seed-word-0')).toHaveTextContent('w1');
      expect(toggle).toHaveAttribute('aria-pressed', 'true');
      expect(toggle).toHaveTextContent('hide');
    });

    it('off mobile the phrase hides again when the window loses focus', async () => {
      await openReview();
      fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
      expect(screen.getByTestId('seed-word-0')).toBeInTheDocument();

      act(() => {
        window.dispatchEvent(new Event('blur'));
      });

      expect(screen.queryByTestId('seed-word-0')).toBeNull();
    });

    // Only a revealed private key hides itself on a timer; a phrase is being written down.
    it('off mobile a shown phrase stays on screen past SECRET_REVEAL_MS', async () => {
      await openReview();
      jest.useFakeTimers();
      try {
        fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
        act(() => {
          jest.advanceTimersByTime(SECRET_REVEAL_MS + 1);
        });
        expect(screen.getByTestId('seed-word-0')).toHaveTextContent('w1');
        expect(screen.getByTestId('seed-reveal-toggle')).toHaveAttribute('aria-pressed', 'true');
      } finally {
        jest.useRealTimers();
      }
    });

    it('off mobile the phrase hides again when the document is hidden', async () => {
      await openReview();
      fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
      expect(screen.getByTestId('seed-word-0')).toBeInTheDocument();

      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      } finally {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      }

      expect(screen.queryByTestId('seed-word-0')).toBeNull();
    });

    it('on mobile the phrase shows at once with no Show control', async () => {
      mockIsMobile = true;
      mockHasHardwareProtector.mockResolvedValue(true);
      await renderFlow();
      clickText('continue');
      await flush();
      await screen.findByTestId('verify-seed-review');

      expect(screen.getByTestId('seed-word-0')).toHaveTextContent('w1');
      expect(screen.queryByTestId('seed-reveal-toggle')).toBeNull();
    });
  });

  it('submits the desktop password form via its onSubmit handler', async () => {
    await renderFlow();
    clickText('continue');

    const input = screen.getByPlaceholderText('********') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'form-pass' } });
    // Submit through the <form> element rather than the button.
    fireEvent.submit(input.closest('form')!);
    await flush();

    expect(mockRevealMnemonic).toHaveBeenCalledWith('form-pass');
  });

  it('surfaces a form error after a failed password unlock', async () => {
    mockRevealMnemonic.mockRejectedValue(new Error('bad password'));
    await renderFlow();
    clickText('continue');

    const input = screen.getByPlaceholderText('********') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByText('continue'));

    // The catch waits 300ms before setError; waitFor polls until it lands.
    await waitFor(() => expect(screen.getByTestId('verify-seed-password-error')).toHaveTextContent('bad password'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_seed_verification_reveal_failed', 'field');
    // The shared TextField marks the field itself invalid, not just the caption.
    expect(input).toHaveAttribute('aria-invalid', 'true');
    // Still on the auth step; no review words rendered.
    expect(screen.queryByText('w1')).toBeNull();
  });

  it('drives the mobile passcode numpad to reveal the phrase', async () => {
    mockIsMobile = true;
    await renderFlow();
    clickText('continue');

    // No password field in the mobile passcode flow.
    expect(screen.queryByPlaceholderText('********')).toBeNull();
    expect(screen.getByText('enterYourPasscode')).toBeTruthy();

    fireEvent.click(screen.getByTestId('passcode-change'));
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await flush();

    expect(mockRevealMnemonic).toHaveBeenCalledWith('123456');
    expect(screen.getByText('w1')).toBeTruthy();
  });

  it('ignores a second submit while a reveal is already in flight', async () => {
    mockIsMobile = true;
    let resolveReveal: (v: string) => void = () => {};
    mockRevealMnemonic.mockImplementation(
      () =>
        new Promise<string>(res => {
          resolveReveal = res;
        })
    );
    await renderFlow();
    clickText('continue');

    // First submit starts the (still pending) reveal.
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await flush();
    // Second submit hits the `isSubmitting` guard and is a no-op.
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await flush();

    expect(mockRevealMnemonic).toHaveBeenCalledTimes(1);
    // isSubmitting is reflected onto the PasscodeEntry.
    expect(screen.getByTestId('passcode-submitting')).toHaveTextContent('true');

    await act(async () => {
      resolveReveal(TWELVE);
      await Promise.resolve();
    });
  });

  it('returns to the warning step from the mobile auth header back button', async () => {
    mockIsMobile = true;
    await renderFlow();
    clickText('continue');
    expect(screen.getByText('enterYourPasscode')).toBeTruthy();

    fireEvent.click(screen.getByTestId('nav-back'));
    expect(screen.getByText('viewThisInPrivatePlace')).toBeTruthy();
  });

  it('starts the next auth entry clean after a reveal is abandoned mid-submit', async () => {
    let resolveStale: (v: string) => void = () => undefined;
    mockRevealMnemonic.mockImplementationOnce(
      () =>
        new Promise<string>(res => {
          resolveStale = res;
        })
    );
    await renderFlow();
    clickText('continue');
    fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'pw1' } });
    fireEvent.click(screen.getByText('continue'));
    await flush();

    fireEvent.click(screen.getByTestId('nav-back'));
    await act(async () => {
      resolveStale(TWELVE);
      await Promise.resolve();
    });
    await flush();

    clickText('continue');
    const input = screen.getByPlaceholderText('********') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'x' } });
    await flush();
    fireEvent.change(input, { target: { value: '' } });
    await flush();

    expect(screen.queryByTestId('verify-seed-password-error')).toBeNull();
  });

  // Backing out abandons the reveal: a reveal that settles afterwards must not move the
  // flow on, or leave its error behind for the next attempt.
  it.each([false, true])(
    'stays on the warning when the reveal resolves after the auth back arrow (mobile: %s)',
    async mobile => {
      mockIsMobile = mobile;
      let resolveReveal: (v: string) => void = () => undefined;
      mockRevealMnemonic.mockImplementation(
        () =>
          new Promise<string>(res => {
            resolveReveal = res;
          })
      );
      await renderFlow();
      clickText('continue');
      if (mobile) {
        fireEvent.click(screen.getByTestId('passcode-submit'));
      } else {
        fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'my-password' } });
        fireEvent.click(screen.getByText('continue'));
      }
      await flush();

      fireEvent.click(screen.getByTestId('nav-back'));
      await act(async () => {
        resolveReveal(TWELVE);
        await Promise.resolve();
      });
      await flush();

      expect(screen.getByTestId('verify-seed-warning')).toBeTruthy();
      expect(screen.queryByTestId('verify-seed-review')).toBeNull();
    }
  );

  // The generation bump only drops the reveal it was raised against; a fresh
  // attempt started after it must still succeed normally.
  it('reveals with a fresh password after a reveal abandoned by the back arrow resolves late', async () => {
    let resolveStale: (v: string) => void = () => undefined;
    mockRevealMnemonic.mockImplementationOnce(
      () =>
        new Promise<string>(res => {
          resolveStale = res;
        })
    );
    await renderFlow();
    clickText('continue');
    fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'pw1' } });
    fireEvent.click(screen.getByText('continue'));
    await flush();

    fireEvent.click(screen.getByTestId('nav-back'));
    await act(async () => {
      resolveStale(TWELVE);
      await Promise.resolve();
    });
    await flush();

    clickText('continue');
    fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'pw2' } });
    fireEvent.click(screen.getByText('continue'));
    await flush();

    expect(mockRevealMnemonic).toHaveBeenCalledWith('pw2');
    expect(screen.getByTestId('verify-seed-review')).toBeTruthy();
  });

  // Pins the unguarded finally: a rejected reveal abandoned by the back arrow still releases
  // isSubmitting, so the warning's Continue re-opens a clean auth step.
  it('releases the flow after a rejected reveal abandoned by the back arrow', async () => {
    mockRevealMnemonic.mockRejectedValueOnce(new Error('bad password'));
    await renderFlow();
    clickText('continue');
    fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByText('continue'));
    await flush();

    // The catch is now inside its 300ms delay.
    fireEvent.click(screen.getByTestId('nav-back'));
    await act(async () => {
      await new Promise(res => setTimeout(res, 350));
    });

    clickText('continue');
    expect(screen.getByTestId('verify-seed-auth')).toBeTruthy();
    // Before typing: the field's onChange clears errors, which would hide a stale one.
    expect(screen.queryByTestId('verify-seed-password-error')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'again' } });
    expect((screen.getByText('continue') as HTMLButtonElement).disabled).toBe(false);
  });

  // Helpers, not inline branches: eslint's no-conditional-expect flags an `expect` that is
  // a syntactic descendant of an `if` inside the test body, even when only one arm ever runs.
  const submitWrongCredential = (mobile: boolean) => {
    if (mobile) {
      fireEvent.click(screen.getByTestId('passcode-submit'));
    } else {
      fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'wrong' } });
      fireEvent.click(screen.getByText('continue'));
    }
  };

  const expectCredentialErrorShown = (mobile: boolean) =>
    waitFor(() =>
      expect(screen.getByTestId(mobile ? 'passcode-error' : 'verify-seed-password-error')).toHaveTextContent(
        'bad password'
      )
    );

  const expectAuthStartsClean = (mobile: boolean) => {
    if (mobile) {
      expect(screen.getByTestId('passcode-error')).toHaveTextContent('');
    } else {
      expect(screen.queryByTestId('verify-seed-password-error')).toBeNull();
      expect((screen.getByPlaceholderText('********') as HTMLInputElement).value).toBe('');
      expect((screen.getByText('continue') as HTMLButtonElement).disabled).toBe(true);
    }
  };

  // eslint-disable-next-line jest/expect-expect -- assertions live in expectCredentialErrorShown/expectAuthStartsClean
  it.each([false, true])(
    'starts the next attempt clean after an error that landed before the auth back arrow (mobile: %s)',
    async mobile => {
      mockIsMobile = mobile;
      mockRevealMnemonic.mockRejectedValueOnce(new Error('bad password'));
      await renderFlow();
      clickText('continue');
      submitWrongCredential(mobile);
      await expectCredentialErrorShown(mobile);

      fireEvent.click(screen.getByTestId('nav-back'));
      clickText('continue');

      expectAuthStartsClean(mobile);
    }
  );

  it('drops a hardware unlock failure that settles after the flow is closed', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    let rejectReveal: (err: Error) => void = () => undefined;
    mockRevealMnemonic.mockImplementation(
      () =>
        new Promise<string>((_res, rej) => {
          rejectReveal = rej;
        })
    );
    await renderFlow();
    clickText('continue');
    await flush();

    clickText('close');
    await act(async () => {
      rejectReveal(new Error('device locked'));
      await Promise.resolve();
    });
    await flush();

    expect(mockGoBack).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reveals immediately via the hardware protector, skipping the auth step', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    await renderFlow();
    clickText('continue');
    await flush();

    expect(mockHapticMedium).toHaveBeenCalledTimes(1);
    expect(mockRevealMnemonic).toHaveBeenCalledWith(undefined);
    // Straight to review, no password prompt.
    expect(screen.queryByText('enterPassword')).toBeNull();
    fireEvent.click(screen.getByTestId('seed-reveal-toggle'));
    expect(screen.getByText('w1')).toBeTruthy();
  });

  it('shows an inline alert when the hardware unlock fails (Error)', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockRejectedValue(new Error('device locked'));
    await renderFlow();
    clickText('continue');
    await flush();

    // Stays on warning with the error alert populated.
    expect(screen.getByRole('alert')).toHaveTextContent('device locked');
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_seed_verification_reveal_failed', 'notice');
    expect(screen.getByText('viewThisInPrivatePlace')).toBeTruthy();
  });

  it('stringifies non-Error hardware unlock rejections in the alert', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockRejectedValue('boom-string');
    await renderFlow();
    clickText('continue');
    await flush();

    expect(screen.getByRole('alert')).toHaveTextContent('boom-string');
  });

  it('advances review -> quiz and completes the flow', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    await renderFlow();
    clickText('continue');
    await flush();

    // Review step: continue to the quiz.
    clickText('continue');
    const quiz = screen.getByTestId('quiz-screen');
    expect(quiz.getAttribute('data-words')).toBe('w1,w2,w3,w4,w5,w6,w7,w8,w9,w10,w11,w12');

    fireEvent.click(screen.getByTestId('quiz-submit'));
    await flush();

    expect(mockHapticMedium).toHaveBeenCalledTimes(2); // warning-continue + complete
    expect(mockCompleteWalletPrompt).toHaveBeenCalledWith('verifySeedPhrase');
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('returns from the quiz step to review via the header back button', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    await renderFlow();
    clickText('continue');
    await flush();
    clickText('continue');
    expect(screen.getByTestId('quiz-screen')).toBeTruthy();

    fireEvent.click(screen.getByTestId('nav-back'));
    // Back on review: the review body text is shown and quiz screen is gone.
    expect(screen.getByText('verifySeedPhraseReviewBody')).toBeTruthy();
    expect(screen.queryByTestId('quiz-screen')).toBeNull();
  });

  it('exits from the review header back button', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    await renderFlow();
    clickText('continue');
    await flush();

    fireEvent.click(screen.getByTestId('nav-back'));
    expect(mockHapticLight).toHaveBeenCalledTimes(1);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('resets to the warning step when the revealed phrase is not 12 words', async () => {
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue('only three words');
    await renderFlow();
    clickText('continue');
    await flush();

    // The guard effect bounces an invalid-length phrase back to the warning step.
    expect(screen.getByText('viewThisInPrivatePlace')).toBeTruthy();
    expect(screen.queryByTestId('quiz-screen')).toBeNull();
  });

  it('clears the passcode error via the numpad onChange', async () => {
    mockRenderActualPasscode = true;
    mockIsMobile = true;
    mockRevealMnemonic.mockRejectedValue(new Error('nope'));
    await renderFlow();
    clickText('continue');

    // Trigger a failed submit so a form error is registered, then clear it.
    fireEvent.click(screen.getByTestId('passcode-submit'));
    await waitFor(() => expect(screen.getByTestId('passcode-error')).toHaveTextContent('nope'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_seed_verification_reveal_failed', 'passcode');

    fireEvent.click(screen.getByTestId('passcode-change'));
    await flush();
    expect(screen.getByTestId('passcode-error')).toHaveTextContent('');
  });
});

describe('seed removal', () => {
  it('requires backup verification and final confirmation', async () => {
    mockSeedState.seedPhraseStatus = 'stored';
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    );
    mockRemoveSeedPhrase.mockResolvedValue(undefined);
    render(<VerifySeedPhraseFlow remove />);
    await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
    fireEvent.click(screen.getByText('continue'));
    await screen.findByText('removeSeedPhraseWriteDown');
    expect(screen.queryByText('copyToClipboard')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('continue'));
    fireEvent.click(screen.getByTestId('quiz-submit'));
    await screen.findByText('removeSeedPhraseConfirmation');
    expect(mockRemoveSeedPhrase).not.toHaveBeenCalled();
    // The confirm step is the shared layout with Cancel and a destructive Remove side by side
    // in its footer.
    const confirmFooter = screen.getByTestId('remove-seed-confirm').querySelector('[data-slot="footer"]')!;
    expect(confirmFooter).toContainElement(screen.getByText('removeSeedPhraseConfirm'));
    expect(confirmFooter).toContainElement(screen.getByText('cancel'));
    expect(screen.getByText('removeSeedPhraseConfirm')).toHaveAttribute('data-variant', 'Destructive');
    fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
    await waitFor(() => expect(mockRemoveSeedPhrase).toHaveBeenCalledWith(undefined));
    mockSeedState.seedPhraseStatus = undefined;
  });

  // The sibling of RevealSeedPhrase's notice, carrying the identical mapping and
  // previously untested here. Spelled out as a literal table rather than read
  // from the production map, which would make the assertion tautological.
  it('reports a seed removal failure after its inline error is shown', async () => {
    mockSeedState.seedPhraseStatus = 'stored';
    mockIsMobile = false;
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    );
    mockRemoveSeedPhrase.mockRejectedValueOnce(new Error('private removal failure'));
    render(<VerifySeedPhraseFlow remove />);
    await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
    fireEvent.click(screen.getByText('continue'));
    await screen.findByText('removeSeedPhraseWriteDown');
    fireEvent.click(screen.getByText('continue'));
    await screen.findByTestId('quiz-submit');
    fireEvent.click(screen.getByTestId('quiz-submit'));
    await screen.findByText('removeSeedPhraseConfirmation');
    fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
    await screen.findByText('private removal failure');
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_seed_remove_failed', 'inline');
  });

  it('shows the removed screen when removal is acknowledged but the refresh stays pending', async () => {
    mockSeedState.seedPhraseStatus = 'stored';
    mockIsMobile = false;
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    );
    mockRemoveSeedPhrase.mockResolvedValueOnce('pending');
    try {
      render(<VerifySeedPhraseFlow remove />);
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await screen.findByText('removeSeedPhraseWriteDown');
      fireEvent.click(screen.getByText('continue'));
      await screen.findByTestId('quiz-submit');
      fireEvent.click(screen.getByTestId('quiz-submit'));
      await screen.findByText('removeSeedPhraseConfirmation');
      fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
      const state = await screen.findByTestId('verify-seed-state');
      expect(within(state).getByRole('status').textContent).toBe('seedPhraseRemoved');
      expect(within(state).getByText('close')).toBeTruthy();
      expect(screen.queryByText('seedRemovalFailed')).not.toBeInTheDocument();
      expect(screen.queryByText('tryAgain')).not.toBeInTheDocument();
      expect(screen.queryByText('removeSeedPhraseConfirm')).not.toBeInTheDocument();
    } finally {
      mockSeedState.seedPhraseStatus = undefined;
    }
  });

  it.each<[Exclude<SeedPhraseStatus, 'stored'>, string]>([
    ['removing', 'seedRemovalIncomplete'],
    ['removed', 'seedPhraseRemoved'],
    ['unavailable', 'seedPhraseUnavailable']
  ])('names the seed state %s rather than assuming a removal', async (status, expected) => {
    mockSeedState.seedPhraseStatus = status;
    // Mocks are not auto-cleared in this suite and the sibling test above calls
    // it, so this has to be about THIS render.
    mockRemoveSeedPhrase.mockClear();
    try {
      render(<VerifySeedPhraseFlow remove />);

      expect(screen.getByRole('status').textContent).toBe(expected);
      // The flow itself must not start: there is nothing here to verify.
      expect(mockRemoveSeedPhrase).not.toHaveBeenCalled();
    } finally {
      mockSeedState.seedPhraseStatus = undefined;
    }
  });

  it('disables header back, Command back, and cancel while seed removal is in-flight', async () => {
    mockSeedState.seedPhraseStatus = 'stored';
    mockIsMobile = true;
    mockHasHardwareProtector.mockResolvedValue(true);
    mockRevealMnemonic.mockResolvedValue(TWELVE);
    let resolveRemove!: (outcome: 'pending') => void;
    mockRemoveSeedPhrase.mockImplementation(
      () =>
        new Promise<'pending'>(resolve => {
          resolveRemove = resolve;
        })
    );
    const parentBack = jest.fn();

    try {
      const view = render(
        <SubPageHeaderProvider value={{ title: 'recoveryPhrase', onBack: parentBack }}>
          <VerifySeedPhraseFlow remove />
        </SubPageHeaderProvider>
      );
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await screen.findByText('removeSeedPhraseWriteDown');
      fireEvent.click(screen.getByText('continue'));
      fireEvent.click(screen.getByTestId('quiz-submit'));
      await screen.findByText('removeSeedPhraseConfirmation');

      expect(screen.getByTestId('nav-back')).toBeEnabled();
      expect(screen.getByText('cancel')).toBeEnabled();

      fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
      expect(screen.getByTestId('nav-back')).toBeDisabled();
      expect(screen.getByText('cancel')).toBeDisabled();
      fireEvent.click(screen.getByTestId('nav-back'));
      expect(mockGoBack).not.toHaveBeenCalled();
      expect(parentBack).not.toHaveBeenCalled();
      act(() => {
        mockBackButton?.();
      });
      expect(mockGoBack).not.toHaveBeenCalled();

      // If seedPhraseStatus flips to 'removing' while removal is still in-flight, header back and Close stay disabled.
      mockSeedState.seedPhraseStatus = 'removing';
      view.rerender(
        <SubPageHeaderProvider value={{ title: 'recoveryPhrase', onBack: parentBack }}>
          <VerifySeedPhraseFlow remove />
        </SubPageHeaderProvider>
      );
      expect(screen.getByTestId('verify-seed-state')).toBeInTheDocument();
      expect(screen.getByTestId('nav-back')).toBeDisabled();
      expect(screen.getByText('close')).toBeDisabled();
      fireEvent.click(screen.getByText('close'));
      expect(mockGoBack).not.toHaveBeenCalled();

      await act(async () => {
        resolveRemove('pending');
      });
      await waitFor(() => expect(screen.getByTestId('nav-back')).toBeEnabled());
      expect(screen.getByText('close')).toBeEnabled();
      view.unmount();
      mockSeedState.seedPhraseStatus = 'stored';

      // Same-tick double-tap race on confirm: clicking Cancel before React flushes disabled={isRemoving} still blocks onExit.
      let resolveRaceRemove!: (outcome: 'pending') => void;
      mockRemoveSeedPhrase.mockImplementation(
        () =>
          new Promise<'pending'>(resolve => {
            resolveRaceRemove = resolve;
          })
      );
      const raceView = render(<VerifySeedPhraseFlow remove />);
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await screen.findByText('removeSeedPhraseWriteDown');
      fireEvent.click(screen.getByText('continue'));
      fireEvent.click(screen.getByTestId('quiz-submit'));
      await screen.findByText('removeSeedPhraseConfirmation');
      mockGoBack.mockClear();
      act(() => {
        fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
        fireEvent.click(screen.getByText('cancel'));
      });
      expect(mockGoBack).not.toHaveBeenCalled();
      await act(async () => {
        resolveRaceRemove('pending');
      });
      await screen.findByTestId('verify-seed-state');
      raceView.unmount();

      // Backing out of auth mid-reveal leaves warning immediately interactive, and warning hardware unlock stays abandonable.
      mockIsMobile = false;
      mockHasHardwareProtector.mockResolvedValue(false);
      mockRevealMnemonic.mockClear();
      let resolveStaleAuth!: (phrase: string) => void;
      let resolveFreshAuth!: (phrase: string) => void;
      mockRevealMnemonic
        .mockImplementationOnce(
          () =>
            new Promise<string>(resolve => {
              resolveStaleAuth = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<string>(resolve => {
              resolveFreshAuth = resolve;
            })
        );
      function AuthPauseHost() {
        const { paused, EdgeSwipePauseProvider } = useEdgeSwipePauseHost();
        return (
          <div data-testid="pause-host" data-paused={String(paused)}>
            <EdgeSwipePauseProvider>
              <SubPageHeaderProvider value={{ title: 'recoveryPhrase', onBack: parentBack }}>
                <VerifySeedPhraseFlow />
              </SubPageHeaderProvider>
            </EdgeSwipePauseProvider>
          </div>
        );
      }
      const authBackView = render(<AuthPauseHost />);
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      clickText('continue');
      fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'pw-1' } });
      fireEvent.click(screen.getByText('continue'));
      await flush();

      fireEvent.click(screen.getByTestId('nav-back'));
      expect(screen.getByTestId('verify-seed-warning')).toBeInTheDocument();
      expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'false');
      expect(screen.getByTestId('nav-back')).toBeEnabled();
      expect(screen.getByText('close')).toBeEnabled();
      expect(screen.getByText('continue')).toBeEnabled();
      expect(screen.getByText('continue')).toHaveAttribute('data-loading', 'false');

      clickText('continue');
      fireEvent.change(screen.getByPlaceholderText('********'), { target: { value: 'pw-2' } });
      fireEvent.click(screen.getByText('continue'));
      await flush();
      expect(mockRevealMnemonic).toHaveBeenCalledTimes(2);
      await act(async () => {
        resolveFreshAuth(TWELVE);
        resolveStaleAuth('other');
      });
      await screen.findByTestId('verify-seed-review');
      authBackView.unmount();

      // Hardware-protector reveal on warning remains abandonable via both header back and footer close.
      mockIsMobile = true;
      mockHasHardwareProtector.mockResolvedValue(true);
      let rejectWarningReveal!: (err: Error) => void;
      mockRevealMnemonic.mockImplementation(
        () =>
          new Promise<string>((_res, reject) => {
            rejectWarningReveal = reject;
          })
      );
      const warningView = render(
        <SubPageHeaderProvider value={{ title: 'recoveryPhrase', onBack: parentBack }}>
          <VerifySeedPhraseFlow />
        </SubPageHeaderProvider>
      );
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await flush();
      expect(screen.getByText('continue')).toBeDisabled();
      expect(screen.getByText('continue')).toHaveAttribute('data-loading', 'true');
      expect(screen.getByTestId('nav-back')).toBeEnabled();
      expect(screen.getByText('close')).toBeEnabled();
      fireEvent.click(screen.getByTestId('nav-back'));
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      await act(async () => {
        rejectWarningReveal(new Error('late error'));
        await Promise.resolve();
      });
      warningView.unmount();
      mockGoBack.mockClear();

      // In required mode, abandoning a hardware reveal keeps step === 'warning' and immediately clears loading state.
      let resolveRequiredReveal!: (phrase: string) => void;
      mockRevealMnemonic.mockImplementation(
        () =>
          new Promise<string>(resolve => {
            resolveRequiredReveal = resolve;
          })
      );
      const requiredView = render(<VerifySeedPhraseFlow required />);
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await flush();
      expect(screen.getByText('continue')).toBeDisabled();
      act(() => {
        mockBackButton?.();
      });
      expect(screen.getByText('continue')).toBeEnabled();
      expect(screen.getByText('continue')).toHaveAttribute('data-loading', 'false');
      await act(async () => {
        resolveRequiredReveal(TWELVE);
      });
      requiredView.unmount();

      mockRevealMnemonic.mockResolvedValue(TWELVE);
      mockSeedState.seedPhraseStatus = 'stored';

      let resolveRemoveCommand!: (outcome: 'pending') => void;
      mockRemoveSeedPhrase.mockImplementation(
        () =>
          new Promise<'pending'>(resolve => {
            resolveRemoveCommand = resolve;
          })
      );
      function CommandProbe({ children }: { children: React.ReactNode }) {
        const commandBack = useCommandFlowBack()?.activeBack;
        return (
          <>
            <button type="button" data-testid="command-back" disabled={!commandBack} onClick={commandBack}>
              command-back
            </button>
            {children}
          </>
        );
      }

      render(
        <FlowPresentationProvider value="command">
          <CommandFlowBackProvider>
            <CommandProbe>
              <VerifySeedPhraseFlow remove />
            </CommandProbe>
          </CommandFlowBackProvider>
        </FlowPresentationProvider>
      );
      await waitFor(() => expect(screen.getByText('continue')).not.toBeDisabled());
      fireEvent.click(screen.getByText('continue'));
      await screen.findByText('removeSeedPhraseWriteDown');
      fireEvent.click(screen.getByText('continue'));
      fireEvent.click(screen.getByTestId('quiz-submit'));
      await screen.findByText('removeSeedPhraseConfirmation');

      expect(screen.getByTestId('command-back')).toBeEnabled();
      fireEvent.click(screen.getByText('removeSeedPhraseConfirm'));
      expect(screen.getByTestId('command-back')).toBeDisabled();

      await act(async () => {
        resolveRemoveCommand('pending');
      });
      await screen.findByTestId('verify-seed-state');
      expect(screen.getByTestId('command-back')).toBeEnabled();
    } finally {
      mockSeedState.seedPhraseStatus = undefined;
    }
  });
});
