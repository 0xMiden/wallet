import React, { FC, useEffect, useId, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useOptionalAppEnv } from 'app/env';
import { IconName } from 'app/icons/v2';
import unlockArt from 'app/misc/unlock-art.webp';
import { type FlowAccent } from 'components/flow/accent';
import { PasscodeEntry } from 'components/PasscodeEntry';
import { Button, ButtonVariant, ErrorLine, IconButton, TextField } from 'components/ui';
import { isExtension, isMobile } from 'lib/platform';
import { getPlatformUnlockSupport } from 'lib/platform-auth/capabilities';
import type { PlatformAuthCredential, PlatformUnlockState } from 'lib/platform-auth/types';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { useWalletStore } from 'lib/store';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface WalletUnlockAuthResult {
  credential?: string;
  platformCredential?: PlatformAuthCredential;
}

export interface WalletUnlockAuthSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Left out, the title alone says what the passcode is for. */
  subtitle?: string;
  accent?: FlowAccent;
  submitting?: boolean;
  error?: string | null;
  errorId?: UserErrorId | null;
  errorDiagnostics?: UiEvidenceInput;
  onConfirm: (auth: WalletUnlockAuthResult) => Promise<void> | void;
  passwordTestId?: string;
  confirmTestId?: string;
  passkeyTestId?: string;
  screenKey?: string;
}

const EMPTY_PLATFORM_STATE: PlatformUnlockState = {
  available: false,
  hasPassword: false,
  credential: null
};

function isCanceledPasskeyError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'AbortError' || err.name === 'NotAllowedError');
}

/**
 * Standard wallet-unlock authentication drawer reusing the Unlock screen's artwork (not on mobile), password
 * field (with visibility toggle), passkey ceremony on eligible extension surfaces, and 6-digit
 * passcode keypad on mobile.
 */
