import React from 'react';

import { useTranslation } from 'react-i18next';

import walletReadyGirl from 'app/icons/onboarding/wallet-ready-girl.webp';
import { Button, ButtonVariant } from 'components/Button';
import { Hero } from 'components/ui/Hero';
import { Notice } from 'components/ui/Notice';
import { Spinner } from 'components/ui/Spinner';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { OnboardingType } from 'screens/onboarding/types';

const MAX_BIOMETRIC_ATTEMPTS = 3;

export interface ConfirmationScreenProps {
  'data-testid'?: string;
  isLoading?: boolean;
  biometricAttempts?: number;
  biometricError?: string | null;
  /**
   * A recovery/registration failure to surface on this screen. The wallet reset
   * that precedes registration is DESTRUCTIVE, so a failure here must be visible
   * — previously it was console.error'd and the flow navigated on regardless,
   * leaving the user on a wiped wallet with no explanation (#630).
   */
  recoveryError?: string | null;
  recoveryErrorId?: UserErrorId | null;
  /**
   * Side panel handoff (Chrome): the wallet is being registered (created or
   * restored) in the background before the user opens it. While true, show a
   * spinner instead of the ready-state success message + button.
   */
  creating?: boolean;
  /**
   * True when Confirmation commits replacement/erasure of an existing signed-in
   * wallet (e.g. ForgotPassword): replaces "Your wallet is ready" with honest
   * confirmation copy, warning notice, and secondary Back-to-sign-in action.
   */
  replacesExistingWallet?: boolean;
  /**
   * A recovery shows its own "restoring" and "finish restoring" copy; the
   * create-flow daily reminder is armed only for a create (undefined or `Create`).
   */
  onboardingType?: OnboardingType;
  onSubmit?: () => void;
  onCancel?: () => void;
  onSwitchToPassword?: () => void;
}

export const ConfirmationScreen: React.FC<ConfirmationScreenProps> = ({
  isLoading,
  biometricAttempts = 0,
  biometricError,
  recoveryError,
  recoveryErrorId = 'raw_onboarding_recovery_failed',
  creating = false,
  replacesExistingWallet = false,
  onboardingType,
  onSubmit,
  onCancel,
  onSwitchToPassword,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();

  const showPasswordFallback = biometricAttempts >= MAX_BIOMETRIC_ATTEMPTS;
  const hasError = !!biometricError && biometricAttempts > 0;
  const hasRecoveryError = !!recoveryError;
  const isRecovery = onboardingType === OnboardingType.Import;

  // Side-panel handoff (Chrome): the wallet is still being registered
  // (created or restored) in the background. Show a spinner rather than the
  // ready-state success message, otherwise the user sees "Your wallet is
  // ready" before it actually is.
  if (creating) {
    return (
      <div
        data-testid={dataTestId}
        className="flex h-full w-full flex-col items-center justify-center gap-y-4 bg-app-bg px-4 text-center"
      >
        <Spinner />
        <p className="font-sans text-[15px] leading-[22px] text-muted">
          {t(isRecovery ? 'restoringYourWallet' : 'creatingYourWallet')}
        </p>
      </div>
    );
  }

  const hasFailure = hasError || hasRecoveryError;
  const primaryButtonTitle = hasFailure
    ? t('retry')
    : replacesExistingWallet
      ? t(isRecovery ? 'eraseAndRestoreWallet' : 'eraseAndCreateWallet')
      : t('openWallet');
  const heroTitle = hasFailure
    ? t('smthWentWrong')
    : replacesExistingWallet
      ? t('replaceWalletConfirmTitle')
      : t('yourWalletIsReady');
  const heroSubtitle = hasFailure
    ? undefined
    : replacesExistingWallet
      ? t(isRecovery ? 'replaceWalletRestoreSubtitle' : 'replaceWalletCreateSubtitle')
      : t(isRecovery ? 'finishRestoringOnOpen' : 'recoveryPhraseSevenDayReminder');

  return (
    <SubPageLayout
      data-testid={dataTestId ?? 'onboarding-confirmation'}
      footerLayout="stack"
      footer={
        showPasswordFallback ? (
          <>
            <Button
              tabIndex={0}
              title={t('continueWithPassword')}
              className="max-w-none"
              onClick={onSwitchToPassword}
              disabled={isLoading}
            />
            <Button
              tabIndex={0}
              title={t('tryBiometricAgain')}
              variant={ButtonVariant.Secondary}
              className="max-w-none"
              onClick={onSubmit}
              isLoading={isLoading}
              disabled={isLoading}
            />
            {replacesExistingWallet && onCancel && (
              <Button
                tabIndex={0}
                title={t('backToUnlock')}
                variant={ButtonVariant.Secondary}
                className="max-w-none"
                onClick={onCancel}
                disabled={isLoading}
                data-testid="onboarding-confirmation-cancel"
              />
            )}
          </>
        ) : (
          <>
            <Button
              tabIndex={0}
              title={primaryButtonTitle}
              className="max-w-none"
              onClick={onSubmit}
              isLoading={isLoading}
              disabled={isLoading}
              data-testid="onboarding-confirmation-submit"
            />
            {replacesExistingWallet && onCancel && (
              <Button
                tabIndex={0}
                title={t('backToUnlock')}
                variant={ButtonVariant.Secondary}
                className="max-w-none"
                onClick={onCancel}
                disabled={isLoading}
                data-testid="onboarding-confirmation-cancel"
              />
            )}
          </>
        )
      }
    >
      {/* Every line of the screen is Nunito: the body styles that read `--font-sans` resolve to the
          heading face here. */}
      {/* Bottom-weighted padding lifts the centred block above true centre, so it doesn't read as sitting low. */}
      <div className="my-auto flex flex-col items-center gap-4 pt-6 pb-24 text-center face-heading">
        <Hero
          nameAs="h1"
          nameSize="xl"
          visual={
            <img
              src={walletReadyGirl}
              alt=""
              aria-hidden="true"
              width={621}
              height={840}
              className="h-auto w-full max-w-[220px]"
            />
          }
          name={heroTitle}
          subtitle={
            heroSubtitle === undefined ? undefined : (
              // Held to a readable measure and balanced, so the sentence breaks into two even lines.
              <span className="mx-auto block max-w-[320px] text-body font-semibold text-balance face-heading">
                {heroSubtitle}
              </span>
            )
          }
        />
        {replacesExistingWallet && !hasFailure && (
          <Notice errorId={null} tone="warning" className="text-left" data-testid="onboarding-replace-wallet-warning">
            {t('replaceWalletEraseWarning')}
          </Notice>
        )}
        {hasFailure && (
          // E2E drivers read a failed attempt here. Retry keeps the submit id, which passImportConfirmation relies on.
          <Notice
            errorId={hasRecoveryError ? recoveryErrorId : 'biometricFailed'}
            tone="negative"
            role="alert"
            className="text-left"
            data-testid="onboarding-confirmation-failed"
          >
            <span className="flex flex-col gap-1">
              {hasRecoveryError && (
                <span className="select-text" data-testid="onboarding-recovery-error">
                  {recoveryError}
                </span>
              )}
              {hasError && (
                <>
                  <span>{t('biometricFailed')}</span>
                  {!showPasswordFallback && (
                    <span className="text-muted">
                      {t('biometricAttemptsRemaining', { count: MAX_BIOMETRIC_ATTEMPTS - biometricAttempts })}
                    </span>
                  )}
                </>
              )}
            </span>
          </Notice>
        )}
      </div>
    </SubPageLayout>
  );
};
