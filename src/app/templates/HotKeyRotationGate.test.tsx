import React from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { markOnboardingFinishing, ONBOARDING_FINISH_BUDGET_MS } from 'app/onboarding-finish';
import type { GuardianNoteRecoveryProgress } from 'lib/guardian-note-recovery-progress';
import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { MIDEN_METADATA } from 'lib/miden/metadata';
import {
  INVALID_NOTE_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_STUCK_ERROR,
  TRANSACTION_VAULT_SHORTFALL_ERROR
} from 'lib/miden/transaction/constants';
import type { ConsumableNote } from 'lib/miden/types';
import { hapticLight } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import type { WalletAccount } from 'lib/shared/types';

import { HotKeyRotationGate } from './HotKeyRotationGate';

const mockInitiate = jest.fn();
const mockRequestSW = jest.fn();
// The Start over exit (#1648): the confirmation's answer, the alert, and the wipe-and-reload it runs.
const mockConfirm = jest.fn(async (_options: unknown): Promise<boolean> => true);
const mockAlert = jest.fn(async (_options: unknown): Promise<void> => {});
const mockResetWalletAndReload = jest.fn(async (_onWipeError: (error: unknown) => Promise<void>): Promise<void> => {});
const mockLoop = jest.fn();
const mockUseTransactionRow = jest.fn();
// The transactions table the gate reads, with its filters applied for real: the rotation
// and its funding claim are told apart by predicate (#805), so a stub that ignored them
// would answer every query with the same row.
type TableRow = Pick<ITransaction, 'id' | 'type' | 'accountId' | 'status' | 'initiatedAt'> & Partial<ITransaction>;
let mockTable: TableRow[] = [];
// Every live query the gate subscribed; `publishTable` re-runs them, as a Dexie write would.
const mockLiveQueries: Array<() => void> = [];
let mockBaseFee: number | null = 10000;
let mockFloorFee: number | null | undefined;
let mockBalances: TokenBalanceData[] = [];
let mockBalancesLoading = false;
let mockFaucetId: string | null = 'native-faucet';
let mockClaimable: { data?: ConsumableNote[]; isFallback: boolean } = { data: [], isFallback: false };
const mockEnqueue = jest.fn(async (..._args: unknown[]): Promise<string | null> => 'claim-tx');
// Defaults keep the gate's handoff-screen exemption off for every test but its own (#1097).
let mockAppEnv: { fullPage: boolean } = { fullPage: false };
let mockLocation: { pathname: string } = { pathname: '/' };
let mockHandoffAvailable = false;

let storeState: { currentAccount?: Partial<WalletAccount>; importHotKeyPair?: (...args: string[]) => Promise<void> };
// Simulates another surface actively holding the generate-transactions-loop
// Web Lock (i.e. a generation is genuinely in flight somewhere).
let loopLockHeld = false;
// Every Web Lock name the gate asked for, in order.
const lockRequests: string[] = [];

type LockCallback = (lock: { name: string } | null) => unknown;
type LockOptions = { ifAvailable?: boolean };
// One holder per lock name, the rest queued in order: two surfaces' lookups run one after the other.
const lockTails = new Map<string, Promise<unknown>>();
const heldLocks = new Set<string>();

beforeAll(() => {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, optsOrCb: LockOptions | LockCallback, maybeCb?: LockCallback) => {
        lockRequests.push(name);
        const callback = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
        if (!callback) throw new Error('navigator.locks.request needs a callback');
        const busy = heldLocks.has(name) || (name === 'generate-transactions-loop' && loopLockHeld);
        if (opts?.ifAvailable && busy) return Promise.resolve(callback(null));
        const granted = (lockTails.get(name) ?? Promise.resolve()).then(async () => {
          heldLocks.add(name);
          try {
            return await callback({ name });
          } finally {
            heldLocks.delete(name);
          }
        });
        lockTails.set(
          name,
          granted.catch(() => undefined)
        );
        return granted;
      }
    }
  });
});

let mockTelemetryCopy = false;
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      mockTelemetryCopy &&
      [
        'hotKeyRotationFailedGeneric',
        'hotKeyRotationUnconfirmedBody',
        'hotKeyRotationFundingClaimFailed',
        'hotKeyRotationFundingClaimUnconfirmed'
      ].includes(key)
        ? `Visible ${key}`
        : params
          ? `${key}:${Object.values(params).join(',')}`
          : key
  })
}));

let mockLegacyFeeIdentity: string | undefined;
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockLegacyFeeIdentity ?? mockFaucetId
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockFaucetId }));
jest.mock('lib/ui/dialog', () => ({
  useAlert: () => mockAlert,
  useConfirm: () => mockConfirm
}));
jest.mock('lib/miden/reset-and-reload', () => ({
  resetWalletAndReload: (onWipeError: (error: unknown) => Promise<void>) => mockResetWalletAndReload(onWipeError)
}));
jest.mock('app/hooks/useVerificationBaseFee', () => ({
  __esModule: true,
  default: () => mockBaseFee,
  useClaimFloorBaseFee: () => (mockFloorFee === undefined ? mockBaseFee : mockFloorFee)
}));

jest.mock('app/env', () => ({
  useAppEnv: () => mockAppEnv
}));

// Partial mock: only `useLocation` is driven; `navigate` (used by the recovery-seed
// prompt's onClose) keeps its real implementation, as it takes no wrapping provider.
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  useLocation: () => mockLocation
}));

// Partial mock: only `canHandoffToSidePanel` is driven, so the gate exempts the real handoff routes.
jest.mock('lib/extension/side-panel-handoff', () => ({
  ...jest.requireActual('lib/extension/side-panel-handoff'),
  canHandoffToSidePanel: () => mockHandoffAvailable
}));

jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (query: () => unknown, observer: { next: (value: unknown) => void }) => {
    const run = () => {
      void Promise.resolve(query()).then(value => observer.next(value));
    };
    mockLiveQueries.push(run);
    run();
    return () => {
      mockLiveQueries.splice(mockLiveQueries.indexOf(run), 1);
    };
  }
}));

// The root manual mock of this module has no `formatBigInt`; the minimum line needs the real one.
jest.mock('lib/i18n/numbers', () => jest.requireActual('lib/i18n/numbers'));

jest.mock('lib/miden/activity', () => ({
  enqueueRotationFundingClaim: (...args: unknown[]) => mockEnqueue(...args),
  initiateReplaceHotKeyTransaction: (...args: unknown[]) => mockInitiate(...args),
  requestSWTransactionProcessing: () => mockRequestSW(),
  safeGenerateTransactionsLoop: (...args: unknown[]) => mockLoop(...args)
}));

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ signTransaction: jest.fn() }),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({ data: mockBalances, isLoading: mockBalancesLoading })
}));

jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => mockClaimable
}));

jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: { name: 'zustand-provider' }
}));

jest.mock('lib/miden/repo', () => ({
  transactions: {
    filter: (predicate: (row: TableRow) => boolean) => ({
      first: async () => mockTable.find(predicate),
      toArray: async () => mockTable.filter(predicate),
      modify: async (change: (row: TableRow) => void) => mockTable.filter(predicate).forEach(change)
    })
  }
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: jest.fn()
}));

// The factory owns the state: `lib/miden/metadata` reads the platform while it loads, before any
// `let` in this file is initialised.
jest.mock('lib/platform', () => {
  const state = { isExtension: false };
  return { state, isExtension: () => state.isExtension, isMobile: () => false };
});
const mockPlatform: { isExtension: boolean } = jest.requireMock('lib/platform').state;

// Auto-consume is OFF: the gate's claim must not read it (#805).
jest.mock('lib/settings/helpers', () => ({
  isDelegateProofEnabled: () => false,
  isAutoConsumeEnabled: () => false
}));

// The wallet store's lock state, as the claim guard reads it.
let mockWalletReady = true;
jest.mock('lib/store', () => ({
  isWalletReadyNow: () => mockWalletReady,
  useWalletStore: (selector: (s: unknown) => unknown) => selector(storeState)
}));

// The pending-note scan's progress record, as the gate reads it for a recovered account.
let mockNoteRecoveryProgress: GuardianNoteRecoveryProgress | null = null;
jest.mock('lib/wallet-prompts', () => ({
  ...jest.requireActual('lib/wallet-prompts'),
  useGuardianNoteRecoveryProgress: (_accountId: string | null, pending: boolean) =>
    pending ? mockNoteRecoveryProgress : null
}));

jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: (txId: string) => mockUseTransactionRow(txId)
}));

jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));

jest.mock('components/ui/CopyButton', () => ({
  CopyButton: ({ text, 'data-testid': testId }: { text: string; 'data-testid'?: string }) => (
    <button type="button" data-testid={testId} data-copy-text={text} />
  )
}));

