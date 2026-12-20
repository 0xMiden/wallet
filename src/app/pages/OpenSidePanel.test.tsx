import React from 'react';

import i18n from 'i18next';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import { closeOnboardingTab, openSidePanelToWallet } from 'lib/extension/side-panel-handoff';
import { createPlatformCredential } from 'lib/platform-auth/webauthn';
import { navigate } from 'lib/woozie';

import OpenSidePanel from './OpenSidePanel';
import en from '../../../public/_locales/en/en.json';

// Regression test for the onboarding "Your <highlight>Wallet</highlight> is
// ready!" bug: this completion screen used to render the title via plain
// `t('yourWalletIsReady')`, which returns the raw string with `<highlight>`
// markup. Because `t()` does not parse i18n tags, the tags showed up as
// literal text. The fix renders the title through `<Trans>` (matching
// Confirmation.tsx), so `<highlight>` becomes a styled <span>.
//
// The test deliberately uses the REAL react-i18next + Message components and
// seeds a real i18n instance from the production en.json, so it exercises the
// actual tag parsing rather than a stand-in. It also covers the screen's
// ready/not-ready branches and the "Open wallet" handoff outcomes.

// `mock`-prefixed so jest's hoisted mock factory may reference it.
let mockReady = true;
let mockPasskeyAvailable = false;
let mockStagedPassword: string | undefined;
const mockPlatformUnlock = jest.fn();
const mockRefresh = jest.fn();
jest.mock('app/hooks/usePlatformUnlock', () => ({
  usePlatformUnlock: () => ({
    state: { available: mockPasskeyAvailable, hasPassword: true, credential: null },
    refresh: mockRefresh
  })
}));
jest.mock('app/onboarding-finish', () => ({
  useOnboardingPasskeyAvailable: () => Boolean(mockStagedPassword),
  takeOnboardingPasskeyPassword: () => {
    const password = mockStagedPassword;
    mockStagedPassword = undefined;
    return password;
  },
  clearOnboardingPasskeyPassword: () => {
    mockStagedPassword = undefined;
  }
}));
jest.mock('app/templates/PasskeyUnlockSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="passkey-setup-form" />
}));

jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { Success: 'Success' }
}));

jest.mock('components/Button', () => ({
  ButtonVariant: { Secondary: 'secondary' },
  Button: ({ title, onClick, className }: { title: string; onClick?: () => void; className?: string }) => (
    <button type="button" onClick={onClick} className={className}>
      {title}
    </button>
  )
}));

jest.mock('lib/extension/side-panel-handoff', () => ({
  closeOnboardingTab: jest.fn(),
  openSidePanelToWallet: jest.fn()
}));

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ ready: mockReady, platformUnlock: mockPlatformUnlock })
}));

jest.mock('lib/platform-auth/webauthn', () => ({ createPlatformCredential: jest.fn() }));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const mockOpenSidePanel = openSidePanelToWallet as jest.Mock;
const mockCloseTab = closeOnboardingTab as jest.Mock;
const mockNavigate = navigate as jest.Mock;
const mockCreate = jest.mocked(createPlatformCredential);

