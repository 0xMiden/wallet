import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { CreatePasswordScreen, PasswordStrengthIndicator, PasswordValidation } from './CreatePassword';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// `react-i18next` pulls the full i18n runtime; stub `useTranslation` so `t(key)`
// echoes the key back and every rendered label/placeholder/message is the raw
// key (mirrors the sibling `ExportFileSetNamePassword.test.tsx`).
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// `Button` — presentational stub that forwards title/onClick/disabled so the
// CTA wiring and its `disabled={!isValidPassword}` binding are assertable.
jest.mock('components/Button', () => ({
  Button: ({ title, onClick, disabled }: { title?: string; onClick?: () => void; disabled?: boolean }) => (
    <button data-testid="continue-btn" onClick={onClick} disabled={disabled}>
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'Primary', Secondary: 'Secondary', Ghost: 'Ghost' }
}));

// `Icon` barrel stub: expose the icon name so eye-toggle state is assertable.
jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-testid="eye-icon" data-name={name} />,
  IconName: { Eye: 'eye', EyeOff: 'eye-off' }
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// len 12 (the new-password floor): every check passes.
const VALID_PASSWORD = 'Abcdef12345!';
const STRONG_PASSWORD = 'Abcdef123!@#';
// len 11: meets every criterion except the floor.
const ELEVEN_CHARS = 'Abcdef1234!';

const buildValidation = (overrides: Partial<PasswordValidation> = {}): PasswordValidation => ({
  minChar: false,
  cases: false,
  number: false,
  specialChar: false,
  strongPasswordLength: false,
  ...overrides
});

// ---------------------------------------------------------------------------
// PasswordStrengthIndicator (exported component, tested in isolation so every
// message/color branch and the per-bar ternary are exercised directly).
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

describe('PasswordStrengthIndicator', () => {
  it('shows the minimum-chars hint when the password is empty (no bars rendered)', () => {
    render(<PasswordStrengthIndicator password="" validation={buildValidation()} />);
    expect(screen.getByText('minimumCharsWithAtLeast')).toBeInTheDocument();
    // The bar row is only rendered for non-empty passwords.
    expect(screen.queryByText('8chars1number')).not.toBeInTheDocument();
    expect(screen.queryByText('veryStrong')).not.toBeInTheDocument();
  });

  it('renders "veryStrong" with green bars when all five checks pass', () => {
    const { container } = render(
      <PasswordStrengthIndicator
        password="whatever"
        validation={buildValidation({
          minChar: true,
          cases: true,
          number: true,
          specialChar: true,
          strongPasswordLength: true
        })}
      />
    );
    expect(screen.getByText('veryStrong')).toBeInTheDocument();
    // checks === 5 >= every threshold [2,3,5] => all three bars coloured green.
    const bars = container.querySelectorAll('div.h-1.w-10');
    expect(bars).toHaveLength(3);
    bars.forEach(bar => expect(bar).toHaveClass('bg-status-positive'));
  });

  it('renders "medium" with yellow bars when four checks pass (third bar stays gray)', () => {
    const { container } = render(
      <PasswordStrengthIndicator
        password="whatever"
        validation={buildValidation({ minChar: true, cases: true, number: true, specialChar: true })}
      />
    );
    expect(screen.getByText('medium')).toBeInTheDocument();
    const bars = container.querySelectorAll('div.h-1.w-10');
    // checks === 4: >= 2 and >= 3 => yellow; >= 5 is false => gray. Covers both
    // arms of the per-bar `validationChecks >= check ? color : 'bg-fill-pressed'`.
    expect(bars[0]).toHaveClass('bg-status-pending');
    expect(bars[1]).toHaveClass('bg-status-pending');
    expect(bars[2]).toHaveClass('bg-fill-pressed');
  });

  it('renders "medium" when exactly three checks pass (>= 3 boundary)', () => {
    render(
      <PasswordStrengthIndicator
        password="whatever"
        validation={buildValidation({ minChar: true, cases: true, number: true })}
      />
    );
    expect(screen.getByText('medium')).toBeInTheDocument();
  });

  it('renders "low" with red bars when exactly two checks pass', () => {
    const { container } = render(
      <PasswordStrengthIndicator password="whatever" validation={buildValidation({ minChar: true, cases: true })} />
    );
    expect(screen.getByText('low')).toBeInTheDocument();
    const bars = container.querySelectorAll('div.h-1.w-10');
    // checks === 2: only first bar (>= 2) coloured red; the rest gray.
    expect(bars[0]).toHaveClass('bg-status-negative');
    expect(bars[1]).toHaveClass('bg-fill-pressed');
    expect(bars[2]).toHaveClass('bg-fill-pressed');
  });

  it('renders the "8chars1number" fallback with all-gray bars for a non-empty weak password', () => {
    const { container } = render(
      <PasswordStrengthIndicator password="a" validation={buildValidation({ cases: true, number: true })} />
    );
    expect(screen.getByText('8chars1number')).toBeInTheDocument();
    const bars = container.querySelectorAll('div.h-1.w-10');
    // checks === 1: below every threshold => all bars gray (fallback color).
    bars.forEach(bar => expect(bar).toHaveClass('bg-fill-pressed'));
  });
});

