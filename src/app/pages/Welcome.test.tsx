import React from 'react';

import { render, act, waitFor, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DecryptedWalletFile } from 'lib/miden/backup-file';
import {
  GUARDIAN_ACCOUNT_NOT_FOUND,
  GUARDIAN_RECOVERY_NETWORK_UNREACHABLE,
  GUARDIAN_RECOVERY_UNVERIFIED
} from 'lib/miden/sdk/guardian-recovery-errors';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import {
  type GuardianProbeState,
  NO_GUARDIAN_ID,
  OnboardingStep,
  OnboardingType,
  WalletType
} from 'screens/onboarding/types';

import Welcome from './Welcome';

// The real store, with each mark's arm/release recorded so the handler's ordering is assertable.
const mockMarks: Array<{ arm: jest.Mock; release: jest.Mock }> = [];
// Wraps the real navigateOnFromOnboarding so a holder that regresses to a plain navigate is
// distinguishable from one that still goes through it: this stays a jest.fn, the delegate call
// resolves the real module lazily so it is safe regardless of when the factory below runs.
const mockNavigateOn = jest.fn((to: string) =>
  jest.requireActual('app/onboarding-finish').navigateOnFromOnboarding(to)
);
jest.mock('app/onboarding-finish', () => {
  const actual = jest.requireActual('app/onboarding-finish');
  return {
    ...actual,
    navigateOnFromOnboarding: (to: string) => mockNavigateOn(to),
    markOnboardingFinishing: () => {
      const mark = actual.markOnboardingFinishing();
      const recorded = { arm: jest.fn(() => mark.arm()), release: jest.fn(() => mark.release()) };
      mockMarks.push(recorded);
      return recorded;
    }
  };
});
const { isOnboardingFinishing } = jest.requireActual('app/onboarding-finish');
const finishWarns = (warn: jest.SpyInstance) =>
  warn.mock.calls.filter(([message]) => String(message).startsWith('[onboarding-finish]'));

// ---------------------------------------------------------------------------
// Welcome.tsx is the onboarding state machine: it owns every piece of in-memory
// onboarding state (seed, password, wallet type, protection method, biometric
// bookkeeping) and translates `onAction(...)` events + URL hash changes into
// navigation + state transitions. It renders exactly one child, `OnboardingFlow`
// (from screens/onboarding/navigator), which we stub to a probe that captures
// the props Welcome forwards and, crucially, exposes the `onAction` callback so
// each test can drive a specific branch. Every leaf dependency (router, store,
// Miden context, platform detection, native secure-storage/biometric
// dynamic imports, mnemonic helpers, mobile back handler, fonts gate) is mocked so the test
// exercises ONLY Welcome.tsx's own branching.
// ---------------------------------------------------------------------------

let mockInviteOnly = false;
const mockUnlockInviteOnly = jest.fn();
const mockNetworkPolicy = jest.fn();
jest.mock('app/templates/OnboardingNetwork', () => ({
  OnboardingNetwork: ({
    children,
    requireInviteOnly,
    showWhilePreparing
  }: {
    children: (inviteOnly: boolean, onUnlockInviteOnly: () => void) => React.ReactNode;
    requireInviteOnly?: boolean;
    showWhilePreparing: boolean;
  }) => {
    mockNetworkPolicy({ requireInviteOnly, showWhilePreparing });
    return children(mockInviteOnly, mockUnlockInviteOnly);
  }
}));
const setOnboardingRegistrationActive = jest.fn((active: boolean) => {
  jest
    .requireActual<typeof import('app/templates/onboarding-registration')>('app/templates/onboarding-registration')
    .setOnboardingRegistrationActive(active);
});
jest.mock('app/templates/onboarding-registration', () => {
  const actual = jest.requireActual<typeof import('app/templates/onboarding-registration')>(
    'app/templates/onboarding-registration'
  );
  return {
    ...actual,
    setOnboardingRegistrationActive: (active: boolean) => setOnboardingRegistrationActive(active)
  };
});

// Latest props handed to the stubbed OnboardingFlow (re-read after every render
// so `onAction` always reflects the component's current closure/state).
const mockFlowProps: { current: any } = { current: null };
let mockRealRecoveryFlow = false;
let mockRealConfirmationFlow = false;
// Called with the props on every render of the stub, for tests that act at a precise point of a commit.
const mockOnFlowRender: { current: ((props: any) => void) | null } = { current: null };
jest.mock('screens/onboarding/navigator', () => ({
  OnboardingFlow: (props: any) => {
    mockFlowProps.current = props;
    mockOnFlowRender.current?.(props);
    if (mockRealRecoveryFlow) {
      const { OnboardingFlow } =
        jest.requireActual<typeof import('screens/onboarding/navigator')>('screens/onboarding/navigator');
      return <OnboardingFlow {...props} />;
    }
    return <div data-testid="onboarding-flow" data-step={props.step} />;
  }
}));

// The integration opt-in keeps the actual navigator, recovery screen and Notice.

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
jest.mock('lib/telemetry/crash-diagnostics', () => ({ annotateCrash: jest.fn() }));
jest.mock('react-i18next', () => {
  const keys = [
    'guardianAccountNotFound',
    'guardianUrlUnreachable',
    'smthWentWrong',
    'importHotKeyNoAccount',
    'walletSetupDidNotComplete'
  ];
  const t = (key: string) => (mockRealRecoveryFlow && keys.includes(key) ? `translated:${key}` : key);
  return { useTranslation: () => ({ t }) };
});
jest.mock('screens/onboarding/common/OnboardingStepLayer', () => ({
  OnboardingStepLayer: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock('components/PageHeader', () => ({ PageHeader: () => null }));
jest.mock('components/ProgressIndicator', () => ({ ProgressIndicator: () => null }));
jest.mock('components/GuardianLogoTile', () => ({ GuardianLogoTile: () => null }));
jest.mock('app/icons/v2', () => ({ Icon: () => null, IconName: {} }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock('screens/onboarding/common/Welcome', () => ({ WelcomeScreen: () => null }));
jest.mock('screens/onboarding/common/ChooseProtection', () => ({ ChooseProtectionScreen: () => null }));
jest.mock('screens/onboarding/common/Confirmation', () => ({
  ConfirmationScreen: (
    props: React.ComponentProps<typeof import('screens/onboarding/common/Confirmation').ConfirmationScreen>
  ) => {
    if (!mockRealConfirmationFlow) return null;
    const { ConfirmationScreen } = jest.requireActual<typeof import('screens/onboarding/common/Confirmation')>(
      'screens/onboarding/common/Confirmation'
    );
    return <ConfirmationScreen {...props} />;
  }
}));
jest.mock('screens/onboarding/common/NetworkNotice', () => ({ NetworkNoticeScreen: () => null }));
jest.mock('screens/onboarding/common/MainnetAccess', () => ({ MainnetAccessScreen: () => null }));
jest.mock('screens/onboarding/common/CreatePassword', () => ({ CreatePasswordScreen: () => null }));
jest.mock('screens/onboarding/common/SetupBiometric', () => ({ SetupBiometricScreen: () => null }));
jest.mock('screens/onboarding/common/SetupPasscode', () => ({ SetupPasscodeScreen: () => null }));
jest.mock('screens/onboarding/common/GuardianIntro', () => ({ GuardianIntroScreen: () => null }));
jest.mock('screens/onboarding/common/MeetGuardian', () => ({ MeetGuardianScreen: () => null }));
jest.mock('screens/onboarding/create-wallet-flow/BackUpSeedPhrase', () => ({ BackUpSeedPhraseScreen: () => null }));
jest.mock('screens/onboarding/create-wallet-flow/SelectRecoveryMethod', () => ({
  SelectRecoveryMethodScreen: () => null
}));
jest.mock('screens/onboarding/create-wallet-flow/SelectTransactionType', () => ({
  SelectTransactionTypeScreen: () => null
}));
jest.mock('screens/onboarding/create-wallet-flow/VerifySeedPhrase', () => ({ VerifySeedPhraseScreen: () => null }));
jest.mock('screens/onboarding/import-wallet-flow/ImportSeedPhrase', () => ({ ImportSeedPhraseScreen: () => null }));
jest.mock('screens/onboarding/import-wallet-flow/SelectImportType', () => ({ SelectImportTypeScreen: () => null }));
jest.mock('screens/onboarding/import-wallet-flow/ImportWalletFile', () => ({ ImportWalletFileScreen: () => null }));
jest.mock('screens/onboarding/import-wallet-flow/ImportHotKey', () => ({ ImportHotKeyScreen: () => null }));

// AwaitFonts wraps children behind a suspense font-load gate; render children
// straight through so the flow probe mounts synchronously.
jest.mock('app/a11y/AwaitFonts', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));

// Router: `navigate` is a spy; `useLocation` returns a controllable hash so we
// can simulate the browser landing on / reloading each onboarding route.
let mockHash = '';
const mockNavigate = jest.fn();
// The router's history listeners, which woozie tells about a location change before React renders it.
const mockHistoryListeners = new Set<() => void>();
jest.mock('lib/woozie', () => ({
  navigate: (...args: any[]) => mockNavigate(...args),
  useLocation: () => ({ hash: mockHash }),
  listen: (listener: () => void) => {
    mockHistoryListeners.add(listener);
    return () => mockHistoryListeners.delete(listener);
  }
}));

// Platform detection as jest.fn()s so a test can flip mobile/desktop per-call.
const mockIsMobileFn = jest.fn();
const mockIsDesktopFn = jest.fn();
jest.mock('lib/platform', () => ({
  isMobile: (...a: any[]) => mockIsMobileFn(...a),
  isDesktop: (...a: any[]) => mockIsDesktopFn(...a)
}));

// Native hardware-security probes reached via dynamic import().
const mockDesktopHW = jest.fn();
const mockBiometricHW = jest.fn();
jest.mock('lib/desktop/secure-storage', () => ({
  isHardwareSecurityAvailable: (...a: any[]) => mockDesktopHW(...a)
}));
jest.mock('lib/biometric', () => ({
  isHardwareSecurityAvailable: (...a: any[]) => mockBiometricHW(...a)
}));

const mockProbeStart = jest.fn();
// The real hook is { state, start, startWithKey, reset }; the key path is what
// the seed-less Guardian import uses, so the stub carries it too.
const mockProbeStartWithKey = jest.fn();
// What the hook would report. A reset, like a newer run, supersedes every earlier run, so its result never lands.
const mockProbe: { state: GuardianProbeState; runs: number } = { state: { status: 'idle' }, runs: 0 };
const mockProbeReset = jest.fn(() => {
  mockProbe.runs += 1;
  mockProbe.state = { status: 'idle' };
});
jest.mock('lib/miden/guardian/use-guardian-probe', () => ({
  useGuardianProbe: () => ({
    state: mockProbe.state,
    start: mockProbeStart,
    startWithKey: mockProbeStartWithKey,
    reset: mockProbeReset
  })
}));

// Chrome side-panel handoff availability (captured once via useMemo at mount).
let mockCanHandoff = false;
jest.mock('lib/extension/side-panel-handoff', () => ({
  canHandoffToSidePanel: () => mockCanHandoff,
  postOnboardingRoute: () => (mockCanHandoff ? '/finish-side-panel' : '/')
}));
// The real set: each route a finished onboarding takes in its tab must be one the running wallet leaves uncovered.
const { ONBOARDING_HANDOFF_ROUTES } = jest.requireActual<typeof import('lib/extension/side-panel-handoff')>(
  'lib/extension/side-panel-handoff'
);

// Miden context + store + intercom sync.
const mockRegisterWallet = jest.fn();
const mockImportWalletFromClient = jest.fn();
const mockRegisterWalletFromHotKey = jest.fn();
jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({
    registerWallet: (...a: any[]) => mockRegisterWallet(...a),
    importWalletFromClient: (...a: any[]) => mockImportWalletFromClient(...a),
    registerWalletFromHotKey: (...a: any[]) => mockRegisterWalletFromHotKey(...a)
  })
}));

const mockPutToStorage = jest.fn();
jest.mock('lib/miden/front/storage', () => ({
  putToStorage: (...a: any[]) => mockPutToStorage(...a)
}));

const mockSyncFromBackend = jest.fn();
jest.mock('lib/store', () => ({
  useWalletStore: (selector: any) => selector({ syncFromBackend: mockSyncFromBackend })
}));

const mockFetchState = jest.fn();
jest.mock('lib/store/hooks/useIntercomSync', () => ({
  fetchStateFromBackend: (...a: any[]) => mockFetchState(...a)
}));

const mockNoteNewWallet = jest.fn(async () => undefined);
jest.mock('lib/borrow/scan-marks', () => ({ noteNewWallet: () => mockNoteNewWallet() }));

const mockSeedWalletPrompt = jest.fn();
jest.mock('lib/wallet-prompts', () => ({
  seedWalletPrompt: (...a: any[]) => mockSeedWalletPrompt(...a),
  WalletPromptType: { VerifySeedPhrase: 'verify-seed-phrase' }
}));

// formatMnemonic pulls in heavy defaults; a passthrough is all Welcome needs.
jest.mock('app/defaults', () => ({
  formatMnemonic: (m: string) => m
}));

// Deterministic 12-word mnemonic so seed generation is assertable.
jest.mock('@miden/hd-key', () => ({
  generateMnemonic: () => 'aa bb cc dd ee ff gg hh ii jj kk ll',
  englishWordlist: ['aa', 'bb', 'cc']
}));

// Capture the latest registered mobile back handler so tests can invoke it.
const mockBackHandlerRef: { current: (() => boolean | void) | null } = { current: null };
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (handler: () => boolean | void) => {
    mockBackHandlerRef.current = handler;
  }
}));

jest.mock('lib/settings/constants', () => ({}));

// Whether the user has already answered the telemetry consent prompt, which
// decides whether a finished onboarding detours through it. Defaults to `true`
// below so the existing destination assertions stay about their own subject; the
// unanswered case has its own describe block.
const mockTelemetryChoice = { made: true };
jest.mock('lib/settings/helpers', () => ({
  hasTelemetryChoice: () => mockTelemetryChoice.made,
  isValidGuardianUrl: () => true,
  sameGuardianEndpoint: (left: string, right: string) => left === right,
  sanitizeGuardianUrl: (url: string) => url
}));

// Telemetry: every beginFlow() call records the flow name and hands back a fresh
// spy handle, so a test can assert both WHICH flows were begun and how each one
// was settled. classifyError is stubbed to a constant so the assertions pin the
// call site's wiring rather than re-testing the classifier (own suite).
type TelemetryHandle = { complete: jest.Mock; cancel: jest.Mock; fail: jest.Mock; step: jest.Mock };
const mockFlowHandles: Array<{ flow: string; handle: TelemetryHandle }> = [];
const mockBeginFlow = jest.fn((flow: string) => {
  const handle: TelemetryHandle = { complete: jest.fn(), cancel: jest.fn(), fail: jest.fn(), step: jest.fn() };
  mockFlowHandles.push({ flow, handle });
  return handle;
});
const mockClassifyError = jest.fn<string, [unknown]>(() => 'unknown');
jest.mock('lib/telemetry', () => ({
  beginFlow: (flow: string) => mockBeginFlow(flow),
  classifyError: (error: unknown) => mockClassifyError(error)
}));

const flowsBegun = () => mockFlowHandles.map(entry => entry.flow);

// Throwing accessor (rather than a `!`) so a missing flow fails with a message
// that names the flow instead of a TypeError on undefined.
function handleFor(flow: string): TelemetryHandle {
  const entry = mockFlowHandles.find(candidate => candidate.flow === flow);
  if (!entry)
    throw new Error(`no telemetry flow was begun for '${flow}' (begun: ${flowsBegun().join(', ') || 'none'})`);
  return entry.handle;
}

// Every argument that reached the telemetry layer, for the privacy assertions.
const telemetryCallArgs = () =>
  JSON.stringify([mockBeginFlow.mock.calls, mockClassifyError.mock.calls, mockFlowHandles.map(e => e.flow)]);

// WalletStatus is a tiny numeric enum used only to detect the Ready state.
jest.mock('lib/shared/types', () => ({
  WalletStatus: { Idle: 0, Locked: 1, Ready: 2 }
}));

// The network notice only shows on a test network; null stands for mainnet.
let mockTestNetworkKey: 'testnet' | 'devnet' | 'localnet' | null = 'testnet';
let mockDeveloperChoice = false;
const mockHasDeveloperNetworkChoice = jest.fn(() => mockDeveloperChoice);
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => mockTestNetworkKey,
  hasDeveloperNetworkChoice: () => mockHasDeveloperNetworkChoice()
}));

// The code a switch to mainnet carried to the code step; the code step itself reads it.
const mockForgetCarriedCode = jest.fn<Promise<void>, []>();
jest.mock('lib/carried-mainnet-code', () => ({
  forgetCarriedMainnetAccessCode: () => mockForgetCarriedCode()
}));

// Default: countdown disabled, so a confirmation still registers. A test that has passed the moment
// replaces this; nothing here advances a launch timer, and inviteOnly stays the rendered sample.
let mockMainnetCountdown: { enabled: boolean; launchAt?: number } | null = { enabled: false };
const mockPrepareMainnet = jest.fn(() => Promise.resolve());
const mockWaitForMainnetPreparation = jest.fn(() => Promise.resolve());
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => ({
    network: 'testnet',
    status: 'ready',
    config: mockMainnetCountdown === null ? null : { mainnetCountdown: mockMainnetCountdown },
    derived: null,
    lastFetch: null
  })
}));
jest.mock('lib/miden/prepare-mainnet', () => ({
  prepareMainnet: () => mockPrepareMainnet(),
  waitForMainnetPreparation: () => mockWaitForMainnetPreparation()
}));

const READY = 2;
const IDLE = 0;
const HOT_KEY_HEX = 'ab'.repeat(32) + ':' + 'cd'.repeat(32);
const IMPORTED_ACCOUNT_BACKUP = {
  accountId: 'account-id',
  publicKeyCommitment: 'a1b2',
  authScheme: 'falcon' as const,
  secretKeyHex: '0102'
};
const VERSION_TWO_PAYLOAD: DecryptedWalletFile = {
  formatVersion: 2,
  seedPhrase: 'alpha beta gamma delta',
  midenClientDbContent: 'miden-db',
  walletDbContent: 'wallet-db',
  accounts: [
    {
      publicKey: 'account-id',
      name: 'Imported account',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: -1,
      authScheme: 'falcon'
    }
  ],
  importedAccounts: [IMPORTED_ACCOUNT_BACKUP]
};

// --- Harness helpers -------------------------------------------------------

let rerenderFn: (ui: React.ReactElement) => void;
let unmountFn: () => void;

