/**
 * Top-of-screen capsule chrome shown while a dApp is foregrounded.
 *
 * Layout: a 56px content row with favicon, title, origin, action buttons.
 *
 * Total height: 57px (incl. bottom hairline). Rendered IN FLOW at the
 * top of DappActive's column — the body's safe-area-inset-top padding
 * (public/mobile.html) keeps it below the notch.
 *
 * Background: matches the existing Footer style — translucent white with
 * a heavy backdrop blur — so the dApp content peeks through subtly.
 *
 * Action buttons in the content row (right-aligned):
 *   [Switch dApps badge?]  [Minimize?]  [Reload]  [Close]
 *
 * NOTE: this row uses ONLY top-level buttons. There used to be a `⋯`
 * dropdown that wrapped Reload, but the dropdown rendered into the
 * vertical strip immediately below the capsule — i.e. directly into
 * native-WKWebView territory — and the WKWebView paints over it, so
 * the menu was completely invisible to the user. Reload became
 * unreachable. The fix is to lift Reload up into a first-class capsule
 * button so the user can tap it without opening anything.
 */

import React, { forwardRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import {
  type DappSession,
  getDappDisplayName,
  getDappHostname,
  getFallbackColor,
  getFallbackLetter,
  getFaviconUrl
} from 'lib/dapp-browser';
import { prepareMorph } from 'lib/dapp-browser/morph-boost';
import { hapticLight } from 'lib/mobile/haptics';

interface CapsuleBarProps {
  session: DappSession;
  onClose: () => void;
  onReload: () => void;
  /** Parks the dApp as a bubble; the Minimize button renders only when provided. */
  onMinimize?: () => void;
  /**
   * PR-5: when there is more than one open dApp, this opens the card
   * switcher. The capsule shows a small tabs button with the count badge
   * between favicon and ⋯ menu when this is provided AND tabsCount > 1.
   */
  onOpenSwitcher?: () => void;
  /** Total number of open dApp sessions (foreground + parked). */
  tabsCount?: number;
  /**
   * Opens the WeChat-style actions sheet (copy link / add to My Dapps /
   * reopen). Rendered as the rightmost capsule button when provided.
   */
  onOpenActions?: () => void;
}

// The ref reaches the header, which the morph's companions fade and lift (`morph-companions`).
export const CapsuleBar = forwardRef<HTMLElement, CapsuleBarProps>(function CapsuleBar(
  { session, onClose, onReload, onMinimize, onOpenSwitcher, tabsCount = 1, onOpenActions },
  ref
) {
  const { t } = useTranslation();
  const [brokenFavicon, setBrokenFavicon] = useState<string | null>(null);

  const handleClose = () => {
    hapticLight();
    onClose();
  };

  const handleReload = () => {
    hapticLight();
    onReload();
  };

  const fallbackColor = getFallbackColor(session.origin);
  const fallbackLetter = getFallbackLetter(session.origin);
  const faviconUrl = session.favicon ?? getFaviconUrl(session.origin);
  const faviconBroken = Boolean(faviconUrl) && brokenFavicon === faviconUrl;

  // Prefer a hostname-only presentation so the tabs badge, minimize,
  // reload, and close buttons fit without truncating the URL. When
  // the session has a real page title (captured from the <title> tag
  // after load) we show it; otherwise fall back to the hostname with
  // `www.` stripped. We hide the secondary hostname line when it
  // would just repeat the title — that happened constantly because
  // many dApps set <title> to the bare hostname, so the capsule
  // showed e.g. "miden.xyz / miden.xyz" stacked.
  const hostname = getDappHostname(session.url);
  const displayTitle = getDappDisplayName(session);
  const showHostnameRow = displayTitle !== hostname;

  return (
    <header
      ref={ref}
      // In-flow (NOT position:fixed) so the body's env(safe-area-inset-top)
      // padding from mobile.html pushes it below the notch. A fixed header's
      // containing block is the viewport — body padding never offsets it —
      // so the previous fixed capsule rendered under the status bar.
      // #503 — theme-aware translucent bg (was a hardcoded light rgba); the
      // backdrop-filter stays inline (no Tailwind equivalent).
      className="shrink-0 flex flex-col bg-white/85 dark:bg-[rgba(28,28,30,0.85)]"
      // PR-7: explicit landmark role so VoiceOver/TalkBack announces
      // the capsule as a banner region when the user swipes into it.
      role="banner"
      aria-label={t('dappBrowserCapsule')}
      data-testid="dapp-capsule"
      style={{
        backdropFilter: 'blur(20px) saturate(1.6)',
        WebkitBackdropFilter: 'blur(20px) saturate(1.6)',
        userSelect: 'none',
        WebkitUserSelect: 'none',
        WebkitTouchCallout: 'none'
      }}
    >
      {/* 56px content row */}
      <div className="flex h-14 items-center gap-3 px-4">
        {/* Favicon */}
        <div
          className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md"
          style={{ background: faviconBroken || !faviconUrl ? fallbackColor : 'transparent' }}
        >
          {faviconBroken || !faviconUrl ? (
            <span className="text-sm font-semibold text-pure-white">{fallbackLetter}</span>
          ) : (
            <img
              src={faviconUrl}
              alt=""
              className="h-full w-full object-contain"
              onError={() => setBrokenFavicon(faviconUrl ?? null)}
            />
          )}
        </div>

        {/* Title + hostname. The secondary line shows
            the bare hostname so the tabs badge, minimize, reload, and
            close buttons all fit without URL truncation. The secondary
            line is hidden when the title already matches the hostname
            (common case: <title> is just "miden.xyz") so we don't
            stack two identical strings. */}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-semibold text-ink">{displayTitle}</span>
          {showHostnameRow && <span className="truncate text-xs text-muted">{hostname}</span>}
        </div>

        {/* Minimize button: parks the dApp as a bubble. */}
        {onMinimize && (
          <button
            type="button"
            onPointerDown={() => void prepareMorph()}
            onClick={() => {
              // The collapse's morph command goes to native first; the haptic does not have to precede it.
              onMinimize();
              hapticLight();
            }}
            aria-label={t('minimize')}
            data-testid="dapp-capsule-minimize"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-pressed"
          >
            <Icon name={IconName.ArrowDown} size="sm" className="text-ink" fill="currentColor" />
          </button>
        )}

        {/* Reload button — promoted from a hidden dropdown to a top-level
            action because the dropdown anchored below the capsule rendered
            into native-WKWebView territory and was completely invisible. */}
        <button
          type="button"
          onClick={handleReload}
          aria-label={t('reload')}
          data-testid="dapp-capsule-reload"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-pressed"
        >
          <Icon name={IconName.Refresh} size="sm" className="text-ink" fill="currentColor" />
        </button>

        {/* Close button */}
        <button
          type="button"
          onClick={handleClose}
          aria-label={t('close')}
          data-testid="dapp-capsule-close"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-pressed"
        >
          <Icon name={IconName.Close} size="sm" className="text-ink" fill="currentColor" />
        </button>

        {/* PR-5 card switcher button — sits after Close so it visually
            anchors near the right edge like Safari's tabs button. Shows
            a count badge of how many dApps are open. Hidden when there's
            only one. */}
        {onOpenSwitcher && tabsCount > 1 && (
          <button
            type="button"
            onClick={() => {
              hapticLight();
              onOpenSwitcher();
            }}
            aria-label={t('switchDapps')}
            data-testid="dapp-capsule-switcher"
            className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-pressed"
          >
            <div className="flex h-5 w-5 items-center justify-center rounded-md border-[1.5px] border-black">
              <span className="text-[10px] font-bold leading-none text-ink">{tabsCount}</span>
            </div>
          </button>
        )}

        {/* WeChat-style actions trigger — rightmost button in the capsule.
            Opens a bottom sheet with copy link / add to My Dapps / reopen. */}
        {onOpenActions && (
          <button
            type="button"
            onClick={() => {
              hapticLight();
              onOpenActions();
            }}
            aria-label={t('dappActionsSheet')}
            data-testid="dapp-capsule-actions"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-pressed"
          >
            <Icon name={IconName.More} size="sm" className="text-ink" fill="currentColor" />
          </button>
        )}
      </div>

      {/* Hairline at the bottom edge */}
      <div className="h-px w-full bg-border-light" />
    </header>
  );
});