// ---------------------------------------------------------------------------
// CreatePasswordScreen helpers
// ---------------------------------------------------------------------------

const renderScreen = (props: React.ComponentProps<typeof CreatePasswordScreen> = {}) => {
  const { container } = render(<CreatePasswordScreen {...props} />);

  const passwordInput = screen.getByPlaceholderText('enterPassword') as HTMLInputElement;
  const verifyInput = screen.getByPlaceholderText('enterPasswordAgain') as HTMLInputElement;
  const continueBtn = screen.getByTestId('continue-btn') as HTMLButtonElement;

  const [passwordEyeBtn, verifyEyeBtn] = screen
    .getAllByTestId('eye-icon')
    .map(icon => icon.closest('button') as HTMLButtonElement) as [HTMLButtonElement, HTMLButtonElement];

  const setPassword = (v: string) => fireEvent.change(passwordInput, { target: { value: v } });
  const setVerify = (v: string) => fireEvent.change(verifyInput, { target: { value: v } });

  return {
    container,
    passwordInput,
    verifyInput,
    continueBtn,
    passwordEyeBtn,
    verifyEyeBtn,
    setPassword,
    setVerify
  };
};

// ---------------------------------------------------------------------------
// CreatePasswordScreen
// ---------------------------------------------------------------------------

