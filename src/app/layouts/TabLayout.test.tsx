import React from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Transition } from 'framer-motion';
import fs from 'fs';
import path from 'path';

import { subscribeFooterClearance } from 'app/pages/Browser/peek-footer';
import { request } from 'lib/miden/front';
import { hapticSelection } from 'lib/mobile/haptics';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { HistoryAction, navigate } from 'lib/woozie';

import {
  PageActiveContext,
  PageMountedByReturnContext,
  PageOnScreenContext,
  PageRevealedByLayerContext,
  usePageActive
} from './page-active';
import TabLayout from './TabLayout';

// ---------------------------------------------------------------------------
// Mutable mock state. Each mocked module reads from one of these objects so a
// test can drive platform / env / route / hook branches without re-mocking.
// (Prefixed `mock*` so the jest hoister lets the factories close over them.)
// ---------------------------------------------------------------------------
const mockLocation = { pathname: '/', search: '' };
const mockPlatform = { isMobile: false, isDesktop: false, isExtension: false, isIOS: false, isAndroid: false };
const mockEnv = { fullPage: false, popup: false, sidePanel: false, confirmWindow: false };
const mockReturning = { value: false };
const mockHasUnread = { value: false };
const mockUnreadBadges = { value: false };
const mockPerpsAvailability = {
  canOpenPerps: false,
  closeOnly: false,
  tradeAvailable: false,
  recoveryAvailable: false,
  configResolved: true
};
const mockPredictionsAvailability = {
  canOpenPredictions: false,
  closeOnly: false,
  tradeAvailable: false,
  recoveryAvailable: false,
  configResolved: true
};
jest.mock('lib/badges/useWalletBadges', () => ({ useHasUnreadBadges: () => mockUnreadBadges.value }));
jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => mockPerpsAvailability
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => mockPredictionsAvailability
}));

// `lib/woozie` pulls in the full location/history/analytics stack. Stub the two
// symbols the layout uses: `navigate` (a spy) and `useLocation` (reads state).
jest.mock('lib/woozie', () => ({
  HistoryAction: { Pop: 'popstate', Push: 'pushstate', Replace: 'replacestate' },
  navigate: jest.fn(),
  useLocation: () => ({ pathname: mockLocation.pathname, search: mockLocation.search })
}));

// Haptics wrap the native Capacitor plugin; a spy lets us assert the selection
// buzz fires on a real tab change and stays silent on no-op re-taps.
jest.mock('lib/mobile/haptics', () => ({
  hapticSelection: jest.fn()
}));

jest.mock('lib/mobile/useHideNavbarWhileOpen', () => ({
  useHideNavbarWhileOpen: jest.fn()
}));

// Platform detectors are pure booleans in production; make them read the shared
// state object so every containerStyles / skipSlideIn branch is reachable.
jest.mock('lib/platform', () => ({
  isMobile: () => mockPlatform.isMobile,
  isDesktop: () => mockPlatform.isDesktop,
  isExtension: () => mockPlatform.isExtension,
  isIOS: () => mockPlatform.isIOS,
  isAndroid: () => mockPlatform.isAndroid
}));

jest.mock('lib/mobile/webview-state', () => ({
  isReturningFromWebview: () => mockReturning.value
}));

jest.mock('app/env', () => ({
  useAppEnv: () => ({ fullPage: mockEnv.fullPage, sidePanel: mockEnv.sidePanel })
}));

jest.mock('app/layouts/CommandLauncher', () => ({
  __esModule: true,
  default: () =>
    mockPlatform.isExtension && !mockEnv.confirmWindow && (mockEnv.popup || mockEnv.sidePanel) ? (
      <button data-testid="command-launcher">commandOpenFullscreen</button>
    ) : null
}));

jest.mock('app/hooks/useHasUnreadActivity', () => ({
  useHasUnreadActivity: () => mockHasUnread.value
}));

// `springs` is animation config only; the value is irrelevant to behaviour.
// `usePreset('fade')` returns a stand-in whose values the mount-fade tests
// look for on the motion wrapper.
const mockFadePreset = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  transition: { type: 'tween', duration: 0.42 }
};
jest.mock('lib/animation', () => ({
  ...jest.requireActual('lib/animation'),
  springs: { standard: { type: 'spring' }, snappy: { type: 'spring' } },
  useMotion: (transition: Transition) => transition,
  usePreset: (name: string) => (name === 'fade' ? mockFadePreset : undefined),
  useTabBarMotion: () => ({ press: { whileTap: { scale: 0.92 } } })
}));

// Icons are SVG re-exports; render a stub that carries the name and classes the layout gives it,
// and expose the enum keys the layout references so `IconName.X` lookups don't blow up.
jest.mock('app/icons/v2', () => ({
  Icon: ({ name, className }: { name: string; className?: string }) => (
    <span data-testid={`icon-${name}`} className={className} />
  ),
  IconName: {
    Home: 'Home',
    Markets: 'Markets',
    Perps: 'Perps',
    Predictions: 'Predictions',
    Explore: 'Explore',
    Activity: 'Activity',
    User: 'User',
    Wallet: 'Wallet',
    Send: 'Send',
    Receive: 'Receive',
    Earn: 'Earn',
    Convert: 'Convert'
  }
}));

let mockLocalizedLabels = false;
let mockRealBottomNav = false;
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (mockLocalizedLabels ? `translated:${key}` : key) })
}));

// The Home pages are E2E territory; a marker div is enough to assert they
// mount (vs. `children`) when the action bar is showing.
const homePanesRenders = { count: 0 };
// Covered by its own component; it needs Radix, springs and the bridge config.
jest.mock('app/templates/QuickActions', () => ({ QuickActions: () => null }));
jest.mock('app/layouts/HomePanes', () => ({
  __esModule: true,
  default: () => {
    homePanesRenders.count += 1;
    return (
      <div data-testid="home-panes">
        <div data-testid="home-scroll-region" />
      </div>
    );
  }
}));

// framer-motion's `motion.div` — forward props onto a plain div and surface the
// `initial` prop (false = slide-in skipped, object = slide-in) for assertions.
jest.mock('framer-motion', () => ({
  useReducedMotion: () => false,
  motion: {
    div: React.forwardRef(({ children, initial, animate, transition, ...props }: any, ref: any) => (
      <div
        ref={ref}
        data-testid="motion-div"
        data-initial={JSON.stringify(initial)}
        data-animate={JSON.stringify(animate)}
        data-transition={JSON.stringify(transition)}
        {...props}
      >
        {children}
      </div>
    )),
    button: React.forwardRef(({ children, whileTap: _whileTap, ...props }: any, ref: any) => (
      <button ref={ref} {...props}>
        {children}
      </button>
    ))
  }
}));