async function renderWelcome() {
  await act(async () => {
    const result = render(<Welcome />);
    rerenderFn = result.rerender;
    unmountFn = result.unmount;
  });
  // Flush the mount-time hardware-security check (dynamic import + setState).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Simulate arriving on a new hash (router change / reload) and re-render. Like woozie, the router tells its history
// listeners about the change before React renders it.
async function setHash(h: string) {
  mockHash = h;
  mockHistoryListeners.forEach(listener => listener());
  await act(async () => {
    rerenderFn(<Welcome />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

// The router applies a hash before the next render. Replaying that here lets the in-flight guard
// force Confirmation if the attempt has not released the ref yet.
function followAccessStepNavigation(): void {
  mockNavigate.mockImplementation((to: string) => {
    if (to !== '/#mainnet-access') return;
    mockHash = '#mainnet-access';
    act(() => {
      rerenderFn(<Welcome />);
    });
  });
}

// Dispatch an onboarding action through the captured onAction and await it.
async function dispatch(action: any) {
  await act(async () => {
    await mockFlowProps.current.onAction(action);
    await Promise.resolve();
  });
}

async function stageFileRestore(payload: DecryptedWalletFile = VERSION_TWO_PAYLOAD) {
  await dispatch({ id: 'select-import-type' });
  await setHash('#select-import-type');
  await dispatch({ id: 'import-from-file' });
  await setHash('#import-from-file');
  await dispatch({ id: 'import-wallet-file-submit', payload });
}

// A recovery-phrase import up to its recovery-method submit; Confirmation is the next hash.
async function stageSeedRecovery(recoveryMethod: { walletType: WalletType; guardianEndpoint?: string }) {
  await dispatch({ id: 'select-import-type' });
  await dispatch({ id: 'import-from-seed' });
  await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
  await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
  await dispatch({ id: 'import-select-recovery-method', payload: recoveryMethod });
}

// Run updates the way the browser does, outside act, where the scheduler rather than act decides when passive
// effects flush.
async function outsideAct(run: () => Promise<void>) {
  const previous: unknown = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', false);
  try {
    await run();
  } finally {
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previous);
  }
}

// Keep a render busy past the scheduler's 5 ms frame, as a slow render does in the browser: the scheduler then
// yields to the event loop between that render's commit and its passive effects.
function outlastSchedulerFrame() {
  const end = performance.now() + 20;
  while (performance.now() < end) {
    // spin
  }
}

// Renders Welcome in a host that can take it away the way PageRouter does when the wallet status changes, with no
// history event. The render that removes it is slow enough that the scheduler yields between its commit and that
// commit's passive effects, and the returned function's callback runs in that gap.
async function renderRemovableWelcome() {
  let removeWith: (inGap: () => void) => void = () => undefined;
  const Host = () => {
    const [inGap, setInGap] = React.useState<(() => void) | null>(null);
    removeWith = callback => setInGap(() => callback);
    if (!inGap) return <Welcome />;
    outlastSchedulerFrame();
    queueMicrotask(inGap);
    return null;
  };
  await act(async () => {
    render(<Host />);
  });
  // Flush the mount-time hardware-security check (dynamic import + setState).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  return (inGap: () => void) => removeWith(inGap);
}

const currentStep = () => mockFlowProps.current.step;

const ORIGINAL_E2E = process.env.MIDEN_E2E_TEST;

beforeEach(() => {
  jest.clearAllMocks();
  mockFlowHandles.length = 0;
  mockClassifyError.mockReturnValue('unknown');
  mockHash = '';
  mockHistoryListeners.clear();
  mockCanHandoff = false;
  mockTelemetryChoice.made = true;
  mockFlowProps.current = null;
  mockRealRecoveryFlow = false;
  mockRealConfirmationFlow = false;
  mockOnFlowRender.current = null;
  mockBackHandlerRef.current = null;
  mockTestNetworkKey = 'testnet';
  mockDeveloperChoice = false;
  mockInviteOnly = false;
  mockMainnetCountdown = { enabled: false };
  mockPrepareMainnet.mockReset();
  mockPrepareMainnet.mockImplementation(() => Promise.resolve());
  mockWaitForMainnetPreparation.mockReset();
  mockWaitForMainnetPreparation.mockImplementation(() => Promise.resolve());
  mockIsMobileFn.mockReturnValue(false);
  mockIsDesktopFn.mockReturnValue(false);
  mockDesktopHW.mockResolvedValue(false);
  mockBiometricHW.mockResolvedValue(false);
  mockRegisterWallet.mockResolvedValue(undefined);
  mockImportWalletFromClient.mockResolvedValue(undefined);
  mockRegisterWalletFromHotKey.mockResolvedValue(undefined);
  mockProbeStart.mockResolvedValue(undefined);
  mockProbeStartWithKey.mockResolvedValue(undefined);
  mockProbe.state = { status: 'idle' };
  mockProbe.runs = 0;
  mockPutToStorage.mockResolvedValue(undefined);
  mockSeedWalletPrompt.mockResolvedValue(undefined);
  mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
  process.env.MIDEN_E2E_TEST = 'false';
  window.history.replaceState(null, '', '/');
  delete (globalThis as any).__TEST_SKIP_ONBOARDING;
});

afterEach(() => {
  if (ORIGINAL_E2E === undefined) delete process.env.MIDEN_E2E_TEST;
  else process.env.MIDEN_E2E_TEST = ORIGINAL_E2E;
});

// ===========================================================================
// Render + mount effects
// ===========================================================================

describe('Welcome network policy', () => {
  it('delegates launch policy and keeps Welcome visible only without a route hash', async () => {
    await renderWelcome();
    expect(mockHasDeveloperNetworkChoice).not.toHaveBeenCalled();
    expect(mockNetworkPolicy).toHaveBeenLastCalledWith({ requireInviteOnly: undefined, showWhilePreparing: true });

    await dispatch({ id: 'choose-protection' });
    await setHash('#network-notice');
    expect(mockNetworkPolicy).toHaveBeenLastCalledWith({ requireInviteOnly: undefined, showWhilePreparing: false });
  });

  it('keeps the configured launch policy in E2E builds', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    await renderWelcome();
    expect(mockNetworkPolicy).toHaveBeenLastCalledWith({ requireInviteOnly: undefined, showWhilePreparing: true });
  });

  it('keeps an explicit developer network choice', async () => {
    mockDeveloperChoice = true;
    await renderWelcome();
    expect(mockNetworkPolicy).toHaveBeenLastCalledWith({ requireInviteOnly: undefined, showWhilePreparing: true });
  });

  it('recovery skips the test-network notice while the host requires mainnet', async () => {
    mockInviteOnly = true;
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });

    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#network-notice');
  });
});

describe('Welcome — mount & hardware-security check', () => {
  it('renders the onboarding flow on the Welcome step by default', async () => {
    await renderWelcome();
    expect(mockFlowProps.current).not.toBeNull();
    expect(currentStep()).toBe(OnboardingStep.Welcome);
    expect(mockFlowProps.current.seedPhrase).toBeNull();
    expect(mockFlowProps.current.onboardingType).toBeNull();
    // Extension/web: neither desktop nor mobile → hardware security stays false.
    expect(mockFlowProps.current.isHardwareSecurityAvailable).toBe(false);
    expect(mockDesktopHW).not.toHaveBeenCalled();
    expect(mockBiometricHW).not.toHaveBeenCalled();
  });

  it('detects desktop hardware security via secure-storage', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockDesktopHW.mockResolvedValue(true);
    await renderWelcome();
    expect(mockDesktopHW).toHaveBeenCalled();
    expect(mockFlowProps.current.isHardwareSecurityAvailable).toBe(true);
  });

  it('detects mobile hardware security via the biometric module', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    expect(mockBiometricHW).toHaveBeenCalled();
    expect(mockFlowProps.current.isHardwareSecurityAvailable).toBe(true);
  });

  it('swallows a failing desktop hardware-security probe and reports unavailable', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockDesktopHW.mockRejectedValue(new Error('no TPM'));
    await renderWelcome();
    expect(mockFlowProps.current.isHardwareSecurityAvailable).toBe(false);
  });

  it('falls through to unavailable when platform flips between the guard and the branch checks', async () => {
    // Passes the `!isDesktop() && !isMobile()` guard (first isDesktop() → true)
    // but then neither branch matches inside the try (second isDesktop() → false,
    // isMobile() → false), exercising the trailing `return false`.
    mockIsDesktopFn.mockReturnValueOnce(true).mockReturnValue(false);
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    expect(mockFlowProps.current.isHardwareSecurityAvailable).toBe(false);
    expect(mockDesktopHW).not.toHaveBeenCalled();
    expect(mockBiometricHW).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// Hash-driven step effect
// ===========================================================================

describe('Welcome — hash → step routing', () => {
  it('routes #select-wallet-type to SelectWalletType (create)', async () => {
    await renderWelcome();
    await setHash('#select-wallet-type');
    expect(currentStep()).toBe(OnboardingStep.SelectWalletType);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
  });

  it('renders the ChooseProtection screen on mobile', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await setHash('#choose-protection');
    expect(currentStep()).toBe(OnboardingStep.ChooseProtection);
  });

  it('redirects #choose-protection to the password step where biometric cannot work', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#choose-protection');
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(currentStep()).not.toBe(OnboardingStep.ChooseProtection);
  });

  it('renders SetupPasscode on mobile', async () => {
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await setHash('#setup-passcode');
    expect(currentStep()).toBe(OnboardingStep.SetupPasscode);
  });

  it('redirects #setup-passcode to the password step off mobile', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#setup-passcode');
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(currentStep()).not.toBe(OnboardingStep.SetupPasscode);
  });

  it('redirects #setup-biometric to the password step off mobile', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#setup-biometric');
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(currentStep()).not.toBe(OnboardingStep.SetupBiometric);
  });

  // The create seed exists only once a protection step is submitted; desktop's password submit generates it.
  const enterCreateWithSeed = async () => {
    mockIsMobileFn.mockReturnValue(false);
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockFlowProps.current.seedPhrase).not.toBeNull();
  };

  it('routes #guardian-intro to GuardianIntro inside a create flow', async () => {
    await renderWelcome();
    await enterCreateWithSeed();
    await setHash('#guardian-intro');
    expect(currentStep()).toBe(OnboardingStep.GuardianIntro);
  });

  it('routes #meet-guardian to MeetGuardian inside a create flow', async () => {
    await renderWelcome();
    await enterCreateWithSeed();
    await setHash('#meet-guardian');
    expect(currentStep()).toBe(OnboardingStep.MeetGuardian);
  });

  // The full-page picker is retired; an old link to it lands where the sheet that replaced it opens.
  it('lands an old #choose-guardian link on the Meet your Guardian step', async () => {
    await renderWelcome();
    await enterCreateWithSeed();
    await setHash('#choose-guardian');
    expect(currentStep()).toBe(OnboardingStep.MeetGuardian);
  });

  it.each(['#guardian-intro', '#meet-guardian'])(
    'redirects %s back to Welcome while the create flow has no seed yet',
    async hash => {
      await renderWelcome();
      await setHash('#select-wallet-type');
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
      expect(currentStep()).toBe(OnboardingStep.SelectWalletType);
    }
  );

  it.each(['#select-wallet-type', '#choose-protection'])(
    '%s starts a create with no credentials left over from an import',
    async hash => {
      mockIsMobileFn.mockReturnValue(true);
      await renderWelcome();
      await dispatch({ id: 'select-import-type' });
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      expect(mockFlowProps.current.seedPhrase).not.toBeNull();
      await setHash(hash);
      expect(mockFlowProps.current.seedPhrase).toBeNull();
      expect(mockFlowProps.current.password).toBeNull();
    }
  );

  // Every point that starts a create resets the whole flow state an earlier attempt left behind. The flag runs an entry
  // on a mobile whose probe passes, the only place biometric setup renders.
  const CREATE_ENTRIES: Array<[string, () => Promise<void>, boolean]> = [
    ['the choose-protection action', () => dispatch({ id: 'choose-protection' }), false],
    ['#select-wallet-type', () => setHash('#select-wallet-type'), false],
    ['#choose-protection', () => setHash('#choose-protection'), false],
    ['#setup-biometric', () => setHash('#setup-biometric'), true]
  ];

  it.each(CREATE_ENTRIES)('%s drops a seed import and its password', async (_name, enter, biometricDevice) => {
    mockIsMobileFn.mockReturnValue(biometricDevice);
    mockBiometricHW.mockResolvedValue(biometricDevice);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await enter();
    expect(mockFlowProps.current.seedPhrase).toBeNull();
    expect(mockFlowProps.current.password).toBeNull();
  });

  it.each(CREATE_ENTRIES)('%s drops a pasted-key import', async (_name, enter, biometricDevice) => {
    mockIsMobileFn.mockReturnValue(biometricDevice);
    mockBiometricHW.mockResolvedValue(biometricDevice);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-hot-key-submit', payload: 'deadbeef' });
    expect(mockFlowProps.current.importViaKey).toBe(true);
    await enter();
    expect(mockFlowProps.current.importViaKey).toBe(false);
  });

  it('a create begun after a staged file restore neither restores the file nor offers the way back to it', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await stageFileRestore();
    await setHash('#choose-protection');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    // Back from Confirmation is offered only to a file restore (a walletFilePayload still held).
    expect(mockFlowProps.current.canGoBack).toBe(false);

    // register() checks for a staged file before anything else, so a kept payload would restore it here.
    await dispatch({ id: 'confirmation' });
    expect(mockImportWalletFromClient).not.toHaveBeenCalled();
    expect(mockRegisterWallet).toHaveBeenCalled();
  });

  it.each(['#meet-guardian'])(
    'redirects %s back to Welcome when the seed belongs to an import still in progress',
    async hash => {
      await renderWelcome();
      await dispatch({ id: 'select-import-type' });
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
      expect(mockFlowProps.current.seedPhrase).not.toBeNull();
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
      expect(currentStep()).not.toBe(OnboardingStep.MeetGuardian);
    }
  );

  it.each(['#meet-guardian'])(
    'redirects %s back to Welcome after a seed import is turned into a create by #setup-biometric',
    async hash => {
      mockIsMobileFn.mockReturnValue(true);
      mockBiometricHW.mockResolvedValue(true);
      await renderWelcome();
      await dispatch({ id: 'select-import-type' });
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
      await setHash('#setup-biometric');
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    }
  );

  it.each(['#meet-guardian'])(
    'redirects %s back to Welcome after the create it belonged to was cancelled',
    async hash => {
      mockIsMobileFn.mockReturnValue(false);
      await renderWelcome();
      await dispatch({ id: 'choose-protection' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      expect(mockFlowProps.current.seedPhrase).not.toBeNull();
      // Back from the flow's first step cancels it and returns to Welcome.
      await setHash('#mainnet-access');
      await dispatch({ id: 'back' });
      expect(mockNavigate).toHaveBeenCalledWith('/');
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    }
  );

  it.each(['#meet-guardian'])(
    'redirects %s back to Welcome after the user went back to Welcome by history',
    async hash => {
      mockIsMobileFn.mockReturnValue(false);
      await renderWelcome();
      await dispatch({ id: 'choose-protection' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await setHash('#meet-guardian');
      // Browser back to Welcome: arriving there from inside the flow ends the attempt.
      await setHash('');
      expect(mockFlowProps.current.seedPhrase).toBeNull();
      expect(mockFlowProps.current.password).toBeNull();
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    }
  );

  it('keeps a biometric create when Meet your Guardian goes back to its biometric step', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    const seed = mockFlowProps.current.seedPhrase;
    expect(seed).not.toBeNull();
    await setHash('#meet-guardian');
    expect(currentStep()).toBe(OnboardingStep.MeetGuardian);
    await setHash('#setup-biometric');
    expect(currentStep()).toBe(OnboardingStep.SetupBiometric);
    expect(mockFlowProps.current.seedPhrase).toBe(seed);
    await setHash('#meet-guardian');
    expect(currentStep()).toBe(OnboardingStep.MeetGuardian);
  });

  // Each row is a hash the flow-state effect would act on; the attempt hold is the only thing stopping it.
  const holdAttempt = async (enterConfirmation: () => Promise<void>, hash: string, password: string) => {
    let failRegistration: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      })
    );
    await renderWelcome();
    await enterConfirmation();
    await setHash('#confirmation');
    const seed = mockFlowProps.current.seedPhrase;
    let attempt: Promise<void> | undefined;
    await act(async () => {
      attempt = mockFlowProps.current.onAction({ id: 'confirmation' });
    });

    await setHash(hash);
    expect(mockFlowProps.current.password).toBe(password);
    expect(mockFlowProps.current.seedPhrase).toBe(seed);

    await act(async () => {
      failRegistration(new Error('boom'));
      await attempt;
    });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockRegisterWallet.mock.calls[1]).toEqual(mockRegisterWallet.mock.calls[0]);
  };

  it.each(['', '#select-wallet-type', '#choose-protection'])(
    'leaves a running create attempt its credentials when the hash changes to "%s"',
    async hash => {
      expect.hasAssertions();
      mockIsMobileFn.mockReturnValue(false);
      await holdAttempt(
        async () => {
          await dispatch({ id: 'choose-protection' });
          await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
          await setHash('#meet-guardian');
          await dispatch({
            id: 'choose-guardian-submit',
            payload: { guardianId: 'g1', guardianEndpoint: 'https://g1' }
          });
        },
        hash,
        'pw'
      );
    }
  );

  it('leaves a running import attempt its credentials when the hash changes to #setup-biometric', async () => {
    expect.hasAssertions();
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await holdAttempt(
      async () => {
        await dispatch({ id: 'select-import-type' });
        await dispatch({ id: 'import-from-seed' });
        await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
        await dispatch({ id: 'create-password-submit', payload: { password: 'ipw' } });
        await dispatch({ id: 'import-select-recovery-method', payload: { walletType: WalletType.OnChain } });
      },
      '#setup-biometric',
      'ipw'
    );
  });

  // A Guardian import whose lookup fails at Confirmation raises guardianLookupFailure for that seed.
  const failGuardianImport = async () => {
    mockRegisterWallet.mockRejectedValueOnce(new Error('no guardian for this seed'));
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.guardianLookupFailure).toBe('no guardian for this seed');
  };

  it('does not show an abandoned import its lookup failure after a return to Welcome', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await failGuardianImport();
    await setHash('');
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
  });

  it('a re-run of guardian detection retires the lookup failure', async () => {
    await renderWelcome();
    await failGuardianImport();
    await dispatch({ id: 'retry-guardian-probe' });
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
  });

  it('a pasted key retires the lookup failure of the seed before it', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await failGuardianImport();
    await dispatch({ id: 'import-hot-key-submit', payload: 'deadbeef' });
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
  });

  it.each([['the select-import-type action', () => dispatch({ id: 'select-import-type' })]])(
    '%s starts an import with no credentials from the last one',
    async (_name, enter) => {
      mockIsMobileFn.mockReturnValue(false);
      await renderWelcome();
      await dispatch({ id: 'select-import-type' });
      await setHash('#import-from-seed');
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await setHash('#import-select-recovery-method');
      await enter();
      expect(mockFlowProps.current.seedPhrase).toBeNull();
      expect(mockFlowProps.current.password).toBeNull();
    }
  );

  it('an import resumed through #select-import-type by history keeps its credentials', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    // Browser back to the import-type chooser, then forward again.
    await setHash('#select-import-type');
    await setHash('#import-from-seed');
    expect(mockFlowProps.current.seedPhrase).toEqual(['aa', 'bb', 'cc', 'dd']);
    expect(mockFlowProps.current.password).toBe('pw');
  });

  it('a create that lands on #select-import-type does not carry its seed into the import', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockFlowProps.current.seedPhrase).not.toBeNull();
    await setHash('#select-import-type');
    expect(mockFlowProps.current.seedPhrase).toBeNull();
    expect(mockFlowProps.current.password).toBeNull();
  });

  it("retires an abandoned import's Guardian discovery on the way back to Welcome", async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    mockProbeReset.mockClear();
    await setHash('');
    expect(mockProbeReset).toHaveBeenCalled();
  });

  it.each([
    ['the fully private account', { guardianId: NO_GUARDIAN_ID, guardianEndpoint: '' }],
    ['a Guardian with its endpoint', { guardianId: 'g1', guardianEndpoint: 'https://g1' }]
  ])('a new create does not inherit %s from an abandoned attempt', async (_name, pick) => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#meet-guardian');
    await dispatch({ id: 'choose-guardian-submit', payload: pick });
    await setHash('');

    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw2' } });
    // A history jump straight to Confirmation, past the guardian step.
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    const call = mockRegisterWallet.mock.calls.at(-1);
    expect(call?.[0]).toBe(WalletType.Guardian);
    expect(call?.[4]).toBeUndefined();
  });

  it('restores the biometric preference for the next attempt', async () => {
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await setHash('#confirmation');
    await dispatch({ id: 'switch-to-password' });
    expect(mockFlowProps.current.useBiometric).toBe(false);
    await setHash('');
    expect(mockFlowProps.current.useBiometric).toBe(true);
  });

  it('does not carry a failed biometric attempt into the next one', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockRegisterWallet.mockRejectedValue(new Error('face not recognised'));
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.biometricAttempts).toBe(1);

    await setHash('');
    expect(mockFlowProps.current.biometricAttempts).toBe(0);
    expect(mockFlowProps.current.biometricError).toBeNull();
  });

  it.each(['#meet-guardian'])(
    'redirects %s back to Welcome when the only seed is left over from an import',
    async hash => {
      mockIsMobileFn.mockReturnValue(false);
      await renderWelcome();
      await dispatch({ id: 'select-import-type' });
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      // Back on Welcome, the user starts a create instead: it begins with no credentials.
      await dispatch({ id: 'choose-protection' });
      expect(mockFlowProps.current.seedPhrase).toBeNull();
      expect(mockFlowProps.current.password).toBeNull();
      mockNavigate.mockClear();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    }
  );

  it.each(['#meet-guardian'])('redirects %s back to Welcome when onboarding state was lost', async hash => {
    await renderWelcome();
    await setHash(hash);
    // A reload keeps the hash and loses the generated seed; Confirmation would never register.
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).toBe(OnboardingStep.Welcome);
    expect(mockFlowProps.current.onboardingType).toBeNull();
  });

  it.each(['#meet-guardian'])('redirects %s back to Welcome instead of turning an import into a create', async hash => {
    await renderWelcome();
    await setHash('#select-import-type');
    await setHash(hash);
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).toBe(OnboardingStep.SelectImportType);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
  });

  it('routes #import-from-seed to ImportFromSeed (import)', async () => {
    await renderWelcome();
    await setHash('#import-from-seed');
    expect(currentStep()).toBe(OnboardingStep.ImportFromSeed);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
  });

  it('routes the import type and encrypted wallet file hashes', async () => {
    await renderWelcome();

    await setHash('#select-import-type');
    expect(currentStep()).toBe(OnboardingStep.SelectImportType);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);

    await setHash('#import-from-file');
    expect(currentStep()).toBe(OnboardingStep.ImportFromFile);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
  });

  it('redirects #create-password back to Welcome when onboarding state was lost', async () => {
    await renderWelcome();
    await setHash('#create-password');
    // onboardingType is null on a fresh reload → bounce to '/'.
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).not.toBe(OnboardingStep.CreatePassword);
  });

  it('renders CreatePassword when onboarding state is present', async () => {
    await renderWelcome();
    // Establish onboardingType via an action first.
    await dispatch({ id: 'select-import-type' });
    await setHash('#create-password');
    expect(currentStep()).toBe(OnboardingStep.CreatePassword);
  });

  it('routes #import-select-recovery-method', async () => {
    await renderWelcome();
    await setHash('#import-select-recovery-method');
    expect(currentStep()).toBe(OnboardingStep.ImportSelectRecoveryMethod);
  });

  it('redirects #confirmation to Welcome when no password has been set', async () => {
    await renderWelcome();
    await setHash('#confirmation');
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).not.toBe(OnboardingStep.Confirmation);
  });

  it('renders Confirmation once a password exists', async () => {
    await renderWelcome();
    // setup-passcode-submit commits a password.
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
  });

  it('ignores unknown hashes (default branch) and returns to Welcome on empty hash', async () => {
    await renderWelcome();
    await setHash('#select-wallet-type');
    expect(currentStep()).toBe(OnboardingStep.SelectWalletType);
    await setHash('#not-a-real-route');
    // default branch: step unchanged.
    expect(currentStep()).toBe(OnboardingStep.SelectWalletType);
    await setHash('');
    expect(currentStep()).toBe(OnboardingStep.Welcome);
  });
});

