import React from 'react';

import { App } from '@capacitor/app';
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { getCurrentLocale } from 'lib/i18n/core';
import { initMobileBackHandler } from 'lib/mobile/back-handler';
import { hapticLight } from 'lib/mobile/haptics';
import { _resetEdgeSwipeOwnershipForTest } from 'lib/mobile/useEdgeSwipeBack';
import type { PlatformUnlockState } from 'lib/platform-auth/types';
import { SeedPhraseStatus } from 'lib/shared/types';
import { goBack, navigate } from 'lib/woozie';

import { PRIVACY_POLICY_URL, TERMS_OF_USE_URL } from '../constants';

// ---------------------------------------------------------------------------
// Mutable state used by the store / platform / motion mocks. Names are
// `mock`-prefixed so jest allows them inside the (hoisted) mock factories.
// ---------------------------------------------------------------------------
type MockAccount = { type?: string; hotPublicKey?: string; hdIndex?: number } | undefined;
const mockWalletState: {
  currentAccount: MockAccount;
  accounts: NonNullable<MockAccount>[];
  seedPhraseStatus?: SeedPhraseStatus;
} = {
  currentAccount: { type: 'on-chain' },
  accounts: [{ type: 'on-chain' }],
  seedPhraseStatus: 'stored'
};
let mockIsMobile = false;
let mockIsExtension = false;
let mockIsIOS = false;
let mockWalletLocked = false;
let mockHistoryPosition = 1;
let mockReduceMotion: boolean | null = false;
let mockPlatformState: PlatformUnlockState = { available: false, hasPassword: false, credential: null };
let mockPlatformLoading = false;

let mockBurnerShieldEnabled = false;
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));
jest.mock('app/components/shield/RetiredShieldsSection', () => ({
  RetiredShieldsSection: () => <div data-testid="retired-shields-page" />
}));
jest.mock(
  'app/hooks/usePlatformUnlock',
  () => ({
    usePlatformUnlock: () => ({ state: mockPlatformState, loading: mockPlatformLoading, refresh: jest.fn() })
  }),
  { virtual: true }
);
jest.mock(
  'app/templates/PasskeyUnlockSettings',
  () => ({
    __esModule: true,
    default: mockLayoutPage('passkey-settings')
  }),
  { virtual: true }
);

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// framer-motion: AnimatePresence renders children; every `motion.X` becomes
// the plain tag it wraps (so `motion.h1` still exposes an `h1`, e.g. the
// TabHeader title/search swap), with the animation-only props dropped and
// everything else (including `data-testid`, `className`) passed through.
jest.mock('framer-motion', () => {
  const react = require('react');
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    motion: new Proxy(
      {},
      {
        get:
          (_target: unknown, tag: string) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ({ children, initial, animate, exit, transition, ...rest }: any) =>
            react.createElement(tag, rest, children)
      }
    ),
    useReducedMotion: () => mockReduceMotion
  };
});

// Deterministic network so the module-level `isDevnet` picks the "orange"
// icon set. The devnet branch is exercised separately via isolateModules.
jest.mock('lib/miden-chain/constants', () => ({
  DEFAULT_NETWORK: 'testnet',
  MIDEN_NETWORK_NAME: { DEVNET: 'devnet', TESTNET: 'testnet', MAINNET: 'mainnet' }
}));

// Defaults to hidden; individual tests flip `mockShowDevEndpoints.value` to
// exercise the row's async, cancellation-safe mount effect.
const mockShowDevEndpoints = { value: false };
const mockIsEndpointOverrideActive = jest.fn(() => Promise.resolve(mockShowDevEndpoints.value));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  isEndpointOverrideActive: () => mockIsEndpointOverrideActive(),
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: () => 'https://rpc.example',
  subscribeEffectiveEndpoints: () => () => undefined
}));

jest.mock('@capacitor/app', () => ({
  App: { addListener: jest.fn(), minimizeApp: jest.fn() }
}));

let mockChildBackHandler: (() => boolean | void) | null = null;
let mockChildPauseEdgeSwipe = false;
jest.mock('app/templates/CryptographySettings', () => {
  const { SubPageLayout } = jest.requireActual('components/ui/SubPageLayout');
  const { usePauseParentEdgeSwipe } = jest.requireActual('lib/mobile/useEdgeSwipeBack');
  const { useMobileBackHandler } = jest.requireActual('lib/mobile/useMobileBackHandler');
  return {
    __esModule: true,
    default: function MockCryptographySettings() {
      usePauseParentEdgeSwipe(mockChildPauseEdgeSwipe);
      useMobileBackHandler(() => (mockChildBackHandler ? mockChildBackHandler() : false), []);
      return (
        <SubPageLayout data-testid="cryptography">
          <span />
        </SubPageLayout>
      );
    }
  };
});

jest.mock('lib/store', () => ({
  selectIsLocked: () => mockWalletLocked,
  useWalletStore: Object.assign((selector: (s: typeof mockWalletState) => unknown) => selector(mockWalletState), {
    getState: () => mockWalletState
  })
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: () => mockIsMobile,
  isExtension: () => mockIsExtension,
  isIOS: () => mockIsIOS,
  isAndroid: () => false
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn()
}));

// External-browser helper: window.open a new tab on desktop / native
// InAppBrowser overlay on mobile. Mocked so the "Send feedback" row can be
// asserted without touching the real platform bridge.
const mockOpenExternalUrl = jest.fn();
jest.mock('lib/mobile/external-browser', () => ({
  openExternalUrl: (...args: unknown[]) => mockOpenExternalUrl(...args)
}));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  HistoryAction: { Push: 'push', Replace: 'replace' },
  // Read by useBackWithFallback at call time, which decides whether the sub-page
  // header's back button pops history or falls back to the settings root.
  createLocationState: () => ({ historyPosition: mockHistoryPosition, href: 'http://localhost/#/settings/sub' }),
  listen: () => () => undefined
}));

jest.mock('lib/i18n/core', () => ({
  getCurrentLocale: jest.fn(() => 'en-US')
}));

jest.mock('screens/onboarding/types', () => ({
  WalletType: { OffChain: 'off-chain', Guardian: 'guardian', OnChain: 'on-chain' }
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: new Proxy({}, { get: (_t, prop) => String(prop) })
}));