// BottomNav / SegmentedActionBar — expose items, activeId and onChange as
// clickable buttons plus a synthetic "unknown id" button so the layout's
// route-lookup guard branches are all reachable.
jest.mock('components/ui', () => ({
  BottomNav: (props: any) => {
    const { items, activeId, onChange, className } = props;
    if (mockRealBottomNav) {
      const { BottomNav } = jest.requireActual<typeof import('components/ui/BottomNav')>('components/ui/BottomNav');
      return (
        <div data-testid="bottom-nav">
          <BottomNav {...props} />
        </div>
      );
    }
    return (
      <div data-testid="bottom-nav" data-active={activeId} className={className}>
        {items.map((it: any) => (
          <button
            key={it.id}
            data-testid={`nav-${it.id}`}
            data-dot={String(!!it.unread)}
            data-dot-label={it.unread?.label}
            onClick={() => onChange(it.id)}
          >
            {it.label}
          </button>
        ))}
        <button data-testid="nav-unknown" onClick={() => onChange('__nope__')}>
          unknown
        </button>
      </div>
    );
  },
  SegmentedActionBar: ({ items, activeId, onChange, className }: any) => {
    const tabActive = jest.requireActual('app/layouts/page-active').useTabActive();
    return (
      <div data-testid="action-bar" data-active={activeId} data-tab-active={String(tabActive)} className={className}>
        {items.map((it: any) => (
          <button
            key={it.id}
            data-testid={`action-${it.id}`}
            onClick={() => {
              if (it.id === activeId) return;
              onChange(it.id);
            }}
          >
            {it.icon}
            {it.label}
          </button>
        ))}
        <button data-testid="action-unknown" onClick={() => onChange('__nope__')}>
          unknown
        </button>
      </div>
    );
  }
}));

jest.mock('lib/miden/front', () => ({ request: jest.fn() }));

const mockNavigate = navigate as jest.Mock;
const mockHaptic = hapticSelection as jest.Mock;

const renderLayout = (children: React.ReactNode = <div data-testid="child-content" />) =>
  render(<TabLayout>{children}</TabLayout>);

const getRoot = (container: HTMLElement) => container.firstChild as HTMLElement;

beforeEach(() => {
  jest.clearAllMocks();
  mockLocation.pathname = '/';
  mockLocation.search = '';
  mockPlatform.isMobile = false;
  mockPlatform.isDesktop = false;
  mockPlatform.isExtension = false;
  mockPlatform.isIOS = false;
  mockPlatform.isAndroid = false;
  mockEnv.fullPage = false;
  mockEnv.popup = false;
  mockEnv.sidePanel = false;
  mockEnv.confirmWindow = false;
  mockReturning.value = false;
  mockHasUnread.value = false;
  mockUnreadBadges.value = false;
  mockPerpsAvailability.canOpenPerps = false;
  mockPerpsAvailability.closeOnly = false;
  mockPerpsAvailability.tradeAvailable = false;
  mockPerpsAvailability.recoveryAvailable = false;
  mockPredictionsAvailability.canOpenPredictions = false;
  mockPredictionsAvailability.closeOnly = false;
  mockPredictionsAvailability.tradeAvailable = false;
  mockPredictionsAvailability.recoveryAvailable = false;
});

describe('TabLayout — active tab derivation (activeTabFromPath)', () => {
  it('maps the root path to the home tab', () => {
    mockLocation.pathname = '/';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'home');
  });

  it('maps /browser to the explore tab', () => {
    mockLocation.pathname = '/browser';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'explore');
  });

  it.each(['/history', '/history/program-1'])('maps %s to the activity tab', path => {
    mockLocation.pathname = path;
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'activity');
  });

  // Markets is a pushed page from the topbar now, not a tab: its routes light no tab of their own.
  it.each(['/markets', '/markets/spot', '/markets/perps', '/markets/predictions', '/predictions', '/perps'])(
    'does not treat %s as a tab (falls back to home)',
    path => {
      mockLocation.pathname = path;
      renderLayout();
      expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'home');
    }
  );

  it('maps /me to the me tab', () => {
    mockLocation.pathname = '/me';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'me');
  });

  it('does not treat a pushed Me page as the tab root', () => {
    mockLocation.pathname = '/me/badges';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'home');
  });

  it('maps an unrelated path (e.g. /token-detail) to the home tab', () => {
    mockLocation.pathname = '/token-detail/0xabc';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'home');
  });

  it('falls back to the home tab when the path has no second segment (?? "" branch)', () => {
    // An empty pathname → split('/')[1] is undefined → the `?? ''` fallback.
    mockLocation.pathname = '';
    renderLayout();
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'home');
  });
});

describe('TabLayout — active action derivation (activeActionFromPath)', () => {
  it('marks Overview active on the root path', () => {
    mockLocation.pathname = '/';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'overview');
  });

  it('marks Send active on /send', () => {
    mockLocation.pathname = '/send';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'send');
  });

  it('marks Receive active on /receive', () => {
    mockLocation.pathname = '/receive';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'receive');
  });

  it('marks Earn active on /earn', () => {
    mockLocation.pathname = '/earn';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'earn');
  });

  it('marks Swap active on /swap', () => {
    mockLocation.pathname = '/swap';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'swap');
  });
});

