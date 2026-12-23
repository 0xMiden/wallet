import React, { useState } from 'react';

import { App } from '@capacitor/app';
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { handOffSwipeBack } from 'app/layouts/swipe-back-handoff';
import { easings, pageDissolve, pageSlideCovered, pageSlideDim, presets, reducedMotionTransition } from 'lib/animation';
import {
  _resetEdgeSwipeOwnershipForTest,
  EdgeSwipePauseProvider,
  edgeSwipeOwnsGesture,
  useEdgeSwipeBack,
  useEdgeSwipePageBack,
  useEdgeSwipePauseHost,
  useEdgeSwipePaused,
  usePauseParentEdgeSwipe
} from 'lib/mobile/useEdgeSwipeBack';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { setReturningFromWebview } from 'lib/mobile/webview-state';
import { isMobile } from 'lib/platform';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { HistoryAction } from 'lib/woozie/history';
import { LocationState, useLocation } from 'lib/woozie/location';

import FullScreenPage from './FullScreenPage';
import MobilePageLayers from './MobilePageLayers';
import { PageActiveContext, usePageActive, usePageMountedByReturn, usePageOnScreen } from './page-active';

const mockMotion: { reduce: boolean; layers: Record<string, any> } = { reduce: false, layers: {} };

const mockPlatform = { ios: false };

jest.mock('@capacitor/app', () => ({
  App: {
    addListener: jest.fn().mockResolvedValue({ remove: jest.fn() }),
    minimizeApp: jest.fn()
  }
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isIOS: () => mockPlatform.ios,
  isMobile: jest.fn(() => false),
  isAndroid: () => false
}));

jest.mock('app/layouts/swipe-back-handoff', () => ({
  ...jest.requireActual('app/layouts/swipe-back-handoff'),
  handOffSwipeBack: jest.fn()
}));

const capturedBackHandlers: Array<(source?: 'edge_swipe') => boolean | void> = [];
let lastRegisteredBackHandler: ((source?: 'edge_swipe') => boolean | void) | null = null;
jest.mock('lib/mobile/back-handler', () => {
  const actual = jest.requireActual<typeof import('lib/mobile/back-handler')>('lib/mobile/back-handler');
  return {
    ...actual,
    registerMobileBackHandler: (
      handler: (source?: 'edge_swipe') => boolean | void,
      options?: import('lib/mobile/back-handler').BackHandlerOptions
    ) => {
      capturedBackHandlers.push(handler);
      lastRegisteredBackHandler = handler;
      const unregister = actual.registerMobileBackHandler(handler, options);
      return () => {
        const idx = capturedBackHandlers.indexOf(handler);
        if (idx !== -1) capturedBackHandlers.splice(idx, 1);
        unregister();
      };
    }
  };
});

// A short page slide and dissolve, so settle() waits a fraction of a second rather than the real tweens.
jest.mock('lib/animation/page-appearance', () => ({
  ...jest.requireActual('lib/animation/page-appearance'),
  pageSlideEntrance: { type: 'tween', duration: 0.05 },
  pageDissolve: { type: 'tween', duration: 0.05 }
}));

// The real framer-motion. motion.div also records the props each page layer last rendered with.
jest.mock('framer-motion', () => {
  const actual = jest.requireActual<typeof import('framer-motion')>('framer-motion');
  const R = require('react');
  const div = R.forwardRef((props: any, ref: any) => {
    if (props['data-page-layer']) mockMotion.layers[props['data-page-layer']] = props;
    return R.createElement(actual.motion.div, { ...props, ref });
  });
  const motion = new Proxy(actual.motion, { get: (target, key) => (key === 'div' ? div : Reflect.get(target, key)) });
  return { ...actual, motion, useReducedMotion: () => mockMotion.reduce };
});

function location(pathname: string, trigger = HistoryAction.Push): LocationState {
  return {
    pathname,
    search: '',
    hash: '',
    state: null,
    trigger,
    historyLength: 1,
    historyPosition: 0
  };
}

function Page() {
  const { pathname } = useLocation();
  const onScreen = usePageActive();
  const fullyOnScreen = usePageOnScreen();
  const mountedByReturn = usePageMountedByReturn();
  const [count, setCount] = useState(0);
  return (
    <button
      data-on-screen={String(onScreen)}
      data-fully-on-screen={String(fullyOnScreen)}
      data-mounted-by-return={String(mountedByReturn)}
      onClick={() => setCount(count + 1)}
    >
      {`${pathname} count ${count}`}
    </button>
  );
}

// A stand-in for TabLayout's root (#1109: main.css scopes the flow-footer cushion to `[data-tab-layout]`).
// The real TabLayout needs a mock harness (icons, i18n, BottomNav, the home carousel) this file does not
// carry, and its own test file's framer-motion stub is a plain-div stand-in that conflicts with the real
// framer-motion this file mocks in for its slide/cover assertions, so importing it here would mean
// forking one of the two mocks. A minimal root carrying the same attribute pins the structural premise
// (a covered layer and the slide page above it are siblings, never nested) without that coupling.
function CoveredLayerRoot() {
  return (
    <div data-tab-layout="docked">
      <Page />
    </div>
  );
}

function view(pathname: string, slide = false, key = pathname, trigger = HistoryAction.Push) {
  return (
    <MobilePageLayers location={location(pathname, trigger)} pageKey={key} slide={slide}>
      {slide ? (
        <FullScreenPage entrance="slide">
          <Page />
        </FullScreenPage>
      ) : (
        <Page />
      )}
    </MobilePageLayers>
  );
}

// Long enough for every (pinned) page transition to finish.
const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
  });

afterEach(() => {
  mockMotion.reduce = false;
  mockMotion.layers = {};
  setReturningFromWebview(false);
});

it('keeps the covered page mounted for as long as the slide page is present', async () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));
  await settle();
  expect(container.querySelector('[data-page-layer="/history"]')).toBeInTheDocument();
  expect(container.querySelector('[data-page-layer="/settings"]')).toBeInTheDocument();
});

it('keeps the original page under the slide and reveals the same instance on pop', async () => {
  const { container, rerender } = render(view('/history'));
  fireEvent.click(screen.getByRole('button'));
  rerender(view('/history-details/one', true));

  const previous = container.querySelector('[data-page-layer="/history"]');
  expect(previous).toHaveTextContent('/history count 1');
  expect(previous).toHaveAttribute('inert');
  expect(previous).toHaveAttribute('aria-hidden', 'true');
  expect(previous).toHaveStyle({ zIndex: '1', pointerEvents: 'none' });
  expect(previous?.querySelector('button')).toHaveAttribute('data-on-screen', 'false');
  expect(screen.getByRole('button')).toHaveTextContent('/history-details/one count 0');
  expect(document.body).not.toHaveAttribute('data-hide-navbar');
  await waitFor(() => expect(document.body).toHaveAttribute('data-hide-navbar'));

  rerender(view('/history'));
  const revealed = container.querySelector('[data-page-layer="/history"]');
  expect(revealed).toBe(previous);
  expect(revealed).toHaveTextContent('/history count 1');
  expect(revealed).not.toHaveAttribute('inert');
  expect(revealed).toHaveStyle({ zIndex: '2', pointerEvents: 'auto' });
  expect(revealed?.querySelector('button')).toHaveAttribute('data-on-screen', 'true');
  expect(document.body).not.toHaveAttribute('data-hide-navbar');
  const leaving = container.querySelector('[data-page-layer="/history-details/one"]');
  expect(leaving).toHaveStyle({ zIndex: '3' });
  await waitFor(() => expect(leaving).not.toBeInTheDocument());
});

