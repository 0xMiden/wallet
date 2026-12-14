import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useForm } from 'react-hook-form';
import { Trans, useTranslation } from 'react-i18next';

import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Button, ButtonVariant } from 'components/Button';
import { PasscodeEntry } from 'components/PasscodeEntry';
import { ProtectorProbeErrorNotice } from 'components/ProtectorProbeErrorNotice';
import { AnimatedCopyIcon } from 'components/ui/AnimatedCopyIcon';
import { CopyLabel } from 'components/ui/CopyLabel';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import {
  SeedPhraseGrid,
  SeedPhrasePlaceholder,
  SeedPhrasePrivacyHero,
  SeedRevealToggle
} from 'components/ui/SeedPhraseGrid';
import { SubPageLayout, SubPageSection } from 'components/ui/SubPageLayout';
import { TextField } from 'components/ui/TextField';
import { useMidenContext } from 'lib/miden/front';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import { useScreenshotGuard } from 'lib/mobile/screenshot-guard';
import { usePauseParentEdgeSwipe } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { useClipboardCopy } from 'lib/ui/useClipboardCopy';
import { useRevealMask } from 'lib/ui/useRevealMask';
import { completeWalletPrompt, WalletPromptType } from 'lib/wallet-prompts';
import { goBack, navigate } from 'lib/woozie';
import { VerifySeedPhraseScreen } from 'screens/onboarding/create-wallet-flow/VerifySeedPhrase';

import { SEED_STATE_NOTICE } from './seed-state-notice';

type Step = 'warning' | 'auth' | 'review' | 'quiz' | 'confirm';

type FormData = {
  password: string;
};