describe('TabLayout — action bar visibility (showActionBar)', () => {
  it('renders the action bar, topbar Markets button, and HomePanes for home-group routes', () => {
    mockLocation.pathname = '/send';
    renderLayout();
    expect(screen.getByTestId('action-bar')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-markets-button')).toBeInTheDocument();
    const band = screen.getByTestId('action-bar').closest('[data-home-actions="true"]')!;
    expect(band.className).toBe('shrink-0 relative z-10 pb-2');
    expect(screen.getByTestId('home-panes')).toBeInTheDocument();
    expect(screen.queryByTestId('child-content')).toBeNull();
  });

  it('draws no rule below the Home actions', () => {
    mockLocation.pathname = '/';
    renderLayout();

    const row = screen.getByTestId('action-bar').parentElement!;
    expect(row.nextElementSibling).toBeNull();
  });

  it('gives the action bar its band on mobile only', () => {
    mockLocation.pathname = '/';
    mockPlatform.isMobile = true;
    const { unmount } = renderLayout();
    expect(screen.getByTestId('action-bar').closest('[data-home-actions="true"]')).toHaveClass('bg-action-bar');
    expect(screen.getByTestId('topbar-markets-button')).toHaveClass('size-11', 'bg-fill');
    unmount();

    mockPlatform.isMobile = false;
    renderLayout();
    expect(screen.getByTestId('action-bar').closest('[data-home-actions="true"]')).not.toHaveClass('bg-action-bar');
  });

  it('hides the action bar and renders children for non-home routes', () => {
    mockLocation.pathname = '/browser';
    renderLayout();
    expect(screen.queryByTestId('action-bar')).toBeNull();
    expect(screen.queryByTestId('topbar-markets-button')).toBeNull();
    expect(screen.queryByTestId('home-panes')).toBeNull();
    expect(screen.getByTestId('child-content')).toBeInTheDocument();
  });
});

describe('TabLayout — compact fullscreen launcher placement', () => {
  it('leaves the Overview launcher to the balance card without a second launcher above the tabs', () => {
    mockLocation.pathname = '/';
    mockPlatform.isExtension = true;
    mockEnv.sidePanel = true;
    renderLayout();
    expect(screen.queryByTestId('command-launcher')).not.toBeInTheDocument();
  });

  it.each(['/send', '/receive', '/earn', '/swap'])('omits the fullscreen launcher on %s', pathname => {
    mockLocation.pathname = pathname;
    mockPlatform.isExtension = true;
    mockEnv.sidePanel = true;
    renderLayout();
    expect(screen.getByTestId('action-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('command-launcher')).not.toBeInTheDocument();
  });

  it.each(['native', 'fullpage', 'confirmation'] as const)('does not show the launcher on %s', surface => {
    mockPlatform.isExtension = surface !== 'native';
    mockEnv.fullPage = surface === 'fullpage';
    mockEnv.popup = surface !== 'fullpage';
    mockEnv.confirmWindow = surface === 'confirmation';
    renderLayout();
    expect(screen.queryByTestId('command-launcher')).toBeNull();
  });
});

describe('TabLayout — tabs list composition', () => {
  it('shows Home, Activity, Explore, and Me (4 tabs) even when Perps and Predictions are disabled', () => {
    mockPlatform.isExtension = false;
    renderLayout();
    const ids = Array.from(screen.getByTestId('bottom-nav').querySelectorAll('[data-testid^="nav-"]')).map(el =>
      el.getAttribute('data-testid')
    );
    expect(ids).toEqual(['nav-home', 'nav-explore', 'nav-activity', 'nav-me', 'nav-unknown']);
    expect(screen.queryByTestId('nav-markets')).not.toBeInTheDocument();
  });

  // Explore opens its dApps in new browser tabs there (BrowserScreen).
  it('keeps the same 4-tab order on the extension', () => {
    mockPlatform.isExtension = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    renderLayout();
    const ids = Array.from(screen.getByTestId('bottom-nav').querySelectorAll('[data-testid^="nav-"]')).map(el =>
      el.getAttribute('data-testid')
    );
    expect(ids).toEqual(['nav-home', 'nav-explore', 'nav-activity', 'nav-me', 'nav-unknown']);
    expect(screen.getByTestId('bottom-nav').parentElement).toHaveClass('px-4');
  });

  it('localizes every tab label including activity for BottomNav', () => {
    mockPlatform.isExtension = false;
    mockPerpsAvailability.canOpenPerps = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    mockLocalizedLabels = true;
    try {
      renderLayout();
      expect(screen.getByTestId('nav-home')).toHaveTextContent('translated:home');
      expect(screen.getByTestId('nav-activity')).toHaveTextContent('translated:activity');
      expect(screen.getByTestId('nav-explore')).toHaveTextContent('translated:explore');
      expect(screen.getByTestId('nav-me')).toHaveTextContent('translated:profile');
    } finally {
      mockLocalizedLabels = false;
    }
  });

  it('localizes every action segment label, overview as home', () => {
    mockLocation.pathname = '/';
    renderLayout();
    expect(screen.getByTestId('action-overview')).toHaveTextContent('home');
    expect(screen.getByTestId('action-send')).toHaveTextContent('send');
    expect(screen.getByTestId('action-receive')).toHaveTextContent('receive');
    expect(screen.getByTestId('action-earn')).toHaveTextContent('earn');
    expect(screen.getByTestId('action-swap')).toHaveTextContent('swap');
  });

  it('marks the Activity tab unread on every tab, and never the Home tab or the topbar Markets button', () => {
    mockHasUnread.value = true;
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();
    expect(screen.getByTestId('topbar-markets-button')).toHaveAttribute('aria-label', 'markets');
    expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot', 'true');
    expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot-label', 'activityUnread');
    expect(screen.getByTestId('nav-home')).toHaveAttribute('data-dot', 'false');

    mockLocation.pathname = '/browser';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot', 'true');
    expect(screen.getByTestId('nav-home')).toHaveAttribute('data-dot', 'false');
  });

  it('leaves the Activity and Home tabs unmarked once nothing is unread', () => {
    mockHasUnread.value = false;
    mockUnreadBadges.value = false;
    mockLocation.pathname = '/browser';
    const { rerender } = renderLayout();
    expect(screen.getByTestId('nav-home')).toHaveAttribute('data-dot', 'false');
    expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot', 'false');

    mockLocation.pathname = '/';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('topbar-markets-button')).toHaveAttribute('aria-label', 'markets');
    expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot', 'false');
  });
});

describe('TabLayout — test network', () => {
  it('shows no banner above the tabs', () => {
    renderLayout();
    expect(screen.queryByTestId('network-mode-banner')).not.toBeInTheDocument();
  });
});

describe('TabLayout — swap action availability (isSwapEnabled)', () => {
  it('shows the Swap action segment off-iOS', () => {
    mockPlatform.isIOS = false;
    mockLocation.pathname = '/';
    renderLayout();
    expect(screen.getByTestId('action-swap')).toBeInTheDocument();
  });

  it('shows the Swap action segment on iOS too (swap re-enabled for distribution)', () => {
    mockPlatform.isIOS = true;
    mockLocation.pathname = '/';
    renderLayout();
    expect(screen.getByTestId('action-swap')).toBeInTheDocument();
    // The rest of the action bar is unaffected.
    expect(screen.getByTestId('action-overview')).toBeInTheDocument();
    expect(screen.getByTestId('action-send')).toBeInTheDocument();
    expect(screen.getByTestId('action-receive')).toBeInTheDocument();
  });
});

describe('TabLayout — action colours', () => {
  it.each([
    ['overview', 'Wallet'],
    ['send', 'Send'],
    ['receive', 'Receive'],
    ['earn', 'Earn']
  ])('draws the %s icon in its action colour', (action, icon, colour = `text-action-${action}`) => {
    mockLocation.pathname = '/';
    renderLayout();
    const glyph = within(screen.getByTestId(`action-${action}`)).getByTestId(`icon-${icon}`);
    expect(glyph).toHaveClass(colour);
  });

  it.each([
    ['inactive', '/', 'overview'],
    ['active', '/swap', 'swap']
  ])('draws the Swap icon in its contrast-tested action colour in the %s state', (_state, pathname, activeId) => {
    mockLocation.pathname = pathname;
    renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', activeId);
    const glyph = within(screen.getByTestId('action-swap')).getByTestId('icon-Convert');
    expect(glyph).toHaveClass('text-action-swap');
  });
});

describe('TabLayout — tab change handling (handleTabChange)', () => {
  it('navigates and fires haptics when tapping a different tab', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-explore'));
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/browser', HistoryAction.Push, 'bottom_nav');
  });

  it('is a silent no-op when re-tapping the tab already on-route', () => {
    // Home maps to '/', and we are already on '/', so to === pathname.
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-home'));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockHaptic).not.toHaveBeenCalled();
  });

  it('ignores taps for an unknown tab id (no matching route)', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-unknown'));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockHaptic).not.toHaveBeenCalled();
  });

  it('navigates to /me and fires haptics when tapping the Me tab', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-me'));
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/me', HistoryAction.Push, 'bottom_nav');
  });

  it('pushes /markets with haptic and discovery telemetry when clicking topbar Markets button', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('topbar-markets-button'));
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/markets', HistoryAction.Push, 'home_actions');
    expect(jest.mocked(request).mock.calls.map(([message]) => 'event' in message && message.event)).toContainEqual(
      expect.objectContaining({
        phase: 'discovery',
        feature: 'markets',
        entryPoint: 'home_actions',
        discoveryAction: 'selected'
      })
    );
  });

  it('is a silent no-op when re-tapping Me while already on /me', () => {
    mockLocation.pathname = '/me';
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-me'));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockHaptic).not.toHaveBeenCalled();
  });
});

