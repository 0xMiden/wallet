/**
 * @jest-environment jsdom
 */
import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { _resetEdgeSwipeOwnershipForTest, useEdgeSwipeBack } from 'lib/mobile/useEdgeSwipeBack';
import { goBack, navigate, HistoryAction } from 'lib/woozie';

import { MobileBackBridge } from './MobileBackBridge';

// ---------------------------------------------------------------------------
// Mutable mock state. The mocked `lib/woozie.useLocation` reads from this so a
// test can drive any pathname / historyPosition without rendering the real
// router + history stack. (`mock*` prefix lets the jest hoister let the factory
// close over it.)
// ---------------------------------------------------------------------------
const mockLocation = { pathname: '/', search: '', historyPosition: 0 };
const mockWallet = { locked: false };
let mockIOS = false;

jest.mock('lib/platform', () => ({ isIOS: () => mockIOS }));
jest.mock('lib/store', () => ({
  selectIsLocked: (state: { locked: boolean }) => state.locked,
  useWalletStore: { getState: () => mockWallet }
}));

// The bridge's whole behaviour lives inside the callback it hands to
// `useMobileBackHandler`. We stub the hook to capture that callback (and its
// dep array) at render time so each test can invoke it directly and assert the
// return value + navigation side effects — this is what exercises every branch
// of the source without needing the native Capacitor back-button plumbing.
const mockBack: {
  handler: ((source?: 'edge_swipe') => boolean | void) | null;
  deps: unknown[] | null;
  options: unknown;
} = { handler: null, deps: null, options: undefined };

// `lib/woozie` pulls in the full location/history/analytics stack. Stub the
// three symbols the bridge uses: `navigate` + `goBack` (spies) and
// `useLocation` (reads the shared mutable state). `HistoryAction` must be a
// real object because the source references `HistoryAction.Replace` as a value.
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  HistoryAction: { Push: 'push', Replace: 'replace' },
  useLocation: () => ({
    pathname: mockLocation.pathname,
    search: mockLocation.search,
    historyPosition: mockLocation.historyPosition
  })
}));

jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (handler: (source?: 'edge_swipe') => boolean | void, deps: unknown[], options?: unknown) => {
    mockBack.handler = handler;
    mockBack.deps = deps;
    mockBack.options = options;
  }
}));

const navigateMock = navigate as jest.Mock;
const goBackMock = goBack as jest.Mock;

/**
 * Render the bridge at a given route so the fresh callback closes over the
 * matching inHome / isSettingsSubpage / isTabPage values, then hand back the
 * captured back handler for the test to invoke.
 */
const renderAt = (pathname: string, historyPosition = 0, search = '') => {
  mockLocation.pathname = pathname;
  mockLocation.search = search;
  mockLocation.historyPosition = historyPosition;
  const utils = render(<MobileBackBridge />);
  return { ...utils, handler: mockBack.handler! };
};

