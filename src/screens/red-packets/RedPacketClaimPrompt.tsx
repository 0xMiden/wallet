import React, { FC, useEffect, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useOnboardingFinishing } from 'app/onboarding-finish';
import { useHideForegroundDappWhileOpen, useOptionalDappBrowser } from 'app/providers/DappBrowserProvider';
import { resolveRootView } from 'app/root-view';
import { OUTSIDE_WALLET_SHELL_ROUTES } from 'lib/extension/side-panel-handoff';
import {
  clearPendingClaimLink,
  clearPendingCreateRedPacketRoute,
  getPendingClaimLink,
  getPendingCreateRedPacketRoute,
  startClaimLinkCapture,
  subscribePendingClaimLink
} from 'lib/miden/claim-links/pending-claim';
import { useMidenContext } from 'lib/miden/front';
import { useWalletStore } from 'lib/store';
import { navigate, useLocation } from 'lib/woozie';

import { formatPayloadHeadline } from './format';

/**
 * Captures incoming claim URLs (`https://bread.miden.xyz/claim#v=1&p=...` and
 * `com.miden.wallet://claim#v=1&p=...`). When the user arrives before onboarding or
 * while locked, displays a persistent Sealed Envelope preview keeping the link in
 * sessionStorage until unlocked, then routes automatically into `/red-packets/claim`.
 */
export const RedPacketClaimPrompt: FC = () => {
  const { t } = useTranslation();
  const dappBrowser = useOptionalDappBrowser();
  const { pathname } = useLocation();
  const { locked, ready, hydrated } = useMidenContext();
  const finishingOnboarding = useOnboardingFinishing();
  const rotationGated = useWalletStore(s => Boolean(s.currentAccount?.requiresHotKeyRotation));
  const pending = useSyncExternalStore(subscribePendingClaimLink, getPendingClaimLink, getPendingClaimLink);
  const pendingCreateRoute = useSyncExternalStore(
    subscribePendingClaimLink,
    getPendingCreateRedPacketRoute,
    getPendingCreateRedPacketRoute
  );

  useEffect(() => startClaimLinkCapture(), []);

  const rootView = resolveRootView({ locked, ready, hydrated, finishingOnboarding });
  const walletOpen = rootView === 'app' && !rotationGated && !OUTSIDE_WALLET_SHELL_ROUTES.has(pathname);
  const showSealedEnvelope = pending !== null && (rootView === 'welcome' || rootView === 'unlock');

  useEffect(() => {
    if (!walletOpen) return;
    if (pending !== null) {
      if (pathname === '/red-packets/claim') return;
      void (async () => {
        if (dappBrowser?.session) {
          await dappBrowser.park();
        }
        navigate('/red-packets/claim');
      })();
      return;
    }
    if (pendingCreateRoute) {
      clearPendingCreateRedPacketRoute();
      if (pathname !== '/red-packets/create') {
        navigate('/red-packets/create');
      }
    }
  }, [pending, pendingCreateRoute, walletOpen, pathname, dappBrowser]);

  useHideForegroundDappWhileOpen(showSealedEnvelope);

  if (!showSealedEnvelope || !pending) return null;

  const { payload } = pending;
  const headline = formatPayloadHeadline(payload) ?? t('redPacketsSealedGiftFallback');
  const slotSummary =
    payload.mode === 'group' && payload.slotCount > 1
      ? t('redPacketsGroupSlotsSummary', { count: payload.slotCount })
      : t('redPacketsSingleRecipient');

  return (
    <aside
      data-testid="sealed-envelope-banner"
      aria-label={t('redPacketsSealedEnvelopeAria')}
      className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-md rounded-2xl border border-accent-primary/35 bg-page p-4 shadow-xl"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent-tint text-accent-tint-ink">
            <Icon name={IconName.Send} size="sm" />
          </span>
          <div className="min-w-0">
            <div className="text-caption-heading font-semibold uppercase tracking-wide text-accent-tint-ink">
              {t('redPacketsSealedBadge')}
            </div>
            <div className="truncate font-heading text-lg font-extrabold text-ink">{headline}</div>
            <div className="text-caption text-muted">
              {slotSummary}
              {payload.feeDustPerSlot ? ` · ${t('redPacketsIncludesFeeDust')}` : ''}
            </div>
            {payload.memo && <div className="mt-1 truncate text-caption italic text-ink">{`"${payload.memo}"`}</div>}
            <div className="mt-1.5 text-caption text-muted">
              {t(rootView === 'unlock' ? 'redPacketsSealedUnlockHint' : 'redPacketsSealedOnboardingHint')}
            </div>
          </div>
        </div>
        <button
          type="button"
          data-testid="sealed-envelope-dismiss"
          aria-label={t('close')}
          onClick={() => clearPendingClaimLink()}
          className="rounded-full p-1 text-muted transition-colors hover:bg-fill hover:text-ink"
        >
          <Icon name={IconName.Close} size="xs" />
        </button>
      </div>
    </aside>
  );
};