describe('feature discovery', () => {
  it('reports only explicit selections that change navigation, even before exposure', () => {
    renderLayout();
    fireEvent.click(screen.getByTestId('nav-home'));
    fireEvent.click(screen.getByTestId('action-overview'));
    fireEvent.click(screen.getByTestId('nav-explore'));
    fireEvent.click(screen.getByTestId('action-send'));

    expect(jest.mocked(request).mock.calls.map(([message]) => 'event' in message && message.event)).toEqual([
      expect.objectContaining({
        phase: 'discovery',
        feature: 'explore',
        entryPoint: 'bottom_nav',
        discoveryAction: 'selected'
      }),
      expect.objectContaining({
        phase: 'discovery',
        feature: 'send',
        entryPoint: 'home_actions',
        discoveryAction: 'selected'
      })
    ]);
  });

  it('limits exposure to one per foreground opportunity and keeps independently hidden bars silent', () => {
    jest.useFakeTimers();
    const observe = jest.fn();
    const previousObserver = window.IntersectionObserver;
    const observers: IntersectionObserverCallback[] = [];
    const visibility = jest.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('visible');
    window.IntersectionObserver = jest.fn(callback => {
      observers.push(callback);
      return { observe, disconnect: jest.fn() };
    }) as unknown as typeof IntersectionObserver;
    document.body.setAttribute('data-hide-home-actions', '');
    try {
      renderLayout();
      function showBars(ratio: number) {
        act(() => {
          observers.forEach(callback =>
            callback(
              [{ isIntersecting: true, intersectionRatio: ratio } as IntersectionObserverEntry],
              {} as IntersectionObserver
            )
          );
          jest.advanceTimersByTime(1000);
        });
      }
      const events = () => jest.mocked(request).mock.calls.map(([message]) => 'event' in message && message.event);
      showBars(0.3);
      expect(events()).toEqual([]);
      showBars(1);
      const explore = expect.objectContaining({
        phase: 'discovery',
        feature: 'explore',
        entryPoint: 'bottom_nav',
        discoveryAction: 'exposed'
      });
      const exploreExposures = () =>
        events().filter(
          event =>
            event &&
            event.phase === 'discovery' &&
            event.feature === 'explore' &&
            event.entryPoint === 'bottom_nav' &&
            event.discoveryAction === 'exposed'
        );
      expect(events()).toContainEqual(explore);
      expect(events()).not.toContainEqual(expect.objectContaining({ entryPoint: 'home_actions' }));
      const initialEvents = events();
      showBars(1);
      expect(events()).toEqual(initialEvents);

      visibility.mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      showBars(1);
      expect(events()).toEqual(initialEvents);
      visibility.mockReturnValue('visible');
      fireEvent(document, new Event('visibilitychange'));
      showBars(1);
      expect(exploreExposures()).toHaveLength(2);

      const beforePageHide = events();
      fireEvent(window, new Event('pagehide'));
      showBars(1);
      expect(events()).toEqual(beforePageHide);
      fireEvent(window, new Event('pageshow'));
      showBars(1);
      expect(exploreExposures()).toHaveLength(3);

      fireEvent(window, new Event('pagehide'));
      const beforeHomeActions = events();
      document.body.removeAttribute('data-hide-home-actions');
      document.body.setAttribute('data-hide-navbar', '');
      fireEvent(window, new Event('pageshow'));
      showBars(1);
      expect(events().slice(beforeHomeActions.length)).toContainEqual(
        expect.objectContaining({ entryPoint: 'home_actions' })
      );
      expect(events().slice(beforeHomeActions.length)).not.toContainEqual(
        expect.objectContaining({ entryPoint: 'bottom_nav' })
      );
    } finally {
      visibility.mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      visibility.mockRestore();
      window.IntersectionObserver = previousObserver;
      document.body.removeAttribute('data-hide-home-actions');
      document.body.removeAttribute('data-hide-navbar');
      jest.useRealTimers();
    }
  });
});

