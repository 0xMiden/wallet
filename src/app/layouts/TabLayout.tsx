import React, {
  FC,
  forwardRef,
  ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react';

import classNames from 'clsx';
import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useAppEnv } from 'app/env';
import { useFeatureDiscovery } from 'app/hooks/useFeatureDiscovery';
import { useHasUnreadActivity } from 'app/hooks/useHasUnreadActivity';
import { Icon, IconName } from 'app/icons/v2';
import { useHomeBeneath } from 'app/layouts/home-beneath';
import HomePanes from 'app/layouts/HomePanes';
import {
  PageActiveContext,
  TabActiveContext,
  usePageActive,
  usePageOnScreen,
  usePageRevealedByLayer
} from 'app/layouts/page-active';
import { announceFooterMounted } from 'app/pages/Browser/peek-footer';
import { QuickActions } from 'app/templates/QuickActions';
import { BottomNav, BottomNavItem, SegmentedActionBar } from 'components/ui';
import { pagerMotion, playKeyframes, usePreset, useTabBarMotion } from 'lib/animation';
import { useHasUnreadBadges } from 'lib/badges/useWalletBadges';
import { isSwapEnabled } from 'lib/feature-flags';
import { hapticSelection } from 'lib/mobile/haptics';
import { boostRefreshRate } from 'lib/mobile/high-refresh-rate';
import { isReturningFromWebview } from 'lib/mobile/webview-state';
import { isDesktop, isIOS, isMobile } from 'lib/platform';
import { PropsWithChildren } from 'lib/props-with-children';
import { beginInteraction } from 'lib/ui/interaction-priority';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';

/**
 * Layout for tab-based pages (Home, Perps, Predictions, Explore, Profile).
 * Provides a persistent footer and animated content area.
 *
 * The top action bar is mounted when the route is in the "home"
 * tab group (/, /send, /receive, /earn, /swap) so it stays visible across
 * Overview <-> Send <-> Receive <-> Earn <-> Swap transitions. Other tabs
 * (Activity, Explore, Me) hide it, while Markets (Spot, Perps, Predictions)
 * opens from the topbar button as a pushed screen.
 *
 * Me is the personal tab destination. It embeds the settings groups, whose rows
 * keep the FullScreenPage drill-in used by every settings page (see PageRouter).
 */
const TAB_ROUTES: Record<string, string> = {
  home: '/',
  activity: '/history',
  explore: '/browser',
  me: '/me'
};

const ACTION_ROUTES: Record<string, string> = {
  overview: '/',
  send: '/send',
  receive: '/receive',
  earn: '/earn',
  swap: '/swap'
};

const HOME_GROUP_ROUTES = new Set(['/', '/send', '/receive', '/earn', '/swap']);

interface TabPaneProps extends PropsWithChildren {
  id: string;
  active: boolean;
}

// One tab's content. An inactive pane keeps its layout but is not painted,
// not focusable and not read by assistive tech.
const TabPane: FC<TabPaneProps> = ({ id, active, children }) => {
  const layerActive = usePageActive();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.toggleAttribute('inert', !active);
  }, [active]);
  return (
    <div
      ref={ref}
      // flex column so children (AllHistory, Browser) that use
      // `flex-1 min-h-0 overflow-y-auto` for their scroll region can
      // actually claim the remaining height.
      className="absolute inset-0 overflow-hidden flex flex-col"
      data-tab-pane={id}
      aria-hidden={!active || undefined}
      style={{ visibility: active ? 'visible' : 'hidden' }}
    >
      <TabActiveContext.Provider value={active}>
        <PageActiveContext.Provider value={active && layerActive}>{children}</PageActiveContext.Provider>
      </TabActiveContext.Provider>
    </div>
  );
};

function activeTabFromPath(pathname: string): string {
  const segment = pathname.split('/')[1] ?? '';
  if (segment === 'history') return 'activity';
  if (segment === 'browser') return 'explore';
  if (pathname === '/me') return 'me';
  return 'home';
}

function activeActionFromPath(pathname: string): string {
  if (pathname === '/send') return 'send';
  if (pathname === '/receive') return 'receive';
  if (pathname === '/earn') return 'earn';
  if (pathname === '/swap') return 'swap';
  return 'overview';
}