it('slides a popped slide page out instead of parking it under the page beneath', async () => {
  const { container, rerender } = render(view('/'));
  rerender(view('/settings', true));
  rerender(view('/settings/general', true));
  await settle();

  rerender(view('/settings', true));
  const popped = container.querySelector('[data-page-layer="/settings/general"]');
  expect(popped).toHaveStyle({ zIndex: '3' });
  const home = container.querySelector('[data-page-layer="/"]');
  expect(home).toHaveAttribute('inert');
  await waitFor(() => expect(popped).toHaveStyle({ transform: 'translateX(100%)' }));
  expect(home).toHaveStyle({ transform: 'translateX(-24%)' });
  const revealed = container.querySelector('[data-page-layer="/settings"]');
  expect(revealed).toHaveStyle({ zIndex: '2', pointerEvents: 'auto' });
  expect(revealed).not.toHaveAttribute('inert');
  expect(revealed).not.toHaveAttribute('aria-hidden');
  await waitFor(() => expect(revealed).toHaveStyle({ transform: 'none' }));
});

it('plays no Back animation on a push from a slide page to a plain page, and covers nothing after popping back', async () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/history-details/one', true));
  await settle();

  rerender(view('/pending-notes'));
  expect(container.querySelector('[data-page-layer="/pending-notes"]')).not.toHaveStyle({
    transform: 'translateX(-24%)'
  });
  expect(container.querySelector('[data-page-layer="/history-details/one"][style*="z-index: 3"]')).toBeNull();
  await waitFor(() =>
    expect(container.querySelector('[data-page-layer="/history-details/one"]')).not.toBeInTheDocument()
  );

  rerender(view('/history-details/one', true, '/history-details/one', HistoryAction.Pop));
  await waitFor(() => expect(container.querySelector('[data-page-layer="/pending-notes"]')).not.toBeInTheDocument());
  expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1);
});

it('keeps one tab layout when only the selected tab changes', () => {
  const { container, rerender } = render(view('/', false, 'tabs'));
  fireEvent.click(screen.getByRole('button'));
  rerender(view('/history', false, 'tabs'));
  expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1);
  expect(screen.getByRole('button')).toHaveTextContent('/history count 1');
});

it('keeps the active page in layout flow so fixed-height extension pages size the root', () => {
  const { container } = render(view('/pending-notes'));
  const stack = container.firstElementChild;
  const layer = container.querySelector('[data-page-layer="/pending-notes"]');

  expect(stack).toHaveClass('grid', 'h-full');
  expect(layer).toHaveClass('relative', 'col-start-1', 'row-start-1');
  expect(layer).not.toHaveClass('absolute');
});

function HoldingPage() {
  useHideNavbarWhileOpen();
  return <Page />;
}

it('keeps the navbar a covered page hid hidden while the slide page above it enters (#1270)', async () => {
  const { rerender } = render(
    <MobilePageLayers location={location('/send')} pageKey="/send" slide={false}>
      <HoldingPage />
    </MobilePageLayers>
  );
  expect(document.body).toHaveAttribute('data-hide-navbar');

  rerender(view('/send/review', true));
  expect(document.body).toHaveAttribute('data-hide-navbar');
  await settle();
  expect(document.body).toHaveAttribute('data-hide-navbar');
});

it('removes all retained pages immediately when the layer owner unmounts', () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));
  expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(2);
  rerender(<div>Locked</div>);
  expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(0);
  expect(document.body).not.toHaveAttribute('data-hide-navbar');
});

it('cleans up when back navigation interrupts a slide', async () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));
  rerender(view('/history'));
  await waitFor(() => expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1));
  expect(screen.getByRole('button')).toHaveTextContent('/history count 0');
  expect(document.body).not.toHaveAttribute('data-hide-navbar');
});

it('skips retention for reduced motion', async () => {
  const { container, rerender } = render(view('/history'));
  mockMotion.reduce = true;
  rerender(view('/settings', true));
  await waitFor(() => expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1));
  expect(screen.getByRole('button')).toHaveTextContent('/settings count 0');
});

it('keeps the page beneath on a webview return, without animating it', async () => {
  const { container, rerender } = render(view('/history'));
  setReturningFromWebview(true);
  rerender(view('/settings', true));
  await act(async () => undefined);
  expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(2);
  expect(mockMotion.layers['/history'].transition).toEqual(reducedMotionTransition);
});

it('keeps a covered page through a re-render inside the webview-return window', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  fireEvent.click(screen.getByRole('button', { name: '/settings count 0' }));
  rerender(view('/a', true));
  await settle();
  const root = container.querySelector('[data-page-layer="/settings"]');
  setReturningFromWebview(true);
  rerender(view('/a', true));
  setReturningFromWebview(false);

  rerender(view('/settings', false, 'tabs', HistoryAction.Pop));
  // The window has closed: the popped page slides out although its last render was inside it.
  const popped = container.querySelector('[data-page-layer="/a"]');
  expect(popped).toHaveStyle({ zIndex: '3' });
  await settle();
  expect(popped).not.toBeInTheDocument();
  expect(container.querySelector('[data-page-layer="/settings"]')).toBe(root);
  expect(screen.getByRole('button')).toHaveTextContent('/settings count 1');
});

it('drops a popped page at once on a Back inside the webview-return window', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  setReturningFromWebview(true);
  rerender(view('/settings', false, 'tabs', HistoryAction.Pop));
  await act(async () => undefined);
  expect(container.querySelector('[data-page-layer="/a"]')).not.toBeInTheDocument();
});

it('does not animate a Back inside the webview-return window', async () => {
  const { rerender } = render(view('/history'));
  rerender(view('/settings', true));
  await settle();
  setReturningFromWebview(true);
  rerender(view('/settings', true));
  rerender(view('/history', false, '/history', HistoryAction.Pop));
  expect(mockMotion.layers['/history'].transition).toEqual(reducedMotionTransition);
});

