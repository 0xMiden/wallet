import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { backgroundLockDelay } from 'lib/lock-up';
import { isDesktop, isMobile } from 'lib/platform';
import { HIDE_DUST_TOKENS_STORAGE_KEY } from 'lib/settings/constants';
import {
  getThemeSetting,
  isAutoConsumeEnabled,
  isDelegateProofEnabled,
  isHapticFeedbackEnabled,
  isTelemetryEnabled,
  setAutoConsumeSetting,
  setDelegateProofSetting,
  setHapticFeedbackSetting,
  setTelemetrySetting
} from 'lib/settings/helpers';
import { setTheme } from 'lib/settings/theme';
import { initCrashReporting, stopCrashReporting } from 'lib/telemetry/crash';
import { dropQueue } from 'lib/telemetry/sink';

import GeneralSettings from './GeneralSettings';
import { GeneralSettingsSelectors } from './GeneralSettings.selectors';

// `t` is never `init()`-ed in the unit env; echo the key back so rendered copy
// is assertable by key.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { minutes?: string }) => (opts?.minutes ? `${key}:${opts.minutes}` : key)
  })
}));

// `lib/platform` gates the mobile-only haptic toggle via `isMobile()`. Mock it
// as a jest.fn() so each test steers the branch it exercises.
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isDesktop: jest.fn(() => false)
}));

// `lib/settings/helpers` is the localStorage-backed settings layer. Mock every
// getter/setter GeneralSettings imports so we can drive initial state and
// assert the persisted writes without touching real storage.
jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual<typeof import('lib/settings/helpers')>('lib/settings/helpers'),
  getThemeSetting: jest.fn(() => 'system'),
  isAutoConsumeEnabled: jest.fn(() => true),
  isDelegateProofEnabled: jest.fn(() => true),
  isHapticFeedbackEnabled: jest.fn(() => true),
  isTelemetryEnabled: jest.fn(() => false),
  setAutoConsumeSetting: jest.fn(),
  setDelegateProofSetting: jest.fn(),
  setHapticFeedbackSetting: jest.fn(),
  setTelemetrySetting: jest.fn(() => Promise.resolve())
}));

// The usage-data queue is withdrawn independently of the running crash reporter.
let mockCrashReportingActive = false;
jest.mock('lib/telemetry/sink', () => ({
  dropQueue: jest.fn()
}));

jest.mock('lib/telemetry/crash', () => ({
  initCrashReporting: jest.fn(() => {
    mockCrashReportingActive = true;
  }),
  stopCrashReporting: jest.fn(() => {
    mockCrashReportingActive = false;
  })
}));

// ListRow's routed branch imports the wallet Link, whose analytics barrel reaches
// the store; none of these rows route.
jest.mock('lib/woozie', () => ({ Link: () => null }));

// `setTheme` applies the theme to the document (media queries / class toggles);
// stub it to a spy so we only assert the intent.
jest.mock('lib/settings/theme', () => ({
  setTheme: jest.fn()
}));

// The theme picker is the real shared SegmentedControl; only its haptic is stubbed.
jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn(), hapticLight: jest.fn() }));

// jsdom has no scrollIntoView; the control keeps its selection in view with it.
beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = jest.fn();
});

// `SettingToggle` wraps the Radix `Toggle` (haptics). Render a plain
// controlled checkbox exposing checked/onChange/name plus the title so every
// prop and branch of GeneralSettings is assertable. What a setting does sits
// behind its (i), rendered inline here so the copy is assertable.
jest.mock('./SettingToggle', () => ({
  __esModule: true,
  default: ({
    checked,
    onChange,
    name,
    testID,
    title,
    info
  }: {
    checked: boolean;
    onChange: (checked: boolean) => void;
    name: string;
    testID: string;
    title: string;
    info?: React.ReactNode;
  }) => (
    <div data-testid={`${testID}-row`}>
      <span data-testid={`${testID}-title`}>{title}</span>
      {info}
      <input
        type="checkbox"
        data-testid={testID}
        name={name}
        checked={checked}
        onChange={evt => onChange(evt.target.checked)}
      />
    </div>
  )
}));