const CONDENSE_SCROLL_PX = 32;
const EXPAND_SCROLL_PX = 24;
const NEAR_SCROLL_TOP_PX = 8;

export interface FloatingNavBarHandle {
  handleScroll: (event: React.UIEvent<HTMLDivElement>) => void;
  handleTouchStart: (event: React.TouchEvent<HTMLDivElement>) => void;
}

interface FloatingNavBarProps {
  items: BottomNavItem[];
  activeId: string;
  pathname: string;
  onChange: (id: string) => void;
}

// Keep scroll-driven renders in the footer so the Home pages and their action bar never remeasure on a scroll.
const FloatingNavBar = forwardRef<FloatingNavBarHandle, FloatingNavBarProps>(
  ({ items, activeId, pathname, onChange }, ref) => {
    const [condensed, setCondensed] = useState(false);
    const scroll = useRef<{ target: HTMLElement; edge: number; condensed: boolean } | null>(null);
    const touchStart = useRef<{ target: HTMLElement; top: number } | null>(null);
    const reset = useCallback(() => {
      scroll.current = null;
      touchStart.current = null;
      setCondensed(false);
    }, []);
    useLayoutEffect(reset, [pathname, reset]);

    useImperativeHandle(ref, () => ({
      handleTouchStart: ({ target, currentTarget }) => {
        touchStart.current = null;
        if (!(target instanceof Element) || document.body.hasAttribute('data-hide-navbar')) return;
        const pane = target.closest('[data-tab-pane]');
        if (pane?.getAttribute('data-tab-pane') !== activeId) return;

        for (let node: Element | null = target; node && node !== currentTarget; node = node.parentElement) {
          if (
            node instanceof HTMLElement &&
            node.scrollHeight > node.clientHeight &&
            /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)
          ) {
            touchStart.current = { target: node, top: node.scrollTop };
            break;
          }
        }
      },
      handleScroll: event => {
        const { target, currentTarget } = event;
        if (
          !(target instanceof HTMLElement) ||
          !currentTarget.contains(target) ||
          target.closest('[data-tab-pane]')?.getAttribute('data-tab-pane') !== activeId ||
          document.body.hasAttribute('data-hide-navbar')
        ) {
          return;
        }

        if (
          scroll.current?.target !== target &&
          target.scrollWidth > target.clientWidth &&
          target.scrollHeight <= target.clientHeight + 2
        ) {
          return;
        }
        const max = target.scrollHeight - target.clientHeight;
        if (max <= 0 && scroll.current?.target !== target) return;
        const top = Math.max(0, Math.min(max, target.scrollTop));
        const start = touchStart.current;
        touchStart.current = null;
        const wasCondensed = scroll.current?.condensed ?? false;
        if (scroll.current?.target !== target) {
          // WebKit can deliver the first scroll event after a short pane reaches its end.
          const edge = start?.target === target ? Math.max(0, Math.min(max, start.top)) : top;
          scroll.current = { target, edge, condensed: false };
        }

        // Measure from the directional extreme so small reversals neither toggle the bar nor hide real travel.
        const track = scroll.current;
        track.edge = track.condensed ? Math.max(track.edge, top) : Math.min(track.edge, top);
        const next =
          top > NEAR_SCROLL_TOP_PX &&
          (track.condensed ? track.edge - top < EXPAND_SCROLL_PX : top - track.edge >= CONDENSE_SCROLL_PX);
        if (next !== track.condensed) {
          track.condensed = next;
          track.edge = top;
        }
        if (next !== wasCondensed) setCondensed(next);
      }
    }));

    const presentation = condensed ? 'condensed' : 'expanded';
    const mobile = isMobile();
    return (
      <div
        data-navbar-presentation={mobile ? presentation : undefined}
        className={classNames(
          'pointer-events-none flex-1 min-w-0 flex justify-center gap-2',
          'px-4 max-[359px]:gap-1.5 max-[359px]:px-2',
          !isIOS() && 'pb-2',
          mobile ? 'items-end' : 'items-center'
        )}
      >
        <BottomNav
          items={items}
          activeId={activeId}
          presentation={mobile ? presentation : undefined}
          onChange={id => {
            reset();
            onChange(id);
          }}
          className="pointer-events-auto"
          shared
        />
        <QuickActions condensed={mobile && condensed} className="pointer-events-auto" />
      </div>
    );
  }
);