const VerifySeedPhraseFlow: FC<{ remove?: boolean; required?: boolean }> = ({ remove = false, required = false }) => {
  const { t } = useTranslation();
  const { revealMnemonic, removeSeedPhrase } = useMidenContext();
  const secretGeneration = useRef(0);
  const seedStatus = useWalletStore(s => s.seedPhraseStatus);
  useEffect(
    () => () => {
      secretGeneration.current += 1;
    },
    [seedStatus]
  );
  const [credential, setCredential] = useState<string>();
  const [removalAccepted, setRemovalAccepted] = useState(false);
  const [step, setStep] = useState<Step>('warning');
  const [mnemonic, setMnemonic] = useState<string | null>(null);
  const { hasHardwareProtector, probeFailed, retrying, retry } = useHardwareProtector();
  const [pendingRevealGeneration, setPendingRevealGeneration] = useState<number | null>(null);
  const pendingRevealRef = useRef<number | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);
  const isRemovingRef = useRef(false);
  const isRevealing = pendingRevealGeneration !== null && pendingRevealGeneration === secretGeneration.current;
  const [authError, setAuthError] = useState<string | null>(null);
  const [authErrorId, setAuthErrorId] = useState<UserErrorId | null>(null);
  const { copy, copied } = useClipboardCopy(mnemonic ?? '', { secret: true });

  // Block screenshots/recordings while the phrase is revealed (#417). The
  // phrase is only rendered once the guard reports the screen is protected.
  const isGuardReady = useScreenshotGuard(mnemonic !== null);
  const mask = useRevealMask({ resetKey: mnemonic });

  const {
    register,
    handleSubmit,
    watch,
    setError,
    clearErrors,
    reset,
    formState: { errors }
  } = useForm<FormData>();
  const [passwordErrorId, setPasswordErrorId] = useState<UserErrorId | null>(null);
  const passwordField = register('password', { required: t('required') });
  const passwordValue = watch('password');

  const words = useMemo(() => mnemonic?.split(' ').filter(Boolean) ?? [], [mnemonic]);

  useEffect(() => {
    if ((step === 'review' || step === 'quiz') && words.length !== 12) {
      setStep('warning');
    }
  }, [step, words.length]);

  const revealPhrase = useCallback(
    async (password?: string) => {
      const generation = secretGeneration.current;
      if (pendingRevealRef.current === generation) return;
      pendingRevealRef.current = generation;
      setPendingRevealGeneration(generation);
      setAuthError(null);
      clearErrors();
      try {
        const phrase = await revealMnemonic(password);
        if (generation !== secretGeneration.current) return;
        setMnemonic(phrase);
        if (remove) setCredential(password);
        setStep('review');
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (password === undefined) {
          if (generation !== secretGeneration.current) return;
          setAuthError(message);
          setAuthErrorId('raw_seed_verification_reveal_failed');
        } else {
          await new Promise(res => setTimeout(res, 300));
          // Defensive: the reset on entering auth already keeps a late error off screen;
          // this also keeps it out of form state once the attempt is abandoned.
          if (generation !== secretGeneration.current) return;
          setPasswordErrorId('raw_seed_verification_reveal_failed');
          setError('password', { type: 'submit-error', message });
        }
      } finally {
        if (pendingRevealRef.current === generation) {
          pendingRevealRef.current = null;
        }
        setPendingRevealGeneration(prev => (prev === generation ? null : prev));
      }
    },
    [clearErrors, revealMnemonic, setError, remove]
  );

  const onWarningContinue = useCallback(() => {
    hapticMedium();
    if (hasHardwareProtector) {
      revealPhrase(undefined);
      return;
    }
    // A submit's react-hook-form completion can land after backToWarning's reset
    // and reinstate isSubmitted, so reset again on the way back into auth.
    reset();
    setStep('auth');
  }, [hasHardwareProtector, revealPhrase, reset]);

  const onPasswordSubmit = useCallback((data: FormData) => revealPhrase(data.password), [revealPhrase]);

  const onComplete = useCallback(async () => {
    hapticMedium();
    if (remove) {
      setMnemonic(null);
      setStep('confirm');
      return;
    }
    try {
      await completeWalletPrompt(WalletPromptType.VerifySeedPhrase);
      setMnemonic(null);
      navigate('/');
    } catch {
      setAuthError(t('seedBackupSaveFailed'));
      setAuthErrorId('seedBackupSaveFailed');
    }
  }, [remove, t]);

  // Leaving the attempt, by any exit, abandons an in-flight reveal, so its late result
  // cannot move the flow on or leave an error or password behind for the next attempt.
  const abandonReveal = useCallback(() => {
    secretGeneration.current += 1;
    setPendingRevealGeneration(null);
  }, []);

  const backToWarning = useCallback(() => {
    abandonReveal();
    reset();
    setStep('warning');
  }, [abandonReveal, reset]);

  const onExit = useCallback(() => {
    if (isRemovingRef.current) return;
    abandonReveal();
    hapticLight();
    setMnemonic(null);
    setCredential(undefined);
    if (required) {
      setStep('warning');
      return;
    }
    goBack();
  }, [abandonReveal, required]);

  // The back action for the screen showing, used by every header and by hardware back (#1042), so
  // the two cannot disagree. It follows the render branches below.
  const back = useCallback(() => {
    if (isRemovingRef.current) return;
    if (seedStatus && seedStatus !== 'stored') onExit();
    else if (step === 'auth') backToWarning();
    else if (step === 'quiz') setStep('review');
    else onExit();
  }, [seedStatus, step, backToWarning, onExit]);

  usePauseParentEdgeSwipe(step !== 'warning' || required || isRevealing || isRemoving);

  useMobileBackHandler(
    source => {
      if (isRemovingRef.current || isRemoving) return true;
      if (source === 'edge_swipe' && step === 'warning' && !required && !isRevealing) return false;
      back();
      return true;
    },
    [back, isRemoving, isRevealing, required, step]
  );

  useEffect(() => {
    if (seedStatus && seedStatus !== 'stored') {
      setMnemonic(null);
      setCredential(undefined);
    }
  }, [seedStatus]);

  const onRemove = async () => {
    if (isRemovingRef.current) return;
    isRemovingRef.current = true;
    setIsRemoving(true);
    setAuthError(null);
    try {
      const outcome = await removeSeedPhrase(credential);
      setMnemonic(null);
      setCredential(undefined);
      if (outcome === 'pending') setRemovalAccepted(true);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : t('seedRemovalFailed'));
      setAuthErrorId(error instanceof Error ? 'raw_seed_remove_failed' : 'seedRemovalFailed');
    } finally {
      isRemovingRef.current = false;
      setIsRemoving(false);
    }
  };

  const actionButton = 'flex-1 max-w-none';

  if (seedStatus && seedStatus !== 'stored') {
    return (
      <SubPageLayout
        title={t('recoveryPhrase')}
        onBack={back}
        backDisabled={isRemoving}
        data-testid="verify-seed-state"
        footer={<Button className={actionButton} title={t('close')} disabled={isRemoving} onClick={onExit} />}
      >
        <SubPageSection description={<p role="status">{t(SEED_STATE_NOTICE[seedStatus])}</p>}>
          <ErrorLine errorId={authErrorId}>{authError}</ErrorLine>
        </SubPageSection>
      </SubPageLayout>
    );
  }

  if (removalAccepted && (!seedStatus || seedStatus === 'stored')) {
    return (
      <SubPageLayout
        title={t('recoveryPhrase')}
        onBack={back}
        data-testid="verify-seed-state"
        footer={<Button className={actionButton} title={t('close')} onClick={onExit} />}
      >
        <SubPageSection description={<p role="status">{t('seedPhraseRemoved')}</p>}>
          <ErrorLine errorId={authErrorId}>{authError}</ErrorLine>
        </SubPageSection>
      </SubPageLayout>
    );
  }

  if (step === 'confirm') {
    return (
      <SubPageLayout
        title={t('removeSeedPhrase')}
        onBack={back}
        backDisabled={isRemoving}
        data-testid="remove-seed-confirm"
        footer={
          <>
            <Button
              className={actionButton}
              title={t('cancel')}
              variant={ButtonVariant.Secondary}
              disabled={isRemoving}
              onClick={onExit}
            />
            {/* Destructive: after this the wallet keeps no copy of the phrase. */}
            <Button
              className={actionButton}
              title={t('removeSeedPhraseConfirm')}
              variant={ButtonVariant.Destructive}
              onClick={onRemove}
              disabled={isRemoving}
              isLoading={isRemoving}
            />
          </>
        }
      >
        <SubPageSection description={t('removeSeedPhraseConfirmation')}>
          <ErrorLine errorId={authErrorId}>{authError}</ErrorLine>
        </SubPageSection>
      </SubPageLayout>
    );
  }

  if (step === 'warning') {
    return (
      <SubPageLayout
        title={t('verifySeedPhrase')}
        onBack={required ? undefined : back}
        focusTitleOnMount={required}
        data-testid="verify-seed-warning"
        footer={
          <>
            {!required && (
              <Button className={actionButton} variant={ButtonVariant.Secondary} title={t('close')} onClick={onExit} />
            )}
            <Button
              className={actionButton}
              variant={ButtonVariant.Primary}
              title={t('continue')}
              onClick={onWarningContinue}
              disabled={hasHardwareProtector === null || isRevealing}
              isLoading={isRevealing}
            />
          </>
        }
      >
        <SubPageSection description={t(remove ? 'removeSeedPhraseDescription' : 'verifySeedPhraseWarningBody')}>
          {required && (
            <Notice role="status" className="mb-3">
              {t('seedBackupRequiredBody')}
            </Notice>
          )}
          <SeedPhrasePlaceholder />
          {probeFailed && <ProtectorProbeErrorNotice className="mt-3" onRetry={retry} retrying={retrying} />}
          {authError && (
            <Notice errorId={authErrorId} tone="negative" role="alert" title={t('error')} className="mt-3">
              {authError}
            </Notice>
          )}
        </SubPageSection>

        <SeedPhrasePrivacyHero className="mt-auto pt-4" />
      </SubPageLayout>
    );
  }

  if (step === 'auth') {
    // Mobile vaults are protected by the 6-digit onboarding passcode, so they
    // get the numpad; extension/desktop use a typed password.
    if (isMobile()) {
      return (
        <SubPageLayout title={t('verifySeedPhrase')} onBack={back} data-testid="verify-seed-auth">
          <SubPageSection
            title={t('enterYourPasscode')}
            titleSize="md"
            description={t('verifySeedPhrasePasswordBody')}
          />
          <PasscodeEntry
            onSubmit={code => revealPhrase(code)}
            onChange={() => clearErrors()}
            errorId={errors.password?.type === 'submit-error' ? passwordErrorId : 'required'}
            error={errors.password?.message ?? null}
            isSubmitting={isRevealing}
            className="mt-auto pb-2"
          />
        </SubPageLayout>
      );
    }

    return (
      <SubPageLayout
        title={t('verifySeedPhrase')}
        onBack={back}
        data-testid="verify-seed-auth"
        footer={
          <Button
            className={actionButton}
            variant={ButtonVariant.Primary}
            title={t('continue')}
            disabled={isRevealing || !passwordValue}
            isLoading={isRevealing}
            onClick={handleSubmit(onPasswordSubmit)}
          />
        }
      >
        <SubPageSection title={t('enterPassword')} titleSize="md" description={t('verifySeedPhrasePasswordBody')}>
          {/* One password field and no submit button: Enter submits the form on its own. */}
          <form onSubmit={handleSubmit(onPasswordSubmit)}>
            <TextField
              {...passwordField}
              label={t('password')}
              id="verify-seed-phrase-password"
              type="password"
              placeholder="********"
              errorId={errors.password?.type === 'submit-error' ? passwordErrorId : 'required'}
              error={errors.password?.message}
              errorTestId="verify-seed-password-error"
              onChange={e => {
                passwordField.onChange(e);
                clearErrors();
              }}
            />
          </form>
        </SubPageSection>
      </SubPageLayout>
    );
  }

  if (step === 'review' && words.length === 12) {
    return (
      <SubPageLayout
        title={t('recoveryPhrase')}
        onBack={back}
        data-testid="verify-seed-review"
        footer={
          <Button
            className={actionButton}
            variant={ButtonVariant.Primary}
            title={t('continue')}
            onClick={() => setStep('quiz')}
          />
        }
      >
        <SubPageSection description={t(remove ? 'removeSeedPhraseWriteDown' : 'verifySeedPhraseReviewBody')}>
          {isGuardReady && (
            <>
              <SeedPhraseGrid words={words} masked={mask.masked} />

              <SeedRevealToggle className="mt-3 self-start" revealed={mask.revealed} onToggle={mask.toggle} />

              {!remove && (
                <Pill
                  className="mt-3 self-start"
                  icon={<AnimatedCopyIcon copied={copied} className="h-full w-full" />}
                  onClick={() => void copy()}
                  data-testid="verify-seed-copy"
                >
                  <CopyLabel copied={copied} copiedLabel={t('copied')}>
                    {t('copyToClipboard')}
                  </CopyLabel>
                </Pill>
              )}
            </>
          )}
        </SubPageSection>
      </SubPageLayout>
    );
  }

  return (
    <SubPageLayout title={t('verifySeedPhrase')} onBack={back} data-testid="verify-seed-quiz">
      <SubPageSection
        description={
          <>
            <p>{t('verifyMessagePrefix')}</p>
            <p>
              <Trans i18nKey="verifyMessageSuffix" components={{ b: <span className="font-bold text-ink" /> }} />
            </p>
          </>
        }
      />
      <ErrorLine errorId={authErrorId}>{authError}</ErrorLine>
      {isGuardReady && (
        <VerifySeedPhraseScreen
          seedPhrase={words}
          showIntro={false}
          onSubmit={onComplete}
          data-testid="verify-seed-phrase-prompt-flow"
        />
      )}
    </SubPageLayout>
  );
};

export default VerifySeedPhraseFlow;