jest.mock('components/Button', () => ({
  __esModule: true,
  // Fires the haptic the real Button fires on every click (Button.tsx). Without
  // it the mock made a caller adding its own invisible here — which is exactly
  // how both seed-warning handlers came to double-buzz.
  Button: ({ title, onClick, variant }: { title: string; onClick?: () => void; variant?: string }) => (
    <button
      type="button"
      data-testid={`btn-${title}`}
      data-variant={variant}
      onClick={() => {
        hapticLight();
        onClick?.();
      }}
    >
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary' }
}));

jest.mock('components/PageHeader', () => ({
  PageHeader: ({
    title,
    onBack,
    focusTitleOnMount
  }: {
    title: string;
    onBack?: () => void;
    focusTitleOnMount?: boolean;
  }) => (
    <div data-testid="nav-header" data-focus-title={String(Boolean(focusTitleOnMount))}>
      <span data-testid="nav-title">{title}</span>
      <button type="button" data-testid="nav-back" onClick={onBack}>
        back
      </button>
    </div>
  )
}));

// ListRow stub surfaces every prop the page wires up so we can assert routing
// intent (route or external link), per-item testID, trailing value, chevron and
// the click handler.
jest.mock('components/ui/ListRow', () => ({
  ListRow: ({
    title,
    to,
    href,
    value,
    chevron,
    onClick,
    'data-testid': dataTestId
  }: {
    title: string;
    to?: string;
    href?: string;
    value?: string;
    chevron?: boolean;
    onClick?: () => void;
    'data-testid'?: string;
  }) => (
    <button
      type="button"
      data-testid={`row-${title}`}
      data-selector={dataTestId}
      data-slug={String(to ?? href)}
      data-external={String(href !== undefined)}
      data-righttext={value === undefined ? 'undefined' : String(value)}
      data-chevron={String(chevron ?? Boolean(to || href))}
      // The real ListRow produces exactly one hapticLight per tap on every
      // branch: the external anchor and the <button> call it directly, and the
      // routed <Link> gets one from woozie's Link (Link.tsx). The mock has to
      // buzz, or a caller adding its own — which the recovery-phrase row once
      // did, buzzing twice — is invisible here.
      onClick={() => {
        hapticLight();
        onClick?.();
      }}
    >
      {title}
    </button>
  )
}));

// Every settings template renders as an inert stub. Pages that render the shared
// SubPageLayout are stubbed THROUGH it (the real layout, over the PageHeader mock
// above), so the header they take from this host is still what is asserted.
function mockLayoutPage(testId: string) {
  return function MockLayoutPage() {
    const { SubPageLayout } = jest.requireActual('components/ui/SubPageLayout');
    return (
      <SubPageLayout data-testid={testId}>
        <span />
      </SubPageLayout>
    );
  };
}

jest.mock('app/templates/GeneralSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('general-settings')
}));

jest.mock('app/templates/AddressBook', () => ({ __esModule: true, default: mockLayoutPage('address-book') }));
jest.mock('app/templates/DAppDrawerSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('dapp-drawer-settings')
}));
jest.mock('app/templates/DAppSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('dapp-settings')
}));
jest.mock('app/templates/EditMidenFaucetId', () => ({
  __esModule: true,
  default: mockLayoutPage('edit-faucet')
}));
jest.mock('app/templates/DeviceSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('device-settings-body')
}));
jest.mock('app/templates/GuardianSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('guardian-settings-body')
}));
jest.mock('app/templates/KeysSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('keys-settings')
}));
jest.mock('app/templates/LanguageSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('language-settings')
}));
jest.mock('app/templates/MidenNameSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('miden-name-settings')
}));
// Off by default: the Miden Name tests turn the deployment on.
let mockMidenNameSupported = false;
jest.mock('lib/miden/name/config', () => ({
  isMidenNameSupported: () => mockMidenNameSupported
}));
jest.mock('app/templates/SpendingLimits', () => ({
  __esModule: true,
  default: mockLayoutPage('spending-limits-settings')
}));
jest.mock('app/templates/RevealSecret', () => ({
  __esModule: true,
  default: function MockRevealSecret({ reveal }: { reveal: string }) {
    const { SubPageLayout } = jest.requireActual('components/ui/SubPageLayout');
    return (
      <SubPageLayout data-testid="reveal-secret">
        <span>{reveal}</span>
      </SubPageLayout>
    );
  }
}));
jest.mock('app/templates/RevealSeedPhrase', () => ({
  __esModule: true,
  default: () => <div data-testid="reveal-seed-flow" />
}));
jest.mock('app/templates/VerifySeedPhraseFlow', () => ({
  __esModule: true,
  default: () => <div data-testid="verify-seed-flow" />
}));
jest.mock('screens/encrypted-file-flow/EncryptedFileManager', () => ({
  EncryptedFileFlow: () => <div data-testid="encrypted-file-flow" />
}));
jest.mock('app/templates/RecoveryPhraseSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('recovery-phrase-settings')
}));
jest.mock('./AdvancedSettings', () => ({
  __esModule: true,
  default: mockLayoutPage('advanced-settings')
}));
jest.mock('./ExportAccountFile', () => ({
  __esModule: true,
  default: mockLayoutPage('export-account-file')
}));
jest.mock('./Networks', () => ({
  __esModule: true,
  default: mockLayoutPage('networks-settings')
}));
jest.mock('./RecoverLockedFunds', () => ({
  __esModule: true,
  default: mockLayoutPage('recover-locked-funds')
}));

// Venue stores check the platform when Settings loads.
const { default: Settings } = jest.requireActual<typeof import('./Settings')>('./Settings');

const mockNavigate = navigate as jest.Mock;
const mockGoBack = goBack as jest.Mock;
const mockHapticLight = hapticLight as jest.Mock;
const mockGetCurrentLocale = getCurrentLocale as jest.Mock;

// The wallet holds just this account unless a test adds more.
function setAccount(account: MockAccount) {
  mockWalletState.currentAccount = account;
  mockWalletState.accounts = account ? [account] : [];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockIsMobile = false;
  mockIsExtension = false;
  mockIsIOS = false;
  mockWalletLocked = false;
  mockChildBackHandler = null;
  mockChildPauseEdgeSwipe = false;
  mockHistoryPosition = 1;
  mockReduceMotion = false;
  mockShowDevEndpoints.value = false;
  mockMidenNameSupported = false;
  mockPlatformState = { available: false, hasPassword: false, credential: null };
  mockPlatformLoading = false;
  mockWalletState.seedPhraseStatus = 'stored';
  setAccount({ type: 'on-chain' });
  mockGetCurrentLocale.mockReturnValue('en-US');
  document.body.removeAttribute('data-drawer-open');
  document.body.removeAttribute('data-edge-to-edge');
});

afterEach(() => {
  document.body.removeAttribute('data-drawer-open');
  document.body.removeAttribute('data-edge-to-edge');
});