// ===========================================================================
// onAction — forward navigation branches
// ===========================================================================

describe('Welcome - mainnet access and the network notice (#875)', () => {
  it.each(['#select-wallet-type', '#choose-protection', '#setup-biometric', '#setup-passcode'])(
    'requires a code for the direct create route %s in invite-only mode',
    async hash => {
      mockInviteOnly = true;
      await renderWelcome();
      await setHash(hash);
      expect(mockNavigate).toHaveBeenLastCalledWith('/');
      expect(currentStep()).toBe(OnboardingStep.Welcome);
    }
  );

  it('sends a general create action in invite-only mode back to Welcome: no create screen without a code', async () => {
    mockInviteOnly = true;
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await setHash('#network-notice');
    expect(mockNavigate).toHaveBeenLastCalledWith('/');
    expect(currentStep()).toBe(OnboardingStep.Welcome);
  });

  it('hands the host its invite-only variant and unlock', async () => {
    mockInviteOnly = true;
    await renderWelcome();
    expect(mockFlowProps.current.inviteOnly).toBe(true);
    mockFlowProps.current.onUnlockInviteOnly();
    expect(mockUnlockInviteOnly).toHaveBeenCalledTimes(1);
  });

  it('allows mainnet recovery without a code in invite-only mode', async () => {
    mockInviteOnly = true;
    mockTestNetworkKey = null;
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#select-import-type');
    await setHash('#import-from-seed');
    expect(currentStep()).toBe(OnboardingStep.ImportFromSeed);
  });

  it('keeps the accepted code through the mobile protection screen', async () => {
    mockInviteOnly = true;
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    await setHash('#choose-protection');
    expect(currentStep()).toBe(OnboardingStep.ChooseProtection);
    await setHash('#setup-biometric');
    expect(currentStep()).toBe(OnboardingStep.SetupBiometric);
  });

  it('invite-only Welcome: parks the create flow behind the mainnet access step and starts it on an accepted code', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
    await setHash('#mainnet-access');
    expect(currentStep()).toBe(OnboardingStep.MainnetAccess);

    mockNavigate.mockClear();
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#network-notice');
  });

  it('asks for the code on mainnet too: the step is not a test-network screen', async () => {
    mockTestNetworkKey = null;
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
    await setHash('#mainnet-access');
    expect(currentStep()).toBe(OnboardingStep.MainnetAccess);
  });

  it('parks the create flow behind the notice and starts it on acknowledge', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#network-notice');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#mainnet-access');
    await setHash('#network-notice');
    expect(currentStep()).toBe(OnboardingStep.NetworkNotice);

    mockNavigate.mockClear();
    await dispatch({ id: 'network-notice-acknowledge' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });

  it('parks the import flow behind the notice and starts it on acknowledge', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#network-notice');

    mockNavigate.mockClear();
    await dispatch({ id: 'network-notice-acknowledge' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
  });

  it('bounces #mainnet-access to Welcome when the chosen flow was lost (reload)', async () => {
    await renderWelcome();
    await setHash('#mainnet-access');
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).not.toBe(OnboardingStep.MainnetAccess);
  });

  it('ignores a code check that answers after Back left the code step', async () => {
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'back' });
    await setHash('');
    mockNavigate.mockClear();

    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(currentStep()).toBe(OnboardingStep.Welcome);
  });

  it('back from the mainnet access step returns to Welcome', async () => {
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('keeps the code a switch carried while the invite flow goes on, and forgets it once the flow is left', async () => {
    mockInviteOnly = true;
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    await setHash('#create-password');
    expect(mockForgetCarriedCode).not.toHaveBeenCalled();

    await dispatch({ id: 'back' });
    await setHash('');
    expect(mockForgetCarriedCode).toHaveBeenCalled();
  });

  it('keeps the code a switch carried when a recovery is left: only the create flow it was offered to ends it', async () => {
    mockInviteOnly = true;
    mockTestNetworkKey = null;
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#select-import-type');
    await dispatch({ id: 'back' });
    await setHash('');
    expect(mockNavigate).toHaveBeenLastCalledWith('/');
    expect(mockForgetCarriedCode).not.toHaveBeenCalled();
  });

  it('skips the notice on mainnet', async () => {
    mockTestNetworkKey = null;
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#create-password');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#network-notice');

    await dispatch({ id: 'select-import-type' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#select-import-type');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#network-notice');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#mainnet-access');
  });

  it('bounces #network-notice to Welcome when the chosen flow was lost (reload)', async () => {
    await renderWelcome();
    await setHash('#network-notice');
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).not.toBe(OnboardingStep.NetworkNotice);
  });

  it('bounces #network-notice to Welcome on mainnet', async () => {
    mockTestNetworkKey = null;
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await setHash('#network-notice');
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(currentStep()).not.toBe(OnboardingStep.NetworkNotice);
  });

  it('back from the notice returns to Welcome', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await setHash('#network-notice');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });
});

describe('Welcome - the finishing mark around a tapped confirmation', () => {
  async function reachConfirmation() {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#choose-protection');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    mockMarks.length = 0;
  }

  it('holds the mark through registration and the Ready wait, arms it before the wait, and releases it after navigating', async () => {
    const warn = jest.spyOn(console, 'warn');
    let heldDuringRegister: boolean | undefined;
    let heldDuringReadyWait: boolean | undefined;
    mockRegisterWallet.mockImplementationOnce(async () => {
      heldDuringRegister = isOnboardingFinishing();
    });
    mockFetchState.mockImplementationOnce(async () => {
      heldDuringReadyWait = isOnboardingFinishing();
      return { status: READY, accounts: [{}] };
    });
    await reachConfirmation();
    mockNavigate.mockClear();

    await dispatch({ id: 'confirmation' });

    expect(heldDuringRegister).toBe(true);
    expect(heldDuringReadyWait).toBe(true);
    const [mark] = mockMarks;
    expect(mark!.arm.mock.invocationCallOrder[0]!).toBeGreaterThan(mockRegisterWallet.mock.invocationCallOrder[0]!);
    expect(mark!.arm.mock.invocationCallOrder[0]!).toBeLessThan(mockFetchState.mock.invocationCallOrder[0]!);
    expect(mark!.release.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockNavigate.mock.invocationCallOrder[mockNavigate.mock.invocationCallOrder.length - 1]!
    );
    expect(isOnboardingFinishing()).toBe(false);
    expect(finishWarns(warn)).toHaveLength(0);
    warn.mockRestore();
  });

  it('releases the mark when registration fails', async () => {
    mockRegisterWallet.mockRejectedValueOnce(new Error('boom'));
    await reachConfirmation();

    await dispatch({ id: 'confirmation' });

    expect(mockMarks[0]!.release).toHaveBeenCalled();
    expect(isOnboardingFinishing()).toBe(false);
  });
});

// Android 9 and 10 fail the hardware probe the vault's biometric protection reads, so a create there sets a passcode.
describe("Welcome - the protection chooser follows the vault's hardware probe (#1311)", () => {
  beforeEach(() => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(false);
    mockTestNetworkKey = null;
  });

  // Lands where the last navigation went, and on through any redirect a route's guard makes there, as the router would.
  async function followNavigation() {
    for (let hop = 0; hop < 5; hop += 1) {
      const target = mockNavigate.mock.calls.at(-1)?.[0];
      if (typeof target !== 'string' || target.replace(/^\//, '') === mockHash) return;
      await setHash(target.replace(/^\//, ''));
    }
  }

  const pendingProbe = () => {
    let answer: (available: boolean) => void = () => undefined;
    mockBiometricHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answer = resolve;
      })
    );
    return (available: boolean) =>
      act(async () => {
        answer(available);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
  };

  it('starts a create on SetupPasscode, never ChooseProtection, where the probe answered false', async () => {
    const steps: OnboardingStep[] = [];
    mockOnFlowRender.current = props => steps.push(props.step);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await followNavigation();
    expect(currentStep()).toBe(OnboardingStep.SetupPasscode);
    expect(steps).not.toContain(OnboardingStep.ChooseProtection);
    expect(mockFlowProps.current.skipProtectionChoice).toBe(true);
  });

  it('redirects a direct #choose-protection to SetupPasscode where the probe answered false', async () => {
    await renderWelcome();
    mockNavigate.mockClear();
    await setHash('#choose-protection');
    await followNavigation();
    expect(currentStep()).toBe(OnboardingStep.SetupPasscode);
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
  });

  it('holds #choose-protection while the probe is pending and shows the chooser once it passes', async () => {
    const answerProbe = pendingProbe();
    await renderWelcome();
    mockNavigate.mockClear();
    await setHash('#choose-protection');
    expect(currentStep()).toBe(OnboardingStep.Welcome);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockFlowProps.current.skipProtectionChoice).toBe(false);

    await answerProbe(true);
    expect(currentStep()).toBe(OnboardingStep.ChooseProtection);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockFlowProps.current.skipProtectionChoice).toBe(false);
  });

  it('holds #choose-protection while the probe is pending and sends it to SetupPasscode once it fails', async () => {
    const answerProbe = pendingProbe();
    await renderWelcome();
    mockNavigate.mockClear();
    await setHash('#choose-protection');
    expect(mockNavigate).not.toHaveBeenCalled();

    await answerProbe(false);
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
    expect(currentStep()).not.toBe(OnboardingStep.ChooseProtection);
  });

  it('redirects #setup-biometric to SetupPasscode, never SetupBiometric, where the probe answered false', async () => {
    const steps: OnboardingStep[] = [];
    mockOnFlowRender.current = props => steps.push(props.step);
    await renderWelcome();
    mockNavigate.mockClear();
    await setHash('#setup-biometric');
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
    expect(steps).not.toContain(OnboardingStep.SetupBiometric);
  });

  it('holds #setup-biometric while the probe is pending and shows biometric setup once it passes', async () => {
    const answerProbe = pendingProbe();
    await renderWelcome();
    mockNavigate.mockClear();
    await setHash('#setup-biometric');
    expect(currentStep()).not.toBe(OnboardingStep.SetupBiometric);
    expect(mockNavigate).not.toHaveBeenCalled();

    await answerProbe(true);
    expect(currentStep()).toBe(OnboardingStep.SetupBiometric);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('takes Back from SetupPasscode to Welcome where the probe answered false', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create
    await setHash('#setup-passcode');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#choose-protection');
  });

  it('still offers the chooser where the probe passed', async () => {
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await followNavigation();
    expect(currentStep()).toBe(OnboardingStep.ChooseProtection);
    expect(mockFlowProps.current.skipProtectionChoice).toBe(false);
  });
});

describe('Welcome — onAction forward navigation', () => {
  it('choose-protection routes through the notice to the protection step', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenLastCalledWith('/#network-notice');
    await dispatch({ id: 'network-notice-acknowledge' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#choose-protection');
  });

  it('choose-protection off mobile skips straight to create-password after the notice', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#network-notice');
    await dispatch({ id: 'network-notice-acknowledge' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#create-password');
  });

  it('setup-passcode and setup-biometric navigate to their screens', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode' });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
    await dispatch({ id: 'setup-biometric' });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-biometric');
  });

  it('setup-biometric-submit generates a seed and routes to guardian selection', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    expect(mockFlowProps.current.seedPhrase).toEqual('aa bb cc dd ee ff gg hh ii jj kk ll'.split(' '));
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenCalledWith('/#guardian-intro');
  });

  it('setup-passcode-submit commits the passcode as the password', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '654321' });
    expect(mockFlowProps.current.password).toBe('654321');
    expect(mockFlowProps.current.seedPhrase).not.toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/#guardian-intro');
  });

  it('guardian-intro-submit goes on from the intro to the operator screen', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '654321' });
    await setHash('#guardian-intro');
    expect(currentStep()).toBe(OnboardingStep.GuardianIntro);
    mockNavigate.mockClear();
    await dispatch({ id: 'guardian-intro-submit' });
    expect(mockNavigate).toHaveBeenCalledWith('/#meet-guardian');
  });

  it('select-import-type goes through the notice to the import choice screen', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    expect(mockNavigate).toHaveBeenLastCalledWith('/#network-notice');
    await dispatch({ id: 'network-notice-acknowledge' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#select-import-type');
  });

  it('ignores unrecognised action ids (default) without throwing', async () => {
    await renderWelcome();
    await dispatch({ id: 'totally-unknown' });
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// choose-guardian-submit branches
// ===========================================================================

describe('Welcome — choose-guardian-submit', () => {
  it('goes straight to confirmation when a passcode password already exists (and threads the picked endpoint)', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '111111' });
    mockNavigate.mockClear();
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    // The picked endpoint is held in state, never written to storage, and
    // threaded into registerWallet.
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      '111111',
      expect.any(String),
      false,
      'https://g',
      undefined
    );
  });

  it('uses hardware-only protection when biometric hardware is available', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' }); // seed, no password
    mockNavigate.mockClear();
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    expect(mockFlowProps.current.password).toBe('__HARDWARE_ONLY__');
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
  });

  it('falls back to the password screen when no hardware security is available', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(false);
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    mockNavigate.mockClear();
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    expect(mockFlowProps.current.password).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });

  it('routes a No guardian selection to an OffChain wallet without storing a guardian endpoint', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '111111' });
    mockPutToStorage.mockClear();
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: NO_GUARDIAN_ID, guardianEndpoint: '' } });
    // The no-guardian branch leaves the endpoint unbound: nothing is written to
    // storage, and `undefined` is threaded through registerWallet instead.
    expect(mockPutToStorage).not.toHaveBeenCalled();
    // driving to confirmation registers a private, no-guardian (OffChain) wallet
    await dispatch({ id: 'confirmation' });
    // ...threading an UNDEFINED guardian endpoint, the no-guardian marker the
    // non-guardian spawn branch relies on.
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.OffChain,
      '111111',
      expect.any(String),
      false,
      undefined,
      undefined
    );
  });
});

// ===========================================================================
// import-*-submit branches
// ===========================================================================

describe('Welcome — import submits', () => {
  it('import-seed-phrase-submit skips password to recovery-method under hardware security', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    expect(mockFlowProps.current.seedPhrase).toEqual(['aa', 'bb', 'cc', 'dd']);
    expect(mockFlowProps.current.password).toBe('__HARDWARE_ONLY__');
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('import-seed-phrase-submit shows the password screen without hardware security', async () => {
    await renderWelcome();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });

  it('import-seed-phrase-submit shows the passcode screen on mobile without hardware security', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(false);
    await renderWelcome();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
  });

  it('stores one parsed file payload and skips Guardian discovery on the password path', async () => {
    await renderWelcome();

    await stageFileRestore();

    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    expect(mockFlowProps.current.seedPhrase).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(mockNavigate).toHaveBeenLastCalledWith('/#create-password');
    expect(mockProbeStart).not.toHaveBeenCalled();
  });

  it('routes a file restore through passcode protection on mobile without hardware security', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(false);
    await renderWelcome();

    await stageFileRestore();
    expect(mockNavigate).toHaveBeenLastCalledWith('/#setup-passcode');

    await setHash('#setup-passcode');
    await dispatch({ id: 'setup-passcode-submit', payload: '654321' });
    expect(mockFlowProps.current.password).toBe('654321');
    expect(mockNavigate).toHaveBeenLastCalledWith('/#confirmation');
  });

  it('routes a file restore directly to confirmation when hardware protection is available', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();

    await stageFileRestore();

    expect(mockFlowProps.current.password).toBe('__HARDWARE_ONLY__');
    expect(mockNavigate).toHaveBeenLastCalledWith('/#confirmation');
  });
});

// ===========================================================================
// create-password-submit branches
// ===========================================================================

describe('Welcome — create-password-submit', () => {
  it('create flow off mobile generates a seed and heads to guardian selection', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockFlowProps.current.password).toBe('pw');
    expect(mockFlowProps.current.seedPhrase).not.toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/#guardian-intro');
  });

  it('seed-phrase import routes to recovery-method selection', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' }); // onboardingType = Import
    await dispatch({ id: 'import-from-seed' });
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('file import routes directly to confirmation without Guardian or wallet-type selection', async () => {
    await renderWelcome();
    await stageFileRestore();
    mockNavigate.mockClear();

    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });

    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#meet-guardian');
  });

  it('otherwise proceeds directly to confirmation (mobile create path)', async () => {
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create (mobile)
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
  });
});

// ===========================================================================
// import-select-recovery-method branches
// ===========================================================================

describe('Welcome — import-select-recovery-method', () => {
  it('captures the guardian endpoint for guardian wallets and threads it into registerWallet', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    // The endpoint is threaded into registerWallet, never written to storage.
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      true,
      'https://g',
      undefined
    );
  });

  it('threads no endpoint for non-guardian wallets', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.OffChain }
    });
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.OffChain,
      'pw',
      expect.any(String),
      true,
      undefined,
      undefined
    );
  });
});