describe('OpenSidePanel', () => {
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;
  let testI18n: typeof i18n;

  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(async () => {
    mockReady = true;
    mockPasskeyAvailable = false;
    mockStagedPassword = undefined;
    mockOpenSidePanel.mockReset();
    mockCloseTab.mockReset();
    mockNavigate.mockReset();
    mockCreate.mockReset();
    mockPlatformUnlock.mockReset();
    mockRefresh.mockReset().mockResolvedValue(undefined);

    testI18n = i18n.createInstance();
    await testI18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      interpolation: { escapeValue: false, prefix: '$', suffix: '$' },
      resources: { en: { translation: en } }
    });
  });

  it('enrolls directly from the wallet-ready button using the staged password and native PRF', async () => {
    mockPasskeyAvailable = true;
    const password = 'fixture onboarding password';
    mockStagedPassword = password;
    const enrollmentId = 'A'.repeat(43);
    const credential = { credentialId: 'BQYHCA', prfSalt: 'B'.repeat(43), backupEligible: true };
    const prfSecret = 'C'.repeat(43);
    mockPlatformUnlock
      .mockResolvedValueOnce({ action: 'begin', enrollmentId })
      .mockResolvedValueOnce({ action: 'track' })
      .mockResolvedValueOnce({ action: 'commit' });
    mockCreate.mockImplementation(async onCreated => {
      await onCreated(credential.credentialId, credential.prfSalt, credential.backupEligible);
      return { credentialId: credential.credentialId, prfSecret };
    });

    await render();
    expect(mockCreate).not.toHaveBeenCalled();
    const button = buttonWithTitle(en.passkeyEnable);
    expect(button).toBeDefined();
    await act(async () => button?.click());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockPlatformUnlock.mock.calls).toEqual([
      [{ action: 'begin', expectedCredentialId: null }],
      [{ action: 'track', enrollmentId, credential }],
      [{ action: 'commit', enrollmentId, password, prfSecret }]
    ]);
    expect(testContainer!.querySelector('[data-testid="passkey-setup-form"], input[type="password"]')).toBeNull();
    expect(mockOpenSidePanel).not.toHaveBeenCalled();
  });

  it('gives Open wallet and Enable passkey unlock the same full-width class', async () => {
    mockPasskeyAvailable = true;
    mockStagedPassword = 'fixture onboarding password';
    await render();

    expect(buttonWithTitle(en.openWallet)).toHaveClass('max-w-none');
    expect(buttonWithTitle(en.passkeyEnable)).toHaveClass('max-w-none');
  });

  it('omits passkey enrollment when there is no staged onboarding password', async () => {
    mockPasskeyAvailable = true;
    await render();

    expect(buttonWithTitle(en.openWallet)).toBeDefined();
    expect(buttonWithTitle(en.passkeyEnable)).toBeUndefined();
  });

  it('abandons enrollment if the onboarding password expires during the native prompt', async () => {
    mockPasskeyAvailable = true;
    mockStagedPassword = 'fixture onboarding password';
    const enrollmentId = 'A'.repeat(43);
    mockPlatformUnlock
      .mockResolvedValueOnce({ action: 'begin', enrollmentId })
      .mockResolvedValueOnce({ action: 'track' })
      .mockResolvedValueOnce({ action: 'abandon' });
    let approve = () => {};
    const nativePrompt = new Promise<void>(resolve => {
      approve = resolve;
    });
    mockCreate.mockImplementation(async onCreated => {
      await nativePrompt;
      await onCreated('BQYHCA', 'B'.repeat(43), true);
      return { credentialId: 'BQYHCA', prfSecret: 'C'.repeat(43) };
    });

    await render();
    await act(async () => buttonWithTitle(en.passkeyEnable)?.click());
    expect(mockCreate).toHaveBeenCalledTimes(1);
    mockStagedPassword = undefined;
    await act(async () => approve());

    expect(mockPlatformUnlock.mock.calls.map(([request]) => request.action)).toEqual(['begin', 'track', 'abandon']);
    expect(testContainer!.textContent).toContain(en.passkeyOnboardingSetupFailed);
  });

  afterEach(async () => {
    if (testRoot) {
      await act(async () => {
        testRoot!.unmount();
      });
      testRoot = null;
    }
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  const render = async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    await act(async () => {
      testRoot!.render(
        <I18nextProvider i18n={testI18n}>
          <OpenSidePanel />
        </I18nextProvider>
      );
    });
  };

  const buttonWithTitle = (title: string) =>
    Array.from(testContainer!.querySelectorAll('button')).find(button => button.textContent === title);

  const clickOpenWallet = async () => {
    const button = testContainer!.querySelector('button');
    await act(async () => {
      button!.click();
      // Flush the handler's awaited promises (openSidePanelToWallet, then
      // closeOnboardingTab) and any resulting state updates.
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('titles the page in plain ink, with no highlighted word', async () => {
    await render();

    const heading = testContainer!.querySelector('h1');
    expect(heading?.textContent).toBe('Your wallet is ready!');
    expect(heading).toHaveClass('text-ink');
    expect(heading?.querySelector('span')).toBeNull();
  });

  it('draws the outcome as the shared hero with Open wallet pinned in the footer', async () => {
    await render();

    expect(testContainer!.querySelector('h1')).toHaveClass('text-hero-name');
    expect(testContainer!.querySelector('[data-slot="footer"] button')).toHaveTextContent(/open/i);
  });

  it('marks itself with the one hook that identifies this screen and nothing else', async () => {
    await render();

    // `yourWalletIsReady` and `openWallet` are both rendered verbatim by
    // Confirmation.tsx, so before this id existed the E2E suites had no way to
    // tell "handed off to the panel" from "still on the confirmation screen" —
    // and when the telemetry consent screen was inserted between the two, the
    // text assertion went on passing on the screen the flow had not left.
    expect(testContainer!.querySelector('[data-testid="finish-side-panel"]')).not.toBeNull();
  });

  it('carries that hook while still creating, so it marks the screen and not just its ready state', async () => {
    mockReady = false;
    await render();

    expect(testContainer!.querySelector('[data-testid="finish-side-panel"]')).not.toBeNull();
  });

  it('shows a flow-neutral spinner while the wallet is still being set up', async () => {
    mockReady = false;
    await render();

    expect(testContainer!.querySelector('[data-testid="spinner"]')).not.toBeNull();
    expect(testContainer!.querySelector('h1')).toBeNull();
    expect(testContainer!.textContent).toContain('Setting up your wallet');
    expect(testContainer!.textContent).not.toContain('Creating your wallet');
  });

  it('opens the side panel and closes the onboarding tab on success', async () => {
    mockOpenSidePanel.mockResolvedValue(true);
    mockCloseTab.mockResolvedValue(true);
    await render();

    await clickOpenWallet();

    expect(mockOpenSidePanel).toHaveBeenCalledTimes(1);
    expect(mockCloseTab).toHaveBeenCalledTimes(1);
    // Tab closed successfully — no fallback navigation.
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('falls back to the wallet home when the side panel fails to open', async () => {
    mockOpenSidePanel.mockResolvedValue(false);
    await render();

    await clickOpenWallet();

    expect(mockOpenSidePanel).toHaveBeenCalledTimes(1);
    expect(mockCloseTab).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('falls back to the wallet home when the onboarding tab cannot be closed', async () => {
    mockOpenSidePanel.mockResolvedValue(true);
    mockCloseTab.mockResolvedValue(false);
    await render();

    await clickOpenWallet();

    expect(mockCloseTab).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });
});
