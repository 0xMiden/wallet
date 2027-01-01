import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { englishWordlist as wordslist, generateMnemonic } from '@miden/hd-key';
import { formatMnemonic } from 'app/defaults';
import { markOnboardingFinishing, navigateOnFromOnboarding } from 'app/onboarding-finish';
import { setOnboardingRegistrationActive } from 'app/templates/onboarding-registration';
import { OnboardingNetwork } from 'app/templates/OnboardingNetwork';
import { noteNewWallet } from 'lib/borrow/scan-marks';
import { forgetCarriedMainnetAccessCode } from 'lib/carried-mainnet-code';
import { canHandoffToSidePanel, postOnboardingRoute } from 'lib/extension/side-panel-handoff';
import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import type { DecryptedWalletFile } from 'lib/miden/backup-file';
import { useMidenContext } from 'lib/miden/front';
import { parsePrivateKeyPair } from 'lib/miden/guardian/private-key-pair';
import { useGuardianProbe } from 'lib/miden/guardian/use-guardian-probe';
import { prepareMainnet, waitForMainnetPreparation } from 'lib/miden/prepare-mainnet';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { getTestNetworkNameKey, hasDeveloperNetworkChoice } from 'lib/miden-chain/effective-endpoints';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isDesktop, isMobile } from 'lib/platform';
import { getPlatformUnlockSupport } from 'lib/platform-auth/capabilities';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { hasMainnetLaunched } from 'lib/remote-config/values';
import { hasTelemetryChoice } from 'lib/settings/helpers';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { fetchStateFromBackend } from 'lib/store/hooks/useIntercomSync';
import { beginFlow, classifyError, FlowHandle } from 'lib/telemetry';
import { TelemetryStep } from 'lib/telemetry/types';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { seedWalletPrompt, WalletPromptType } from 'lib/wallet-prompts';
import { listen, navigate, useLocation } from 'lib/woozie';
import {
  errorToMessage,
  isGuardianNotFound,
  isGuardianRecoveryRefusal,
  isMainnetAccessCodeRejected
} from 'screens/onboarding/error-message';
import { OnboardingFlow } from 'screens/onboarding/navigator';
import { NO_GUARDIAN_ID, OnboardingAction, OnboardingStep, OnboardingType, WalletType } from 'screens/onboarding/types';

/**
 * Check if hardware security is available for vault key protection.
 * On desktop/mobile, this checks for Secure Enclave/TPM/TEE availability.
 */
async function checkHardwareSecurityAvailable(): Promise<boolean> {
  if (!isDesktop() && !isMobile()) {
    return false;
  }

  try {
    if (isDesktop()) {
      const ss = await import('lib/desktop/secure-storage');
      return await ss.isHardwareSecurityAvailable();
    }
    if (isMobile()) {
      const hs = await import('lib/biometric');
      return await hs.isHardwareSecurityAvailable();
    }
  } catch (error) {
    console.log('[Welcome] Hardware security check failed:', error);
    return false;
  }
  return false;
}

const READY_WAIT_BUDGET_MS = 5_000;
const READY_POLL_INTERVAL_MS = 100;

/**
 * Where a finished onboarding goes next.
 *
 * The telemetry consent prompt is a one-time detour in front of `destination`,
 * taken only while the user has never answered it — asking is worth one screen,
 * re-asking someone who has already decided is not, which is what
 * `hasTelemetryChoice()` rules out. The prompt continues to `destination`'s own
 * route itself, so Chrome's chain stays create → consent → /finish-side-panel.
 *
 * Only ever called once the wallet exists: a user who has not got a wallet, or
 * whose creation failed, is not asked at all.
 */
function postCreationRoute(destination: string): string {
  return hasTelemetryChoice() ? destination : '/help-improve-wallet';
}

/**
 * Wait for the wallet state to become Ready after registration.
 * This ensures the state is fully synced before navigation.
 */
async function waitForReadyState(syncFromBackend: (state: any) => void): Promise<boolean> {
  // On the monotonic clock, so a wall-clock correction neither ends the wait early nor stretches it.
  const deadline = monotonicNowMs() + READY_WAIT_BUDGET_MS;
  let attempt = 0;
  console.log('[waitForReadyState] Starting, budgetMs:', READY_WAIT_BUDGET_MS);
  while (monotonicNowMs() < deadline) {
    attempt += 1;
    try {
      console.log('[waitForReadyState] Attempt', attempt);
      // Enforce the deadline here rather than through the read's abort signal: the mobile and
      // desktop intercom adapters ignore that signal, so a wedged read would hold the screen.
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const budgetSpent = new Promise<null>(resolve => {
        budgetTimer = setTimeout(() => resolve(null), deadline - monotonicNowMs());
      });
      const state = await Promise.race([fetchStateFromBackend(), budgetSpent]).finally(() => clearTimeout(budgetTimer));
      if (!state) break;
      console.log('[waitForReadyState] Got state:', { status: state.status, hasAccounts: !!state.accounts?.length });
      syncFromBackend(state);
      if (state.status === WalletStatus.Ready) {
        console.log('[waitForReadyState] State is Ready, done');
        return true;
      }
    } catch (error) {
      console.warn('[waitForReadyState] Failed to fetch state, retrying...', error);
    }
    const remainingMs = deadline - monotonicNowMs();
    if (remainingMs > 0) {
      await new Promise(r => setTimeout(r, Math.min(READY_POLL_INTERVAL_MS, remainingMs)));
    }
  }
  console.warn('[waitForReadyState] Time budget reached, state still not Ready');
  return false;
}

/**
 * Onboarding screen -> reported step.
 *
 * A `Partial` so a screen with nothing worth distinguishing - the welcome
 * splash - simply has no entry and leaves the previous step standing as the
 * furthest reached.
 *
 * Only screens that can actually produce an event appear here, which is a
 * stronger condition than being renderable and is why three original entries
 * were dead. Two named screens this component never shows; `Welcome.test.tsx`
 * now fails on those. The third, the wallet-type screen, IS reachable - but the
 * flow BEGINS from it (see `beginOnboardingFlow`), so there is nothing open to
 * report against while the user is on it, and no `back` returns there with a
 * flow alive. That ordering is not something a static test can see, so it is
 * recorded here instead.
 */
const ONBOARDING_TELEMETRY_STEPS: Partial<Record<OnboardingStep, TelemetryStep>> = {
  [OnboardingStep.ChooseProtection]: 'choose_protection',
  [OnboardingStep.SetupPasscode]: 'setup_passcode',
  [OnboardingStep.SetupBiometric]: 'setup_biometric',
  [OnboardingStep.CreatePassword]: 'set_password',
  [OnboardingStep.ImportSelectRecoveryMethod]: 'recovery_method',
  // One decision on two screens: the intro is a detail of the guardian step, so both report it.
  [OnboardingStep.GuardianIntro]: 'choose_guardian',
  [OnboardingStep.MeetGuardian]: 'choose_guardian',
  [OnboardingStep.ImportFromSeed]: 'enter_phrase',
  // Account creation is running; a failure here is ours, not a change of mind.
  [OnboardingStep.Confirmation]: 'submitting'
};

// The registration key must tell two backups apart without ever carrying a
// secret, so it keeps both records as they are and drops only secretKeyHex; a
// field added to either record later stays in the key by construction.
const fileRegistrationBinding = (payload: DecryptedWalletFile) => ({
  accounts: payload.accounts,
  importedAccounts: payload.importedAccounts.map(({ secretKeyHex: _secretKeyHex, ...rest }) => rest)
});

/**
 * A create reached registration without an access code. Distinct from a code the mainnet node refused,
 * which clears the code and marks it rejected.
 */
class MainnetAccessCodeRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MainnetAccessCodeRequiredError';
  }
}