// The bubble is floating-ui in a portal; its trigger's name and copy are what this page decides.
jest.mock('components/ui/InfoHint', () => ({
  InfoHint: ({ label, children }: { label: string; children: React.ReactNode }) => (
    <span data-testid="info-hint" data-label={label}>
      {children}
    </span>
  )
}));

/** Theme and Auto-lock show their choice on one row; a tap on it opens the pills. */
const openChoice = (name: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name} `) }));

const mockIsMobile = isMobile as jest.Mock;
const mockIsDesktop = isDesktop as jest.Mock;
const mockGetThemeSetting = getThemeSetting as jest.Mock;
const mockIsAutoConsumeEnabled = isAutoConsumeEnabled as jest.Mock;
const mockIsDelegateProofEnabled = isDelegateProofEnabled as jest.Mock;
const mockIsHapticFeedbackEnabled = isHapticFeedbackEnabled as jest.Mock;
const mockIsTelemetryEnabled = isTelemetryEnabled as jest.Mock;
const mockSetAutoConsumeSetting = setAutoConsumeSetting as jest.Mock;
const mockSetDelegateProofSetting = setDelegateProofSetting as jest.Mock;
const mockSetHapticFeedbackSetting = setHapticFeedbackSetting as jest.Mock;
const mockSetTelemetrySetting = setTelemetrySetting as jest.Mock;

/**
 * The telemetry handler awaits the background usage-consent write. Let that
 * promise settle before asserting the completed toggle change.
 */
const flushConsentWrite = () => new Promise(resolve => setTimeout(resolve, 0));
const mockDropQueue = dropQueue as jest.Mock;
const mockInitCrashReporting = initCrashReporting as jest.Mock;
const mockStopCrashReporting = stopCrashReporting as jest.Mock;
const mockSetTheme = setTheme as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  mockCrashReportingActive = false;
  mockIsMobile.mockReturnValue(false);
  mockIsDesktop.mockReturnValue(false);
  localStorage.clear();
  mockGetThemeSetting.mockReturnValue('system');
  mockIsAutoConsumeEnabled.mockReturnValue(true);
  mockIsDelegateProofEnabled.mockReturnValue(true);
  mockIsHapticFeedbackEnabled.mockReturnValue(true);
  // Consent is off until the user opts in — the baseline every telemetry
  // assertion below starts from.
  mockIsTelemetryEnabled.mockReturnValue(false);
});

describe('GeneralSettings', () => {
  it('shows the auto-lock choice on mobile with 10 minutes selected', () => {
    mockIsMobile.mockReturnValue(true);
    render(<GeneralSettings />);

    // Closed, the row names the current delay; the explanation sits behind its (i).
    expect(screen.getByRole('button', { name: 'autoLock autoLockMinutes:10' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.getByText('autoLockDescription').closest('[data-testid="info-hint"]')).toHaveAttribute(
      'data-label',
      'moreInfoAbout'
    );
    expect(screen.queryByTestId(GeneralSettingsSelectors.AutoLockSelector)).not.toBeInTheDocument();

    openChoice('autoLock');
    expect(screen.getByTestId(GeneralSettingsSelectors.AutoLockSelector)).toBeInTheDocument();
    const delays = within(screen.getByTestId(GeneralSettingsSelectors.AutoLockSelector));
    for (const minutes of ['1', '5', '10', '30']) {
      expect(delays.getByText(`autoLockMinutes:${minutes}`)).toBeInTheDocument();
    }
    expect(delays.getByText('autoLockMinutes:10').closest('[role="radio"]')).toHaveAttribute('aria-checked', 'true');
  });

  it('stores the chosen delay', () => {
    mockIsMobile.mockReturnValue(true);
    render(<GeneralSettings />);

    openChoice('autoLock');
    fireEvent.click(screen.getByText('autoLockMinutes:1'));

    expect(backgroundLockDelay.get()).toBe('1');
    // Picking one closes the choice and the row shows it.
    expect(screen.getByRole('button', { name: 'autoLock autoLockMinutes:1' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
  });

  it('shows the auto-lock choice on desktop', () => {
    mockIsDesktop.mockReturnValue(true);
    render(<GeneralSettings />);

    openChoice('autoLock');
    expect(screen.getByTestId(GeneralSettingsSelectors.AutoLockSelector)).toBeInTheDocument();
  });

  it('hides it on the extension', () => {
    render(<GeneralSettings />);

    expect(screen.queryByTestId(GeneralSettingsSelectors.AutoLockSelector)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^autoLock / })).not.toBeInTheDocument();
  });

  it('renders the theme selector with the three theme options and system selected by default', () => {
    render(<GeneralSettings />);

    // Theme row, naming the current theme until it is opened.
    expect(screen.getByTestId(GeneralSettingsSelectors.ThemeSelector)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'theme themeSystem' })).toHaveAttribute('aria-expanded', 'false');
    openChoice('theme');

    // All three ternary title branches: system / light / dark.
    const themes = within(screen.getByRole('radiogroup', { name: 'theme' }));
    expect(themes.getByText('themeSystem')).toBeInTheDocument();
    expect(themes.getByText('themeLight')).toBeInTheDocument();
    expect(themes.getByText('themeDark')).toBeInTheDocument();

    // `active: themeSetting === opt` — only the system tab is active initially.
    expect(screen.getByTestId('theme-system')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('theme-light')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('theme-dark')).toHaveAttribute('aria-checked', 'false');
  });

  it('renders the delegate and auto-consume toggles (both with descriptions) and hides haptic on non-mobile', () => {
    render(<GeneralSettings />);

    const delegate = screen.getByTestId(GeneralSettingsSelectors.DelegateToggle) as HTMLInputElement;
    const consume = screen.getByTestId(GeneralSettingsSelectors.AutoConsumeToggle) as HTMLInputElement;

    expect(delegate).toBeInTheDocument();
    expect(delegate).toBeChecked();
    expect(delegate).toHaveAttribute('name', 'delegateEnabled');
    expect(screen.getByTestId(`${GeneralSettingsSelectors.DelegateToggle}-title`)).toHaveTextContent(
      'delegateProofSettings'
    );
    // The delegate toggle carries an explanatory description (local vs
    // delegated proving), not just a bare label (#478): behind its row's (i).
    expect(screen.getByTestId(`${GeneralSettingsSelectors.DelegateToggle}-row`)).toContainElement(
      screen.getByText('delegateProofSettingsDescription')
    );

    expect(consume).toBeInTheDocument();
    expect(consume).toBeChecked();
    expect(consume).toHaveAttribute('name', 'autoConsumeEnabled');
    expect(screen.getByTestId(`${GeneralSettingsSelectors.AutoConsumeToggle}-title`)).toHaveTextContent(
      'autoConsumeSettings'
    );
    expect(screen.getByTestId(`${GeneralSettingsSelectors.AutoConsumeToggle}-row`)).toContainElement(
      screen.getByText('autoConsumeSettingsDescription')
    );

    // Non-mobile: haptic toggle is not rendered.
    expect(screen.queryByTestId(GeneralSettingsSelectors.HapticFeedbackToggle)).not.toBeInTheDocument();
  });

  it('shows the hide-dust switch on by default and saves each change', () => {
    localStorage.removeItem(HIDE_DUST_TOKENS_STORAGE_KEY);
    render(<GeneralSettings />);

    const hideDust = screen.getByTestId(GeneralSettingsSelectors.HideDustToggle);
    expect(hideDust).toBeChecked();
    expect(screen.getByTestId(`${GeneralSettingsSelectors.HideDustToggle}-row`)).toContainElement(
      screen.getByText('hideDustTokensDescription')
    );

    fireEvent.click(hideDust);
    expect(localStorage.getItem(HIDE_DUST_TOKENS_STORAGE_KEY)).toBe('off');
    expect(screen.getByTestId(GeneralSettingsSelectors.HideDustToggle)).not.toBeChecked();

    fireEvent.click(screen.getByTestId(GeneralSettingsSelectors.HideDustToggle));
    expect(localStorage.getItem(HIDE_DUST_TOKENS_STORAGE_KEY)).toBe('on');
    expect(screen.getByTestId(GeneralSettingsSelectors.HideDustToggle)).toBeChecked();
  });

  it('renders through SubPageLayout: theme, haptics and auto-lock first, then two labelled groups', () => {
    mockIsMobile.mockReturnValue(true);
    render(<GeneralSettings />);

    const page = screen.getByTestId('general-settings');
    const body = page.querySelector('[data-slot="body"]')!;
    expect(body).toHaveClass('px-4', 'gap-5');

    // Theme, haptics and auto-lock open the page in one plain group with no label.
    const themeRow = screen.getByTestId(GeneralSettingsSelectors.ThemeSelector);
    const first = themeRow.parentElement!;
    expect(first).toBe(body.firstElementChild);
    expect(first).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
    expect(first).not.toHaveClass('bg-fill');
    expect(first).toContainElement(screen.getByTestId(`${GeneralSettingsSelectors.HapticFeedbackToggle}-row`));
    expect(first).toContainElement(screen.getByRole('button', { name: /^autoLock / }));

    // A settings choice is a fill row: it never scrolls, so it can never scroll the page under it.
    openChoice('theme');
    expect(screen.getByRole('radiogroup', { name: 'theme' })).toHaveClass('w-full');
    expect(screen.getByRole('radiogroup', { name: 'theme' }).className).not.toMatch(/overflow-x-auto/);

    // Then two sections under small labels, each one plain group of two switches.
    const sections = body.querySelectorAll(':scope > section');
    expect(sections).toHaveLength(2);
    expect(sections[0]).toHaveTextContent('assetsAndTransfers');
    expect(sections[0]).toContainElement(screen.getByTestId(`${GeneralSettingsSelectors.HideDustToggle}-row`));
    expect(sections[0]).toContainElement(screen.getByTestId(`${GeneralSettingsSelectors.AutoConsumeToggle}-row`));
    expect(sections[1]).toHaveTextContent('advanced');
    expect(sections[1]).toContainElement(screen.getByTestId(`${GeneralSettingsSelectors.DelegateToggle}-row`));
    expect(sections[1]).toContainElement(screen.getByTestId(`${GeneralSettingsSelectors.TelemetryToggle}-row`));
    for (const id of [
      GeneralSettingsSelectors.HideDustToggle,
      GeneralSettingsSelectors.DelegateToggle,
      GeneralSettingsSelectors.AutoConsumeToggle,
      GeneralSettingsSelectors.TelemetryToggle
    ]) {
      expect(screen.getByTestId(`${id}-row`).parentElement).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
      expect(screen.getByTestId(`${id}-row`).parentElement).not.toHaveClass('border');
    }

    // No explanation on the page: each one is behind its (i).
    expect(screen.getAllByTestId('info-hint')).toHaveLength(5);
    // No page footer: every setting applies as it is changed.
    expect(page.querySelector('[data-slot="footer"]')).toBeNull();
  });

  it('reflects non-default (disabled) toggle states from the helpers', () => {
    mockIsDelegateProofEnabled.mockReturnValue(false);
    mockIsAutoConsumeEnabled.mockReturnValue(false);

    render(<GeneralSettings />);

    expect(screen.getByTestId(GeneralSettingsSelectors.DelegateToggle)).not.toBeChecked();
    expect(screen.getByTestId(GeneralSettingsSelectors.AutoConsumeToggle)).not.toBeChecked();
  });

  it('reflects a non-system initial theme in the active tab', () => {
    mockGetThemeSetting.mockReturnValue('dark');

    render(<GeneralSettings />);
    openChoice('theme');

    expect(screen.getByTestId('theme-system')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('theme-light')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('theme-dark')).toHaveAttribute('aria-checked', 'true');
  });

  it('selecting the light theme persists it and moves the selection', () => {
    render(<GeneralSettings />);
    openChoice('theme');

    fireEvent.click(screen.getByTestId('theme-light'));

    expect(mockSetTheme).toHaveBeenCalledTimes(1);
    expect(mockSetTheme).toHaveBeenCalledWith('light');
    // Local state updated -> the row closes and names the light theme.
    expect(screen.getByRole('button', { name: 'theme themeLight' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('selecting the dark theme persists it', () => {
    render(<GeneralSettings />);
    openChoice('theme');

    fireEvent.click(screen.getByTestId('theme-dark'));

    expect(mockSetTheme).toHaveBeenCalledWith('dark');
    expect(screen.getByRole('button', { name: 'theme themeDark' })).toBeInTheDocument();
  });

  it('re-selecting the system theme persists it', () => {
    // Start on a non-system theme so clicking system is a real change.
    mockGetThemeSetting.mockReturnValue('light');
    render(<GeneralSettings />);
    openChoice('theme');

    fireEvent.click(screen.getByTestId('theme-system'));

    expect(mockSetTheme).toHaveBeenCalledWith('system');
    expect(screen.getByRole('button', { name: 'theme themeSystem' })).toBeInTheDocument();
  });

  it('ignores a tap on the theme that is already selected', () => {
    render(<GeneralSettings />);
    openChoice('theme');

    fireEvent.click(screen.getByTestId('theme-system'));

    expect(mockSetTheme).not.toHaveBeenCalled();
  });

  it('toggling the delegate switch persists the new value', () => {
    render(<GeneralSettings />);

    // Initial checked = true -> click toggles to false.
    fireEvent.click(screen.getByTestId(GeneralSettingsSelectors.DelegateToggle));

    expect(mockSetDelegateProofSetting).toHaveBeenCalledTimes(1);
    expect(mockSetDelegateProofSetting).toHaveBeenCalledWith(false);
  });

  it('guards the delegate switch against re-entrant changes', () => {
    render(<GeneralSettings />);
    const delegate = screen.getByTestId(GeneralSettingsSelectors.DelegateToggle);

    // While the first change is still in-flight, fire a second change. The
    // re-entrancy ref guard must short-circuit it so the setter runs once.
    mockSetDelegateProofSetting.mockImplementationOnce(() => {
      fireEvent.click(delegate);
    });

    fireEvent.click(delegate);

    expect(mockSetDelegateProofSetting).toHaveBeenCalledTimes(1);
  });

  it('toggling the auto-consume switch persists the new value', () => {
    render(<GeneralSettings />);

    fireEvent.click(screen.getByTestId(GeneralSettingsSelectors.AutoConsumeToggle));

    expect(mockSetAutoConsumeSetting).toHaveBeenCalledTimes(1);
    expect(mockSetAutoConsumeSetting).toHaveBeenCalledWith(false);
  });

  it('guards the auto-consume switch against re-entrant changes', () => {
    render(<GeneralSettings />);
    const consume = screen.getByTestId(GeneralSettingsSelectors.AutoConsumeToggle);

    mockSetAutoConsumeSetting.mockImplementationOnce(() => {
      fireEvent.click(consume);
    });

    fireEvent.click(consume);

    expect(mockSetAutoConsumeSetting).toHaveBeenCalledTimes(1);
  });

  describe('on mobile', () => {
    beforeEach(() => {
      mockIsMobile.mockReturnValue(true);
    });

    it('renders the haptic feedback toggle initialised from the helper', () => {
      render(<GeneralSettings />);

      const haptic = screen.getByTestId(GeneralSettingsSelectors.HapticFeedbackToggle) as HTMLInputElement;
      expect(haptic).toBeInTheDocument();
      expect(haptic).toBeChecked();
      expect(haptic).toHaveAttribute('name', 'hapticFeedbackEnabled');
      expect(screen.getByTestId(`${GeneralSettingsSelectors.HapticFeedbackToggle}-title`)).toHaveTextContent(
        'hapticFeedback'
      );
    });

    it('toggling haptic feedback persists the value and updates local state', () => {
      render(<GeneralSettings />);
      const haptic = screen.getByTestId(GeneralSettingsSelectors.HapticFeedbackToggle) as HTMLInputElement;

      // Initial checked = true -> toggles to false.
      fireEvent.click(haptic);

      expect(mockSetHapticFeedbackSetting).toHaveBeenCalledTimes(1);
      expect(mockSetHapticFeedbackSetting).toHaveBeenCalledWith(false);
      // Local `hapticEnabled` state now drives the controlled checkbox.
      expect(haptic).not.toBeChecked();
    });

    it('initialises the haptic toggle as off when the helper reports disabled', () => {
      mockIsHapticFeedbackEnabled.mockReturnValue(false);

      render(<GeneralSettings />);

      expect(screen.getByTestId(GeneralSettingsSelectors.HapticFeedbackToggle)).not.toBeChecked();
    });
  });

  describe('telemetry consent toggle', () => {
    it('renders off on a fresh install, and labels itself with the localized title and disclosure', () => {
      render(<GeneralSettings />);

      const toggle = screen.getByTestId(GeneralSettingsSelectors.TelemetryToggle);
      expect(toggle).toBeInTheDocument();
      expect(toggle).not.toBeChecked();
      expect(toggle).toHaveAttribute('name', 'telemetryEnabled');
      expect(screen.getByTestId(`${GeneralSettingsSelectors.TelemetryToggle}-title`)).toHaveTextContent(
        'helpImproveWallet'
      );
      // The disclosure is what makes the opt-in informed, so it is not optional. It renders as
      // the section's footnote rather than a toggle prop: SettingToggle deliberately has no
      // `description`, because a footnote can wrap.
      expect(screen.getByText('helpImproveWalletDescription')).toBeInTheDocument();
    });

    it('renders on when the user has already consented', () => {
      mockIsTelemetryEnabled.mockReturnValue(true);

      render(<GeneralSettings />);

      expect(screen.getByTestId(GeneralSettingsSelectors.TelemetryToggle)).toBeChecked();
    });

    it('does not touch telemetry on mount', () => {
      render(<GeneralSettings />);

      // Merely opening Settings must neither record a choice nor start sharing.
      expect(mockSetTelemetrySetting).not.toHaveBeenCalled();
      expect(mockInitCrashReporting).not.toHaveBeenCalled();
      expect(mockDropQueue).not.toHaveBeenCalled();
      expect(mockStopCrashReporting).not.toHaveBeenCalled();
    });

    it('turning it on persists usage consent without restarting crash reporting', async () => {
      initCrashReporting();
      mockInitCrashReporting.mockClear();
      render(<GeneralSettings />);
      const toggle = screen.getByTestId(GeneralSettingsSelectors.TelemetryToggle);

      fireEvent.click(toggle);
      await flushConsentWrite();

      expect(mockSetTelemetrySetting).toHaveBeenCalledTimes(1);
      // Exact argument: an inverted consent write is the bug the old logger
      // shipped, so `true` here is asserted rather than just "was called".
      expect(mockSetTelemetrySetting).toHaveBeenCalledWith(true);
      expect(mockInitCrashReporting).not.toHaveBeenCalled();
      expect(mockDropQueue).not.toHaveBeenCalled();
      expect(mockStopCrashReporting).not.toHaveBeenCalled();
      expect(mockCrashReportingActive).toBe(true);
      expect(toggle).toBeChecked();
    });

    it('turning it off drops queued usage before persisting refusal and keeps crash reporting active', async () => {
      mockIsTelemetryEnabled.mockReturnValue(true);
      initCrashReporting();
      mockInitCrashReporting.mockClear();
      render(<GeneralSettings />);
      const toggle = screen.getByTestId(GeneralSettingsSelectors.TelemetryToggle);

      fireEvent.click(toggle);
      await flushConsentWrite();

      expect(mockSetTelemetrySetting).toHaveBeenCalledTimes(1);
      expect(mockSetTelemetrySetting).toHaveBeenCalledWith(false);
      expect(mockDropQueue).toHaveBeenCalledTimes(1);
      expect(mockDropQueue.mock.invocationCallOrder[0]).toBeLessThan(
        mockSetTelemetrySetting.mock.invocationCallOrder[0]!
      );
      expect(mockStopCrashReporting).not.toHaveBeenCalled();
      expect(mockInitCrashReporting).not.toHaveBeenCalled();
      expect(mockCrashReportingActive).toBe(true);
      expect(toggle).not.toBeChecked();
    });

    it('keeps crash reporting active through a full usage opt-in / opt-out round trip', async () => {
      initCrashReporting();
      mockInitCrashReporting.mockClear();
      render(<GeneralSettings />);
      const toggle = screen.getByTestId(GeneralSettingsSelectors.TelemetryToggle);

      fireEvent.click(toggle);
      await flushConsentWrite();
      fireEvent.click(toggle);
      await flushConsentWrite();

      expect(mockSetTelemetrySetting.mock.calls).toEqual([[true], [false]]);
      expect(mockInitCrashReporting).not.toHaveBeenCalled();
      expect(mockDropQueue).toHaveBeenCalledTimes(1);
      expect(mockStopCrashReporting).not.toHaveBeenCalled();
      expect(mockCrashReportingActive).toBe(true);
      expect(toggle).not.toBeChecked();
    });
  });
});