describe('TabLayout — action change handling (handleActionChange)', () => {
  it('navigates when tapping a different action segment', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('action-send'));
    expect(mockNavigate).toHaveBeenCalledWith('/send', HistoryAction.Push, 'home_actions');
  });

  it('is a no-op when the tapped action is already the current route', () => {
    // Overview maps to '/', matching the current pathname.
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('action-overview'));
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('ignores an unknown action id (no matching route)', () => {
    mockLocation.pathname = '/';
    renderLayout();
    fireEvent.click(screen.getByTestId('action-unknown'));
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('TabLayout — container sizing (containerStyles) & clip class', () => {
  it('fills 100% and clips horizontally on mobile', () => {
    mockPlatform.isMobile = true;
    const { container } = renderLayout();
    const root = getRoot(container);
    expect(root).toHaveStyle({ height: '100%', width: '100%' });
    expect(root).toHaveClass('overflow-x-clip');
    expect(root).not.toHaveClass('overflow-hidden');
  });

  it('caps width on desktop', () => {
    mockPlatform.isDesktop = true;
    const { container } = renderLayout();
    const root = getRoot(container);
    expect(root).toHaveStyle({ height: '100%', width: '100%', maxWidth: '600px' });
    expect(root).toHaveClass('overflow-hidden');
  });

  it('fills the frame in the extension side panel', () => {
    mockEnv.sidePanel = true;
    const { container } = renderLayout();
    expect(getRoot(container)).toHaveStyle({ height: '100%', width: '100%' });
  });

  it('uses fixed full-page dimensions in the extension full-page mode', () => {
    mockEnv.fullPage = true;
    const { container } = renderLayout();
    expect(getRoot(container)).toHaveStyle({ height: '640px', width: '600px' });
  });

  it('uses fixed popup dimensions in the extension popup (all flags off)', () => {
    const { container } = renderLayout();
    expect(getRoot(container)).toHaveStyle({ height: '100%', width: '360px' });
  });
});

describe('TabLayout — bottom nav footer padding', () => {
  it.each([
    ['off-mobile', false, false],
    ['on Android', true, true]
  ])('floats the pill %s: centred, with 16px at the sides and 8px below', (_, mobile, android) => {
    mockPlatform.isMobile = mobile;
    mockPlatform.isAndroid = android;
    renderLayout();
    expect(screen.getByTestId('bottom-nav').parentElement).toHaveClass('justify-center', 'px-4', 'pb-2');
  });

  // The layout's bottom edge is the top of the body's safe-area padding, so with no padding of its
  // own the pill sits as low as the home indicator's inset permits.
  it('sits the pill directly on the safe-area edge on iOS', () => {
    mockPlatform.isMobile = true;
    mockPlatform.isIOS = true;
    renderLayout();
    expect(screen.getByTestId('bottom-nav').parentElement).toHaveClass('justify-center', 'px-4');
    expect(screen.getByTestId('bottom-nav').parentElement).not.toHaveClass('pb-2');
  });

  // The footer stays on the layout's bottom edge, which on mobile is the top of the body's
  // safe-area padding. Thus the pill never sits on the home indicator or the system navigation bar.
  it('never sinks the footer into the safe area', () => {
    mockPlatform.isMobile = true;
    renderLayout();

    const footer = screen.getByTestId('bottom-nav').parentElement!.parentElement!;
    expect(footer).toHaveClass('bottom-0');
    expect(footer.style.bottom).toBe('');
  });
});

// A hidden pill moves down by its own height, the safe-area floor below it and the reach of its shadow.
const HIDDEN_BAR_CLASS = 'translate-y-[calc(100%+2rem+var(--app-safe-bottom,max(16px,env(safe-area-inset-bottom))))]';

describe('TabLayout mobile navbar presentation', () => {
  const scrollRegion = () => screen.getByTestId('child-content');
  const bar = () => screen.getByTestId('bottom-nav').parentElement!;
  const scrollTo = (region: HTMLElement, ...positions: number[]) => {
    Object.defineProperties(region, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 800, configurable: true }
    });
    for (const top of positions) {
      region.scrollTop = top;
      fireEvent.scroll(region);
    }
  };

  it('condenses the mobile bar on sustained downward scroll with all visible destinations available', () => {
    mockPlatform.isMobile = true;
    mockPerpsAvailability.canOpenPerps = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    mockLocation.pathname = '/browser';
    mockRealBottomNav = true;
    try {
      renderLayout();
      scrollTo(scrollRegion(), 0, 20, 40, 60, 80);

      expect(bar()).not.toHaveClass(HIDDEN_BAR_CLASS);
      expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
      expect(bar()).not.toHaveClass('min-h-[calc(3.5rem+2px)]');
      expect(bar()).not.toHaveClass('box-content');
      expect(bar()).toHaveClass('items-end');
      const navigation = within(screen.getByTestId('bottom-nav')).getByRole('navigation');
      expect(navigation).toHaveClass('mt-1', 'p-0.5');
      const navbar = within(navigation);
      for (const name of ['home', 'activity', 'explore', 'profile']) {
        const button = navbar.getByRole('button', { name });
        expect(button).toBeVisible();
        expect(button).toBeEnabled();
      }
      fireEvent.click(navbar.getByRole('button', { name: 'activity' }));
      expect(mockNavigate).toHaveBeenCalledWith('/history', HistoryAction.Push, 'bottom_nav');
    } finally {
      mockRealBottomNav = false;
    }
  });

  it('stays condensed when downward scrolling stops', () => {
    jest.useFakeTimers();
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    try {
      scrollTo(scrollRegion(), 0, 40);
      expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    } finally {
      jest.useRealTimers();
    }
  });

  it('condenses when the first scroll event of a touch gesture reaches the bottom', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout(
      <div data-testid="launcher-scroll" style={{ overflowY: 'auto' }}>
        <button type="button">Open dApp</button>
      </div>
    );
    const region = screen.getByTestId('launcher-scroll');
    Object.defineProperties(region, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 460, configurable: true }
    });

    fireEvent.touchStart(screen.getByRole('button', { name: 'Open dApp' }));
    region.scrollTop = 60;
    fireEvent.scroll(region);

    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
  });

  it('ignores small reversals and expands after sustained upward travel', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    const region = scrollRegion();
    scrollTo(region, 0, 12, 10, 24, 22);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    scrollTo(region, 40, 80, 72, 78, 66);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    scrollTo(region, 52);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
  });

  it('ignores elastic overscroll at both ends of the pane', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    const region = scrollRegion();
    scrollTo(region, -45, 0, 18);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    scrollTo(region, 400, 444, 398);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
  });

  it('expands when the tracked scroll region shrinks to fit with horizontal overflow', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    const region = scrollRegion();
    scrollTo(region, 0, 80);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');

    Object.defineProperties(region, {
      clientWidth: { value: 400 },
      scrollWidth: { value: 800 },
      scrollHeight: { value: region.clientHeight }
    });
    region.scrollTop = 0;
    fireEvent.scroll(region);

    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
  });

  it('starts a new baseline when a different region scrolls', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout(
      <>
        <div data-testid="list" />
        <div data-testid="details" />
      </>
    );
    scrollTo(screen.getByTestId('list'), 0, 80);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    scrollTo(screen.getByTestId('details'), 250, 262);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
  });

  it('ignores scroll while a drawer holds the navbar hidden', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    document.body.setAttribute('data-hide-navbar', '');
    try {
      scrollTo(scrollRegion(), 0, 80);
      expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    } finally {
      document.body.removeAttribute('data-hide-navbar');
    }
  });

  it('does not re-render the Home pages while the bar condenses and expands', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    renderLayout();
    const region = screen.getByTestId('home-scroll-region');
    const before = homePanesRenders.count;
    scrollTo(region, 0, 40);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    scrollTo(region, 0);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    expect(homePanesRenders.count).toBe(before);
  });

  it('expands on a tab tap and resets its baseline when the route changes', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/browser';
    const { rerender } = renderLayout(<div data-testid="browser-content" />);
    const browser = screen.getByTestId('browser-content');
    scrollTo(browser, 0, 80);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    fireEvent.click(screen.getByTestId('nav-explore'));
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    expect(mockNavigate).not.toHaveBeenCalled();

    scrollTo(browser, 80, 120);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'condensed');
    mockLocation.pathname = '/me';
    rerender(<TabLayout>{<div data-testid="me-content" />}</TabLayout>);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
    scrollTo(browser, 0, 120);
    expect(bar()).toHaveAttribute('data-navbar-presentation', 'expanded');
  });

  it('does not enter the mobile presentation off-mobile', () => {
    mockLocation.pathname = '/browser';
    renderLayout();
    scrollTo(scrollRegion(), 0, 80);
    expect(bar()).not.toHaveAttribute('data-navbar-presentation');
    expect(bar()).not.toHaveClass('min-h-[calc(3.5rem+2px)]');
    expect(bar()).not.toHaveClass('items-end');
  });
});