it('covers the page beneath when a push returns to a slide page that was popped earlier', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/settings/guardian', true));
  await settle();
  rerender(view('/rotate-guardian', true));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '/rotate-guardian count 0' }));

  // Back to Guardian Settings. The covered root keeps the popped page mounted, off screen.
  rerender(view('/settings/guardian', true, '/settings/guardian', HistoryAction.Pop));
  await settle();
  // The popped page has finished sliding out, so it leaves the DOM rather than waiting on the covered root.
  await waitFor(() => expect(container.querySelector('[data-page-layer="/rotate-guardian"]')).not.toBeInTheDocument());

  // Rotate again. Guardian Settings is covered, not slid out as if the push were a Back.
  rerender(view('/rotate-guardian', true));
  const guardian = container.querySelector('[data-page-layer="/settings/guardian"]');
  expect(guardian).toHaveStyle({ zIndex: '1' });
  await settle();
  expect(guardian).toBeInTheDocument();
  expect(guardian).toHaveStyle({ transform: 'translateX(-24%)' });

  // The page opens fresh, and it is the only present layer.
  expect(screen.getByRole('button')).toHaveTextContent('/rotate-guardian count 0');
  expect(container.querySelector('[data-page-layer="/rotate-guardian"]')).toHaveStyle({ transform: 'none' });
});

it('drops a popped copy still sliding out at once when its page is pushed again, leaving one copy', async () => {
  // A reload lands on the sub-page itself, with nothing beneath it.
  const { container, rerender } = render(view('/settings/general', true));
  await settle();
  // Back home and into Settings before the popped page has finished sliding out.
  rerender(view('/', false, 'tabs', HistoryAction.Pop));
  rerender(view('/settings', true, '/settings', HistoryAction.Pop));
  // Open the sub-page again: Settings is now covered and waits under it. The popped copy, still
  // sliding out, goes at once rather than sitting in the DOM beside the new one.
  rerender(view('/settings/general', true));
  expect(container.querySelectorAll('[data-page-layer="/settings/general"]')).toHaveLength(1);
  await settle();

  const copies = container.querySelectorAll('[data-page-layer="/settings/general"]');
  expect(copies).toHaveLength(1);
  expect(copies[0]).not.toHaveAttribute('aria-hidden');
  expect(copies[0]).toHaveTextContent('/settings/general count 0');
  expect(container.querySelector('[data-page-layer="/"]')).not.toBeInTheDocument();
  expect(container.querySelector('[data-page-layer="/settings"]')).toHaveStyle({ transform: 'translateX(-24%)' });
});

it('moves the layers on the page preset: the covered page to the parallax offset under the dim', async () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));

  const covered = mockMotion.layers['/history'];
  expect(covered.animate).toEqual(pageSlideCovered);
  expect(covered.transition).toBe(presets.page.transition);
  expect(mockMotion.layers['/settings'].transition).toBe(presets.page.transition);

  const dim = container.querySelector('[data-page-layer="/history"] > [aria-hidden]:last-child');
  await waitFor(() => expect(dim).toHaveStyle({ opacity: String(pageSlideDim) }));
});

it('slides a popped page out to the page preset exit and brings the page beneath back from the parallax offset', () => {
  const { rerender } = render(view('/history'));
  rerender(view('/history-details/one', true));
  rerender(view('/history', false, '/history', HistoryAction.Pop));

  expect(mockMotion.layers['/history-details/one'].animate).toEqual(presets.page.exit);
  expect(mockMotion.layers['/history'].animate).toEqual(presets.page.animate);
  expect(mockMotion.layers['/history'].transition).toBe(presets.page.transition);
});

it('makes the layer transition instant under reduced motion', () => {
  mockMotion.reduce = true;
  render(view('/settings', true));
  expect(mockMotion.layers['/settings'].transition).toEqual(reducedMotionTransition);
});

it('reports a covered page off screen at once, and a revealed one on screen only after the slide page has gone', async () => {
  const { container, rerender } = render(view('/history'));
  const button = () => container.querySelector('[data-page-layer="/history"] button');
  expect(button()).toHaveAttribute('data-fully-on-screen', 'true');

  rerender(view('/history-details/one', true));
  expect(button()).toHaveAttribute('data-fully-on-screen', 'false');
  await settle();

  rerender(view('/history'));
  const leaving = container.querySelector('[data-page-layer="/history-details/one"]');
  expect(leaving).toHaveStyle({ zIndex: '3' });
  // Present already (so polls resume), but the slide page still covers it.
  expect(button()).toHaveAttribute('data-on-screen', 'true');
  expect(button()).toHaveAttribute('data-fully-on-screen', 'false');
  await waitFor(() => expect(leaving).not.toBeInTheDocument());
  await waitFor(() => expect(button()).toHaveAttribute('data-fully-on-screen', 'true'));
});

it('reports a page fully on screen at once under reduced motion', () => {
  mockMotion.reduce = true;
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));
  rerender(view('/history'));
  expect(container.querySelector('[data-page-layer="/history"] button')).toHaveAttribute(
    'data-fully-on-screen',
    'true'
  );
});

it('keeps a slide page revealed by a slide-to-slide pop off screen until the popped page has gone', async () => {
  const { container, rerender } = render(view('/settings', true));
  rerender(view('/settings/general', true));
  await settle();

  rerender(view('/settings', true));
  const popped = container.querySelector('[data-page-layer="/settings/general"]');
  const settings = () => container.querySelector('[data-page-layer="/settings"] button');
  expect(popped).toHaveStyle({ zIndex: '3' });
  expect(settings()).toHaveAttribute('data-fully-on-screen', 'false');
  await waitFor(() => expect(popped).not.toBeInTheDocument());
  await waitFor(() => expect(settings()).toHaveAttribute('data-fully-on-screen', 'true'));
});

it('reports a page nothing covered on screen at once when it is returned to', () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/receive'));
  rerender(view('/history', false, '/history', HistoryAction.Pop));
  expect(container.querySelector('[data-page-layer="/history"] button')).toHaveAttribute(
    'data-fully-on-screen',
    'true'
  );
});

it('keeps a freshly mounted page off screen through its reveal after the stack was released', async () => {
  const { container, rerender } = render(view('/history'));
  rerender(view('/settings', true));
  await settle();
  rerender(view('/receive'));
  await settle();
  rerender(view('/settings', true, '/settings', HistoryAction.Pop));
  await settle();

  rerender(view('/history', false, '/history', HistoryAction.Pop));
  const leaving = container.querySelector('[data-page-layer="/settings"]');
  const history = () => container.querySelector('[data-page-layer="/history"] button');
  expect(leaving).toHaveStyle({ zIndex: '3' });
  expect(history()).toHaveAttribute('data-fully-on-screen', 'false');
  await waitFor(() => expect(leaving).not.toBeInTheDocument());
  await waitFor(() => expect(history()).toHaveAttribute('data-fully-on-screen', 'true'));
});

it('covers the page beneath when a push reopens a page a Replace left under it', async () => {
  // A cold open has no history to go back through, so Back replaces to the parent and the page it
  // left stays covered beneath. Reopening it is a push, not a return.
  const { container, rerender } = render(view('/rotate-guardian/review', true));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '/rotate-guardian/review count 0' }));
  rerender(view('/rotate-guardian', true, '/rotate-guardian', HistoryAction.Replace));
  await settle();

  rerender(view('/rotate-guardian/review', true));
  const parent = container.querySelector('[data-page-layer="/rotate-guardian"]');
  await settle();
  expect(parent).toBeInTheDocument();
  expect(parent).toHaveStyle({ transform: 'translateX(-24%)' });
  expect(screen.getByRole('button')).toHaveTextContent('/rotate-guardian/review count 0');
});