// ===========================================================================
// A new account from the phrase an import entered, when no backup was found
// ===========================================================================

describe('Welcome — a new account from an entered phrase', () => {
  // A seed import up to its recovery-method step, where the lookup found nothing.
  async function stageNoBackup() {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#import-select-recovery-method');
  }

  async function stageReusedPhrase() {
    await stageNoBackup();
    await dispatch({ id: 'create-with-phrase' });
    await setHash('#reused-phrase');
  }

  it('offers the new account only to a seed import on a network that can create one', async () => {
    await stageNoBackup();
    expect(mockFlowProps.current.canCreateWithPhrase).toBe(true);
  });

  it('does not offer it on an invite-only network, which cannot create without a code', async () => {
    mockInviteOnly = true;
    await stageNoBackup();
    expect(mockFlowProps.current.canCreateWithPhrase).toBe(false);
  });

  it('does not offer it to a hot-key import, which holds no phrase', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-key' });
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#import-select-recovery-method');
    expect(mockFlowProps.current.canCreateWithPhrase).toBe(false);
  });

  it('shows the reused-phrase warning before anything is created, as a create flow on the same phrase', async () => {
    await stageNoBackup();
    await dispatch({ id: 'create-with-phrase' });

    expect(mockNavigate).toHaveBeenCalledWith('/#reused-phrase');
    await setHash('#reused-phrase');
    expect(currentStep()).toBe(OnboardingStep.ReusedPhrase);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockFlowProps.current.seedPhrase).toEqual(['aa', 'bb', 'cc', 'dd']);
    expect(mockRegisterWallet).not.toHaveBeenCalled();
  });

  it('continues to the Guardian intro once the warning is acknowledged', async () => {
    await stageReusedPhrase();
    mockNavigate.mockClear();

    await dispatch({ id: 'reused-phrase-acknowledge' });

    expect(mockNavigate).toHaveBeenCalledWith('/#guardian-intro');
    await setHash('#guardian-intro');
    expect(currentStep()).toBe(OnboardingStep.GuardianIntro);
  });

  it('creates a Guardian account from the entered phrase, not a recovery, and skips the backup prompt', async () => {
    await stageReusedPhrase();
    await dispatch({ id: 'reused-phrase-acknowledge' });
    await setHash('#guardian-intro');
    await dispatch({
      id: 'choose-guardian-submit',
      payload: { guardianId: 'open-zeppelin', guardianEndpoint: 'https://g' }
    });
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');

    await dispatch({ id: 'confirmation' });

    // isImport=false: the Guardian lookup is a creation here, with the password the import already took.
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      'aa bb cc dd',
      false,
      'https://g',
      undefined
    );
    // The phrase is the user's own, so there is no new phrase to back up.
    expect(mockSeedWalletPrompt).not.toHaveBeenCalled();
    // The same phrase can have a Borrow loan from another device.
    expect(mockNoteNewWallet).not.toHaveBeenCalled();
  });

  it('ignores the offer when there is no entered phrase to create from', async () => {
    await renderWelcome();
    await dispatch({ id: 'create-with-phrase' });
    expect(mockNavigate).not.toHaveBeenCalledWith('/#reused-phrase');
  });

  it('ignores the offer on an invite-only network', async () => {
    mockInviteOnly = true;
    await stageNoBackup();
    mockNavigate.mockClear();
    await dispatch({ id: 'create-with-phrase' });
    expect(mockNavigate).not.toHaveBeenCalledWith('/#reused-phrase');
  });

  it('does not move on from the warning that was never offered', async () => {
    await stageNoBackup();
    mockNavigate.mockClear();
    await dispatch({ id: 'reused-phrase-acknowledge' });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('sends a reload or a history jump to the reused-phrase step back to Welcome', async () => {
    await renderWelcome();
    await setHash('#reused-phrase');
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('goes back from the warning to the lookup, as the import it came from', async () => {
    await stageReusedPhrase();
    mockNavigate.mockClear();

    await dispatch({ id: 'back' });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    await setHash('#import-select-recovery-method');
    expect(currentStep()).toBe(OnboardingStep.ImportSelectRecoveryMethod);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
  });

  it('goes back from the Guardian intro to the warning rather than a protection step', async () => {
    await stageReusedPhrase();
    await dispatch({ id: 'reused-phrase-acknowledge' });
    await setHash('#guardian-intro');
    mockNavigate.mockClear();

    await dispatch({ id: 'back' });

    expect(mockNavigate).toHaveBeenCalledWith('/#reused-phrase');
  });

  it('turns back into an import when history returns to the lookup', async () => {
    await stageReusedPhrase();

    await setHash('#import-select-recovery-method');

    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    // A recovery from here is a recovery: the registration is an import again.
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      'aa bb cc dd',
      true,
      'https://g',
      undefined
    );
  });
});

// ===========================================================================
// register() via the confirmation action
// ===========================================================================

describe('Welcome — confirmation / register', () => {
  it('creates the wallet, waits for Ready, then enters the wallet home', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' }); // seed + password (Create)
    mockNavigate.mockClear();
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      '123456',
      expect.any(String),
      false,
      undefined,
      undefined
    );
    // Create flow triggers the verify-seed prompt.
    expect(mockSeedWalletPrompt).toHaveBeenCalledWith('verify-seed-phrase');
    // A new recovery phrase has no Borrow loan to look for.
    expect(mockNoteNewWallet).toHaveBeenCalledTimes(1);
    expect(mockSyncFromBackend).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(mockFlowProps.current.isLoading).toBe(false);
  });

  it('passes undefined password through for hardware-only wallets', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    mockNavigate.mockClear();
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      undefined,
      expect.any(String),
      false,
      'https://g',
      undefined
    );
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('restores a file with the exact parsed versioned payload', async () => {
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    mockNavigate.mockClear();

    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledWith(
      'new-password',
      'alpha beta gamma delta',
      VERSION_TWO_PAYLOAD.accounts,
      VERSION_TWO_PAYLOAD.importedAccounts
    );
    expect(mockRegisterWallet).not.toHaveBeenCalled();
    expect(mockProbeStart).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('registers a create with the granted access code as its last argument', async () => {
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: 'g', guardianEndpoint: 'https://g' } });
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      false,
      'https://g',
      '8gKIgL0O6HcU'
    );
  });

  it('returns a create whose code the node refused to the code step, without the code', async () => {
    mockRegisterWallet.mockRejectedValueOnce(
      Object.assign(new Error('mainnetAccessCodeRejected'), { code: 'MAINNET_ACCESS_CODE_REJECTED' })
    );
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: 'g', guardianEndpoint: 'https://g' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
    await setHash('#mainnet-access');
    expect(currentStep()).toBe(OnboardingStep.MainnetAccess);
    expect(mockFlowProps.current.mainnetAccessRejected).toBe(true);

    // The refused code is gone: a registration from here carries none.
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenLastCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      false,
      'https://g',
      undefined
    );
  });

  describe('launch recheck at registration', () => {
    const pastMoment = () => {
      mockMainnetCountdown = { enabled: true, launchAt: Date.now() - 1_000 };
    };

    it('refuses a code-less confirmation once the moment has passed, before any launch wake', async () => {
      pastMoment();
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      mockNavigate.mockClear();
      followAccessStepNavigation();
      try {
        await dispatch({ id: 'confirmation' });

        expect(mockUnlockInviteOnly).toHaveBeenCalledTimes(1);
        expect(mockPrepareMainnet).toHaveBeenCalledTimes(1);
        expect(mockUnlockInviteOnly.mock.invocationCallOrder[0]).toBeLessThan(
          mockPrepareMainnet.mock.invocationCallOrder[0]!
        );
        expect(mockRegisterWallet).not.toHaveBeenCalled();
        expect(mockImportWalletFromClient).not.toHaveBeenCalled();
        expect(mockRegisterWalletFromHotKey).not.toHaveBeenCalled();
        expect(mockFlowProps.current.mainnetAccessRejected).toBe(false);
        expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
        expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
        expect(currentStep()).toBe(OnboardingStep.MainnetAccess);
      } finally {
        mockNavigate.mockReset();
      }
    });

    it('registers a code-less create after the moment when Developer Settings chose the network', async () => {
      pastMoment();
      mockDeveloperChoice = true;
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      await dispatch({ id: 'confirmation' });

      expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
      expect(mockRegisterWallet.mock.calls[0]![5]).toBeUndefined();
      expect(mockPrepareMainnet).not.toHaveBeenCalled();
      expect(mockUnlockInviteOnly).not.toHaveBeenCalled();
    });

    it('registers a seed import after the moment when Developer Settings chose the network', async () => {
      pastMoment();
      mockDeveloperChoice = true;
      await renderWelcome();
      await stageSeedRecovery({ walletType: WalletType.OnChain });
      await dispatch({ id: 'confirmation' });

      expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
      expect(mockRegisterWallet.mock.calls[0]![5]).toBeUndefined();
      expect(mockPrepareMainnet).not.toHaveBeenCalled();
      expect(mockUnlockInviteOnly).not.toHaveBeenCalled();
    });

    it('refuses a code-less side-panel auto-register once the moment has passed, before any launch wake', async () => {
      pastMoment();
      mockCanHandoff = true;
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      mockNavigate.mockClear();
      followAccessStepNavigation();
      try {
        await setHash('#confirmation');
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(mockUnlockInviteOnly).toHaveBeenCalledTimes(1);
        expect(mockPrepareMainnet).toHaveBeenCalledTimes(1);
        expect(mockUnlockInviteOnly.mock.invocationCallOrder[0]).toBeLessThan(
          mockPrepareMainnet.mock.invocationCallOrder[0]!
        );
        expect(mockRegisterWallet).not.toHaveBeenCalled();
        expect(mockFlowProps.current.mainnetAccessRejected).toBe(false);
        expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
        expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
        expect(currentStep()).toBe(OnboardingStep.MainnetAccess);
      } finally {
        mockNavigate.mockReset();
      }
    });

    it('prepares mainnet before registering a create that already holds a code', async () => {
      pastMoment();
      let finishPrepare: () => void = () => undefined;
      mockPrepareMainnet.mockImplementation(
        () =>
          new Promise<void>(resolve => {
            finishPrepare = resolve;
          })
      );
      await renderWelcome();
      await dispatch({ id: 'mainnet-access' });
      await setHash('#mainnet-access');
      await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: 'g', guardianEndpoint: 'https://g' } });

      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      expect(mockPrepareMainnet).toHaveBeenCalled();
      expect(mockUnlockInviteOnly).toHaveBeenCalledTimes(1);
      expect(mockRegisterWallet).not.toHaveBeenCalled();

      await act(async () => {
        finishPrepare();
        await pending;
      });
      expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
      expect(mockRegisterWallet).toHaveBeenCalledWith(
        WalletType.Guardian,
        'pw',
        expect.any(String),
        false,
        'https://g',
        '8gKIgL0O6HcU'
      );
      expect(mockPrepareMainnet.mock.invocationCallOrder[0]).toBeLessThan(
        mockRegisterWallet.mock.invocationCallOrder[0]!
      );
      expect(mockFlowProps.current.mainnetAccessRejected).toBe(false);
    });

    it('registers a seed import after the moment without preparing mainnet', async () => {
      pastMoment();
      await renderWelcome();
      await stageSeedRecovery({ walletType: WalletType.OnChain });
      await dispatch({ id: 'confirmation' });

      expect(mockRegisterWallet).toHaveBeenCalledWith(
        WalletType.OnChain,
        'pw',
        'aa bb cc dd',
        true,
        undefined,
        undefined
      );
      expect(mockPrepareMainnet).not.toHaveBeenCalled();
      expect(mockUnlockInviteOnly).not.toHaveBeenCalled();
    });

    it('registers a file import after the moment without preparing mainnet', async () => {
      pastMoment();
      await renderWelcome();
      await stageFileRestore();
      await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
      await dispatch({ id: 'confirmation' });

      expect(mockImportWalletFromClient).toHaveBeenCalledWith(
        'new-password',
        'alpha beta gamma delta',
        VERSION_TWO_PAYLOAD.accounts,
        VERSION_TWO_PAYLOAD.importedAccounts
      );
      expect(mockRegisterWallet).not.toHaveBeenCalled();
      expect(mockPrepareMainnet).not.toHaveBeenCalled();
      expect(mockUnlockInviteOnly).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'waits for an already-started launch preparation before seed import registration (side panel: %s)',
      async sidePanel => {
        pastMoment();
        mockCanHandoff = sidePanel;
        let finishPreparation!: () => void;
        mockWaitForMainnetPreparation.mockImplementation(
          () => new Promise<void>(resolve => (finishPreparation = resolve))
        );
        await renderWelcome();
        await stageSeedRecovery({ walletType: WalletType.OnChain });

        let registration: Promise<void> | undefined;
        if (sidePanel) {
          await setHash('#confirmation');
          await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
          });
        } else {
          await act(async () => {
            registration = mockFlowProps.current.onAction({ id: 'confirmation' });
            await Promise.resolve();
          });
        }

        expect(mockWaitForMainnetPreparation).toHaveBeenCalledTimes(1);
        expect(mockRegisterWallet).not.toHaveBeenCalled();
        await act(async () => {
          finishPreparation();
          await registration;
          await Promise.resolve();
        });
        expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
      }
    );

    it('sends an active create draft to code entry and resumes its route afterward', async () => {
      await renderWelcome();
      await dispatch({ id: 'choose-protection' });
      await setHash('#network-notice');
      await dispatch({ id: 'network-notice-acknowledge' });
      await setHash('#create-password');
      await dispatch({ id: 'create-password-submit', payload: { password: 'draft-password' } });
      await setHash('#guardian-intro');
      const seedPhrase = mockFlowProps.current.seedPhrase;
      expect(seedPhrase).toEqual(expect.any(Array));

      pastMoment();
      mockInviteOnly = true;
      mockNavigate.mockClear();
      await act(async () => {
        rerenderFn(<Welcome />);
        await Promise.resolve();
      });

      expect(mockNavigate).toHaveBeenLastCalledWith('/#mainnet-access');
      expect(mockRegisterWallet).not.toHaveBeenCalled();
      expect(mockFlowProps.current.seedPhrase).toEqual(seedPhrase);
      await setHash('#mainnet-access');
      expect(currentStep()).toBe(OnboardingStep.MainnetAccess);

      await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
      expect(mockNavigate).toHaveBeenLastCalledWith('/#guardian-intro');
      await setHash('#guardian-intro');
      expect(currentStep()).toBe(OnboardingStep.GuardianIntro);
      expect(mockFlowProps.current.seedPhrase).toEqual(seedPhrase);
    });
  });

  it('restores a wallet file without the access code a create left held', async () => {
    await renderWelcome();
    await dispatch({ id: 'mainnet-access' });
    await setHash('#mainnet-access');
    await dispatch({ id: 'mainnet-access-granted', payload: '8gKIgL0O6HcU' });
    await dispatch({ id: 'import-from-file' });
    await setHash('#import-from-file');
    await dispatch({ id: 'import-wallet-file-submit', payload: VERSION_TWO_PAYLOAD });
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(1);
    expect(mockImportWalletFromClient).toHaveBeenCalledWith(
      'new-password',
      'alpha beta gamma delta',
      VERSION_TWO_PAYLOAD.accounts,
      VERSION_TWO_PAYLOAD.importedAccounts
    );
  });

  it('retries a failed file restore on Confirmation without routing to Guardian recovery', async () => {
    mockImportWalletFromClient.mockRejectedValueOnce(new Error('file restore failed')).mockResolvedValueOnce(undefined);
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    mockNavigate.mockClear();

    await dispatch({ id: 'confirmation' });

    expect(mockFlowProps.current.recoveryError).toBe('file restore failed');
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);

    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(2);
    expect(mockFlowProps.current.recoveryError).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('starts only one file restore when Confirmation is tapped twice', async () => {
    let finishRestore: () => void = () => undefined;
    mockImportWalletFromClient.mockReturnValue(
      new Promise<void>(resolve => {
        finishRestore = resolve;
      })
    );
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    mockNavigate.mockClear();

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    await act(async () => {
      first = mockFlowProps.current.onAction({ id: 'confirmation' });
      second = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishRestore();
      await Promise.all([first, second]);
    });

    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('includes imported account bindings, but not secret bytes, in registration de-duplication', async () => {
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    const reboundPayload: DecryptedWalletFile = {
      ...VERSION_TWO_PAYLOAD,
      importedAccounts: [
        {
          ...IMPORTED_ACCOUNT_BACKUP,
          publicKeyCommitment: 'c3d4',
          secretKeyHex: '0304'
        }
      ]
    };
    await stageFileRestore(reboundPayload);
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(2);

    const secretOnlyChange: DecryptedWalletFile = {
      ...reboundPayload,
      importedAccounts: [{ ...IMPORTED_ACCOUNT_BACKUP, publicKeyCommitment: 'c3d4', secretKeyHex: '0506' }]
    };
    await stageFileRestore(secretOnlyChange);
    await dispatch({ id: 'create-password-submit', payload: { password: 'new-password' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(2);
  });

  it('surfaces a guardian lookup failure on the recovery-method screen (import)', async () => {
    mockRegisterWallet.mockRejectedValue(
      Object.assign(new Error('guardian not found'), { code: GUARDIAN_ACCOUNT_NOT_FOUND })
    );
    await renderWelcome();
    await dispatch({ id: 'select-import-type' }); // onboardingType = Import
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardianAccountNotFound');
    expect(mockFlowProps.current.failedGuardianEndpoint).toBe('https://g');
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.isLoading).toBe(false);
  });

  it("carries a non-not-found lookup failure's own message", async () => {
    mockRegisterWallet.mockRejectedValue(new Error('This key is no longer active for the account.'));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('This key is no longer active for the account.');
  });

  it('maps a network failure to the guardianUrlUnreachable notice', async () => {
    mockRegisterWallet.mockRejectedValue(new Error('Failed to fetch'));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardianUrlUnreachable');
  });

  // The refusal text is already localized and says what to do; a network-sounding word in it must not route it to the
  // operator notice.
  it.each([
    [
      GUARDIAN_RECOVERY_NETWORK_UNREACHABLE,
      'Could not reach the Miden network to check your accounts. Your recovery phrase is fine. Check your connection and try again.'
    ],
    [GUARDIAN_RECOVERY_UNVERIFIED, 'Your accounts could not be restored: the account check timed out.']
  ])('keeps the %s recovery refusal message instead of the operator notice', async (code, message) => {
    mockRegisterWallet.mockRejectedValue(Object.assign(new Error(message), { code }));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe(message);
  });

  it('maps an RPC timeout to the guardianUrlUnreachable notice', async () => {
    mockRegisterWallet.mockRejectedValue(new Error('RPC "recoverGuardianByKey" timed out after 30000ms'));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardianUrlUnreachable');
  });

  it('falls back to translated copy on the recovery-method screen when a lookup failure carries no text', async () => {
    mockRegisterWallet.mockRejectedValue({});
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('smthWentWrong');
  });

  it('routes a failed hardware-only Guardian recovery to its recovery method without counting a biometric attempt', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockRegisterWallet.mockRejectedValue(
      Object.assign(new Error('guardian not found'), { code: GUARDIAN_ACCOUNT_NOT_FOUND })
    );
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' }); // password = HARDWARE_ONLY
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      undefined,
      'aa bb cc dd',
      true,
      'https://g',
      undefined
    );
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    // The failure belongs to the recovery method; counting it would walk the user towards the password fallback.
    expect(mockFlowProps.current.biometricAttempts).toBe(0);
    expect(mockFlowProps.current.biometricError).toBeNull();
  });

  it('does not greet the next confirmation visit with an earlier failure', async () => {
    mockRegisterWallet.mockRejectedValue(new Error('guardian not found'));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    // The recovery-method screen owns this failure; a new method is a new attempt.
    await setHash('#import-select-recovery-method');
    await dispatch({ id: 'import-select-recovery-method', payload: { walletType: WalletType.OffChain } });
    await setHash('#confirmation');
    expect(mockFlowProps.current.recoveryError).toBeNull();
  });

  it("keeps a Guardian import's recovery method and seed while its lookup runs", async () => {
    let failLookup: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        failLookup = reject;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });

    // Back to the recovery method and to seed entry, picking something else at each, before the lookup fails.
    await setHash('#import-select-recovery-method');
    await dispatch({ id: 'import-select-recovery-method', payload: { walletType: WalletType.OffChain } });
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'ee ff gg hh' });
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.seedPhrase).toEqual(['aa', 'bb', 'cc', 'dd']);
    await setHash('#confirmation');
    mockNavigate.mockClear();

    await act(async () => {
      failLookup(new Error('guardian not found'));
      await pending;
    });

    // The failure is the lookup of the method and seed the user confirmed, so it raises the flag and hands off.
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardian not found');
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('clears a Guardian failure from the recovery method screen once a different seed is submitted', async () => {
    mockRegisterWallet.mockRejectedValue(new Error('guardian not found'));
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardian not found');

    // A mistyped seed: back to seed entry, and the corrected one submitted before any lookup for it.
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'ee ff gg hh' });

    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
  });

  it('lets a back press that lands as the lookup fails leave Confirmation', async () => {
    let failLookup: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        failLookup = reject;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-from-seed' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    mockNavigate.mockClear();

    // Back to seed entry with a render slow enough that the scheduler yields between that commit and its passive
    // effects, and the lookup fails in that gap: when the hash effect runs, the attempt is already over.
    await outsideAct(async () => {
      mockOnFlowRender.current = () => {
        mockOnFlowRender.current = null;
        outlastSchedulerFrame();
        queueMicrotask(() => failLookup(new Error('guardian not found')));
      };
      mockHash = '#import-from-seed';
      mockFlowProps.current.onBiometricChange(!mockFlowProps.current.useBiometric);
      await pending;
      await waitFor(() => expect(currentStep()).toBe(OnboardingStep.ImportFromSeed));
    });

    expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardian not found');
  });

  it('drops a guardian choice whose hardware check answers after the user confirmed a passcode instead', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    expect(mockBiometricHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockBiometricHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );
    let failRegistration: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      })
    );
    const guardian = { guardianId: 'g1', guardianEndpoint: 'https://g1' };

    // Biometric path: the guardian choice waits on the hardware-security check.
    await dispatch({ id: 'setup-biometric-submit' });
    await setHash('#meet-guardian');
    let staleChoice: Promise<void> | undefined;
    await act(async () => {
      staleChoice = mockFlowProps.current.onAction({ id: 'choose-guardian-submit', payload: guardian });
    });

    // While it waits, the user goes back, sets a passcode, picks the guardian again and confirms.
    await dispatch({ id: 'back' });
    await setHash('#setup-biometric');
    await dispatch({ id: 'setup-passcode' });
    await setHash('#setup-passcode');
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#meet-guardian');
    await dispatch({ id: 'choose-guardian-submit', payload: guardian });
    await setHash('#confirmation');
    let attempt: Promise<void> | undefined;
    await act(async () => {
      attempt = mockFlowProps.current.onAction({ id: 'confirmation' });
    });

    // The stale check answers while that attempt registers, and must not change what the attempt confirmed.
    await act(async () => {
      answerHardwareCheck(true);
      await staleChoice;
    });
    expect(mockFlowProps.current.password).toBe('123456');

    await act(async () => {
      failRegistration(new Error('boom'));
      await attempt;
    });
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockRegisterWallet).toHaveBeenLastCalledWith(
      WalletType.Guardian,
      '123456',
      expect.any(String),
      false,
      'https://g1',
      undefined
    );
  });

  it('drops a pasted-key submission whose hardware check answers after the user moved on to a create', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockTestNetworkKey = null;
    await renderWelcome();
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockDesktopHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );

    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-key');
    let staleKey: Promise<void> | undefined;
    await act(async () => {
      staleKey = mockFlowProps.current.onAction({ id: 'import-hot-key-submit', payload: 'deadbeef' });
    });

    // While it waits, the user backs out and starts a create with a password.
    await dispatch({ id: 'back' });
    await setHash('');
    await dispatch({ id: 'choose-protection' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    mockNavigate.mockClear();

    await act(async () => {
      answerHardwareCheck(true);
      await staleKey;
    });
    expect(mockFlowProps.current.password).toBe('pw');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('drops a seed submission whose hardware check answers after the user confirmed a different wallet', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockTestNetworkKey = null;
    await renderWelcome();
    expect(mockDesktopHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockDesktopHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );
    mockRegisterWallet.mockRejectedValueOnce(new Error('boom'));

    // Import: the seed submission waits on the hardware-security check.
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    let staleSeed: Promise<void> | undefined;
    await act(async () => {
      staleSeed = mockFlowProps.current.onAction({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    });

    // While it waits, the user backs out, creates a wallet with a password instead, and confirms; that attempt fails.
    await dispatch({ id: 'back' });
    await setHash('');
    await dispatch({ id: 'choose-protection' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#meet-guardian');
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: 'g1', guardianEndpoint: 'https://g1' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBe('boom');

    // Only now does the stale check answer: no attempt is running, but the seed submission is long superseded.
    await act(async () => {
      answerHardwareCheck(true);
      await staleSeed;
    });
    expect(mockFlowProps.current.password).toBe('pw');
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).not.toHaveBeenCalledWith('/#import-select-recovery-method');

    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenLastCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      false,
      'https://g1',
      undefined
    );
  });

  it('drops a seed submission whose hardware check answers as the user leaves through browser history', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockTestNetworkKey = null;
    await renderWelcome();
    expect(mockDesktopHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockDesktopHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );

    // Import: the seed submission waits on the hardware-security check.
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    let staleSeed: Promise<void> | undefined;
    await act(async () => {
      staleSeed = mockFlowProps.current.onAction({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    });
    mockNavigate.mockClear();

    // Browser back to Welcome, a history change no onboarding action caused: the router reports it to its listeners,
    // and the check answers before React renders the new location.
    await act(async () => {
      mockHash = '';
      mockHistoryListeners.forEach(listener => listener());
      answerHardwareCheck(true);
      await staleSeed;
    });

    expect(mockFlowProps.current.password).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('drops a seed submission whose hardware check answers as onboarding unmounts', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockTestNetworkKey = null;
    const removeWelcome = await renderRemovableWelcome();
    expect(mockDesktopHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockDesktopHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );
    await dispatch({ id: 'select-import-type' });
    let staleSeed: Promise<void> | undefined;
    await act(async () => {
      staleSeed = mockFlowProps.current.onAction({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    });
    mockNavigate.mockClear();

    // Onboarding goes away with no history change, and the check answers before that commit's passive effects run.
    await outsideAct(async () => {
      removeWelcome(() => answerHardwareCheck(true));
      await staleSeed;
      await waitFor(() => expect(mockHistoryListeners.size).toBe(0));
    });

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('drops a guardian choice whose hardware check answers as onboarding unmounts', async () => {
    mockIsMobileFn.mockReturnValue(true);
    const removeWelcome = await renderRemovableWelcome();
    expect(mockBiometricHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerHardwareCheck: (available: boolean) => void = () => undefined;
    mockBiometricHW.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        answerHardwareCheck = resolve;
      })
    );
    await dispatch({ id: 'setup-biometric-submit' });
    let staleChoice: Promise<void> | undefined;
    await act(async () => {
      staleChoice = mockFlowProps.current.onAction({
        id: 'choose-guardian-submit',
        payload: { guardianId: 'g1', guardianEndpoint: 'https://g1' }
      });
    });
    mockNavigate.mockClear();

    // Onboarding goes away with no history change, and the check answers before that commit's passive effects run.
    await outsideAct(async () => {
      removeWelcome(() => answerHardwareCheck(true));
      await staleChoice;
      await waitFor(() => expect(mockHistoryListeners.size).toBe(0));
    });

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('acts once on the hardware check when a corrected seed is submitted while the first check is pending', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockTestNetworkKey = null;
    await renderWelcome();
    expect(mockDesktopHW).toHaveBeenCalledTimes(1); // the mount-time check
    let answerFirstCheck: (available: boolean) => void = () => undefined;
    let answerSecondCheck: (available: boolean) => void = () => undefined;
    mockDesktopHW
      .mockReturnValueOnce(
        new Promise<boolean>(resolve => {
          answerFirstCheck = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<boolean>(resolve => {
          answerSecondCheck = resolve;
        })
      );
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    mockNavigate.mockClear();

    // A mistyped seed, then the corrected one from the same screen before the first check answers. Nothing navigates
    // and nothing goes back, so only the second action can supersede the first.
    let firstSubmit: Promise<void> | undefined;
    let secondSubmit: Promise<void> | undefined;
    await act(async () => {
      firstSubmit = mockFlowProps.current.onAction({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    });
    await act(async () => {
      secondSubmit = mockFlowProps.current.onAction({ id: 'import-seed-phrase-submit', payload: 'ee ff gg hh' });
    });
    await act(async () => {
      answerFirstCheck(true);
      answerSecondCheck(true);
      await Promise.all([firstSubmit, secondSubmit]);
    });

    expect(mockFlowProps.current.seedPhrase).toEqual(['ee', 'ff', 'gg', 'hh']);
    expect(mockFlowProps.current.password).toBe('__HARDWARE_ONLY__');
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('keeps the user on Confirmation while the attempt waits for readiness, and shows the readiness failure there', async () => {
    jest.useFakeTimers();
    try {
      // The registration commits at once; the attempt then waits for a Ready state that never comes.
      mockFetchState.mockResolvedValue({ status: IDLE });
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      await setHash('#confirmation');
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      mockNavigate.mockClear();

      // Browser back while readiness is still being checked.
      await setHash('#meet-guardian');
      expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      await setHash('#confirmation');
      expect(mockFlowProps.current.isLoading).toBe(true);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_500);
      });
      expect(mockFlowProps.current.isLoading).toBe(false);
      await act(async () => {
        await pending;
      });
      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      expect(mockFlowProps.current.recoveryError).toBe('walletSetupDidNotComplete');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps onboarding on Confirmation while an attempt runs, and shows its failure there', async () => {
    let failRegistration: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      })
    );
    const guardian = { guardianId: 'g1', guardianEndpoint: 'https://g1' };
    await renderWelcome();
    await dispatch({ id: 'network-notice-acknowledge' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'first-password' } });
    await dispatch({ id: 'choose-guardian-submit', payload: guardian });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    mockNavigate.mockClear();

    // Browser back while the registration runs reaches the password step, and is sent back to Confirmation.
    await setHash('#create-password');
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.isLoading).toBe(true);
    await setHash('#confirmation');

    await act(async () => {
      failRegistration(new Error('first registration failed'));
      await pending;
    });
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.isLoading).toBe(false);
    expect(mockFlowProps.current.recoveryError).toBe('first registration failed');
  });

  it('ignores actions while an attempt runs, so a retry registers the inputs the user confirmed', async () => {
    let failRegistration: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'network-notice-acknowledge' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'first-password' } });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: 'g1', guardianEndpoint: 'https://g1' } });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });

    // While the registration runs: a new password and No guardian change nothing, a second tap starts nothing.
    await dispatch({ id: 'create-password-submit', payload: { password: 'second-password' } });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianId: NO_GUARDIAN_ID, guardianEndpoint: '' } });
    expect(mockFlowProps.current.password).toBe('first-password');
    let second: Promise<void> | undefined;
    await act(async () => {
      second = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);

    await act(async () => {
      failRegistration(new Error('first registration failed'));
      await pending;
      await second;
    });
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockRegisterWallet).toHaveBeenLastCalledWith(
      WalletType.Guardian,
      'first-password',
      expect.any(String),
      false,
      'https://g1',
      undefined
    );
  });

  it('enters the wallet the user confirmed when new inputs are submitted during its attempt', async () => {
    let finishRegistration: () => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>(resolve => {
        finishRegistration = resolve;
      })
    );
    mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
    const guardian = { guardianId: 'g1', guardianEndpoint: 'https://g1' };
    await renderWelcome();
    await dispatch({ id: 'network-notice-acknowledge' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'first-password' } });
    await dispatch({ id: 'choose-guardian-submit', payload: guardian });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });

    // Back to the password step and a new password while the registration runs.
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'second-password' } });
    await dispatch({ id: 'choose-guardian-submit', payload: guardian });
    await setHash('#confirmation');
    mockNavigate.mockClear();

    await act(async () => {
      finishRegistration();
      await pending;
    });

    // The wallet it commits was built from the inputs on screen, which nothing replaced.
    expect(mockFlowProps.current.password).toBe('first-password');
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'first-password',
      expect.any(String),
      false,
      'https://g1',
      undefined
    );
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('records a biometric error when hardware-only registration fails', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockRegisterWallet.mockRejectedValue(new Error('face not recognised'));
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.biometricAttempts).toBe(1);
    expect(mockFlowProps.current.biometricError).toBe('face not recognised');
  });

  it('records a generic biometric error message for non-Error throws', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockRegisterWallet.mockRejectedValue('nope');
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.biometricError).toBe('Biometric authentication failed');
  });

  it('surfaces a create-path failure that matches neither dedicated branch', async () => {
    // Mobile create flow commits a password but no seed (passcode never ran),
    // so register() throws "Missing password or recovery phrase" and the catch
    // falls through both the guardian and hardware-only branches. That used to
    // mean NOTHING reached the screen: the spinner stopped, no message
    // appeared, and the button looked dead.
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } }); // mobile → confirmation, no seed
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).not.toHaveBeenCalled();
    expect(mockFlowProps.current.isLoading).toBe(false);
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();
    // navigation home never happened because register threw.
    expect(mockNavigate).not.toHaveBeenCalledWith('/');
    // ...and the user is told why.
    expect(mockFlowProps.current.recoveryError).toContain('Missing password or recovery phrase');
  });

  it('reports the underlying message verbatim so a tester can report it', async () => {
    // Onboarding fails on node/protocol mismatch, and the raw text is the only
    // thing that says which. A friendly rewrite would erase the diagnosis.
    mockRegisterWallet.mockRejectedValue(new Error('procedure with root digest 0xabc could not be found'));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBe('procedure with root digest 0xabc could not be found');
  });

  it('describes a structured non-Error throw rather than rendering [object Object]', async () => {
    mockRegisterWallet.mockRejectedValue({ code: 'registration_failed', stage: 'guardian' });
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBe('{"code":"registration_failed","stage":"guardian"}');
  });

  it('falls back to translated copy when a failure carries no text', async () => {
    mockRegisterWallet.mockRejectedValue(new Error(''));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBe('smthWentWrong');
  });

  it('clears a previous failure when the user retries', async () => {
    mockRegisterWallet.mockRejectedValueOnce(new Error('first boom'));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBe('first boom');

    mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.recoveryError).toBeNull();
  });

  it('starts no second attempt for a second tap while the first runs', async () => {
    let finishRegistration: () => void = () => undefined;
    mockRegisterWallet.mockReturnValue(
      new Promise<void>(resolve => {
        finishRegistration = resolve;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();

    // A second tap while the first registration runs: NewWalletRequest wipes storage first, so it must not run twice.
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    await act(async () => {
      first = mockFlowProps.current.onAction({ id: 'confirmation' });
      second = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    await act(async () => {
      finishRegistration();
      await Promise.all([first, second]);
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    // One attempt, not a second one joined to the same registration: one seed prompt and one entry into the wallet.
    expect(mockSeedWalletPrompt).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });
});

// ===========================================================================
// waitForReadyState retry + max-attempts (via confirmation) — fake timers
// ===========================================================================

describe('Welcome — waitForReadyState resilience', () => {
  it('retries after a failed state fetch before Ready arrives', async () => {
    jest.useFakeTimers();
    try {
      mockFetchState.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ status: READY, accounts: [{}] });
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      mockNavigate.mockClear();

      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      // Drive the 100ms backoff between the rejected fetch and the Ready fetch.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(200);
      });
      await act(async () => {
        await pending;
      });

      expect(mockFetchState).toHaveBeenCalledTimes(2);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays put and explains itself when Ready never arrives', async () => {
    jest.useFakeTimers();
    try {
      // Never reaches Ready; also omits `accounts` to exercise the optional chain.
      mockFetchState.mockResolvedValue({ status: IDLE });
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      mockNavigate.mockClear();

      let pending: Promise<void> | undefined;
      await setHash('#confirmation');
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      // Five-second budget, regardless of how quickly each read returns.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_500);
      });
      await act(async () => {
        await pending;
      });

      expect(mockFetchState.mock.calls.length).toBeGreaterThanOrEqual(45);
      // Navigating a not-ready wallet home sends `resolveRootView` straight back
      // to Welcome, dropping the user at the start of onboarding with a wallet
      // that may already exist. Stay, and say what happened.
      expect(mockNavigate).not.toHaveBeenCalledWith('/');
      expect(mockFlowProps.current.recoveryError).toBeTruthy();
      expect(mockFlowProps.current.isLoading).toBe(false);

      // Registration itself succeeded. Retry only re-reads readiness; running
      // NewWalletRequest again could wipe the wallet already created above.
      mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
      await dispatch({ id: 'confirmation' });
      expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('/');
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives up at the budget even when a state read never settles', async () => {
    jest.useFakeTimers();
    try {
      // The mobile and desktop adapters ignore the abort signal, so a wedged read never settles.
      mockFetchState.mockReturnValue(new Promise(() => undefined));
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      mockNavigate.mockClear();

      let pending: Promise<void> | undefined;
      await setHash('#confirmation');
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_500);
      });
      await act(async () => {
        await pending;
      });

      expect(mockFetchState).toHaveBeenCalledTimes(1);
      expect(mockNavigate).not.toHaveBeenCalledWith('/');
      expect(mockFlowProps.current.recoveryError).toBe('walletSetupDidNotComplete');
      expect(mockFlowProps.current.isLoading).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the readiness budget when the wall clock steps back', async () => {
    jest.useFakeTimers();
    try {
      let answerFirstRead: (state: unknown) => void = () => undefined;
      mockFetchState
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              answerFirstRead = resolve;
            })
        )
        .mockResolvedValue({ status: IDLE });
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      await setHash('#confirmation');
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      expect(mockFetchState).toHaveBeenCalledTimes(1);

      // A clock correction an hour back while the first read is out: the wait still ends five seconds in.
      jest.setSystemTime(Date.now() - 60 * 60_000);
      await act(async () => {
        answerFirstRead({ status: IDLE });
        await jest.advanceTimersByTimeAsync(5_500);
      });
      expect(mockFlowProps.current.isLoading).toBe(false);
      await act(async () => {
        await pending;
      });
      expect(mockFlowProps.current.recoveryError).toBe('walletSetupDidNotComplete');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps waiting for readiness when the wall clock steps forward', async () => {
    jest.useFakeTimers();
    try {
      // The first read takes a second and is not Ready; the next one is.
      mockFetchState
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({ status: IDLE }), 1_000)))
        .mockResolvedValue({ status: READY, accounts: [{}] });
      await renderWelcome();
      await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
      await setHash('#confirmation');
      mockNavigate.mockClear();
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      expect(mockFetchState).toHaveBeenCalledTimes(1);

      // A clock correction a minute forward while that read is out. The wait keeps its budget: the slow read still
      // counts, and the next read follows one poll interval after it.
      jest.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(mockFetchState).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await pending;
      });

      expect(mockFetchState).toHaveBeenCalledTimes(2);
      expect(mockNavigate).toHaveBeenCalledWith('/');
      expect(mockFlowProps.current.recoveryError).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('registers again when the user goes back and changes the password after readiness failed', async () => {
    jest.useFakeTimers();
    try {
      mockFetchState.mockResolvedValue({ status: IDLE });
      const guardian = { guardianId: 'g1', guardianEndpoint: 'https://g1' };
      await renderWelcome();
      await dispatch({ id: 'network-notice-acknowledge' });
      await setHash('#create-password');
      await dispatch({ id: 'create-password-submit', payload: { password: 'first-password' } });
      await dispatch({ id: 'choose-guardian-submit', payload: guardian });
      await setHash('#confirmation');

      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = mockFlowProps.current.onAction({ id: 'confirmation' });
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_500);
      });
      await act(async () => {
        await pending;
      });
      expect(mockRegisterWallet).toHaveBeenCalledTimes(1);

      // The full-page onboarding tab has browser history: back to the password step, new password.
      await setHash('#create-password');
      await dispatch({ id: 'create-password-submit', payload: { password: 'second-password' } });
      await dispatch({ id: 'choose-guardian-submit', payload: guardian });
      await setHash('#confirmation');
      mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
      await dispatch({ id: 'confirmation' });

      expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
      expect(mockRegisterWallet).toHaveBeenLastCalledWith(
        WalletType.Guardian,
        'second-password',
        expect.any(String),
        false,
        'https://g1',
        undefined
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('registers again after a failed registration with other inputs, which may have wiped the wallet', async () => {
    jest.useFakeTimers();
    try {
      mockFetchState.mockResolvedValue({ status: IDLE });
      const guardian = { guardianId: 'g1', guardianEndpoint: 'https://g1' };
      const confirmWith = async (password: string) => {
        await setHash('#create-password');
        await dispatch({ id: 'create-password-submit', payload: { password } });
        await dispatch({ id: 'choose-guardian-submit', payload: guardian });
        await setHash('#confirmation');
        let pending: Promise<void> | undefined;
        await act(async () => {
          pending = mockFlowProps.current.onAction({ id: 'confirmation' });
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5_500);
        });
        await act(async () => {
          await pending;
        });
      };
      await renderWelcome();
      await dispatch({ id: 'network-notice-acknowledge' });

      await confirmWith('first-password');
      mockRegisterWallet.mockRejectedValueOnce(new Error('storage wiped, then guardian failed'));
      await confirmWith('second-password');
      await confirmWith('first-password');

      expect(mockRegisterWallet).toHaveBeenCalledTimes(3);
      expect(mockRegisterWallet).toHaveBeenLastCalledWith(
        WalletType.Guardian,
        'first-password',
        expect.any(String),
        false,
        'https://g1',
        undefined
      );
    } finally {
      jest.useRealTimers();
    }
  });
});

