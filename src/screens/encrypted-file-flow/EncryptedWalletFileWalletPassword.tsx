import React, { useCallback, useMemo, useRef, useState } from 'react';

import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';

import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { ProtectorProbeErrorNotice } from 'components/ProtectorProbeErrorNotice';
import { CheckboxConsent } from 'components/ui/Checkbox';
import { IconButton } from 'components/ui/IconButton';
import { Notice } from 'components/ui/Notice';
import { SubPageLayout, SubPageSection } from 'components/ui/SubPageLayout';
import { TextField, TextFieldElement } from 'components/ui/TextField';
import { WalletUnlockAuthSheet } from 'components/WalletUnlockAuthSheet';
import { getCurrentLocale } from 'lib/i18n/core';
import { isExcludedFromWalletFile } from 'lib/miden/backup-file';
import { useLocalStorage, useMidenContext } from 'lib/miden/front';
import { isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

const SUBMIT_ERROR_TYPE = 'submit-error';
const LOCK_TIME = 60_000;

type FormData = {
  password: string;
};

const LAST_ATTEMPT = 3;

const checkTime = (i: number) => (i < 10 ? '0' + i : i);

const getTimeLeft = (start: number, end: number) => {
  const isPositiveTime = start + end - Date.now() < 0 ? 0 : start + end - Date.now();
  const diff = isPositiveTime / 1000;
  const seconds = Math.floor(diff % 60);
  const minutes = Math.floor(diff / 60);
  return `${checkTime(minutes)}:${checkTime(seconds)}`;
};

// Intl rejects the underscore tags (en_GB) getCurrentLocale returns.
const formatNameList = (names: string[]) =>
  new Intl.ListFormat(getCurrentLocale().replace('_', '-'), { type: 'conjunction' }).format(names);

export interface EncryptedWalletFileWalletPasswordProps {
  onGoNext: () => void;
  onGoBack: () => void;
  onPasswordChange: (value: string) => void;
  walletPassword?: string;
}

const EncryptedWalletFileWalletPassword: React.FC<EncryptedWalletFileWalletPasswordProps> = ({
  onGoNext,
  onPasswordChange,
  walletPassword
}) => {
  const { unlock } = useMidenContext();
  const { t } = useTranslation();
  // The exporter drops these records by the same rule, so the notice matches the file.
  const accounts = useWalletStore(s => s.accounts);
  const excludedAccounts = useMemo(() => accounts.filter(isExcludedFromWalletFile), [accounts]);
  const guardianAccounts = useMemo(
    () => accounts.filter(account => account.type === WalletType.Guardian && !isExcludedFromWalletFile(account)),
    [accounts]
  );
  const {
    setError,
    clearErrors,
    formState: { errors }
  } = useForm<FormData>();
  // This form submits directly (not via react-hook-form's handleSubmit), so
  // formState.isSubmitting never flips true; track the in-flight state ourselves
  // so the guard, the loading spinner, and PasscodeEntry's auto-submit all work.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [passcodeOpen, setPasscodeOpen] = useState(false);
  const unlockAttemptRef = useRef(0);
  const { hasHardwareProtector, probeFailed, retrying, retry } = useHardwareProtector();
  const [attempt, setAttempt] = useLocalStorage<number>('TridentSharedStorageKey.PasswordAttempts', 1);
  const [timelock, setTimeLock] = useLocalStorage<number>('TridentSharedStorageKey.TimeLock', 0);
  const lockLevel = LOCK_TIME * Math.floor(attempt / 3);
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const onPasswordVisibilityToggle = useCallback(() => {
    setIsPasswordVisible(prev => !prev);
  }, []);
  const [timeleft, setTimeleft] = useState(getTimeLeft(timelock, lockLevel));

  const isDisabled = useMemo(() => Date.now() - timelock <= lockLevel, [timelock, lockLevel]);

  const onSubmit = useCallback(
    async (passcode?: string) => {
      if (isSubmitting) return;
      const currentAttempt = ++unlockAttemptRef.current;
      setIsSubmitting(true);

      clearErrors('password');
      try {
        if (!hasHardwareProtector && attempt > LAST_ATTEMPT)
          await new Promise(res => setTimeout(res, Math.random() * 2000 + 1000));
        // A hardware wallet is asked once, when the export reads the vault key.
        if (!hasHardwareProtector) await unlock((passcode ?? walletPassword)!);
        if (unlockAttemptRef.current !== currentAttempt) return;

        setAttempt(1);
        setPasscodeOpen(false);
        onGoNext();
      } catch (err: any) {
        // Always record failed attempts and lockout even if the sheet closed mid-unlock.
        if (!hasHardwareProtector) {
          if (attempt >= LAST_ATTEMPT) {
            setTimeLock(Date.now());
            // The page says how long the wait is.
            if (unlockAttemptRef.current === currentAttempt) setPasscodeOpen(false);
          }
          setAttempt(attempt + 1);
          setTimeleft(getTimeLeft(Date.now(), LOCK_TIME * Math.floor((attempt + 1) / 3)));
        }

        console.error(err);

        // Human delay.
        await new Promise(res => setTimeout(res, 300));
        if (unlockAttemptRef.current !== currentAttempt) return;
        setError('password', { type: SUBMIT_ERROR_TYPE, message: err.message });
        setIsSubmitting(false);
      }
    },
    [
      isSubmitting,
      clearErrors,
      setError,
      unlock,
      attempt,
      setAttempt,
      setTimeLock,
      onGoNext,
      walletPassword,
      hasHardwareProtector
    ]
  );

  // Non-hardware mobile wallets are protected by the 6-digit onboarding passcode, so they unlock with the numpad, in
  // the wallet's unlock sheet; extension/desktop use a typed password.
  const usePasscodeEntry = isMobile() && hasHardwareProtector === false;

  const continueEnabled = hasHardwareProtector
    ? !!confirmed && !isSubmitting
    : !isDisabled && !!confirmed && (usePasscodeEntry || !!walletPassword) && !isSubmitting;

  const handleEnterKey = useCallback(
    (e: React.KeyboardEvent<TextFieldElement>) => {
      if (e.key !== 'Enter') return;
      // Always swallowed: this step is now a page inside the flow's own form, whose submit
      // handler only clears errors. Enter submits exactly when the button would.
      e.preventDefault();
      if (continueEnabled) onSubmit();
    },
    [onSubmit, continueEnabled]
  );

  // Still this step's frame, so the flow's title and back stay: it draws the flow's only header.
  if (probeFailed) {
    return (
      <SubPageLayout data-testid="encrypted-file-wallet-password">
        <ProtectorProbeErrorNotice onRetry={retry} retrying={retrying} />
      </SubPageLayout>
    );
  }

  // The frame renders while the protector check runs, so the flow's title and back are there from
  // the first frame; the body waits.
  if (hasHardwareProtector === null) {
    return <SubPageLayout data-testid="encrypted-file-wallet-password">{null}</SubPageLayout>;
  }

  return (
    // A page on the shared frame: the header, the 16px margin and the pinned action all come from
    // the layout, and the flow above hands it the title and the back.
    <SubPageLayout
      data-testid="encrypted-file-wallet-password"
      // The title takes focus only where no field does: the desktop password field autofocuses.
      // This is what focuses the title under a host that does not.
      focusTitleOnMount={isMobile() || hasHardwareProtector}
      footer={
        <Button
          className="flex-1 max-w-none"
          variant={ButtonVariant.Primary}
          data-testid="encrypted-file-wallet-password-submit"
          title={t('continue')}
          disabled={!continueEnabled}
          onClick={() => {
            if (!usePasscodeEntry) {
              onSubmit();
              return;
            }
            clearErrors('password');
            setPasscodeOpen(true);
          }}
          isLoading={isSubmitting && !usePasscodeEntry}
        />
      }
    >
      <SubPageSection
        description={t(
          hasHardwareProtector
            ? 'encryptedWalletFileDescriptionExportAuth'
            : usePasscodeEntry
              ? 'encryptedWalletFilePasscodeNeeded'
              : 'encryptedWalletFileDescription'
        )}
      >
        {!hasHardwareProtector && !usePasscodeEntry && (
          <TextField
            type={isPasswordVisible ? 'text' : 'password'}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            label={t('password')}
            value={walletPassword}
            disabled={isDisabled}
            placeholder={t('enterPassword')}
            trailing={
              <IconButton
                icon={isPasswordVisible ? IconName.EyeOff : IconName.Eye}
                label={t(isPasswordVisible ? 'hide' : 'show')}
                onClick={onPasswordVisibilityToggle}
              />
            }
            onChange={e => onPasswordChange(e.target.value)}
            onKeyDown={handleEnterKey}
            autoFocus={!isMobile()}
            error={errors.password?.message}
            errorId="raw_encrypted_file_unlock_failed"
            data-testid="encrypted-file-wallet-password-input"
          />
        )}
      </SubPageSection>

      {excludedAccounts.length > 0 && (
        <Notice
          tone="warning"
          title={t('encryptedWalletFileExcludedTitle', {
            accountNames: formatNameList(excludedAccounts.map(account => account.name))
          })}
          data-testid="encrypted-file-excluded-accounts"
        >
          {t('encryptedWalletFileExcludedDesc')}
        </Notice>
      )}

      {guardianAccounts.length > 0 && (
        <Notice
          tone="warning"
          title={t('encryptedWalletFileGuardianTitle', {
            accountNames: formatNameList(guardianAccounts.map(account => account.name))
          })}
          data-testid="encrypted-file-guardian-accounts"
        >
          {t('encryptedWalletFileGuardianDesc')}
        </Notice>
      )}

      <CheckboxConsent
        checked={confirmed}
        onCheckedChange={setConfirmed}
        data-testid="encrypted-file-wallet-password-consent"
      >
        {t('encryptedWalletFileConfirmation')}
      </CheckboxConsent>

      {!hasHardwareProtector && isDisabled && (
        <Notice errorId="unlockPasswordErrorDelay" tone="negative" role="alert" title={t('error')}>
          {`${t('unlockPasswordErrorDelay')} ${timeleft}`}
        </Notice>
      )}

      {usePasscodeEntry && (
        <WalletUnlockAuthSheet
          open={passcodeOpen}
          onOpenChange={nextOpen => {
            if (!nextOpen && passcodeOpen) {
              unlockAttemptRef.current += 1;
              setIsSubmitting(false);
            }
            setPasscodeOpen(nextOpen);
          }}
          title={t('enterYourPasscode')}
          submitting={isSubmitting}
          error={errors.password?.message ?? null}
          errorId="raw_encrypted_file_unlock_failed"
          onConfirm={({ credential = '' }) => {
            // The export at the end of the flow reads the passcode from here.
            onPasswordChange(credential);
            return onSubmit(credential);
          }}
          screenKey="encrypted-file-passcode"
        />
      )}
    </SubPageLayout>
  );
};

export default EncryptedWalletFileWalletPassword;