it('covers the page beneath when a push reopens a page a return skipped over', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '/b count 0' }));
  rerender(view('/c', true));
  await settle();
  // C closes to A, which is mounted beneath: a return that leaves B behind it.
  rerender(view('/a', true));
  await settle();

  rerender(view('/b', true));
  const a = container.querySelector('[data-page-layer="/a"]');
  await settle();
  expect(a).toHaveStyle({ transform: 'translateX(-24%)' });
  expect(screen.getByRole('button')).toHaveTextContent('/b count 0');
});

it('still reveals the retained pages a return skipped over when the router pops back to them', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  const root = container.querySelector('[data-page-layer="/settings"]');
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '/b count 0' }));
  const b = container.querySelector('[data-page-layer="/b"]');
  rerender(view('/c', true));
  await settle();
  rerender(view('/a', true));
  await settle();

  rerender(view('/c', true, '/c', HistoryAction.Pop));
  await settle();
  rerender(view('/b', true, '/b', HistoryAction.Pop));
  expect(container.querySelector('[data-page-layer="/b"]')).toBe(b);
  await settle();
  expect(screen.getByRole('button')).toHaveTextContent('/b count 1');

  rerender(view('/a', true, '/a', HistoryAction.Pop));
  await settle();
  rerender(view('/settings', false, 'tabs', HistoryAction.Pop));
  await settle();
  expect(container.querySelector('[data-page-layer="/settings"]')).toBe(root);
});

it('still reveals a page a Replace left under the stack when the router pops back to it', async () => {
  const { rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/r', true));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '/r count 0' }));
  rerender(view('/g', true));
  await settle();
  rerender(view('/r', true));
  await settle();
  rerender(view('/x', true, '/x', HistoryAction.Replace));
  await settle();

  rerender(view('/g', true, '/g', HistoryAction.Pop));
  await settle();
  rerender(view('/r', true, '/r', HistoryAction.Pop));
  await settle();
  expect(screen.getByRole('button')).toHaveTextContent('/r count 1');
});

it('reports a page on screen when a push brings back a layer that went while covered', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  // B closes to the tabs: A goes at once, but AnimatePresence holds it until B has slid out.
  rerender(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  expect(container.querySelector('[data-page-layer="/a"] button')).toHaveAttribute('data-fully-on-screen', 'true');
});

it('reports a page on screen when it comes back after being covered again while gone', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  rerender(view('/settings', false, 'tabs'));
  rerender(view('/c', true));
  await settle();
  rerender(view('/a', true));
  await settle();
  expect(container.querySelector('[data-page-layer="/a"] button')).toHaveAttribute('data-fully-on-screen', 'true');
});

// The page content's own element: the first child of its layer.
const contentOf = (container: HTMLElement, pathname: string) =>
  container.querySelector(`[data-page-layer="${pathname}"]`)?.firstElementChild;

it('reveals a slide page a Pop returns to whose layer was released, once the popped page has gone', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/s1', true));
  await settle();
  rerender(view('/s2', true));
  await settle();
  rerender(view('/p'));
  await settle();
  rerender(view('/s2', true, '/s2', HistoryAction.Pop));
  await settle();

  rerender(view('/s1', true, '/s1', HistoryAction.Pop));
  // The layer reveals it, so its content plays no entrance of its own.
  expect(contentOf(container, '/s1')).not.toHaveStyle({ opacity: '0' });
  expect(contentOf(container, '/s1')).not.toHaveStyle({ transform: 'translateX(100%)' });
  const s1 = () => container.querySelector('[data-page-layer="/s1"] button');
  expect(container.querySelector('[data-page-layer="/s1"]')).toHaveStyle({ transform: 'translateX(-24%)' });
  expect(container.querySelector('[data-page-layer="/s2"]')).toBeInTheDocument();
  expect(s1()).toHaveAttribute('data-fully-on-screen', 'false');
  await waitFor(() => expect(container.querySelector('[data-page-layer="/s2"]')).not.toBeInTheDocument());
  await waitFor(() => expect(s1()).toHaveAttribute('data-fully-on-screen', 'true'));
});

it('plays no push slide-in for a page a Pop brings back while its layer is still held', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  // B closes to the tabs; A goes at once but is held until B has slid out.
  rerender(view('/settings', false, 'tabs'));
  rerender(view('/a', true, '/a', HistoryAction.Pop));
  expect(contentOf(container, '/a')).not.toHaveStyle({ transform: 'translateX(100%)' });
});

it('plays the push slide-in for a page first mounted by a return and later pushed back while held', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/x', true));
  await settle();
  rerender(view('/a', true, '/a', HistoryAction.Pop));
  await settle();
  rerender(view('/b', true));
  await settle();
  rerender(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  expect(contentOf(container, '/a')).toHaveStyle({ transform: 'translateX(100%)' });
});

it('keeps the stack beneath when the router pops to a page outside it', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  const root = container.querySelector('[data-page-layer="/settings"]');
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  rerender(view('/c', true));
  await settle();
  rerender(view('/a', true));
  await settle();
  rerender(view('/c', true, '/c', HistoryAction.Pop));
  await settle();
  rerender(view('/b', true, '/b', HistoryAction.Pop));
  await settle();

  // A close from B to the tabs root, which is still in the stack beneath: a return.
  rerender(view('/settings', false, 'tabs'));
  expect(container.querySelector('[data-page-layer="/b"]')).toHaveStyle({ zIndex: '3' });
  await settle();
  expect(container.querySelector('[data-page-layer="/settings"]')).toBe(root);
});

it('fades a slide page in when a Back from a plain page mounts it again', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/s', true));
  await settle();
  rerender(view('/p'));
  await settle();
  rerender(view('/s', true, '/s', HistoryAction.Pop));
  expect(contentOf(container, '/s')).toHaveStyle({ opacity: '0' });
  expect(contentOf(container, '/s')).not.toHaveStyle({ transform: 'translateX(100%)' });
});

it('plays no entrance of its own for a held page that comes back in a reveal', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  rerender(view('/settings', false, 'tabs'));
  rerender(view('/c', true));
  rerender(view('/a', true, '/a', HistoryAction.Pop));
  expect(contentOf(container, '/a')).not.toHaveStyle({ opacity: '0' });
  expect(contentOf(container, '/a')).not.toHaveStyle({ transform: 'translateX(100%)' });
});