// ===========================================================================
// switch-to-password
// ===========================================================================

describe('Welcome — switch-to-password', () => {
  it('clears biometric state and heads to the password screen', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockRegisterWallet.mockRejectedValue(new Error('boom'));
    await renderWelcome();
    // Build up a biometric attempt count / error first.
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });
    expect(mockFlowProps.current.biometricAttempts).toBe(1);

    mockNavigate.mockClear();
    await dispatch({ id: 'switch-to-password' });
    expect(mockFlowProps.current.useBiometric).toBe(false);
    expect(mockFlowProps.current.password).toBeNull();
    expect(mockFlowProps.current.biometricAttempts).toBe(0);
    expect(mockFlowProps.current.biometricError).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });
});

// ===========================================================================
// back navigation — every step branch
// ===========================================================================

describe('Welcome — back navigation', () => {
  it('returns to Welcome from the top-level selection screens', async () => {
    await renderWelcome();
    await setHash('#select-wallet-type');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('offers the header back on every step it can step back from', async () => {
    await renderWelcome();
    await setHash('#select-import-type');
    expect(mockFlowProps.current.canGoBack).toBe(true);
    await setHash('#import-from-seed');
    expect(mockFlowProps.current.canGoBack).toBe(true);
  });

  it('offers back on Confirmation only for a file restore, the one step back that exists there', async () => {
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.canGoBack).toBe(true);
  });

  // Back exists so a user who staged the wrong FILE can pick another. Once a registration has
  // landed, a wallet may already exist, so the picker would be a lie: it looks abandoned while the
  // databases are written. The `register` resolved here and readiness never arrived - the one case
  // where a failure is shown and the import is committed anyway.
  it('withdraws back on Confirmation once a registration has landed, even when it reports failure', async () => {
    jest.useFakeTimers();
    try {
      await landFileRestoreThatNeverTurnsReady();

      expect(mockFlowProps.current.recoveryError).toBe('walletSetupDidNotComplete');
      expect(mockFlowProps.current.canGoBack).toBe(false);
      // The hardware back reads the same predicate; it used to consult only `isLoading`, so it
      // stayed open exactly where the chevron was closed.
      mockNavigate.mockClear();
      expect(mockBackHandlerRef.current?.()).toBe(true);
      expect(mockNavigate).not.toHaveBeenCalledWith('/#import-from-file');
    } finally {
      jest.useRealTimers();
    }
  });

  // A file restore whose registration lands and whose wallet never reports Ready: the screen stays
  // on Confirmation with a failure, the import committed anyway.
  async function landFileRestoreThatNeverTurnsReady() {
    mockFetchState.mockResolvedValue({ status: IDLE });
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_500);
    });
    await act(async () => {
      await pending;
    });
  }

  // #1086: the gate belongs to the attempt, not the visit. Browser Back and Forward on the fullpage
  // host leave Confirmation and come back to it without anything new having happened.
  it('keeps back withdrawn across a history round trip once a registration has landed', async () => {
    jest.useFakeTimers();
    try {
      await landFileRestoreThatNeverTurnsReady();
      expect(mockFlowProps.current.canGoBack).toBe(false);

      await setHash('#import-from-file');
      await setHash('#confirmation');

      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      expect(mockFlowProps.current.canGoBack).toBe(false);
      mockNavigate.mockClear();
      expect(mockBackHandlerRef.current?.()).toBe(true);
      expect(mockNavigate).not.toHaveBeenCalledWith('/#import-from-file');
    } finally {
      jest.useRealTimers();
    }
  });

  // A new attempt starts with nothing landed, so its own Confirmation offers the way back again.
  it('offers back again to a file restore started after an earlier one landed', async () => {
    jest.useFakeTimers();
    try {
      await landFileRestoreThatNeverTurnsReady();
      await setHash('');
      await stageFileRestore();
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await setHash('#confirmation');

      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      expect(mockFlowProps.current.canGoBack).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  // #1086: the gate is keyed to which FILE registered, not to "has anything ever landed
  // for this attempt". A history round trip that lands back on #import-from-file and stages a
  // DIFFERENT file gets its own way back, because nothing has registered for that file yet.
  it('offers back on Confirmation for a different file staged through a history round trip after an earlier restore landed', async () => {
    const differentPayload: DecryptedWalletFile = {
      formatVersion: 2,
      seedPhrase: 'zulu yankee xray whiskey',
      midenClientDbContent: 'other-miden-db',
      walletDbContent: 'other-wallet-db',
      accounts: [{ ...VERSION_TWO_PAYLOAD.accounts[0]!, publicKey: 'different-account-id' }],
      importedAccounts: []
    };
    jest.useFakeTimers();
    try {
      await landFileRestoreThatNeverTurnsReady();
      expect(mockFlowProps.current.canGoBack).toBe(false);

      await setHash('#import-from-file');
      await dispatch({ id: 'import-wallet-file-submit', payload: differentPayload });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await setHash('#confirmation');

      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      expect(mockFlowProps.current.canGoBack).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  // The re-keying compares registration IDENTITY, not object reference: re-staging the SAME file
  // (a fresh parse of the same bytes, a new object) must still read as the attempt that landed.
  it('keeps back withdrawn when the same landed file is staged again through a fresh parse', async () => {
    jest.useFakeTimers();
    try {
      await landFileRestoreThatNeverTurnsReady();
      expect(mockFlowProps.current.canGoBack).toBe(false);

      await setHash('#import-from-file');
      await dispatch({ id: 'import-wallet-file-submit', payload: JSON.parse(JSON.stringify(VERSION_TWO_PAYLOAD)) });
      await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
      await setHash('#confirmation');

      expect(currentStep()).toBe(OnboardingStep.Confirmation);
      expect(mockFlowProps.current.canGoBack).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('hides back on Confirmation for a wallet being created from a seed', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#select-import-type');
    await dispatch({ id: 'import-from-seed' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.canGoBack).toBe(false);
  });

  it('returns a rejected file restore to file selection instead of stranding it on Confirmation', async () => {
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    mockNavigate.mockClear();

    // The registration is cached against this payload, so a retry would fail the
    // same way; the way out is another file.
    await dispatch({ id: 'back' });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-file');
  });

  it('returns to Welcome from ChooseProtection', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await setHash('#choose-protection');
    expect(currentStep()).toBe(OnboardingStep.ChooseProtection);
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('SetupBiometric back returns to ChooseProtection on mobile', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await setHash('#setup-biometric');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#choose-protection');
  });

  it('sends #setup-biometric to the password step where biometric is unsupported, whose back returns to Welcome', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#setup-biometric');
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(currentStep()).not.toBe(OnboardingStep.SetupBiometric);
    await setHash('#create-password');
    expect(currentStep()).toBe(OnboardingStep.CreatePassword);
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('GuardianIntro back follows the biometric protection method', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' }); // protectionMethod = biometric
    await setHash('#guardian-intro');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-biometric');
  });

  it('GuardianIntro back follows the password protection method', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // Create
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } }); // protectionMethod = password
    await setHash('#guardian-intro');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });

  it('GuardianIntro back defaults to the passcode screen', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '111111' }); // protectionMethod = passcode
    await setHash('#guardian-intro');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
  });

  it('MeetGuardian back returns to the guardian intro', async () => {
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '111111' });
    await setHash('#meet-guardian');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#guardian-intro');
  });

  it('CreatePassword back returns to guardian selection during a mobile create', async () => {
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create
    await setHash('#create-password');
    expect(currentStep()).toBe(OnboardingStep.CreatePassword);
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#meet-guardian');
  });

  it('CreatePassword back returns to Welcome during a desktop create', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // onboardingType = Create
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('CreatePassword back returns to the seed import for an import', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' }); // Import
    await dispatch({ id: 'import-from-seed' });
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-seed');
  });

  it('ImportSelectRecoveryMethod back returns to seed import under hardware-only', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' }); // password = HARDWARE_ONLY
    await setHash('#import-select-recovery-method');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-seed');
  });

  it('ImportSelectRecoveryMethod back returns to the password screen otherwise', async () => {
    await renderWelcome();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' }); // no hardware → normal password
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#import-select-recovery-method');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
  });

  it('SelectImportType back returns to Welcome', async () => {
    await renderWelcome();
    await setHash('#select-import-type');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('ImportFromSeed back returns to the import choice', async () => {
    await renderWelcome();
    await setHash('#import-from-seed');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
  });

  it('ImportFromFile back returns to the import choice', async () => {
    await renderWelcome();
    await setHash('#import-from-file');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
  });

  it('file restore protection screens return to the file picker', async () => {
    mockIsMobileFn.mockReturnValue(true);
    await renderWelcome();
    await stageFileRestore();

    await setHash('#setup-passcode');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#import-from-file');

    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenLastCalledWith('/#import-from-file');
  });

  it('does nothing for back on the Welcome step', async () => {
    await renderWelcome();
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('Welcome — registration holds preparation', () => {
  function holdRegister() {
    let settle!: (error?: unknown) => void;
    let duringFailure: unknown;
    mockRegisterWallet.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = (error?: unknown) => {
            if (error === undefined) resolve();
            else reject(error);
          };
          try {
            expect(setOnboardingRegistrationActive).toHaveBeenCalledWith(true);
          } catch (error) {
            duringFailure = error;
          }
        })
    );
    return {
      settle(error?: unknown) {
        settle(error);
      },
      during() {
        expect(mockRegisterWallet).toHaveBeenCalled();
        if (duringFailure !== undefined) throw duringFailure;
      }
    };
  }

  async function reachConfirmationTap() {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await setHash('#choose-protection');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
  }

  async function finishHeld(held: { settle: (error?: unknown) => void }, pending?: Promise<unknown>, error?: unknown) {
    await act(async () => {
      held.settle(error);
      if (pending) await pending;
    });
    await waitFor(() => expect(setOnboardingRegistrationActive).toHaveBeenLastCalledWith(false));
  }

  it('marks a confirmation tap active until registration resolves', async () => {
    // The assertions live in `held.during` and `finishHeld`.
    expect.hasAssertions();
    await reachConfirmationTap();
    const held = holdRegister();
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    held.during();
    expect(setOnboardingRegistrationActive).toHaveBeenLastCalledWith(true);

    await finishHeld(held, pending);
    expect(setOnboardingRegistrationActive.mock.calls).toEqual([[true], [false]]);
  });

  it('clears a confirmation tap when registration rejects', async () => {
    expect.hasAssertions();
    await reachConfirmationTap();
    const held = holdRegister();
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    held.during();
    expect(setOnboardingRegistrationActive).toHaveBeenLastCalledWith(true);

    await finishHeld(held, pending, new Error('boom'));
    expect(setOnboardingRegistrationActive.mock.calls).toEqual([[true], [false]]);
  });

  it('marks a side-panel auto-register active until registration resolves', async () => {
    expect.hasAssertions();
    mockCanHandoff = true;
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    const held = holdRegister();
    await setHash('#confirmation');
    held.during();
    expect(setOnboardingRegistrationActive).toHaveBeenLastCalledWith(true);

    await finishHeld(held);
    expect(setOnboardingRegistrationActive.mock.calls).toEqual([[true], [false]]);
  });

  it('clears a side-panel auto-register when registration rejects', async () => {
    expect.hasAssertions();
    mockCanHandoff = true;
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    const held = holdRegister();
    await setHash('#confirmation');
    held.during();
    expect(setOnboardingRegistrationActive).toHaveBeenLastCalledWith(true);

    await finishHeld(held, undefined, new Error('creation failed'));
    expect(setOnboardingRegistrationActive.mock.calls).toEqual([[true], [false]]);
  });
});

// ===========================================================================
// Side-panel handoff auto-register effect
// ===========================================================================

describe('Welcome — side-panel handoff', () => {
  it('holds the finishing mark while it registers and releases it after the handoff navigation', async () => {
    const warn = jest.spyOn(console, 'warn');
    mockCanHandoff = true;
    let heldDuringRegister: boolean | undefined;
    mockRegisterWallet.mockImplementationOnce(async () => {
      heldDuringRegister = isOnboardingFinishing();
    });
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(heldDuringRegister).toBe(true);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    const mark = mockMarks[mockMarks.length - 1]!;
    expect(mark.release.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockNavigate.mock.invocationCallOrder[mockNavigate.mock.invocationCallOrder.length - 1]!
    );
    expect(isOnboardingFinishing()).toBe(false);
    expect(finishWarns(warn)).toHaveLength(0);
    warn.mockRestore();
  });

  it('releases the finishing mark when the auto-register fails', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValueOnce(new Error('creation failed'));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(isOnboardingFinishing()).toBe(false);
  });

  it('auto-creates the wallet and moves to the handoff route on Confirmation', async () => {
    mockCanHandoff = true;
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' }); // Create, password + seed
    mockNavigate.mockClear();
    await setHash('#confirmation');
    // The effect fires on arrival; flush its async register.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    expect(mockFlowProps.current.confirmCreating).toBe(true);
    // A holder that regresses to a plain navigate never calls through navigateOnFromOnboarding.
    expect(mockNavigateOn).toHaveBeenCalledWith('/finish-side-panel');
    const mark = mockMarks[mockMarks.length - 1]!;
    expect(mockNavigateOn.mock.invocationCallOrder[mockNavigateOn.mock.invocationCallOrder.length - 1]!).toBeLessThan(
      mark.release.mock.invocationCallOrder[0]!
    );
  });

  it('auto-creates again for a new attempt after a failed one was abandoned', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValueOnce(new Error('creation failed'));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);

    // Back to Welcome, then a new create: its Confirmation auto-creates like the first one did.
    await setHash('');
    await dispatch({ id: 'setup-passcode-submit', payload: '654321' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
  });

  it('falls back to the classic flow when the auto-register fails', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValue(new Error('creation failed'));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalledWith('/finish-side-panel');
    // confirmPhase reverted to 'failed' → confirmCreating is false again.
    expect(mockFlowProps.current.confirmCreating).toBe(false);
    // The spinner stops either way; without a reason on screen the user has no
    // cause to believe a second tap would do anything different.
    expect(mockFlowProps.current.recoveryError).toBe('creation failed');
  });

  it('retries prompt setup without recreating a wallet the auto-register already registered', async () => {
    mockCanHandoff = true;
    mockSeedWalletPrompt.mockRejectedValueOnce(new Error('prompt write failed')).mockResolvedValue(undefined);
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockFlowProps.current.recoveryError).toBe('prompt write failed');

    mockFetchState.mockResolvedValue({ status: READY, accounts: [{}] });
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockSeedWalletPrompt).toHaveBeenCalledTimes(2);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
  });

  it('starts no second attempt when confirmation fires while the auto-register still runs', async () => {
    mockCanHandoff = true;
    let finishRegistration: () => void = () => undefined;
    mockRegisterWallet.mockReturnValue(
      new Promise<void>(resolve => {
        finishRegistration = resolve;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation'); // the auto-register effect starts registering
    mockNavigate.mockClear();

    let confirming: Promise<void> | undefined;
    await act(async () => {
      confirming = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    await act(async () => {
      finishRegistration();
      await confirming;
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    // The auto-register's attempt is the only one: one seed prompt, no readiness read and one hand-off.
    expect(mockSeedWalletPrompt).toHaveBeenCalledTimes(1);
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
  });

  it('keeps onboarding on Confirmation while the auto-register runs, and shows its failure there', async () => {
    mockCanHandoff = true;
    let failRegistration: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        failRegistration = reject;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation'); // the auto-register starts and shows its spinner
    mockNavigate.mockClear();

    // Browser back while it runs is sent back to Confirmation, which keeps showing the spinner.
    await setHash('#meet-guardian');
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    await setHash('#confirmation');
    expect(mockFlowProps.current.confirmCreating).toBe(true);

    await act(async () => {
      failRegistration(new Error('boom'));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockFlowProps.current.confirmCreating).toBe(false);
    expect(mockFlowProps.current.recoveryError).toBe('boom');
  });

  it('does not hand off a registration that completes after the tab leaves onboarding', async () => {
    mockCanHandoff = true;
    let finishRegistration = () => {};
    mockRegisterWallet.mockReturnValue(
      new Promise<void>(resolve => {
        finishRegistration = resolve;
      })
    );
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    mockNavigateOn.mockClear();

    window.history.replaceState(null, '', '/#/settings');
    await act(async () => finishRegistration());

    expect(mockNavigateOn).not.toHaveBeenCalled();
  });

  it.each([
    ['a create', () => dispatch({ id: 'setup-passcode-submit', payload: '123456' })],
    ['a recovery-phrase import', () => stageSeedRecovery({ walletType: WalletType.OnChain })]
  ])('shows the spinner from the first Confirmation render of %s', async (_flow, reach) => {
    mockCanHandoff = true;
    await renderWelcome();
    await reach();
    // A ready-state render would paint Open wallet, whose tap could land before the auto-register starts.
    const creatingOnConfirmation: boolean[] = [];
    mockOnFlowRender.current = props => {
      if (props.step === OnboardingStep.Confirmation) creatingOnConfirmation.push(props.confirmCreating);
    };
    await setHash('#confirmation');

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(creatingOnConfirmation[0]).toBe(true);
    expect(creatingOnConfirmation).not.toContain(false);
  });

  it('keeps an Import on Confirmation while it auto-registers, so no Create flow or second attempt starts', async () => {
    mockCanHandoff = true;
    let failImport: (error: Error) => void = () => undefined;
    mockRegisterWallet.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failImport = reject;
      })
    );
    await renderWelcome();
    await stageSeedRecovery({ walletType: WalletType.Guardian, guardianEndpoint: 'https://g' });
    await setHash('#confirmation'); // the auto-register starts and shows its spinner
    // A tap while it runs starts nothing of its own.
    let tap: Promise<void> | undefined;
    await act(async () => {
      tap = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    mockNavigate.mockClear();

    // Back out towards a Create flow while the Import still registers.
    await setHash('#select-wallet-type');
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    await setHash('#confirmation');
    expect(mockFlowProps.current.confirmCreating).toBe(true);
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);

    await act(async () => {
      failImport(new Error('guardian not found'));
      await tap;
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(mockFlowProps.current.recoveryError).toBe('guardian not found');
    // One routed failure: a tap that joined the registration would route its own failure a second time.
    expect(mockNavigate.mock.calls.filter(([route]) => route === '/#import-select-recovery-method')).toHaveLength(1);
  });

  it('does not auto-register a hardware-only wallet, created or recovered (deferred to a tap)', async () => {
    mockCanHandoff = true;
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await dispatch({ id: 'setup-biometric-submit' });
    await dispatch({ id: 'choose-guardian-submit', payload: { guardianEndpoint: 'https://g' } }); // HARDWARE_ONLY
    mockNavigate.mockClear();
    mockRegisterWallet.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRegisterWallet).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalledWith('/finish-side-panel');
  });

  it('auto-registers a recovery-phrase import on Confirmation and hands off with no tap', async () => {
    const warn = jest.spyOn(console, 'warn');
    mockCanHandoff = true;
    let heldDuringRegister: boolean | undefined;
    mockRegisterWallet.mockImplementation(async () => {
      heldDuringRegister = isOnboardingFinishing();
    });
    await renderWelcome();
    await stageSeedRecovery({ walletType: WalletType.OnChain });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.OnChain,
      'pw',
      'aa bb cc dd',
      true,
      undefined,
      undefined
    );
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    expect(ONBOARDING_HANDOFF_ROUTES.has(mockNavigate.mock.calls.at(-1)?.[0])).toBe(true);
    // A holder that regresses to a plain navigate never calls through navigateOnFromOnboarding.
    expect(mockNavigateOn).toHaveBeenCalledWith('/finish-side-panel');
    const mark = mockMarks[mockMarks.length - 1]!;
    expect(mockNavigateOn.mock.invocationCallOrder[mockNavigateOn.mock.invocationCallOrder.length - 1]!).toBeLessThan(
      mark.release.mock.invocationCallOrder[0]!
    );
    // The restoring spinner stayed up and no readiness wait ran, so no tap took part.
    expect(mockFlowProps.current.confirmCreating).toBe(true);
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(handleFor('import').complete).toHaveBeenCalledTimes(1);
    expect(heldDuringRegister).toBe(true);
    expect(isOnboardingFinishing()).toBe(false);
    expect(finishWarns(warn)).toHaveLength(0);
    warn.mockRestore();
  });

  it('sends a Guardian recovery whose lookup fails back to its recovery method, whose resubmit registers again', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValue(
      Object.assign(new Error('guardian not found'), { code: GUARDIAN_ACCOUNT_NOT_FOUND })
    );
    await renderWelcome();
    await stageSeedRecovery({ walletType: WalletType.Guardian, guardianEndpoint: 'https://g' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    // The lookup failure stays on Welcome's own hash step, never through navigateOnFromOnboarding.
    expect(mockNavigateOn).not.toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockFlowProps.current.guardianLookupFailure).toBe('guardianAccountNotFound');
    expect(mockFlowProps.current.confirmCreating).toBe(false);
    expect(handleFor('import').fail).toHaveBeenCalledWith('unknown');
    // The failure itself starts no further attempt, before or after the route leaves Confirmation.
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    await setHash('#import-select-recovery-method');
    expect(currentStep()).toBe(OnboardingStep.ImportSelectRecoveryMethod);
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);

    mockRegisterWallet.mockResolvedValue(undefined);
    mockNavigate.mockClear();
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    expect(mockNavigate).not.toHaveBeenCalledWith('/');
    expect(mockFetchState).not.toHaveBeenCalled();
  });

  it('leaves a failed public recovery on Confirmation, where a tap retries it in the tab', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValue(new Error('node unreachable'));
    await renderWelcome();
    await stageSeedRecovery({ walletType: WalletType.OnChain });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    // The spinner gives way to the failure and its retry button.
    expect(mockFlowProps.current.confirmCreating).toBe(false);
    expect(mockFlowProps.current.recoveryError).toBe('node unreachable');
    expect(mockFlowProps.current.guardianLookupFailure).toBeNull();

    mockRegisterWallet.mockResolvedValue(undefined);
    await dispatch({ id: 'confirmation' });

    // The classic handler ran the retry: its readiness wait, then the handoff.
    expect(mockRegisterWallet).toHaveBeenCalledTimes(2);
    expect(mockFetchState).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    // A holder that regresses to a plain navigate never calls through navigateOnFromOnboarding.
    // Two marks were recorded (the failed auto-register's, then the tap's); the tap's is the last.
    expect(mockNavigateOn).toHaveBeenCalledWith('/finish-side-panel');
    const mark = mockMarks.at(-1)!;
    expect(mockNavigateOn.mock.invocationCallOrder[mockNavigateOn.mock.invocationCallOrder.length - 1]!).toBeLessThan(
      mark.release.mock.invocationCallOrder[0]!
    );
  });

  it('does not auto-register a wallet-file restore, which keeps its tap', async () => {
    mockCanHandoff = true;
    await renderWelcome();
    await stageFileRestore();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockImportWalletFromClient).not.toHaveBeenCalled();
    expect(mockFlowProps.current.confirmCreating).toBe(false);
    expect(mockNavigate).not.toHaveBeenCalledWith('/finish-side-panel');

    await dispatch({ id: 'confirmation' });
    expect(mockImportWalletFromClient).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
  });

  it('does not auto-register a key-pair import, which keeps its tap', async () => {
    mockCanHandoff = true;
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockRegisterWalletFromHotKey).not.toHaveBeenCalled();
    expect(mockFlowProps.current.confirmCreating).toBe(false);
    expect(mockNavigate).not.toHaveBeenCalledWith('/finish-side-panel');

    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWalletFromHotKey).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
  });
});