jest.mock('components/Button', () => ({
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary' },
  Button: ({
    children,
    onClick,
    'data-testid': testId
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    'data-testid'?: string;
  }) => (
    <button type="button" data-testid={testId} onClick={onClick}>
      {children}
    </button>
  )
}));

jest.mock('screens/onboarding/import-wallet-flow/ImportHotKey', () => ({
  ImportHotKeyScreen: ({ onSubmit, submitting }: { onSubmit: (payload: string) => void; submitting: boolean }) => (
    <button
      type="button"
      data-testid="import-hot-key-screen"
      data-submitting={submitting}
      onClick={() => onSubmit('hot:evm')}
    />
  )
}));
// The device-role screen, as two buttons: one per mode, each the role's Continue.
jest.mock('screens/onboarding/import-wallet-flow/ChooseDeviceRole', () => ({
  ChooseDeviceRole: ({
    deviceCount,
    onSubmit
  }: {
    deviceCount?: number;
    onSubmit: (mode: 'add' | 'replace') => void;
  }) => (
    <div data-testid="choose-device-role" data-device-count={deviceCount ?? 'unknown'}>
      <button type="button" data-testid="device-role-add" onClick={() => onSubmit('add')} />
      <button type="button" data-testid="device-role-main" onClick={() => onSubmit('replace')} />
    </div>
  )
}));
let mockDeviceCount: number | undefined = 2;
jest.mock('lib/miden/front/useOnChainSignerCount', () => ({
  useOnChainSignerCount: (_accountPublicKey: string) => mockDeviceCount
}));
const mockArmKeepPrompt = jest.fn(async (_accountPublicKey: string): Promise<void> => {});
jest.mock('./RecoveryPhraseKeepPrompt', () => ({
  armRecoveryPhraseKeepPrompt: (accountPublicKey: string) => mockArmKeepPrompt(accountPublicKey)
}));
jest.mock('components/ui/Notice', () => ({
  Notice: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div role="alert" data-testid={testId}>
      {children}
    </div>
  )
}));

const flaggedAccount = { publicKey: 'account-1', requiresHotKeyRotation: true, hotKeyRotationRequest: 'current' };

const rotationRow = (id: string, extra: Partial<TableRow> = {}): TableRow => ({
  id,
  type: 'replace-hot-key',
  accountId: 'account-1',
  status: ITransactionStatus.Queued,
  initiatedAt: 100,
  ...extra,
  extraInputs: { rotationRequest: 'current', ...extra.extraInputs }
});
const fundingRow = (id: string, extra: Partial<TableRow> = {}): TableRow => ({
  id,
  type: 'consume',
  accountId: 'account-1',
  status: ITransactionStatus.Queued,
  initiatedAt: 200,
  rotationFunding: true,
  noteIds: ['note-1'],
  ...extra
});
const shortfallRow = (): TableRow =>
  rotationRow('tx-shortfall', {
    status: ITransactionStatus.Failed,
    completedAt: 150,
    error: 'assertion failed with error code: 644413868907058392'
  });

const nativeNote = (id: string, extra: Partial<ConsumableNote> = {}): ConsumableNote => ({
  id,
  faucetId: 'native-faucet',
  amount: '20000000',
  senderAddress: 'sender',
  isBeingClaimed: false,
  type: 'unknown',
  standardPayment: true,
  ...extra
});
const nativeBalance = (balance: number): TokenBalanceData => ({
  tokenId: 'native-faucet',
  tokenSlug: 'MIDEN',
  metadata: MIDEN_METADATA,
  balance,
  fiatPrice: 0,
  change24h: 0
});

