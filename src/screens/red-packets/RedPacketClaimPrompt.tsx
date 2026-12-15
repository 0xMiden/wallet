import React, { FC, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useOnboardingFinishing } from 'app/onboarding-finish';
import { useHideForegroundDappWhileOpen, useOptionalDappBrowser } from 'app/providers/DappBrowserProvider';
import { resolveRootView } from 'app/root-view';
import { TokenAmount } from 'components/ui/TokenAmount';
import { usePreset } from 'lib/animation';
import { OUTSIDE_WALLET_SHELL_ROUTES } from 'lib/extension/side-panel-handoff';
import { sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import {
  clearPendingClaimLink,
  clearPendingCreateRedPacketRoute,
  getPendingClaimLink,
  getPendingCreateRedPacketRoute,
  startClaimLinkCapture,
  subscribePendingClaimLink
} from 'lib/miden/claim-links/pending-claim';
import { useMidenContext } from 'lib/miden/front';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRedPacketsEnabled } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import { navigate, useLocation } from 'lib/woozie';

import { resolvePayloadAmountDisplay } from './format';
import { RedPacketOpening } from './RedPacketOpening';

/**
 * Captures incoming claim URLs (`https://bread.miden.xyz/claim#v=1&p=...` and
 * `com.miden.wallet://claim#v=1&p=...`). When the user arrives before onboarding or
 * while locked, displays a persistent Sealed Envelope preview keeping the link in
 * sessionStorage until unlocked, then routes automatically into `/red-packets/claim`.
 */
export const RedPacketClaimPrompt: FC = () => {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { transition } = usePreset('fade');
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
  const lastAutoRoutedUrlRef = useRef<string | null>(null);

  // Synchronously capture incoming `#v=1&p=` before `<PageRouter />`'s fallback `<Redirect to="/" />` replaces the hash.
  useLayoutEffect(() => startClaimLinkCapture(), []);

  const redPacketsEnabled = selectRedPacketsEnabled(useBridgeConfigSnapshot({ load: false }));
  const rootView = resolveRootView({ locked, ready, hydrated, finishingOnboarding });
  const walletOpen = rootView === 'app' && !rotationGated && !OUTSIDE_WALLET_SHELL_ROUTES.has(pathname);
  const showSealedEnvelope = redPacketsEnabled && pending !== null && (rootView === 'welcome' || rootView === 'unlock');

  useEffect(() => {
    if (!redPacketsEnabled || !walletOpen) {
      lastAutoRoutedUrlRef.current = null;
      return;
    }
    if (pending !== null) {
      if (lastAutoRoutedUrlRef.current === pending.url) return;
      lastAutoRoutedUrlRef.current = pending.url;
      if (pathname === '/red-packets/claim') return;
      void (async () => {
        if (dappBrowser?.session) {
          await dappBrowser.park();
        }
        navigate('/red-packets/claim');
      })();
      return;
    }
    lastAutoRoutedUrlRef.current = null;
    if (pendingCreateRoute) {
      clearPendingCreateRedPacketRoute();
      if (pathname !== '/red-packets/create') {
        navigate('/red-packets/create');
      }
    }
  }, [redPacketsEnabled, pending, pendingCreateRoute, walletOpen, pathname, dappBrowser]);

  useHideForegroundDappWhileOpen(showSealedEnvelope);

  if (!showSealedEnvelope || !pending) return null;

  const { payload } = pending;
  const previewAmount = resolvePayloadAmountDisplay(payload);
  const safeMemo = sanitizeClaimMemo(payload.memo);
  const slotSummary =
    payload.mode === 'group' && payload.slotCount > 1
      ? t('redPacketsGroupSlotsSummary', { count: payload.slotCount })
      : t('redPacketsSingleRecipient');

  return (
    <motion.aside
      data-testid="sealed-envelope-banner"
      aria-label={t('redPacketsSealedEnvelopeAria')}
      initial={reducedMotion ? false : { opacity: 0, y: 16, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={transition}
      className="red-packet-paper fixed inset-x-3 top-[calc(env(safe-area-inset-top,0px)+0.75rem)] z-50 mx-auto max-w-md rounded-2xl border border-pure-white/25 p-4 pr-12 text-pure-white shadow-xl sm:inset-x-auto sm:top-4 sm:right-4 sm:w-[360px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <div className="hidden min-[360px]:block">
          <RedPacketOpening open={false} busy={false} compact />
        </div>
        <div className="min-w-0">
          <div className="text-caption-heading font-semibold uppercase tracking-wide text-pure-white/85">
            {t('redPacketsSealedBadge')}
          </div>
          <div className="break-words text-title-section font-extrabold text-pure-white">
            {previewAmount ? (
              <TokenAmount
                amount={previewAmount.amount}
                decimals={previewAmount.decimals}
                symbol={previewAmount.symbol}
              />
            ) : (
              t('redPacketsSealedGiftFallback')
            )}
          </div>
          <div className="text-caption text-pure-white/90">
            {previewAmount?.unverified && <span>{t('unverifiedToken')} · </span>}
            {slotSummary}
            {payload.feeDustPerSlot ? ` · ${t('redPacketsIncludesFeeDust')}` : ''}
          </div>
          {payload.reclaimHeight > 0 && (
            <div className="text-caption text-pure-white/80">
              {`${t('redPacketsExpiryLabel')}: Block #${payload.reclaimHeight}`}
            </div>
          )}
          {safeMemo && <div className="mt-1 truncate text-caption italic text-pure-white/90">{`"${safeMemo}"`}</div>}
          <div className="mt-1.5 text-caption text-pure-white/85">
            {t(rootView === 'unlock' ? 'redPacketsSealedUnlockHint' : 'redPacketsSealedOnboardingHint')}
          </div>
        </div>
      </div>
      <button
        type="button"
        data-testid="sealed-envelope-dismiss"
        aria-label={t('close')}
        onClick={() => clearPendingClaimLink()}
        className="absolute right-1 top-1 grid size-11 place-items-center rounded-full text-pure-white/80 transition-colors hover:bg-pure-white/15 hover:text-pure-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pure-white/60"
      >
        <Icon name={IconName.Close} size="xs" fill="currentColor" aria-hidden="true" />
      </button>
    </motion.aside>
  );
};