it('never parks a page still sliding out under a new page inside the webview-return window', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/a', true));
  await settle();
  rerender(view('/b', true));
  await settle();
  rerender(view('/a', true, '/a', HistoryAction.Pop));
  rerender(view('/c', true));
  setReturningFromWebview(true);
  rerender(view('/c', true));
  await act(async () => undefined);
  expect(container.querySelector('[data-page-layer="/b"]')).not.toBeInTheDocument();
  setReturningFromWebview(false);
  rerender(view('/c', true));
  const zIndexes = [...container.querySelectorAll<HTMLElement>('[data-page-layer]')].map(layer => layer.style.zIndex);
  expect(zIndexes).not.toContain('3');
});

it('keeps a page a router Pop mounted fresh marked as such through a later close back to it', async () => {
  const { container, rerender } = render(view('/settings', false, 'tabs'));
  rerender(view('/x', true));
  await settle();
  rerender(view('/a', true, '/a', HistoryAction.Pop));
  await settle();
  const a = () => container.querySelector('[data-page-layer="/a"] button');
  expect(a()).toHaveAttribute('data-mounted-by-return', 'true');
  rerender(view('/b', true));
  await settle();
  // B closes to A, which is still mounted beneath it: a return to a layer that stayed.
  rerender(view('/a', true));
  await settle();
  expect(a()).toHaveAttribute('data-mounted-by-return', 'true');
});

it('marks a page a router Pop reaches with no layer of its own yet, after a reload', async () => {
  const { container, rerender } = render(view('/settings/general', true));
  await settle();
  rerender(view('/', false, 'tabs', HistoryAction.Pop));
  await settle();
  expect(container.querySelector('[data-page-layer="/"] button')).toHaveAttribute('data-mounted-by-return', 'true');
});

it('keeps a slide page above a covered TabLayout root as a sibling layer, never nested inside it (#1109)', async () => {
  const { container, rerender } = render(
    <MobilePageLayers location={location('/history')} pageKey="tabs" slide={false}>
      <CoveredLayerRoot />
    </MobilePageLayers>
  );
  rerender(
    <MobilePageLayers location={location('/settings')} pageKey="/settings" slide>
      <FullScreenPage entrance="slide">
        <div data-flow-footer="" />
      </FullScreenPage>
    </MobilePageLayers>
  );
  await settle();

  // The covered layer's root is still mounted underneath (inert, not removed) ...
  expect(container.querySelector('[data-tab-layout]')).toBeInTheDocument();
  // ... but the slide page's footer is a sibling PageLayer, not a descendant of that root, so it never
  // inherits the cushion main.css declares on `[data-tab-layout]`.
  expect(container.querySelector('[data-flow-footer]')?.closest('[data-tab-layout]')).toBeNull();
});

describe('a page that dissolves over the one beneath', () => {
  const dissolveView = (pathname: string) => (
    <MobilePageLayers location={location(pathname)} pageKey={pathname} slide dissolve>
      <FullScreenPage entrance="dissolve">
        <Page />
      </FullScreenPage>
    </MobilePageLayers>
  );
  const back = () => view('/send', false, '/send', HistoryAction.Pop);
  const layerOf = (container: HTMLElement, pathname: string) =>
    container.querySelector<HTMLElement>(`[data-page-layer="${pathname}"]`);

  it('keeps the page beneath mounted, inert and still, with no dim', async () => {
    const { container, rerender } = render(view('/send'));
    fireEvent.click(screen.getByRole('button'));
    const beneath = layerOf(container, '/send');
    rerender(dissolveView('/send/review'));

    expect(mockMotion.layers['/send'].animate).toEqual(presets.page.animate);
    await settle();
    expect(layerOf(container, '/send')).toBe(beneath);
    expect(beneath).toHaveTextContent('/send count 1');
    expect(beneath).toHaveAttribute('inert');
    expect(beneath).toHaveAttribute('aria-hidden', 'true');
    expect(beneath).toHaveStyle({ zIndex: '1', pointerEvents: 'none', transform: 'none' });
    expect(beneath?.lastElementChild).toHaveStyle({ opacity: '0' });
    expect(beneath?.querySelector('button')).toHaveAttribute('data-on-screen', 'false');
  });

  it('fades out on a pop and reveals the same instance, already in place', async () => {
    const { container, rerender } = render(view('/send'));
    fireEvent.click(screen.getByRole('button'));
    const beneath = layerOf(container, '/send');
    rerender(dissolveView('/send/review'));
    await settle();

    rerender(back());
    const leaving = layerOf(container, '/send/review');
    expect(leaving).toHaveStyle({ zIndex: '3' });
    expect(mockMotion.layers['/send/review'].animate).toEqual({ ...presets.page.animate, opacity: [1, 0] });
    expect(mockMotion.layers['/send/review'].transition).toBe(pageDissolve);
    expect(mockMotion.layers['/send'].initial).toBe(false);
    expect(layerOf(container, '/send')).toBe(beneath);
    expect(beneath).not.toHaveAttribute('inert');
    expect(beneath).toHaveStyle({ transform: 'none' });
    expect(beneath?.querySelector('button')).toHaveAttribute('data-fully-on-screen', 'true');

    await waitFor(() => expect(leaving).not.toBeInTheDocument());
    expect(screen.getByRole('button')).toHaveTextContent('/send count 1');
  });

  it('is instant under reduced motion', async () => {
    mockMotion.reduce = true;
    const { container, rerender } = render(view('/send'));
    rerender(dissolveView('/send/review'));
    await act(async () => undefined);
    expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1);
    expect(layerOf(container, '/send/review')?.firstElementChild).toHaveStyle({ opacity: '1' });

    rerender(back());
    await act(async () => undefined);
    expect(layerOf(container, '/send/review')).toBeNull();
    expect(mockMotion.layers['/send'].transition).toEqual(reducedMotionTransition);
  });
});