describe('TabLayout — Home band through the status bar', () => {
  afterEach(() => document.body.removeAttribute('data-home-band'));

  it('flags body while Home is the active tab on mobile, and clears it on Explore', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    const { unmount } = renderLayout();
    expect(document.body.hasAttribute('data-home-band')).toBe(true);
    unmount();
    expect(document.body.hasAttribute('data-home-band')).toBe(false);

    mockLocation.pathname = '/browser';
    renderLayout();
    expect(document.body.hasAttribute('data-home-band')).toBe(false);
  });

  it('follows the route on one mounted layout, across Home-group routes', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();
    expect(document.body.hasAttribute('data-home-band')).toBe(true);

    mockLocation.pathname = '/browser';
    rerender(<TabLayout>{<div />}</TabLayout>);
    expect(document.body.hasAttribute('data-home-band')).toBe(false);

    mockLocation.pathname = '/send';
    rerender(<TabLayout>{<div />}</TabLayout>);
    expect(document.body.hasAttribute('data-home-band')).toBe(true);
  });

  it('clears the flag while a slide page covers Home, and sets it again when Home is fully on screen', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    const { rerender } = render(
      <PageOnScreenContext.Provider value={false}>
        <TabLayout>{<div />}</TabLayout>
      </PageOnScreenContext.Provider>
    );
    expect(document.body.hasAttribute('data-home-band')).toBe(false);

    rerender(
      <PageOnScreenContext.Provider value={true}>
        <TabLayout>{<div />}</TabLayout>
      </PageOnScreenContext.Provider>
    );
    expect(document.body.hasAttribute('data-home-band')).toBe(true);
  });

  it('keeps the flag off while a popped slide page is still sliding off Home', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    // Home is present again (the pop has started) but not yet fully on screen.
    render(
      <PageActiveContext.Provider value={true}>
        <PageOnScreenContext.Provider value={false}>
          <TabLayout>{<div />}</TabLayout>
        </PageOnScreenContext.Provider>
      </PageActiveContext.Provider>
    );
    expect(document.body.hasAttribute('data-home-band')).toBe(false);
  });

  it('sets the flag before paint, in the same commit that shows Home', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    // A later sibling's layout effect runs after TabLayout's layout effects and before any passive
    // effect, so it reads what the first painted frame will show.
    let seenAtLayout: boolean | undefined;
    function LayoutProbe() {
      React.useLayoutEffect(() => {
        seenAtLayout = document.body.hasAttribute('data-home-band');
      }, []);
      return null;
    }
    render(
      <>
        <TabLayout>{<div />}</TabLayout>
        <LayoutProbe />
      </>
    );
    expect(seenAtLayout).toBe(true);
  });

  it('paints the flagged body with the band: a fixed strip the height of the safe area, in the action-bar colour', () => {
    // jsdom paints no pseudo-elements, so the stylesheet rule the attribute switches on is read as text.
    const css = fs.readFileSync(path.resolve(__dirname, '../../main.css'), 'utf8');
    const rule = css.match(/body\[data-home-band\]::before\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/position:\s*fixed/);
    expect(rule).toMatch(/top:\s*0/);
    expect(rule).toMatch(/height:\s*env\(safe-area-inset-top\)/);
    expect(rule).toMatch(/background-color:\s*var\(--ds-action-bar\)/);
  });

  it('never flags body off-mobile', () => {
    mockPlatform.isMobile = false;
    mockLocation.pathname = '/';
    renderLayout();
    expect(document.body.hasAttribute('data-home-band')).toBe(false);
  });
});