const TabLayout: FC<PropsWithChildren> = ({ children }) => {
  const { t } = useTranslation();
  const { fullPage, sidePanel } = useAppEnv();
  const location = useLocation();
  const homeBeneath = useHomeBeneath();
  const wasHomeBeneathRef = useRef(homeBeneath);
  const actionBarInstant = homeBeneath || wasHomeBeneathRef.current;
  useEffect(() => {
    wasHomeBeneathRef.current = homeBeneath;
  }, [homeBeneath]);
  const layerActive = usePageActive();
  // A page over this layer is being swiped down to Home, so Home is what it uncovers.
  const pathname = homeBeneath && !layerActive ? '/' : location.pathname;
  const hasUnreadActivity = useHasUnreadActivity();
  const hasUnreadBadges = useHasUnreadBadges();
  // Content of each tab that has been shown. The active tab's entry is
  // refreshed on every render; the others keep their last content mounted.
  const panesRef = useRef<Partial<Record<string, ReactNode>>>({});

  // The BottomNav hides while the soft keyboard is up, but that hold is taken by the native keyboard
  // listener (lib/mobile/keyboard-inset), in the same task as the inset, not here a render later.

  const navBar = useRef<FloatingNavBarHandle>(null);

  // The `fade` preset plays once, when the layout mounts. A tab change moves only the pane it shows (below).
  const reduce = useReducedMotion();
  const fade = usePreset('fade');
  const tabBarMotionTokens = useTabBarMotion();
  const revealedByLayer = usePageRevealedByLayer();
  const appear = !reduce && !isReturningFromWebview() && !revealedByLayer;
  const initial = appear ? (fade.initial ?? false) : false;

  const activeTab = activeTabFromPath(pathname);

  const tabs: BottomNavItem[] = [
    {
      id: 'home',
      label: t('home'),
      icon: <Icon name={IconName.Home} className="w-6 h-6" fill="currentColor" />
    },
    {
      id: 'explore',
      label: t('explore'),
      icon: <Icon name={IconName.Explore} className="w-6 h-6" />
    },
    {
      id: 'activity',
      label: t('activity'),
      icon: <Icon name={IconName.Activity} className="w-6 h-6" />,
      unread: hasUnreadActivity ? { label: t('activityUnread') } : undefined
    },
    {
      id: 'me',
      label: t('profile'),
      icon: <Icon name={IconName.UserFill} className="w-6 h-6" fill="currentColor" />,
      unread: hasUnreadBadges ? { label: t('activityUnread') } : undefined
    }
  ];

  // Each action's icon is its action colour, the same token its flow's accent aliases (main.css).
  const swapEnabled = isSwapEnabled();
  const actionItems = [
    {
      id: 'overview',
      label: t('home'),
      icon: <Icon name={IconName.Wallet} className="w-5 h-5 text-action-overview" />
    },
    {
      id: 'send',
      label: t('send'),
      icon: <Icon name={IconName.Send} className="w-5 h-5 text-action-send" />
    },
    {
      id: 'receive',
      label: t('receive'),
      icon: <Icon name={IconName.Receive} className="w-5 h-5 text-action-receive" />
    },
    {
      id: 'earn',
      label: t('earn'),
      icon: <Icon name={IconName.Earn} className="w-5 h-5 text-action-earn" />
    },
    // Only the Swap segment is feature-gated (isSwapEnabled); Earn ships unconditionally.
    ...(swapEnabled
      ? [
          {
            id: 'swap',
            label: t('swap'),
            icon: <Icon name={IconName.Convert} className="w-5 h-5 text-action-swap" />
          }
        ]
      : [])
  ];

  const activeAction = homeBeneath ? 'overview' : activeActionFromPath(pathname);
  const showActionBar = HOME_GROUP_ROUTES.has(pathname);
  const onScreen = usePageOnScreen();
  // A tab change moves the old pane out and the new one in together, toward the side of the tab tapped. Under a slide
  // page the change happens out of sight, and that page's own motion reveals it.
  const contentRef = useRef<HTMLDivElement>(null);
  const shownTabRef = useRef(activeTab);
  const waitingRef = useRef<{ frame: number; leaving: HTMLElement; entering: HTMLElement } | null>(null);
  const tabOrder = tabs.map(tab => tab.id);
  const side = Math.sign(tabOrder.indexOf(activeTab) - tabOrder.indexOf(shownTabRef.current));
  useLayoutEffect(() => {
    const left = shownTabRef.current;
    shownTabRef.current = activeTab;
    if (left === activeTab) return;
    const paneOf = (id: string) => contentRef.current?.querySelector<HTMLElement>(`:scope > [data-tab-pane="${id}"]`);
    let leaving = paneOf(left);
    const entering = paneOf(activeTab);
    if (!leaving || !entering) return undefined;
    const rest = { opacity: null, transform: null };
    const place = () => {
      playKeyframes(leaving!, null, 0, rest);
      playKeyframes(entering, null, 0, rest);
      leaving!.style.visibility = 'hidden';
    };
    // A tap before the last change started to move: that change's old page is still the one drawn.
    const waiting = waitingRef.current;
    waitingRef.current = null;
    if (waiting) {
      cancelAnimationFrame(waiting.frame);
      if (waiting.leaving !== entering && waiting.leaving !== leaving) {
        // Keep the originally visible pane as `leaving` so A -> B -> C does not flash blank while B is at opacity 0.
        leaving.style.visibility = 'hidden';
        playKeyframes(leaving, null, 0, rest);
        leaving = waiting.leaving;
      }
    }
    const still = reduce || !onScreen || isReturningFromWebview() || typeof entering.animate !== 'function';
    if (still || waiting?.leaving === entering) {
      place();
      return undefined;
    }
    // Background work waits for the move, so it takes no frame from it.
    const endHold = beginInteraction();
    const holdTimer = setTimeout(endHold, pagerMotion.tabHoldMs);
    boostRefreshRate(pagerMotion.tabHoldMs);

    // A tap during a change starts each pane from where it is drawn.
    const drawn = (pane: HTMLElement) => {
      const { opacity, transform } = getComputedStyle(pane);
      return { opacity: Number(opacity || 1), transform: transform || 'none' };
    };
    const easing = pagerMotion.tabEasing;
    const enterFrom = drawn(entering);
    if (enterFrom.opacity === 1) {
      enterFrom.opacity = 0;
      enterFrom.transform = `translateX(${side * pagerMotion.tabNudgePx}px)`;
    }
    const exitFrom = drawn(leaving);

    // Drawing a page that was hidden can take several frames, which would use up the move before it is seen. So the
    // new page is first drawn clear, over the old one as it stands, and both move from the frame after that.
    const leavingPane = leaving;
    leavingPane.style.visibility = 'visible';
    playKeyframes(leavingPane, null, 0, exitFrom);
    playKeyframes(entering, null, 0, enterFrom);
    const move = () => {
      waitingRef.current = null;
      const away = `translateX(${-side * pagerMotion.tabNudgePx}px)`;
      const exit = playKeyframes(
        leavingPane,
        [
          { ...exitFrom, easing },
          { opacity: 0, transform: away }
        ],
        pagerMotion.tabExitMs,
        rest
      );
      const hide = () => {
        // A change back to this pane cancels its exit, and the render has shown it again.
        if (leavingPane.hasAttribute('inert')) leavingPane.style.visibility = 'hidden';
      };
      if (exit) {
        exit.onfinish = hide;
        exit.oncancel = hide;
      } else hide();
      const duration = pagerMotion.tabEnterHoldMs + pagerMotion.tabEnterMs;
      playKeyframes(
        entering,
        [
          enterFrom,
          { ...enterFrom, offset: pagerMotion.tabEnterHoldMs / duration, easing },
          { opacity: 1, transform: 'none' }
        ],
        duration,
        rest
      );
    };
    const next = { frame: 0, leaving: leavingPane, entering };
    waitingRef.current = next;
    next.frame = requestAnimationFrame(() => {
      next.frame = requestAnimationFrame(move);
    });
    return () => {
      clearTimeout(holdTimer);
      endHold();
    };
  }, [activeTab, onScreen, reduce, side]);
  useEffect(() => {
    if (onScreen) return;
    const waiting = waitingRef.current;
    if (!waiting) return;
    cancelAnimationFrame(waiting.frame);
    waitingRef.current = null;
    const rest = { opacity: null, transform: null };
    playKeyframes(waiting.entering, null, 0, rest);
    playKeyframes(waiting.leaving, null, 0, rest);
    if (waiting.leaving.hasAttribute('inert')) waiting.leaving.style.visibility = 'hidden';
  }, [onScreen]);
  useEffect(
    () => () => {
      const waiting = waitingRef.current;
      if (!waiting) return;
      cancelAnimationFrame(waiting.frame);
      waitingRef.current = null;
      const rest = { opacity: null, transform: null };
      playKeyframes(waiting.entering, null, 0, rest);
      playKeyframes(waiting.leaving, null, 0, rest);
      if (waiting.leaving.hasAttribute('inert')) waiting.leaving.style.visibility = 'hidden';
    },
    []
  );
  const navDiscovery = useFeatureDiscovery<HTMLDivElement>('bottom_nav', onScreen);
  const actionDiscovery = useFeatureDiscovery<HTMLDivElement>(
    'home_actions',
    onScreen && showActionBar,
    swapEnabled ? undefined : 'swap'
  );

  // Mobile, Home only: the body paints the status-bar safe area above the
  // app, so the action bar's band is drawn up there by a fixed pseudo-element
  // on body (main.css), keyed off this attribute — the panes clip their
  // overflow, so nothing inside the layout can reach that strip. A slide page
  // keeps this layer mounted underneath with its own frozen location, so the
  // band also waits for the layer to be fully on screen: off as a push starts
  // covering it, back once a pop's slide page has finished sliding off. A layout effect, so the
  // strip is right in the very frame that changes it.
  useLayoutEffect(() => {
    if (!isMobile()) return;
    document.body.toggleAttribute('data-home-band', showActionBar && onScreen);
    return () => document.body.removeAttribute('data-home-band');
  }, [showActionBar, onScreen]);

  // The dApp peek tray can subscribe to the footer's top edge before this layout mounts, and no
  // resize marks the footer's arrival, so tell it the footer is now in the DOM.
  useEffect(() => {
    announceFooterMounted();
  }, []);

  // Fires for re-taps on the active tab too (BottomNav forwards them), so a
  // Home tap from /send, /receive, etc. returns to Overview; a tap on the
  // route we're already on stays a silent no-op.
  const handleTabChange = (id: string) => {
    const to = TAB_ROUTES[id];
    if (to && to !== pathname) {
      hapticSelection();
      navDiscovery.select(id === 'home' ? 'overview' : id);
      navigate(to, HistoryAction.Push, 'bottom_nav');
    }
  };

  // SegmentedActionBar already no-ops re-taps on the active segment and
  // fires the selection haptic itself.
  const handleActionChange = (id: string) => {
    const to = ACTION_ROUTES[id];
    if (to && to !== pathname) {
      actionDiscovery.select(id);
      navigate(to, HistoryAction.Push, 'home_actions');
    }
  };

  const handleMarketsOpen = () => {
    hapticSelection();
    actionDiscovery.select('markets');
    navigate('/markets', HistoryAction.Push, 'home_actions');
  };

  // Platform-specific sizing:
  // - Mobile: inherit the canvas, with gesture clearance reserved by controls.
  // - Desktop: Responsive with max-width for comfortable reading
  // - Extension: Fixed sizes for popup/fullpage modes
  const containerStyles = isMobile()
    ? { height: '100%', width: '100%' }
    : isDesktop()
      ? { height: '100%', width: '100%', maxWidth: '600px' }
      : sidePanel
        ? { height: '100%', width: '100%' }
        : fullPage
          ? { height: '640px', width: '600px' }
          : // Popup: fill the body's fixed 600px from the router's container
            // rather than hard-coding it.
            { height: '100%', width: '360px' };

  // The action bar lives inside the Home pane. A tab change swaps whole
  // panes in one frame, so the bar can never shift the content below it.
  // The Home pane holds the stacked Home pages for every home-group route.
  panesRef.current[activeTab] = showActionBar ? (
    <>
      <div
        ref={actionDiscovery.ref}
        // The mobile band continues up through the status bar (see data-home-band above).
        className={classNames('shrink-0 relative z-10 pb-2', isMobile() && 'bg-action-bar')}
        data-home-actions="true"
      >
        <div className="flex h-14 items-center gap-1.5 px-4 max-[359px]:gap-1 max-[359px]:px-2 min-[390px]:gap-2">
          <SegmentedActionBar
            items={actionItems}
            activeId={activeAction}
            onChange={handleActionChange}
            instant={actionBarInstant}
            className="min-w-0 flex-1 px-0"
          />
          <motion.button
            type="button"
            data-testid="topbar-markets-button"
            aria-label={t('markets')}
            onClick={handleMarketsOpen}
            {...tabBarMotionTokens.press}
            className={classNames(
              'relative flex size-11 shrink-0 items-center justify-center rounded-full',
              'bg-fill text-ink ring-1 ring-inset ring-ink/[0.06] dark:ring-pure-white/[0.08]',
              'transition-colors hover:bg-fill-pressed',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/30'
            )}
          >
            <Icon name={IconName.Markets} size="md" />
          </motion.button>
        </div>
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <HomePanes />
      </div>
    </>
  ) : (
    children
  );
  // Each pane stays mounted after its first visit, like a native tab controller, so a tab change is
  // one visibility swap and each tab keeps its scroll position and state. Panes render in visit
  // order: a tab only ever joins the end, so no pane moves and no list of tab ids can fall behind.
  const panes = Object.keys(panesRef.current);

  return (
    <div
      // main.css declares the tab bar's room for flow footers on this root, so only a page inside the layout
      // that draws the bar reserves it; a slide page beside a covered tab layer does not (#1109).
      data-tab-layout="floating"
      // Mobile clips horizontally only (`clip` keeps overflow-y visible) so
      // the BottomNav shadow can fade into the safe-area floor below its controls;
      // fixed-size extension/desktop frames keep
      // full overflow-hidden.
      className={classNames(
        'relative m-auto bg-app-bg flex flex-col',
        isMobile() ? 'overflow-x-clip' : 'overflow-hidden'
      )}
      style={containerStyles}
      onTouchStartCapture={isMobile() && onScreen ? event => navBar.current?.handleTouchStart(event) : undefined}
      onScrollCapture={isMobile() && onScreen ? event => navBar.current?.handleScroll(event) : undefined}
    >
      {/* Every visited tab keeps its pane mounted under the same key, so a tab
          change is one visibility swap with no remount. */}
      <motion.div
        ref={contentRef}
        className="flex-1 min-h-0 relative"
        initial={initial}
        animate={fade.animate}
        transition={fade.transition}
      >
        {panes.map(id => (
          <TabPane key={id} id={id} active={id === activeTab}>
            {panesRef.current[id]}
          </TabPane>
        ))}
      </motion.div>

      {/* Bottom nav — overlays content as a floating pill on every platform.
          The data attribute lets the dApp peek tray read the footer's top
          edge, which stays stable as the pill condenses.
          Forced `display:flex !important` + `z-[60]` guard against legacy
          CSS or stale compiled bundles that try to hide `[data-tabbar-footer]`
          or stack a higher z-index over it. */}
      <div
        className="absolute bottom-0 left-0 right-0 z-60 pointer-events-none"
        ref={navDiscovery.ref}
        data-tabbar-footer="true"
        style={{ display: 'flex' }}
      >
        <FloatingNavBar ref={navBar} items={tabs} activeId={activeTab} pathname={pathname} onChange={handleTabChange} />
      </div>
    </div>
  );
};

export default TabLayout;