// ===========================================================================
// Mobile back-button handler
// ===========================================================================

// ===========================================================================
// Telemetry consent detour
// ===========================================================================

describe('Welcome — telemetry consent detour', () => {
  const CONSENT_ROUTE = '/help-improve-wallet';

  it('sends a finished in-tab onboarding to the consent prompt when nobody has answered yet', async () => {
    mockTelemetryChoice.made = false;
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // begins the 'create' flow
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await dispatch({ id: 'confirmation' });

    // Positive facts first: the wallet really was created and the flow really
    // did complete — the detour replaces the destination, not the work.
    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(handleFor('create').complete).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith(CONSENT_ROUTE);
    expect(mockNavigate).not.toHaveBeenCalledWith('/');
    expect(ONBOARDING_HANDOFF_ROUTES.has(mockNavigate.mock.calls.at(-1)?.[0])).toBe(true);
  });

  it('never re-asks an in-tab user who has already answered', async () => {
    mockTelemetryChoice.made = true;
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await dispatch({ id: 'confirmation' });

    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(mockNavigate).not.toHaveBeenCalledWith(CONSENT_ROUTE);
  });

  it.each([
    ['a create', () => dispatch({ id: 'setup-passcode-submit', payload: '123456' })],
    ['a recovery-phrase import', () => stageSeedRecovery({ walletType: WalletType.OnChain })]
  ])('sends the Chrome side-panel handoff of %s through the prompt first', async (_flow, reachConfirmation) => {
    mockCanHandoff = true;
    mockTelemetryChoice.made = false;
    await renderWelcome();
    await reachConfirmation();
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalled();
    // The prompt's own submit continues to /finish-side-panel, so the chain
    // becomes create → consent → handoff rather than skipping the panel.
    expect(mockNavigate).toHaveBeenCalledWith(CONSENT_ROUTE);
    expect(mockNavigate).not.toHaveBeenCalledWith('/finish-side-panel');
  });

  it('never re-asks a Chrome user who has already answered', async () => {
    mockCanHandoff = true;
    mockTelemetryChoice.made = true;
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    expect(mockNavigate).not.toHaveBeenCalledWith(CONSENT_ROUTE);
  });

  it('does not ask until wallet creation has actually finished', async () => {
    mockCanHandoff = true;
    mockTelemetryChoice.made = false;
    // Hold registration open so the "creating" window is a real, observable
    // state rather than something an await might have already skipped past.
    let finishRegister!: () => void;
    mockRegisterWallet.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finishRegister = resolve;
        })
    );

    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mid-creation: registration is genuinely in flight and the screen is
    // showing its spinner, and no consent question has been put to the user.
    expect(mockRegisterWallet).toHaveBeenCalledTimes(1);
    expect(mockFlowProps.current.confirmCreating).toBe(true);
    expect(mockNavigate).not.toHaveBeenCalledWith(CONSENT_ROUTE);

    await act(async () => {
      finishRegister();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only now, with a wallet in hand, is the user asked.
    expect(mockNavigate).toHaveBeenCalledWith(CONSENT_ROUTE);
  });

  it('does not ask a user whose wallet creation failed', async () => {
    mockTelemetryChoice.made = false;
    mockRegisterWallet.mockRejectedValue(new Error('creation failed'));
    await renderWelcome();
    await dispatch({ id: 'choose-protection' }); // begins the 'create' flow
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    mockNavigate.mockClear();
    await dispatch({ id: 'confirmation' });

    expect(handleFor('create').fail).toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalledWith(CONSENT_ROUTE);
  });
});