describe('useEdgeSwipeBack', () => {
  const WIDTH = 400;
  const originalAnimate = HTMLElement.prototype.animate;
  let animations: { finish: () => void; cancel: jest.Mock }[] = [];

  beforeEach(() => {
    _resetEdgeSwipeOwnershipForTest();
    mockPlatform.ios = true;
    animations = [];
    jest.mocked(handOffSwipeBack).mockClear();
    HTMLElement.prototype.animate = jest.fn(() => {
      let finish = () => {};
      const finished = new Promise<void>(resolve => {
        finish = resolve;
      });
      const animation = { finished, finish, cancel: jest.fn() };
      animations.push(animation);
      return animation as unknown as Animation;
    });
  });

  afterEach(() => {
    _resetEdgeSwipeOwnershipForTest();
    mockPlatform.ios = false;
    HTMLElement.prototype.animate = originalAnimate;
  });

  function Swipeable({ onBack }: { onBack: () => void }) {
    useEdgeSwipeBack(onBack);
    return <div data-testid="content" />;
  }

  function tree(onBack: () => void, active: boolean) {
    return (
      <>
        <div data-page-layer="/under" aria-hidden="true" />
        <div data-page-layer="/over">
          <PageActiveContext.Provider value={active}>
            <Swipeable onBack={onBack} />
          </PageActiveContext.Provider>
        </div>
        <div data-testid="overlay" />
      </>
    );
  }

  function setup() {
    const onBack = jest.fn();
    const view = render(tree(onBack, true));
    const page = view.container.querySelector<HTMLElement>('[data-page-layer="/over"]')!;
    page.getBoundingClientRect = () => ({ width: WIDTH }) as DOMRect;
    return { ...view, onBack, page, content: screen.getByTestId('content') };
  }

  const finger = (clientX: number, identifier = 1) => ({ identifier, clientX, clientY: 100 });

  type TouchKind = 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel';

  function touch(
    kind: TouchKind,
    target: Element,
    timeStamp: number,
    changed: ReturnType<typeof finger>,
    touches = kind === 'touchEnd' || kind === 'touchCancel' ? [] : [changed]
  ) {
    const event = createEvent[kind](target, { touches, changedTouches: [changed] });
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    fireEvent(target, event);
  }

  /** A drag from the edge to `x`, slow enough that only the distance decides. */
  function drag(target: Element, x: number) {
    touch('touchStart', target, 0, finger(5));
    touch('touchMove', target, 1000, finger(x));
  }

  const finishSettle = () =>
    act(async () => {
      animations.forEach(animation => animation.finish());
    });

  it('goes back once for a swipe released past half the width', async () => {
    const { content, onBack } = setup();
    drag(content, 300);
    touch('touchEnd', content, 1010, finger(300));
    await finishSettle();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(handOffSwipeBack).toHaveBeenCalledTimes(1);
  });

  it('does not count a flick whose speed is stale at release', async () => {
    const { content, onBack } = setup();
    touch('touchStart', content, 0, finger(5));
    touch('touchMove', content, 10, finger(45));
    touch('touchMove', content, 50, finger(155));
    touch('touchEnd', content, 600, finger(155));
    await finishSettle();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('glides back when the touch is cancelled past half the width', async () => {
    const { content, onBack, page } = setup();
    drag(content, 300);
    touch('touchCancel', content, 1010, finger(300));
    await finishSettle();
    expect(onBack).not.toHaveBeenCalled();
    expect(page.style.transform).toBe('');
  });

  it('ignores a touch that starts outside every page layer', () => {
    const { onBack } = setup();
    const overlay = screen.getByTestId('overlay');
    drag(overlay, 100);
    touch('touchEnd', overlay, 1010, finger(100));
    expect(onBack).not.toHaveBeenCalled();
  });

  it('keeps following the first finger when a second one lands and lifts', async () => {
    const { content, onBack, page } = setup();
    drag(content, 100);
    touch('touchStart', content, 1010, finger(200, 2), [finger(100), finger(200, 2)]);
    touch('touchEnd', content, 1020, finger(200, 2), [finger(100)]);
    expect(animations).toHaveLength(0);
    // The other finger is listed first: the move is still read from the one that started the swipe.
    touch('touchMove', content, 2000, finger(300), [finger(20, 2), finger(300)]);
    expect(page.style.transform).toBe('translateX(295px)');
    touch('touchEnd', content, 2010, finger(300));
    await finishSettle();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it.each(['unmounts', 'goes off screen'])('does not go back when the page %s during the settle', async how => {
    const { content, onBack, page, rerender, unmount } = setup();
    drag(content, 300);
    touch('touchEnd', content, 1010, finger(300));
    const settling = [...animations];
    if (how === 'unmounts') unmount();
    else rerender(tree(onBack, false));
    await finishSettle();
    expect(onBack).not.toHaveBeenCalled();
    expect(handOffSwipeBack).not.toHaveBeenCalled();
    settling.forEach(animation => expect(animation.cancel).toHaveBeenCalled());
    expect(page.style.transform).toBe('');
  });

  describe('with no page beneath to drag (a cold open)', () => {
    function coldSetup() {
      const onBack = jest.fn();
      render(
        <div data-page-layer="/over">
          <PageActiveContext.Provider value>
            <Swipeable onBack={onBack} />
          </PageActiveContext.Provider>
        </div>
      );
      return { onBack, content: screen.getByTestId('content') };
    }

    it('goes back once, on release, after the swipe travels far enough', () => {
      const { content, onBack } = coldSetup();
      drag(content, 100);
      expect(onBack).not.toHaveBeenCalled();
      touch('touchEnd', content, 1010, finger(100));
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('does not go back when the system cancels the touch after it travelled far enough', () => {
      const { content, onBack } = coldSetup();
      drag(content, 100);
      touch('touchCancel', content, 1010, finger(100));
      expect(onBack).not.toHaveBeenCalled();
    });

    it('releases swipe ownership when a cold-open page unmounts mid-swipe', () => {
      let now = 1000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      try {
        const onBack = jest.fn();
        const { unmount } = render(
          <div data-page-layer="/over">
            <PageActiveContext.Provider value>
              <Swipeable onBack={onBack} />
            </PageActiveContext.Provider>
          </div>
        );
        const content = screen.getByTestId('content');
        drag(content, 100);
        expect(edgeSwipeOwnsGesture()).toBe(true);
        unmount();
        now += 600;
        expect(edgeSwipeOwnsGesture()).toBe(false);
        expect(onBack).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('gives the pages their own styles back when the page goes off screen mid-drag', () => {
    const { content, onBack, page, rerender } = setup();
    drag(content, 300);
    expect(page.style.transform).toBe('translateX(295px)');
    rerender(tree(onBack, false));
    expect(page.style.transform).toBe('');
  });
});

describe('swipe-back handoff (MobilePageLayers)', () => {
  const realSwipeBackHandoff = jest.requireActual<typeof import('app/layouts/swipe-back-handoff')>(
    'app/layouts/swipe-back-handoff'
  );
  const HANDOFF_A = {
    leavingX: 180,
    leavingEndX: 400,
    coveredX: -48,
    dim: 0.1,
    duration: 0.18
  };
  const HANDOFF_B = {
    leavingX: 250,
    leavingEndX: 400,
    coveredX: -24,
    dim: 0.04,
    duration: 0.12
  };
  let now = 1000;
  let nowSpy: jest.SpyInstance<number, []>;

  const dimPropsOf = (pathname: string) => {
    const children = React.Children.toArray(mockMotion.layers[pathname]?.children) as React.ReactElement[];
    return children[1]?.props as { animate?: { opacity?: unknown }; transition?: unknown } | undefined;
  };

  beforeEach(() => {
    now = 1000;
    nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    now += 1000;
    realSwipeBackHandoff.peekSwipeBackHandoff();
    nowSpy.mockRestore();
  });

  it('captures the pending handoff for both layers on return start and applies sheet transition and dim', async () => {
    const { rerender } = render(view('/history'));
    rerender(view('/history-details/one', true));
    await settle();

    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_A);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    const expectedTransition = { type: 'tween', duration: HANDOFF_A.duration, ease: easings.sheet };
    expect(mockMotion.layers['/history-details/one'].animate).toEqual({
      transform: ['translateX(180px)', 'translateX(400px)']
    });
    expect(mockMotion.layers['/history-details/one'].transition).toEqual(expectedTransition);
    expect(mockMotion.layers['/history'].animate).toEqual({
      transform: ['translateX(-48px)', 'translateX(0px)'],
      transitionEnd: { transform: 'none' }
    });
    expect(mockMotion.layers['/history'].transition).toEqual(expectedTransition);
    expect(dimPropsOf('/history')?.animate).toEqual({ opacity: [HANDOFF_A.dim, 0] });
    expect(dimPropsOf('/history')?.transition).toEqual(expectedTransition);
  });

  it('keeps the captured handoff stable across mid-return re-renders even after TTL expiry or a newer handoff', async () => {
    const { rerender } = render(view('/history'));
    rerender(view('/history-details/one', true));
    await settle();

    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_A);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    // Expire HANDOFF_A and publish HANDOFF_B while both layers are still mid-return.
    now += 1000;
    expect(realSwipeBackHandoff.peekSwipeBackHandoff()).toBeNull();
    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_B);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    const expectedTransition = { type: 'tween', duration: HANDOFF_A.duration, ease: easings.sheet };
    expect(mockMotion.layers['/history-details/one'].animate).toEqual({
      transform: ['translateX(180px)', 'translateX(400px)']
    });
    expect(mockMotion.layers['/history-details/one'].transition).toEqual(expectedTransition);
    expect(mockMotion.layers['/history'].animate).toEqual({
      transform: ['translateX(-48px)', 'translateX(0px)'],
      transitionEnd: { transform: 'none' }
    });
    expect(mockMotion.layers['/history'].transition).toEqual(expectedTransition);
    expect(dimPropsOf('/history')?.animate).toEqual({ opacity: [HANDOFF_A.dim, 0] });
  });

  it('does not adopt a handoff mid-return when the return started without one', async () => {
    const { rerender } = render(view('/history'));
    rerender(view('/history-details/one', true));
    await settle();

    rerender(view('/history', false, '/history', HistoryAction.Pop));
    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_B);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    expect(mockMotion.layers['/history-details/one'].animate).toEqual(presets.page.exit);
    expect(mockMotion.layers['/history-details/one'].transition).toBe(presets.page.transition);
    expect(mockMotion.layers['/history'].animate).toEqual(presets.page.animate);
    expect(mockMotion.layers['/history'].transition).toBe(presets.page.transition);
    expect(dimPropsOf('/history')?.animate).toEqual({ opacity: 0 });
  });

  it('clears the captured handoff once settled so a subsequent return captures a fresh handoff', async () => {
    const { rerender } = render(view('/history'));
    rerender(view('/history-details/one', true));
    await settle();

    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_A);
    rerender(view('/history', false, '/history', HistoryAction.Pop));
    await settle();

    rerender(view('/history-details/two', true));
    await settle();

    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_B);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    const expectedTransition = { type: 'tween', duration: HANDOFF_B.duration, ease: easings.sheet };
    expect(mockMotion.layers['/history-details/two'].animate).toEqual({
      transform: ['translateX(250px)', 'translateX(400px)']
    });
    expect(mockMotion.layers['/history'].animate).toEqual({
      transform: ['translateX(-24px)', 'translateX(0px)'],
      transitionEnd: { transform: 'none' }
    });
    expect(mockMotion.layers['/history'].transition).toEqual(expectedTransition);
    expect(dimPropsOf('/history')?.animate).toEqual({ opacity: [HANDOFF_B.dim, 0] });
  });

  it('ignores a pending handoff when stack animations are disabled (reduced motion or webview return)', async () => {
    const { rerender } = render(view('/history'));
    rerender(view('/history-details/one', true));
    await settle();

    setReturningFromWebview(true);
    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_A);
    rerender(view('/history', false, '/history', HistoryAction.Pop));

    expect(mockMotion.layers['/history'].transition).toEqual(reducedMotionTransition);
    expect(mockMotion.layers['/history'].animate).toEqual(presets.page.animate);
    expect(dimPropsOf('/history')?.animate).toEqual({ opacity: 0 });
  });

  it('expires an unread handoff after 500ms while letting both layers read it before expiry', () => {
    realSwipeBackHandoff.handOffSwipeBack(HANDOFF_A);
    expect(realSwipeBackHandoff.peekSwipeBackHandoff()).toEqual(HANDOFF_A);
    now += 400;
    expect(realSwipeBackHandoff.peekSwipeBackHandoff()).toEqual(HANDOFF_A);
    now += 101;
    expect(realSwipeBackHandoff.peekSwipeBackHandoff()).toBeNull();
  });
});

describe('EdgeSwipePauseProvider and usePauseParentEdgeSwipe', () => {
  it('ref-counts multiple children pausing parent edge swipe and is a no-op standalone', () => {
    function StandaloneChild() {
      usePauseParentEdgeSwipe(true);
      return <span data-testid="standalone" />;
    }
    expect(() => render(<StandaloneChild />)).not.toThrow();

    function PauseChild({ pause }: { pause: boolean }) {
      usePauseParentEdgeSwipe(pause);
      return null;
    }
    function Host({ first, second }: { first: boolean; second: boolean }) {
      const { paused, EdgeSwipePauseProvider: HostProvider } = useEdgeSwipePauseHost();
      return (
        <div data-testid="host" data-paused={String(paused)}>
          <HostProvider>
            <PauseChild pause={first} />
            <PauseChild pause={second} />
            <PauseStateObserver />
          </HostProvider>
        </div>
      );
    }
    function PauseStateObserver() {
      const paused = useEdgeSwipePaused();
      return <span data-testid="inner-paused" data-paused={String(paused)} />;
    }

    const { rerender } = render(<Host first={false} second={false} />);
    expect(screen.getByTestId('host')).toHaveAttribute('data-paused', 'false');
    expect(screen.getByTestId('inner-paused')).toHaveAttribute('data-paused', 'false');

    rerender(<Host first second={false} />);
    expect(screen.getByTestId('host')).toHaveAttribute('data-paused', 'true');
    expect(screen.getByTestId('inner-paused')).toHaveAttribute('data-paused', 'true');

    rerender(<Host first second />);
    expect(screen.getByTestId('host')).toHaveAttribute('data-paused', 'true');

    rerender(<Host first={false} second />);
    expect(screen.getByTestId('host')).toHaveAttribute('data-paused', 'true');

    rerender(<Host first={false} second={false} />);
    expect(screen.getByTestId('host')).toHaveAttribute('data-paused', 'false');
    expect(screen.getByTestId('inner-paused')).toHaveAttribute('data-paused', 'false');
  });

  it('provides pause context through standalone EdgeSwipePauseProvider', () => {
    mockPlatform.ios = true;
    const onBack = jest.fn();
    function Inner() {
      useEdgeSwipePageBack(onBack);
      usePauseParentEdgeSwipe(true);
      return <div data-testid="paused-target" />;
    }
    render(
      <EdgeSwipePauseProvider>
        <div data-page-layer="/paused">
          <PageActiveContext.Provider value>
            <Inner />
          </PageActiveContext.Provider>
        </div>
      </EdgeSwipePauseProvider>
    );
    const target = screen.getByTestId('paused-target');
    fireEvent.touchStart(target, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
    fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(target, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    expect(onBack).not.toHaveBeenCalled();
  });
});

describe('useEdgeSwipePageBack preconditions', () => {
  beforeEach(() => {
    jest.mocked(isMobile).mockReturnValue(true);
    mockPlatform.ios = true;
    capturedBackHandlers.length = 0;
    lastRegisteredBackHandler = null;
  });

  afterEach(() => {
    _resetEdgeSwipeOwnershipForTest();
    jest.mocked(isMobile).mockReturnValue(false);
    mockPlatform.ios = false;
    capturedBackHandlers.length = 0;
    lastRegisteredBackHandler = null;
  });

  function renderPageBack({
    active = true,
    paused = false,
    beforeEdgeSwipe,
    onBack
  }: {
    active?: boolean;
    paused?: boolean;
    beforeEdgeSwipe: jest.Mock<boolean, []>;
    onBack: jest.Mock<void, [source?: 'edge_swipe']>;
  }) {
    function Inner() {
      useEdgeSwipePageBack(onBack, { beforeEdgeSwipe });
      usePauseParentEdgeSwipe(paused);
      return <div data-testid="page-back-target" />;
    }
    const build = (isActive: boolean) => (
      <EdgeSwipePauseProvider>
        <div data-page-layer="/page">
          <PageActiveContext.Provider value={isActive}>
            <Inner />
          </PageActiveContext.Provider>
        </div>
      </EdgeSwipePauseProvider>
    );
    const view = render(build(active));
    return {
      ...view,
      setActive: (nextActive: boolean) => view.rerender(build(nextActive))
    };
  }

  it('returns false before beforeEdgeSwipe when covered (PageActiveContext false)', () => {
    const beforeEdgeSwipe = jest.fn(() => true);
    const onBack = jest.fn();
    const { setActive } = renderPageBack({ active: true, beforeEdgeSwipe, onBack });
    const latest = lastRegisteredBackHandler!;
    setActive(false);

    expect(latest()).toBe(false);
    expect(latest('edge_swipe')).toBe(false);
    expect(beforeEdgeSwipe).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('returns false before beforeEdgeSwipe when parent edge swipe is paused', () => {
    const beforeEdgeSwipe = jest.fn(() => true);
    const onBack = jest.fn();
    renderPageBack({ active: true, paused: true, beforeEdgeSwipe, onBack });
    const latest = capturedBackHandlers[capturedBackHandlers.length - 1]!;

    expect(latest()).toBe(false);
    expect(latest('edge_swipe')).toBe(false);
    expect(beforeEdgeSwipe).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('returns false before beforeEdgeSwipe when wallet is locked', () => {
    const prevStatus = useWalletStore.getState().status;
    useWalletStore.setState({ status: WalletStatus.Locked });
    try {
      const beforeEdgeSwipe = jest.fn(() => true);
      const onBack = jest.fn();
      renderPageBack({ active: true, paused: false, beforeEdgeSwipe, onBack });
      const latest = capturedBackHandlers[capturedBackHandlers.length - 1]!;

      expect(latest()).toBe(false);
      expect(latest('edge_swipe')).toBe(false);
      expect(beforeEdgeSwipe).not.toHaveBeenCalled();
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      useWalletStore.setState({ status: prevStatus });
    }
  });

  it('consumes edge_swipe without invoking beforeEdgeSwipe or onBack while edgeSwipeOwnsGesture is true', () => {
    function SwipeOwner() {
      useEdgeSwipeBack(jest.fn());
      return <div data-testid="other-swipe-owner" />;
    }
    const { unmount: unmountOwner } = render(
      <div data-page-layer="/closing">
        <SwipeOwner />
      </div>
    );
    const owner = screen.getByTestId('other-swipe-owner');
    fireEvent.touchStart(owner, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
    fireEvent.touchMove(owner, { touches: [{ identifier: 1, clientX: 40, clientY: 100 }] });
    unmountOwner();

    const beforeEdgeSwipe = jest.fn(() => true);
    const onBack = jest.fn();
    renderPageBack({ active: true, paused: false, beforeEdgeSwipe, onBack });
    const latest = capturedBackHandlers[capturedBackHandlers.length - 1]!;

    expect(latest('edge_swipe')).toBe(true);
    expect(beforeEdgeSwipe).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('drops late iOS edge_swipe in back-handler dispatch after overlayHandlers while edgeSwipeOwnsGesture is true', async () => {
    const { initMobileBackHandler, registerMobileBackHandler } =
      jest.requireActual<typeof import('lib/mobile/back-handler')>('lib/mobile/back-handler');
    await initMobileBackHandler();

    let now = 1000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    const unregisters: Array<() => void> = [];
    try {
      function SwipeOwner() {
        useEdgeSwipeBack(jest.fn());
        return <div data-testid="dispatch-swipe-owner" />;
      }
      const { unmount } = render(
        <div data-page-layer="/closing">
          <SwipeOwner />
        </div>
      );
      const owner = screen.getByTestId('dispatch-swipe-owner');
      fireEvent.touchStart(owner, { touches: [{ identifier: 1, clientX: 5, clientY: 100 }] });
      fireEvent.touchMove(owner, { touches: [{ identifier: 1, clientX: 40, clientY: 100 }] });
      unmount();

      const calls: string[] = [];
      unregisters.push(
        registerMobileBackHandler(
          () => {
            calls.push('overlay');
            return false;
          },
          { tier: 'overlay' }
        ),
        registerMobileBackHandler(
          () => {
            calls.push('page');
            return true;
          },
          { tier: 'page' }
        ),
        registerMobileBackHandler(
          () => {
            calls.push('pageFallback');
            return true;
          },
          { tier: 'pageFallback' }
        ),
        registerMobileBackHandler(
          () => {
            calls.push('root');
            return true;
          },
          { tier: 'root' }
        )
      );

      // Late iOS edge_swipe within 500ms release grace checks overlays then stops before page/pageFallback/root.
      const backCall = jest.mocked(App.addListener).mock.calls.find(([ev]) => ev === 'backButton');
      const appBackButtonCallback = backCall?.[1] as (payload?: { canGoBack?: boolean; source?: string }) => void;
      appBackButtonCallback({ canGoBack: true, source: 'edge_swipe' });
      expect(calls).toEqual(['overlay']);

      // Non-edge_swipe back dispatches normally.
      calls.length = 0;
      appBackButtonCallback({ canGoBack: true });
      expect(calls).toEqual(['overlay', 'page']);

      // After grace window expires, edge_swipe dispatches normally.
      calls.length = 0;
      now += 600;
      appBackButtonCallback({ canGoBack: true, source: 'edge_swipe' });
      expect(calls).toEqual(['overlay', 'page']);
    } finally {
      unregisters.forEach(fn => fn());
      nowSpy.mockRestore();
    }
  });
});
