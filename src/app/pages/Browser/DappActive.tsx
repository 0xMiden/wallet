/**
 * Visual shell shown when a dApp session is foregrounded on /browser.
 *
 * After PR-3's `<DappBrowserProvider>` hoist, this component is purely
 * VISUAL — it doesn't own the webview lifecycle anymore. It just:
 *  - Renders the `<CapsuleBar>` (favicon + title + Minimize, Reload and ✕)
 *  - Renders the `<NativeWebViewSlot>` whose rect drives the provider's
 *    `setSlotRect` callback
 *  - Reads the active session and isLoading state from `useDappBrowser()`
 *
 * The actual `InAppBrowser.openWebView` lives in the provider, so
 * navigating to a different tab unmounts `<DappActive>` without closing
 * the webview — the bubble takes over.
 */

import React, { type FC, type Ref, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { InAppBrowser } from '@miden/dapp-browser';
import { PublicBurnerSubBar } from 'app/components/shield/PublicBurnerSubBar';
import { useDappBrowser, useHideForegroundDappWhileOpen } from 'app/providers/DappBrowserProvider';
import { createDappSession } from 'lib/dapp-browser';
import { getSnapshot } from 'lib/dapp-browser/snapshot-store';
import { useShieldTabState } from 'lib/miden/front/use-shield';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';

import { CapsuleBar } from './CapsuleBar';
import { DappActionsSheet } from './DappActionsSheet';
import { NativeWebViewSlot } from './NativeWebViewSlot';
import { ProgressBar } from './ProgressBar';

/** How often to re-check whether an ancestor slide-in has settled. */
const SETTLE_RETRY_MS = 50;

/**
 * How long to keep re-checking before measuring anyway.
 *
 * The ancestor that moves is the `MobilePageLayers` layer holding the tab panes,
 * which a slide page above it moves between `translateX(-24%)` and none on
 * `pageSlideEntrance`, a 340ms tween. 3s is an order of magnitude beyond that,
 * wide enough to absorb an animation whose start was deferred on a loaded device.
 *
 * A wall-clock deadline rather than a retry count: `update` has several callers,
 * and any of them landing on a skip would spend a counted attempt, so a burst
 * (a ResizeObserver run while the slot resizes) could exhaust a counter in a
 * fraction of the intended window.
 */
const SETTLE_TIMEOUT_MS = 3000;

interface DappActiveProps {
  /** Reaches the capsule's header, for the morph's companions. */
  capsuleRef?: Ref<HTMLElement>;
}

export const DappActive: FC<DappActiveProps> = ({ capsuleRef }) => {
  const { session, isLoading, close, open, park, setSlotRect, openSwitcher, sessionStates, reportPresentationLayout } =
    useDappBrowser();
  const { t } = useTranslation();
  const slotRef = useRef<HTMLDivElement>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [shieldDrawerOpen, setShieldDrawerOpen] = useState(false);
  const burnerShieldEnabled = useBurnerShieldEnabled();

  // PR-6: read this session's full state so we can surface error and
  // cold-load overlays.
  const sessionState = useMemo(
    () => (session ? sessionStates.find(s => s.session.id === session.id) : undefined),
    [session, sessionStates]
  );
  const hiddenHost = sessionState?.policyResolved === false || sessionState?.presentation === 'fullscreen';
  const surfaceRef = useRef<HTMLDivElement>(null);
  const { actions: shieldActions, state: shieldState } = useShieldTabState({ isSidePanel: false });
  const isPublicZone =
    burnerShieldEnabled && Boolean(session && shieldState.origin === session.origin && shieldState.zone === 'public');
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    surface.inert = hiddenHost;
    if (hiddenHost && surface.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, [hiddenHost]);
  const policyRevision = sessionState?.policyRevision;
  const policyResolved = sessionState?.policyResolved;
  const policyLifetime = sessionState?.policyLifetime;
  const sessionId = session?.id;
  const error = sessionState?.error ?? null;
  useUserVisibleError(error && !hiddenHost ? 'dappLoadFailed' : null, 'inline');
  const cachedSnapshot = session ? getSnapshot(session.id) : undefined;

  // Hardware back from `<DappActive>`: park (not close) so the session
  // stays alive as a bubble. The user can tap ✕ for a hard close. The
  // confirmation modal registers its back handler in the overlay tier, so it
  // takes precedence whenever it is shown.
  useMobileBackHandler(() => {
    void park();
    return true;
  }, [park]);

  // The capsule's "Reload" overflow action calls the plugin reload directly.
  // PR-6: id-aware so we reload the correct instance when multiple dApps
  // are open in parallel.
  const handleReload = useCallback(() => {
    if (!session) return;
    InAppBrowser.reload({ id: session.id }).catch(err => console.warn('[DappActive] reload failed:', err));
  }, [session]);

  // "Reopen" action from the WeChat-style actions sheet — a HARD restart
  // (distinct from soft Reload above). Closes the current session so the
  // native UIWindow + WebView tear down, then opens a brand-new session
  // at the same URL. Useful when a dApp is stuck in a broken state
  // that a simple reload can't fix.
  const handleReopen = useCallback(() => {
    if (!session) return;
    const url = session.url;
    void close(session.id).then(() => {
      open(createDappSession(url));
    });
  }, [session, close, open]);

  useHideForegroundDappWhileOpen(actionsOpen || (burnerShieldEnabled && shieldDrawerOpen));

  // Drive the provider's slotRect via a ResizeObserver on the slot div.
  //
  // CAREFUL: DappActive renders inside the `MobilePageLayers` layer that
  // holds the tab panes, and a slide page above that layer moves it between
  // `x: '-24%'` and `0` on `pageSlideEntrance` (framer-motion).
  // `getBoundingClientRect` returns coordinates that INCLUDE ancestor
  // transforms, so any measurement taken DURING that slide lands up to a
  // quarter of the screen left of the real resting position. (TabLayout's own
  // wrapper only fades, and `mobile-page-enter` belongs to FullScreenPage, a
  // layout `/browser` never uses.)
  //
  // If a measurement happens DURING the layer slide, the
  // `getBoundingClientRect` call returns mid-transition x coordinates.
  // That wrong rect then flows into `setSlotRect` → provider's restore
  // effect → `instance.setRect(wrong)` → WKWebView renders too far left.
  // Once the slide settles, another re-measure pushes the correct x, and the
  // webview jumps back.
  //
  // GUARD (moved inside `update` itself so EVERY path — immediate,
  // 200ms timer, 400ms timer, ResizeObserver — respects it): if any
  // ancestor currently has a non-identity translation, skip the
  // measurement. Measurements are suppressed until the transform
  // settles, at which point the next scheduled timer or RO fire
  // actually pushes the settled rect through. Delaying `slotRect`
  // for ~150ms is correct: during that window the React expand
  // overlay is still at its target size showing the snapshot, so
  // the user sees a continuous image until the webview takes over.
  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    const hasActiveAncestorTransform = (): boolean => {
      let current: HTMLElement | null = el.parentElement;
      while (current && current !== document.body) {
        const t = window.getComputedStyle(current).transform;
        if (t && t !== 'none') {
          // Transforms are reported as `matrix(a,b,c,d,tx,ty)` or
          // `matrix3d(...)`. We only care about the translation
          // component; a 1pt threshold absorbs float noise.
          const m = t.match(/matrix(?:3d)?\(([^)]+)\)/);
          if (m?.[1]) {
            const parts = m[1].split(',').map(s => parseFloat(s.trim()));
            // matrix(a,b,c,d,tx,ty) → tx=idx4, ty=idx5
            // matrix3d(...) → tx=idx12, ty=idx13
            const tx = parts.length > 6 ? parts[12] : parts[4];
            const ty = parts.length > 6 ? parts[13] : parts[5];
            if (Math.abs(tx ?? 0) > 1 || Math.abs(ty ?? 0) > 1) return true;
          }
        }
        current = current.parentElement;
      }
      return false;
    };
    let settleDeadline: number | null = null;
    let settleTimer: number | undefined;
    const clearSettleRetry = () => {
      if (settleTimer === undefined) return;
      window.clearTimeout(settleTimer);
      settleTimer = undefined;
    };
    // At most one retry may be in flight. `update` has five callers (the
    // immediate measurement, three fixed timers, the ResizeObserver), and each
    // of them can land on a skip while a retry is already pending — scheduling
    // per skip would leave every earlier handle untracked, so cleanup could
    // only cancel the last one and the rest would fire after unmount and push
    // a rect for a screen that is gone, racing the unmount that clears it.
    // (Worse than stale: the node is detached by then, so the ancestor walk
    // finds no transform and the rect pushed would be an all-zero one.)
    const scheduleSettleRetry = () => {
      clearSettleRetry();
      settleTimer = window.setTimeout(() => {
        settleTimer = undefined;
        update();
      }, SETTLE_RETRY_MS);
    };
    const update = () => {
      if (hasActiveAncestorTransform()) {
        // Skipping alone is not enough: nothing is guaranteed to come back.
        // A ResizeObserver does not fire on transform changes (the observed
        // box does not change size while something slides), so once the fixed
        // timers below have been spent the only remaining trigger is a real
        // resize, which never arrives. And a reveal starts from the covered
        // offset, already applied as an inline style at commit and animated
        // only from a later frame, so a slot that mounts as its layer is
        // revealed holds the -24% offset from the moment it mounts, before the
        // animation has begun. Stall the main thread right after commit and
        // all three fixed timers drain against that un-started offset.
        //
        // When that happens every measurement is skipped, `slotRect` stays
        // null for the lifetime of the screen, and the provider never calls
        // setRect/setVisible: the dApp is foreground in state and invisible on
        // screen. It cannot even be recovered by leaving the tab, because the
        // auto-park that would recycle it is itself gated on a rect having been
        // reported. So keep asking until it settles.
        const now = Date.now();
        if (settleDeadline === null) settleDeadline = now + SETTLE_TIMEOUT_MS;
        if (now < settleDeadline) {
          scheduleSettleRetry();
          return;
        }
        // Out of patience, so fall through and measure anyway. A rect that is
        // ~32pt off is strictly better than none: it makes the dApp visible,
        // and it re-arms the auto-park escape hatch above. Giving up here
        // instead would land in exactly the permanent-null state this guard
        // exists to prevent — reachable by backgrounding the app mid-slide,
        // where the animation stops advancing while timers keep firing. A
        // later measurement corrects the position.
      }
      // Either settled, or the deadline passed. Both end the current window.
      settleDeadline = null;
      clearSettleRetry();
      const r = el.getBoundingClientRect();
      const rect = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      };
      setSlotRect(rect);
      if (sessionId && policyResolved && policyLifetime && policyRevision !== undefined) {
        reportPresentationLayout?.(sessionId, policyLifetime, policyRevision, rect);
      }
    };
    update();
    // Extra timers beyond the transform's expected ~150ms duration,
    // so at least one measurement lands AFTER the transform settles
    // even if the RO didn't fire on the transition's final frame.
    const t1 = window.setTimeout(update, 200);
    const t2 = window.setTimeout(update, 400);
    const t3 = window.setTimeout(update, 700);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      clearSettleRetry();
      ro.disconnect();
    };
  }, [setSlotRect, sessionId, policyRevision, policyResolved, policyLifetime, reportPresentationLayout]);

  // Clear slot rect on unmount so the provider knows the visual surface
  // is gone (e.g. user navigated to another tab while parked).
  useEffect(
    () => () => {
      setSlotRect(null);
    },
    [setSlotRect]
  );

  if (!session) return null;

  return (
    <div
      ref={surfaceRef}
      // Above the launcher BrowserScreen draws behind a moving page.
      className="relative z-[1] flex h-full flex-col"
      data-testid="dapp-active"
      aria-hidden={hiddenHost || undefined}
      style={hiddenHost ? { position: 'absolute', inset: 0, visibility: 'hidden', pointerEvents: 'none' } : undefined}
    >
      {burnerShieldEnabled ? (
        <div ref={capsuleRef as React.Ref<HTMLDivElement>} className="shrink-0">
          <CapsuleBar
            session={session}
            onClose={() => void close()}
            onReload={handleReload}
            onMinimize={() => void park()}
            // PR-5: card switcher access from the capsule.
            onOpenSwitcher={openSwitcher}
            tabsCount={sessionStates.length}
            onOpenActions={() => setActionsOpen(true)}
          />
          <PublicBurnerSubBar session={session} onDrawerOpenChange={setShieldDrawerOpen} />
        </div>
      ) : (
        <CapsuleBar
          ref={capsuleRef}
          session={session}
          onClose={() => void close()}
          onReload={handleReload}
          onMinimize={() => void park()}
          // PR-5: card switcher access from the capsule.
          onOpenSwitcher={openSwitcher}
          tabsCount={sessionStates.length}
          onOpenActions={() => setActionsOpen(true)}
        />
      )}

      <DappActionsSheet
        session={session}
        open={actionsOpen}
        onOpenChange={setActionsOpen}
        onReopen={handleReopen}
        shieldActive={isPublicZone}
        onToggleShield={
          burnerShieldEnabled
            ? () => {
                if (isPublicZone) {
                  void shieldActions
                    .disconnectTab(session.origin)
                    .catch(err => console.warn('[shield] disconnectTab failed', err));
                } else {
                  void shieldActions
                    .connectTab(session.origin)
                    .catch(err => console.warn('[shield] connectTab failed', err));
                }
              }
            : undefined
        }
      />

      {/* No spacer needed — the CapsuleBar above renders in flow (it is
          not position:fixed), so the slot below starts right under it. */}
      <ProgressBar loading={isLoading} />

      {/* The slot's bounding rect drives `updateDimensions`. Uses
          flex-1 so it naturally fills the space between the capsule
          and the footer spacer below — no `calc(100vh - ...)` math
          (which was off by ~77pt due to nested safe-area padding
          and caused the native webview to overlap the footer, eating
          HOME/ACTIVITY/BROWSER taps).

          PR-6: while isLoading is true (either a first open or a cold-
          bubble restore), we overlay the cached snapshot behind the
          native webview. Keyed to isLoading so it fades out once the
          real content loads underneath. */}
      <div className="relative flex-1 min-h-0">
        <NativeWebViewSlot ref={slotRef} style={{ position: 'absolute', inset: 0 }} />
        {isLoading && cachedSnapshot && (
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              backgroundImage: `url("${cachedSnapshot}")`,
              backgroundSize: 'cover',
              backgroundPosition: 'top center',
              opacity: isLoading ? 1 : 0,
              transition: 'opacity 0.3s ease-out'
            }}
            aria-hidden="true"
          />
        )}
        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-surface-solid px-6 text-center">
            <div className="mb-2 text-lg font-semibold text-ink">{t('dappLoadFailed')}</div>
            <div className="mb-6 text-sm text-muted">{t('dappLoadFailedHint')}</div>
            <button
              type="button"
              onClick={handleReload}
              className="rounded-full bg-primary-500 px-6 py-3 text-sm font-semibold text-pure-white"
            >
              {t('retry')}
            </button>
          </div>
        )}
      </div>

      {/* No footer spacer — the slot (flex-1 above) deliberately
          extends to the bottom of contentRef so the WKWebView visually
          covers the area behind the wallet's floating bottom navbar.
          The dApp UIWindow uses MidenDappPassthroughWindow with a
          bottomPassthrough strip (set in DappBrowserProvider as
          NAVBAR_PASSTHROUGH) that returns nil from hitTest for taps
          in the navbar region, so the navbar stays clickable while
          dApp content can scroll behind it like a native iOS app. */}
    </div>
  );
};