export const WalletUnlockAuthSheet: FC<WalletUnlockAuthSheetProps> = ({
  open,
  onOpenChange,
  title,
  subtitle,
  accent = 'brand',
  submitting = false,
  error = null,
  errorId = null,
  errorDiagnostics,
  onConfirm,
  passwordTestId,
  confirmTestId,
  passkeyTestId,
  screenKey = 'wallet-unlock-auth'
}) => {
  const { t } = useTranslation();
  const passwordInputId = useId();
  const appEnv = useOptionalAppEnv();
  const platformUnlock = useWalletStore(s => s.platformUnlock);

  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<'passkeyCanceled' | 'passkeyUnlockFailed' | null>(null);
  const [platformState, setPlatformState] = useState<PlatformUnlockState>(EMPTY_PLATFORM_STATE);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const attemptRef = useRef(0);
  const flightAttemptRef = useRef<number | null>(null);
  const passkeyFlightAttemptRef = useRef<number | null>(null);
  const passkeyControllerRef = useRef<AbortController | null>(null);

  const abortPasskeyCeremony = () => {
    attemptRef.current += 1;
    passkeyControllerRef.current?.abort();
    passkeyControllerRef.current = null;
    if (passkeyFlightAttemptRef.current !== null) {
      if (flightAttemptRef.current === passkeyFlightAttemptRef.current) {
        flightAttemptRef.current = null;
      }
      passkeyFlightAttemptRef.current = null;
    }
  };

  const mobile = isMobile();
  const extension = isExtension();
  const platformSurfaceEligible = extension && !mobile && (appEnv.sidePanel || appEnv.confirmWindow);
  const canUsePlatform =
    platformSurfaceEligible &&
    platformState.available &&
    platformState.hasPassword &&
    Boolean(platformState.credential);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      passkeyControllerRef.current?.abort();
      passkeyControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setPasswordVisible(false);
      setPasskeyBusy(false);
      setPasskeyError(null);
      abortPasskeyCeremony();
      return;
    }
    if (!platformSurfaceEligible || typeof platformUnlock !== 'function') {
      setPlatformState(EMPTY_PLATFORM_STATE);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        if (!(await getPlatformUnlockSupport())) {
          if (!cancelled && mountedRef.current) setPlatformState(EMPTY_PLATFORM_STATE);
          return;
        }
        const result = await platformUnlock({ action: 'state' });
        if (cancelled || !mountedRef.current) return;
        setPlatformState(result.action === 'state' ? result.state : EMPTY_PLATFORM_STATE);
      } catch {
        if (!cancelled && mountedRef.current) {
          setPlatformState(EMPTY_PLATFORM_STATE);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, platformSurfaceEligible, platformUnlock]);

  const busy = submitting || passkeyBusy;
  const displayError = passkeyError ? t(passkeyError) : error;
  const displayErrorId = passkeyError === 'passkeyCanceled' ? null : passkeyError ? 'passkeyUnlockFailed' : errorId;

  const runConfirm = async (auth: WalletUnlockAuthResult) => {
    if (!openRef.current || !mountedRef.current || flightAttemptRef.current !== null || submitting) return;
    const attempt = ++attemptRef.current;
    flightAttemptRef.current = attempt;
    setPasskeyError(null);
    try {
      await onConfirm(auth);
    } finally {
      if (flightAttemptRef.current === attempt) {
        flightAttemptRef.current = null;
      }
      if (mountedRef.current) {
        setPassword('');
      }
    }
  };

  const releasePasskeyCeremony = (attempt: number, controller: AbortController) => {
    if (passkeyControllerRef.current === controller) {
      passkeyControllerRef.current = null;
    }
    if (passkeyFlightAttemptRef.current === attempt) {
      passkeyFlightAttemptRef.current = null;
    }
    if (flightAttemptRef.current === attempt) {
      flightAttemptRef.current = null;
    }
  };

  const handlePasskeyConfirm = async () => {
    const credential = platformState.credential;
    if (
      !openRef.current ||
      !mountedRef.current ||
      !canUsePlatform ||
      !credential ||
      flightAttemptRef.current !== null ||
      busy
    ) {
      return;
    }
    const attempt = ++attemptRef.current;
    passkeyFlightAttemptRef.current = attempt;
    flightAttemptRef.current = attempt;
    const controller = new AbortController();
    passkeyControllerRef.current = controller;
    setPasskeyBusy(true);
    setPasskeyError(null);
    let assertion: PlatformAuthCredential;
    try {
      assertion = await getPlatformCredential(credential.credentialId, credential.prfSalt, controller.signal);
    } catch (err) {
      releasePasskeyCeremony(attempt, controller);
      if (controller.signal.aborted || !mountedRef.current || !openRef.current || attemptRef.current !== attempt) {
        return;
      }
      setPasskeyBusy(false);
      setPasskeyError(isCanceledPasskeyError(err) ? 'passkeyCanceled' : 'passkeyUnlockFailed');
      return;
    }
    releasePasskeyCeremony(attempt, controller);
    if (controller.signal.aborted || !mountedRef.current || !openRef.current || attemptRef.current !== attempt) {
      return;
    }
    setPasskeyBusy(false);
    await runConfirm({ platformCredential: assertion });
  };

  return (
    <Drawer
      open={open}
      onOpenChange={next => {
        if (!next) {
          abortPasskeyCeremony();
          setPassword('');
          setPasswordVisible(false);
          setPasskeyBusy(false);
          setPasskeyError(null);
        }
        onOpenChange(next);
      }}
      screenKey={screenKey}
    >
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{title}</DrawerTitle>
        </DrawerHeader>

        <div className="flex flex-col gap-4 px-4 pb-6">
          <div className="flex flex-col items-center gap-2 text-center">
            {/* The keypad needs the height on a phone: with the art above it, its last row falls off the screen. */}
            {!mobile && <img src={unlockArt} alt="" draggable={false} className="h-auto w-36 select-none" />}
            {subtitle && <p className="text-body-sm text-muted">{subtitle}</p>}
          </div>

          {mobile ? (
            <PasscodeEntry
              subtitle={subtitle ? t('enterYourPasscode') : undefined}
              error={displayError}
              errorId={displayErrorId}
              errorDiagnostics={passkeyError ? undefined : errorDiagnostics}
              disabled={busy}
              isSubmitting={submitting}
              onChange={() => setPasskeyError(null)}
              onSubmit={code => void runConfirm({ credential: code })}
            />
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={event => {
                event.preventDefault();
                if (open && password.length > 0 && !busy) {
                  void runConfirm({ credential: password });
                }
              }}
            >
              <TextField
                id={passwordInputId}
                type={passwordVisible ? 'text' : 'password'}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                label={t('password')}
                aria-label={t('password')}
                placeholder={t('password')}
                autoComplete="current-password"
                autoFocus
                value={password}
                disabled={busy}
                clearable={false}
                onChange={event => {
                  setPassword(event.target.value);
                  setPasskeyError(null);
                }}
                trailing={
                  <IconButton
                    appearance="circle"
                    circleSize="32"
                    icon={passwordVisible ? IconName.EyeOff : IconName.Eye}
                    label={t(passwordVisible ? 'hide' : 'show')}
                    disabled={busy}
                    onClick={() => setPasswordVisible(prev => !prev)}
                  />
                }
                data-testid={passwordTestId}
              />

              <ErrorLine errorId={displayErrorId} errorDiagnostics={passkeyError ? undefined : errorDiagnostics}>
                {displayError}
              </ErrorLine>

              <Button
                type="submit"
                accent={accent}
                chunky
                title={t('continue')}
                isLoading={submitting}
                disabled={!open || password.length === 0 || busy}
                className="w-full max-w-none"
                data-testid={confirmTestId}
              />

              {canUsePlatform && (
                <Button
                  type="button"
                  variant={ButtonVariant.Secondary}
                  size="lg"
                  title={t('unlockWithPasskey')}
                  isLoading={passkeyBusy}
                  disabled={!open || busy}
                  className="w-full max-w-none"
                  data-testid={passkeyTestId}
                  onClick={() => void handlePasskeyConfirm()}
                />
              )}
            </form>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
};
