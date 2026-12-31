import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { openInFullPage, useAppEnv } from 'app/env';
import { usePlatformUnlock } from 'app/hooks/usePlatformUnlock';
import { ReactComponent as BreadLogo } from 'app/icons/brand/new-bread.svg';
import { Icon, IconName } from 'app/icons/v2';
import SimplePageLayout from 'app/layouts/SimplePageLayout';
import unlockArt from 'app/misc/unlock-art.webp';
import { armHomeReveal, dropWalletOpening, offerWalletOpening } from 'app/pages/home-reveal';
import { Button, ButtonVariant } from 'components/Button';
import { PasscodeScreen } from 'components/PasscodeScreen';
import { ErrorLine } from 'components/ui/ErrorLine';
import { TextField, type TextFieldElement } from 'components/ui/TextField';
import { consumePendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import { joinDots, startWalletOpening } from 'lib/animation';
import type { BiometricAvailability } from 'lib/biometric';
import { readLocalStorage, useLocalStorage, useMidenContext, writeLocalStorage } from 'lib/miden/front';
import { MidenSharedStorageKey } from 'lib/miden/types';
import { hapticLight } from 'lib/mobile/haptics';
import { claimLoadScreen, LOAD_SCREEN_ART } from 'lib/mobile/load-screen';
import { isDesktop, isExtension, isMobile } from 'lib/platform';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { navigate } from 'lib/woozie';

const BrandIcon = () => {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center gap-2">
      <BreadLogo style={{ width: 80, height: 'auto' }} />
      <span className="text-3xl font-semibold font-heading text-ink">{t('unlockBrandName')}</span>
    </div>
  );
};

async function isWalletLocked(): Promise<boolean> {
  const [{ useWalletStore }, { WalletStatus }] = await Promise.all([import('lib/store'), import('lib/shared/types')]);
  return useWalletStore.getState().status === WalletStatus.Locked;
}

async function consumeAndBuildPostUnlockRoute(skipPendingAlert = false): Promise<string> {
  if (skipPendingAlert) return '/';
  const pendingLink = await consumePendingAlertDeepLink().catch(() => null);
  if (!pendingLink?.route || pendingLink.route === '/') return '/';
  if (pendingLink.accountPublicKey) {
    try {
      const { useWalletStore } = await import('lib/store');
      const currentPub = useWalletStore.getState().currentAccount?.publicKey;
      if (currentPub && pendingLink.accountPublicKey !== currentPub) {
        const { useAlertsStore, flushAlertsPersistence } = await import('lib/alerts/store');
        const store = useAlertsStore.getState();
        if (!store.hydrated) {
          await store.hydrate();
        }
        useAlertsStore.getState().setPendingMismatchAccount(pendingLink.accountPublicKey);
        if (isExtension()) {
          await flushAlertsPersistence();
        }
      }
    } catch {
      // Ignore in standalone visual fixtures without full wallet stores
    }
  }
  return pendingLink.route;
}

const PASSCODE_LENGTH = 6;
const LOCK_TIME = 60_000;
const LAST_ATTEMPT = 3;

const checkTime = (i: number) => (i < 10 ? '0' + i : i);

const formatDuration = (ms: number) => {
  const diff = Math.max(ms, 0) / 1000;
  return `${checkTime(Math.floor(diff / 60))}:${checkTime(Math.floor(diff % 60))}`;
};

// The stored attempt count is failures plus one; each full three of it adds LOCK_TIME to the lockout.
const lockLevelOf = (attempt: number) => LOCK_TIME * Math.floor(attempt / 3);

const isLockedAt = (stamp: number, level: number, now: number) => now - stamp <= level;

const msLeft = (stamp: number, level: number, now: number) => stamp + level - now;

const getTimeLeft = (stamp: number, level: number) => formatDuration(msLeft(stamp, level, Date.now()));

interface StoredLockout {
  attempt: number;
  timelock: number;
  level: number;
  locked: boolean;
}

// What this window's own writes of the guess record could not store; 0 where nothing is held back.
interface LockoutFloor {
  attempt: number;
  timelock: number;
}

