/**
 * WeChat-style actions sheet for the active dApp.
 *
 * Triggered from the capsule's rightmost button (a `⋯` icon). Renders a
 * bottom drawer with a single horizontal row of icon + label buttons,
 * modeled on WeChat's mini-program top-right menu:
 *
 *   [ Copy link ]  [ Add to My Dapps ]  [ Reopen ]
 *
 * Built on the shared `Drawer` primitive (`lib/ui/drawer`). `DappActive`
 * handles the webview visibility and parked-tray movement while this
 * sheet is open.
 */

import React, { type FC, useCallback, useEffect, useState } from 'react';

import { Clipboard } from '@capacitor/clipboard';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import {
  type DappSession,
  forgetRecentDapp,
  getDappDisplayName,
  getRecentDapps,
  recordRecentDapp
} from 'lib/dapp-browser';
import { hapticLight } from 'lib/mobile/haptics';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { isSearchUrl } from './DappLauncher/search-url';

interface DappActionsSheetProps {
  session: DappSession | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Hard-restart: close the current session and open a fresh one at the same URL. */
  onReopen: () => void;
  /** Whether this session is currently connected in Public EVM Burner Zone. */
  shieldActive?: boolean;
  /** Connect or disconnect this session's EVM Burner Shield. */
  onToggleShield?: () => void;
}

interface ActionButtonProps {
  icon: IconName;
  label: string;
  onClick: () => void;
}

const ActionButton: FC<ActionButtonProps> = ({ icon, label, onClick }) => (
  <button type="button" onClick={onClick} className="flex flex-1 flex-col items-center gap-2 px-2 py-2">
    <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-fill">
      <Icon name={icon} size="md" className="text-ink" fill="currentColor" />
    </div>
    <span className="text-center text-caption text-ink">{label}</span>
  </button>
);

export const DappActionsSheet: FC<DappActionsSheetProps> = ({
  session,
  open,
  onOpenChange,
  onReopen,
  shieldActive = false,
  onToggleShield
}) => {
  const { t } = useTranslation();
  // Whether the session's URL is already in the user's recents, which drives the Add/Remove toggle;
  // re-read every time the sheet opens. Blanking it on every effect run instead would flash "Add"
  // over a saved dApp on a reopen, and an effect cannot repaint the first commit after a switch,
  // which the render-time comparison below does.
  const [membership, setMembership] = useState<{ url: string; inStore: boolean } | null>(null);
  const isInMyDapps = session && membership?.url === session.url ? membership.inStore : null;

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;
    const { url } = session;
    getRecentDapps()
      .then(list => {
        if (cancelled) return;
        setMembership({ url, inStore: list.some(entry => entry.url === url) });
      })
      .catch(() => {
        if (!cancelled) setMembership({ url, inStore: false });
      });
    return () => {
      cancelled = true;
    };
  }, [open, session]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  const handleCopyLink = useCallback(() => {
    if (!session) return;
    hapticLight();
    // The same `@capacitor/clipboard` write as `useClipboardCopy` (whose doc says what backs it on
    // each surface); every failure arrives as a rejection this catch sees, never a synchronous
    // throw. It is logged, not shown: the sheet closes either way and there is nowhere left on
    // screen to report it.
    void Clipboard.write({ string: session.url }).catch(error => console.error('[clipboard] failed to copy:', error));
    close();
  }, [session, close]);

  const handleToggleMyDapps = useCallback(() => {
    if (!session) return;
    hapticLight();
    if (isInMyDapps === true) {
      void forgetRecentDapp(session.url).catch(() => {});
    } else if (!isSearchUrl(session.url)) {
      // Same rule as BrowserScreen's: a web search never becomes a recent dApp. DEFENSIVE ONLY -
      // the control is not rendered in the one case this guard rejects, so no DOM path reaches it
      // and no test can pin it. It stays because this sheet is one of two writers, and it is what
      // keeps the rule true if the control ever comes back.
      void recordRecentDapp({
        url: session.url,
        name: getDappDisplayName(session),
        origin: session.origin,
        favicon: session.favicon ?? undefined
      }).catch(() => {});
    }
    close();
  }, [session, isInMyDapps, close]);

  // A web search cannot become a recent dApp, so the ADD action would report success and save
  // nothing: it is not offered. Remove is offered, because it CAN act - this sheet is the only
  // caller of `forgetRecentDapp`, so hiding it would strand a search URL an older build persisted.
  // With no session the row is unchanged: all three actions render and each no-ops on tap.
  const canToggleMyDapps = !session || isInMyDapps === true || !isSearchUrl(session.url);

  const handleReopen = useCallback(() => {
    if (!session) return;
    hapticLight();
    // Close the sheet FIRST so the morph-in animation starts before the
    // hard-restart disposes the current native window. Otherwise the
    // sheet would be left stranded once the webview tears down.
    close();
    onReopen();
  }, [session, close, onReopen]);

  const handleToggleShield = useCallback(() => {
    if (!session || !onToggleShield) return;
    hapticLight();
    onToggleShield();
    close();
  }, [session, onToggleShield, close]);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="dapp-actions">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('dappActionsSheet')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex items-start justify-around gap-2 px-4 pb-8">
          <ActionButton icon={IconName.Copy} label={t('dappActionCopyLink')} onClick={handleCopyLink} />
          {canToggleMyDapps && (
            <ActionButton
              // Toggle: the AddCircle plus-in-outline-circle is the
              // default, swapped for CheckboxCircleFill (filled check)
              // when the dApp is already in the user's recents. The
              // filled icon + "Remove" label reads as "this one is
              // already saved; tap to un-save."
              icon={isInMyDapps === true ? IconName.CheckboxCircleFill : IconName.AddCircle}
              label={isInMyDapps === true ? t('dappActionRemoveFromMyDapps') : t('dappActionAddToMyDapps')}
              onClick={handleToggleMyDapps}
            />
          )}
          {onToggleShield && (
            <ActionButton
              icon={IconName.ShieldCheck}
              label={shieldActive ? t('shieldDisconnectAction') : t('shieldConnectAction')}
              onClick={handleToggleShield}
            />
          )}
          <ActionButton icon={IconName.Refresh} label={t('dappActionReopen')} onClick={handleReopen} />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