describe('Welcome — mobile back handler', () => {
  it('lets the system handle back on the Welcome step', async () => {
    await renderWelcome();
    expect(mockBackHandlerRef.current).not.toBeNull();
    let result!: boolean | void;
    await act(async () => {
      result = mockBackHandlerRef.current!();
    });
    expect(result).toBe(false);
  });

  it('triggers the onboarding back action on other steps', async () => {
    await renderWelcome();
    await setHash('#import-from-seed');
    mockNavigate.mockClear();
    let result!: boolean | void;
    await act(async () => {
      result = mockBackHandlerRef.current!();
    });
    expect(result).toBe(true);
    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
  });

  it('consumes back without navigating while the confirmation is loading', async () => {
    // register() never resolves → isLoading stays true on the Confirmation step.
    mockRegisterWallet.mockImplementation(() => new Promise(() => {}));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);

    // Kick off confirmation; it commits isLoading = true then hangs on register.
    await act(async () => {
      mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    expect(mockFlowProps.current.isLoading).toBe(true);

    mockNavigate.mockClear();
    let result!: boolean | void;
    await act(async () => {
      result = mockBackHandlerRef.current!();
    });
    expect(result).toBe(true);
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// E2E test-bypass effects
// ===========================================================================

describe('Welcome — E2E onboarding bypass', () => {
  it('does nothing when the E2E build flag is off', async () => {
    process.env.MIDEN_E2E_TEST = 'false';
    (globalThis as any).__TEST_SKIP_ONBOARDING = true;
    await renderWelcome();
    expect(mockFlowProps.current.password).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
  });

  it('does nothing under the E2E flag without a skip trigger', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    await renderWelcome();
    expect(mockFlowProps.current.password).toBeNull();
  });

  it('imports an explicit guardian seed via URL params', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    window.history.replaceState(
      null,
      '',
      '/?__test_skip_onboarding=1&walletType=guardian&seed=alpha+beta+gamma&password=pw'
    );
    await renderWelcome();
    expect(mockFlowProps.current.seedPhrase).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockFlowProps.current.password).toBe('pw');
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
  });

  it('imports a public account and passes the access code through to registerWallet', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    window.history.replaceState(
      null,
      '',
      '/?__test_skip_onboarding=1&walletType=on-chain&seed=alpha+beta+gamma&accessCode=ABCD23456789&password=pw'
    );
    await renderWelcome();
    expect(mockFlowProps.current.seedPhrase).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.OnChain,
      'pw',
      'alpha beta gamma',
      true,
      undefined,
      'ABCD23456789'
    );
    expect(log.mock.calls.flat().join(' ')).not.toContain('ABCD23456789');
    log.mockRestore();
  });

  it('reads a create access code from the E2E global and does not log it', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    (globalThis as { __TEST_MAINNET_ACCESS_CODE__?: string }).__TEST_MAINNET_ACCESS_CODE__ = 'ABCD23456789';
    window.history.replaceState(null, '', '/?__test_skip_onboarding=1&walletType=on-chain&password=pw');
    try {
      await renderWelcome();
      expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
      await dispatch({ id: 'confirmation' });
      expect(mockRegisterWallet).toHaveBeenCalledWith(
        WalletType.OnChain,
        'pw',
        expect.any(String),
        false,
        undefined,
        'ABCD23456789'
      );
      expect(log.mock.calls.flat().join(' ')).not.toContain('ABCD23456789');
    } finally {
      delete (globalThis as { __TEST_MAINNET_ACCESS_CODE__?: string }).__TEST_MAINNET_ACCESS_CODE__;
      log.mockRestore();
    }
  });

  it('imports the seed passed on the E2E global', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    (globalThis as { __TEST_IMPORT_SEED__?: string }).__TEST_IMPORT_SEED__ = 'alpha beta gamma';
    window.history.replaceState(null, '', '/?__test_skip_onboarding=1&walletType=on-chain&password=pw');
    try {
      await renderWelcome();
      expect(mockFlowProps.current.seedPhrase).toEqual(['alpha', 'beta', 'gamma']);
      expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);
    } finally {
      delete (globalThis as { __TEST_IMPORT_SEED__?: string }).__TEST_IMPORT_SEED__;
    }
  });

  it('creates a fresh off-chain wallet via the CDP global', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    (globalThis as any).__TEST_SKIP_ONBOARDING = true;
    await renderWelcome();
    expect(mockFlowProps.current.password).toBe('password1');
    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockFlowProps.current.seedPhrase).not.toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');
  });

  it('threads the guardianUrl param into registerWallet as the endpoint override (create)', async () => {
    // #408 stage 3 regression guard: the bypass skips the MeetGuardian screen,
    // so without this the guardianEndpoint override is undefined and a stage-3
    // create binds to the network default (ignoring the E2E's faulted endpoint).
    // The `guardianUrl` param must reach registerWallet's 5th arg (the override).
    process.env.MIDEN_E2E_TEST = 'true';
    window.history.replaceState(
      null,
      '',
      '/?__test_skip_onboarding=1&walletType=guardian&guardianUrl=http%3A%2F%2Flocalhost%3A3001&password=pw'
    );
    await renderWelcome();

    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Create);
    expect(mockNavigate).toHaveBeenCalledWith('/#confirmation');

    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      false, // not an import
      'http://localhost:3001', // the threaded override
      undefined
    );
    // The bypass threads the endpoint and writes nothing to storage.
    expect(mockPutToStorage).not.toHaveBeenCalled();
  });

  it('threads the guardianUrl param into registerWallet as the endpoint override (import/recovery)', async () => {
    // Recovery path: with a `seed` param the bypass runs an Import, and the same
    // override must reach registerWallet so Vault.spawn's recovery scan probes
    // the right operator instead of falling back to the network default.
    process.env.MIDEN_E2E_TEST = 'true';
    window.history.replaceState(
      null,
      '',
      '/?__test_skip_onboarding=1&walletType=guardian&seed=alpha+beta+gamma&guardianUrl=http%3A%2F%2Flocalhost%3A3001&password=pw'
    );
    await renderWelcome();

    expect(mockFlowProps.current.onboardingType).toBe(OnboardingType.Import);

    await dispatch({ id: 'confirmation' });
    expect(mockRegisterWallet).toHaveBeenCalledWith(
      WalletType.Guardian,
      'pw',
      expect.any(String),
      true, // import → ownMnemonic drives Vault.spawn's recovery branch
      'http://localhost:3001',
      undefined
    );
  });
});

// ===========================================================================
// Telemetry — the `create` and `import` getting-started flows
// ===========================================================================

describe('Welcome — telemetry', () => {
  it('begins the create flow when the user picks the create path', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });

    expect(mockBeginFlow.mock.calls.length).toBeGreaterThan(0);
    expect(flowsBegun()).toEqual(['create']);
  });

  it('begins the import flow when the user picks the import path', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });

    expect(mockBeginFlow.mock.calls.length).toBeGreaterThan(0);
    expect(flowsBegun()).toEqual(['import']);
  });

  it('does not begin any flow merely by landing on the welcome screen', async () => {
    await renderWelcome();
    expect(flowsBegun()).toEqual([]);
  });

  it('completes the create flow once registration reaches the ready wallet', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await dispatch({ id: 'confirmation' });

    // Guard against a vacuous pass: registration really did run to completion.
    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/');
    const handle = handleFor('create');
    expect(handle.complete).toHaveBeenCalledTimes(1);
    expect(handle.fail).not.toHaveBeenCalled();
    expect(handle.cancel).not.toHaveBeenCalled();
  });

  it('completes the import flow once a guardian recovery registration succeeds', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWallet).toHaveBeenCalled();
    const handle = handleFor('import');
    expect(handle.complete).toHaveBeenCalledTimes(1);
    expect(handle.fail).not.toHaveBeenCalled();
  });

  it('reports errored with a broad kind when registration throws', async () => {
    const boom = new Error('rpc unavailable');
    mockRegisterWallet.mockRejectedValue(boom);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await dispatch({ id: 'confirmation' });

    expect(mockClassifyError).toHaveBeenCalledWith(boom);
    const handle = handleFor('import');
    expect(handle.fail).toHaveBeenCalledWith('unknown');
    expect(handle.complete).not.toHaveBeenCalled();
  });

  it('cancels the flow when the user backs out of onboarding entirely', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });

    // Seed entry backs up to the import choice. That is still the import flow.
    expect(mockNavigate).toHaveBeenCalledWith('/#select-import-type');
    expect(handleFor('import').cancel).not.toHaveBeenCalled();

    await setHash('#select-import-type');
    mockNavigate.mockClear();
    await dispatch({ id: 'back' });

    expect(mockNavigate).toHaveBeenCalledWith('/');
    const handle = handleFor('import');
    expect(handle.cancel).toHaveBeenCalledTimes(1);
    expect(handle.complete).not.toHaveBeenCalled();
  });

  it('cancels a still-open flow when the screen unmounts', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    const handle = handleFor('create');
    expect(handle.cancel).not.toHaveBeenCalled();

    await act(async () => {
      unmountFn();
    });

    expect(handle.cancel).toHaveBeenCalledTimes(1);
  });

  it('leaves a completed flow untouched on unmount', async () => {
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await dispatch({ id: 'confirmation' });
    const handle = handleFor('create');
    expect(handle.complete).toHaveBeenCalledTimes(1);

    await act(async () => {
      unmountFn();
    });

    expect(handle.cancel).not.toHaveBeenCalled();
  });

  it('re-entering a path after backing out begins a fresh flow rather than reusing the old one', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'back' });
    await setHash('');
    await dispatch({ id: 'choose-protection' });

    expect(flowsBegun()).toEqual(['import', 'create']);
    expect(handleFor('import').cancel).toHaveBeenCalledTimes(1);
    expect(handleFor('create').cancel).not.toHaveBeenCalled();
  });

  it('cancels the previous flow when a path is switched without backing out first', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'choose-protection' });

    // Never two open flows for one mount: the abandoned one is settled.
    expect(flowsBegun()).toEqual(['import', 'create']);
    expect(handleFor('import').cancel).toHaveBeenCalledTimes(1);
    expect(handleFor('create').cancel).not.toHaveBeenCalled();
  });

  it('never passes the seed phrase or password to the telemetry layer', async () => {
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'abandon abandon abandon abandon' });
    await dispatch({ id: 'create-password-submit', payload: { password: 'correct-horse-battery' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://secret-guardian.example' }
    });
    await dispatch({ id: 'confirmation' });

    // Positive fact first: telemetry really was exercised on this path.
    expect(flowsBegun()).toEqual(['import']);
    expect(handleFor('import').complete).toHaveBeenCalledTimes(1);

    const seen = telemetryCallArgs();
    expect(seen).not.toContain('abandon');
    expect(seen).not.toContain('correct-horse-battery');
    expect(seen).not.toContain('secret-guardian');
  });

  it('completes the create flow when the side-panel handoff auto-creates the wallet', async () => {
    mockCanHandoff = true;
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith('/finish-side-panel');
    expect(handleFor('create').complete).toHaveBeenCalledTimes(1);
  });

  it('reports errored when the side-panel auto-register fails', async () => {
    mockCanHandoff = true;
    mockRegisterWallet.mockRejectedValue(new Error('creation failed'));
    await renderWelcome();
    await dispatch({ id: 'choose-protection' });
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockRegisterWallet).toHaveBeenCalled();
    const handle = handleFor('create');
    expect(handle.fail).toHaveBeenCalledWith('unknown');
    expect(handle.complete).not.toHaveBeenCalled();
  });
});