function requiresCreateCode(hash: string, type: OnboardingType | null): boolean {
  switch (hash) {
    case '#select-wallet-type':
    case '#choose-protection':
    case '#setup-biometric':
    case '#guardian-intro':
    case '#meet-guardian':
    case '#choose-guardian':
    case '#reused-phrase':
      return true;
    case '#network-notice':
    case '#setup-passcode':
    case '#create-password':
    case '#confirmation':
      return type !== OnboardingType.Import;
    default:
      return false;
  }
}

const Welcome: FC<{ inviteOnly: boolean; onUnlockInviteOnly: () => void }> = ({ inviteOnly, onUnlockInviteOnly }) => {
  const { t } = useTranslation();
  const { hash } = useLocation();
  const [step, setStep] = useState(OnboardingStep.Welcome);
  const [seedPhrase, setSeedPhrase] = useState<string[] | null>(null);
  const seedPhraseRef = useRef(seedPhrase);
  seedPhraseRef.current = seedPhrase;
  // Seed-less Guardian import: the normalized hot:EVM pair. Each import submit sets one credential and clears the
  // others (a wallet file brings its own seed), so register() and back-navigation can branch on which one is live.
  const [keyPairPayload, setKeyPairPayload] = useState<string | null>(null);
  const [onboardingType, setOnboardingType] = useState<OnboardingType | null>(null);
  // The create flow is running on a phrase the user entered, because no backup was found for it. The phrase is
  // the user's own, already backed up, so the create flow skips its backup prompt and Back returns to the lookup.
  const [reusedPhrase, setReusedPhrase] = useState(false);
  // An import is a file restore exactly while it holds the file, so no step can see a restore without its file.
  const [walletFilePayload, setWalletFilePayload] = useState<DecryptedWalletFile | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  const [walletType, setWalletType] = useState<WalletType>(WalletType.Guardian);
  // The guardian operator endpoint the user picked (choose-guardian-submit) or that the
  // import recovery-method screen resolved. Threaded explicitly into
  // registerWallet so a new Guardian account binds to it. Undefined for
  // non-guardian (public) wallets.
  const [guardianEndpoint, setGuardianEndpoint] = useState<string | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(false);
  const [useBiometric, setUseBiometric] = useState(true);
  // The vault's hardware probe, the one setupHardwareProtector reads; null on mobile until it answers.
  const [isHardwareSecurityAvailable, setIsHardwareSecurityAvailable] = useState<boolean | null>(() =>
    isMobile() ? null : false
  );
  const [biometricAttempts, setBiometricAttempts] = useState(0);
  const [biometricError, setBiometricError] = useState<string | null>(null);
  // The recovery-method screen's failure text, or null. It keeps its own copy because the page
  // change that reaches that screen clears registrationError.
  const [guardianLookupFailure, setGuardianLookupFailure] = useState<string | null>(null);
  const [guardianLookupFailureId, setGuardianLookupFailureId] = useState<UserErrorId | null>(null);
  /**
   * A registration failure to show on the confirmation screen.
   *
   * The same defect #630 fixed for password recovery was never applied to
   * onboarding: every failure that is not Import+Guardian or hardware-only was
   * console.error'd and nothing else, so the screen looked idle and the button
   * looked dead. A wallet that cannot reach a compatible node fails here, and
   * "nothing happened" is indistinguishable from "still working".
   */
  const [registrationError, setRegistrationError] = useState<string | null>(null);
  const [registrationErrorId, setRegistrationErrorId] = useState<UserErrorId | null>(null);
  // The identity of the file restore that has landed for the current attempt, or null. Bound to
  // the SAME fileRegistrationBinding() register() keys its own dedup on, so it is the file, not a
  // plain "has anything landed" flag. Only resetFlowState clears it, so it survives a history
  // round trip back to the same file within the attempt (see canLeaveConfirmation).
  const [committedFileBinding, setCommittedFileBinding] = useState<string | null>(null);
  // The registration the backend is building or holds, keyed by the inputs that made it.
  // NewWalletRequest wipes storage before it creates anything, so the same inputs never register
  // twice (a retry joins it), and a failed registration is forgotten because it may already have
  // wiped the wallet.
  const [accessCode, setAccessCode] = useState<string | undefined>();
  // The node refused the held code at registration, which undid the setup: the code step says so.
  const [accessCodeRejected, setAccessCodeRejected] = useState(false);
  const resumeCreateRouteRef = useRef<string | null>(null);
  const registrationRef = useRef<{ inputs: string; done: Promise<void> } | null>(null);
  // A confirmation attempt (a tap, or the side-panel auto-register) is in flight from its start to its outcome:
  // registration, prompt setup and readiness. While it runs, onboarding stays on Confirmation and ignores actions,
  // as mobile back already does: another attempt could wipe the wallet this one commits, and a committed wallet
  // takes the tab into the app (resolveRootView) whatever the screens show, so nothing may change its inputs.
  const attemptInFlightRef = useRef(false);
  // Advanced by every action onboarding accepts, by every history change the router reports and when this page
  // unmounts. An action that awaits the hardware-security check acts on its answer only while nothing newer happened:
  // otherwise the user has moved on, and may have confirmed inputs the stale answer would overwrite.
  const transitionGenerationRef = useRef(0);
  // Tracks which protection screen the user came through, so back from the Meet your
  // Guardian step returns to it.
  const [protectionMethod, setProtectionMethod] = useState<'passcode' | 'biometric' | 'password' | null>(null);
  const { importWalletFromClient, registerWallet, registerWalletFromHotKey } = useMidenContext();
  // Guardian auto-detection (issue #418): kicked off in the background the
  // moment a seed phrase is submitted, so it is usually already resolved by the
  // time the user gets through the password/passcode step to the
  // recovery-method screen. It follows the live credential: each import submit
  // starts it for its own or ends the last one, and resetFlowState stops it, so
  // Back and Forward inside an import keep it (a landing never resets it); the
  // #import-from-seed landing drops a pasted key without ending its run, kept
  // harmless by the credential gate below (no result shows with neither held).
  const {
    state: probeState,
    start: startProbe,
    startWithKey: startProbeWithKey,
    reset: resetGuardianProbe
  } = useGuardianProbe();
  // Without a credential in memory (e.g. the popup was reopened directly on the
  // recovery-method screen) there is nothing to detect — leave the probe prop
  // undefined so that screen renders its classic manual picker rather than an
  // endless spinner.
  const guardianProbeState = seedPhrase || keyPairPayload ? probeState : undefined;
  const syncFromBackend = useWalletStore(s => s.syncFromBackend);

  // Chrome side panel handoff: register a create or a recovery-phrase import while the confirmation screen
  // spins, then the final "Open wallet" click opens the side panel onto the ready wallet (sidePanel.open()
  // needs that click's live gesture). Off on non-Chrome and in builds with MIDEN_E2E_DISABLE_SIDEPANEL, which
  // keep the classic tap flow.
  const sidePanelHandoff = useMemo(() => canHandoffToSidePanel(), []);
  const [confirmPhase, setConfirmPhase] = useState<'idle' | 'creating' | 'failed'>('idle');
  // A flow's state belongs to one attempt: a create or an import starts, and leaving for Welcome ends, with
  // nothing an abandoned attempt left behind. A seed, key, password or staged wallet file would pass for this
  // flow's own, and a failed confirmation's attempts, errors and lookup failure would greet the next one. Its
  // Guardian discovery stops too. Setters and the probe's stable reset only, so the identity is stable.
  const resetFlowState = useCallback(() => {
    resumeCreateRouteRef.current = null;
    setAccessCode(undefined);
    setAccessCodeRejected(false);
    setSeedPhrase(null);
    setReusedPhrase(false);
    setKeyPairPayload(null);
    setPassword(null);
    setWalletFilePayload(null);
    setBiometricAttempts(0);
    setBiometricError(null);
    setConfirmPhase('idle');
    setCommittedFileBinding(null);
    setGuardianLookupFailure(null);
    setGuardianLookupFailureId(null);
    setUseBiometric(true);
    setWalletType(WalletType.Guardian);
    setGuardianEndpoint(undefined);
    resetGuardianProbe();
  }, [resetGuardianProbe]);

  // Telemetry for the onboarding flow the user is currently walking through.
  // Held in a ref rather than state because settling it must never re-render.
  const flowRef = useRef<FlowHandle | null>(null);

  // Entering a path starts a flow. Re-entering after backing out cancels the
  // abandoned one first, so a single mount can never leave two flows open.
  const beginOnboardingFlow = useCallback((flow: 'create' | 'import') => {
    flowRef.current?.cancel();
    flowRef.current = beginFlow(flow);
  }, []);

  // The handle is idempotent, but clearing the ref keeps a later settle from
  // being attributed to a flow that has already ended.
  const settleOnboardingFlow = useCallback((settle: (handle: FlowHandle) => void) => {
    const handle = flowRef.current;
    if (!handle) return;
    flowRef.current = null;
    settle(handle);
  }, []);

  // Report the onboarding screen the user reached. First-run drop-off is the
  // whole point of this telemetry, and without a step every abandoned setup
  // arrives as one `create_started` with no hint whether they balked at writing
  // down a seed phrase, at the password, or at picking a guardian.
  useEffect(() => {
    const reported = ONBOARDING_TELEMETRY_STEPS[step];
    if (reported) flowRef.current?.step(reported);
  }, [step]);

  // Back navigation only abandons the flow when it leaves onboarding for the
  // welcome screen; every other `back` target is a step *within* the flow.
  const cancelOnLeavingOnboarding = useCallback(
    (target: string) => {
      if (target !== '/') return;
      settleOnboardingFlow(handle => handle.cancel());
      resetFlowState();
      // A code a switch to mainnet carried here is single use: it ends with the create flow it was offered to.
      if (onboardingType === OnboardingType.Create) void forgetCarriedMainnetAccessCode();
    },
    [settleOnboardingFlow, resetFlowState, onboardingType]
  );

  // An unmount with the flow still open is an abandonment we can actually see,
  // so record it as cancelled rather than leaving an unmatched `started`. A
  // flow already settled above is unaffected — the ref is null by then.
  useEffect(
    () => () => {
      flowRef.current?.cancel();
      flowRef.current = null;
    },
    []
  );

  // Check hardware security availability on mount
  useEffect(() => {
    checkHardwareSecurityAvailable().then(available => {
      setIsHardwareSecurityAvailable(available);
    });
  }, []);

  /**
   * The create flow offers the biometric-vs-passcode choice only where the vault can protect its key with
   * biometrics: on mobile, once the vault's hardware probe has passed. Android 9 and 10 fail it (androidx does not
   * support BIOMETRIC_STRONG | DEVICE_CREDENTIAL there), and the extension and desktop have no biometric API at all.
   */
  const biometricProtectionSupported = useCallback(
    () => isMobile() && isHardwareSecurityAvailable === true,
    [isHardwareSecurityAvailable]
  );

  /**
   * Where the create flow's protection step lives: the chooser where biometric can work, passcode setup on a mobile
   * whose probe failed, and the full password on the extension and desktop (passcodes are mobile-only). A probe
   * still pending goes to the chooser's route, which waits for the answer.
   */
  const protectionStepRoute = useCallback(() => {
    if (biometricProtectionSupported() || (isMobile() && isHardwareSecurityAvailable === null)) {
      return '/#choose-protection';
    }
    return isMobile() ? '/#setup-passcode' : '/#create-password';
  }, [biometricProtectionSupported, isHardwareSecurityAvailable]);

  // Test bypass: skip onboarding via URL param or CDP global (mobile testing only)
  // Usage from CDP: node /tmp/cdp-eval 'window.__TEST_SKIP_ONBOARDING = true; window.location.hash = ""'
  // Or navigate to /?__test_skip_onboarding=1
  const [testBypassTriggered, setTestBypassTriggered] = useState(false);
  useEffect(() => {
    // E2E-only. Gate on the build flag (like __TEST_STORE__ / __TEST_INTERCOM__):
    // Vite replaces process.env.MIDEN_E2E_TEST with 'false' in every non-E2E
    // build, so this whole bypass — including the `seed` import path below —
    // becomes dead code and tree-shakes out of production. Without this guard a
    // crafted `fullpage.html?__test_skip_onboarding=1&seed=<words>` link could
    // silently provision an attacker-chosen wallet.
    if (process.env.MIDEN_E2E_TEST !== 'true') return;
    const params = new URLSearchParams(window.location.search);
    const skipViaParam = params.get('__test_skip_onboarding') === '1';
    const skipViaGlobal = (globalThis as any).__TEST_SKIP_ONBOARDING === true;
    if (!skipViaParam && !skipViaGlobal) return;

    // `walletType=guardian` creates a Guardian account, `walletType=on-chain` a
    // public single-key account, and anything else a private account. The
    // default stays private: the component's own default is Guardian, and a
    // bypass that named no type would otherwise create a guardian-backed wallet.
    const walletTypeParam = params.get('walletType');
    const bypassWalletType =
      walletTypeParam === 'guardian'
        ? WalletType.Guardian
        : walletTypeParam === 'on-chain'
          ? WalletType.OnChain
          : WalletType.OffChain;
    // One-time mainnet invitation for a create. An import of an account the
    // node already admitted leaves this off. The harness passes it on the
    // E2E global so it never appears in the page URL. Never log it.
    const bypassAccessCode =
      params.get('accessCode') ||
      (globalThis as { __TEST_MAINNET_ACCESS_CODE__?: string }).__TEST_MAINNET_ACCESS_CODE__ ||
      undefined;
    // Guardian endpoint override for the bypass. Production sets this via the
    // MeetGuardian / ImportRecoveryMethod screens, which the bypass skips, so
    // thread it from the `guardianUrl` param the E2E helper passes. register()
    // forwards it as the guardianEndpoint override, exactly like the real picker,
    // so fetchGuardianCreateKey (create) and Vault.spawn's recovery scan (import)
    // bind to it. Only meaningful for a Guardian wallet.
    const bypassGuardianUrl = params.get('guardianUrl') || undefined;
    // Optional seed: a space- or comma-separated mnemonic. When present, import
    // that exact seed (onboardingType=Import drives registerWallet's isImport)
    // instead of generating a fresh one. The harness passes it on the E2E global
    // so a long-lived seed is not put in the page URL. The query param remains
    // for the bypass unit tests.
    const seedParam =
      params.get('seed') || (globalThis as { __TEST_IMPORT_SEED__?: string }).__TEST_IMPORT_SEED__ || null;
    const importedSeed = seedParam
      ? seedParam
          .split(/[\s,]+/)
          .map(word => word.trim())
          .filter(Boolean)
      : null;
    const bypassOnboardingType = importedSeed ? OnboardingType.Import : OnboardingType.Create;
    console.log(
      `[Welcome] Test bypass: setting up seed + password, walletType=${bypassWalletType}, onboardingType=${bypassOnboardingType}`
    );
    const testSeed = importedSeed ?? generateMnemonic().split(' ');
    // E2E-only: surface the mnemonic actually used for this bypass run
    // (freshly generated for Create, or the caller's own for Import) so the
    // harness can recover the just-created wallet from a SEPARATE profile
    // (see ChromeWalletPage.createGuardianWallet's return value in
    // playwright/e2e/helpers/wallet-page.ts). Without this, a bypass-created
    // wallet's random mnemonic only ever lives in this component's React
    // state -- the UI never renders it (the bypass skips BackUpSeedPhrase),
    // so nothing outside this closure could otherwise read it back. Zero
    // production impact: this whole effect is gated on MIDEN_E2E_TEST above,
    // same as __TEST_STORE__ / __TEST_INTERCOM__ (src/lib/store/index.ts).
    (globalThis as { __TEST_LAST_GENERATED_SEED__?: string }).__TEST_LAST_GENERATED_SEED__ = testSeed.join(' ');
    const testPassword = params.get('password') || 'password1';
    setWalletType(bypassWalletType);
    if (bypassWalletType === WalletType.Guardian && bypassGuardianUrl) {
      setGuardianEndpoint(bypassGuardianUrl);
    }
    setSeedPhrase(testSeed);
    setPassword(testPassword);
    setOnboardingType(bypassOnboardingType);
    if (bypassAccessCode) setAccessCode(bypassAccessCode);
    setTestBypassTriggered(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Navigate to confirmation AFTER password state is committed
  useEffect(() => {
    if (testBypassTriggered && password) {
      console.log('[Welcome] Test bypass: password set, navigating to confirmation');
      navigate('/#confirmation');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testBypassTriggered, password]);

  // Fire-and-forget: navigation must not wait on the network. The result lands
  // in `probeState`, which the recovery-method screen renders.
  const startGuardianProbe = useCallback(
    (words: string[]) => {
      void startProbe(words);
    },
    [startProbe]
  );

  // Same fire-and-forget shape for the seed-less import: probe the operators by
  // the pasted hot key's commitment.
  const startGuardianProbeWithKey = useCallback(
    (payload: string) => {
      const pair = parsePrivateKeyPair(payload);
      if (!pair) return;
      void startProbeWithKey(pair.hotPrivateKey);
    },
    [startProbeWithKey]
  );

  const register = useCallback(async () => {
    // Imports keep their network route but join a switch already started by the wrapper.
    if (onboardingType === OnboardingType.Import) {
      await waitForMainnetPreparation();
    } else {
      // The rendered inviteOnly flag follows a shared sample a wake may not have published. A create
      // re-reads the document's moment here and ignores that sample.
      if (!hasDeveloperNetworkChoice() && hasMainnetLaunched(getBridgeConfigSnapshot(), Date.now())) {
        onUnlockInviteOnly();
        await prepareMainnet();
        if (!accessCode) {
          throw new MainnetAccessCodeRequiredError(t('mainnetAccessOnboardingBody'));
        }
      } else if (inviteOnly && !accessCode) {
        // Seven taps before the moment still stop a code-less create, without a network change.
        throw new MainnetAccessCodeRequiredError(t('mainnetAccessOnboardingBody'));
      }
    }
    if (password && keyPairPayload) {
      // The pair stays in this onboarding component, never in wallet state.
      const actualPassword = password === '__HARDWARE_ONLY__' ? undefined : password;
      await registerWalletFromHotKey(actualPassword, keyPairPayload, guardianEndpoint);
      return;
    }
    if (password && seedPhrase) {
      const seedPhraseFormatted = formatMnemonic(seedPhrase.join(' '));
      // For hardware-only wallets, pass undefined as password
      const actualPassword = password === '__HARDWARE_ONLY__' ? undefined : password;
      const isImport = onboardingType === OnboardingType.Import;
      const inputs = walletFilePayload
        ? JSON.stringify([actualPassword, seedPhraseFormatted, fileRegistrationBinding(walletFilePayload)])
        : JSON.stringify([walletType, actualPassword, seedPhraseFormatted, isImport, guardianEndpoint, accessCode]);
      let registration = registrationRef.current;
      if (!registration || registration.inputs !== inputs) {
        const next = {
          inputs,
          done: (async () => {
            if (walletFilePayload) {
              await importWalletFromClient(
                actualPassword,
                seedPhraseFormatted,
                walletFilePayload.accounts,
                walletFilePayload.importedAccounts
              );
            } else {
              await registerWallet(
                walletType,
                actualPassword,
                seedPhraseFormatted,
                isImport,
                guardianEndpoint,
                accessCode
              );
            }
          })()
        };
        next.done.catch(() => {
          if (registrationRef.current === next) registrationRef.current = null;
        });
        registrationRef.current = next;
        registration = next;
      }
      await registration.done;
      // From here a wallet may exist, whatever happens next: the escape back to the file picker is
      // withdrawn for THIS file, because it would show an empty picker implying the restore was
      // abandoned while the databases are written and the registration has landed (canLeaveConfirmation
      // covers what happens on a different file).
      if (walletFilePayload) setCommittedFileBinding(JSON.stringify(fileRegistrationBinding(walletFilePayload)));
      if (!walletFilePayload && onboardingType === OnboardingType.Create && !reusedPhrase) {
        // A wallet with a new recovery phrase has no loan to look for. Without this note, the wallet looks one time.
        noteNewWallet().catch(error => console.warn('[Welcome] The new wallet note was not stored', error));
        // Idempotent and intentionally retried separately from wallet creation.
        await seedWalletPrompt(WalletPromptType.VerifySeedPhrase);
      }
    } else {
      throw new Error('Missing password or recovery phrase');
    }
  }, [
    inviteOnly,
    onUnlockInviteOnly,
    t,
    accessCode,
    password,
    seedPhrase,
    walletFilePayload,
    keyPairPayload,
    registerWallet,
    importWalletFromClient,
    registerWalletFromHotKey,
    onboardingType,
    reusedPhrase,
    walletType,
    guardianEndpoint
  ]);

  // One failure path for the auto-register effect and the Confirmation tap, so they cannot drift. Returns whether
  // it handed the failure to the recovery-method screen.
  const routeRegistrationFailure = useCallback(
    (error: unknown): boolean => {
      settleOnboardingFlow(handle => handle.fail(classifyError(error)));
      // Surface it for every path; most used to show nothing. The Guardian import
      // branch below hands off to the recovery-method screen, which retires this
      // message on arrival.
      const ownMessage = errorToMessage(error);
      const failure = ownMessage ?? t('smthWentWrong');
      setRegistrationError(failure);
      setRegistrationErrorId(ownMessage ? 'raw_onboarding_recovery_failed' : 'smthWentWrong');
      if (error instanceof MainnetAccessCodeRequiredError) {
        // No code was refused. Leave a held code in place and do not mark one rejected.
        navigate('/#mainnet-access');
        return true;
      }
      if (isMainnetAccessCodeRejected(error)) {
        // The backend undid the setup; only another code can start it again.
        setAccessCode(undefined);
        setAccessCodeRejected(true);
        navigate('/#mainnet-access');
        return true;
      }
      if (onboardingType === OnboardingType.Import && !walletFilePayload && walletType === WalletType.Guardian) {
        // The page change clears registrationError, so the screen gets its own copy of the reason.
        let lookupFailure: string;
        let lookupFailureId: UserErrorId;
        if (isGuardianNotFound(error)) {
          // A key-pair import keeps its own translated importHotKeyNoAccount text: the generic
          // copy suggests a public import, which a pasted key cannot use (the screen hides it).
          lookupFailure = keyPairPayload ? failure : t('guardianAccountNotFound');
          lookupFailureId = keyPairPayload ? 'importHotKeyNoAccount' : 'guardianAccountNotFound';
        } else if (isGuardianRecoveryRefusal(error)) {
          // The refusal message is already localized, so the screen shows that sentence.
          lookupFailure = failure;
          lookupFailureId = ownMessage ? 'raw_import_recovery_lookup_failed' : 'smthWentWrong';
        } else if (isLikelyNetworkError(error)) {
          // A raw "Failed to fetch" / RPC timeout message is not translated; show the
          // operator-unreachable notice instead.
          lookupFailure = t('guardianUrlUnreachable');
          lookupFailureId = 'guardianUrlUnreachable';
        } else {
          lookupFailure = failure;
          lookupFailureId = ownMessage ? 'raw_import_recovery_lookup_failed' : 'smthWentWrong';
        }
        setGuardianLookupFailure(lookupFailure);
        setGuardianLookupFailureId(lookupFailureId);
        navigate('/#import-select-recovery-method');
        return true;
      }
      return false;
    },
    [onboardingType, walletFilePayload, walletType, keyPairPayload, settleOnboardingFlow, t]
  );

  const finishRegistration = useCallback(
    async (destination: ReturnType<typeof postOnboardingRoute>, from: string) => {
      if (window.location.hash !== from) return;
      const canUsePassword =
        destination === '/finish-side-panel' &&
        password &&
        password !== '__HARDWARE_ONLY__' &&
        (await getPlatformUnlockSupport().catch(() => false));
      if (window.location.hash !== from) return;
      const to = postCreationRoute(destination);
      if (canUsePassword && password) {
        navigateOnFromOnboarding(to, password);
      } else {
        navigateOnFromOnboarding(to);
      }
    },
    [password]
  );

  // Side panel handoff: register the wallet as soon as the confirmation screen
  // is reached (the screen shows a spinner), so it is Ready by the time the
  // user clicks "Open wallet". A create and a recovery-phrase import take this
  // path; the rest keep the classic tap:
  //   - the hardware/biometric path must prompt biometrics on an explicit tap,
  //     not on arrival;
  //   - a wallet-file restore and a key-pair import keep it too. A key-pair
  //     import holds no recovery phrase, but a file restore carries the file's
  //     own, so the seedPhrase guard alone would let it through.
  // A Guardian recovery whose lookup fails is sent back to its recovery method,
  // whose resubmit resets confirmPhase, so it registers here again.
  // Decided during render rather than in the effect, so the screen shows its spinner from its first render: a render
  // of the ready state would paint Open wallet, whose tap could land before the effect runs.
  const autoRegisterDue =
    sidePanelHandoff &&
    step === OnboardingStep.Confirmation &&
    !!password &&
    password !== '__HARDWARE_ONLY__' &&
    !!seedPhrase &&
    !walletFilePayload;
  // The `confirmPhase !== 'idle'` guard makes this fire at most once per visit even though
  // `register` is (correctly) in the dependency array.
  useEffect(() => {
    if (!autoRegisterDue || confirmPhase !== 'idle') return;

    setConfirmPhase('creating');
    attemptInFlightRef.current = true;
    setOnboardingRegistrationActive(true);
    setIsLoading(true);
    const from = window.location.hash;
    // A Ready broadcast can land while register() finishes; the mark keeps Home off screen until the handoff.
    const finishMark = markOnboardingFinishing();
    (async () => {
      try {
        await register();
        finishMark.arm();
        settleOnboardingFlow(handle => handle.complete());
        // Move to the dedicated handoff route, which survives the Ready
        // transition and shows the "Open wallet" button. We do NOT
        // waitForReadyState here; a Ready broadcast that lands first is held
        // off screen by the finishing mark.
        await finishRegistration('/finish-side-panel', from);
      } catch (error) {
        // A Guardian recovery goes back to its recovery method, which shows the failure, and its resubmit registers
        // here again. A create or a public or private recovery stays on this screen and shows the failure, and its
        // next tap retries in the tab. The spinner stops either way, so the failure is said: a quiet screen gives no
        // reason to believe a second tap would help.
        console.error('[Welcome] Side panel handoff auto-register failed:', error);
        // The access step stays on this page. Release the in-flight guard before that navigation,
        // or the hash effect sends it back to Confirmation.
        if (error instanceof MainnetAccessCodeRequiredError) attemptInFlightRef.current = false;
        routeRegistrationFailure(error);
        setConfirmPhase('failed');
      } finally {
        finishMark.release();
        attemptInFlightRef.current = false;
        setOnboardingRegistrationActive(false);
        setIsLoading(false);
      }
    })();
  }, [autoRegisterDue, confirmPhase, finishRegistration, register, settleOnboardingFlow, routeRegistrationFailure]);

  const onAction = async (action: OnboardingAction) => {
    // A running confirmation attempt holds onboarding where it is (see attemptInFlightRef).
    if (attemptInFlightRef.current) return;
    transitionGenerationRef.current += 1;
    const generation = transitionGenerationRef.current;

    const startCreateFlow = () => {
      setWalletFilePayload(null);
      setOnboardingType(OnboardingType.Create);
      // Where biometric can't work the choose-protection screen has only one
      // real option, so skip it for the platform's own protection step.
      navigate(protectionStepRoute());
    };
    const startImportFlow = () => {
      setOnboardingType(OnboardingType.Import);
      navigate('/#select-import-type');
    };

    switch (action.id) {
      case 'network-notice-acknowledge':
        // The chosen flow, once the test-network notice is through.
        if (onboardingType === OnboardingType.Import) {
          startImportFlow();
        } else {
          startCreateFlow();
        }
        break;
      case 'mainnet-access':
        // The invite-only Welcome (seven logo taps): the create flow waits behind the access-code
        // step, and an accepted code starts it.
        beginOnboardingFlow('create');
        resetFlowState();
        setOnboardingType(OnboardingType.Create);
        navigate('/#mainnet-access');
        break;
      case 'mainnet-access-granted':
        // A check that answers after Back left the code step starts nothing.
        if (step !== OnboardingStep.MainnetAccess) break;
        // Keep the code for registration after account setup.
        setAccessCode(action.payload);
        setAccessCodeRejected(false);
        if (resumeCreateRouteRef.current) {
          const resumeRoute = resumeCreateRouteRef.current;
          resumeCreateRouteRef.current = null;
          navigate(resumeRoute);
        } else {
          startCreateFlow();
        }
        break;
      case 'choose-protection':
        beginOnboardingFlow('create');
        resetFlowState();
        // On a test network the chosen flow waits behind the network notice (#875); acknowledging
        // the notice starts it.
        if (getTestNetworkNameKey()) {
          setOnboardingType(OnboardingType.Create);
          navigate('/#network-notice');
        } else {
          startCreateFlow();
        }
        break;
      case 'setup-passcode':
        setOnboardingType(OnboardingType.Create);
        navigate('/#setup-passcode');
        break;
      case 'setup-biometric':
        setOnboardingType(OnboardingType.Create);
        navigate('/#setup-biometric');
        break;
      case 'setup-biometric-submit':
        // User finished the (fake) biometric prompt — generate the mnemonic
        // silently and route to guardian selection. The hardware/password
        // decision is deferred to after the guardian is chosen.
        setSeedPhrase(generateMnemonic().split(' '));
        setOnboardingType(OnboardingType.Create);
        setProtectionMethod('biometric');
        navigate('/#guardian-intro');
        break;
      case 'setup-passcode-submit':
        // Passcode IS the vault password. The 6 digits get stretched through
        // 20.31M PBKDF2 iterations (src/lib/miden/passworder.ts) before unwrapping
        // the random 256-bit vault key. Online brute-force is blocked by the
        // Unlock screen's escalating lockout (src/app/pages/Unlock.tsx).
        if (onboardingType === OnboardingType.Import) {
          // The passcode protects the restored vault; the backup or seed remains unchanged.
          setPassword(action.payload);
          setProtectionMethod('passcode');
          navigate(walletFilePayload ? '/#confirmation' : '/#import-select-recovery-method');
          break;
        }
        setSeedPhrase(generateMnemonic().split(' '));
        setOnboardingType(OnboardingType.Create);
        setPassword(action.payload);
        setProtectionMethod('passcode');
        navigate('/#guardian-intro');
        break;
      case 'guardian-intro-submit':
        navigate('/#meet-guardian');
        break;
      case 'choose-guardian-submit':
        if (action.payload.guardianId === NO_GUARDIAN_ID) {
          // No guardian: private single-key (OffChain) account. Leave the
          // endpoint unbound so register() threads undefined; the non-guardian
          // spawn branch ignores it anyway.
          setGuardianEndpoint(undefined);
          setWalletType(WalletType.OffChain);
        } else {
          setGuardianEndpoint(action.payload.guardianEndpoint);
          setWalletType(WalletType.Guardian);
        }
        if (password) {
          // Passcode flow already established a password — go straight to confirmation.
          navigate('/#confirmation');
        } else {
          // Biometric flow — defer the hardware vs password decision until now.
          const hardwareAvailable = await checkHardwareSecurityAvailable();
          if (transitionGenerationRef.current !== generation) break;
          if (hardwareAvailable) {
            setPassword('__HARDWARE_ONLY__');
            navigate('/#confirmation');
          } else {
            navigate('/#create-password');
          }
        }
        break;
      case 'select-import-type':
        beginOnboardingFlow('import');
        resetFlowState();
        // A mainnet-required flow changes networks in its host; only show this notice when staying on testnet.
        if (getTestNetworkNameKey() && !inviteOnly) {
          setOnboardingType(OnboardingType.Import);
          navigate('/#network-notice');
        } else {
          startImportFlow();
        }
        break;
      case 'import-from-seed':
        // A staged file stays until a new credential replaces it: history can still return to its restore.
        navigate('/#import-from-seed');
        break;
      case 'import-with-key':
        navigate('/#import-from-key');
        break;
      case 'import-hot-key-submit':
        // A new key retires a Guardian lookup failure raised for the previous credential.
        setGuardianLookupFailure(null);
        setGuardianLookupFailureId(null);
        setKeyPairPayload(action.payload);
        // The key replaces a seed or a staged file (see the state comment).
        setSeedPhrase(null);
        setWalletFilePayload(null);
        startGuardianProbeWithKey(action.payload);
        // Same hardware/password branch as import-seed-phrase-submit.
        {
          const hardwareAvailable = await checkHardwareSecurityAvailable();
          if (transitionGenerationRef.current !== generation) break;
          if (hardwareAvailable) {
            setPassword('__HARDWARE_ONLY__');
            navigate('/#import-select-recovery-method');
          } else {
            navigate(isMobile() ? '/#setup-passcode' : '/#create-password');
          }
        }
        break;
      case 'import-from-file':
        navigate('/#import-from-file');
        break;
      case 'import-wallet-file-submit':
        setGuardianLookupFailure(null);
        setGuardianLookupFailureId(null);
        setOnboardingType(OnboardingType.Import);
        setWalletFilePayload(action.payload);
        setSeedPhrase(action.payload.seedPhrase.split(' '));
        setKeyPairPayload(null);
        // A file restore needs no Guardian discovery, and one left running for an earlier seed must end with it.
        resetGuardianProbe();
        {
          const hardwareAvailable = await checkHardwareSecurityAvailable();
          if (transitionGenerationRef.current !== generation) break;
          if (hardwareAvailable) {
            setPassword('__HARDWARE_ONLY__');
            navigate('/#confirmation');
          } else {
            navigate(isMobile() ? '/#setup-passcode' : '/#create-password');
          }
        }
        break;
      case 'import-seed-phrase-submit':
        // A new seed retires a Guardian lookup failure raised for the previous one.
        setGuardianLookupFailure(null);
        setGuardianLookupFailureId(null);
        setWalletFilePayload(null);
        setSeedPhrase(action.payload.split(' '));
        setKeyPairPayload(null);
        // Start guardian auto-detection here rather than on the recovery-method
        // screen: it then runs behind the password/passcode step and is usually
        // already resolved when that screen mounts.
        startGuardianProbe(action.payload.split(' '));
        // Check if hardware security is available - if so, skip password step
        {
          const hardwareAvailable = await checkHardwareSecurityAvailable();
          if (transitionGenerationRef.current !== generation) break;
          if (hardwareAvailable) {
            // Hardware-only mode: skip password, go to recovery method selection
            setPassword('__HARDWARE_ONLY__');
            navigate('/#import-select-recovery-method');
          } else {
            // Mobile protection is a passcode; the full password is extension/desktop-only.
            navigate(isMobile() ? '/#setup-passcode' : '/#create-password');
          }
        }
        break;
      case 'create-password-submit':
        setPassword(action.payload.password);
        if (onboardingType === OnboardingType.Create && !isMobile()) {
          // Extension/desktop create flow: the password screen replaces
          // passcode setup and runs before guardian selection — generate the
          // mnemonic here, exactly like setup-passcode-submit does.
          setSeedPhrase(generateMnemonic().split(' '));
          setProtectionMethod('password');
          navigate('/#guardian-intro');
        } else if (onboardingType === OnboardingType.Import) {
          navigate(walletFilePayload ? '/#confirmation' : '/#import-select-recovery-method');
        } else {
          navigate('/#confirmation');
        }
        break;
      case 'retry-guardian-probe':
        // A new detection run retires the lookup failure shown against the last one.
        setGuardianLookupFailure(null);
        setGuardianLookupFailureId(null);
        if (keyPairPayload) startGuardianProbeWithKey(keyPairPayload);
        else if (seedPhrase) startGuardianProbe(seedPhrase);
        break;
      case 'create-with-phrase':
        // Offered only from the recovery-method step of a seed-phrase import, where the lookup found no backup.
        if (!seedPhrase || keyPairPayload || walletFilePayload || inviteOnly) break;
        setReusedPhrase(true);
        setOnboardingType(OnboardingType.Create);
        navigate('/#reused-phrase');
        break;
      case 'reused-phrase-acknowledge':
        if (!reusedPhrase) break;
        navigate('/#guardian-intro');
        break;
      case 'import-select-recovery-method':
        setWalletType(action.payload.walletType);
        // Capture the resolved endpoint for a Guardian import so register() can
        // thread it explicitly; leave it undefined for a public (non-guardian)
        // recovery so no endpoint is bound.
        setGuardianEndpoint(
          action.payload.walletType === WalletType.Guardian ? action.payload.guardianEndpoint : undefined
        );
        setGuardianLookupFailure(null);
        setGuardianLookupFailureId(null);
        // Arms the auto-register for this resubmit. A routed Guardian failure leaves confirmPhase failed rather than
        // resetting it, since a reset there would re-fire the effect before the route leaves Confirmation.
        setConfirmPhase('idle');
        navigate('/#confirmation');
        break;
      case 'confirmation': {
        // Side panel handoff (Chrome) registers a create or a recovery-phrase
        // import in the auto-register effect above and navigates to
        // /finish-side-panel, so this click only runs in the classic flow:
        // non-Chrome or a MIDEN_E2E_DISABLE_SIDEPANEL build, hardware/biometric,
        // a wallet-file or key-pair import, or a retry after a failed
        // auto-register. It registers the wallet, then waits for Ready before
        // moving on.
        attemptInFlightRef.current = true;
        setOnboardingRegistrationActive(true);
        setIsLoading(true);
        const from = window.location.hash;
        // Held until this handler has navigated on: the Ready push below would otherwise show Home first. It lives
        // outside this component because the app subtree remounts when the wallet turns Ready.
        const finishMark = markOnboardingFinishing();
        try {
          setBiometricError(null);
          setRegistrationError(null);
          setRegistrationErrorId(null);
          await register();
          finishMark.arm();
          // Wait for state to be synced before navigating
          // This fixes a race condition where navigation happens before state is Ready
          const becameReady = await waitForReadyState(syncFromBackend);
          setIsLoading(false);
          if (!becameReady) {
            // Registration resolved but the wallet never reported Ready. Do NOT
            // navigate: `resolveRootView` sends a not-ready root back to
            // Welcome, so the user lands at the start of onboarding with no
            // idea their wallet may already exist. Stay put and say so.
            setRegistrationError(t('walletSetupDidNotComplete'));
            setRegistrationErrorId('walletSetupDidNotComplete');
            break;
          }
          settleOnboardingFlow(handle => handle.complete());
          // A tapped import or retry hands off to the side panel just like the
          // auto-register effect does, instead of always entering in-tab (#428).
          await finishRegistration(postOnboardingRoute(), from);
        } catch (error) {
          console.error('[Welcome] Confirmation flow failed:', error);
          setIsLoading(false);
          // The access step stays on this page. Release the in-flight guard before that navigation,
          // or the hash effect sends it back to Confirmation.
          if (error instanceof MainnetAccessCodeRequiredError) attemptInFlightRef.current = false;
          // A failure the routine leaves on this screen: the hardware-only path adds its attempt count.
          if (!routeRegistrationFailure(error) && password === '__HARDWARE_ONLY__') {
            // Track biometric attempts for hardware-only mode
            const newAttempts = biometricAttempts + 1;
            setBiometricAttempts(newAttempts);
            setBiometricError(error instanceof Error ? error.message : 'Biometric authentication failed');
          }
        } finally {
          finishMark.release();
          attemptInFlightRef.current = false;
          setOnboardingRegistrationActive(false);
          setIsLoading(false);
        }
        break;
      }
      case 'switch-to-password':
        // User chose to use password after biometric failures
        setUseBiometric(false);
        setPassword(null);
        setBiometricAttempts(0);
        setBiometricError(null);
        navigate('/#create-password');
        break;
      case 'back':
        if (
          step === OnboardingStep.MainnetAccess ||
          step === OnboardingStep.NetworkNotice ||
          step === OnboardingStep.SelectImportType ||
          step === OnboardingStep.SelectWalletType ||
          step === OnboardingStep.ChooseProtection
        ) {
          cancelOnLeavingOnboarding('/');
          navigate('/');
        } else if (step === OnboardingStep.SetupPasscode || step === OnboardingStep.SetupBiometric) {
          if (onboardingType === OnboardingType.Import) {
            navigate(
              walletFilePayload ? '/#import-from-file' : keyPairPayload ? '/#import-from-key' : '/#import-from-seed'
            );
          } else {
            // The choose-protection screen is skipped when biometric is
            // unavailable, so backing out of passcode setup returns to Welcome.
            const target = biometricProtectionSupported() ? '/#choose-protection' : '/';
            cancelOnLeavingOnboarding(target);
            navigate(target);
          }
        } else if (step === OnboardingStep.MeetGuardian) {
          navigate('/#guardian-intro');
        } else if (step === OnboardingStep.ReusedPhrase) {
          // Back to the lookup, as the import it came from.
          setReusedPhrase(false);
          setOnboardingType(OnboardingType.Import);
          navigate('/#import-select-recovery-method');
        } else if (step === OnboardingStep.GuardianIntro) {
          if (reusedPhrase) {
            navigate('/#reused-phrase');
          } else if (protectionMethod === 'biometric') {
            navigate('/#setup-biometric');
          } else if (protectionMethod === 'password') {
            navigate('/#create-password');
          } else {
            navigate('/#setup-passcode');
          }
        } else if (step === OnboardingStep.CreatePassword) {
          if (onboardingType === OnboardingType.Create) {
            // Extension/desktop: the password screen is the first protection
            // step, so back returns to Welcome. On mobile the
            // biometric-without-hardware path lands here from the guardian step.
            const target = isMobile() ? '/#meet-guardian' : '/';
            cancelOnLeavingOnboarding(target);
            navigate(target);
          } else {
            navigate(
              walletFilePayload ? '/#import-from-file' : keyPairPayload ? '/#import-from-key' : '/#import-from-seed'
            );
          }
        } else if (step === OnboardingStep.ImportSelectRecoveryMethod) {
          if (password === '__HARDWARE_ONLY__') {
            navigate(keyPairPayload ? '/#import-from-key' : '/#import-from-seed');
          } else {
            navigate(isMobile() ? '/#setup-passcode' : '/#create-password');
          }
        } else if (step === OnboardingStep.ImportFromKey) {
          // Key paste is reached FROM seed entry, so back returns there.
          navigate('/#import-from-seed');
        } else if (step === OnboardingStep.ImportFromSeed || step === OnboardingStep.ImportFromFile) {
          // The import-type choice now precedes both, so back goes there rather
          // than out of onboarding entirely.
          navigate('/#select-import-type');
        } else if (step === OnboardingStep.Confirmation && walletFilePayload) {
          // Confirmation is where a rejected file restore lands. Retrying in
          // place is already possible; this is the way out when the file itself
          // is the problem, since the file, not the password, is what the user
          // would change.
          navigate('/#import-from-file');
        }
        break;
      default:
        break;
    }
  };

  // The router reports each history change here as the location changes, before React renders it, so a move
  // supersedes a pending hardware-security check even when it unmounts this page. A layout effect, so that unmounting
  // supersedes it too inside the commit that removes the page, not a scheduler task later.
  useLayoutEffect(() => {
    const transitions = transitionGenerationRef;
    const unlisten = listen(() => {
      transitions.current += 1;
    });
    return () => {
      unlisten();
      transitions.current += 1;
    };
  }, []);

  useEffect(() => {
    // While a confirmation attempt runs, any other hash (browser back or forward, an edited URL) is sent back to
    // Confirmation. The attempt's own navigation commits while the attempt is still in flight
    // (navigateOnFromOnboarding), and is left alone only because every target leaves Welcome's route: a handoff
    // screen, or the held root once Ready.
    if (attemptInFlightRef.current) {
      if (hash !== '#confirmation') navigate('/#confirmation');
      return;
    }
    if (inviteOnly && !accessCode && requiresCreateCode(hash, onboardingType)) {
      // A draft holding a password or seed keeps them through code entry; before that nothing is lost.
      if (onboardingType === OnboardingType.Create && (password || seedPhrase)) {
        resumeCreateRouteRef.current = `/${hash}`;
        navigate('/#mainnet-access');
      } else {
        setStep(OnboardingStep.Welcome);
        navigate('/');
      }
      return;
    }
    switch (hash) {
      case '':
        setStep(OnboardingStep.Welcome);
        break;
      case '#mainnet-access':
        // The chosen flow is in-memory only, so a reload here has nothing to continue with:
        // restart from Welcome.
        if (onboardingType === null) {
          navigate('/');
          break;
        }
        setStep(OnboardingStep.MainnetAccess);
        break;
      case '#network-notice':
        // The chosen flow is in-memory only, so a reload here has nothing to
        // continue with; mainnet has no notice. Either way, restart from Welcome.
        if (onboardingType === null || !getTestNetworkNameKey()) {
          navigate('/');
          break;
        }
        setStep(OnboardingStep.NetworkNotice);
        break;
      case '#select-wallet-type':
        setOnboardingType(OnboardingType.Create);
        setStep(OnboardingStep.SelectWalletType);
        break;
      case '#choose-protection':
      case '#setup-biometric':
        setOnboardingType(OnboardingType.Create);
        // Never render the choose-protection or biometric setup screen where
        // biometric can't work (guards direct hash navigation, reload and history
        // jumps); redirect to the platform's protection step instead. Until the
        // mobile probe answers this waits, and the probe's answer re-runs this effect.
        if (isMobile() && isHardwareSecurityAvailable === null) break;
        if (!biometricProtectionSupported()) {
          navigate(protectionStepRoute());
          break;
        }
        if (hash === '#choose-protection') setStep(OnboardingStep.ChooseProtection);
        else setStep(OnboardingStep.SetupBiometric);
        break;
      case '#setup-passcode':
        // The import flow also lands here on mobile — don't clobber its type.
        setOnboardingType(prev => prev ?? OnboardingType.Create);
        // Passcodes are mobile-only — the extension/desktop create flow uses
        // the full password screen (guards direct hash navigation / reload).
        if (!isMobile()) {
          navigate('/#create-password');
          break;
        }
        setStep(OnboardingStep.SetupPasscode);
        break;
      case '#guardian-intro':
      case '#meet-guardian':
      case '#choose-guardian':
        // '#choose-guardian' is the retired full-page picker's: an old link to it lands where the sheet that
        // replaced it opens. All three need this create flow's in-memory seed. A reload loses it, an import must
        // not turn into a create, and a history jump can land here before any protection step generated it (a
        // create starts with no credentials, see resetFlowState). The seed is read through a ref because only
        // this case needs it, while password and onboardingType feed several, so a seed change does not re-run
        // every case.
        if (onboardingType !== OnboardingType.Create || seedPhraseRef.current === null) navigate('/');
        else if (hash === '#guardian-intro') setStep(OnboardingStep.GuardianIntro);
        else setStep(OnboardingStep.MeetGuardian);
        break;
      case '#reused-phrase':
        // In-memory only, like the create flow's seed: a reload or a history jump has nothing to continue.
        if (!reusedPhrase || seedPhraseRef.current === null) navigate('/');
        else setStep(OnboardingStep.ReusedPhrase);
        break;
      case '#select-import-type':
        // Arriving keeps what the import holds, so Back and Forward resume it; the flow-state effect below says
        // what starts a new import instead.
        setOnboardingType(OnboardingType.Import);
        setStep(OnboardingStep.SelectImportType);
        break;
      case '#import-from-seed':
        setOnboardingType(OnboardingType.Import);
        setStep(OnboardingStep.ImportFromSeed);
        // A pasted key must not survive a switch back to seed entry — the two
        // credentials are mutually exclusive.
        setKeyPairPayload(null);
        break;
      case '#import-from-key':
        setOnboardingType(OnboardingType.Import);
        setStep(OnboardingStep.ImportFromKey);
        break;
      case '#import-from-file':
        setOnboardingType(OnboardingType.Import);
        setStep(OnboardingStep.ImportFromFile);
        break;
      case '#create-password':
        // Onboarding state is in-memory only; reloading on this screen loses
        // onboardingType (and the generated/imported seed phrase), so a
        // create-password submit would dead-end at Confirmation with no seed.
        // Restart from Welcome instead of entering that broken flow.
        if (onboardingType === null) {
          navigate('/');
          break;
        }
        setStep(OnboardingStep.CreatePassword);
        break;
      case '#import-select-recovery-method':
        setStep(OnboardingStep.ImportSelectRecoveryMethod);
        break;
      case '#confirmation':
        if (!password) {
          navigate('/');
        } else {
          setStep(OnboardingStep.Confirmation);
        }
        break;
      default:
        break;
    }
  }, [
    hash,
    password,
    seedPhrase,
    onboardingType,
    isHardwareSecurityAvailable,
    biometricProtectionSupported,
    protectionStepRoute,
    inviteOnly,
    accessCode,
    reusedPhrase
  ]);

  // The flow state's lifecycle, acting only when the hash CHANGES: the routing effect above re-runs on every
  // password or type change, and a reset there would wipe what the next action just set.
  const previousHashRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousHashRef.current;
    previousHashRef.current = hash;
    if (previous === hash) return;
    // A running confirmation attempt holds the flow (the routing effect sends the hash back), and a retry needs
    // everything it had.
    if (attemptInFlightRef.current) return;
    if (hash === '') {
      // Arriving at Welcome from inside the flow (history, an edited URL, a guard's redirect) ends the attempt.
      // The first render is not an arrival: a fresh load, or the E2E bypass seeding the flow on mount.
      if (previous !== null) cancelOnLeavingOnboarding('/');
    } else if (hash === '#select-wallet-type' || (hash === '#choose-protection' && !accessCode)) {
      // Every create submits its credential after these screens.
      resetFlowState();
    } else if (hash === '#select-import-type' && onboardingType !== OnboardingType.Import) {
      // An import resumed here by history keeps what it has (the import steps have no credential guard, so a
      // reset would dead-end its Forward); a new import starts from the select-import-type action, which resets.
      resetFlowState();
    } else if (hash === '#setup-biometric' && onboardingType !== OnboardingType.Create) {
      // Also Meet your Guardian's back target inside a create, so only an import or a lost flow is reset here.
      resetFlowState();
    } else if (hash === '#import-select-recovery-method' && reusedPhrase) {
      // History returned to the lookup from the create flow it led to: this step is the import's.
      setReusedPhrase(false);
      setOnboardingType(OnboardingType.Import);
    }
  }, [hash, onboardingType, reusedPhrase, resetFlowState, cancelOnLeavingOnboarding, accessCode]);

  // Leaving the step (the Guardian lookup hand-off, switch-to-password, browser back) retires a failure message,
  // so it cannot greet a later visit.
  useEffect(() => {
    if (step !== OnboardingStep.Confirmation) {
      setRegistrationError(null);
      setRegistrationErrorId(null);
    }
  }, [step]);

  // Confirmation creates the wallet, so there is nothing to step back to, except a file restore the
  // user might want to retry with a different file - and only while no registration has landed FOR
  // THE FILE CURRENTLY STAGED (a different file staged after an earlier one landed gets its own way
  // back). The chevron and the hardware back read the SAME predicate: the hardware path used to
  // consult only `isLoading`, so it stayed open exactly where the chevron was being closed. Back
  // returns to the file choice; see the 'back' action.
  const canLeaveConfirmation =
    step !== OnboardingStep.Confirmation ||
    (walletFilePayload !== null &&
      !isLoading &&
      JSON.stringify(fileRegistrationBinding(walletFilePayload)) !== committedFileBinding);

  // Handle mobile back button/gesture in onboarding flow
  useMobileBackHandler(() => {
    // On welcome screen, let system handle (minimize on Android)
    if (step === OnboardingStep.Welcome) {
      return false;
    }
    if (!canLeaveConfirmation) {
      return true; // Consume but don't navigate
    }
    // Trigger the onboarding back action
    onAction({ id: 'back' });
    return true;
  }, [step, canLeaveConfirmation, onAction]);

  return (
    <div data-onboarding-root="true" className="h-full w-full bg-app-bg">
      <OnboardingFlow
        inviteOnly={inviteOnly}
        onUnlockInviteOnly={onUnlockInviteOnly}
        mainnetAccessRejected={accessCodeRejected}
        wordslist={wordslist}
        seedPhrase={seedPhrase}
        onboardingType={onboardingType}
        step={step}
        password={password}
        isLoading={isLoading}
        useBiometric={useBiometric}
        isHardwareSecurityAvailable={isHardwareSecurityAvailable === true}
        skipProtectionChoice={isMobile() && isHardwareSecurityAvailable === false}
        biometricAttempts={biometricAttempts}
        biometricError={biometricError}
        guardianLookupFailure={guardianLookupFailure}
        guardianLookupFailureId={guardianLookupFailureId}
        failedGuardianEndpoint={
          guardianLookupFailureId === 'guardianAccountNotFound' || guardianLookupFailureId === 'importHotKeyNoAccount'
            ? guardianEndpoint
            : undefined
        }
        recoveryError={registrationError}
        recoveryErrorId={registrationErrorId}
        guardianProbe={guardianProbeState}
        confirmCreating={confirmPhase === 'creating' || (autoRegisterDue && confirmPhase === 'idle')}
        importViaKey={Boolean(keyPairPayload)}
        canCreateWithPhrase={!inviteOnly && Boolean(seedPhrase) && !keyPairPayload && !walletFilePayload}
        canGoBack={canLeaveConfirmation}
        onBiometricChange={setUseBiometric}
        onAction={onAction}
      />
    </div>
  );
};

const WelcomePage: FC = () => {
  const { hash } = useLocation();
  return (
    <OnboardingNetwork showWhilePreparing={!hash}>
      {(inviteOnly, onUnlockInviteOnly) => <Welcome inviteOnly={inviteOnly} onUnlockInviteOnly={onUnlockInviteOnly} />}
    </OnboardingNetwork>
  );
};

export default WelcomePage;