describe('TabLayout - the root declares the tab bar cushion for its own subtree', () => {
  // main.css declares `--navbar-cushion` only on this root, so a page inherits the bar's room only while it
  // sits inside the layout that draws the bar. A slide page is a sibling of the covered tab layer and keeps
  // the flat 1rem while it slides (#1109).
  const readCss = () =>
    fs.readFileSync(path.resolve(__dirname, '../../main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it.each([
    ['on mobile', true],
    ['off-mobile', false]
  ])('marks its root floating %s', (_, mobile) => {
    mockPlatform.isMobile = mobile;
    mockLocation.pathname = '/browser';
    const { container } = renderLayout();
    expect(getRoot(container)).toHaveAttribute('data-tab-layout', 'floating');
  });

  it('renders its page inside the root, so the page inherits the cushion', () => {
    mockLocation.pathname = '/browser';
    const { container } = renderLayout();
    expect(screen.getByTestId('child-content').closest('[data-tab-layout]')).toBe(getRoot(container));
  });

  it('declares the cushion on the tab layout root and nowhere else', () => {
    const css = readCss();
    expect(css).toMatch(/\[data-tab-layout='floating'\]\s*\{\s*--navbar-cushion:\s*5rem;\s*\}/);
    const declaredOn = [...css.matchAll(/([^{}]+)\{[^{}]*--navbar-cushion\s*:/g)].map(match => match[1]!.trim());
    expect(declaredOn).toEqual(["[data-tab-layout='floating']"]);
  });

  it('still collapses the cushion to 1rem while the bar is hidden', () => {
    expect(readCss()).toMatch(
      /body\[data-hide-navbar\] \[data-navbar-cushion='true'\]\s*\{\s*padding-bottom:\s*calc\(1rem \+ var\(--wallet-control-safe-bottom, 0px\)\);\s*\}/
    );
  });
});

describe('TabLayout — mount fade and tab panes', () => {
  const initialOf = () => screen.getByTestId('motion-div').getAttribute('data-initial');
  const paneOf = (id: string) => document.querySelector(`[data-tab-pane="${id}"]`);

  it('fades the layout in once on mount', () => {
    mockLocation.pathname = '/browser';
    renderLayout();
    expect(initialOf()).toBe(JSON.stringify({ opacity: 0 }));
  });

  it('fades on the design system fade preset', () => {
    mockLocation.pathname = '/browser';
    renderLayout();
    const wrapper = screen.getByTestId('motion-div');
    expect(wrapper.getAttribute('data-initial')).toBe(JSON.stringify(mockFadePreset.initial));
    expect(wrapper.getAttribute('data-animate')).toBe(JSON.stringify(mockFadePreset.animate));
    expect(wrapper.getAttribute('data-transition')).toBe(JSON.stringify(mockFadePreset.transition));
  });

  it('skips the fade when its layer reveals it', () => {
    mockLocation.pathname = '/browser';
    render(
      <PageMountedByReturnContext.Provider value={true}>
        <PageRevealedByLayerContext.Provider value={true}>
          <TabLayout>
            <div data-testid="child-content" />
          </TabLayout>
        </PageRevealedByLayerContext.Provider>
      </PageMountedByReturnContext.Provider>
    );
    expect(initialOf()).toBe('false');
  });

  it('keeps the fade when a return mounted it without a reveal', () => {
    mockLocation.pathname = '/browser';
    render(
      <PageMountedByReturnContext.Provider value={true}>
        <TabLayout>
          <div data-testid="child-content" />
        </TabLayout>
      </PageMountedByReturnContext.Provider>
    );
    expect(initialOf()).toBe(JSON.stringify({ opacity: 0 }));
  });

  it('skips the fade when returning from a webview on mobile', () => {
    mockPlatform.isMobile = true;
    mockReturning.value = true;
    mockLocation.pathname = '/browser';
    renderLayout();
    expect(initialOf()).toBe('false');
  });

  it('keeps one fade wrapper across a tab change instead of remounting it', () => {
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();
    const wrapper = screen.getByTestId('motion-div');
    mockLocation.pathname = '/browser';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('motion-div')).toBe(wrapper);
  });

  it('keeps a visited tab mounted but hidden and inert while another tab is active', () => {
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();
    const homeSwipe = screen.getByTestId('home-panes');

    mockLocation.pathname = '/browser';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('home-panes')).toBe(homeSwipe);
    const homePane = paneOf('home');
    expect(homePane).toContainElement(screen.getByTestId('action-bar'));
    expect(homePane).toHaveStyle({ visibility: 'hidden' });
    expect(homePane).toHaveAttribute('inert');
    expect(homePane).toHaveAttribute('aria-hidden', 'true');
    const explorePane = paneOf('explore');
    expect(explorePane).toContainElement(screen.getByTestId('child-content'));
    expect(explorePane).toHaveStyle({ visibility: 'visible' });
    expect(explorePane).not.toHaveAttribute('inert');

    mockLocation.pathname = '/';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('home-panes')).toBe(homeSwipe);
    expect(paneOf('home')).toHaveStyle({ visibility: 'visible' });
    expect(paneOf('explore')).toHaveStyle({ visibility: 'hidden' });
  });

  it('moves the old tab out and the new one in toward the tapped side, and only when the tab changes', () => {
    interface Played {
      pane: string | null;
      from: Keyframe['transform'];
      to: Keyframe['transform'];
      animation: { cancel: () => void; onfinish: (() => void) | null };
    }
    let played: Played[] = [];
    let frames: FrameRequestCallback[] = [];
    const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => frames.push(cb));
    const cancelFrame = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      frames = [];
    });
    const runFrame = () => {
      const due = frames;
      frames = [];
      due.forEach(cb => cb(0));
    };
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value(this: HTMLElement, keyframes: Keyframe[]) {
        const animation = { cancel: jest.fn(), onfinish: null };
        const pane = this.getAttribute('data-tab-pane');
        played.push({ pane, from: keyframes[0]?.transform, to: keyframes.at(-1)?.transform, animation });
        return animation;
      }
    });
    try {
      mockLocation.pathname = '/';
      const { rerender } = renderLayout();
      const go = (pathname: string) => {
        played = [];
        mockLocation.pathname = pathname;
        rerender(<TabLayout>{<div />}</TabLayout>);
        runFrame();
        // Nothing moves until the new page has had a frame to be drawn, over the old one.
        expect(played).toEqual([]);
        runFrame();
        return played.map(({ pane, from, to }) => [pane, from, to]);
      };

      expect(go('/send')).toEqual([]);
      expect(go('/history')).toEqual([
        ['home', 'none', 'translateX(-24px)'],
        ['activity', 'translateX(24px)', 'none']
      ]);
      expect(paneOf('home')).toHaveStyle({ visibility: 'visible' });
      expect(paneOf('home')).toHaveAttribute('inert');
      played[0]?.animation.onfinish?.();
      expect(paneOf('home')).toHaveStyle({ visibility: 'hidden' });

      expect(go('/browser')).toEqual([
        ['activity', 'none', 'translateX(24px)'],
        ['explore', 'translateX(-24px)', 'none']
      ]);

      // Back before the move began: the page never left, so it only stays.
      played = [];
      mockLocation.pathname = '/me';
      rerender(<TabLayout>{<div />}</TabLayout>);
      expect(paneOf('explore')).toHaveStyle({ visibility: 'visible' });
      mockLocation.pathname = '/browser';
      rerender(<TabLayout>{<div />}</TabLayout>);
      expect(paneOf('explore')?.getAttribute('style')).not.toContain('opacity');
      expect(paneOf('me')).toHaveStyle({ visibility: 'hidden' });
      expect(played).toEqual([]);

      mockReturning.value = true;
      expect(go('/')).toEqual([]);
      expect(paneOf('explore')).toHaveStyle({ visibility: 'hidden' });
    } finally {
      raf.mockRestore();
      cancelFrame.mockRestore();
      Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    }
  });

  it('puts /history and /history/:programId under the single activity pane, with no markets pane', () => {
    mockLocation.pathname = '/history';
    const { rerender } = renderLayout(<div data-testid="history-pane" />);
    expect(screen.getByTestId('history-pane')).toBeInTheDocument();
    expect(paneOf('activity')).not.toBeNull();
    expect(paneOf('history')).toBeNull();

    mockLocation.pathname = '/history/program-1';
    rerender(<TabLayout>{<div data-testid="program-history-pane" />}</TabLayout>);
    expect(screen.getByTestId('program-history-pane')).toBeInTheDocument();
    expect(paneOf('activity')).not.toBeNull();
    expect(paneOf('markets')).toBeNull();
  });

  // Every route PageRouter wraps in TabLayout. A tab that lights up in the nav without a pane shows a
  // blank page, which is how Settings once shipped.
  it.each([
    ['/', 'home'],
    ['/send', 'home'],
    ['/receive', 'home'],
    ['/earn', 'home'],
    ['/swap', 'home'],
    ['/history', 'activity'],
    ['/history/program-1', 'activity'],
    ['/browser', 'explore'],
    ['/me', 'me']
  ])('renders %s in a visible, interactive %s pane', (pathname, tab) => {
    mockLocation.pathname = pathname;
    renderLayout(<div data-testid="routed-content" />);
    const pane = paneOf(tab);
    expect(pane?.querySelector('[data-testid="routed-content"], [data-testid="home-panes"]')).not.toBeNull();
    expect(pane).toHaveStyle({ visibility: 'visible' });
    expect(pane).not.toHaveAttribute('inert');
  });

  it('tells each pane whether it is on screen, and no pane is on screen under a covered layer', () => {
    function Probe({ name }: { name: string }) {
      return <span data-testid={`probe-${name}`}>{usePageActive() ? 'on screen' : 'off screen'}</span>;
    }
    mockLocation.pathname = '/browser';
    const { rerender } = renderLayout(<Probe name="explore" />);
    expect(screen.getByTestId('probe-explore')).toHaveTextContent('on screen');

    mockLocation.pathname = '/me';
    rerender(<TabLayout>{<Probe name="me" />}</TabLayout>);
    expect(screen.getByTestId('probe-explore')).toHaveTextContent('off screen');
    expect(screen.getByTestId('probe-me')).toHaveTextContent('on screen');

    rerender(
      <PageActiveContext.Provider value={false}>
        <TabLayout>{<Probe name="me" />}</TabLayout>
      </PageActiveContext.Provider>
    );
    expect(screen.getByTestId('probe-me')).toHaveTextContent('off screen');
  });

  // The Home pane is not rebuilt while hidden, so the bar keeps its old segment until the commit that
  // shows the Home tab again; the tab-active context is how the bar tells that commit apart (#1068).
  it('re-renders the hidden bar with the tab-active context, and shows it again with its new segment', () => {
    mockLocation.pathname = '/send';
    const { rerender } = renderLayout();
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-tab-active', 'true');

    mockLocation.pathname = '/browser';
    rerender(<TabLayout>{<div />}</TabLayout>);
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'send');
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-tab-active', 'false');

    mockLocation.pathname = '/';
    rerender(<TabLayout>{<div />}</TabLayout>);
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'overview');
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-tab-active', 'true');
  });

  // A slide page covering Home and closing back onto a different Home-group route is not a tab swap:
  // the Home tab was never deselected, only covered, so the bar stays reported active throughout (#1068).
  it('keeps the tab active while a slide page covers Home, and again once it closes onto Send', () => {
    mockLocation.pathname = '/';
    const { rerender } = render(
      <PageActiveContext.Provider value={false}>
        <TabLayout>{<div />}</TabLayout>
      </PageActiveContext.Provider>
    );
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-tab-active', 'true');

    mockLocation.pathname = '/send';
    rerender(
      <PageActiveContext.Provider value={true}>
        <TabLayout>{<div />}</TabLayout>
      </PageActiveContext.Provider>
    );
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-tab-active', 'true');
    expect(screen.getByTestId('action-bar')).toHaveAttribute('data-active', 'send');
  });

  it('refreshes the active tab content on every render', () => {
    mockLocation.pathname = '/browser';
    const { rerender } = renderLayout(<div data-testid="child-content">one</div>);
    rerender(
      <TabLayout>
        <div data-testid="child-content">two</div>
      </TabLayout>
    );
    expect(screen.getByTestId('child-content')).toHaveTextContent('two');
  });
});