describe('MobileBackBridge', () => {
  beforeEach(() => {
    navigateMock.mockClear();
    goBackMock.mockClear();
    mockBack.handler = null;
    mockBack.deps = null;
    mockBack.options = undefined;
    mockWallet.locked = false;
    mockIOS = false;
  });

  it('consumes iOS back while Unlock covers a route with history', () => {
    mockIOS = true;
    const { handler } = renderAt('/settings/security', 2);
    mockWallet.locked = true;

    expect(handler()).toBe(true);
    expect(goBackMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('renders nothing (returns null)', () => {
    const { container } = renderAt('/');

    expect(container.firstChild).toBeNull();
  });

  it('registers a back handler with the location-derived dependency array in the root tier', () => {
    renderAt('/settings/security', 3);

    expect(typeof mockBack.handler).toBe('function');
    expect(mockBack.deps).toEqual(['/settings/security', 3, false, '/me', false]);
    expect(mockBack.options).toEqual({ tier: 'root' });
  });

  it('on a settings subpage with history: pops one level, like the header chevron', () => {
    // The settings screens are routes now and they nest — Keys pushes Reveal
    // private key, Authorized dApps pushes Connected dApps. Jumping to
    // '/settings' from here skipped the page the chevron goes back to.
    const { handler } = renderAt('/settings/reveal-private-key', 5);

    const result = handler();

    expect(result).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened settings subpage: replaces to /me and consumes the event', () => {
    const { handler } = renderAt('/settings/security', 0);

    const result = handler();

    expect(result).toBe(true);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/me', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened lock of the recovery page: replaces to the recovery page, like the header chevron', () => {
    const { handler } = renderAt('/settings/recover-funds/11155111/42', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/settings/recover-funds', HistoryAction.Replace);
  });

  it('on /history with history: pops back instead of jumping directly to home', () => {
    const { handler } = renderAt('/history', 4);

    const result = handler();

    expect(result).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened /history with no history: replaces to home and consumes', () => {
    const { handler } = renderAt('/history', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it.each(['/markets', '/perps', '/predictions'])('on root tab %s: replaces to home even with history', tabPath => {
    const { handler } = renderAt(tabPath, 3);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened /markets subpage (/markets/spot): replaces to /markets', () => {
    const { handler } = renderAt('/markets/spot', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/markets', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('returns to Markets from a cold-opened Markets token detail', () => {
    const { handler } = renderAt('/token-detail/faucet-eth', 0, '?from=markets');

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/markets', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('returns Home from a cold-opened token detail without a source', () => {
    const { handler } = renderAt('/token-detail/faucet-eth');

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
  });

  it('pops history from a pushed Markets token detail', () => {
    const { handler } = renderAt('/token-detail/faucet-eth', 2, '?from=markets');

    expect(handler()).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a pushed predictions subpage (/predictions/event/101) with history: calls goBack', () => {
    const { handler } = renderAt('/predictions/event/101', 2);

    expect(handler()).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened predictions subpage (/predictions/event/101): replaces to /markets/predictions', () => {
    const { handler } = renderAt('/predictions/event/101', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/markets/predictions', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened /predictions/recovery: replaces to /settings/advanced', () => {
    const { handler } = renderAt('/predictions/recovery', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/settings/advanced', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on a cold-opened /perps/recovery: replaces to /settings/advanced', () => {
    const { handler } = renderAt('/perps/recovery', 0);

    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/settings/advanced', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on a pushed /perps/recovery with history: calls goBack', () => {
    const { handler } = renderAt('/perps/recovery', 2);

    expect(handler()).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a pushed /predictions/recovery with history: calls goBack', () => {
    const { handler } = renderAt('/predictions/recovery', 2);

    expect(handler()).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each(['/activity/group-1', '/history-details/tx-1'])(
    'on a cold-opened activity subpage (%s): replaces to /history',
    pathname => {
      const { handler } = renderAt(pathname, 0);

      expect(handler()).toBe(true);
      expect(navigateMock).toHaveBeenCalledWith('/history', HistoryAction.Replace);
      expect(goBackMock).not.toHaveBeenCalled();
    }
  );

  it('on a nested tab page (/browser/dapp via startsWith): replaces to home and consumes', () => {
    const { handler } = renderAt('/browser/dapp', 0);

    const result = handler();

    expect(result).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('returns from a cold-opened Settings root to Me', () => {
    const { handler } = renderAt('/settings', 0);

    const result = handler();

    expect(result).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/me', HistoryAction.Replace);
  });

  it('pops a Settings root with history behind it', () => {
    const { handler } = renderAt('/settings', 3);

    const result = handler();

    expect(result).toBe(true);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(goBackMock).toHaveBeenCalledTimes(1);
  });

  it('takes the Me tab home regardless of its tab history', () => {
    const { handler } = renderAt('/me', 3);
    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
  });

  it('takes the Perps tab root home regardless of its tab history', () => {
    const { handler } = renderAt('/perps', 2);
    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('pops pushed Perps child routes instead of treating /perps/* as a tab root', () => {
    for (const childPath of [
      '/perps/market/BTC',
      '/perps/trade/BTC',
      '/perps/position/BTC',
      '/perps/deposit',
      '/perps/withdraw',
      '/perps/history',
      '/perps/recovery'
    ]) {
      navigateMock.mockClear();
      goBackMock.mockClear();
      const { handler, unmount } = renderAt(childPath, 1);
      expect(handler()).toBe(true);
      expect(goBackMock).toHaveBeenCalledTimes(1);
      expect(navigateMock).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('returns a cold-opened badge collection to Me', () => {
    const { handler } = renderAt('/me/badges', 0);
    expect(handler()).toBe(true);
    expect(navigateMock).toHaveBeenCalledWith('/me', HistoryAction.Replace);
  });

  it('pops the badge collection when it was opened from Me', () => {
    const { handler } = renderAt('/me/badges', 2);
    expect(handler()).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a non-tab page with history: goes back and consumes', () => {
    const { handler } = renderAt('/send', 2);

    const result = handler();

    expect(result).toBe(true);
    expect(goBackMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('on a non-tab, non-home page with no history: replaces to home and consumes', () => {
    const { handler } = renderAt('/send', 0);

    const result = handler();

    expect(result).toBe(true);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith('/', HistoryAction.Replace);
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('on home with no history: returns false so the system handles it', () => {
    const { handler } = renderAt('/', 0);

    const result = handler();

    expect(result).toBe(false);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(goBackMock).not.toHaveBeenCalled();
  });

  it('consumes iOS edge_swipe without navigating while edgeSwipeOwnsGesture is true', () => {
    _resetEdgeSwipeOwnershipForTest();
    mockIOS = true;
    try {
      function SwipeOwner() {
        useEdgeSwipeBack(jest.fn());
        return <div data-testid="swipe-owner" />;
      }
      const { unmount } = render(
        <div data-page-layer="/sub">
          <SwipeOwner />
        </div>
      );
      const target = screen.getByTestId('swipe-owner');
      fireEvent.touchStart(target, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
      fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: 40, clientY: 100 }] });
      unmount();

      const { handler } = renderAt('/settings/security', 3);
      expect(handler('edge_swipe')).toBe(true);
      expect(goBackMock).not.toHaveBeenCalled();
      expect(navigateMock).not.toHaveBeenCalled();

      _resetEdgeSwipeOwnershipForTest();
      expect(handler('edge_swipe')).toBe(true);
      expect(goBackMock).toHaveBeenCalledTimes(1);
    } finally {
      _resetEdgeSwipeOwnershipForTest();
    }
  });
});