describe('CreatePasswordScreen', () => {
  afterEach(() => jest.clearAllMocks());

  it('renders headings, both password fields (masked), the terms/privacy links and a disabled CTA', () => {
    const { passwordInput, verifyInput, continueBtn } = renderScreen();

    expect(screen.getByText('createPassword')).toBeInTheDocument();
    expect(screen.getByText('createPasswordDescription')).toBeInTheDocument();

    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(verifyInput).toHaveAttribute('type', 'password');

    const termsLink = screen.getByRole('link', { name: 'termsOfUsage' });
    const privacyLink = screen.getByRole('link', { name: 'privacyPolicy' });
    expect(termsLink).toHaveAttribute('href', 'https://0xmiden.github.io/wallet/tos/');
    expect(privacyLink).toHaveAttribute('href', 'https://0xmiden.github.io/wallet/privacy/');

    // Nothing typed yet => CTA disabled and the empty-state strength hint shown.
    expect(continueBtn).toHaveTextContent('continue');
    expect(continueBtn).toBeDisabled();
    expect(screen.getByText('minimumCharsWithAtLeast')).toBeInTheDocument();
  });

  it('renders on the step layout with its test id, title and a pinned Continue', () => {
    renderScreen({ 'data-testid': 'create-pw-root' });
    expect(screen.getByTestId('create-pw-root')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'createPassword' })).toBeInTheDocument();
    expect(screen.getByTestId('continue-btn').closest('[data-slot="footer"]')).not.toBeNull();
  });

  it('updates the password value and recomputes validation as the user types', () => {
    const { passwordInput, setPassword } = renderScreen();

    setPassword(VALID_PASSWORD);
    expect(passwordInput).toHaveValue(VALID_PASSWORD);
    // password.length > 0 => strength row replaces the empty-state hint.
    expect(screen.queryByText('minimumCharsWithAtLeast')).not.toBeInTheDocument();
  });

  it('drives the embedded strength indicator to "veryStrong" for a >= 12 char password', () => {
    const { setPassword } = renderScreen();
    setPassword(STRONG_PASSWORD);
    expect(screen.getByText('veryStrong')).toBeInTheDocument();
  });

  it('toggles the password field visibility and swaps the eye icon both ways', () => {
    const { passwordInput, passwordEyeBtn } = renderScreen();

    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(screen.getAllByTestId('eye-icon')[0]).toHaveAttribute('data-name', 'eye');

    fireEvent.click(passwordEyeBtn);
    expect(passwordInput).toHaveAttribute('type', 'text');
    expect(screen.getAllByTestId('eye-icon')[0]).toHaveAttribute('data-name', 'eye-off');

    fireEvent.click(passwordEyeBtn);
    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(screen.getAllByTestId('eye-icon')[0]).toHaveAttribute('data-name', 'eye');
  });

  // Revealed, both fields are type="text", where a phone keyboard capitalizes the first letter,
  // autocorrects and learns words unless told not to.
  it('keeps keyboard capitalization, autocorrect and spellcheck off while a password is shown', () => {
    const { passwordInput, verifyInput, passwordEyeBtn, verifyEyeBtn } = renderScreen();

    fireEvent.click(passwordEyeBtn);
    fireEvent.click(verifyEyeBtn);
    for (const input of [passwordInput, verifyInput]) {
      expect(input).toHaveAttribute('type', 'text');
      expect(input).toHaveAttribute('autocapitalize', 'none');
      expect(input).toHaveAttribute('autocorrect', 'off');
      expect(input).toHaveAttribute('spellcheck', 'false');
    }
  });

  it('toggles the verify-password field visibility and swaps the eye icon both ways', () => {
    const { verifyInput, verifyEyeBtn } = renderScreen();

    expect(verifyInput).toHaveAttribute('type', 'password');
    expect(screen.getAllByTestId('eye-icon')[1]).toHaveAttribute('data-name', 'eye');

    fireEvent.click(verifyEyeBtn);
    expect(verifyInput).toHaveAttribute('type', 'text');
    expect(screen.getAllByTestId('eye-icon')[1]).toHaveAttribute('data-name', 'eye-off');

    fireEvent.click(verifyEyeBtn);
    expect(verifyInput).toHaveAttribute('type', 'password');
    expect(screen.getAllByTestId('eye-icon')[1]).toHaveAttribute('data-name', 'eye');
  });

  it('moves focus from the password field to the verify field on Tab', () => {
    const { passwordInput, verifyInput } = renderScreen();
    fireEvent.keyDown(passwordInput, { key: 'Tab' });
    expect(document.activeElement).toBe(verifyInput);
  });

  it('ignores non-Tab keys on the password field (no focus move)', () => {
    const { passwordInput, verifyInput } = renderScreen();
    passwordInput.focus();
    fireEvent.keyDown(passwordInput, { key: 'a' });
    expect(document.activeElement).toBe(passwordInput);
    expect(document.activeElement).not.toBe(verifyInput);
  });

  it('shows the match message and enables + submits the CTA when everything is valid', () => {
    const onSubmit = jest.fn();
    const { setPassword, setVerify, continueBtn } = renderScreen({ onSubmit });

    setPassword(VALID_PASSWORD);
    setVerify(VALID_PASSWORD);

    expect(screen.getByText('itsAMatch')).toHaveClass('block');
    expect(screen.getByText('passwordsDoNotMatch')).toHaveClass('hidden');

    expect(continueBtn).not.toBeDisabled();
    fireEvent.click(continueBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(VALID_PASSWORD);
  });

  it('shows the mismatch message and keeps the CTA disabled when verify differs and is at least as long', () => {
    const onSubmit = jest.fn();
    const { setPassword, setVerify, continueBtn } = renderScreen({ onSubmit });

    setPassword(VALID_PASSWORD);
    setVerify(`${VALID_PASSWORD}X`); // longer + different

    expect(screen.getByText('passwordsDoNotMatch')).toHaveClass('block');
    expect(screen.getByText('itsAMatch')).toHaveClass('hidden');
    expect(continueBtn).toBeDisabled();

    // Clicking a disabled/invalid CTA must not invoke onSubmit.
    fireEvent.click(continueBtn);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps both match/mismatch messages hidden while verify is shorter than the password', () => {
    const { setPassword, setVerify } = renderScreen();

    setPassword(VALID_PASSWORD);
    setVerify('Abc'); // shorter => mismatch row stays hidden

    expect(screen.getByText('passwordsDoNotMatch')).toHaveClass('hidden');
    expect(screen.getByText('itsAMatch')).toHaveClass('hidden');
  });

  it('keeps Continue disabled at 11 characters and shows the 12-character rule', () => {
    const { setPassword, setVerify, continueBtn } = renderScreen();
    setPassword(ELEVEN_CHARS);
    setVerify(ELEVEN_CHARS);
    expect(continueBtn).toBeDisabled();
    expect(screen.getByText('8chars1number')).toBeInTheDocument();
  });

  it('enables Continue at 12 matching characters', () => {
    const { setPassword, setVerify, continueBtn } = renderScreen();
    setPassword('abcdefghijkl');
    setVerify('abcdefghijkl');
    expect(continueBtn).not.toBeDisabled();
  });

  it('shows the rule, not a strength, for a short password meeting three criteria', () => {
    const { setPassword } = renderScreen();
    setPassword('Abc1!');
    expect(screen.getByText('8chars1number')).toBeInTheDocument();
    expect(screen.queryByText('medium')).not.toBeInTheDocument();
  });

  it('keeps the CTA disabled (and match hidden) for a too-weak password even when the fields are equal', () => {
    const { setPassword, setVerify, continueBtn } = renderScreen();

    // Single char => 0 validation checks => count not > 1 => isValidPassword false.
    setPassword('a');
    setVerify('a');

    expect(continueBtn).toBeDisabled();
    expect(screen.getByText('itsAMatch')).toHaveClass('hidden');
    // Equal values => mismatch row also hidden (password === verifyPassword).
    expect(screen.getByText('passwordsDoNotMatch')).toHaveClass('hidden');
  });

  it('submits on Enter in the verify field only when the password is valid', () => {
    const onSubmit = jest.fn();
    const { setPassword, setVerify, verifyInput } = renderScreen({ onSubmit });

    setPassword(VALID_PASSWORD);
    setVerify(VALID_PASSWORD);

    fireEvent.keyDown(verifyInput, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(VALID_PASSWORD);
  });

  it('does not submit on Enter when the passwords do not match', () => {
    const onSubmit = jest.fn();
    const { setPassword, setVerify, verifyInput } = renderScreen({ onSubmit });

    setPassword(VALID_PASSWORD);
    setVerify(`${VALID_PASSWORD}X`);

    fireEvent.keyDown(verifyInput, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('ignores non-Enter keys on the verify field', () => {
    const onSubmit = jest.fn();
    const { setPassword, setVerify, verifyInput } = renderScreen({ onSubmit });

    setPassword(VALID_PASSWORD);
    setVerify(VALID_PASSWORD);

    fireEvent.keyDown(verifyInput, { key: 'a' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not throw when a valid password is submitted with no onSubmit handler (click)', () => {
    const { setPassword, setVerify, continueBtn } = renderScreen();

    setPassword(VALID_PASSWORD);
    setVerify(VALID_PASSWORD);

    expect(continueBtn).not.toBeDisabled();
    // isValidPassword true but onSubmit undefined => the guard short-circuits.
    expect(() => fireEvent.click(continueBtn)).not.toThrow();
  });

  it('does not throw when Enter is pressed on a valid password with no onSubmit handler', () => {
    const { setPassword, setVerify, verifyInput } = renderScreen();

    setPassword(VALID_PASSWORD);
    setVerify(VALID_PASSWORD);

    // Enter + valid + onSubmit undefined => handleEnterKey guard short-circuits.
    expect(() => fireEvent.keyDown(verifyInput, { key: 'Enter' })).not.toThrow();
  });
});

describe('user-visible error reporting', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('reports a password mismatch without sending either password', () => {
    render(<CreatePasswordScreen />);
    fireEvent.change(screen.getByPlaceholderText('enterPassword'), { target: { value: VALID_PASSWORD } });
    fireEvent.change(screen.getByPlaceholderText('enterPasswordAgain'), { target: { value: privateErrorFixture } });
    expect(screen.getByText('passwordsDoNotMatch')).toBeVisible();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    dwellForError();
    expectDisplayReport('passwordsDoNotMatch', 'inline');
  });
  it('does not report strength guidance or the hidden mismatch paragraph', () => {
    render(<CreatePasswordScreen />);
    fireEvent.change(screen.getByPlaceholderText('enterPassword'), { target: { value: 'a' } });
    expect(screen.getByText('8chars1number')).toBeVisible();
    expect(screen.getByText('passwordsDoNotMatch')).toHaveClass('hidden');
    dwellForError();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
  it('cancels a mismatch corrected before dwell', () => {
    render(<CreatePasswordScreen />);
    fireEvent.change(screen.getByPlaceholderText('enterPassword'), { target: { value: VALID_PASSWORD } });
    fireEvent.change(screen.getByPlaceholderText('enterPasswordAgain'), { target: { value: privateErrorFixture } });
    act(() => {
      jest.advanceTimersByTime(999);
    });
    fireEvent.change(screen.getByPlaceholderText('enterPasswordAgain'), { target: { value: VALID_PASSWORD } });
    dwellForError();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});