/** Re-run every live query and let the gate settle, as after a Dexie write. */
const publishTable = async () => {
  await act(async () => {
    mockLiveQueries.forEach(run => run());
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

/** Answer the device-role screen, as the user does before the first rotation of a recovered account. */
const chooseRole = async (testId: 'device-role-add' | 'device-role-main' = 'device-role-add') => {
  fireEvent.click(await screen.findByTestId(testId));
};

/** Track the adopted shortfall: the row a funding test starts from. */
const trackShortfall = () => {
  mockTable = [shortfallRow()];
  mockUseTransactionRow.mockImplementation((txId: string) => ({
    row: mockTable.find(r => r.id === txId),
    loaded: true
  }));
};

describe('HotKeyRotationGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storeState = { currentAccount: flaggedAccount };
    loopLockHeld = false;
    mockTable = [];
    mockLiveQueries.length = 0;
    mockBaseFee = 10000;
    mockFloorFee = undefined;
    mockBalances = [];
    mockBalancesLoading = false;
    mockFaucetId = 'native-faucet';
    lockRequests.length = 0;
    lockTails.clear();
    heldLocks.clear();
    mockClaimable = { data: [], isFallback: false };
    mockEnqueue.mockResolvedValue('claim-tx');
    mockWalletReady = true;
    mockPlatform.isExtension = false;
    mockInitiate.mockResolvedValue('tx-new');
    mockLoop.mockResolvedValue(undefined);
    mockUseTransactionRow.mockReturnValue({ row: undefined, loaded: true });
    mockAppEnv = { fullPage: false };
    mockLocation = { pathname: '/' };
    mockHandoffAvailable = false;
  });

  it('renders nothing when there is no account or no rotation flag', () => {
    storeState = { currentAccount: { publicKey: 'account-1' } };
    const { container, rerender } = render(<HotKeyRotationGate />);
    expect(container).toBeEmptyDOMElement();

    storeState = {};
    rerender(<HotKeyRotationGate />);
    expect(container).toBeEmptyDOMElement();
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  it('asks the device role first and starts no rotation on mount', async () => {
    render(
      <React.StrictMode>
        <HotKeyRotationGate />
      </React.StrictMode>
    );

    // The spinner while the mount looks for a rotation to adopt.
    expect(screen.getByText('hotKeyRotationOverlayTitle')).toBeInTheDocument();
    expect(await screen.findByTestId('choose-device-role')).toHaveAttribute('data-device-count', '2');
    await publishTable();
    expect(mockInitiate).not.toHaveBeenCalled();
    expect(mockArmKeepPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ['device-role-add', 'add', 'hotKeyAddOverlayTitle', 'hotKeyAddOverlayBody'],
    ['device-role-main', 'replace', 'hotKeyRotationOverlayTitle', 'hotKeyRotationOverlayBody']
  ] as const)('initiates exactly one rotation in the chosen mode (%s)', async (testId, mode, title, body) => {
    render(
      <React.StrictMode>
        <HotKeyRotationGate />
      </React.StrictMode>
    );

    await chooseRole(testId);

    await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    expect(mockInitiate).toHaveBeenCalledWith('account-1', false, { name: 'zustand-provider' }, mode, {
      expected: 'current'
    });
    expect(mockArmKeepPrompt).toHaveBeenCalledWith('account-1');
    expect(screen.queryByTestId('choose-device-role')).not.toBeInTheDocument();
    // The progress copy names the chosen mode: an add keeps the other devices, a replace rotates the key.
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
  });

  it('shows the device-role screen without a count while the count is not known', async () => {
    mockDeviceCount = undefined;
    try {
      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toHaveAttribute('data-device-count', 'unknown');
    } finally {
      mockDeviceCount = 2;
    }
  });

  it('does not ask again on a reload during a rotation: it resumes the role of the failed rotation', async () => {
    mockTable = [
      rotationRow('tx-failed', {
        status: ITransactionStatus.Failed,
        error: 'guardian unreachable',
        extraInputs: { mode: 'add' }
      })
    ];

    render(<HotKeyRotationGate />);

    await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    expect(mockInitiate).toHaveBeenCalledWith('account-1', false, { name: 'zustand-provider' }, 'add', {
      expected: 'current'
    });
    expect(screen.queryByTestId('choose-device-role')).not.toBeInTheDocument();
  });

  it('asks again when the last failed choice belongs to a previous request', async () => {
    mockTable = [
      rotationRow('previous-failure', {
        status: ITransactionStatus.Failed,
        error: 'guardian unreachable',
        extraInputs: { mode: 'replace', rotationRequest: 'previous' }
      })
    ];

    render(<HotKeyRotationGate />);

    expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  it('asks again when the last rotation completed: a new flag is a new activation', async () => {
    mockTable = [rotationRow('tx-done', { status: ITransactionStatus.Completed, extraInputs: { mode: 'add' } })];

    render(<HotKeyRotationGate />);

    expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  describe('device revocations and restored rows (review A1, A3)', () => {
    const revokeRow = (id: string, extra: Partial<TableRow> = {}): TableRow =>
      rotationRow(id, { extraInputs: { revokedSignerCommitment: `0x${'ab'.repeat(32)}` }, ...extra });

    it('does not resume a role from a failed revocation: it asks', async () => {
      mockTable = [revokeRow('tx-revoke', { status: ITransactionStatus.Failed, error: 'guardian unreachable' })];

      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('does not track a live revocation as the activation, and starts the chosen role only once it settles', async () => {
      mockTable = [revokeRow('tx-revoke')];

      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
      expect(mockUseTransactionRow).not.toHaveBeenCalledWith('tx-revoke');
      await chooseRole('device-role-main');
      await publishTable();
      expect(mockInitiate).not.toHaveBeenCalled();

      mockTable = [revokeRow('tx-revoke', { status: ITransactionStatus.Failed, error: 'guardian unreachable' })];
      await publishTable();

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockInitiate).toHaveBeenCalledWith('account-1', false, { name: 'zustand-provider' }, 'replace', {
        expected: 'current'
      });
    });

    it('does not adopt a revocation that failed for want of its fee as the activation: it asks', async () => {
      mockTable = [
        revokeRow('tx-revoke-shortfall', {
          status: ITransactionStatus.Failed,
          completedAt: 150,
          error: 'assertion failed with error code: 644413868907058392'
        })
      ];

      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
      expect(mockUseTransactionRow).not.toHaveBeenCalledWith('tx-revoke-shortfall');
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('does not adopt a fee shortfall restored from a backup: it asks this device for its role', async () => {
      mockTable = [{ ...shortfallRow(), restoredFromBackup: true, extraInputs: { mode: 'replace' } }];

      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
      expect(mockUseTransactionRow).not.toHaveBeenCalledWith('tx-shortfall');
      expect(screen.queryByTestId('hot-key-rotation-funding')).not.toBeInTheDocument();
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('does not resume the role of a rotation restored from a backup: it asks', async () => {
      mockTable = [
        rotationRow('tx-restored', {
          status: ITransactionStatus.Failed,
          error: 'guardian unreachable',
          restoredFromBackup: true,
          extraInputs: { mode: 'replace' }
        })
      ];

      render(<HotKeyRotationGate />);

      expect(await screen.findByTestId('choose-device-role')).toBeInTheDocument();
      expect(mockInitiate).not.toHaveBeenCalled();
    });
  });

  it('swallows mobile back from the overlay tier while it blocks', async () => {
    render(<HotKeyRotationGate />);

    expect(useMobileBackHandler).toHaveBeenCalledWith(expect.any(Function), [], { overlay: true });
    const [handler] = jest.mocked(useMobileBackHandler).mock.calls[0]!;
    expect(handler()).toBe(true);
    await screen.findByTestId('choose-device-role');
  });

  it('adopts an existing pending rotation row instead of initiating a new one', async () => {
    mockTable = [rotationRow('tx-existing')];

    render(<HotKeyRotationGate />);

    await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-existing'));
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  it('requeues orphaned in-progress rows before adopting when no generation loop is running', async () => {
    mockTable = [
      rotationRow('tx-orphan', {
        status: ITransactionStatus.GeneratingTransaction,
        processingStartedAt: 5,
        attemptId: 'a1',
        stage: 'proving',
        stageTimestamps: { syncing: 100, proving: 200 },
        failureDiagnostics: {
          authPreparation: 'failed',
          authLayout: 'unavailable',
          commitmentMatch: 'unavailable'
        }
      })
    ];

    render(<HotKeyRotationGate />);

    await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-orphan'));
    expect(mockTable[0]).toMatchObject({
      status: ITransactionStatus.Queued,
      processingStartedAt: undefined,
      attemptId: undefined,
      stage: undefined,
      stageTimestamps: undefined
    });
    expect(mockTable[0]).not.toHaveProperty('failureDiagnostics');
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  it('does not requeue in-progress rows while another surface holds the loop lock', async () => {
    loopLockHeld = true;
    mockTable = [rotationRow('tx-live', { status: ITransactionStatus.GeneratingTransaction })];

    render(<HotKeyRotationGate />);

    await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-live'));
    expect(mockTable[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
    expect(mockInitiate).not.toHaveBeenCalled();
  });

  it('withholds stale failed-rotation Retry until the tracked row read recovers', async () => {
    let readFailed = false;
    const row = {
      id: 'tx-new',
      status: ITransactionStatus.Failed,
      type: 'replace-hot-key',
      error: 'guardian unreachable'
    };
    mockUseTransactionRow.mockImplementation(() => ({ row, loaded: true, readFailed }));
    mockTable = [rotationRow('tx-new', { status: ITransactionStatus.Failed, error: 'guardian unreachable' })];

    const view = render(<HotKeyRotationGate />);
    await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('hot-key-rotation-retry')).toBeInTheDocument();

    readFailed = true;
    view.rerender(<HotKeyRotationGate />);
    expect(screen.getByText('historyDetailsLoadError')).toBeInTheDocument();
    expect(screen.queryByTestId('hot-key-rotation-retry')).not.toBeInTheDocument();
    expect(mockInitiate).toHaveBeenCalledTimes(1);

    readFailed = false;
    view.rerender(<HotKeyRotationGate />);
    expect(screen.getByTestId('hot-key-rotation-retry')).toBeInTheDocument();
    expect(mockInitiate).toHaveBeenCalledTimes(1);
  });

  it('puts an unclassified failure behind a short message and retries with a fresh transaction', async () => {
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key', error: 'guardian unreachable' },
      loaded: true
    });
    mockTable = [rotationRow('tx-new', { status: ITransactionStatus.Failed, error: 'guardian unreachable' })];

    render(<HotKeyRotationGate />);
    await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));

    expect(screen.getByText('hotKeyRotationFailedTitle')).toBeInTheDocument();
    expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('hotKeyRotationFailedGeneric');
    expect(screen.queryByText('guardian unreachable')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('showFullError'));
    expect(screen.getByText('guardian unreachable')).toBeInTheDocument();

    // Failed rows are terminal: Retry enqueues a new transaction instead of adopting it.
    fireEvent.click(screen.getByText('hotKeyRotationRetry'));
    await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(2));
  });

  // #1648: a rotation that keeps failing (recovered from a Guardian the account had left) had no exit but a reinstall.
  it('offers Start over on a failed rotation, which wipes the wallet back to onboarding once confirmed', async () => {
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key', error: 'guardian unreachable' },
      loaded: true
    });
    mockTable = [rotationRow('tx-new', { status: ITransactionStatus.Failed, error: 'guardian unreachable' })];

    render(<HotKeyRotationGate />);
    await waitFor(() => expect(screen.getByTestId('hot-key-rotation-start-over')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('hot-key-rotation-start-over'));

    await waitFor(() => expect(mockResetWalletAndReload).toHaveBeenCalledTimes(1));
    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'hotKeyRotationStartOverTitle', destructive: true })
    );
    // No rotation was queued by the exit.
    expect(mockInitiate).toHaveBeenCalledTimes(1);
  });

  describe('the saved everyday key pair as the other way out of a failed rotation', () => {
    const failRotation = () =>
      mockUseTransactionRow.mockReturnValue({
        row: {
          id: 'tx-new',
          status: ITransactionStatus.Failed,
          type: 'replace-hot-key',
          error: 'guardian unreachable'
        },
        loaded: true
      });

    it('hands the pair to the store for the gated account', async () => {
      const importHotKeyPair = jest.fn().mockResolvedValue(undefined);
      storeState = { currentAccount: flaggedAccount, importHotKeyPair };
      failRotation();

      render(<HotKeyRotationGate />);
      await chooseRole();
      await waitFor(() => expect(screen.getByTestId('hot-key-rotation-use-key-pair')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('hot-key-rotation-use-key-pair'));
      fireEvent.click(screen.getByTestId('import-hot-key-screen'));

      await waitFor(() => expect(importHotKeyPair).toHaveBeenCalledWith('account-1', 'hot:evm'));
      expect(mockResetWalletAndReload).not.toHaveBeenCalled();
    });

    it('shows why the pair was refused and stays on the form', async () => {
      const importHotKeyPair = jest.fn().mockRejectedValue(new Error('importHotKeyNotActive'));
      storeState = { currentAccount: flaggedAccount, importHotKeyPair };
      failRotation();
      jest.spyOn(console, 'error').mockImplementation(() => {});

      render(<HotKeyRotationGate />);
      await chooseRole();
      await waitFor(() => expect(screen.getByTestId('hot-key-rotation-use-key-pair')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('hot-key-rotation-use-key-pair'));
      fireEvent.click(screen.getByTestId('import-hot-key-screen'));

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-import-error')).toHaveTextContent('importHotKeyNotActive')
      );
      expect(screen.getByTestId('import-hot-key-screen')).toHaveAttribute('data-submitting', 'false');
    });

    it('is offered while the account cannot fund a rotation, and hands the pair to the store', async () => {
      const importHotKeyPair = jest.fn().mockResolvedValue(undefined);
      storeState = { currentAccount: flaggedAccount, importHotKeyPair };
      trackShortfall();
      mockBalances = [nativeBalance(0)];

      render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      fireEvent.click(screen.getByTestId('hot-key-rotation-use-key-pair'));
      fireEvent.click(screen.getByTestId('import-hot-key-screen'));

      await waitFor(() => expect(importHotKeyPair).toHaveBeenCalledWith('account-1', 'hot:evm'));
      expect(screen.queryByTestId('hot-key-rotation-funding')).not.toBeInTheDocument();
    });

    it('is withheld while the failed rotation may still land', async () => {
      storeState = { currentAccount: flaggedAccount, importHotKeyPair: jest.fn() };
      mockUseTransactionRow.mockReturnValue({
        row: {
          id: 'tx-new',
          status: ITransactionStatus.Failed,
          type: 'replace-hot-key',
          error: 'guardian unreachable',
          mayHaveSubmitted: true
        },
        loaded: true
      });

      render(<HotKeyRotationGate />);
      await chooseRole();

      await screen.findByTestId('hot-key-rotation-failed');
      expect(screen.queryByTestId('hot-key-rotation-use-key-pair')).not.toBeInTheDocument();
    });

    it('is refused while another rotation is live, so none lands behind it', async () => {
      const importHotKeyPair = jest.fn().mockResolvedValue(undefined);
      storeState = { currentAccount: flaggedAccount, importHotKeyPair };
      mockTable = [rotationRow('tx-other-surface', { status: ITransactionStatus.GeneratingTransaction })];
      failRotation();
      jest.spyOn(console, 'error').mockImplementation(() => {});

      render(<HotKeyRotationGate />);
      await waitFor(() => expect(screen.getByTestId('hot-key-rotation-use-key-pair')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('hot-key-rotation-use-key-pair'));
      fireEvent.click(screen.getByTestId('import-hot-key-screen'));

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-import-error')).toHaveTextContent('hotKeyRotationImportBusy')
      );
      expect(importHotKeyPair).not.toHaveBeenCalled();
    });

    it('goes back to the failure panel', async () => {
      storeState = { currentAccount: flaggedAccount, importHotKeyPair: jest.fn() };
      failRotation();

      render(<HotKeyRotationGate />);
      await chooseRole();
      await waitFor(() => expect(screen.getByTestId('hot-key-rotation-use-key-pair')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('hot-key-rotation-use-key-pair'));
      fireEvent.click(screen.getByText('back'));

      expect(screen.getByTestId('hot-key-rotation-failed')).toBeInTheDocument();
    });
  });

  it('keeps the wallet when Start over is not confirmed', async () => {
    mockConfirm.mockResolvedValueOnce(false);
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key' },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();
    await waitFor(() => expect(screen.getByTestId('hot-key-rotation-start-over')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('hot-key-rotation-start-over'));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
    expect(mockResetWalletAndReload).not.toHaveBeenCalled();
    expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
  });

  it('reports a wipe that did not finish instead of failing silently', async () => {
    mockResetWalletAndReload.mockImplementationOnce(async onWipeError => {
      await onWipeError(new Error('storage locked'));
    });
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key' },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();
    await waitFor(() => expect(screen.getByTestId('hot-key-rotation-start-over')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('hot-key-rotation-start-over'));

    await waitFor(() =>
      expect(mockAlert).toHaveBeenCalledWith(expect.objectContaining({ children: 'resetDidNotFinish' }))
    );
  });

  it('falls back to a generic failure message, with no details, when the row has no error text', async () => {
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key' },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();

    await waitFor(() => expect(screen.getByText('hotKeyRotationFailedGeneric')).toBeInTheDocument());
    expect(screen.queryByText('showFullError')).not.toBeInTheDocument();
  });

  it('says a rotation that may have reached the network is not confirmed', async () => {
    const raw = 'Error: Error during Guardian transaction submission or execution: request timeout';
    mockUseTransactionRow.mockReturnValue({
      row: {
        id: 'tx-new',
        status: ITransactionStatus.Failed,
        type: 'replace-hot-key',
        error: raw,
        mayHaveSubmitted: true
      },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();

    await screen.findByTestId('hot-key-rotation-failed');
    expect(screen.getByText('hotKeyRotationUnconfirmedTitle')).toBeInTheDocument();
    expect(screen.queryByText('hotKeyRotationFailedTitle')).not.toBeInTheDocument();
    expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('hotKeyRotationUnconfirmedBody');
    expect(screen.queryByText(raw)).not.toBeInTheDocument();
  });

  it('shows classified copy as the message and keeps its raw error for details', async () => {
    mockUseTransactionRow.mockReturnValue({
      row: {
        id: 'tx-new',
        status: ITransactionStatus.Failed,
        type: 'replace-hot-key',
        error: 'Local proving failed. Please try again.',
        rawError: 'RuntimeError: unreachable'
      },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();

    await screen.findByTestId('hot-key-rotation-failed');
    expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent(
      'Local proving failed. Please try again.'
    );
    fireEvent.click(screen.getByText('showFullError'));
    expect(screen.getByText('RuntimeError: unreachable')).toBeInTheDocument();
  });

  it('puts a failed enqueue behind the generic message, with its error behind Show full error', async () => {
    mockInitiate.mockRejectedValue(new Error('enqueue failed'));

    render(<HotKeyRotationGate />);
    await chooseRole();

    await screen.findByTestId('hot-key-rotation-failed');
    expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('hotKeyRotationFailedGeneric');
    expect(screen.queryByText('enqueue failed')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('showFullError'));
    expect(screen.getByText('enqueue failed')).toBeInTheDocument();
  });

  it('keeps the message and its column inside the screen width', async () => {
    mockUseTransactionRow.mockReturnValue({
      row: { id: 'tx-new', status: ITransactionStatus.Failed, type: 'replace-hot-key' },
      loaded: true
    });

    render(<HotKeyRotationGate />);
    await chooseRole();

    await screen.findByTestId('hot-key-rotation-failed');
    // A fit-content column sizes to its widest unbreakable token; `w-full` pins it to the overlay.
    expect(screen.getByTestId('hot-key-rotation-failed')).toHaveClass('w-full');
    expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveClass('w-full', 'wrap-anywhere');
  });

  it('blurs the wallet behind it with plain filter values, prefixed and not', async () => {
    render(<HotKeyRotationGate />);

    const gate = screen.getByTestId('hot-key-rotation-gate');
    expect(gate).toHaveClass(
      '[backdrop-filter:blur(24px)_saturate(1.5)]',
      '[-webkit-backdrop-filter:blur(24px)_saturate(1.5)]'
    );
    expect(gate).not.toHaveClass('backdrop-blur-xl');
    expect(gate).not.toHaveClass('backdrop-saturate-150');
    await screen.findByTestId('choose-device-role');
  });

  it('disappears once the rotation flag clears', async () => {
    const { container, rerender } = render(<HotKeyRotationGate />);
    await chooseRole();
    await waitFor(() => expect(mockInitiate).toHaveBeenCalled());

    storeState = { currentAccount: { publicKey: 'account-1', requiresHotKeyRotation: false } };
    rerender(<HotKeyRotationGate />);

    expect(container).toBeEmptyDOMElement();
  });

  describe('serialized with the funding claim (#805)', () => {
    it('defers the rotation on mount while the gate funding claim is live', async () => {
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalled());
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(mockInitiate).not.toHaveBeenCalled();
      expect(mockUseTransactionRow).not.toHaveBeenCalledWith('tx-shortfall');
      expect(screen.queryByTestId('hot-key-rotation-failed')).not.toBeInTheDocument();
    });

    it('defers a Retry while the funding claim is live', async () => {
      mockUseTransactionRow.mockReturnValue({
        row: { id: 'tx-new', status: ITransactionStatus.Failed, error: 'guardian unreachable' },
        loaded: true
      });
      render(<HotKeyRotationGate />);
      await chooseRole();
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));

      mockTable = [fundingRow('claim-1')];
      fireEvent.click(screen.getByText('hotKeyRotationRetry'));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('adopts the prior shortfall on mount when no claim completed after it', async () => {
      mockTable = [
        fundingRow('claim-old', { status: ITransactionStatus.Completed, initiatedAt: 20, completedAt: 50 }),
        shortfallRow()
      ];

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-shortfall'));
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('queues a fresh rotation on Retry instead of adopting the shortfall again', async () => {
      trackShortfall();
      render(<HotKeyRotationGate />);
      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-shortfall'));

      fireEvent.click(screen.getByTestId('hot-key-rotation-retry'));

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    });

    it('queues a fresh rotation on mount once a claim completed after the shortfall', async () => {
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Completed, completedAt: 300 })];

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-new');
    });

    it('does not adopt a rotation that failed for another reason, or only the older of two', async () => {
      mockTable = [
        shortfallRow(),
        rotationRow('tx-later', { status: ITransactionStatus.Failed, initiatedAt: 160, error: 'guardian unreachable' })
      ];

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockUseTransactionRow).not.toHaveBeenCalledWith('tx-shortfall');
    });

    it('requeues an orphaned funding claim on mount and wakes the worker to run it', async () => {
      mockPlatform.isExtension = true;
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', {
          status: ITransactionStatus.GeneratingTransaction,
          processingStartedAt: 5,
          requeueStreak: { arm: 'guardian-unreachable', count: 2 },
          stage: 'proving',
          stageTimestamps: { syncing: 100, proving: 200 },
          failureDiagnostics: {
            authPreparation: 'failed',
            authLayout: 'unavailable',
            commitmentMatch: 'unavailable'
          }
        })
      ];

      render(<HotKeyRotationGate />);

      // An orphan reset is not a requeue down a guardian arm, so the claim's backoff starts over (#1223).
      await waitFor(() =>
        expect(mockTable[1]).toMatchObject({
          status: ITransactionStatus.Queued,
          processingStartedAt: undefined,
          requeueStreak: undefined,
          stage: undefined,
          stageTimestamps: undefined
        })
      );
      expect(mockTable[1]).not.toHaveProperty('failureDiagnostics');
      await waitFor(() => expect(mockRequestSW).toHaveBeenCalled());
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('adopts the live rotation when Check again is tapped while it activates', async () => {
      mockBalances = [nativeBalance(0)];
      mockTable = [rotationRow('tx-live')];
      render(<HotKeyRotationGate />);
      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-live'));
      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'activating')
      );

      fireEvent.click(screen.getByTestId('hot-key-rotation-retry'));
      await publishTable();

      expect(mockInitiate).not.toHaveBeenCalled();
      expect(mockUseTransactionRow).toHaveBeenLastCalledWith('tx-live');
    });

    it('queues one rotation when two surfaces see the same claim complete', async () => {
      trackShortfall();
      mockInitiate.mockImplementation(async () => {
        mockTable = [...mockTable, rotationRow('tx-new', { initiatedAt: 400 })];
        return 'tx-new';
      });
      render(<HotKeyRotationGate />);
      render(<HotKeyRotationGate />);
      await waitFor(() => expect(screen.getAllByTestId('hot-key-rotation-funding')).toHaveLength(2));

      mockTable = [shortfallRow(), fundingRow('claim-1')];
      await publishTable();
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Completed, completedAt: 300 })];
      await publishTable();
      await publishTable();

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });
  });

  describe('the funding state (#805)', () => {
    it('fee identity: rotation funding selects actual native notes despite a legacy display override', async () => {
      mockLegacyFeeIdentity = 'legacy-B';
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = {
        data: [nativeNote('actual-note'), nativeNote('legacy-note', { faucetId: 'legacy-B' })],
        isFallback: false
      };
      render(<HotKeyRotationGate />);
      await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockEnqueue).toHaveBeenCalled());
      expect(mockEnqueue.mock.calls[0]?.[1]).toEqual([expect.objectContaining({ id: 'actual-note' })]);
    });

    it('shows the address and its copy action for a rotation that fell short of its fee', async () => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];

      render(<HotKeyRotationGate />);

      const panel = await screen.findByTestId('hot-key-rotation-funding');
      expect(panel).toHaveAttribute('data-funding-reason', 'rotation-shortfall');
      expect(screen.getByTestId('hot-key-rotation-funding-address')).toHaveTextContent('account-1');
      expect(screen.getByTestId('hot-key-rotation-funding-copy')).toHaveAttribute('data-copy-text', 'account-1');
      expect(screen.getByText('hotKeyRotationFundingMinimum:0.6')).toBeInTheDocument();
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'waiting');
      expect(screen.queryByTestId('hot-key-rotation-failed')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hot-key-rotation-funding-note-scan')).not.toBeInTheDocument();
    });

    // Transfers sent before the recovery reach the list only through the pending-note scan, so the panel says it runs.
    it('shows the pending-note scan while it runs for a recovered account', async () => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      storeState = { currentAccount: { ...flaggedAccount, guardianNoteRecoveryPending: true } };
      mockNoteRecoveryProgress = { accountId: 'account-1', step: 'public', syncedToBlock: 1200, latestBlock: 34000 };

      try {
        render(<HotKeyRotationGate />);

        await screen.findByTestId('hot-key-rotation-funding');
        expect(screen.getByTestId('hot-key-rotation-funding-note-scan').textContent).toContain(
          'guardianNoteRecoveryPublicStep'
        );
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'waiting');
      } finally {
        mockNoteRecoveryProgress = null;
      }
    });

    it('hides the scan line once only history is left', async () => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      storeState = { currentAccount: { ...flaggedAccount, guardianNoteRecoveryPending: true } };
      mockNoteRecoveryProgress = { accountId: 'account-1', step: 'history', sourcesClean: true };

      try {
        render(<HotKeyRotationGate />);

        await screen.findByTestId('hot-key-rotation-funding');
        expect(screen.queryByTestId('hot-key-rotation-funding-note-scan')).not.toBeInTheDocument();
      } finally {
        mockNoteRecoveryProgress = null;
      }
    });

    it('shows the panel for a balance below one fee while the first rotation runs', async () => {
      mockBalances = [nativeBalance(0)];
      mockTable = [rotationRow('tx-new')];

      render(<HotKeyRotationGate />);

      const panel = await screen.findByTestId('hot-key-rotation-funding');
      expect(panel).toHaveAttribute('data-funding-reason', 'below-base-fee');
      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'activating')
      );
      expect(screen.queryByText(/hotKeyRotationFundingMinimum/)).toBeInTheDocument();
    });

    it('leaves the minimum out while the fee is unknown', async () => {
      mockBaseFee = null;
      trackShortfall();

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-funding');
      expect(screen.queryByText(/hotKeyRotationFundingMinimum/)).not.toBeInTheDocument();
    });

    it('queues no funding claim while the fee is unknown, and does not call the notes too small', async () => {
      mockBaseFee = 10000;
      mockFloorFee = null;
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1', { amount: '1000000000' })], isFallback: false };

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-funding');
      await publishTable();
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'waiting');
    });

    it('claims only the native notes, as the gate claim, with auto-consume off', async () => {
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1'), nativeNote('n2', { faucetId: 'other-faucet' })], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1));
      expect(mockEnqueue).toHaveBeenCalledWith('account-1', [nativeNote('n1')], {
        delegate: false,
        verificationBaseFee: 10000,
        canSign: expect.any(Function)
      });
    });

    it('splits a backlog into claims of at most MAX_NOTES_PER_UNATTENDED_CLAIM notes (#1644)', async () => {
      trackShortfall();
      mockClaimable = {
        data: Array.from({ length: 10 }, (_unused, index) => nativeNote(`n${String(index).padStart(2, '0')}`)),
        isFallback: false
      };

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(2));
      expect(mockEnqueue.mock.calls.map(call => (call[1] as ConsumableNote[]).length)).toEqual([8, 2]);
    });

    it('writes no claim and asks nothing of the service worker when the lock lands before the claim is written', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockPlatform.isExtension = true;
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const written: string[][] = [];
      // The claim queue's contract, pinned on real rows in initiate.batch-isolation.test.ts: the lock lands while the
      // enqueue looks for a live rotation, and a guard that answers no at the write refuses it.
      mockEnqueue.mockImplementation(async (...args: unknown[]) => {
        mockWalletReady = false;
        const { canSign } = args[2] as { canSign?: unknown };
        if (typeof canSign === 'function' && !canSign()) throw new Error('Claim not queued');
        written.push((args[1] as ConsumableNote[]).map(n => n.id));
        return 'claim-tx';
      });

      render(<HotKeyRotationGate />);

      // The tick's failure arm, which is the one that asks nothing of the service worker.
      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith('[HotKeyRotationGate] funding claim enqueue failed:', expect.any(Error))
      );
      expect(written).toEqual([]);
      warn.mockRestore();
    });

    it('kicks the service worker after queueing the claim on the extension', async () => {
      mockPlatform.isExtension = true;
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1));
      // After the claim, not only after the mount adopted the shortfall.
      await waitFor(() =>
        expect(Math.max(...mockRequestSW.mock.invocationCallOrder)).toBeGreaterThan(
          mockEnqueue.mock.invocationCallOrder[0] ?? Infinity
        )
      );
      expect(mockLoop).not.toHaveBeenCalled();
    });

    it('keeps the panel up and logs it when queueing the claim fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      trackShortfall();
      mockEnqueue.mockRejectedValue(new Error('native asset is not known yet'));
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith('[HotKeyRotationGate] funding claim enqueue failed:', expect.any(Error))
      );
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'waiting');
      warn.mockRestore();
    });

    it('claims nothing while a rotation row is live', async () => {
      mockBalances = [nativeBalance(0)];
      mockTable = [rotationRow('tx-new')];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-funding');
      await publishTable();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('claims nothing from the cached list', async () => {
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1')], isFallback: true };

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-funding');
      await publishTable();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('retries the rotation exactly once when its funding claim completes', async () => {
      trackShortfall();
      render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      expect(mockInitiate).not.toHaveBeenCalled();

      mockTable = [shortfallRow(), fundingRow('claim-1')];
      await publishTable();
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claiming');
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Completed, completedAt: 300 })];
      await publishTable();
      await publishTable();

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('does not queue a second rotation when a claim completes while a rotation is live', async () => {
      mockTable = [rotationRow('tx-live'), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenCalledWith('tx-live'));

      mockTable = [rotationRow('tx-live'), fundingRow('claim-1', { status: ITransactionStatus.Completed })];
      await publishTable();

      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('claims nothing more while its own claim is live', async () => {
      mockTable = [shortfallRow(), fundingRow('claim-1', { noteIds: ['n1'] })];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-funding');
      await publishTable();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('does not retry again when the note its completed claim consumed leaves the list late', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      mockTable = [shortfallRow(), fundingRow('claim-1', { noteIds: ['n1'] })];
      await publishTable();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { noteIds: ['n1'], status: ITransactionStatus.Completed, completedAt: 300 })
      ];
      await publishTable();
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      // That retry fell short too: the note paid for its claim and little more.
      mockTable = [
        ...mockTable,
        rotationRow('tx-new', {
          status: ITransactionStatus.Failed,
          initiatedAt: 400,
          error: 'assertion failed with error code: 644413868907058392'
        })
      ];
      await publishTable();

      mockClaimable = { data: [], isFallback: false };
      rerender(<HotKeyRotationGate />);
      await publishTable();

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('does not retry for a claim that had already completed when the gate mounted', async () => {
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Completed, completedAt: 300 })];

      render(<HotKeyRotationGate />);
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      await publishTable();

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('retries once when a watched native note leaves the list with no claim carrying it', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockClaimable = { data: [nativeNote('n1'), nativeNote('n2')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockClaimable = { data: [], isFallback: false };
      rerender(<HotKeyRotationGate />);
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      mockClaimable = { data: [], isFallback: false };
      rerender(<HotKeyRotationGate />);
      await publishTable();

      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('retries when a note whose claim failed leaves the list: another device claimed it', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Failed, noteIds: ['n1'] })];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockClaimable = { data: [], isFallback: false };
      rerender(<HotKeyRotationGate />);

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    });

    it('does not read a fall back to the cached list as notes leaving it', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockClaimable = { data: [], isFallback: true };
      rerender(<HotKeyRotationGate />);
      await publishTable();

      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('keeps watching its notes through a moment the native faucet id is unknown', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockFaucetId = null;
      rerender(<HotKeyRotationGate />);
      await publishTable();
      expect(mockInitiate).not.toHaveBeenCalled();

      // The id is back and the note is gone: it left the list while the id was unknown.
      mockFaucetId = 'native-faucet';
      mockClaimable = { data: [], isFallback: false };
      rerender(<HotKeyRotationGate />);
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    });

    it('does not read a change of native faucet id as its notes leaving the list', async () => {
      trackShortfall();
      mockEnqueue.mockResolvedValue(null);
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockFaucetId = 'other-faucet';
      rerender(<HotKeyRotationGate />);
      await publishTable();

      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('keeps the tracked shortfall when a retry defers behind a live claim', async () => {
      trackShortfall();
      mockClaimable = { data: [nativeNote('n1'), nativeNote('n2')], isFallback: false };
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      mockTable = [shortfallRow(), fundingRow('claim-2', { noteIds: ['n2'] })];
      await publishTable();

      mockClaimable = { data: [nativeNote('n2', { isBeingClaimed: true })], isFallback: false };
      rerender(<HotKeyRotationGate />);
      await publishTable();

      expect(mockInitiate).not.toHaveBeenCalled();
      expect(screen.getByTestId('hot-key-rotation-funding')).toHaveAttribute(
        'data-funding-reason',
        'rotation-shortfall'
      );
    });

    it('shows a failed claim with its reason, and Try again bypasses the backoff', async () => {
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed, error: 'guardian unreachable', noteIds: ['n1'] })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed')
      );
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText('guardian unreachable')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('hot-key-rotation-funding-claim-retry'));
      await waitFor(() =>
        expect(mockEnqueue).toHaveBeenLastCalledWith('account-1', [nativeNote('n1')], {
          delegate: false,
          manualRetry: true,
          verificationBaseFee: 10000
        })
      );
    });

    it('keeps a long claim error inside the screen width', async () => {
      const error = '0x' + 'ab'.repeat(64);
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed, error, noteIds: ['n1'] })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed')
      );
      expect(screen.queryByText(error)).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText(error)).toHaveClass('w-full', 'wrap-anywhere');
    });

    it('shows a classified claim failure with its raw error behind Show full error', async () => {
      const raw = 'RuntimeError: unreachable';
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', {
          status: ITransactionStatus.Failed,
          error: 'Local proving failed. Please try again.',
          rawError: raw,
          noteIds: ['n1']
        })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed')
      );
      expect(screen.getByText('Local proving failed. Please try again.')).toBeInTheDocument();
      expect(screen.queryByText(raw)).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText(raw)).toBeInTheDocument();
    });

    it('keeps the generic status for an unclassified claim failure, with its raw error behind Show full error', async () => {
      const raw = 'RuntimeError: unreachable';
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed, error: raw, noteIds: ['n1'] })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed')
      );
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveTextContent(
        'hotKeyRotationFundingClaimFailed'
      );
      expect(screen.queryByText(raw)).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText(raw)).toBeInTheDocument();
    });

    it('shows a claim the wallet failed with its own reason inline, with no Show full error', async () => {
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed, error: INVALID_NOTE_ERROR, noteIds: ['n1'] })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed')
      );
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveTextContent(
        'hotKeyRotationFundingClaimFailed'
      );
      expect(screen.getByText(INVALID_NOTE_ERROR)).toBeInTheDocument();
      expect(screen.queryByText('showFullError')).not.toBeInTheDocument();
    });

    it.each([
      ['may have submitted', { error: 'RuntimeError: request timeout', mayHaveSubmitted: true }],
      ['was reaped as stuck', { error: TRANSACTION_STUCK_ERROR }],
      ['was interrupted when the browser closed', { error: TRANSACTION_INTERRUPTED_ON_STARTUP }],
      ['was interrupted by the node check', { error: TRANSACTION_INTERRUPTED_ERROR }]
    ])('says a claim that %s could not be confirmed, and keeps Try again', async (_label, failure) => {
      trackShortfall();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed, noteIds: ['n1'], ...failure })
      ];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };

      render(<HotKeyRotationGate />);

      await waitFor(() =>
        expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveTextContent(
          'hotKeyRotationFundingClaimUnconfirmed'
        )
      );
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claim-failed');
      expect(screen.getByTestId('hot-key-rotation-funding-claim-retry')).toBeInTheDocument();
    });

    it('gives Try again and Check again a light haptic', async () => {
      trackShortfall();
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Failed, noteIds: ['n1'] })];
      mockClaimable = { data: [nativeNote('n1')], isFallback: false };
      render(<HotKeyRotationGate />);
      const tryAgain = await screen.findByTestId('hot-key-rotation-funding-claim-retry');

      fireEvent.click(tryAgain);
      expect(hapticLight).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId('hot-key-rotation-retry'));
      expect(hapticLight).toHaveBeenCalledTimes(2);
      await publishTable();
    });

    it('never shows the panel on a chain that charges nothing', async () => {
      mockBaseFee = 0;
      trackShortfall();

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-failed');
      expect(screen.queryByTestId('hot-key-rotation-funding')).not.toBeInTheDocument();
    });

    it('runs the rotation it deferred once the claim fails with the fee covered', async () => {
      mockBalances = [nativeBalance(1)];
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      expect(mockInitiate).not.toHaveBeenCalled();

      // The cold-start sweep fails the orphaned claim the gate deferred behind.
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Failed })];
      await publishTable();

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockUseTransactionRow).toHaveBeenLastCalledWith('tx-new');
      // It runs and lands before the flag clears: still the one rotation.
      mockTable = [...mockTable, rotationRow('tx-new', { initiatedAt: 400 })];
      await publishTable();
      mockTable = [
        shortfallRow(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed }),
        rotationRow('tx-new', { status: ITransactionStatus.Completed, initiatedAt: 400 })
      ];
      await publishTable();
      expect(mockInitiate).toHaveBeenCalledTimes(1);
    });

    it('waits on a rotation another surface queued while it deferred', async () => {
      mockBalances = [nativeBalance(1)];
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      const claimed = () => fundingRow('claim-1', { status: ITransactionStatus.Completed, completedAt: 300 });
      mockTable = [shortfallRow(), claimed(), rotationRow('tx-other', { initiatedAt: 400 })];
      await publishTable();
      expect(mockInitiate).not.toHaveBeenCalled();

      mockTable = [
        shortfallRow(),
        claimed(),
        rotationRow('tx-other', { status: ITransactionStatus.Failed, initiatedAt: 400, error: 'guardian unreachable' })
      ];
      await publishTable();
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    });

    // The rotation the claim funds: a failed one, whose role the deferred rotation resumes.
    const earlierRotation = () =>
      rotationRow('tx-earlier', {
        status: ITransactionStatus.Failed,
        initiatedAt: 50,
        error: 'guardian unreachable',
        extraInputs: { mode: 'add' }
      });

    it('waits for its claim on a chain that charges nothing, then runs the rotation', async () => {
      mockBaseFee = 0;
      mockTable = [earlierRotation(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await publishTable();
      await publishTable();
      // One try, the mount's: while the claim is live the lock would only defer another.
      expect(lockRequests.filter(name => name === 'hot-key-rotation:account-1')).toHaveLength(1);
      expect(mockInitiate).not.toHaveBeenCalled();

      mockTable = [earlierRotation(), fundingRow('claim-1', { status: ITransactionStatus.Failed })];
      await publishTable();

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockInitiate).toHaveBeenCalledWith('account-1', false, { name: 'zustand-provider' }, 'add', {
        expected: 'current'
      });
    });

    it('asks the device role once a deferral ends with no rotation whose role it can resume', async () => {
      mockBaseFee = 0;
      mockTable = [fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await publishTable();
      expect(screen.queryByTestId('choose-device-role')).not.toBeInTheDocument();

      mockTable = [fundingRow('claim-1', { status: ITransactionStatus.Failed })];
      await publishTable();

      await chooseRole('device-role-main');
      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
      expect(mockInitiate).toHaveBeenCalledWith('account-1', false, { name: 'zustand-provider' }, 'replace', {
        expected: 'current'
      });
    });

    it('tries again on the next rows read after a deferral that read newer rows', async () => {
      mockBalances = [nativeBalance(0)];
      mockTable = [earlierRotation(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      const { rerender } = render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');
      mockTable = [earlierRotation(), fundingRow('claim-1', { status: ITransactionStatus.Failed })];
      await publishTable();

      // Another surface queues a claim this gate has not read yet, and the fee is now covered.
      mockTable = [...mockTable, fundingRow('claim-2', { initiatedAt: 300 })];
      mockBalances = [nativeBalance(1)];
      rerender(<HotKeyRotationGate />);
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(lockRequests.filter(name => name === 'hot-key-rotation:account-1')).toHaveLength(2);
      expect(mockInitiate).not.toHaveBeenCalled();

      mockTable = [
        earlierRotation(),
        fundingRow('claim-1', { status: ITransactionStatus.Failed }),
        fundingRow('claim-2', { status: ITransactionStatus.Failed, initiatedAt: 300 })
      ];
      await publishTable();

      await waitFor(() => expect(mockInitiate).toHaveBeenCalledTimes(1));
    });

    it('adopts the prior shortfall, not a fresh rotation, when its claim ends before balances load', async () => {
      mockBalancesLoading = true;
      trackShortfall();
      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.GeneratingTransaction })];
      render(<HotKeyRotationGate />);
      await screen.findByTestId('hot-key-rotation-funding');

      mockTable = [shortfallRow(), fundingRow('claim-1', { status: ITransactionStatus.Failed })];
      await publishTable();

      await waitFor(() => expect(mockUseTransactionRow).toHaveBeenLastCalledWith('tx-shortfall'));
      expect(screen.getByTestId('hot-key-rotation-funding')).toHaveAttribute(
        'data-funding-reason',
        'rotation-shortfall'
      );
      expect(mockInitiate).not.toHaveBeenCalled();
    });

    it('shows the classified shortfall, not the raw kernel line, on a chain that charges nothing', async () => {
      mockBaseFee = 0;
      trackShortfall();

      render(<HotKeyRotationGate />);

      await screen.findByTestId('hot-key-rotation-failed');
      expect(screen.getByText(TRANSACTION_VAULT_SHORTFALL_ERROR)).toBeInTheDocument();
      expect(screen.queryByText(/assertion failed/)).not.toBeInTheDocument();
    });
  });

  describe('the onboarding-tab handoff screens (#1097)', () => {
    beforeEach(() => {
      mockAppEnv = { fullPage: true };
      mockHandoffAvailable = true;
    });

    it.each(['/finish-side-panel', '/help-improve-wallet'])(
      'renders nothing and starts no rotation on %s',
      async route => {
        mockLocation = { pathname: route };
        const { container } = render(<HotKeyRotationGate />);
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(container).toBeEmptyDOMElement();
        expect(mockInitiate).not.toHaveBeenCalled();
      }
    );

    it('renders the gate on a non-handoff full-page route', async () => {
      mockLocation = { pathname: '/' };
      render(<HotKeyRotationGate />);
      expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
      await screen.findByTestId('choose-device-role');
    });

    it('renders the gate on the consent screen when the side panel is unavailable', async () => {
      mockLocation = { pathname: '/help-improve-wallet' };
      mockHandoffAvailable = false;
      render(<HotKeyRotationGate />);
      expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
      await screen.findByTestId('choose-device-role');
    });

    it('renders the gate on the handoff screen inside the side-panel window itself', async () => {
      mockLocation = { pathname: '/finish-side-panel' };
      mockAppEnv = { fullPage: false };
      render(<HotKeyRotationGate />);
      expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
      await screen.findByTestId('choose-device-role');
    });

    // The mark is module-global, so each test releases its own after unmounting the gate, and no rotation starts
    // after the test.
    it("renders nothing and starts no rotation at '/' while the onboarding tab finishes, and gates once the mark is released", async () => {
      const mark = markOnboardingFinishing();
      try {
        mockLocation = { pathname: '/' };
        const { container } = render(<HotKeyRotationGate />);
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(container).toBeEmptyDOMElement();
        expect(mockInitiate).not.toHaveBeenCalled();

        act(() => mark.release());
        expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
        await screen.findByTestId('choose-device-role');
      } finally {
        cleanup();
        mark.release();
      }
    });

    it("gates once the finishing mark's budget runs out", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const mark = markOnboardingFinishing();
      try {
        mark.arm();
        mockLocation = { pathname: '/' };
        const { container } = render(<HotKeyRotationGate />);
        act(() => {
          jest.advanceTimersByTime(ONBOARDING_FINISH_BUDGET_MS - 1);
        });
        expect(container).toBeEmptyDOMElement();

        act(() => {
          jest.advanceTimersByTime(1);
        });
        expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
        await screen.findByTestId('choose-device-role');
      } finally {
        cleanup();
        mark.release();
        warn.mockRestore();
        jest.useRealTimers();
      }
    });

    it("renders the gate at '/' while the onboarding tab finishes without a side panel", async () => {
      const mark = markOnboardingFinishing();
      try {
        mockLocation = { pathname: '/' };
        mockHandoffAvailable = false;
        render(<HotKeyRotationGate />);
        expect(screen.getByTestId('hot-key-rotation-gate')).toBeInTheDocument();
        await screen.findByTestId('choose-device-role');
      } finally {
        cleanup();
        mark.release();
      }
    });
  });
  describe('user-visible watched rotation errors', () => {
    const settleTelemetry = () =>
      act(async () => {
        for (let tick = 0; tick < 50; tick++) {
          await Promise.resolve();
        }
      });
    const publishTelemetry = async () => {
      await act(async () => {
        mockLiveQueries.forEach(run => run());
      });
      await settleTelemetry();
    };
    beforeEach(() => {
      mockTelemetryCopy = true;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      mockBalances = [nativeBalance(1)];
      mockTable = [rotationRow('tx-new')];
      mockUseTransactionRow.mockImplementation((id: string) => ({
        row: mockTable.find(row => row.id === id),
        loaded: true
      }));
    });
    afterEach(() => {
      mockTelemetryCopy = false;
      jest.useRealTimers();
    });

    it('reports the actual fixed generic enqueue failure and never its disclosed cause', async () => {
      mockTable = [];
      mockInitiate.mockRejectedValueOnce(new Error('private enqueue amount 42'));
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      fireEvent.click(screen.getByTestId('device-role-add'));
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent(
        'Visible hotKeyRotationFailedGeneric'
      );
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText('private enqueue amount 42')).toBeInTheDocument();
      await expectErrorAfterDwell('hotKeyRotationFailedGeneric', 'status_screen');
    });

    it.each([
      [{}, 'Visible hotKeyRotationFailedGeneric', 'hotKeyRotationFailedGeneric'],
      [{ mayHaveSubmitted: true }, 'Visible hotKeyRotationUnconfirmedBody', 'hotKeyRotationUnconfirmedBody'],
      [
        { error: 'Private visible rotation reason', rawError: 'Private detailed cause' },
        'Private visible rotation reason',
        'raw_hot_key_rotation_failed'
      ]
    ])('reports only an observed live rotation failure, branch %#', async (failure, text, id) => {
      const view = render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.queryByTestId('hot-key-rotation-failed')).not.toBeInTheDocument();
      mockTable = [rotationRow('tx-new', { status: ITransactionStatus.Failed, ...failure })];
      await publishTelemetry();
      view.rerender(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent(text);
      await expectErrorAfterDwell(id, 'status_screen');
    });

    it.each([
      [{}, 'Visible hotKeyRotationFundingClaimFailed', 'hotKeyRotationFundingClaimFailed'],
      [
        { mayHaveSubmitted: true },
        'Visible hotKeyRotationFundingClaimUnconfirmed',
        'hotKeyRotationFundingClaimUnconfirmed'
      ],
      [
        { error: 'Private visible funding reason', rawError: 'Private funding details' },
        'Private visible funding reason',
        'raw_hot_key_rotation_funding_claim_failed'
      ]
    ])('reports only an observed live funding-claim failure, branch %#', async (failure, text, id) => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = { data: [nativeNote('note-1')], isFallback: false };
      mockTable = [shortfallRow(), fundingRow('claim-live')];
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claiming');
      mockTable = [shortfallRow(), fundingRow('claim-live', { status: ITransactionStatus.Failed, ...failure })];
      await publishTelemetry();
      expect(screen.getByText(text)).toBeInTheDocument();
      await expectErrorAfterDwell(id, 'status_screen');
    });

    it.each(['retry', 'unmount'])('cancels a short enqueue failure on %s', async control => {
      mockTable = [];
      mockInitiate.mockRejectedValueOnce(new Error('private enqueue details'));
      const view = render(<HotKeyRotationGate />);
      await settleTelemetry();
      fireEvent.click(screen.getByTestId('device-role-add'));
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent(
        'Visible hotKeyRotationFailedGeneric'
      );
      await act(async () => {
        jest.advanceTimersByTime(999);
      });
      if (control === 'retry') {
        fireEvent.click(screen.getByTestId('hot-key-rotation-retry'));
        await settleTelemetry();
      } else view.unmount();
      expect(screen.queryByTestId('hot-key-rotation-failed')).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it('keeps first-loaded and reopened failed rotation rows silent', async () => {
      mockTable = [
        rotationRow('tx-new', {
          status: ITransactionStatus.Failed,
          error: 'Stored rotation reason',
          rawError: 'Stored details'
        })
      ];
      const view = render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('Stored rotation reason');
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText('Stored details')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
      view.unmount();
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('Stored rotation reason');
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it('keeps spinner-to-first-loaded failed rows and a failed row/account switch silent', async () => {
      let observed: { row: TableRow | undefined; loaded: boolean } = { row: undefined, loaded: false };
      mockUseTransactionRow.mockImplementation(() => observed);
      const view = render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.queryByTestId('hot-key-rotation-failed')).not.toBeInTheDocument();
      observed = {
        row: rotationRow('tx-new', {
          status: ITransactionStatus.Failed,
          error: 'Stored first row',
          rawError: 'Stored first details'
        }),
        loaded: true
      };
      view.rerender(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('Stored first row');
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
      observed = {
        row: rotationRow('tx-other', {
          accountId: 'account-other',
          status: ITransactionStatus.Failed,
          error: 'Stored switched row',
          rawError: 'Stored switched details'
        }),
        loaded: true
      };
      storeState = { currentAccount: { publicKey: 'account-other', requiresHotKeyRotation: true } };
      view.rerender(<HotKeyRotationGate />);
      await settleTelemetry();
      // The other account has no rotation to adopt, so its overlay asks the role first.
      fireEvent.click(screen.getByTestId('device-role-add'));
      await settleTelemetry();
      expect(screen.getByTestId('hot-key-rotation-failed-message')).toHaveTextContent('Stored switched row');
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it('cancels a watched funding failure when its real retry becomes pending before dwell', async () => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = { data: [nativeNote('note-1')], isFallback: false };
      mockTable = [shortfallRow(), fundingRow('claim-live')];
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      mockTable = [shortfallRow(), fundingRow('claim-live', { status: ITransactionStatus.Failed })];
      await publishTelemetry();
      expect(screen.getByText('Visible hotKeyRotationFundingClaimFailed')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(999);
      });
      fireEvent.click(screen.getByTestId('hot-key-rotation-funding-claim-retry'));
      await settleTelemetry();
      mockTable = [shortfallRow(), fundingRow('claim-live')];
      await publishTelemetry();
      expect(screen.getByTestId('hot-key-rotation-funding-status')).toHaveAttribute('data-state', 'claiming');
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it('keeps a first-loaded failed funding claim and funding override explanation silent', async () => {
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = { data: [nativeNote('note-1')], isFallback: false };
      mockTable = [
        shortfallRow(),
        fundingRow('claim-old', {
          status: ITransactionStatus.Failed,
          error: 'Stored claim reason',
          rawError: 'Stored claim details'
        })
      ];
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(screen.getByText('Stored claim reason')).toBeInTheDocument();
      fireEvent.click(screen.getByText('showFullError'));
      expect(screen.getByText('Stored claim details')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it('unlocks a held native peer swap payback for rotation funding when its hold expires without changing claimableNotes', async () => {
      const startMs = 1_800_000_000_000;
      jest.setSystemTime(startMs);
      const nowSec = Math.floor(startMs / 1000);
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = {
        data: [
          {
            ...nativeNote('peer-held'),
            peerSwapPayback: true,
            receivedAt: nowSec - (600 - 10)
          }
        ],
        isFallback: false
      };
      mockTable = [shortfallRow()];
      render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(mockEnqueue).not.toHaveBeenCalled();

      await act(async () => {
        // Hold expires at 10s; let React flush the unlocked selection before the 12s funding poll fires.
        jest.advanceTimersByTime(10_500);
      });
      await act(async () => {
        jest.advanceTimersByTime(1_500);
      });
      await settleTelemetry();
      expect(mockEnqueue).toHaveBeenCalled();
    });

    it('still unlocks a held native peer swap payback when an unrelated re-render occurs before the timer wakes', async () => {
      const startMs = 1_800_000_000_000;
      jest.setSystemTime(startMs);
      const nowSec = Math.floor(startMs / 1000);
      trackShortfall();
      mockBalances = [nativeBalance(0)];
      mockClaimable = {
        data: [
          {
            ...nativeNote('peer-held'),
            peerSwapPayback: true,
            receivedAt: nowSec - (600 - 10)
          }
        ],
        isFallback: false
      };
      mockTable = [shortfallRow()];
      const { rerender } = render(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(mockEnqueue).not.toHaveBeenCalled();

      jest.setSystemTime(startMs + 10_500);
      rerender(<HotKeyRotationGate />);
      await settleTelemetry();
      expect(mockEnqueue).not.toHaveBeenCalled();

      await act(async () => {
        // 1s wakes the deadline ticker past expiry; let React flush before the 3s funding poll fires.
        jest.advanceTimersByTime(1_000);
      });
      await act(async () => {
        jest.advanceTimersByTime(2_000);
      });
      await settleTelemetry();
      expect(mockEnqueue).toHaveBeenCalled();
    });
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
});

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

const expectErrorAfterDwell = async (id: string, surface: string) => {
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([[id, surface]]);
};