describe('TabLayout — footer scaffolding', () => {
  it('keeps the action bar inside the home pane and one navbar across tab changes', () => {
    mockPlatform.isMobile = true;
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();
    const navbar = screen.getByTestId('bottom-nav');
    const wrapper = screen.getByTestId('motion-div');
    expect(wrapper).toContainElement(screen.getByTestId('action-bar'));
    expect(wrapper).not.toContainElement(navbar);

    mockLocation.pathname = '/browser';
    rerender(
      <TabLayout>
        <div data-testid="child-content" />
      </TabLayout>
    );
    expect(screen.getByTestId('bottom-nav')).toBe(navbar);
    expect(document.querySelector('[data-tab-pane="home"]')).toHaveStyle({ visibility: 'hidden' });
    expect(document.querySelector('[data-tab-pane="explore"]')).not.toContainElement(screen.getByTestId('action-bar'));
  });

  // The wrapper spans the footer's width, so a tap beside the pill must reach the content under it.
  it('lets only the pill take pointer events, not the full-width wrapper around it', () => {
    renderLayout();
    const navbar = screen.getByTestId('bottom-nav');
    expect(navbar.parentElement).toHaveClass('pointer-events-none');
    expect(navbar.parentElement).not.toHaveClass('pointer-events-auto');
    expect(navbar).toHaveClass('pointer-events-auto');
  });

  it('exposes the tabbar footer measurement hook for the dApp bubble host', () => {
    const { container } = renderLayout();
    expect(container.querySelector('[data-tabbar-footer="true"]')).toBeInTheDocument();
  });

  it('announces the footer once it mounts, so a tray subscribed before it reads its top edge', () => {
    const rectSpy = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.dataset.tabbarFooter === 'true' ? new DOMRect(0, window.innerHeight - 82, 0, 58) : new DOMRect();
    });
    const readings: number[] = [];
    const unsubscribe = subscribeFooterClearance(clearance => readings.push(clearance));
    try {
      expect(document.querySelector('[data-tabbar-footer="true"]')).toBeNull();
      expect(readings).toEqual([]);

      renderLayout();
      expect(readings).toEqual([82]);
    } finally {
      unsubscribe();
      rectSpy.mockRestore();
    }
  });
});

describe('TabLayout — the keyboard hides the bottom nav elsewhere', () => {
  it('raises no navbar flag of its own: keyboard-inset holds it in the keyboard listener', () => {
    const { unmount } = renderLayout();

    expect(useHideNavbarWhileOpen).not.toHaveBeenCalled();
    unmount();
  });
});

it('marks Profile unread independently from Activity', () => {
  mockUnreadBadges.value = true;
  renderLayout();
  expect(screen.getByTestId('nav-me')).toHaveAttribute('data-dot', 'true');
  expect(screen.getByTestId('nav-me')).toHaveAttribute('data-dot-label', 'activityUnread');
  expect(screen.getByTestId('nav-activity')).toHaveAttribute('data-dot', 'false');
});

describe('TabLayout - Activity tab integration', () => {
  it('places Activity between Home and Explore with relaxed padding across 4 tabs', () => {
    mockPerpsAvailability.canOpenPerps = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    renderLayout();

    const nav = screen.getByTestId('bottom-nav');
    const ids = Array.from(nav.querySelectorAll('[data-testid^="nav-"]')).map(el => el.getAttribute('data-testid'));
    expect(ids).toEqual(['nav-home', 'nav-explore', 'nav-activity', 'nav-me', 'nav-unknown']);
    expect(nav.parentElement).toHaveClass('px-4');
    expect(nav.parentElement).not.toHaveClass('px-2.5');
  });

  it('maps /history routes to the activity tab, navigates there from Home, and re-tap is a silent no-op', () => {
    mockLocation.pathname = '/';
    const { rerender } = renderLayout();

    fireEvent.click(screen.getByTestId('nav-activity'));
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/history', HistoryAction.Push, 'bottom_nav');

    mockNavigate.mockClear();
    mockHaptic.mockClear();
    mockLocation.pathname = '/history';
    rerender(<TabLayout>{<div data-testid="child-content" />}</TabLayout>);
    expect(screen.getByTestId('bottom-nav')).toHaveAttribute('data-active', 'activity');

    fireEvent.click(screen.getByTestId('nav-activity'));
    expect(mockHaptic).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('no longer dispatches markets-tab-reset from the tab bar', () => {
    mockLocation.pathname = '/history';
    renderLayout();
    const resetSpy = jest.fn();
    window.addEventListener('markets-tab-reset', resetSpy);
    try {
      fireEvent.click(screen.getByTestId('nav-activity'));
      expect(resetSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('markets-tab-reset', resetSpy);
    }
  });
});
