import React, { FC, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { usePlatformUnlock } from 'app/hooks/usePlatformUnlock';
import { Icon, IconName } from 'app/icons/v2';
import {
  clearOnboardingPasskeyPassword,
  takeOnboardingPasskeyPassword,
  useOnboardingPasskeyAvailable
} from 'app/onboarding-finish';
import { Button, ButtonVariant } from 'components/Button';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Hero } from 'components/ui/Hero';
import { Notice } from 'components/ui/Notice';
import { Spinner } from 'components/ui/Spinner';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { closeOnboardingTab, openSidePanelToWallet } from 'lib/extension/side-panel-handoff';
import { useMidenContext } from 'lib/miden/front';
import { enrollPlatformCredential } from 'lib/platform-auth/enrollment';
import { navigate } from 'lib/woozie';

// Escape hatch if creation never reports Ready — e.g. the service worker died
// before broadcasting its post-create state, or a silently-failed import.
// Comfortably longer than even a slow Guardian creation, so it only fires on a
// genuine stall.
const READY_TIMEOUT_MS = 60_000;

/**
 * Onboarding → side panel handoff completion screen (Chrome).
 *
 * Reached at `/finish-side-panel` once the onboarding tab has registered the
 * wallet (created or restored). It deliberately lives on its own route
 * (rendered regardless of the Ready state) so the wallet turning Ready, which
 * flips the app to the wallet home, doesn't route the fullpage away before the
 * user can open the panel.
 *
 * While the wallet is still being set up it shows a spinner whose line names
 * neither flow, since the screen cannot tell a create from a restore; once
 * Ready, the "Open wallet" button opens the side panel onto the finished wallet
 * and closes this tab. The open runs inside the button's user gesture, which
 * `sidePanel.open()` requires.
 */
const OpenSidePanel: FC = () => {
  const { t } = useTranslation();
  const { ready, platformUnlock } = useMidenContext();
  const [opening, setOpening] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [enrolled, setEnrolled] = useState(false);
  const [error, setError] = useState<'passkeyCanceled' | 'passkeyOnboardingSetupFailed' | null>(null);
  const enrollment = useRef<AbortController | null>(null);
  const hasHandoffPassword = useOnboardingPasskeyAvailable();
  const { state: passkey, refresh } = usePlatformUnlock(ready);
  const canEnroll = passkey.available && passkey.hasPassword && !passkey.credential && hasHandoffPassword;

  // Don't spin forever if Ready never arrives — bail to the wallet home (which
  // shows Explore when ready, or the onboarding screen if creation truly
  // failed). Cleared as soon as Ready flips.
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => navigate('/'), READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  useEffect(() => () => enrollment.current?.abort(), []);

  const onEnable = async () => {
    if (!canEnroll || opening || enrollment.current) return;
    const attempt = new AbortController();
    enrollment.current = attempt;
    setEnrolling(true);
    setError(null);
    try {
      await enrollPlatformCredential(platformUnlock, null, takeOnboardingPasskeyPassword, attempt.signal);
      if (!attempt.signal.aborted) setEnrolled(true);
    } catch (cause) {
      if (!attempt.signal.aborted) {
        setError(
          cause instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(cause.name)
            ? 'passkeyCanceled'
            : 'passkeyOnboardingSetupFailed'
        );
      }
    } finally {
      if (!attempt.signal.aborted) {
        await refresh().catch(() => undefined);
        if (!attempt.signal.aborted) setEnrolling(false);
      }
      enrollment.current = null;
    }
  };

  const onOpen = async () => {
    if (enrollment.current) return;
    clearOnboardingPasskeyPassword();
    setOpening(true);
    const opened = await openSidePanelToWallet();
    if (opened) {
      // tabs.remove() destroys this page. closeOnboardingTab returns false for
      // the window's last tab — closing that would close the panel too — so
      // fall back to showing the wallet in this tab.
      const closed = await closeOnboardingTab();
      if (!closed) {
        setOpening(false);
        navigate('/');
      }
    } else {
      setOpening(false);
      navigate('/');
    }
  };

  // Match the onboarding flow's centered, max-width container (this screen is
  // rendered directly by PageRouter, not inside OnboardingFlow's wrapper).
  //
  // `finish-side-panel` is the only unambiguous hook for this screen: both the
  // `yourWalletIsReady` title and the `openWallet` button title are shared
  // verbatim with `Confirmation.tsx`, so an E2E check for either of those alone
  // also matches the screen the handoff was reached FROM.
  return (
    <div
      data-testid="finish-side-panel"
      className="mx-auto flex h-full w-full max-w-[420px] flex-col overflow-hidden bg-app-bg"
    >
      {!ready ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-y-4 px-4 text-center">
          <Spinner />
          <p className="text-body text-muted">{t('settingUpYourWallet')}</p>
        </div>
      ) : (
        <SubPageLayout
          footerLayout="stack"
          footer={
            <>
              <Button
                tabIndex={0}
                title={t('openWallet')}
                className="max-w-none"
                onClick={onOpen}
                isLoading={opening}
                disabled={enrolling}
              />
              {(canEnroll || enrolling) && (
                <Button
                  variant={ButtonVariant.Secondary}
                  title={t('passkeyEnable')}
                  className="max-w-none"
                  onClick={onEnable}
                  disabled={opening || enrolling}
                  isLoading={enrolling}
                />
              )}
            </>
          }
        >
          <Hero
            nameAs="h1"
            className="my-auto py-6"
            visual={
              <span className="flex size-16 items-center justify-center rounded-full bg-positive-tint text-positive-tint-ink">
                <Icon name={IconName.Success} size="lg" aria-hidden="true" />
              </span>
            }
            name={t('yourWalletIsReady')}
          />
          {enrolled && (
            <Notice role="status" tone="positive" errorId={null}>
              {t('passkeyUnlockEnabled')}
            </Notice>
          )}
          {error && (
            <ErrorLine errorId={error === 'passkeyCanceled' ? null : 'passkeySetupFailed'}>{t(error)}</ErrorLine>
          )}
        </SubPageLayout>
      )}
    </div>
  );
};

export default OpenSidePanel;