// Judged from storage, not a window's state: another window may have counted failures or armed a lockout
// since this one mounted, and a guess judged from the stale count would skip or shorten the lockout (#1192).
// The floor is merged in, so a window whose writes fail still judges from what it recorded itself.
const readStoredLockout = (floor: LockoutFloor): StoredLockout => {
  const attempt = Math.max(readLocalStorage<number>(MidenSharedStorageKey.PasswordAttempts, 1), floor.attempt);
  const timelock = Math.max(readLocalStorage<number>(MidenSharedStorageKey.TimeLock, 0), floor.timelock);
  const level = lockLevelOf(attempt);
  return { attempt, timelock, level, locked: isLockedAt(timelock, level, Date.now()) };
};

// A write that lands holds nothing back; one that fails keeps its value in the floor, so storage that
// cannot persist never makes guessing free.
const recordLockout = (floor: LockoutFloor, field: keyof LockoutFloor, value: number) => {
  const key = field === 'attempt' ? MidenSharedStorageKey.PasswordAttempts : MidenSharedStorageKey.TimeLock;
  floor[field] = writeLocalStorage(key, value) ? 0 : value;
};

/** Resets the stored guess record to no failures and no lockout, writing only a field that is not clear already. */
export const retireLockoutRecord = () => {
  if (readLocalStorage<number>(MidenSharedStorageKey.PasswordAttempts, 1) !== 1) {
    writeLocalStorage(MidenSharedStorageKey.PasswordAttempts, 1);
  }
  if (readLocalStorage<number>(MidenSharedStorageKey.TimeLock, 0) !== 0) {
    writeLocalStorage(MidenSharedStorageKey.TimeLock, 0);
  }
};

/**
 * Retires the guess record once this window's wallet is ready, whichever path unlocked it: a correct guess
 * whose window went away mid-call then leaves no phantom failure or provisional stamp behind (#1192).
 */
export const useRetireLockoutOnReady = (ready: boolean) => {
  useEffect(() => {
    if (ready) retireLockoutRecord();
  }, [ready]);
};

interface UnlockProps {
  openForgotPasswordInFullPage?: boolean;
}