describe('Settings passkey availability', () => {
  it('keeps the settings entry discoverable on Chromium extensions even if capability detection fails', () => {
    const target = process.env.TARGET_BROWSER;
    process.env.TARGET_BROWSER = 'chrome';
    mockIsExtension = true;
    try {
      render(<Settings />);
      expect(screen.getByRole('button', { name: 'passkeyUnlock' })).toBeVisible();
    } finally {
      if (target === undefined) delete process.env.TARGET_BROWSER;
      else process.env.TARGET_BROWSER = target;
    }
  });
  it('offers the passkey settings route for an eligible password wallet', () => {
    mockPlatformState = { available: true, hasPassword: true, credential: null };
    render(<Settings />);
    expect(screen.getByRole('button', { name: 'passkeyUnlock' })).toHaveAttribute(
      'data-slug',
      '/settings/passkey-unlock'
    );
  });

  it('resolves an eligible direct route with its shared page header', () => {
    mockPlatformState = { available: true, hasPassword: true, credential: null };
    render(<Settings tabSlug="passkey-unlock" />);
    expect(screen.getByTestId('nav-title')).toHaveTextContent('passkeyUnlock');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each<PlatformUnlockState>([
    { available: false, hasPassword: true, credential: null },
    { available: true, hasPassword: false, credential: null }
  ])('hides both the row and direct route when unavailable: %j', state => {
    mockPlatformState = state;
    const view = render(<Settings />);
    expect(screen.queryByRole('button', { name: 'passkeyUnlock' })).not.toBeInTheDocument();
    view.rerender(<Settings tabSlug="passkey-unlock" />);
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
  });

  it('does not discard a direct route while eligibility is still loading', () => {
    mockPlatformLoading = true;
    const view = render(<Settings tabSlug="passkey-unlock" />);
    expect(mockNavigate).not.toHaveBeenCalled();
    mockPlatformLoading = false;
    mockPlatformState = { available: true, hasPassword: true, credential: null };
    view.rerender(<Settings tabSlug="passkey-unlock" />);
    expect(screen.getByTestId('nav-title')).toHaveTextContent('passkeyUnlock');
  });
});

describe('Settings page - root menu (non-guardian)', () => {
  it.each<SeedPhraseStatus | undefined>(['removing', 'removed', 'unavailable', undefined])(
    'hides recovery phrase settings when seed status is %s',
    status => {
      mockWalletState.seedPhraseStatus = status;
      render(<Settings tabSlug={null} />);

      expect(screen.queryByTestId('row-recoveryPhrase')).not.toBeInTheDocument();
    }
  );

  // Hiding the ROW is deliberate (above). Hiding the ROUTE is not: `allTabs` is
  // what resolves a sub-page, and the panel behind this slug is the only place
  // that reports an interrupted removal. Without it a wallet stuck at 'removing'
  // is indistinguishable from a finished one while the seed stays unusable.
  it.each<SeedPhraseStatus>(['removing', 'removed', 'unavailable'])(
    'still resolves the seed sub-page route when the row is hidden, status %s',
    status => {
      mockWalletState.seedPhraseStatus = status;
      mockNavigate.mockClear();

      render(<Settings tabSlug="remove-seed-phrase" />);

      expect(screen.getByTestId('verify-seed-flow')).toBeInTheDocument();
      // invalidTab would bounce the user back to the menu instead.
      expect(mockNavigate).not.toHaveBeenCalledWith('/me', expect.anything());
    }
  );

  // The other side of that rule. RevealSecret returns null once the seed is gone,
  // so restoring this route would resolve to a header over an empty body. Only a
  // tab whose panel actually reports the state earns its route back.
  it('does not restore the route of a seed-gated tab whose panel renders nothing', () => {
    mockWalletState.seedPhraseStatus = 'removed';
    mockNavigate.mockClear();

    render(<Settings tabSlug="reveal-private-key" />);

    expect(mockNavigate).toHaveBeenCalledWith('/me', expect.anything());
  });

  it('removes the recovery phrase settings when the seed status changes', () => {
    const view = render(<Settings tabSlug={null} />);
    expect(screen.getByTestId('row-recoveryPhrase')).toBeInTheDocument();

    mockWalletState.seedPhraseStatus = 'removed';
    view.rerender(<Settings tabSlug={null} />);

    expect(screen.queryByTestId('row-recoveryPhrase')).not.toBeInTheDocument();
  });

  describe('the version line', () => {
    // The count reads the event's own time stamp; React falls back to Date.now() for a zero one.
    const tapVersionAt = (timeStamp: number) => {
      const line = screen.getByText('settingsVersion');
      const event = createEvent.click(line);
      Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      fireEvent(line, event);
    };
    const tapVersion = (times: number, start: number, gap: number) => {
      for (let i = 0; i < times; i++) tapVersionAt(start + i * gap);
    };

    it('opens Developer Settings after seven taps, each within two seconds of the one before', () => {
      render(<Settings tabSlug={null} />);
      tapVersion(7, 10_000, 2_000);
      expect(navigate).toHaveBeenCalledWith('/developer-settings');
    });

    it('opens nothing after six taps', () => {
      render(<Settings tabSlug={null} />);
      tapVersion(6, 10_000, 300);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('opens nothing when the seventh tap comes more than two seconds after the sixth', () => {
      render(<Settings tabSlug={null} />);
      tapVersion(6, 10_000, 300);
      tapVersionAt(10_000 + 5 * 300 + 2_001);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('looks and reads as plain text: no style, role or focus stop of a control', () => {
      render(<Settings tabSlug={null} />);
      const line = screen.getByText('settingsVersion');
      expect(line.tagName).toBe('P');
      expect(line).toHaveAttribute('class', 'px-1 text-caption text-muted');
      expect(line).not.toHaveAttribute('role');
      expect(line).not.toHaveAttribute('tabindex');
    });
  });

  it('renders the Profile settings menu without a standalone header or back button', () => {
    render(<Settings />);
    expect(screen.getByTestId('profile-settings-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-header')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nav-back')).not.toBeInTheDocument();
    expect(screen.getByText('settingsVersion')).toBeInTheDocument();
  });

  it('renders all four group headings', () => {
    render(<Settings tabSlug={null} />);

    ['preferences', 'security', 'developer', 'about'].forEach(key => {
      expect(screen.getByRole('heading', { name: key })).toBeInTheDocument();
    });
  });

  it('renders preference / security / developer menu items but hides guardian-only entries', () => {
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-generalSettings')).toBeInTheDocument();
    expect(screen.getByTestId('row-addressBook')).toBeInTheDocument();
    expect(screen.getByTestId('row-language')).toBeInTheDocument();
    expect(screen.getByTestId('row-recoveryPhrase')).toBeInTheDocument();
    expect(screen.getByTestId('row-keys')).toBeInTheDocument();
    expect(screen.getByTestId('row-spendingLimits')).toBeInTheDocument();
    expect(screen.getByTestId('row-encryptedWalletFile')).toBeInTheDocument();
    expect(screen.getByTestId('row-advancedSettings')).toBeInTheDocument();
    expect(screen.getByTestId('row-authorizedDApps')).toBeInTheDocument();

    // Guardian-gated entry absent for a non-guardian account.
    expect(screen.queryByTestId('row-guardianSettings')).not.toBeInTheDocument();
  });

  it('draws each group as a section label over a plain group whose rows all show a chevron', () => {
    render(<Settings tabSlug={null} />);

    // Settings' group headers are the `lg` SectionHeader variant, not the plain
    // 13px muted list-group label: 18px Nunito extrabold `ink`.
    const heading = screen.getByRole('heading', { level: 2, name: 'preferences' });
    expect(heading).toHaveClass('text-ink', 'text-title-section');
    const row = screen.getByTestId('row-generalSettings');
    // Plain surface: no fill, rows flush with the page margin, hairlines full width.
    expect(row.parentElement).not.toHaveClass('bg-fill');
    expect(row.parentElement).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
    // The header drops the label's 4px inset so its glyph lines up with the rows.
    expect(heading.closest('.px-0')).not.toBeNull();
    screen.getAllByTestId(/^row-/).forEach(r => expect(r).toHaveAttribute('data-chevron', 'true'));
  });

  it('shows each group header with its white glyph on a tinted 32px circle', () => {
    render(<Settings tabSlug={null} />);

    const tints: Record<string, string> = {
      preferences: 'bg-tx-sent',
      security: 'bg-tx-received',
      developer: 'bg-tx-earn',
      about: 'bg-tx-swap'
    };
    Object.entries(tints).forEach(([key, tint]) => {
      const heading = screen.getByRole('heading', { level: 2, name: key });
      // The icon circle is `heading`'s sibling, both under the icon+label wrapper.
      const glyphCircle = heading.previousElementSibling;
      expect(glyphCircle).toHaveAttribute('aria-hidden', 'true');
      expect(glyphCircle).toHaveClass('h-8', 'w-8', 'rounded-full', tint);
      expect(glyphCircle).not.toHaveClass('bg-fill');
      expect(glyphCircle?.querySelector('svg')).toBeInTheDocument();
    });
  });

  it('routes Cryptography from the Profile security group', () => {
    render(<Settings tabSlug={null} />);

    const heading = screen.getByRole('heading', { level: 2, name: 'security' });
    const cryptography = screen.getByTestId('row-cryptography');
    expect(heading.closest('section')).toContainElement(cryptography);
    expect(cryptography).toHaveAttribute('data-slug', '/settings/cryptography');
    expect(screen.getByTestId('row-keys').nextElementSibling).toBe(cryptography);
  });

  it('passes the per-item testID through to menu items', () => {
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-generalSettings')).toHaveAttribute('data-selector', 'Settings/GeneralButton');
  });

  it('links each preference menu item to its routed settings page', () => {
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-generalSettings')).toHaveAttribute('data-slug', '/settings/general-settings');
    expect(screen.getByTestId('row-addressBook')).toHaveAttribute('data-slug', '/settings/address-book');
    expect(screen.getByTestId('row-language')).toHaveAttribute('data-slug', '/settings/language');
    expect(screen.getByTestId('row-keys')).toHaveAttribute('data-slug', '/settings/keys');
    expect(screen.getByTestId('row-spendingLimits')).toHaveAttribute('data-slug', '/settings/spending-limits');
    expect(screen.getByTestId('row-encryptedWalletFile')).toHaveAttribute(
      'data-slug',
      '/settings/encrypted-wallet-file'
    );
    expect(screen.getByTestId('row-advancedSettings')).toHaveAttribute('data-slug', '/settings/advanced-settings');
    // Distinct slug: '/settings/dapps' belongs to the connected-dApps list page.
    expect(screen.getByTestId('row-authorizedDApps')).toHaveAttribute('data-slug', '/settings/dapp-settings');
  });

  it('renders the encrypted wallet export flow on its routed settings page', () => {
    render(<Settings tabSlug="encrypted-wallet-file" />);

    expect(screen.getByTestId('encrypted-file-flow')).toBeInTheDocument();
  });

  it('sets every sub-page wholly in Nunito, through a wrapper that adds no box', () => {
    render(<Settings tabSlug="encrypted-wallet-file" />);

    const scope = screen.getByTestId('encrypted-file-flow').closest('.face-heading');
    expect(scope).toHaveClass('contents', 'face-heading');
  });

  it('leaves the root menu outside the sub-page font scope', () => {
    const { container } = render(<Settings />);

    expect(container.querySelector('.face-heading')).toBeNull();
  });

  it('renders the about group as external links with the canonical URLs and no testID', () => {
    render(<Settings tabSlug={null} />);

    const privacy = screen.getByTestId('row-privacyPolicy');
    const tos = screen.getByTestId('row-termsOfService');

    expect(privacy).toHaveAttribute('data-external', 'true');
    // Literals, not the imported constants: comparing production against the same
    // binding it reads holds for any value either of them takes, so an accidental
    // edit to `app/constants` would sail through. The "Send feedback" row in the
    // next test already pins its URL this way.
    expect(privacy).toHaveAttribute('data-slug', 'https://0xmiden.github.io/wallet/privacy/');
    // Passed through as undefined rather than coerced to '': Link tracks a
    // ButtonPress for any testID that is merely `!== undefined`, so the empty
    // string bought an analytics event with no name.
    expect(privacy).not.toHaveAttribute('data-selector');

    expect(tos).toHaveAttribute('data-external', 'true');
    expect(tos).toHaveAttribute('data-slug', 'https://0xmiden.github.io/wallet/tos/');
  });

  it('renders a discoverable "Support" row in the about group as a button (no route, keyboard-accessible)', () => {
    render(<Settings tabSlug={null} />);

    const support = screen.getByTestId('row-support');
    expect(support).toBeInTheDocument();
    expect(support).toHaveAttribute('data-selector', 'Settings/SupportButton');
    // Not an external anchor and no route → the real ListRow renders a
    // focusable <button>.
    expect(support).toHaveAttribute('data-external', 'false');
    expect(support).toHaveAttribute('data-slug', 'undefined');
  });

  it('opens the support site via the external browser (native webview on mobile / new tab on desktop) when clicked', () => {
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-support'));

    expect(mockOpenExternalUrl).toHaveBeenCalledTimes(1);
    expect(mockOpenExternalUrl).toHaveBeenCalledWith({
      url: 'https://support.miden.xyz/',
      // Translated via t('support'), unlike FEEDBACK_URL's hard-coded English
      // title — the i18n mock above returns the key itself.
      title: 'support'
    });
  });

  it('fires exactly one haptic when the Support row is tapped', () => {
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-support'));

    expect(mockHapticLight).toHaveBeenCalledTimes(1);
  });

  it('renders a discoverable "Send feedback" row in the about group as a button (no route, keyboard-accessible)', () => {
    render(<Settings tabSlug={null} />);

    const feedback = screen.getByTestId('row-sendFeedback');
    expect(feedback).toBeInTheDocument();
    expect(feedback).toHaveAttribute('data-selector', 'Settings/SendFeedbackButton');
    // Not an external anchor and no route → the real ListRow renders a
    // focusable <button>.
    expect(feedback).toHaveAttribute('data-external', 'false');
    expect(feedback).toHaveAttribute('data-slug', 'undefined');
  });

  it('opens the feedback form via the external browser (native webview on mobile / new tab on desktop) when clicked', () => {
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-sendFeedback'));

    expect(mockOpenExternalUrl).toHaveBeenCalledTimes(1);
    expect(mockOpenExternalUrl).toHaveBeenCalledWith({
      url: 'https://support.miden.xyz/contact/',
      title: 'Send feedback'
    });
  });

  it('shows the resolved language label on the language item (known locale)', () => {
    mockGetCurrentLocale.mockReturnValue('en-US');
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-language')).toHaveAttribute('data-righttext', 'English');
  });

  it('falls back to the raw base locale when there is no label mapping', () => {
    mockGetCurrentLocale.mockReturnValue('xx-YY');
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-language')).toHaveAttribute('data-righttext', 'xx');
  });

  it('keeps the header out of the scroll region so the only back affordance stays reachable', () => {
    render(<Settings tabSlug="language" />);

    const header = screen.getByTestId('nav-header');
    const scroller = document.querySelector('.overflow-y-auto');
    // Language and Address Book overflow the popup; a header inside the scroller
    // scrolls away with them, and these pages have no other way back.
    expect(scroller).not.toBeNull();
    expect(scroller!.contains(header)).toBe(false);
  });

  it('leaves menu scrolling to Profile and gives sub-pages their own scroll area', () => {
    const { rerender } = render(<Settings />);
    expect(document.querySelector('.overflow-y-auto')).toBeNull();
    rerender(<Settings tabSlug="language" />);
    expect(document.querySelector('.overflow-y-auto')).not.toBeNull();
  });

  it('takes focus to the sub-page title, which a route change does not announce', () => {
    render(<Settings tabSlug="language" />);

    // As drawers these were dialogs and took focus on open; as routes nothing
    // moves focus and the row that opened them is gone, so it lands on <body>.
    expect(screen.getByTestId('nav-header')).toHaveAttribute('data-focus-title', 'true');
  });

  // The last three tabs that rendered inside the host's padded body (address-book, spending-limits
  // and export-account-file) draw their own SubPageLayout now, so the host has one path and no
  // wrapper: none of them may pick the blanket display face back up. `actionOnly` tabs are
  // filtered out of `activeTab` and never resolve as a route.
  it.each([['address-book'], ['spending-limits'], ['export-account-file']])(
    'puts the former host-body page %s on its own layout, with no blanket display face',
    tabSlug => {
      const { container } = render(<Settings tabSlug={tabSlug} />);

      expect(container.querySelector('.font-heading')).toBeNull();
    }
  );

  it('wraps a SubPageLayout page in no blanket display face', () => {
    // The host's old padded body set `font-heading` on everything under it, which
    // is how RevealSecret's secret textareas once inherited the display face.
    // A page on the shared layout gets none: its components (ListRow titles,
    // SectionHeader, TextField, Button) carry the type the spec gives them, and
    // body copy is Inter.
    const { container } = render(<Settings tabSlug="general-settings" />);

    expect(container.querySelector('.font-heading')).toBeNull();
  });

  // Both platforms, because the previous shape of this had to special-case them:
  // the flag was a predicate purely so it could return false on mobile.
  // `reveal-hot-key` takes the same code path but is `guardianOnly`, so it is not
  // routable from this non-guardian fixture.
  it.each([[false], [true]])('announces reveal-private-key on mobile=%s without guessing', mobile => {
    // These pages no longer declare `ownsInitialFocus`. RevealSecret focuses its
    // password box in a passive effect, which runs after the title focus and so
    // takes the caret on its own — and when there is no box to focus, the title
    // focus stands. That second case is why the host must not guess: RevealSecret
    // renders no password input at all when a hardware protector is present, so
    // suppressing the title focus there left these two recovery-material screens
    // with focus on <body> and nothing announced.
    mockIsMobile = mobile;
    render(<Settings tabSlug="reveal-private-key" />);

    expect(screen.getByTestId('nav-header')).toHaveAttribute('data-focus-title', 'true');
  });

  it('still yields on the faucet-id page, which focuses its field on every platform', () => {
    mockIsMobile = true;
    render(<Settings tabSlug="edit-miden-faucet-id" />);

    expect(screen.getByTestId('nav-header')).toHaveAttribute('data-focus-title', 'false');
  });

  it('uses the Profile header for the settings menu', () => {
    render(<Settings />);
    expect(screen.queryByTestId('nav-header')).not.toBeInTheDocument();
  });

  it('re-announces on a sibling-to-sibling move, where only the title changes', () => {
    const { rerender } = render(<Settings tabSlug="language" />);
    const first = screen.getByTestId('nav-header');

    rerender(<Settings tabSlug="general-settings" />);

    // Every sub-page tab renders its own Component, so the move changes element type and React
    // remounts - which is what re-runs the header's focus effect. Reconciling one header would
    // announce the first page's name only. A slug key used to be credited with this and was
    // deleted once measured: removing it left this test passing.
    expect(screen.getByTestId('nav-header')).not.toBe(first);
    expect(screen.getByTestId('nav-title')).toHaveTextContent('generalSettings');

    // Going BACK to the first page must remount too, not reuse a cached instance. This half was
    // lost with the key's own test: that test was vacuous about the key, but it was the only one
    // that revisited a slug, and nothing else in this file does.
    const second = screen.getByTestId('nav-header');
    rerender(<Settings tabSlug="language" />);

    expect(screen.getByTestId('nav-header')).not.toBe(second);
    expect(screen.getByTestId('nav-title')).toHaveTextContent('language');
  });

  // The root's back-to-home button is gone: Settings is a bottom-nav
  // destination, and tab roots don't carry one (see the tab-destination test
  // in the root-menu block above). Sub-page back behaviour is unchanged and
  // still covered below.

  it('renders a preference slug as a full-screen page under a navigation header', () => {
    render(<Settings tabSlug="general-settings" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('generalSettings');
    expect(screen.getByTestId('general-settings')).toBeInTheDocument();
    expect(screen.queryByTestId('row-generalSettings')).not.toBeInTheDocument();
  });

  it('renders spending limits as an account-scoped Security settings page', () => {
    render(<Settings tabSlug="spending-limits" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('spendingLimits');
    expect(screen.getByTestId('spending-limits-settings')).toBeInTheDocument();
    expect(screen.queryByTestId('menuitem-spendingLimits')).not.toBeInTheDocument();
  });

  it('replaces an unknown slug with the Settings root route so the footer is restored', () => {
    render(<Settings tabSlug="does-not-exist" />);

    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
    expect(screen.queryByTestId('row-generalSettings')).not.toBeInTheDocument();
  });

  // An action-only row has no sub-page, so its slug must bounce exactly like an
  // unknown one rather than drawing its title over an empty body. Both rows are
  // single-segment, which is what makes them reachable by the generic route at all -
  // the external rows carry an absolute URL and no single path segment can match it.
  it.each(['support', 'send-feedback'])('replaces the action-only slug %s instead of rendering a blank page', slug => {
    render(<Settings tabSlug={slug} />);

    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
    expect(screen.queryByTestId('nav-title')).not.toBeInTheDocument();
  });
});

describe('Settings page — Miden Name', () => {
  it('hides the row and bounces the route on a network with no Miden Name deployment', () => {
    render(<Settings tabSlug={null} />);
    expect(screen.queryByTestId('row-midenName')).not.toBeInTheDocument();
  });

  it('bounces the miden-name slug when the network has no deployment', () => {
    render(<Settings tabSlug="miden-name" />);

    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
    expect(screen.queryByTestId('miden-name-settings')).not.toBeInTheDocument();
  });

  it('links the Miden Name row to its routed page in the preferences group when supported', () => {
    mockMidenNameSupported = true;
    render(<Settings tabSlug={null} />);

    const row = screen.getByTestId('row-midenName');
    expect(row).toHaveAttribute('data-slug', '/settings/miden-name');
    expect(row).toHaveAttribute('data-selector', 'Settings/MidenNameButton');
  });

  it('renders the Miden Name page under its title when supported', () => {
    mockMidenNameSupported = true;
    render(<Settings tabSlug="miden-name" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('midenName');
    expect(screen.getByTestId('miden-name-settings')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalledWith('/me', 'replace');
  });
});

describe('Settings page — guardian account', () => {
  it('links the guardian settings entry to its routed page', () => {
    setAccount({ type: 'guardian' });
    render(<Settings tabSlug={null} />);

    const row = screen.getByTestId('row-guardianSettings');
    // Was a drawer opened by an onClick; now a route, so it has to carry a slug
    // (and a selector, without which the ButtonPress fires unnamed).
    expect(row).toHaveAttribute('data-slug', '/settings/guardian-settings');
    expect(row).toHaveAttribute('data-selector', 'Settings/GuardianSettingsButton');
    expect(row).toHaveAttribute('data-external', 'false');
  });

  it('offers the encrypted wallet file to a wallet of seed-derived Guardian accounts only', () => {
    setAccount({ type: 'guardian', hdIndex: 0 });
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-encryptedWalletFile')).toBeInTheDocument();
  });

  it('shows the guardian settings entry for guardian accounts', () => {
    setAccount({ type: 'guardian' });
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-guardianSettings')).toBeInTheDocument();
  });

  it('titles the guardian settings page the same as the row that opens it', () => {
    setAccount({ type: 'guardian' });
    render(<Settings tabSlug="guardian-settings" />);

    // Not 'rotateGuardian'. That came over from the drawer title, where it named a
    // task sheet; as a routed page the <h1> is the page's identity, and this page
    // is the Guardian overview with Rotate as its CTA. `focusTitleOnMount` reads it
    // aloud, so tapping "Guardian Settings" announced "Rotate Guardian".
    expect(screen.getByTestId('nav-title')).toHaveTextContent('guardianSettings');
    expect(screen.getByTestId('guardian-settings-body')).toBeInTheDocument();
  });

  it('does not expose the guardian settings page to non-guardian accounts', () => {
    setAccount({ type: 'on-chain' });
    render(<Settings tabSlug="guardian-settings" />);

    // Redirect out of the full-screen layout to the root's tab layout.
    expect(screen.queryByTestId('guardian-settings-body')).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
  });
});

describe('Settings page — recovery phrase row', () => {
  // The row used to open a warning overlay on the Settings root, which is a tab
  // page, so the tab bar covered the overlay's Close and View. It now routes to
  // the Recovery Phrase section like every other row; the reveal and the removal
  // are that section's rows, and the warning is the reveal page's first step.
  it('routes to /settings/recovery-phrase like every other row', () => {
    render(<Settings tabSlug={null} />);

    const row = screen.getByTestId('row-recoveryPhrase');
    expect(row).toHaveAttribute('data-slug', '/settings/recovery-phrase');
    expect(row).toHaveAttribute('data-selector', 'Settings/RecoveryPhraseButton');
  });

  it('renders the Recovery Phrase section on its routed settings page', () => {
    render(<Settings tabSlug="recovery-phrase" />);

    expect(screen.getByTestId('recovery-phrase-settings')).toBeInTheDocument();
  });

  it('keeps the reveal and remove pages routable off the menu', () => {
    mockNavigate.mockClear();
    const view = render(<Settings tabSlug="reveal-seed-phrase" />);
    expect(screen.getByTestId('reveal-seed-flow')).toBeInTheDocument();

    view.rerender(<Settings tabSlug="remove-seed-phrase" />);
    expect(screen.getByTestId('verify-seed-flow')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalledWith('/me', expect.anything());
  });

  it('renders no overlay on the Settings root when the row is tapped, with a single haptic', () => {
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-recoveryPhrase'));

    expect(mockHapticLight).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('viewThisInPrivatePlace')).not.toBeInTheDocument();
    expect(screen.queryByText('pleaseWriteDownRecoveryPhrase')).not.toBeInTheDocument();
    expect(screen.queryByTestId('btn-view')).not.toBeInTheDocument();
    // Still the root menu: nothing replaced it.
    expect(screen.getByTestId('row-generalSettings')).toBeInTheDocument();
  });
});

describe('Settings page — active tab routing', () => {
  it('renders a page that sets its own header per step without one from the host', () => {
    render(<Settings tabSlug="reveal-seed-phrase" />);

    expect(screen.getByTestId('reveal-seed-flow')).toBeInTheDocument();
    // The host draws no header of its own: this page's layout sets a title and a back per step,
    // and the mock stands in for the whole page. The root menu is gone either way.
    expect(screen.queryByTestId('nav-header')).not.toBeInTheDocument();
    expect(screen.queryByTestId('row-generalSettings')).not.toBeInTheDocument();
  });

  it('renders a standard tab with a navigation header wired to goBack', () => {
    render(<Settings tabSlug="networks" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('networks');
    expect(screen.getByTestId('networks-settings')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('nav-back'));
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('hands a SubPageLayout page its title, back and focus from the route', () => {
    render(<Settings tabSlug="keys" />);

    const page = screen.getByTestId('keys-settings');
    // One header, the page's own: the host renders none of its own around it.
    expect(screen.getAllByTestId('nav-header')).toHaveLength(1);
    expect(page).toContainElement(screen.getByTestId('nav-header'));
    expect(screen.getByTestId('nav-title')).toHaveTextContent('keys');
    expect(screen.getByTestId('nav-header')).toHaveAttribute('data-focus-title', 'true');
    // The layout's body is the only scroller; the host adds no padded wrapper.
    expect(page.querySelector('[data-slot="body"]')).toHaveClass('overflow-y-auto', 'px-4');
    expect(document.querySelectorAll('.overflow-y-auto')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('nav-back'));
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('sends back to Profile, replacing, when a sub-page was opened cold', () => {
    // A deep link or a reload lands on the sub-page at the first history entry,
    // where goBack() is a no-op - the back button has to route instead, and replace so
    // forward does not walk back into the page just left.
    mockHistoryPosition = 0;
    render(<Settings tabSlug="networks" />);

    fireEvent.click(screen.getByTestId('nav-back'));

    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
  });

  it('renders the edit-miden-faucet-id tab', () => {
    render(<Settings tabSlug="edit-miden-faucet-id" />);

    expect(screen.getByTestId('edit-faucet')).toBeInTheDocument();
  });

  it('renders the hidden account-file export tab', () => {
    render(<Settings tabSlug="export-account-file" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('exportAccountFile');
    expect(screen.getByTestId('export-account-file')).toBeInTheDocument();
  });

  it('renders the hidden recover-funds tab under its own title', () => {
    render(<Settings tabSlug="recover-funds" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('recoverLockedFunds');
    expect(screen.getByTestId('recover-locked-funds')).toBeInTheDocument();
  });

  it('resolves the hidden dapps slug to the connected-dApps list page', () => {
    render(<Settings tabSlug="dapps" />);

    expect(screen.getByTestId('dapp-settings')).toBeInTheDocument();
  });

  it('resolves the dapp-settings slug to the dApps toggle page', () => {
    render(<Settings tabSlug="dapp-settings" />);

    expect(screen.getByTestId('nav-title')).toHaveTextContent('authorizedDApps');
    expect(screen.getByTestId('dapp-drawer-settings')).toBeInTheDocument();
  });

  it.each([
    [PRIVACY_POLICY_URL, 'privacyPolicy'],
    [TERMS_OF_USE_URL, 'termsOfService']
  ])('routes to the external about tab %s', (url, title) => {
    render(<Settings tabSlug={url} />);

    // Every tab's slug resolves to an active tab now, external ones included
    // whose Component renders nothing under the navigation header.
    expect(screen.getByTestId('nav-title')).toHaveTextContent(title);
    expect(screen.queryByTestId('row-generalSettings')).not.toBeInTheDocument();
  });

  it('reveals the private key for a non-guardian account', () => {
    setAccount({ type: 'on-chain' });
    render(<Settings tabSlug="reveal-private-key" />);

    expect(screen.getByTestId('reveal-secret')).toHaveTextContent('private-key');
  });

  // The cold key has no import path, so a Guardian account has no private-key
  // reveal at all: the route bounces instead of showing the cold-key bundle.
  it('does not route the private-key reveal for a guardian account', () => {
    setAccount({ type: 'guardian' });
    mockNavigate.mockClear();
    render(<Settings tabSlug="reveal-private-key" />);

    expect(screen.queryByTestId('reveal-secret')).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith('/me', expect.anything());
  });

  it('reveals the hot key for a guardian with an activated hot key', () => {
    setAccount({ type: 'guardian', hotPublicKey: '0xhotkey' });
    render(<Settings tabSlug="reveal-hot-key" />);

    expect(screen.getByTestId('reveal-secret')).toHaveTextContent('hot-key');
  });

  it('does not expose the hot key page for a guardian without an activated hot key', () => {
    setAccount({ type: 'guardian' });
    render(<Settings tabSlug="reveal-hot-key" />);

    expect(screen.queryByTestId('reveal-secret')).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
  });

  it('does not expose the hot key page for a non-guardian account', () => {
    setAccount({ type: 'on-chain', hotPublicKey: '0xhotkey' });
    render(<Settings tabSlug="reveal-hot-key" />);

    expect(screen.queryByTestId('reveal-secret')).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace');
  });
});

describe('Settings page — developer endpoints row', () => {
  it('stays hidden once the override-active check resolves false (default)', async () => {
    render(<Settings tabSlug={null} />);

    await waitFor(() => expect(mockIsEndpointOverrideActive).toHaveBeenCalled());
    expect(screen.queryByTestId('row-devEndpointsRow')).not.toBeInTheDocument();
  });

  it('appears in the developer group, linked to /settings/network-endpoints, once an override is active', async () => {
    mockShowDevEndpoints.value = true;
    render(<Settings tabSlug={null} />);

    const row = await screen.findByTestId('row-devEndpointsRow');
    expect(row).toHaveAttribute('data-slug', '/settings/network-endpoints');
  });
});

describe('Settings page — mobile body attribute effects', () => {
  it('embeds the unchanged settings groups without a second header or hiding tab navigation', () => {
    mockIsMobile = true;
    render(<Settings />);
    expect(screen.getByTestId('profile-settings-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-title')).not.toBeInTheDocument();
    for (const title of ['generalSettings', 'addressBook', 'language', 'keys', 'advancedSettings', 'privacyPolicy']) {
      expect(screen.getByTestId(`row-${title}`)).toBeInTheDocument();
    }
    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });
  it('releases dApp trays when a settings sub-page unmounts', () => {
    mockIsMobile = true;
    const { unmount } = render(<Settings tabSlug="networks" />);

    expect(document.body.hasAttribute('data-edge-to-edge')).toBe(false);
    expect(document.body.hasAttribute('data-drawer-open')).toBe(true);

    unmount();
    expect(document.body.hasAttribute('data-edge-to-edge')).toBe(false);
    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });

  it('does not mark the body edge-to-edge when an active tab is open', () => {
    mockIsMobile = true;
    render(<Settings tabSlug="networks" />);

    expect(document.body.hasAttribute('data-edge-to-edge')).toBe(false);
  });

  it('parks dApp trays on the recovery phrase sub-page and releases them on the way out', () => {
    mockIsMobile = true;
    const { unmount } = render(<Settings tabSlug="reveal-seed-phrase" />);

    expect(document.body.hasAttribute('data-drawer-open')).toBe(true);

    unmount();
    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });

  it('leaves Profile dApp trays visible until the settings sub-page opens', () => {
    mockIsMobile = true;
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-recoveryPhrase'));

    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });

  it('does not touch body attributes on non-mobile platforms', () => {
    mockIsMobile = false;
    render(<Settings tabSlug={null} />);

    fireEvent.click(screen.getByTestId('row-recoveryPhrase'));

    expect(document.body.hasAttribute('data-edge-to-edge')).toBe(false);
    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });

  it('parks dApp trays for the whole time a sub-page is open, and releases them on the way out', () => {
    // A sub-page pins its primary action to the bottom of the viewport, which is
    // exactly where a parked dApp tray floats — so the flag has to be held for
    // the whole sub-page.
    mockIsMobile = true;
    const { unmount } = render(<Settings tabSlug="keys" />);

    expect(document.body.hasAttribute('data-drawer-open')).toBe(true);

    unmount();
    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });

  it('leaves the tray flag alone on a sub-page when the platform is not mobile', () => {
    mockIsMobile = false;
    render(<Settings tabSlug="keys" />);

    expect(document.body.hasAttribute('data-drawer-open')).toBe(false);
  });
});

// NOTE ON UNREACHABLE CODE (intentionally uncovered, no source change made):
//   • The module-level `isDevnet ? …Devnet : …Orange` icon selectors (one per
//     settings icon) are decided once from the build-time DEFAULT_NETWORK
//     constant, so only one side is reachable within a single test process.
//   Covering these would require changing the source, which the task forbids.

it('has one rendering path for every sub-page: the page draws its own frame, the host adds none', () => {
  // Was three: a page on the layout, a page with its own layout inside the host's scroller, and
  // a page in a padded `font-heading` box under a header the host drew.
  for (const slug of ['address-book', 'export-account-file', 'spending-limits', 'networks']) {
    const { unmount } = render(<Settings tabSlug={slug} />);

    expect(screen.getAllByTestId('nav-header')).toHaveLength(1);
    // The layout's body is the only scroller, and nothing wraps it.
    expect(document.querySelectorAll('.overflow-y-auto')).toHaveLength(1);
    expect(document.querySelector('.font-heading')).toBeNull();

    unmount();
  }
});

// The file is the only backup of an OffChain account's private state and of an
// imported key; the recovery phrase restores neither. It exports every account,
// so the gate reads the wallet's account list, not the current account.
describe('Settings page — encrypted wallet file gate', () => {
  it('offers the file for a Guardian account when the wallet also holds an imported account', () => {
    setAccount({ type: 'guardian' });
    mockWalletState.accounts = [{ type: 'guardian' }, { type: 'on-chain' }];
    render(<Settings tabSlug={null} />);

    expect(screen.getByTestId('row-encryptedWalletFile')).toHaveAttribute(
      'data-slug',
      '/settings/encrypted-wallet-file'
    );
  });

  it('offers neither the row nor the route when every account is a key-imported Guardian account', () => {
    setAccount({ type: 'guardian', hdIndex: -1 });
    const view = render(<Settings tabSlug={null} />);
    expect(screen.queryByTestId('row-encryptedWalletFile')).not.toBeInTheDocument();

    mockNavigate.mockClear();
    view.rerender(<Settings tabSlug="encrypted-wallet-file" />);
    expect(screen.queryByTestId('encrypted-file-flow')).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith('/me', expect.anything());
  });

  it('offers the row as soon as the wallet gains an account the file restores', () => {
    setAccount({ type: 'guardian', hdIndex: -1 });
    const view = render(<Settings tabSlug={null} />);
    expect(screen.queryByTestId('row-encryptedWalletFile')).not.toBeInTheDocument();

    mockWalletState.accounts = [{ type: 'guardian' }, { type: 'on-chain' }];
    view.rerender(<Settings tabSlug={null} />);
    expect(screen.getByTestId('row-encryptedWalletFile')).toBeInTheDocument();
  });
});

describe('Settings edge swipe back', () => {
  let onNativeBack: (payload: { canGoBack: boolean; source?: string }) => void;

  beforeAll(async () => {
    mockIsMobile = true;
    await initMobileBackHandler();
    const backListener = jest.mocked(App.addListener).mock.calls.find(([name]) => name === 'backButton')?.[1];
    if (!backListener) throw new Error('Expected Capacitor backButton listener');
    onNativeBack = backListener as (payload: { canGoBack: boolean; source?: string }) => void;
  });

  beforeEach(() => {
    _resetEdgeSwipeOwnershipForTest();
    mockIsMobile = true;
    mockIsIOS = true;
  });

  it('lets a nested child handler consume native edge_swipe before parent Settings falls back to /me', () => {
    const child = jest.fn(() => true);
    mockChildBackHandler = child;
    mockHistoryPosition = 1;

    render(<Settings tabSlug="cryptography" />);

    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));

    expect(child).toHaveBeenCalledTimes(1);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('pops sub-page or replaces to /me on unlocked native edge_swipe when no child consumes it', () => {
    mockChildBackHandler = () => false;
    mockHistoryPosition = 1;
    const { unmount } = render(<Settings tabSlug="cryptography" />);

    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).toHaveBeenCalledWith('edge_swipe');
    expect(mockNavigate).not.toHaveBeenCalled();
    unmount();

    jest.clearAllMocks();
    mockHistoryPosition = 0;
    render(<Settings tabSlug="general-settings" />);
    act(() => onNativeBack({ canGoBack: false, source: 'edge_swipe' }));
    expect(mockNavigate).toHaveBeenCalledWith('/me', 'replace', 'edge_swipe');
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('ignores native edge_swipe when wallet is locked or on Settings root, and suppresses duplicate navigation while JS swipe owns the gesture', () => {
    mockHistoryPosition = 1;
    const { rerender } = render(
      <div data-page-layer>
        <Settings tabSlug="general-settings" />
      </div>
    );

    mockWalletLocked = true;
    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    mockWalletLocked = false;
    const body = screen.getByTestId('general-settings');
    fireEvent.touchStart(body, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
    fireEvent.touchMove(body, { touches: [{ identifier: 1, clientX: 30, clientY: 100 }] });

    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    fireEvent.touchCancel(body, { changedTouches: [{ identifier: 1, clientX: 30, clientY: 100 }] });
    _resetEdgeSwipeOwnershipForTest();

    rerender(
      <div data-page-layer>
        <Settings tabSlug={null} />
      </div>
    );
    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('pauses parent JS and native edge_swipe while a child calls usePauseParentEdgeSwipe(true), then resumes', () => {
    mockHistoryPosition = 1;
    mockChildPauseEdgeSwipe = true;
    const { rerender } = render(
      <div data-page-layer>
        <Settings tabSlug="cryptography" />
      </div>
    );

    const body = screen.getByTestId('cryptography');
    fireEvent.touchStart(body, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
    fireEvent.touchMove(body, { touches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(body, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => onNativeBack({ canGoBack: true, source: 'edge_swipe' }));
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    mockChildPauseEdgeSwipe = false;
    rerender(
      <div data-page-layer>
        <Settings tabSlug="cryptography" />
      </div>
    );
    fireEvent.touchStart(body, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
    fireEvent.touchMove(body, { touches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(body, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    expect(mockGoBack).toHaveBeenCalledWith('edge_swipe');
  });

  it('blocks /settings/burner-shields when burnerShield is disabled and resolves it when enabled', () => {
    mockBurnerShieldEnabled = false;
    const { container, rerender } = render(<Settings tabSlug="burner-shields" />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('retired-shields-page')).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/me', expect.anything());

    mockNavigate.mockClear();
    mockBurnerShieldEnabled = true;
    try {
      rerender(<Settings tabSlug="burner-shields" />);
      expect(screen.getByTestId('retired-shields-page')).toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      mockBurnerShieldEnabled = false;
    }
  });
});