describe('the onboarding step table has no dead entries', () => {
  // A step table is a map from screens to reported steps, and nothing stops an
  // entry naming a screen this component can never show. Two did: the
  // seed-phrase screens belong to a different flow entirely, yet they
  // typechecked, passed every test, and could never have produced an event.
  // Source-scanned because reachability is a property of the `setStep` calls,
  // not of anything a render can observe.
  //
  // This does NOT catch the third dead entry that shipped — the wallet-type
  // screen, which is reachable but is the screen the flow is begun FROM, so
  // nothing is open to report against while it is showing. That is an ordering
  // property and needs a reader, not a regex; see the table's own comment.
  const source = readFileSync(join(__dirname, 'Welcome.tsx'), 'utf8');

  const tableKeys = (): string[] => {
    const table = /^const ONBOARDING_TELEMETRY_STEPS[^=]*=\s*\{([\s\S]*?)\n\};/m.exec(source)?.[1];
    if (!table) throw new Error('could not find the onboarding step table');
    return [...table.matchAll(/\[OnboardingStep\.(\w+)\]/g)].map(match => match[1]!);
  };

  /** Screens some `setStep` call can actually produce. */
  const reachable = new Set([...source.matchAll(/setStep\(OnboardingStep\.(\w+)\)/g)].map(match => match[1]!));

  it('maps at least one screen, so the assertion below cannot pass vacuously', () => {
    expect(tableKeys().length).toBeGreaterThan(0);
  });

  it.each(tableKeys())('%s is a screen this component can reach', screen => {
    expect([...reachable]).toContain(screen);
  });
});

// ---------------------------------------------------------------------------
// Seed-less Guardian import: the hot-key paste flow.
// ---------------------------------------------------------------------------
describe('hot-key import flow', () => {
  const ENDPOINT = 'https://guardian.example.com';

  it('routes the import-with-key link to the key screen and renders it', async () => {
    await renderWelcome();
    await setHash('#import-from-seed');

    await dispatch({ id: 'import-with-key' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-key');

    await setHash('#import-from-key');
    expect(currentStep()).toBe(OnboardingStep.ImportFromKey);
    // No key submitted yet, so the recovery-method screen is not pinned.
    expect(mockFlowProps.current.importViaKey).toBe(false);
  });

  it('key submit goes to the password step on desktop, passcode on mobile, and pins Guardian', async () => {
    await renderWelcome();
    await setHash('#import-from-key');

    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    expect(mockNavigate).toHaveBeenCalledWith('/#create-password');
    expect(mockFlowProps.current.importViaKey).toBe(true);

    mockIsMobileFn.mockReturnValue(true);
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    expect(mockNavigate).toHaveBeenCalledWith('/#setup-passcode');
  });

  it('key submit skips the password step entirely when hardware security is available', async () => {
    mockIsDesktopFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    mockDesktopHW.mockResolvedValue(true);
    await renderWelcome();
    await setHash('#import-from-key');

    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
  });

  it('registers through registerWalletFromHotKey with the picked endpoint — never the seed path', async () => {
    await renderWelcome();
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw-1', enableBiometric: false } });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    await setHash('#import-select-recovery-method');
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: ENDPOINT }
    });
    await setHash('#confirmation');

    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWalletFromHotKey).toHaveBeenCalledWith('pw-1', HOT_KEY_HEX, ENDPOINT);
    expect(mockRegisterWallet).not.toHaveBeenCalled();
  });

  it('names the key when a key-pair import finds no Guardian account', async () => {
    mockRegisterWalletFromHotKey.mockRejectedValue(
      Object.assign(new Error('importHotKeyNoAccount'), { code: GUARDIAN_ACCOUNT_NOT_FOUND })
    );
    await renderWelcome();
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw-1', enableBiometric: false } });
    await setHash('#import-select-recovery-method');
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: ENDPOINT }
    });
    await setHash('#confirmation');

    await dispatch({ id: 'confirmation' });

    expect(mockFlowProps.current.guardianLookupFailure).toBe('importHotKeyNoAccount');
    expect(mockFlowProps.current.failedGuardianEndpoint).toBe(ENDPOINT);
  });

  it('backs out of the key screen to seed entry, and re-entering seed entry drops the pasted key', async () => {
    await renderWelcome();
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    expect(mockFlowProps.current.importViaKey).toBe(true);

    await setHash('#import-from-key');
    await dispatch({ id: 'back' });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-seed');

    // Landing back on seed entry clears the key credential.
    await setHash('#import-from-seed');
    expect(mockFlowProps.current.importViaKey).toBe(false);
  });

  it('backs out of the password step to the KEY screen while a key is the live credential', async () => {
    await renderWelcome();
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await setHash('#create-password');

    await dispatch({ id: 'back' });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-from-key');
  });

  it('a later seed submit replaces the key credential and registers via the seed path', async () => {
    await renderWelcome();
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });

    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd ee ff gg hh ii jj kk ll' });
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw-1', enableBiometric: false } });
    await setHash('#import-select-recovery-method');
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: ENDPOINT }
    });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWallet).toHaveBeenCalled();
    expect(mockRegisterWalletFromHotKey).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// An import resumed by browser Back and Forward (#1115)
// ===========================================================================

// From the file's password step: the header back arrow twice, then seed entry picked at the import-type choice.
const leaveFileForSeedEntry = async () => {
  await stageFileRestore();
  await setHash('#create-password');
  await dispatch({ id: 'back' });
  await setHash('#import-from-file');
  await dispatch({ id: 'back' });
  await setHash('#select-import-type');
  await dispatch({ id: 'import-from-seed' });
  await setHash('#import-from-seed');
};

describe('Welcome - a file restore resumed by browser history', () => {
  it.each([
    ['password', false, '#create-password', { id: 'create-password-submit', payload: { password: 'pw' } }, 'pw'],
    ['passcode', true, '#setup-passcode', { id: 'setup-passcode-submit', payload: '654321' }, '654321']
  ])(
    'restores the file when Back reaches the import-type choice and Forward returns to the %s step',
    async (_name, mobile, protectionHash, protect, password) => {
      mockIsMobileFn.mockReturnValue(mobile);
      await renderWelcome();
      await stageFileRestore();
      await setHash(protectionHash);
      await setHash('#import-from-file');
      await setHash('#select-import-type');
      await setHash('#import-from-file');
      await setHash(protectionHash);
      await dispatch(protect);
      expect(mockNavigate).toHaveBeenLastCalledWith('/#confirmation');
      await setHash('#confirmation');
      await dispatch({ id: 'confirmation' });

      expect(mockImportWalletFromClient).toHaveBeenCalledWith(
        password,
        'alpha beta gamma delta',
        VERSION_TWO_PAYLOAD.accounts,
        VERSION_TWO_PAYLOAD.importedAccounts
      );
      expect(mockRegisterWallet).not.toHaveBeenCalled();
    }
  );

  it('restores the file when a hardware-protected restore is resumed straight onto Confirmation', async () => {
    mockIsMobileFn.mockReturnValue(true);
    mockBiometricHW.mockResolvedValue(true);
    await renderWelcome();
    await stageFileRestore();
    expect(mockNavigate).toHaveBeenLastCalledWith('/#confirmation');
    await setHash('#confirmation');
    await setHash('#import-from-file');
    await setHash('#select-import-type');
    await setHash('#import-from-file');
    await setHash('#confirmation');
    expect(currentStep()).toBe(OnboardingStep.Confirmation);
    expect(mockFlowProps.current.canGoBack).toBe(true);
    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledWith(
      undefined,
      'alpha beta gamma delta',
      VERSION_TWO_PAYLOAD.accounts,
      VERSION_TWO_PAYLOAD.importedAccounts
    );
    expect(mockRegisterWallet).not.toHaveBeenCalled();
  });

  it('keeps the file when seed entry is picked at the import-type choice and Back returns to its password step', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await leaveFileForSeedEntry();
    await setHash('#select-import-type');
    await setHash('#import-from-file');
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledWith(
      'pw',
      'alpha beta gamma delta',
      VERSION_TWO_PAYLOAD.accounts,
      VERSION_TWO_PAYLOAD.importedAccounts
    );
    expect(mockRegisterWallet).not.toHaveBeenCalled();
  });

  it('keeps the file when Back passes a seed entry visited before it and Forward returns', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await dispatch({ id: 'select-import-type' });
    await setHash('#select-import-type');
    await dispatch({ id: 'import-from-seed' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'back' });
    await setHash('#select-import-type');
    await dispatch({ id: 'import-from-file' });
    await setHash('#import-from-file');
    await dispatch({ id: 'import-wallet-file-submit', payload: VERSION_TWO_PAYLOAD });
    await setHash('#create-password');
    await setHash('#import-from-file');
    await setHash('#select-import-type');
    await setHash('#import-from-seed');
    await setHash('#select-import-type');
    await setHash('#import-from-file');
    await setHash('#create-password');
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#confirmation');
    await dispatch({ id: 'confirmation' });

    expect(mockImportWalletFromClient).toHaveBeenCalledWith(
      'pw',
      'alpha beta gamma delta',
      VERSION_TWO_PAYLOAD.accounts,
      VERSION_TWO_PAYLOAD.importedAccounts
    );
    expect(mockRegisterWallet).not.toHaveBeenCalled();
  });
});

describe('Welcome - a file restore is the file it holds', () => {
  it('sends a seed typed after leaving a file to the recovery method when Back returns to the file password step', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await leaveFileForSeedEntry();
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    await setHash('#create-password');
    await setHash('#import-from-seed');
    await setHash('#select-import-type');
    await setHash('#import-from-file');
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
  });

  it('imports a key pasted after leaving a file as a key, through the recovery method', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await leaveFileForSeedEntry();
    await dispatch({ id: 'import-with-key' });
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    await setHash('#import-select-recovery-method');
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://g' }
    });
    await setHash('#confirmation');
    expect(mockFlowProps.current.canGoBack).toBe(false);
    await dispatch({ id: 'confirmation' });

    expect(mockRegisterWalletFromHotKey).toHaveBeenCalledWith('pw', HOT_KEY_HEX, 'https://g');
    expect(mockImportWalletFromClient).not.toHaveBeenCalled();
  });

  it('does not resume a file restore left for Welcome when Forward returns to its password step', async () => {
    mockIsMobileFn.mockReturnValue(false);
    await renderWelcome();
    await stageFileRestore();
    await setHash('#create-password');
    await setHash('#import-from-file');
    await setHash('#select-import-type');
    await setHash('');
    await setHash('#select-import-type');
    await setHash('#import-from-file');
    await setHash('#create-password');
    mockNavigate.mockClear();
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });

    expect(mockNavigate).toHaveBeenCalledWith('/#import-select-recovery-method');
    expect(mockNavigate).not.toHaveBeenCalledWith('/#confirmation');
  });
});

describe('Welcome - Guardian discovery across browser history', () => {
  const OPERATOR = 'https://detected.example';
  const OTHER_HOT_KEY_HEX = 'ef'.repeat(32) + ':' + '34'.repeat(32);
  const DETECTED: GuardianProbeState = {
    status: 'done',
    result: {
      best: { endpoint: OPERATOR, accountIds: ['acct-1'], hdIndices: [0], nonce: 1n },
      matches: [{ endpoint: OPERATOR, accountIds: ['acct-1'], hdIndices: [0], nonce: 1n }],
      probedEndpoints: [OPERATOR],
      failures: []
    }
  };

  // A start opens a run as the hook does; `land` publishes that run's result unless a reset or a later run came first.
  let land: (state: GuardianProbeState) => void = () => undefined;
  const openRun = async () => {
    mockProbe.runs += 1;
    const run = mockProbe.runs;
    mockProbe.state = { status: 'probing' };
    land = state => {
      if (mockProbe.runs === run) mockProbe.state = state;
    };
    return undefined;
  };

  beforeEach(() => {
    land = () => undefined;
    mockIsMobileFn.mockReturnValue(false);
    mockProbeStart.mockImplementation(openRun);
    mockProbeStartWithKey.mockImplementation(openRun);
  });

  const enterSeed = async () => {
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
  };
  const enterKey = async () => {
    await dispatch({ id: 'select-import-type' });
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-with-key' });
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: HOT_KEY_HEX });
  };
  const continueToRecoveryMethod = async () => {
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await setHash('#import-select-recovery-method');
  };

  it.each([
    ['seed', '#import-from-seed', enterSeed],
    ['key', '#import-from-key', enterKey]
  ])('still offers the detected Guardian after Back to the %s entry and Forward', async (_name, entryHash, enter) => {
    await renderWelcome();
    await enter();
    land(DETECTED);
    await setHash('#create-password');
    await setHash(entryHash);
    await setHash('#create-password');
    await continueToRecoveryMethod();

    expect(mockFlowProps.current.guardianProbe).toEqual(DETECTED);
  });

  it('shows a discovery that finishes after Back and Forward', async () => {
    await renderWelcome();
    await enterSeed();
    await setHash('#create-password');
    await setHash('#import-from-seed');
    await setHash('#create-password');
    land(DETECTED);
    await continueToRecoveryMethod();

    expect(mockFlowProps.current.guardianProbe).toEqual(DETECTED);
  });

  it('shows a different seed entered after Back its own discovery, not the last one', async () => {
    await renderWelcome();
    await enterSeed();
    land(DETECTED);
    await setHash('#create-password');
    await setHash('#import-from-seed');
    await dispatch({ id: 'import-seed-phrase-submit', payload: 'ee ff gg hh' });
    await setHash('#create-password');
    await continueToRecoveryMethod();

    expect(mockProbeStart).toHaveBeenLastCalledWith(['ee', 'ff', 'gg', 'hh']);
    expect(mockFlowProps.current.guardianProbe).toEqual({ status: 'probing' });
  });

  it('shows a different key entered after Back its own discovery, not the last one', async () => {
    await renderWelcome();
    await enterKey();
    land(DETECTED);
    await setHash('#create-password');
    await setHash('#import-from-key');
    await dispatch({ id: 'import-hot-key-submit', payload: OTHER_HOT_KEY_HEX });
    await setHash('#create-password');
    await continueToRecoveryMethod();

    expect(mockProbeStartWithKey).toHaveBeenLastCalledWith('ef'.repeat(32));
    expect(mockFlowProps.current.guardianProbe).toEqual({ status: 'probing' });
  });

  it('ends the discovery of a seed left for a wallet file', async () => {
    await renderWelcome();
    await enterSeed();
    land(DETECTED);
    await setHash('#create-password');
    await setHash('#import-from-seed');
    await setHash('#select-import-type');
    await dispatch({ id: 'import-from-file' });
    await setHash('#import-from-file');
    await dispatch({ id: 'import-wallet-file-submit', payload: VERSION_TWO_PAYLOAD });

    expect(mockFlowProps.current.guardianProbe).toEqual({ status: 'idle' });
  });
});

describe('user-visible lookup producer reporting', () => {
  const rawLookupFailure =
    'failure 0x1234abcd amount 42 abandon ability able about above absent absorb abstract absurd abuse access accident';
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    mockRealRecoveryFlow = false;
    mockRealConfirmationFlow = false;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it.each([
    { kind: 'missing-account', id: 'guardianAccountNotFound' },
    { kind: 'network', id: 'guardianUrlUnreachable' },
    { kind: 'no-text', id: 'smthWentWrong' },
    { kind: 'key-account', id: 'importHotKeyNoAccount' },
    { kind: 'raw', id: 'raw_import_recovery_lookup_failed' }
  ])('reports the actual $kind producer through navigator and the real recovery notice', async ({ kind, id }) => {
    const error =
      kind === 'missing-account' || kind === 'key-account'
        ? Object.assign(new Error(kind === 'key-account' ? 'translated:importHotKeyNoAccount' : rawLookupFailure), {
            code: GUARDIAN_ACCOUNT_NOT_FOUND
          })
        : kind === 'network'
          ? new Error('Failed to fetch')
          : kind === 'no-text'
            ? {}
            : new Error(rawLookupFailure);
    mockRegisterWallet.mockRejectedValue(error);
    mockRegisterWalletFromHotKey.mockRejectedValue(error);
    await renderWelcome();
    if (kind === 'key-account') {
      await setHash('#import-from-key');
      await dispatch({ id: 'import-hot-key-submit', payload: `${'ab'.repeat(32)}:${'cd'.repeat(32)}` });
    } else {
      await dispatch({ id: 'select-import-type' });
      await dispatch({ id: 'import-from-seed' });
      await dispatch({ id: 'import-seed-phrase-submit', payload: 'aa bb cc dd' });
    }
    await dispatch({ id: 'create-password-submit', payload: { password: 'pw' } });
    await dispatch({
      id: 'import-select-recovery-method',
      payload: { walletType: WalletType.Guardian, guardianEndpoint: 'https://guardian.example.com' }
    });
    await setHash('#confirmation');
    // Enable the real flow before the producer translates its closed failure copy.
    mockRealRecoveryFlow = true;
    await dispatch({ id: 'confirmation' });
    await setHash('#import-select-recovery-method');
    expect(screen.getByRole('alert')).toHaveTextContent(kind === 'raw' ? rawLookupFailure : `translated:${id}`);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(999);
    });
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'notice']]);
    expect(JSON.stringify(jest.mocked(reportUserVisibleError).mock.calls)).not.toContain('translated:');
    expect(JSON.stringify(jest.mocked(reportUserVisibleError).mock.calls)).not.toContain(rawLookupFailure);
  });
  it.each([
    { kind: 'raw', id: 'raw_onboarding_recovery_failed' },
    { kind: 'no-text', id: 'smthWentWrong' }
  ])('reports the actual $kind registration producer through the real Confirmation notice', async ({ kind, id }) => {
    mockRegisterWallet.mockRejectedValue(kind === 'raw' ? new Error(rawLookupFailure) : new Error(''));
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    mockRealRecoveryFlow = true;
    mockRealConfirmationFlow = true;
    await dispatch({ id: 'confirmation' });
    expect(screen.getByRole('alert')).toHaveTextContent(kind === 'raw' ? rawLookupFailure : 'translated:smthWentWrong');
    act(() => {
      jest.advanceTimersByTime(999);
    });
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'notice']]);
  });

  it('reports the actual wallet-readiness failure using its closed key', async () => {
    mockFetchState.mockResolvedValue({ status: IDLE });
    await renderWelcome();
    await dispatch({ id: 'setup-passcode-submit', payload: '123456' });
    await setHash('#confirmation');
    mockRealRecoveryFlow = true;
    mockRealConfirmationFlow = true;
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = mockFlowProps.current.onAction({ id: 'confirmation' });
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5500);
      await pending;
    });
    expect(screen.getByRole('alert')).toHaveTextContent('translated:walletSetupDidNotComplete');
    // The episode begins when the failure commits after the readiness polling has ended.
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(999);
    });
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['walletSetupDidNotComplete', 'notice']]);
  });
});