const Unlock: FC<UnlockProps> = ({ openForgotPasswordInFullPage = false }) => {
  // The wallet is locked: Home plays its load-in again on the next unlock.
  useEffect(() => {
    armHomeReveal();
    dropWalletOpening();
  }, []);
  const reduceMotion = useReducedMotion();
  const passcodeRef = useRef<HTMLDivElement>(null);
  // Takes the dots apart again; set while they are one.
  const partDotsRef = useRef<(() => void) | null>(null);
  const { t } = useTranslation();
  const { unlock, platformUnlock } = useMidenContext();
  const { compact, sidePanel, confirmWindow } = useAppEnv();
  const { state: platformState } = usePlatformUnlock();
  const [platformError, setPlatformError] = useState<'passkeyCanceled' | 'passkeyUnlockFailed' | null>(null);
  const platformController = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const canUsePlatform =
    isExtension() &&
    platformState.available &&
    platformState.hasPassword &&
    Boolean(platformState.credential) &&
    (sidePanel || confirmWindow);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      platformController.current?.abort();
    };
  }, []);

  const [attempt, setAttempt] = useLocalStorage<number>(MidenSharedStorageKey.PasswordAttempts, 1);
  const [timelock, setTimeLock] = useLocalStorage<number>(MidenSharedStorageKey.TimeLock, 0);
  const lockLevel = lockLevelOf(attempt);

  // The live lockout stamp. setTimeLock is a new function every render, so the 1 s interval below is
  // re-created constantly, and a tick from before the render that armed a lockout still holds the old
  // `timelock` (0, or an earlier lockout's stamp). Read from its closure, that stamp would drive the
  // countdown (00:00 from a 0), or with no guess in flight have the tick adopt storage's lockout over an
  // expired one; it never clears the new stamp, which storage holds. Arming writes this first; the tick reads it.
  const timelockRef = useRef(timelock);
  // Empty while storage works; every read of the lockout merges it in (see readStoredLockout).
  const floorRef = useRef<LockoutFloor>({ attempt: 0, timelock: 0 });

  // HARDWARE UNLOCK STATE
  // Mobile & Desktop: tries hardware unlock (biometric/passcode) automatically
  // Fallback UI: passcode numpad on mobile, password form on extension/desktop
  const [hardwareUnlockAttempted, setHardwareUnlockAttempted] = useState(false);
  const [hardwareUnlockChecked, setHardwareUnlockChecked] = useState(false);
  // For hardware-only wallets (no password protector), show biometric-only UI
  const [isHardwareOnlyWallet, setIsHardwareOnlyWallet] = useState(false);
  // Mobile: a biometric-bound hardware key exists, so the keypad offers a Face ID / Touch ID key
  // that retries the same hardware unlock the mount effect tried first.
  const [hasBiometricKey, setHasBiometricKey] = useState(false);
  // Which sensor the key stands for, so it draws Face ID or a fingerprint rather than Face ID on
  // every device.
  const [biometryType, setBiometryType] = useState<BiometricAvailability['biometryType']>('none');

  // Use ref to prevent double unlock attempts (React 18 Strict Mode runs effects twice)
  const unlockInProgressRef = useRef(false);

  // One unlock() at a time across every path on this screen: the mount-time hardware attempt, the
  // keypad's biometric key and the passcode. Taken at the ENTRY of a path, never at the call:
  // submitPasscode can sleep 1-3s for the post-lockout throttle before reaching unlock(), and a
  // guard taken there leaves that window open to a biometric tap. Distinct from the ref above,
  // which is a one-shot latch against Strict Mode double-running the mount effect and is never
  // released - reusing it here would make every later attempt a no-op.
  const unlockInFlightRef = useRef(false);
  // One native Locked-to-Ready navigation. A second success cannot replace an alert route with Home.
  const nativeUnlockRoutedRef = useRef(false);
  const routeNativeUnlock = useCallback(async () => {
    if (nativeUnlockRoutedRef.current) return;
    nativeUnlockRoutedRef.current = true;
    navigate(await consumeAndBuildPostUnlockRoute(confirmWindow));
  }, [confirmWindow]);
  // The passcode path's share of the guard: the tick leaves a guess to its own catch or success, while a
  // hardware attempt in flight leaves the tick as it was.
  const guessInFlightRef = useRef(false);
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;
  const leavingForRecoveryRef = useRef(false);
  // An unlock takes this screen away as the vault opens, often before the call returns. Its last picture stays
  // for Home to open out of. Any other way off this screen (Forgot passcode) leaves nothing.
  useLayoutEffect(
    () => () => {
      const screen = passcodeRef.current;
      const unlocking = unlockInFlightRef.current || nativeUnlockRoutedRef.current;
      if (screen && unlocking && !leavingForRecoveryRef.current && !reduceMotionRef.current) {
        offerWalletOpening(startWalletOpening(screen));
      }
    },
    []
  );
  // The ref is the synchronous check-and-set; this is what the screen reads. Every path sets it
  // with the guard and clears it on every exit that does not navigate away, so the keypad, the
  // auto-submit and the password form all wait for the attempt in flight instead of starting one
  // the guard would silently refuse.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const beginUnlock = useCallback(() => {
    if (unlockInFlightRef.current) return false;
    unlockInFlightRef.current = true;
    return true;
  }, []);
  const endUnlock = useCallback(() => {
    unlockInFlightRef.current = false;
  }, []);
  const [biometricError, setBiometricError] = useState(false);

  // On mobile/desktop, try hardware unlock automatically on mount
  useEffect(() => {
    const tryHardwareUnlock = async () => {
      if (isExtension() || hardwareUnlockAttempted) {
        setHardwareUnlockChecked(true);
        return;
      }

      if (unlockInProgressRef.current) {
        console.log('[Unlock] Hardware unlock already in progress, skipping');
        return;
      }
      unlockInProgressRef.current = true;

      setHardwareUnlockAttempted(true);
      beginUnlock();
      setIsSubmitting(true);
      let navigated = false;

      try {
        if (isDesktop()) {
          const { hasHardwareKey } = await import('lib/desktop/secure-storage');
          const hasKey = await hasHardwareKey();
          console.log('[Unlock] Desktop hardware key available:', hasKey);

          if (hasKey) {
            console.log('[Unlock] Attempting desktop hardware unlock (Touch ID)...');
            const wasLocked = await isWalletLocked();
            await unlock();
            setAttempt(1);
            if (wasLocked) {
              await routeNativeUnlock();
              navigated = true;
            }
            return;
          }
        } else if (isMobile()) {
          const { hasHardwareKey, checkBiometricAvailability } = await import('lib/biometric');
          const hasKey = await hasHardwareKey();
          console.log('[Unlock] Mobile hardware key available:', hasKey);
          setHasBiometricKey(hasKey);
          if (hasKey) {
            // Only the glyph depends on this, so a failure to read the sensor must not stop the
            // unlock below: it keeps the default, and the key still works.
            try {
              setBiometryType((await checkBiometricAvailability()).biometryType);
            } catch (sensorErr) {
              console.log('[Unlock] Could not read the biometric sensor type:', sensorErr);
            }
          }

          if (hasKey) {
            console.log('[Unlock] Attempting mobile hardware unlock (biometric)...');
            const wasLocked = await isWalletLocked();
            await unlock();
            setAttempt(1);
            if (wasLocked) {
              await routeNativeUnlock();
              navigated = true;
            }
            return;
          }
        }
      } catch (err) {
        console.log('[Unlock] Hardware unlock failed or cancelled:', err);
        try {
          const { Vault } = await import('lib/miden/back/vault');
          const hasPassword = await Vault.hasPasswordProtector();
          if (!hasPassword) {
            console.log('[Unlock] Hardware-only wallet detected, showing biometric UI');
            setIsHardwareOnlyWallet(true);
          }
        } catch (checkErr) {
          console.log('[Unlock] Failed to check password protector:', checkErr);
        }
      } finally {
        endUnlock();
        if (!navigated) setIsSubmitting(false);
      }

      setHardwareUnlockChecked(true);
    };

    tryHardwareUnlock();
  }, [hardwareUnlockAttempted, confirmWindow, unlock, setAttempt, beginUnlock, endUnlock, routeNativeUnlock]);

  const [timeleft, setTimeleft] = useState(getTimeLeft(timelock, lockLevel));

  // Takes a stored lockout into this window, countdown included. It leaves the code alone: each caller
  // clears it when it shows its result, so a failure's dots empty with its shake, not before.
  const adoptLockout = useCallback(
    (lockout: StoredLockout) => {
      timelockRef.current = lockout.timelock;
      setTimeLock(lockout.timelock);
      setAttempt(lockout.attempt);
      setTimeleft(getTimeLeft(lockout.timelock, lockout.level));
    },
    [setTimeLock, setAttempt]
  );

  const [code, setCode] = useState('');
  // Extension-only: the vault is protected by a full password, not a passcode.
  const [password, setPassword] = useState('');
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [isError, setIsError] = useState(false);
  // Counts failed attempts (a rejected passcode, a failed biometric retry); each new value shakes
  // the dots once.
  const [errorCount, setErrorCount] = useState(0);

  const isDisabled = useMemo(() => isLockedAt(timelock, lockLevel, Date.now()), [timelock, lockLevel]);
  // What the live region says while a lockout runs, captured whenever it is re-derived: when the
  // lockout starts, when this screen mounts, and on each biometric failure or retry during it.
  // Never on a clock tick (see `announcement`). Synchronous by design: an effect writing this into
  // state would leave the transition render announcing the previous capture. `afterFailure` records
  // what the transition was, which is also why reading `biometricError` here is real work rather
  // than a dependency the body ignores (which `yarn lint` rejects). `t` stays out, so its identity
  // cannot re-read the clock.
  const lockout = useMemo(
    () => (isDisabled ? { leftMs: msLeft(timelock, lockLevel, Date.now()), afterFailure: biometricError } : null),
    [isDisabled, biometricError, timelock, lockLevel]
  );

  // A failure from before or during a lockout is not what the screen means once the lockout ends:
  // the line would read "incorrect passcode" (or, on the password form, "incorrect password") at the
  // moment the wallet becomes usable again, and the live region would announce it. Cleared on the
  // transition, not on the interval's tick: `timelock` outlives its lockout (no success path resets
  // it), so the tick clears a stale stamp once with no lockout on screen. No errorCount bump, so
  // nothing shakes. The mount run is a no-op: both flags start false.
  useEffect(() => {
    if (!isDisabled) {
      setIsError(false);
      setBiometricError(false);
    }
  }, [isDisabled]);

  const submitPasscode = useCallback(
    async (passcode: string) => {
      if (isSubmitting) return;
      // The fast path: a window another one locked refuses at once, instead of sleeping 1-3s first.
      const stored = readStoredLockout(floorRef.current);
      if (stored.locked) {
        adoptLockout(stored);
        setCode('');
        return;
      }
      if (!beginUnlock()) return;
      guessInFlightRef.current = true;
      if (passcodeRef.current && !reduceMotion) partDotsRef.current = joinDots(passcodeRef.current);
      setIsSubmitting(true);
      setIsError(false);
      setBiometricError(false);

      let provisionalStamp: number | null = null;
      // Everything that can throw after the take sits in this try, so the finally always releases it.
      try {
        if (stored.attempt > LAST_ATTEMPT) await new Promise(res => setTimeout(res, Math.random() * 2000 + 1000));

        // The final check and the record are one synchronous step right before unlock(), so another window
        // checking while this guess is in flight finds it counted, and at the threshold locked out (#1192).
        const preUnlock = readStoredLockout(floorRef.current);
        if (preUnlock.locked) {
          partDotsRef.current?.();
          adoptLockout(preUnlock);
          setCode('');
          setIsSubmitting(false);
          return;
        }
        // Not through this window's state: that would disable its own form while a correct guess at the
        // threshold is still in flight. Success resets the count, which makes the provisional stamp inert.
        recordLockout(floorRef.current, 'attempt', preUnlock.attempt + 1);
        if (preUnlock.attempt >= LAST_ATTEMPT) {
          provisionalStamp = Date.now();
          recordLockout(floorRef.current, 'timelock', provisionalStamp);
        }

        const extension = isExtension();
        const wasLocked = !extension && (await isWalletLocked());
        await unlock(passcode);

        floorRef.current = { attempt: 0, timelock: 0 };
        setAttempt(1);
        // On mobile/desktop, don't reload - the backend state is already updated in-process.
        // On extension, preserve any pending alert deep-link across reload without letting background observers race-consume it.
        // Home is only this Locked-to-Ready claim; an already-Ready startup keeps its current URL.
        if (!extension) {
          if (wasLocked) {
            await routeNativeUnlock();
          } else {
            setIsSubmitting(false);
          }
        } else {
          const postUnlockRoute = await consumeAndBuildPostUnlockRoute(confirmWindow);
          if (!confirmWindow && postUnlockRoute !== '/') {
            window.location.hash = `#${postUnlockRoute}`;
          }
          window.location.reload();
        }
      } catch (err) {
        // Re-stamped at the failure, so the tier runs in full from it, but only over this guess's own
        // provisional stamp: a different one is another window's lockout (#1192).
        if (provisionalStamp !== null && readStoredLockout(floorRef.current).timelock === provisionalStamp) {
          recordLockout(floorRef.current, 'timelock', Date.now());
        }
        adoptLockout(readStoredLockout(floorRef.current));

        console.error(err);

        partDotsRef.current?.();
        await new Promise(res => setTimeout(res, 300));
        setIsError(true);
        setErrorCount(count => count + 1);
        setCode('');
        setIsSubmitting(false);
      } finally {
        guessInFlightRef.current = false;
        endUnlock();
      }
    },
    [
      isSubmitting,
      unlock,
      setAttempt,
      beginUnlock,
      endUnlock,
      adoptLockout,
      confirmWindow,
      routeNativeUnlock,
      reduceMotion
    ]
  );

  useEffect(() => {
    if (code.length === PASSCODE_LENGTH && !isSubmitting) {
      const timer = setTimeout(() => {
        submitPasscode(code);
      }, 150);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [code, isSubmitting, submitPasscode]);

  const handleDigit = useCallback(
    (digit: string) => {
      if (isDisabled || isSubmitting) return;
      if (isError) setIsError(false);
      if (biometricError) setBiometricError(false);
      setCode(prev => (prev.length >= PASSCODE_LENGTH ? prev : prev + digit));
    },
    [isDisabled, isSubmitting, isError, biometricError]
  );

  const handleDelete = useCallback(() => {
    if (isDisabled || isSubmitting) return;
    if (isError) setIsError(false);
    if (biometricError) setBiometricError(false);
    setCode(prev => prev.slice(0, -1));
  }, [isDisabled, isSubmitting, isError, biometricError]);

  const onForgotPasswordClick = useCallback(() => {
    leavingForRecoveryRef.current = true;
    dropWalletOpening();
    if (openForgotPasswordInFullPage) {
      navigate('/forgot-password-info');
      openInFullPage();
      if (compact) {
        window.close();
      }
    } else {
      navigate('/forgot-password-info');
    }
  }, [openForgotPasswordInFullPage, compact]);

  const onPasswordSubmit = useCallback(
    (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!password || isDisabled || isSubmitting) return;
      submitPasscode(password);
    },
    [password, isDisabled, isSubmitting, submitPasscode]
  );

  const onPasswordChange = useCallback(
    (e: React.ChangeEvent<TextFieldElement>) => {
      if (isError) setIsError(false);
      setPassword(e.target.value);
    },
    [isError]
  );

  const onPlatformUnlock = useCallback(async () => {
    const credential = platformState.credential;
    if (!canUsePlatform || !credential || !beginUnlock()) return;
    const controller = new AbortController();
    platformController.current = controller;
    setIsSubmitting(true);
    setPlatformError(null);
    setIsError(false);
    try {
      const assertion = await getPlatformCredential(credential.credentialId, credential.prfSalt, controller.signal);
      controller.signal.throwIfAborted();
      if (!mounted.current) return;
      await platformUnlock({ action: 'unlock', ...assertion });
      if (mounted.current) {
        retireLockoutRecord();
        setAttempt(1);
        const postUnlockRoute = await consumeAndBuildPostUnlockRoute(confirmWindow);
        if (isExtension() && !confirmWindow && postUnlockRoute !== '/') {
          window.location.hash = `#${postUnlockRoute}`;
        }
        // Keep the current route, including a confirmation window's request ID.
        window.location.reload();
      }
    } catch (cause) {
      if (mounted.current) {
        setPlatformError(
          cause instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(cause.name)
            ? 'passkeyCanceled'
            : 'passkeyUnlockFailed'
        );
      }
    } finally {
      platformController.current = null;
      endUnlock();
      if (mounted.current) setIsSubmitting(false);
    }
  }, [platformState.credential, canUsePlatform, beginUnlock, endUnlock, platformUnlock, setAttempt, confirmWindow]);

  const onRetryHardwareUnlock = useCallback(async () => {
    if (!beginUnlock()) return;
    setIsSubmitting(true);
    // The latest failure is what the screen shows, whichever path it came from.
    setIsError(false);
    setBiometricError(false);
    let navigated = false;
    try {
      const wasLocked = await isWalletLocked();
      await unlock();
      setAttempt(1);
      if (wasLocked) {
        await routeNativeUnlock();
        navigated = true;
      }
    } catch (err) {
      console.log('[Unlock] Hardware unlock retry failed:', err);
      // A cancelled prompt lands here too. Say so on screen: the key is tappable on every unlock
      // now, and a retry that fails silently reads as a key that does nothing. Like a rejected
      // passcode it clears the code and shakes the dots once.
      setBiometricError(true);
      setErrorCount(count => count + 1);
      setCode('');
    } finally {
      endUnlock();
      if (!navigated) setIsSubmitting(false);
    }
  }, [unlock, setAttempt, beginUnlock, endUnlock, routeNativeUnlock]);

  useEffect(() => {
    const interval = setInterval(() => {
      const stamp = timelockRef.current;
      // This window's own attempt can be stale (level 0) while it armed from a stored count another
      // window pushed up, so expiry is judged from the stored attempt, not this window's (#1192).
      const stored = readStoredLockout(floorRef.current);
      // Only a stamp that has run out is cleared, and only once, so an idle screen writes nothing. A guess in
      // flight is left to its own catch or success: its provisional stamp is not a lockout (#1192).
      if (!guessInFlightRef.current && stamp !== 0 && !isLockedAt(stamp, stored.level, Date.now())) {
        if (stored.timelock === stamp) {
          // Only the stamp this window saw: another window may have armed a newer lockout since (#1192).
          timelockRef.current = 0;
          setTimeLock(0);
        } else {
          // Storage no longer holds this stamp: adopt it, or isDisabled stays frozen on an expired
          // value with nothing left to trigger the re-render that would clear it (#1192).
          adoptLockout(stored);
          return;
        }
      }
      setTimeleft(getTimeLeft(stamp, stored.level));
    }, 1_000);

    return () => {
      clearInterval(interval);
    };
  }, [setTimeLock, adoptLockout]);

  const unlockErrorVisible = hardwareUnlockChecked || isExtension();
  useUserVisibleError(
    unlockErrorVisible && isHardwareOnlyWallet && biometricError ? 'biometricFailed' : null,
    'inline'
  );
  useUserVisibleError(
    unlockErrorVisible && !isHardwareOnlyWallet && !isMobile()
      ? isDisabled
        ? 'unlockPasswordErrorDelay'
        : isError
          ? 'incorrectPassword'
          : null
      : null,
    'passcode'
  );

  const showsPasscode = isMobile() && hardwareUnlockChecked && !isHardwareOnlyWallet;
  // On a cold start the load screen is still up: its art moves to its place here as the keys come in.
  useLayoutEffect(() => {
    if (showsPasscode && passcodeRef.current) claimLoadScreen(passcodeRef.current);
  }, [showsPasscode]);

  // Wait for hardware unlock check to complete before showing passcode UI
  if (!hardwareUnlockChecked && !isExtension()) {
    return (
      <div className="h-full" data-app-loading="unlock">
        <SimplePageLayout icon={<BrandIcon />}>
          <div className="flex items-center justify-center h-32" />
        </SimplePageLayout>
      </div>
    );
  }

  // Hardware-only wallet (no password protector) — biometric retry UI
  if (isHardwareOnlyWallet) {
    return (
      <SimplePageLayout icon={<BrandIcon />}>
        <div className="w-full max-w-sm mx-auto my-8" style={{ padding: '0px 32px' }}>
          <div className="text-center mb-6">
            <h2 className="text-xl font-semibold mb-2">{t('biometricUnlockRequired')}</h2>
            <p className="text-muted text-sm">{t('biometricUnlockRequiredDescription')}</p>
            {biometricError && (
              <p role="alert" className="mt-2 text-sm text-negative-ink">
                {t('biometricFailed')}
              </p>
            )}
          </div>
          <Button
            id="retry-biometric"
            title={t('tryAgain')}
            variant={ButtonVariant.Primary}
            onClick={onRetryHardwareUnlock}
            isLoading={isSubmitting}
            disabled={isSubmitting}
            className="w-full mb-3"
          />
          <Button
            id="reset-wallet"
            title={t('resetWallet')}
            variant={ButtonVariant.Ghost}
            onClick={onForgotPasswordClick}
            className="w-full"
          />
        </div>
      </SimplePageLayout>
    );
  }

  // Extension/desktop wallets are protected by a full password (set during
  // onboarding — passcodes are mobile-only), so unlock is a password form:
  // the 6-digit numpad can't type one.
  if (!isMobile()) {
    const passwordSubtitle = isDisabled
      ? `${t('unlockPasswordErrorDelay')} ${timeleft}`
      : isError
        ? t('incorrectPassword')
        : null;

    return (
      <div className="bg-app-bg h-full overflow-y-auto" data-testid="unlock-password">
        <div className="min-h-full flex flex-col items-center px-6 pt-7 pb-8">
          <div className="flex flex-col items-center w-full shrink-0">
            <img src={unlockArt} alt="" draggable={false} className="w-63 h-auto select-none" />
            <h1 className="mt-1 max-w-full text-center text-hero-value text-[40px] leading-11 font-bold tracking-[-0.8px] text-balance break-words text-title-ink">
              {t('unlockWelcomeBack')}
            </h1>
          </div>

          <form className="w-full max-w-92.5 flex flex-col mt-8" onSubmit={onPasswordSubmit}>
            <TextField
              id="unlock-password"
              enterKeyHint="go"
              type={isPasswordVisible ? 'text' : 'password'}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-label={t('password')}
              value={password}
              placeholder={t('enterPassword')}
              autoFocus
              disabled={isDisabled}
              className="font-heading font-bold"
              containerClassName="[&>div:focus-within]:bg-surface-solid [&>div]:pl-5 [&>div]:pr-3.5 [&>div:focus-within]:ring-[1.5px] [&>div:focus-within]:[--tw-ring-color:var(--color-border)]!"
              trailing={
                <button
                  type="button"
                  aria-label={t(isPasswordVisible ? 'hidePassword' : 'showPassword')}
                  className="flex size-9 items-center justify-center text-muted"
                  onClick={() => setIsPasswordVisible(prev => !prev)}
                >
                  <Icon name={isPasswordVisible ? IconName.EyeOff : IconName.Eye} fill="currentColor" />
                </button>
              }
              onChange={onPasswordChange}
            />
            <p
              data-testid="unlock-error"
              aria-live="polite"
              className="my-1 min-h-4 text-caption leading-4 text-negative-ink"
            >
              {passwordSubtitle}
            </p>
            <Button
              type="submit"
              title={t('unlock')}
              chunky
              className="w-full max-w-none"
              isLoading={isSubmitting}
              disabled={!password || isDisabled || isSubmitting}
            />
          </form>

          {canUsePlatform && (
            <Button
              variant={ButtonVariant.Secondary}
              title={t('unlockWithPasskey')}
              onClick={onPlatformUnlock}
              disabled={isSubmitting}
              className="mt-3"
            />
          )}
          <ErrorLine errorId={platformError === 'passkeyCanceled' ? null : platformError} className="mt-3">
            {platformError && t(platformError)}
          </ErrorLine>

          <button
            id="forgot-password"
            type="button"
            onClick={onForgotPasswordClick}
            className="mt-7 font-heading text-base font-semibold text-muted"
          >
            {t('forgotPassword')}
          </button>
        </div>
      </div>
    );
  }

  // What a screen reader hears. It changes only when the STATE does, never on a clock tick: the
  // visible countdown below re-renders every second, and inside a live region that re-announced
  // the remaining time sixty times a minute. So it carries the time left as captured at the last
  // transition - the sentence ends where the duration goes, so dropping it would announce
  // "...blocked for". A failed biometric attempt is announced WITH the lockout, never instead of
  // it: the countdown is aria-hidden, so a region naming only the failure would leave a screen
  // reader with no way to learn the wallet is locked or for how long.
  const announcement =
    lockout === null
      ? undefined
      : lockout.afterFailure
        ? `${t('biometricFailed')} ${t('unlockPasswordErrorDelay')} ${formatDuration(lockout.leftMs)}`
        : `${t('unlockPasswordErrorDelay')} ${formatDuration(lockout.leftMs)}`;
  const subtitle = isDisabled
    ? `${t('unlockPasswordErrorDelay')} ${timeleft}`
    : isError
      ? t('incorrectPasscode')
      : biometricError
        ? t('biometricFailed')
        : t('enterYour6DigitCode');

  return (
    <PasscodeScreen
      screenRef={passcodeRef}
      data-testid="unlock-passcode"
      art={LOAD_SCREEN_ART}
      title={t('enterYourPasscode')}
      message={subtitle}
      announcement={announcement}
      errorId={isDisabled ? 'unlockPasswordErrorDelay' : isError ? 'incorrectPasscode' : 'biometricFailed'}
      isError={isDisabled || isError || biometricError}
      filled={code.length}
      length={PASSCODE_LENGTH}
      errorKey={errorCount}
      onDigit={handleDigit}
      onDelete={handleDelete}
      onBiometric={hasBiometricKey ? onRetryHardwareUnlock : undefined}
      biometryType={biometryType}
      // A press that will be dropped must not look accepted. Entry is refused through a lockout and
      // while any attempt runs; the biometric key only while one runs - it stays usable in a lockout.
      disabled={isDisabled || isSubmitting}
      biometricDisabled={isSubmitting}
      action={
        // Centred under the keypad, where the iOS lock screen keeps its secondary action: in reach,
        // but past the last key row, so it is not hit while a code is typed.
        <button
          id="forgot-password"
          type="button"
          onClick={() => {
            hapticLight();
            onForgotPasswordClick();
          }}
          className="min-h-11 px-3 font-heading text-[15px] font-bold text-accent-tint-ink outline-none rounded-full focus-visible:ring-2 focus-visible:ring-accent-primary"
        >
          {t('forgotPasscode')}
        </button>
      }
    />
  );
};

export default Unlock;
