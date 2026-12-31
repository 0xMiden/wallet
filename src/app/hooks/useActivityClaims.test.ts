import React from 'react';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';

import { Receive } from 'app/pages/Receive';
import { PendingActivityCard } from 'app/templates/history/PendingActivityCard';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { TEST_NATIVE_ETH_FAUCET } from 'lib/epoch/testing/bridge-config';
import type { ISubmitEvidence, ITransaction } from 'lib/miden/db/types';
import { claimFeeShortfalls } from 'lib/miden/fees/spendable';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import type { ClaimableNoteWithMetadata } from 'lib/miden/front/claimable-notes';
import { PEER_SWAP_PAYBACK_HOLD_SECONDS } from 'lib/miden/swap/classification';
import { ClaimFeeRefusedError } from 'lib/miden/transaction/claim-fee';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { GuardianHoldRetryError } from 'lib/miden/transaction/retry-refusal';
import { GUARDIAN_PENDING_HOLD_SEC } from 'lib/miden/transaction/verdict-rules';
import { isExtension } from 'lib/platform';
import { resetActivityReadState } from 'lib/settings/activity-read';
import { annotatePendingRetry } from 'lib/telemetry/ui-producer-diagnostics';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { CommandDraftProvider } from 'screens/command/command-drafts';

import { __resetActivityClaimsForTest, useActivityClaims } from './useActivityClaims';

const note: ClaimableNoteWithMetadata = {
  id: 'note-one',
  faucetId: 'faucet',
  amount: '1000000',
  senderAddress: 'sender',
  isBeingClaimed: false,
  type: 'unknown',
  metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
};
type MockRow = {
  id: string;
  status: number;
  completedAt?: number;
  held?: boolean;
  guardianBusy?: true;
  awaitingRecoverySeed?: true;
  consumeEntryPoint?: ITransaction['consumeEntryPoint'];
  lastDeferral?: ITransaction['lastDeferral'];
  nextEligibleAt?: number;
  stageTimestamps?: ITransaction['stageTimestamps'];
  stage?: 'submitting';
  type?: 'consume' | 'execute';
  accountId?: string;
  noteId?: string;
  noteIds?: string[];
  initiatingDappOrigin?: string;
  dappOrigins?: string[];
  restoredFromBackup?: boolean;
  recovered?: boolean;
  error?: string;
  rawError?: string;
  mayHaveSubmitted?: boolean;
  neverCommittedAt?: number;
  submitEvidence?: ISubmitEvidence[];
};
const mockQueue = jest.fn();
const mockRequeue = jest.fn();
const mockStart = jest.fn();
const mockRequest = jest.fn();
const mockQueueMany = jest.fn();
// What Accept and Accept All pass after their notes: delegate, manualRetry, and what queued the row.
const ACCEPTS = [false, true, 'claim'] as const;
const ACCEPTS_ALL = [false, true, undefined, undefined, 'claim_all'] as const;
const mockAnyOf = jest.fn();
const mockSubscriptions: Array<{
  query: () => Promise<unknown>;
  observer: { next: (rows: MockRow[]) => void; error: (error: unknown) => void };
  unsubscribe: jest.Mock;
}> = [];
const mockEndpoint = { rpc: 'rpc', network: 'testnet' };
let mockFeeCopy = 'worker-fee-copy';
jest.mock('lib/i18n', () => ({
  ...jest.requireActual('lib/i18n'),
  getMessage: (key: string) => (key === 'insufficientFeeAsset' ? mockFeeCopy : key)
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'insufficientFeeAsset' ? mockFeeCopy : key) })
}));
jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
jest.mock('lib/animation', () => ({
  durations: { fast: 0, normal: 0 },
  easings: {},
  springs: { standard: {} },
  useMotion: () => ({ duration: 0 }),
  usePreset: () => ({
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    transition: { duration: 0 }
  }),
  reducedMotionTransition: { duration: 0 }
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { Receive: 'receive', ChevronDown: 'chevron-down' }
}));
jest.mock('lib/i18n/numbers', () => ({ formatBigInt: () => '1', getAdaptiveDecimalPlaces: () => 3 }));
jest.mock('lib/remote-config/token-labels', () => ({
  midenTokenLabel: (_snapshot: unknown, _faucetId: string, symbol: string) => symbol
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
jest.mock('lib/usdcx/use-bridge-in-availability', () => ({
  useBridgeInAvailability: () => ({ state: 'available' }),
  isBridgeInOfferedOnNetwork: () => false
}));
jest.mock('app/hooks/useActivityHiddenNotes', () => ({
  useActivityHiddenNotes: () => ({ ids: new Set(), loaded: true, hide: jest.fn(), restore: jest.fn() })
}));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => jest.fn() }));
// The asset picker is not involved in claiming a note; Receive.test.tsx exercises its real drawer.
jest.mock('lib/ui/drawer', () => ({
  Drawer: () => null,
  DrawerContent: () => null,
  DrawerHeader: () => null,
  DrawerTitle: () => null
}));
jest.mock('app/pages/Receive/AddressTab', () => ({
  AddressTab: ({ address }: { address: string }) =>
    React.createElement('div', { 'data-testid': 'real-receive-address' }, address),
  ReceiveBridgeTile: () => null
}));
jest.mock('lib/woozie', () => ({ useLocation: () => ({ pathname: '/receive' }), navigate: jest.fn() }));
const mockAccount: { publicKey: string; requiresHotKeyRotation?: boolean } = { publicKey: 'account' };
const mockClaim = {
  account: mockAccount,
  safeClaimableNotes: [note],
  isFetchingNotes: false,
  isDelegatedProvingEnabled: false,
  claimingNoteIds: new Set<string>(),
  checkingNoteIds: new Set<string>(),
  invalidNoteIds: new Set<string>(),
  retriableNoteIds: new Set<string>(),
  retriableTxIds: new Map<string, string>()
};

jest.mock('./useClaimNotes', () => ({
  useClaimNotes: () => {
    const { useMemo } = jest.requireActual<typeof import('react')>('react');
    // Each consumer derives its own array from the shared source, as the real hook's filter does.
    const source = mockClaim.safeClaimableNotes;
    const safeClaimableNotes = useMemo(() => source.filter(note => note != null), [source]);
    return { ...mockClaim, safeClaimableNotes };
  }
}));
// The real reporter runs; telemetry records how each note_handle flow ended.
const mockReported: Array<'ok' | 'failed' | 'cancelled'> = [];
jest.mock('lib/telemetry', () => ({
  beginFlow: () => ({
    complete: () => mockReported.push('ok'),
    fail: () => mockReported.push('failed'),
    cancel: () => mockReported.push('cancelled'),
    step: () => {}
  }),
  classifyError: () => 'unknown'
}));
let mockLegacyFeeIdentity: string | undefined;
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockLegacyFeeIdentity ?? 'faucet-native'
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => 'faucet-native' }));
jest.mock('lib/miden/activity', () => ({
  initiateConsumeTransaction: (...args: Parameters<typeof mockQueue>) => mockQueue(...args),
  // The batch entry point: a test resolves it with a committed id, or with the full result when it
  // needs a note covered by a row other than the batch.
  queueConsumeNotes: (...args: Parameters<typeof mockQueueMany>) =>
    Promise.resolve(mockQueueMany(...args)).then((queued: unknown) =>
      typeof queued === 'string'
        ? { committedId: queued, coveringTxIdByNoteId: new Map<string, string>(), feeRefusedNoteIds: [] }
        : queued
    ),
  startBackgroundTransactionProcessing: (...args: Parameters<typeof mockStart>) => mockStart(...args),
  requestSWTransactionProcessing: () => mockRequest(),
  requeueFailedTransaction: (...args: unknown[]) => mockRequeue(...args),
  // The hook only asks it about rows the test settles, so the stub keys on a test-only flag.
  holdsNotes: (row: { status: number; held?: boolean }) => row.held === true
}));
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (query: () => Promise<unknown>, observer: (typeof mockSubscriptions)[number]['observer']) => {
    const unsubscribe = jest.fn();
    mockSubscriptions.push({ query, observer, unsubscribe });
    return unsubscribe;
  }
}));
// The open bridge trackers whose saved route names the faucet that delivers them.
type MockBridgeRow = { type: string; extraInputs: Record<string, unknown> };
const mockBridgeRows: MockBridgeRow[] = [];
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: (field: string) => ({
      anyOf: (ids: string[]) => ({ toArray: () => mockAnyOf(field, ids) }),
      equals: (value: string) => ({
        filter: (predicate: (row: MockBridgeRow) => boolean) => ({
          toArray: async () => mockBridgeRows.filter(row => field === 'type' && row.type === value && predicate(row))
        })
      })
    })
  }
}));
jest.mock('lib/miden/db/types', () => ({
  ITransactionStatus: { Queued: 0, GeneratingTransaction: 1, Completed: 2, Failed: 3, Unconfirmed: 4 },
  STRUCTURAL_GUARDIAN_TYPES: jest.requireActual('lib/miden/db/types').STRUCTURAL_GUARDIAN_TYPES
}));
// The vault rows and the base fee the claim gate reads. A null fee fails the gate open, which every case not about
// the fee runs under.
const mockBalances: { data: TokenBalanceData[]; isLoading: boolean } = { data: [], isLoading: false };
let mockBaseFee: number | null = null;
jest.mock('lib/miden/front', () => ({
  useAccount: () => mockClaim.account,
  useMidenContext: () => ({ signTransaction: jest.fn() }),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => mockBalances
}));
jest.mock('app/hooks/useVerificationBaseFee', () => ({
  __esModule: true,
  default: () => mockBaseFee,
  useClaimFloorBaseFee: () => mockFloorFee
}));
// The failed claims of the listed notes, as the queue's rows record them. Its own tests read real Dexie.
let mockFailedClaims: ReadonlyMap<string, FailedNoteClaim> = new Map();
let mockFloorFee: number | null = null;
let mockAutoConsume = true;
jest.mock('lib/miden/front/useFailedNoteClaims', () => ({ useFailedNoteClaims: () => mockFailedClaims }));
jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual('lib/settings/helpers'),
  isAutoConsumeEnabled: () => mockAutoConsume
}));
// The real rule runs; the spy counts how often the hook asks it.
jest.mock('lib/miden/fees/spendable', () => {
  const actual = jest.requireActual<typeof import('lib/miden/fees/spendable')>('lib/miden/fees/spendable');
  return { ...actual, claimFeeShortfalls: jest.fn(actual.claimFeeShortfalls) };
});
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => false)
}));
// This registry has only the native ETH faucet. The SDK mock returns each ID unchanged.
jest.mock('lib/remote-config/runtime', () => {
  // useSyncExternalStore needs a stable snapshot, so one object serves every read.
  const snapshot = {};
  return {
    getBridgeConfigSnapshot: () => snapshot,
    initBridgeConfig: async () => ({}),
    subscribeBridgeConfig: () => () => undefined
  };
});
jest.mock('lib/remote-config/values', () => ({
  selectAgglayerDeliveryFaucets: () => [
    jest.requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
      .TEST_NATIVE_ETH_FAUCET
  ]
}));
jest.mock('lib/miden/sdk/helpers', () => ({
  accountRefToSdk: (ref: string) => ({ toString: () => ref }),
  sameWalletAccountId: jest.requireActual('lib/miden/sdk/helpers').sameWalletAccountId
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => mockEndpoint.rpc,
  getEffectiveNetworkName: () => mockEndpoint.network
}));

function latestSubscription() {
  const subscription = mockSubscriptions[mockSubscriptions.length - 1];
  if (!subscription) throw new Error('No claim status subscription');
  return subscription;
}

function settle(rows: MockRow[]) {
  act(() => latestSubscription().observer.next(rows));
}

function ClaimCards({ showCards = true }: { showCards?: boolean }) {
  const claims = useActivityClaims();
  const claimable = claims.items.filter(item => item.status === 'pending' || item.status === 'failed');
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('button', { onClick: () => claims.acceptMany(claimable.map(item => item.note)) }, 'Accept All'),
    showCards &&
      claims.items.map(item =>
        React.createElement(PendingActivityCard, {
          key: `${claims.account.publicKey}|${mockEndpoint.rpc}|${mockEndpoint.network}|${item.note.id}`,
          item,
          onAccept: claims.accept,
          onRetryHeld: claims.retryHeld
        })
      )
  );
}

// Accept All reads the saved delivery faucets before it groups, so its first queue call follows that read.
async function settleDeliverySenders() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  mockFeeCopy = 'worker-fee-copy';
  mockQueue.mockReset();
  mockRequeue.mockReset();
  mockStart.mockReset();
  mockRequest.mockReset();
  mockQueueMany.mockReset();
  mockAnyOf.mockReset();
  mockBridgeRows.length = 0;
  mockSubscriptions.length = 0;
  mockReported.length = 0;
  jest.mocked(isExtension).mockReturnValue(false);
  __resetActivityClaimsForTest();
  mockEndpoint.rpc = 'rpc';
  mockEndpoint.network = 'testnet';
  mockClaim.account = { publicKey: 'account' };
  mockClaim.safeClaimableNotes = [note];
  mockClaim.isFetchingNotes = false;
  mockClaim.isDelegatedProvingEnabled = false;
  mockClaim.claimingNoteIds = new Set();
  mockClaim.checkingNoteIds = new Set();
  mockClaim.invalidNoteIds = new Set();
  mockClaim.retriableNoteIds = new Set();
  mockClaim.retriableTxIds = new Map();
  mockQueue.mockResolvedValue('tx-one');
  mockQueueMany.mockResolvedValue('tx-batch');
  mockFailedClaims = new Map();
  mockFloorFee = null;
  mockAutoConsume = true;
});

function RealCommandReceive() {
  return React.createElement(CommandDraftProvider, {
    scope: { accountId: 'scope', network: mockEndpoint.network, rpcUrl: mockEndpoint.rpc },
    children: React.createElement(FlowPresentationProvider, {
      value: 'command',
      children: React.createElement(Receive)
    })
  });
}

it('reviews a live incoming note before queuing exactly that note through the native claim controller', async () => {
  const view = render(React.createElement(RealCommandReceive));
  expect(view.getByTestId('real-receive-address')).toHaveTextContent('account');
  expect(mockQueue).not.toHaveBeenCalled();
  fireEvent.click(view.getByTestId('receive-note-note-one'));
  expect(mockQueue).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'activityAcceptTransfer' }));
  await act(async () => {});
  expect(mockQueue).toHaveBeenCalledTimes(1);
  expect(mockQueue).toHaveBeenCalledWith('account', note, ...ACCEPTS);
});

it('does not accept a cached incoming note through its review', async () => {
  mockClaim.safeClaimableNotes = [{ ...note, fromCache: true }];
  const view = render(React.createElement(RealCommandReceive));
  fireEvent.click(view.getByTestId('receive-note-note-one'));
  expect(view.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
  expect(mockQueue).not.toHaveBeenCalled();
});

it('reviews an unverified note and permits only a fresh live note through native revalidation', async () => {
  mockClaim.safeClaimableNotes = [{ ...note, fromCache: true }];
  const view = render(React.createElement(RealCommandReceive));
  fireEvent.click(view.getByTestId('receive-note-note-one'));
  expect(view.getByText('activityNotYetAccepted')).toBeInTheDocument();
  expect(view.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
  mockClaim.safeClaimableNotes = [note];
  view.rerender(React.createElement(RealCommandReceive));
  fireEvent.click(view.getByRole('button', { name: 'activityAcceptTransfer' }));
  await act(async () => {});
  expect(mockQueue).toHaveBeenCalledWith('account', note, ...ACCEPTS);
});

it('withholds Receive review acceptance when the native fee is unavailable', () => {
  mockBaseFee = 100;
  mockBalances.data = [
    {
      tokenId: 'faucet-native',
      tokenSlug: 'USDCX',
      metadata: { name: 'USDCX', symbol: 'USDCX', decimals: 6 },
      balance: 0,
      fiatPrice: 0,
      change24h: 0
    }
  ];
  try {
    const view = render(React.createElement(RealCommandReceive));
    fireEvent.click(view.getByTestId('receive-note-note-one'));
    expect(view.getByTestId('pending-activity-fee-notice')).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
    expect(mockQueue).not.toHaveBeenCalled();
  } finally {
    mockBaseFee = null;
    mockBalances.data = [];
  }
});

it('keeps the initiating dApp on a represented claim from its exact local consume row', () => {
  const txId = 'tx-dapp-claim';
  const initiatingDappOrigin = 'https://dapp.example:8443';
  mockClaim.account = { publicKey: 'mtst1qabc_wallet' };
  mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: txId }];
  const { result } = renderHook(() => useActivityClaims());
  const row = {
    id: txId,
    status: 4,
    held: true,
    type: 'consume' as const,
    accountId: 'mtst1qabc',
    noteId: note.id,
    initiatingDappOrigin
  };

  settle([{ ...row, accountId: 'mtst1qdef' }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, id: 'tx-other' }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, noteId: 'a-different-note' }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, noteIds: [note.id, 'a-different-note'] }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, type: 'execute' }]);
  expect(result.current.items.map(item => item.initiatingDappOrigin)).toEqual([undefined]);

  settle([{ ...row, initiatingDappOrigin: undefined, dappOrigins: [initiatingDappOrigin] }]);
  expect(result.current.items.map(item => item.initiatingDappOrigin)).toEqual([undefined]);

  settle([{ ...row, initiatingDappOrigin: '' }]);
  expect(result.current.items.map(item => item.initiatingDappOrigin)).toEqual([undefined]);

  settle([row]);
  expect(result.current.items[0]).toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, restoredFromBackup: true }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);

  settle([{ ...row, recovered: true }]);
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', initiatingDappOrigin);
});

it('clears the verified origin when the watched claims disappear', () => {
  const txId = 'tx-dapp-claim';
  const origin = 'https://dapp.example:8443';
  const claimedNote = { ...note, isBeingClaimed: true, claimingTxId: txId };
  mockClaim.safeClaimableNotes = [claimedNote];
  const { result, rerender } = renderHook(() => useActivityClaims());

  settle([
    { id: txId, status: 4, type: 'consume', accountId: 'account', noteId: note.id, initiatingDappOrigin: origin }
  ]);
  expect(result.current.items.map(item => item.initiatingDappOrigin)).toEqual([origin]);

  mockClaim.safeClaimableNotes = [];
  rerender();
  expect(result.current.items).toEqual([]);

  mockClaim.safeClaimableNotes = [claimedNote];
  rerender();
  expect(result.current.items.map(item => item.initiatingDappOrigin)).toEqual([undefined]);
});

it('does not reuse a verified claim origin across RPC endpoints', () => {
  const txId = 'tx-dapp-claim';
  const origin = 'https://dapp.example:8443';
  mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: txId }];
  const { result, rerender } = renderHook(() => useActivityClaims());

  settle([
    { id: txId, status: 4, type: 'consume', accountId: 'account', noteId: note.id, initiatingDappOrigin: origin }
  ]);
  expect(result.current.items[0]).toHaveProperty('initiatingDappOrigin', origin);

  mockEndpoint.rpc = 'rpc-other';
  rerender();
  expect(result.current.items[0]).not.toHaveProperty('initiatingDappOrigin', origin);

  settle([
    {
      id: txId,
      status: 4,
      type: 'consume',
      accountId: 'account',
      noteId: note.id,
      initiatingDappOrigin: 'https://other-dapp.example'
    }
  ]);
  expect(result.current.items[0]).toHaveProperty('initiatingDappOrigin', 'https://other-dapp.example');
});

it('resumes a held Receive note using the original transaction id rather than queuing a second claim', async () => {
  mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
  mockRequeue.mockResolvedValue(undefined);
  const view = render(React.createElement(RealCommandReceive));
  settle([{ id: 'tx-held', status: 4, held: true }]);
  fireEvent.click(view.getByTestId('receive-note-note-one'));
  fireEvent.click(view.getByRole('button', { name: 'retry' }));
  await act(async () => {});
  expect(mockRequeue).toHaveBeenCalledWith('tx-held');
  expect(mockQueue).not.toHaveBeenCalled();
});

it('queues only once when the carousel and list accept the same note together', async () => {
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await Promise.all([result.current.accept(note), result.current.accept(note)]);
  });
  expect(mockQueue).toHaveBeenCalledTimes(1);
  expect(mockQueue).toHaveBeenCalledWith('account', note, ...ACCEPTS);
  expect(mockStart).toHaveBeenCalledTimes(1);
  expect(result.current.items[0]?.status).toBe('claiming');
});

it('keeps a claimed receipt after the note leaves the pending data', async () => {
  const { result, rerender } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  settle([{ id: 'tx-one', status: 2, completedAt: 123 }]);
  expect(result.current.items[0]?.status).toBe('claimed');
  mockClaim.safeClaimableNotes = [];
  rerender();
  expect(result.current.items[0]).toMatchObject({ txId: 'tx-one', claimedAt: 123 });
});

it('drops a failed attempt once its note leaves the live list, so neither Retry nor Accept All can queue it', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const other = { ...note, id: 'note-two' };
  mockClaim.safeClaimableNotes = [note, other];
  mockQueue.mockRejectedValueOnce(new Error('Queue failed'));
  const { result, rerender } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  expect(result.current.items.find(item => item.note.id === note.id)?.status).toBe('failed');

  mockClaim.safeClaimableNotes = [other];
  rerender();
  expect(result.current.items.map(item => item.note.id)).toEqual(['note-two']);
  await act(async () => {
    await result.current.accept(note);
    await result.current.acceptMany([note, other]);
  });
  expect(mockQueue).toHaveBeenCalledTimes(1);
  expect(mockQueueMany).toHaveBeenCalledWith('account', [other], ...ACCEPTS_ALL);
  log.mockRestore();
});

it('allows retry after queue failure and uses the worker on extension', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(isExtension).mockReturnValue(true);
  mockQueue.mockRejectedValueOnce(new Error('Queue failed'));
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  expect(result.current.items[0]?.status).toBe('failed');
  await act(async () => {
    await result.current.accept(note);
  });
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(mockStart).not.toHaveBeenCalled();
  log.mockRestore();
});

it('does not accept notes during validation or after an invalid-note result', async () => {
  mockClaim.checkingNoteIds.add(note.id);
  const { result, rerender } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  mockClaim.checkingNoteIds = new Set();
  mockClaim.invalidNoteIds = new Set([note.id]);
  rerender();
  await act(async () => {
    await result.current.accept(note);
  });
  expect(mockQueue).not.toHaveBeenCalled();
});

it('keeps a queued claim active if the processing wake-up fails', async () => {
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockStart.mockImplementationOnce(() => {
    throw new Error('Wake-up failed');
  });
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });
  await act(async () => {
    await result.current.accept(note);
  });
  expect(mockQueue).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it.each([false, true])(
  'fee identity: queues the actual native claim first under a legacy display override, reversed=%s',
  async reversed => {
    mockLegacyFeeIdentity = 'faucet-legacy';
    const actual = { ...note, id: 'actual-note', faucetId: 'faucet-native' };
    const legacy = { ...note, id: 'legacy-note', faucetId: 'faucet-legacy' };
    const notes = reversed ? [actual, legacy] : [legacy, actual];
    mockClaim.safeClaimableNotes = notes;
    mockQueueMany.mockResolvedValue('queued');
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.acceptMany(notes);
    });
    expect(mockQueueMany.mock.calls.map(call => call[1])).toEqual([[actual], [legacy]]);
  }
);

it('marks every batch note as claiming at once, queues the native faucet group first and settles each group on its own', async () => {
  const tokenNote = { ...note, id: 'note-token', faucetId: 'faucet-token' };
  const nativeNote = { ...note, id: 'note-native', faucetId: 'faucet-native' };
  mockClaim.safeClaimableNotes = [tokenNote, nativeNote];
  let releaseFirst: (txId: string) => void = () => {};
  mockQueueMany
    .mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          releaseFirst = resolve;
        })
    )
    .mockResolvedValueOnce('tx-token');
  const { result } = renderHook(() => useActivityClaims());

  let batch: Promise<void> = Promise.resolve();
  act(() => {
    batch = result.current.acceptMany([tokenNote, nativeNote]);
  });
  expect(result.current.items.map(item => item.status)).toEqual(['claiming', 'claiming']);
  await settleDeliverySenders();
  expect(mockQueueMany).toHaveBeenCalledTimes(1);
  expect(mockQueueMany.mock.calls[0]?.[1]).toEqual([nativeNote]);
  expect(mockSubscriptions).toHaveLength(0);

  await act(async () => {
    releaseFirst('tx-native');
    await batch;
  });
  expect(mockQueueMany.mock.calls[1]?.[1]).toEqual([tokenNote]);
  expect(result.current.items.find(item => item.note.id === 'note-native')?.txId).toBe('tx-native');
  expect(result.current.items.find(item => item.note.id === 'note-token')?.txId).toBe('tx-token');
  expect(mockStart).toHaveBeenCalledTimes(1);

  // A row still being generated settles nothing.
  const unsettled = result.current.items;
  settle([
    { id: 'tx-native', status: 1 },
    { id: 'tx-token', status: 0 }
  ]);
  expect(result.current.items).toBe(unsettled);

  settle([
    { id: 'tx-native', status: 2, completedAt: 50 },
    { id: 'tx-token', status: 1 }
  ]);
  expect(result.current.items.find(item => item.note.id === 'note-native')?.status).toBe('claimed');
  expect(result.current.items.find(item => item.note.id === 'note-token')?.status).toBe('claiming');

  // A later emission still lists the settled native row; only the token claim changes.
  settle([
    { id: 'tx-native', status: 2, completedAt: 50 },
    { id: 'tx-token', status: 3, completedAt: 60 }
  ]);
  expect(result.current.items.find(item => item.note.id === 'note-native')).toMatchObject({
    status: 'claimed',
    claimedAt: 50
  });
  expect(result.current.items.find(item => item.note.id === 'note-token')).toMatchObject({
    status: 'failed',
    claimedAt: 60
  });
});

it('settles a batch note deduplicated onto another row with that row, not the batch it never joined', async () => {
  const covered = { ...note, id: 'note-covered' };
  const joined = { ...note, id: 'note-joined' };
  mockClaim.safeClaimableNotes = [covered, joined];
  mockQueueMany.mockResolvedValueOnce({
    committedId: 'tx-batch',
    feeRefusedNoteIds: [],
    coveringTxIdByNoteId: new Map([
      [covered.id, 'tx-live'],
      [joined.id, 'tx-batch']
    ])
  });
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.acceptMany([covered, joined]);
  });

  settle([
    { id: 'tx-batch', status: 2, completedAt: 70 },
    { id: 'tx-live', status: 3, completedAt: 80 }
  ]);
  expect(result.current.items.find(item => item.note.id === covered.id)).toMatchObject({
    txId: 'tx-live',
    status: 'failed'
  });
  expect(result.current.items.find(item => item.note.id === joined.id)?.status).toBe('claimed');
});

it('projects every live note state and leaves an undated note undated', () => {
  // A claim in flight is read from the note's own row (`isBeingClaimed`, written the moment the
  // consume is enqueued), not from a set the retired batch claimer used to keep in memory.
  const live = { ...note, id: 'live', receivedAt: 123, isBeingClaimed: true };
  const checking = { ...note, id: 'checking' };
  const unavailable = { ...note, id: 'unavailable' };
  const failed = { ...note, id: 'failed' };
  const pending = { ...note, id: 'pending' };
  mockClaim.safeClaimableNotes = [live, checking, unavailable, failed, pending];
  mockClaim.checkingNoteIds.add(checking.id);
  mockClaim.invalidNoteIds.add(unavailable.id);
  mockClaim.retriableNoteIds.add(failed.id);

  const { result } = renderHook(() => useActivityClaims());
  expect(result.current.items.map(item => [item.note.id, item.status, item.note.receivedAt])).toEqual([
    ['live', 'claiming', 123],
    ['checking', 'checking', undefined],
    ['unavailable', 'unavailable', undefined],
    ['failed', 'failed', undefined],
    ['pending', 'pending', undefined]
  ]);
});

it('records a failed transaction and lets the note be retried', async () => {
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  settle([{ id: 'tx-one', status: 3, completedAt: 321 }]);
  expect(result.current.items[0]).toMatchObject({ status: 'failed', claimedAt: 321 });
  await act(async () => {
    await result.current.accept(note);
  });
  expect(mockQueue).toHaveBeenCalledTimes(2);
});

it('ends a claiming attempt when the queue removed its row, so the note can be accepted again', async () => {
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  settle([{ id: 'tx-one', status: 1 }]);
  expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });

  // Another device of the account has the claim: the queue removed the row with no failure.
  settle([]);
  expect(result.current.items[0]).toMatchObject({ status: 'pending' });
  expect(result.current.items[0]?.txId).toBeUndefined();
  await act(async () => {
    await result.current.accept(note);
  });
  expect(mockQueue).toHaveBeenCalledTimes(2);
});

it('leaves a queued claim active when its status cannot be read', async () => {
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { result } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });
  act(() => latestSubscription().observer.error(new Error('Read failed')));
  expect(result.current.items[0]?.status).toBe('claiming');
  expect(log).toHaveBeenCalledWith('[activity] Could not read claim status', expect.any(Error));
  log.mockRestore();
});

it('rejects cached and unknown notes before queueing', async () => {
  const cached = { ...note, fromCache: true };
  mockClaim.safeClaimableNotes = [cached];
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.accept(cached);
    await result.current.accept({ ...note, id: 'unknown' });
  });
  expect(mockQueue).not.toHaveBeenCalled();
});

it('marks every note in a failed batch retryable and does not wake a worker', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const first = { ...note, id: 'first' };
  const second = { ...note, id: 'second' };
  mockClaim.safeClaimableNotes = [first, second];
  mockQueueMany.mockRejectedValue(new Error('Queue failed'));
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.acceptMany([first, second]);
  });
  expect(result.current.items.map(item => item.status)).toEqual(['failed', 'failed']);
  expect(mockQueueMany).toHaveBeenCalledTimes(1);
  expect(mockStart).not.toHaveBeenCalled();
  expect(mockRequest).not.toHaveBeenCalled();
  log.mockRestore();
});

it('filters cached and busy notes from a batch and wakes the extension worker', async () => {
  jest.mocked(isExtension).mockReturnValue(true);
  const cached = { ...note, id: 'cached', fromCache: true };
  const accepted = { ...note, id: 'accepted' };
  mockClaim.safeClaimableNotes = [cached, accepted];
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await Promise.all([result.current.acceptMany([cached, accepted]), result.current.acceptMany([accepted])]);
  });
  expect(mockQueueMany).toHaveBeenCalledTimes(1);
  expect(mockQueueMany).toHaveBeenCalledWith('account', [accepted], ...ACCEPTS_ALL);
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(mockStart).not.toHaveBeenCalled();
});

it('groups notes from the same faucet and keeps them queued if the worker wake-up fails', async () => {
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const first = { ...note, id: 'first' };
  const second = { ...note, id: 'second' };
  mockClaim.safeClaimableNotes = [first, second];
  mockStart.mockImplementationOnce(() => {
    throw new Error('Wake-up failed');
  });
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.acceptMany([first, second]);
  });
  expect(mockQueueMany).toHaveBeenCalledWith('account', [first, second], ...ACCEPTS_ALL);
  expect(result.current.items.map(item => item.status)).toEqual(['claiming', 'claiming']);
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

it('queues each Agglayer bridge delivery in a consume of its own', async () => {
  const first = { ...note, id: 'bridge-1', senderAddress: TEST_NATIVE_ETH_FAUCET };
  const second = { ...note, id: 'bridge-2', senderAddress: TEST_NATIVE_ETH_FAUCET };
  mockClaim.safeClaimableNotes = [first, second];
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.acceptMany([first, second]);
  });
  expect(mockQueueMany).toHaveBeenCalledTimes(2);
  expect(mockQueueMany).toHaveBeenNthCalledWith(1, 'account', [first], ...ACCEPTS_ALL);
  expect(mockQueueMany).toHaveBeenNthCalledWith(2, 'account', [second], ...ACCEPTS_ALL);
});

it('queues each delivery from the faucet an open deposit saved alone after the document drops its chain', async () => {
  const savedFaucet = '0x5a7ed0000000000000000000000000';
  mockBridgeRows.push({
    type: 'bridged-receive',
    extraInputs: {
      provider: 'agglayer',
      phase: 'delivering',
      agglayerRoute: { chainId: 84532, nativeEthFaucetId: savedFaucet }
    }
  });
  const first = { ...note, id: 'saved-1', senderAddress: savedFaucet };
  const second = { ...note, id: 'saved-2', senderAddress: savedFaucet };
  mockClaim.safeClaimableNotes = [first, second];
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.acceptMany([first, second]);
  });
  expect(mockQueueMany).toHaveBeenCalledTimes(2);
  expect(mockQueueMany).toHaveBeenNthCalledWith(1, 'account', [first], ...ACCEPTS_ALL);
  expect(mockQueueMany).toHaveBeenNthCalledWith(2, 'account', [second], ...ACCEPTS_ALL);
});

it('queues only failed notes when a batch also contains unknown and checking notes', async () => {
  const checking = { ...note, id: 'checking' };
  const failed = { ...note, id: 'failed' };
  mockClaim.safeClaimableNotes = [checking, failed];
  mockClaim.checkingNoteIds.add(checking.id);
  mockClaim.retriableNoteIds.add(failed.id);
  const { result } = renderHook(() => useActivityClaims());

  await act(async () => {
    await result.current.acceptMany([{ ...note, id: 'unknown' }, checking, failed]);
  });
  expect(mockQueueMany).toHaveBeenCalledWith('account', [failed], ...ACCEPTS_ALL);
});

it('lets a live checking state take priority over an old failed attempt', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockQueue.mockRejectedValueOnce(new Error('Queue failed'));
  const { result, rerender } = renderHook(() => useActivityClaims());
  await act(async () => {
    await result.current.accept(note);
  });

  mockClaim.checkingNoteIds = new Set([note.id]);
  rerender();
  expect(result.current.items[0]?.status).toBe('checking');
  log.mockRestore();
});

it('reports note loading while the live fetch is active', () => {
  mockClaim.isFetchingNotes = true;
  const { result } = renderHook(() => useActivityClaims());
  expect(result.current.isLoadingNotes).toBe(true);
});

it('watches only the queued claim rows and stops watching on unmount', async () => {
  mockAnyOf.mockResolvedValue([]);
  const { result, unmount } = renderHook(() => useActivityClaims());
  expect(mockSubscriptions).toHaveLength(0);
  await act(async () => {
    await result.current.accept(note);
  });
  const subscription = latestSubscription();
  await subscription.query();
  expect(mockAnyOf).toHaveBeenCalledWith('id', ['tx-one']);
  unmount();
  expect(subscription.unsubscribe).toHaveBeenCalled();
});

it('keeps a cached note listed as pending while the claim check runs, since it cannot be accepted anyway', () => {
  const cached = { ...note, id: 'cached', fromCache: true };
  mockClaim.safeClaimableNotes = [cached, note];
  mockClaim.checkingNoteIds = new Set([cached.id, note.id]);
  const { result } = renderHook(() => useActivityClaims());
  expect(result.current.items.map(item => [item.note.id, item.status])).toEqual([
    ['cached', 'pending'],
    ['note-one', 'checking']
  ]);
});

function deferQueue(mock: jest.Mock) {
  let release: (txId: string) => void = () => {};
  mock.mockImplementationOnce(
    () =>
      new Promise<string>(resolve => {
        release = resolve;
      })
  );
  return (txId: string) => release(txId);
}

function deferQueueFailure(mock: jest.Mock) {
  let fail: (error: Error) => void = () => {};
  mock.mockImplementationOnce(
    () =>
      new Promise<string>((_resolve, reject) => {
        fail = reject;
      })
  );
  return (error: Error) => fail(error);
}

describe('a claim shared across the Activity views', () => {
  it('does not queue a note again after a view switch while its first claim is still being queued', async () => {
    const release = deferQueue(mockQueue);
    const first = renderHook(() => useActivityClaims());
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = first.result.current.accept(note);
    });
    first.unmount();

    const second = renderHook(() => useActivityClaims());
    expect(second.result.current.items[0]?.status).toBe('claiming');
    await act(async () => {
      await second.result.current.accept(note);
    });
    await act(async () => {
      release('tx-one');
      await pending;
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(second.result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });
    expect(mockReported).toEqual(['ok']);
  });

  it('does not queue a batch note again after a view switch', async () => {
    const release = deferQueue(mockQueueMany);
    const first = renderHook(() => useActivityClaims());
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = first.result.current.acceptMany([note]);
    });
    first.unmount();

    const second = renderHook(() => useActivityClaims());
    await act(async () => {
      await second.result.current.acceptMany([note]);
    });
    await act(async () => {
      release('tx-batch');
      await pending;
    });
    expect(mockQueueMany).toHaveBeenCalledTimes(1);
    expect(mockReported).toEqual(['ok']);
  });

  it('does not queue a note from a batch while another view is queueing it alone, or the reverse', async () => {
    const release = deferQueue(mockQueue);
    const list = renderHook(() => useActivityClaims());
    const groups = renderHook(() => useActivityClaims());
    // Both taps land before either view re-renders, so only the shared reservation can stop the second.
    let single: Promise<void> = Promise.resolve();
    let batch: Promise<void> = Promise.resolve();
    act(() => {
      single = list.result.current.accept(note);
      batch = groups.result.current.acceptMany([note]);
    });
    await act(async () => {
      release('tx-one');
      await Promise.all([single, batch]);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockQueueMany).not.toHaveBeenCalled();

    const other = { ...note, id: 'note-two' };
    mockClaim.safeClaimableNotes = [note, other];
    list.rerender();
    groups.rerender();
    const releaseBatch = deferQueue(mockQueueMany);
    act(() => {
      batch = groups.result.current.acceptMany([other]);
      single = list.result.current.accept(other);
    });
    await settleDeliverySenders();
    await act(async () => {
      releaseBatch('tx-batch');
      await Promise.all([single, batch]);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockQueueMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['account', () => (mockClaim.account = { publicKey: 'account-other' })],
    ['RPC endpoint', () => (mockEndpoint.rpc = `${mockEndpoint.rpc}-other`)],
    ['network', () => (mockEndpoint.network = 'devnet')]
  ])('keeps the claims of another %s apart', async (_part, change) => {
    const release = deferQueue(mockQueue);
    const first = renderHook(() => useActivityClaims());
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = first.result.current.accept(note);
    });
    first.unmount();

    change();
    const second = renderHook(() => useActivityClaims());
    expect(second.result.current.items[0]?.status).toBe('pending');
    await act(async () => {
      await second.result.current.accept(note);
    });
    await act(async () => {
      release('tx-first');
      await pending;
    });
    expect(mockQueue).toHaveBeenCalledTimes(2);
  });
});

describe('note_handle reporting', () => {
  it('reports an accepted note as one attempt around its queue call', async () => {
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockReported).toEqual(['ok']);
  });

  it('lets the reporter see a queue-time failure the hook then absorbs', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueue.mockRejectedValue(new Error('queue failed'));
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockReported).toEqual(['failed']);
    expect(result.current.items[0]?.status).toBe('failed');
    log.mockRestore();
  });

  it('reports a single Accept fee refusal as cancelled while an ordinary queue error stays failed', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueue.mockRejectedValueOnce(new Error('queue failed')).mockRejectedValueOnce(new ClaimFeeRefusedError());
    const { result } = renderHook(() => useActivityClaims());
    try {
      await act(async () => {
        await result.current.accept(note);
      });
      expect(mockReported).toEqual(['failed']);
      expect(result.current.items[0]?.status).toBe('failed');

      await act(async () => {
        await result.current.accept(note);
      });
      expect(mockReported).toEqual(['failed', 'cancelled']);
      expect(mockQueue).toHaveBeenCalledTimes(2);
      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('reports an all-refused Accept All group as cancelled while an ordinary queue error stays failed', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    const other = { ...note, id: 'note-two' };
    mockClaim.safeClaimableNotes = [note, other];
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockQueueMany.mockRejectedValueOnce(new Error('queue failed')).mockRejectedValueOnce(new ClaimFeeRefusedError());
    const { result } = renderHook(() => useActivityClaims());
    try {
      await act(async () => {
        await result.current.acceptMany([note, other]);
      });
      expect(mockReported).toEqual(['failed']);
      expect(result.current.items.map(item => item.status)).toEqual(['failed', 'failed']);

      await act(async () => {
        await result.current.acceptMany([note, other]);
      });
      expect(mockReported).toEqual(['failed', 'cancelled']);
      expect(mockQueueMany).toHaveBeenCalledTimes(2);
      expect(result.current.items.map(item => item.status)).toEqual(['pending', 'pending']);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('reports each faucet group of Accept All as its own attempt', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const other = { ...note, id: 'note-two', faucetId: 'other-faucet' };
    mockClaim.safeClaimableNotes = [note, other];
    mockQueueMany.mockResolvedValueOnce('tx-batch').mockRejectedValueOnce(new Error('queue failed'));
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.acceptMany([note, other]);
    });
    expect(mockQueueMany).toHaveBeenCalledTimes(2);
    expect(mockReported).toEqual(['ok', 'failed']);
    log.mockRestore();
  });

  it('reports a failed accept whose view was switched before the queue call rejected', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failQueue = deferQueueFailure(mockQueue);
    const list = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = list.result.current.accept(note);
    });
    // AllHistory renders one view or the other, so a List/Groups switch unmounts this hook and mounts another.
    list.unmount();
    const groups = renderHook(() => useActivityClaims());
    await act(async () => {
      failQueue(new Error('queue failed'));
      await accepting;
    });
    expect(mockReported).toEqual(['failed']);
    expect(groups.result.current.items[0]?.status).toBe('failed');
    log.mockRestore();
  });

  it('completes each Accept All group whose view was switched before it queued', async () => {
    const other = { ...note, id: 'note-two', faucetId: 'other-faucet' };
    mockClaim.safeClaimableNotes = [note, other];
    const queued = deferQueue(mockQueueMany);
    mockQueueMany.mockResolvedValueOnce('tx-2');
    const list = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = list.result.current.acceptMany([note, other]);
    });
    list.unmount();
    renderHook(() => useActivityClaims());
    await settleDeliverySenders();
    await act(async () => {
      queued('tx-1');
      await accepting;
    });
    expect(mockQueueMany).toHaveBeenCalledTimes(2);
    expect(mockReported).toEqual(['ok', 'ok']);
  });
});

describe('held claims (#1081)', () => {
  it('a claiming item whose row is held shows as held, from a session attempt and from a fresh mount alike', async () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-held', held: true });
  });

  it('a claim the user just accepted shows as held once its row holds, so its card offers Retry', async () => {
    mockQueue.mockResolvedValue('tx-held');
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    settle([{ id: 'tx-held', status: 4, held: true }]);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-held', held: true });
  });

  it('Retry on a held item requeues that row in place and starts processing, without a second claim', async () => {
    mockRequeue.mockResolvedValue(undefined);
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);
    await act(async () => {
      await result.current.retryHeld(result.current.items[0]!);
    });
    expect(mockRequeue).toHaveBeenCalledWith('tx-held');
    expect(mockQueue).not.toHaveBeenCalled();
    expect(mockStart).toHaveBeenCalled();
  });

  it('a refusal stays on the item as its message', async () => {
    mockRequeue.mockRejectedValue(new GuardianHoldRetryError(Math.floor(Date.now() / 1000) + 60));
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);
    await act(async () => {
      await result.current.retryHeld(result.current.items[0]!);
    });
    expect(result.current.items[0]?.retryError).toBe('guardianHoldRetryRefused');
  });

  it('a second Retry while the first runs does nothing, so no refusal is left behind', async () => {
    let finishFirst: () => void = () => {};
    mockRequeue
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishFirst = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('Transaction tx-held (consume) is not retryable'));
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);
    const item = result.current.items[0]!;
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.retryHeld(item);
      second = result.current.retryHeld(item);
    });
    await act(async () => {
      finishFirst();
      await Promise.all([first, second]);
    });
    expect(mockRequeue).toHaveBeenCalledTimes(1);
    // The row runs and is held again: the later hold opens with no refusal on it.
    settle([{ id: 'tx-held', status: 1 }]);
    settle([{ id: 'tx-held', status: 4, held: true }]);
    expect(result.current.items[0]).toMatchObject({ held: true });
    expect(result.current.items[0]?.retryError).toBeUndefined();
  });

  it('forgets a refusal once the claim moves on, so a later hold starts clean', async () => {
    mockRequeue.mockRejectedValue(new GuardianHoldRetryError(Math.floor(Date.now() / 1000) + 60));
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);
    await act(async () => {
      await result.current.retryHeld(result.current.items[0]!);
    });
    expect(result.current.items[0]?.retryError).toBe('guardianHoldRetryRefused');
    settle([{ id: 'tx-held', status: 0 }]);
    settle([{ id: 'tx-held', status: 4, held: true }]);
    expect(result.current.items[0]).toMatchObject({ held: true });
    expect(result.current.items[0]?.retryError).toBeUndefined();
  });

  it('a row that holds nothing settles the attempt to failed', async () => {
    mockQueue.mockResolvedValue('tx-new');
    const { result } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    settle([{ id: 'tx-new', status: 4, held: false }]);
    expect(result.current.items[0]?.status).toBe('failed');
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
});

describe('the network fee', () => {
  // No fee asset in the vault, a base fee of 100 units, and the fixture note in another token.
  const nativeRow = (balance: number): TokenBalanceData => ({
    tokenId: 'faucet-native',
    tokenSlug: 'USDCX',
    metadata: { name: 'USDCX', symbol: 'USDCX', decimals: 6 },
    balance,
    fiatPrice: 0,
    change24h: 0
  });
  const nativeNote = (id: string, amount: string): ClaimableNoteWithMetadata => ({
    ...note,
    id,
    faucetId: 'faucet-native',
    amount
  });

  beforeEach(() => {
    mockBaseFee = 100;
    mockBalances.data = [nativeRow(0)];
    mockBalances.isLoading = false;
  });
  afterEach(() => {
    mockBaseFee = null;
    mockBalances.data = [];
  });

  it('marks a transfer the account cannot pay the fee for and refuses to queue it', async () => {
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).not.toHaveBeenCalled();
    expect(result.current.items[0]?.status).toBe('pending');
  });

  it('writer fee refusal keeps Accept pending with the existing fee state', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    mockBalances.data = [nativeRow(1)];
    mockQueue.mockRejectedValueOnce(new ClaimFeeRefusedError());
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(() => useActivityClaims());
    try {
      expect(result.current.items[0]?.cannotPayFee).toBe(false);
      await act(async () => {
        await result.current.accept(note);
      });

      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
      expect(result.current.items[0]?.txId).toBeUndefined();
      expect(mockStart).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      rerender();
      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });

      mockBalances.data = [nativeRow(2)];
      rerender();
      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
      mockQueue.mockRejectedValueOnce(new ClaimFeeRefusedError());
      await act(async () => {
        await result.current.accept(note);
      });
      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
      mockBaseFee = 101;
      rerender();
      expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
      await act(async () => {
        await result.current.accept(note);
      });
      expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });
    } finally {
      log.mockRestore();
    }
  });

  it('a writer fee refusal that lands after a live refresh lets the fresh facts decide', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    mockBalances.isLoading = true;
    const failQueue = deferQueueFailure(mockQueue);
    const { result, rerender } = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(result.current.items[0]?.status).toBe('claiming');

    mockBalances.data = [nativeRow(1)];
    mockBalances.isLoading = false;
    rerender();
    await act(async () => {
      failQueue(new ClaimFeeRefusedError());
      await accepting;
    });

    expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
    expect(result.current.items[0]?.txId).toBeUndefined();
    expect(mockStart).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(2);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });
  });

  it('a partial Accept All fee refusal after a live refresh lets the fresh facts decide', async () => {
    const refused = { ...note, id: 'refused' };
    const admitted = { ...note, id: 'admitted' };
    mockClaim.safeClaimableNotes = [refused, admitted];
    mockBalances.isLoading = true;
    const queueResult = {
      committedId: 'tx-admitted',
      coveringTxIdByNoteId: new Map([[admitted.id, 'tx-admitted']]),
      feeRefusedNoteIds: [refused.id]
    };
    let releaseQueue: (queued: typeof queueResult) => void = () => {};
    mockQueueMany.mockImplementationOnce(
      () =>
        new Promise<typeof queueResult>(resolve => {
          releaseQueue = resolve;
        })
    );
    const { result, rerender } = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = result.current.acceptMany([refused, admitted]);
    });
    await settleDeliverySenders();
    expect(mockQueueMany).toHaveBeenCalledTimes(1);
    expect(result.current.items.map(item => item.status)).toEqual(['claiming', 'claiming']);

    mockBalances.data = [nativeRow(1)];
    mockBalances.isLoading = false;
    rerender();
    await act(async () => {
      releaseQueue(queueResult);
      await accepting;
    });

    expect(result.current.items.find(item => item.note.id === refused.id)).toMatchObject({
      status: 'pending',
      cannotPayFee: false
    });
    expect(result.current.items.find(item => item.note.id === admitted.id)).toMatchObject({
      status: 'claiming',
      txId: 'tx-admitted'
    });
    await act(async () => {
      await result.current.acceptMany([refused]);
    });
    expect(mockQueueMany).toHaveBeenCalledTimes(2);
    expect(mockQueueMany).toHaveBeenLastCalledWith('account', [refused], ...ACCEPTS_ALL);
    expect(result.current.items.find(item => item.note.id === refused.id)).toMatchObject({
      status: 'claiming',
      txId: 'tx-batch'
    });
  });

  it('an all-refused Accept All group after a live refresh lets the fresh facts decide', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    const other = { ...note, id: 'note-two' };
    mockClaim.safeClaimableNotes = [note, other];
    mockBalances.isLoading = true;
    const failQueue = deferQueueFailure(mockQueueMany);
    const { result, rerender } = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = result.current.acceptMany([note, other]);
    });
    await settleDeliverySenders();
    expect(mockQueueMany).toHaveBeenCalledTimes(1);
    expect(result.current.items.map(item => item.status)).toEqual(['claiming', 'claiming']);

    mockBalances.data = [nativeRow(1)];
    mockBalances.isLoading = false;
    rerender();
    await act(async () => {
      failQueue(new ClaimFeeRefusedError());
      await accepting;
    });

    expect(result.current.items.map(item => [item.status, item.cannotPayFee])).toEqual([
      ['pending', false],
      ['pending', false]
    ]);
    expect(mockStart).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.acceptMany([note, other]);
    });
    expect(mockQueueMany).toHaveBeenCalledTimes(2);
    expect(result.current.items.map(item => [item.status, item.txId])).toEqual([
      ['claiming', 'tx-batch'],
      ['claiming', 'tx-batch']
    ]);
  });

  it('a late writer refusal after the note left the live list leaves no card', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    mockBalances.data = [nativeRow(1)];
    const failQueue = deferQueueFailure(mockQueue);
    const { result, rerender, unmount } = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = result.current.accept(note);
    });
    expect(result.current.items[0]?.status).toBe('claiming');

    mockClaim.safeClaimableNotes = [];
    rerender();
    await act(async () => {
      failQueue(new ClaimFeeRefusedError());
      await accepting;
    });

    expect(result.current.items).toEqual([]);
    unmount();
    const remounted = renderHook(() => useActivityClaims());
    expect(remounted.result.current.items).toEqual([]);
    remounted.unmount();
  });

  it('a late writer refusal after a refresh marked the note unavailable keeps it unavailable', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    mockBalances.isLoading = true;
    const failQueue = deferQueueFailure(mockQueue);
    const { result, rerender } = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = result.current.accept(note);
    });
    expect(result.current.items[0]?.status).toBe('claiming');

    mockClaim.invalidNoteIds = new Set([note.id]);
    mockBalances.data = [nativeRow(1)];
    mockBalances.isLoading = false;
    rerender();
    await act(async () => {
      failQueue(new ClaimFeeRefusedError());
      await accepting;
    });

    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]?.status).toBe('unavailable');
  });

  it('late Accept All refusals after the notes left the live list leave no cards', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/claim-fee')>(
      'lib/miden/transaction/claim-fee'
    );
    const refused = { ...note, id: 'refused' };
    const admitted = { ...note, id: 'admitted' };
    mockClaim.safeClaimableNotes = [refused, admitted];
    mockBalances.data = [nativeRow(1)];
    const queueResult = {
      committedId: 'tx-admitted',
      coveringTxIdByNoteId: new Map([[admitted.id, 'tx-admitted']]),
      feeRefusedNoteIds: [refused.id]
    };
    let releaseQueue: (queued: typeof queueResult) => void = () => {};
    mockQueueMany.mockImplementationOnce(
      () =>
        new Promise<typeof queueResult>(resolve => {
          releaseQueue = resolve;
        })
    );
    const partial = renderHook(() => useActivityClaims());
    let accepting: Promise<void> = Promise.resolve();
    act(() => {
      accepting = partial.result.current.acceptMany([refused, admitted]);
    });
    await settleDeliverySenders();
    mockClaim.safeClaimableNotes = [admitted];
    partial.rerender();
    await act(async () => {
      releaseQueue(queueResult);
      await accepting;
    });

    expect(partial.result.current.items.find(item => item.note.id === refused.id)).toBeUndefined();
    expect(partial.result.current.items.find(item => item.note.id === admitted.id)).toMatchObject({
      status: 'claiming',
      txId: 'tx-admitted'
    });
    partial.unmount();

    __resetActivityClaimsForTest();
    const other = { ...note, id: 'note-two' };
    mockClaim.safeClaimableNotes = [note, other];
    const failQueue = deferQueueFailure(mockQueueMany);
    const allRefused = renderHook(() => useActivityClaims());
    act(() => {
      accepting = allRefused.result.current.acceptMany([note, other]);
    });
    await settleDeliverySenders();
    mockClaim.safeClaimableNotes = [];
    allRefused.rerender();
    await act(async () => {
      failQueue(new ClaimFeeRefusedError());
      await accepting;
    });

    expect(allRefused.result.current.items).toEqual([]);
    allRefused.unmount();
  });

  it('a writer fee refusal survives a view remount until a live refresh', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    mockBalances.data = [nativeRow(1)];
    mockQueue.mockRejectedValueOnce(new ClaimFeeRefusedError());
    const list = renderHook(() => useActivityClaims());
    expect(list.result.current.items[0]?.cannotPayFee).toBe(false);
    await act(async () => {
      await list.result.current.accept(note);
    });
    expect(list.result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
    expect(list.result.current.items[0]?.txId).toBeUndefined();

    list.unmount();
    const groups = renderHook(() => useActivityClaims());
    expect(groups.result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: true });
    expect(groups.result.current.items[0]?.txId).toBeUndefined();
    await act(async () => {
      await groups.result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();

    mockBalances.data = [nativeRow(2)];
    groups.rerender();
    expect(groups.result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
    expect(groups.result.current.items[0]?.txId).toBeUndefined();
    await act(async () => {
      await groups.result.current.accept(note);
    });
    expect(groups.result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-one' });
    groups.unmount();
  });

  it('Accept All applies partial fee refusals per note and continues', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    mockBalances.data = [nativeRow(1)];
    const refused = { ...note, id: 'refused', carriesMoreAssets: true };
    const admitted = { ...note, id: 'admitted', carriesMoreAssets: false };
    const covered = { ...note, id: 'covered', carriesMoreAssets: false };
    const allRefused = { ...note, id: 'all-refused', faucetId: 'other-faucet' };
    const later = { ...note, id: 'later', faucetId: 'last-faucet' };
    mockClaim.safeClaimableNotes = [refused, admitted, covered, allRefused, later];
    mockQueueMany
      .mockResolvedValueOnce({
        committedId: 'tx-admitted',
        coveringTxIdByNoteId: new Map([
          [admitted.id, 'tx-admitted'],
          [covered.id, 'tx-covered']
        ]),
        feeRefusedNoteIds: [refused.id]
      })
      .mockRejectedValueOnce(new ClaimFeeRefusedError())
      .mockResolvedValueOnce('tx-later');
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const actualShortfalls =
      jest.requireActual<typeof import('lib/miden/fees/spendable')>('lib/miden/fees/spendable').claimFeeShortfalls;
    let laterAhead: unknown;
    jest.mocked(claimFeeShortfalls).mockImplementation((transactions, ahead, ...context) => {
      if (transactions[0]?.[0] === later) laterAhead = [...ahead];
      return actualShortfalls(transactions, ahead, ...context);
    });
    const { result, rerender } = renderHook(() => useActivityClaims());
    try {
      await act(async () => {
        await result.current.acceptMany(mockClaim.safeClaimableNotes);
      });

      for (const id of [refused.id, allRefused.id]) {
        const item = result.current.items.find(candidate => candidate.note.id === id);
        expect(item).toMatchObject({ status: 'pending', cannotPayFee: true });
        expect(item?.txId).toBeUndefined();
      }
      expect(result.current.items.find(item => item.note.id === admitted.id)).toMatchObject({
        status: 'claiming',
        txId: 'tx-admitted'
      });
      expect(result.current.items.find(item => item.note.id === covered.id)).toMatchObject({
        status: 'claiming',
        txId: 'tx-covered'
      });
      expect(result.current.items.find(item => item.note.id === later.id)).toMatchObject({
        status: 'claiming',
        txId: 'tx-later'
      });
      expect(laterAhead).toEqual([admitted, covered]);
      expect(mockQueueMany).toHaveBeenCalledTimes(3);
      expect(mockStart).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();

      mockClaim.safeClaimableNotes = mockClaim.safeClaimableNotes.map(note => ({ ...note, receivedAt: 123 }));
      rerender();
      expect(result.current.items.find(item => item.note.id === refused.id)).toMatchObject({
        status: 'pending',
        cannotPayFee: false
      });
    } finally {
      jest.mocked(claimFeeShortfalls).mockImplementation(actualShortfalls);
      log.mockRestore();
    }
  });

  it('held Retry renders localized fee refusal without processing', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    const refusal = new ClaimFeeRefusedError();
    mockFeeCopy = 'localized-fee-copy';
    mockBalances.data = [nativeRow(1)];
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    mockRequeue.mockRejectedValueOnce(refusal);
    const { result } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-held', status: 4, held: true }]);

    await act(async () => {
      await result.current.retryHeld(result.current.items[0]!);
    });

    expect(result.current.items[0]?.retryError).toBe('localized-fee-copy');
    expect(result.current.items[0]?.retryError).not.toBe(refusal.message);
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.retryHeld(result.current.items[0]!);
    });
    expect(mockRequeue).toHaveBeenCalledTimes(2);
  });

  it("withholds a failed claim's Retry the same way", async () => {
    mockClaim.retriableNoteIds.add(note.id);
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items[0]).toMatchObject({ status: 'failed', cannotPayFee: true });
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it('lets a new wallet accept its first USDCX, which pays its own fee', async () => {
    const first = nativeNote('first-usdcx', '1000000');
    mockClaim.safeClaimableNotes = [first];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
    await act(async () => {
      await result.current.accept(first);
    });
    expect(mockQueue).toHaveBeenCalledWith('account', first, ...ACCEPTS);
  });

  it('counts the fee asset of a claim the queue runs first', async () => {
    // An auto-consume of the faucet's USDCX, still running, pays for a token claimed after it.
    const queued = { ...nativeNote('queued-usdcx', '1000000'), isBeingClaimed: true, claimingTxId: 'tx-auto' };
    mockClaim.safeClaimableNotes = [queued, note];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items.find(item => item.note.id === note.id)).toMatchObject({
      status: 'pending',
      cannotPayFee: false
    });
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledWith('account', note, ...ACCEPTS);
  });

  it('admits a card when a queued USDCX claim is listed after it', () => {
    // 150 covers little more than that claim's own fee, which is not charged against the card: the queue may run
    // either first.
    const queued = { ...nativeNote('queued-usdcx', '150'), isBeingClaimed: true, claimingTxId: 'tx-auto' };
    mockClaim.safeClaimableNotes = [note, queued];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items.find(item => item.note.id === note.id)).toMatchObject({
      status: 'pending',
      cannotPayFee: false
    });
  });

  it('reads the queued claims once per change, not once per card', () => {
    const cards = Array.from({ length: 50 }, (_, index) => ({ ...note, id: `card-${index}` }));
    const queued = Array.from({ length: 50 }, (_, index) => ({
      ...note,
      id: `queued-${index}`,
      isBeingClaimed: true,
      claimingTxId: `tx-${index}`
    }));
    mockClaim.safeClaimableNotes = [...cards, ...queued];
    jest.mocked(claimFeeShortfalls).mockClear();
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useActivityClaims();
    });
    expect(jest.mocked(claimFeeShortfalls).mock.calls.length).toBeLessThanOrEqual(renders);
    // No fee asset anywhere, so every card is refused.
    expect(result.current.items.filter(item => item.cannotPayFee === true)).toHaveLength(50);
  });

  it('fails open until balances first land', async () => {
    // Until then the rows are a zero placeholder, which would refuse every claim.
    mockBalances.isLoading = true;
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items[0]).toMatchObject({ status: 'pending', cannotPayFee: false });
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
  });

  it('Accept All queues the groups after a USDCX group it queued, whatever that group leaves after its fee', async () => {
    // 150 pays the USDCX transaction's own fee of at least 100 and leaves less than another, which is not simulated.
    const dust = nativeNote('dust-usdcx', '150');
    const other = { ...note, id: 'note-other', faucetId: 'faucet-other' };
    mockClaim.safeClaimableNotes = [note, dust, other];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.cannotPayFee([note, dust, other])).toBe(false);

    await act(async () => {
      await result.current.acceptMany([note, dust, other]);
    });
    expect(mockQueueMany.mock.calls.map(call => call[1])).toEqual([[dust], [note], [other]]);
    expect(result.current.items.map(item => [item.note.id, item.status])).toEqual([
      ['note-one', 'claiming'],
      ['dust-usdcx', 'claiming'],
      ['note-other', 'claiming']
    ]);
  });

  it('Accept All refuses the groups after a USDCX group whose queue write failed', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const usdcx = nativeNote('usdcx', '1000000');
    mockClaim.safeClaimableNotes = [note, usdcx];
    mockQueueMany.mockRejectedValueOnce(new Error('Queue failed'));
    const { result } = renderHook(() => useActivityClaims());

    await act(async () => {
      await result.current.acceptMany([note, usdcx]);
    });
    // The failed write delivers no USDCX, so the token claim after it is certain to fail on the fee.
    expect(mockQueueMany).toHaveBeenCalledTimes(1);
    expect(mockQueueMany).toHaveBeenCalledWith('account', [usdcx], ...ACCEPTS_ALL);
    expect(mockStart).not.toHaveBeenCalled();
    expect(result.current.items.map(item => [item.note.id, item.status])).toEqual([
      ['note-one', 'pending'],
      ['usdcx', 'failed']
    ]);
    log.mockRestore();
  });

  it('Accept All with no fee asset anywhere queues nothing and starts no processing', async () => {
    const other = { ...note, id: 'note-other', faucetId: 'faucet-other' };
    mockClaim.retriableNoteIds.add(other.id);
    mockClaim.safeClaimableNotes = [note, other];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.cannotPayFee([note, other])).toBe(true);

    await act(async () => {
      await result.current.acceptMany([note, other]);
    });
    expect(mockQueueMany).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    // Each note is back where it was: pending, and the failed one still failed.
    expect(result.current.items.map(item => [item.note.id, item.status])).toEqual([
      ['note-one', 'pending'],
      ['note-other', 'failed']
    ]);
  });
});

describe('live claim failures through PendingActivityCard and Notice', () => {
  const advance = (ms: number) => act(() => jest.advanceTimersByTime(ms));
  const open = () => fireEvent.click(screen.getByRole('button', { expanded: false }));
  const click = async (name: string) => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name }));
    });
  };
  const held = () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    const view = render(React.createElement(ClaimCards));
    settle([{ id: 'tx-held', status: 4, held: true }]);
    return view;
  };
  it('carries an exact root guard through the held retry card and notice', async () => {
    const error = new Error('private guard text');
    annotatePendingRetry(error, 'guardian_hold');
    mockRequeue.mockRejectedValueOnce(error);
    held();
    await click('retry');
    advance(1000);
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_pending_activity_retry_failed', 'notice', {
      kind: 'pending_retry',
      pendingRetryReason: 'guardian_hold'
    });
    expect(mockRequeue).toHaveBeenCalledTimes(1);
    expect(mockStart).not.toHaveBeenCalled();
  });
  const expectRawReport = () =>
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      ['raw_pending_activity_retry_failed', 'notice', { kind: 'pending_retry', pendingRetryReason: 'unexpected' }]
    ]);
  const observeHeldCard = () => {
    let retryHeld: (() => Promise<void>) | undefined;
    const commits: Array<{
      failure: ReturnType<typeof useActivityClaims>['items'][number]['failure'];
      tone: string | null;
    }> = [];
    function ObservedClaimCard() {
      const claims = useActivityClaims();
      const item = claims.items[0]!;
      retryHeld = () => claims.retryHeld(item);
      return React.createElement(
        React.Profiler,
        {
          id: 'held-claim-card',
          onRender: () => {
            commits.push({
              failure: item.failure,
              tone: screen.queryByTestId('pending-activity-hint')?.getAttribute('data-tone') ?? null
            });
          }
        },
        React.createElement(PendingActivityCard, {
          key: `${claims.account.publicKey}|${mockEndpoint.rpc}|${mockEndpoint.network}|${item.note.id}`,
          item,
          onAccept: claims.accept,
          onRetryHeld: claims.retryHeld
        })
      );
    }
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
    render(React.createElement(ObservedClaimCard));
    settle([{ id: 'tx-held', status: 4, held: true }]);
    return {
      commits,
      retry: async () => {
        await act(async () => {
          if (!retryHeld) throw new Error('No mounted held claim');
          await retryHeld();
        });
      }
    };
  };

  beforeAll(() => Object.defineProperty(window, 'scrollTo', { value: () => {}, writable: true }));
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    mockBalances.data = [];
    mockBalances.isLoading = false;
    mockBaseFee = null;
    localStorage.clear();
    resetActivityReadState();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(['activityAcceptTransfer', 'Accept All'])(
    'reports the real %s queue catch by its displayed fixed key after the Notice dwell',
    async action => {
      const privateMessage = 'IndexedDB queue rejected 0x1234567890abcdef1234567890abcdef, 1234.5678 private-canary';
      mockQueue.mockRejectedValueOnce(new Error(privateMessage));
      mockQueueMany.mockRejectedValueOnce(new Error(privateMessage));
      render(React.createElement(ClaimCards));
      open();
      await click(action);

      expect(action === 'Accept All' ? mockQueueMany : mockQueue).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
      expect(screen.getByRole('button', { name: 'retry' })).toBeEnabled();
      expect(mockStart).not.toHaveBeenCalled();
      advance(999);
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      advance(1);
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
        [
          'noteClaimFailedRetry',
          'notice',
          {
            kind: 'note_claim',
            noteClaimFailureOrigin: action === 'Accept All' ? 'queue_batch' : 'queue_single',
            uiFailureKind: 'storage'
          }
        ]
      ]);
      const reported = JSON.stringify(jest.mocked(reportUserVisibleError).mock.calls);
      for (const value of [privateMessage, '1234.5678', 'private-canary', '0x1234567890abcdef1234567890abcdef']) {
        expect(reported).not.toContain(value);
      }
      advance(5000);
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    }
  );

  it('reports a failed claim only once the Guardian hold it showed is over (#2060)', async () => {
    const proven = (candidateKept?: true): MockRow => ({
      id: 'tx-one',
      status: 3,
      stage: 'submitting',
      type: 'consume',
      neverCommittedAt: 2,
      error: 'The network confirmed this transaction never went through, so nothing moved. It is safe to retry.',
      submitEvidence: [
        {
          attemptId: 'a1',
          capturedAt: Math.floor(Date.now() / 1000) - 60,
          source: 'stage',
          verdict: 'never-committed',
          candidateKept
        }
      ]
    });
    render(React.createElement(ClaimCards));
    open();
    await click('activityAcceptTransfer');
    settle([proven(true)]);
    advance(1000);
    expect(screen.getByTestId('pending-activity-submission')).toHaveTextContent('submissionProvenHeldByGuardian');
    expect(screen.getByTestId('pending-activity-hint')).not.toHaveTextContent('noteClaimFailedRetry');
    expect(jest.mocked(reportUserVisibleError).mock.calls.map(([id]) => id)).toEqual(['guardianHoldNotice']);

    settle([proven()]);
    advance(1000);
    expect(screen.queryByTestId('pending-activity-submission')).toBeNull();
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
    expect(jest.mocked(reportUserVisibleError).mock.calls.map(([id]) => id)).toEqual([
      'guardianHoldNotice',
      'noteClaimFailedRetry'
    ]);
  });

  it('settles a stale claim card and only enables Retry after the Guardian hold clears', async () => {
    const txId = 'tx-interrupted';
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: txId }];
    render(React.createElement(ClaimCards));
    open();

    settle([{ id: txId, status: 1, type: 'consume' }]);
    expect(screen.getByRole('button', { name: 'activityAcceptingTransfer' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();

    const capturedAt = Math.floor(Date.now() / 1000) - GUARDIAN_PENDING_HOLD_SEC + 30;
    settle([
      {
        id: txId,
        status: 3,
        type: 'consume',
        error: 'Transaction was interrupted when the browser closed',
        submitEvidence: [{ attemptId: 'interrupted', capturedAt, source: 'stage', candidateKept: true }]
      }
    ]);
    expect(screen.queryByRole('button', { name: 'activityAcceptingTransfer' })).not.toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'retry' });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByTestId('guardian-hold-notice')).toHaveTextContent('guardianHoldNotice');
    await click('Accept All');
    expect(mockQueueMany).not.toHaveBeenCalled();
    expect(mockQueue).not.toHaveBeenCalled();

    advance(31_000);
    expect(screen.queryByTestId('guardian-hold-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
    expect(screen.getByRole('button', { name: 'retry' })).toBeEnabled();
  });

  it('reports a real queued attempt whose watched row becomes failed while mounted', async () => {
    render(React.createElement(ClaimCards));
    open();
    await click('activityAcceptTransfer');
    expect(screen.getByRole('button', { name: 'activityAcceptingTransfer' })).toHaveAttribute('aria-busy', 'true');
    advance(1000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    settle([{ id: 'tx-one', status: 3, held: false }]);
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
    advance(999);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      [
        'noteClaimFailedRetry',
        'notice',
        {
          kind: 'note_claim',
          noteClaimFailureOrigin: 'transaction_row',
          uiFailureKind: 'unavailable'
        }
      ]
    ]);
  });

  it('classifies an owned watched row once from its own raw failure', async () => {
    const rawError = 'IndexedDB failed for 0x1234567890abcdef1234567890abcdef, 1234.5678 private-canary';
    render(React.createElement(ClaimCards));
    open();
    await click('activityAcceptTransfer');
    const row = { id: 'tx-one', status: 3, held: false, error: 'Please retry', rawError };
    settle([row]);
    advance(1000);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      [
        'noteClaimFailedRetry',
        'notice',
        {
          kind: 'note_claim',
          noteClaimFailureOrigin: 'transaction_row',
          uiFailureKind: 'storage'
        }
      ]
    ]);
    settle([{ ...row }]);
    advance(2000);
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    const reported = JSON.stringify(jest.mocked(reportUserVisibleError).mock.calls);
    for (const value of [
      rawError,
      'Please retry',
      '1234.5678',
      'private-canary',
      '0x1234567890abcdef1234567890abcdef'
    ]) {
      expect(reported).not.toContain(value);
    }
  });

  it.each(['activityAcceptTransfer', 'Accept All'])(
    'keeps the %s writer fee refusal warning silent rather than reporting every catch',
    async action => {
      mockQueue.mockRejectedValueOnce(new ClaimFeeRefusedError());
      mockQueueMany.mockRejectedValueOnce(new ClaimFeeRefusedError());
      render(React.createElement(ClaimCards));
      open();
      await click(action);
      expect(action === 'Accept All' ? mockQueueMany : mockQueue).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('pending-activity-fee-notice')).toHaveAttribute('data-tone', 'warning');
      expect(screen.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
      expect(screen.getByTestId('pending-activity-hint')).toHaveAttribute('data-tone', 'neutral');
      advance(5000);
      expect(reportUserVisibleError).not.toHaveBeenCalled();
    }
  );

  it.each(['Guardian still holds the claim', 'insufficientFeeAsset'])(
    'reports a held Retry Error by its fixed producer site, independent of raw text: %s',
    async message => {
      mockRequeue.mockRejectedValueOnce(new Error(message));
      held();
      await click('retry');
      expect(mockRequeue).toHaveBeenCalledWith('tx-held');
      expect(mockQueue).not.toHaveBeenCalled();
      expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent(message);
      expect(screen.getByTestId('pending-activity-hint')).toHaveAttribute('data-tone', 'negative');
      expect(mockStart).not.toHaveBeenCalled();
      advance(999);
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      advance(1);
      expectRawReport();
    }
  );

  it('reports the typed held Retry fee refusal by its key despite localized text', async () => {
    mockFeeCopy = 'localized fee refusal';
    mockRequeue.mockRejectedValueOnce(new ClaimFeeRefusedError());
    held();
    await click('retry');
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('localized fee refusal');
    expect(mockStart).not.toHaveBeenCalled();
    advance(999);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['insufficientFeeAsset', 'notice']]);
  });

  it('keeps first-loaded retriable data silent through a detail refresh and reopen', () => {
    mockClaim.retriableNoteIds = new Set([note.id]);
    const first = render(React.createElement(ClaimCards));
    open();
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
    advance(500);
    mockClaim.safeClaimableNotes = [{ ...note, receivedAt: 123 }];
    first.rerender(React.createElement(ClaimCards));
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    first.unmount();
    render(React.createElement(ClaimCards));
    open();
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it.each(['activityAcceptTransfer', 'Accept All'])(
    'keeps a failed %s attempt restored from the per-account slot silent on a later card mount',
    async action => {
      mockQueue.mockRejectedValueOnce(new Error('Queue refused'));
      mockQueueMany.mockRejectedValueOnce(new Error('Batch queue refused'));
      const first = render(React.createElement(ClaimCards));
      await click(action);
      expect(screen.getByRole('button', { name: 'retry' })).toBeInTheDocument();
      first.unmount();
      render(React.createElement(ClaimCards));
      open();
      expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('noteClaimFailedRetry');
      advance(5000);
      expect(reportUserVisibleError).not.toHaveBeenCalled();
    }
  );

  it('cancels a held Retry refusal on recovery and does not revive it on a later hold', async () => {
    mockRequeue.mockRejectedValueOnce(new Error('Guardian still holds the claim'));
    held();
    await click('retry');
    advance(999);
    settle([{ id: 'tx-held', status: 0 }]);
    expect(screen.getByTestId('pending-activity-hint')).toHaveAttribute('data-tone', 'neutral');
    settle([{ id: 'tx-held', status: 4, held: true }]);
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('transactionNotConfirmedHint');
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('cancels the old refusal while Retry is running and lets a later refusal start another dwell', async () => {
    let finish: () => void = () => {};
    mockRequeue.mockRejectedValueOnce(new Error('First refusal')).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    held();
    await click('retry');
    advance(999);
    await click('retry');
    expect(screen.getByTestId('pending-activity-hint')).toHaveAttribute('data-tone', 'neutral');
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => finish());
    mockRequeue.mockRejectedValueOnce(new Error('Later refusal'));
    await click('retry');
    advance(999);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expectRawReport();
  });

  it('keeps one raw Retry dwell while the same held note refreshes its details', async () => {
    mockRequeue.mockRejectedValueOnce(new Error('Guardian still holds the claim'));
    const view = held();
    await click('retry');
    advance(500);
    mockClaim.safeClaimableNotes = mockClaim.safeClaimableNotes.map(value => ({ ...value, receivedAt: 123 }));
    view.rerender(React.createElement(ClaimCards));
    expect(screen.getByText('activityReceivedOn')).toBeInTheDocument();
    advance(499);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expectRawReport();
    advance(5000);
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('restarts an unfinished dwell for a new same-ID Retry failure with no committed clear', async () => {
    mockRequeue.mockImplementation(() => Promise.reject(new Error('Guardian still holds the claim')));
    const { commits, retry } = observeHeldCard();
    await retry();
    const firstFailure = commits[commits.length - 1]?.failure;
    const cardToggle = screen.getByRole('button', { expanded: true });
    expect(firstFailure).toMatchObject({ id: 'raw_pending_activity_retry_failed' });
    advance(900);
    expect(reportUserVisibleError).not.toHaveBeenCalled();

    const beforeSecond = commits.length;
    await retry();
    const secondFailure = commits[commits.length - 1]?.failure;
    const secondCommits = commits.slice(beforeSecond);
    expect(mockRequeue).toHaveBeenCalledTimes(2);
    expect(secondFailure).not.toBe(firstFailure);
    expect(secondFailure).toEqual(firstFailure);
    expect(secondCommits).not.toHaveLength(0);
    for (const commit of secondCommits) {
      expect(commit.failure).toBe(secondFailure);
      expect(commit.tone).toBe('negative');
    }
    expect(screen.getByRole('button', { expanded: true })).toBe(cardToggle);
    advance(999);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expectRawReport();
    advance(5000);
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('reports another same-ID Retry failure after its own dwell when the first already reported', async () => {
    mockRequeue.mockImplementation(() => Promise.reject(new Error('Guardian still holds the claim')));
    const { commits, retry } = observeHeldCard();
    await retry();
    const firstFailure = commits[commits.length - 1]?.failure;
    const cardToggle = screen.getByRole('button', { expanded: true });
    expect(firstFailure).toMatchObject({ id: 'raw_pending_activity_retry_failed' });
    advance(1000);
    expectRawReport();

    const beforeSecond = commits.length;
    await retry();
    const secondFailure = commits[commits.length - 1]?.failure;
    const secondCommits = commits.slice(beforeSecond);
    expect(mockRequeue).toHaveBeenCalledTimes(2);
    expect(secondFailure).not.toBe(firstFailure);
    expect(secondFailure).toEqual(firstFailure);
    expect(secondCommits).not.toHaveLength(0);
    for (const commit of secondCommits) {
      expect(commit.failure).toBe(secondFailure);
      expect(commit.tone).toBe('negative');
    }
    expect(screen.getByRole('button', { expanded: true })).toBe(cardToggle);
    advance(999);
    expectRawReport();
    advance(1);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      ['raw_pending_activity_retry_failed', 'notice', { kind: 'pending_retry', pendingRetryReason: 'unexpected' }],
      ['raw_pending_activity_retry_failed', 'notice', { kind: 'pending_retry', pendingRetryReason: 'unexpected' }]
    ]);
    advance(5000);
    expect(reportUserVisibleError).toHaveBeenCalledTimes(2);
  });

  it('cancels a refusal when its card unmounts and does not replay it when the card is restored', async () => {
    mockRequeue.mockRejectedValueOnce(new Error('Guardian still holds the claim'));
    const view = held();
    await click('retry');
    advance(999);
    view.rerender(React.createElement(ClaimCards, { showCards: false }));
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    view.rerender(React.createElement(ClaimCards));
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('Guardian still holds the claim');
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('does not carry live eligibility into another account with the same restored failed note', async () => {
    mockQueue.mockRejectedValueOnce(new Error('Queue refused'));
    const view = render(React.createElement(ClaimCards));
    open();
    await click('activityAcceptTransfer');
    advance(999);
    mockClaim.account = { publicKey: 'account-other' };
    mockClaim.retriableNoteIds = new Set([note.id]);
    view.rerender(React.createElement(ClaimCards));
    open();
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    mockClaim.account = { publicKey: 'account' };
    view.rerender(React.createElement(ClaimCards));
    open();
    advance(5000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('lets a local Retry on a first-loaded failed note create a fresh episode', async () => {
    mockClaim.retriableNoteIds = new Set([note.id]);
    mockQueue.mockRejectedValueOnce(new Error('Queue refused'));
    render(React.createElement(ClaimCards));
    open();
    advance(1000);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await click('retry');
    advance(999);
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    advance(1);
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([
      [
        'noteClaimFailedRetry',
        'notice',
        { kind: 'note_claim', noteClaimFailureOrigin: 'queue_single', uiFailureKind: 'unknown' }
      ]
    ]);
  });
});

describe('proof submission feedback on Activity claims (#1689)', () => {
  it('shows a stored refusal on the claim and does not resubmit while reading it', async () => {
    mockRequeue.mockClear();
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-refused' }];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    settle([
      {
        id: 'tx-refused',
        status: 3,
        held: true,
        stage: 'submitting',
        type: 'consume',
        mayHaveSubmitted: true,
        error:
          'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: invalid request parameters'
      }
    ]);

    expect(mockRequeue).not.toHaveBeenCalled();
    expect(result.current.items[0]).toMatchObject({
      status: 'claiming',
      held: true,
      submission: { kind: 'rejected', messageKey: 'submissionRejectedByNetwork' }
    });

    settle([
      {
        id: 'tx-refused',
        status: 2,
        completedAt: 8,
        stage: 'submitting',
        type: 'consume',
        error: "Transaction 0xabc was accepted into the node's mempool at block 9 but the local store update failed."
      }
    ]);
    expect(result.current.items[0]?.submission).toBeUndefined();
    expect(result.current.items[0]).not.toMatchObject({ held: true });
    expect(mockRequeue).not.toHaveBeenCalled();
  });

  it('shows no refusal on a held claim the reconciler still judges, then shows it once nothing is left (#2060)', async () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-judged' }];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    const refused: MockRow = {
      id: 'tx-judged',
      status: 3,
      stage: 'submitting',
      type: 'consume',
      mayHaveSubmitted: true,
      error:
        'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: invalid request parameters'
    };
    const checkable: ISubmitEvidence = {
      attemptId: 'a1',
      capturedAt: 1,
      source: 'stage',
      transactionId: '0x01',
      initialCommitment: '0x02',
      finalCommitment: '0x03',
      initialNonce: '4',
      outputNoteIds: ['0x05'],
      nullifiers: [],
      refBlock: 100,
      refBlockCommitment: '0x06'
    };
    settle([{ ...refused, held: true, submitEvidence: [checkable] }]);

    expect(result.current.items[0]).toMatchObject({ status: 'claiming', held: true });
    expect(result.current.items[0]?.submission).toBeUndefined();

    settle([{ ...refused, held: false, neverCommittedAt: 2 }]);
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'rejected' });
  });

  it('fails a claim the reconciler gave up on with its refusal, as Activity reads it (#2060)', async () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-unresolvable' }];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    settle([
      {
        id: 'tx-unresolvable',
        status: 3,
        stage: 'submitting',
        type: 'consume',
        mayHaveSubmitted: true,
        error:
          'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: invalid request parameters',
        submitEvidence: [{ attemptId: 'a1', capturedAt: 1, source: 'stage', verdict: 'unresolvable' }]
      }
    ]);

    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'rejected' });
  });

  it('says a proven claim cannot be retried yet while the Guardian holds its candidate (#2060)', async () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-proven' }];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    settle([
      {
        id: 'tx-proven',
        status: 3,
        stage: 'submitting',
        type: 'consume',
        neverCommittedAt: 2,
        error: 'The network confirmed this transaction never went through, so nothing moved. It is safe to retry.',
        submitEvidence: [
          {
            attemptId: 'a1',
            capturedAt: Math.floor(Date.now() / 1000) - 60,
            source: 'stage',
            verdict: 'never-committed',
            candidateKept: true
          }
        ]
      }
    ]);

    expect(result.current.items[0]?.submission).toMatchObject({
      kind: 'guardianHold',
      messageKey: 'submissionProvenHeldByGuardian'
    });
  });

  it('shows a failed claim with no submission verdict when the stored submit error is unrecognized', async () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-unrecognized' }];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    settle([
      {
        id: 'tx-unrecognized',
        status: 3,
        stage: 'submitting',
        type: 'consume',
        mayHaveSubmitted: true,
        error: 'Note is invalid'
      }
    ]);

    expect(result.current.items[0]).toMatchObject({ status: 'failed' });
    expect(result.current.items[0]?.submission).toBeUndefined();
  });
});

describe('a failed claim follows its row (#2060)', () => {
  const REFUSAL =
    'failed to submit proven transaction: RPC error: grpc request failed for submit_proven_transaction: invalid request parameters';
  const nowSec = () => Math.floor(Date.now() / 1000);
  const proven = (id: string, evidence: Partial<ISubmitEvidence> = {}): MockRow => ({
    id,
    status: 3,
    stage: 'submitting',
    type: 'consume',
    neverCommittedAt: 2,
    error: 'The network confirmed this transaction never went through, so nothing moved. It is safe to retry.',
    rawError: REFUSAL,
    submitEvidence: [
      {
        attemptId: 'a1',
        capturedAt: nowSec() - 60,
        source: 'stage',
        verdict: 'never-committed',
        candidateKept: true,
        ...evidence
      }
    ]
  });
  const accepted = async () => {
    const view = renderHook(() => useActivityClaims());
    await act(async () => {
      await view.result.current.accept(note);
    });
    return view;
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('drops the hold notice of a claim this session started once the Guardian lets go of the candidate', async () => {
    const { result } = await accepted();
    const watching = latestSubscription();
    settle([proven('tx-one')]);
    expect(result.current.items[0]).toMatchObject({
      status: 'failed',
      txId: 'tx-one',
      submission: { kind: 'guardianHold', messageKey: 'submissionProvenHeldByGuardian' }
    });

    expect(watching.unsubscribe).not.toHaveBeenCalled();
    settle([proven('tx-one', { candidateKept: undefined })]);
    expect(result.current.items[0]).toMatchObject({ status: 'failed', submission: { kind: 'rejected' } });
    expect(watching.unsubscribe).not.toHaveBeenCalled();
  });

  it('keeps one failure across the re-reads, so its card restarts no report', async () => {
    const { result } = await accepted();
    settle([proven('tx-one')]);
    const { failure } = result.current.items[0]!;
    expect(failure).toBeDefined();

    settle([proven('tx-one', { candidateKept: undefined })]);
    expect(result.current.items[0]?.failure).toBe(failure);
  });

  it('names when the hold on a failed claim clears, and stops at its deadline', async () => {
    jest.useFakeTimers();
    const { result } = await accepted();
    const capturedAt = nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30;
    settle([proven('tx-one', { capturedAt })]);
    expect(result.current.items[0]?.holdUntil).toBe(capturedAt + GUARDIAN_PENDING_HOLD_SEC);

    act(() => {
      jest.advanceTimersByTime(31_000);
    });
    expect(result.current.items[0]).toMatchObject({ status: 'failed' });
    expect(result.current.items[0]?.holdUntil).toBeUndefined();
  });

  it.each([
    ['forward past the deadline', (capturedAt: number) => capturedAt + GUARDIAN_PENDING_HOLD_SEC + 60],
    ['back behind the evidence', (capturedAt: number) => capturedAt - 60]
  ])('ends the hold within a second of a clock stepped %s, as its countdown does', async (_label, steppedToSec) => {
    jest.useFakeTimers();
    const { result } = await accepted();
    const capturedAt = nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30;
    settle([proven('tx-one', { capturedAt })]);
    expect(result.current.items[0]?.holdUntil).toBe(capturedAt + GUARDIAN_PENDING_HOLD_SEC);

    jest.setSystemTime(steppedToSec(capturedAt) * 1000);
    act(() => {
      jest.advanceTimersByTime(1_000);
    });
    expect(result.current.items[0]?.holdUntil).toBeUndefined();
  });

  it('reads the hold again every second without rebuilding the items while nothing moved', async () => {
    jest.useFakeTimers();
    const { result } = await accepted();
    settle([proven('tx-one', { capturedAt: nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30 })]);
    const { items } = result.current;

    act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(result.current.items).toBe(items);
  });

  describe('on a claim that holds its notes', () => {
    const heldRow = (evidence: Partial<ISubmitEvidence> = {}): MockRow => ({
      id: 'tx-held',
      status: 4,
      type: 'consume',
      held: true,
      submitEvidence: [
        {
          attemptId: 'a1',
          capturedAt: nowSec() - 60,
          source: 'stage',
          candidateKept: true,
          ...evidence
        }
      ]
    });
    const claiming = async () => {
      mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-held' }];
      const view = renderHook(() => useActivityClaims());
      await latestSubscription().query();
      return view;
    };

    it('names when the hold clears, so its card can turn Retry off', async () => {
      const { result } = await claiming();
      const row = heldRow();
      settle([row]);

      expect(result.current.items[0]).toMatchObject({
        held: true,
        holdUntil: row.submitEvidence![0]!.capturedAt + GUARDIAN_PENDING_HOLD_SEC
      });
    });

    it('names no hold on a row still running, whatever its evidence says', async () => {
      const { result } = await claiming();
      settle([{ ...heldRow(), status: 1 }]);

      expect(result.current.items[0]?.holdUntil).toBeUndefined();
    });

    it('drops a refusal that met the hold when the hold ends, though the claim is still held', async () => {
      mockRequeue.mockRejectedValue(new GuardianHoldRetryError(nowSec() + 60));
      const { result } = await claiming();
      settle([{ ...heldRow(), submitEvidence: [] }]);
      await act(async () => {
        await result.current.retryHeld(result.current.items[0]!);
      });
      settle([heldRow()]);
      expect(result.current.items[0]?.retryError).toBe('guardianHoldRetryRefused');

      settle([heldRow({ candidateKept: undefined })]);

      expect(result.current.items[0]).toMatchObject({ held: true });
      expect(result.current.items[0]?.retryError).toBeUndefined();
    });

    it('keeps a refusal the hold did not cause', async () => {
      mockRequeue.mockRejectedValue(new Error('The wallet is checking this transaction right now.'));
      const { result } = await claiming();
      settle([heldRow({ candidateKept: undefined })]);
      await act(async () => {
        await result.current.retryHeld(result.current.items[0]!);
      });

      settle([heldRow({ candidateKept: undefined })]);

      expect(result.current.items[0]?.retryError).toBe('The wallet is checking this transaction right now.');
    });
  });

  it('ends the hold notice at its deadline, which writes nothing to the row', async () => {
    jest.useFakeTimers();
    const { result } = await accepted();
    settle([proven('tx-one', { capturedAt: nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30 })]);
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'guardianHold' });

    act(() => {
      jest.advanceTimersByTime(29_000);
    });
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'guardianHold' });
    act(() => {
      jest.advanceTimersByTime(2_000);
    });
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'rejected' });
  });

  it('reads the deadline again on the way back to the page, past a timer a freeze held up', async () => {
    jest.useFakeTimers();
    const { result } = await accepted();
    settle([proven('tx-one', { capturedAt: nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30 })]);
    jest.setSystemTime(Date.now() + 60_000);
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'guardianHold' });

    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'guardianHold' });

    visibility.mockReturnValue('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current.items[0]?.submission).toMatchObject({ kind: 'rejected' });
  });

  it('stops following the row once it stops being watched', async () => {
    jest.useFakeTimers();
    const { unmount } = await accepted();
    settle([proven('tx-one', { capturedAt: nowSec() - GUARDIAN_PENDING_HOLD_SEC + 30 })]);
    const watching = latestSubscription();
    const timers = jest.getTimerCount();
    expect(timers).toBeGreaterThan(0);
    const removed = jest.spyOn(document, 'removeEventListener');

    unmount();
    expect(watching.unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(timers - 1);
    expect(removed).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('follows the row of a claim started before this session, once the check names it', async () => {
    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-old']]);
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    expect(mockAnyOf).toHaveBeenLastCalledWith('id', ['tx-old']);

    settle([proven('tx-old')]);
    expect(result.current.items[0]).toMatchObject({
      status: 'failed',
      txId: 'tx-old',
      submission: { kind: 'guardianHold', messageKey: 'submissionProvenHeldByGuardian' }
    });

    settle([proven('tx-old', { candidateKept: undefined })]);
    expect(result.current.items[0]).toMatchObject({ status: 'failed', submission: { kind: 'rejected' } });
  });

  it('names no failed row on a note whose state is being checked again', () => {
    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-old']]);
    mockClaim.checkingNoteIds = new Set([note.id]);
    const { result } = renderHook(() => useActivityClaims());

    expect(result.current.items[0]).toMatchObject({ status: 'checking' });
    expect(result.current.items[0]?.txId).toBeUndefined();
  });

  it('starts over on a fresh claim of the same note', async () => {
    const { result } = await accepted();
    settle([proven('tx-one')]);
    mockQueue.mockResolvedValue('tx-two');
    await act(async () => {
      await result.current.accept(note);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);

    settle([proven('tx-one', { candidateKept: undefined })]);
    await act(async () => {
      await result.current.accept(note);
    });

    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-two' });
    expect(result.current.items[0]?.submission).toBeUndefined();
    await latestSubscription().query();
    expect(mockAnyOf).toHaveBeenLastCalledWith('id', ['tx-two']);
  });
});

it('shows a scheduled Claim All retry without offering another claim', async () => {
  render(React.createElement(ClaimCards));
  fireEvent.click(screen.getByRole('button', { name: 'Accept All' }));
  await settleDeliverySenders();
  expect(mockQueueMany).toHaveBeenCalledTimes(1);

  const row = { id: 'tx-batch', type: 'consume', consumeEntryPoint: 'claim_all' } as const;
  settle([{ ...row, status: 0 }]);
  expect(screen.queryByText('activityClaimQueuedRetry')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'activityAcceptingTransfer' })).toHaveAttribute('aria-busy', 'true');

  const retry = {
    ...row,
    lastDeferral: 'node_unreachable',
    nextEligibleAt: Math.floor(Date.now() / 1000) + 60
  } as const;
  for (const waiting of [
    { ...retry, lastDeferral: 'wallet_locked' },
    { ...retry, awaitingRecoverySeed: true },
    { ...retry, consumeEntryPoint: 'claim' },
    { ...retry, guardianBusy: true },
    { ...retry, nextEligibleAt: undefined }
  ] as const) {
    settle([{ ...waiting, status: 0 }]);
    expect(screen.queryByText('activityClaimQueuedRetry')).not.toBeInTheDocument();
  }
  settle([{ ...retry, status: 0 }]);
  expect(screen.getByText('activityClaimQueuedRetry')).toBeVisible();
  expect(screen.getByRole('button', { name: 'activityClaimQueued' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'activityAcceptTransfer' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Accept All' }));
  await settleDeliverySenders();
  expect(mockQueueMany).toHaveBeenCalledTimes(1);
  expect(mockQueue).not.toHaveBeenCalled();
  expect(mockRequeue).not.toHaveBeenCalled();

  settle([{ ...retry, status: 0, nextEligibleAt: Math.floor(Date.now() / 1000) - 1 }]);
  expect(screen.getByText('activityClaimQueuedRetry')).toBeVisible();

  settle([{ ...retry, status: 0, stageTimestamps: { syncing: Date.now() } }]);
  expect(screen.queryByText('activityClaimQueuedRetry')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'activityAcceptingTransfer' })).toHaveAttribute('aria-busy', 'true');

  settle([{ ...retry, status: 1 }]);
  expect(screen.queryByText('activityClaimQueuedRetry')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'activityAcceptingTransfer' })).toHaveAttribute('aria-busy', 'true');

  settle([{ ...retry, status: 3 }]);
  expect(screen.queryByText('activityClaimQueuedRetry')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'retry' })).toBeEnabled();
});

describe('Guardian wait on Activity claims (#1666)', () => {
  it('projects the queued Guardian wait only onto notes linked to that transaction', async () => {
    mockClaim.safeClaimableNotes = [
      { ...note, isBeingClaimed: true, claimingTxId: 'tx-first' },
      { ...note, id: 'note-two', isBeingClaimed: true, claimingTxId: 'tx-second' }
    ];
    const { result } = renderHook(() => useActivityClaims());
    await latestSubscription().query();
    settle([
      { id: 'tx-first', status: 0, guardianBusy: true },
      { id: 'tx-second', status: 0 }
    ]);

    expect(mockAnyOf).toHaveBeenCalledWith('id', ['tx-first', 'tx-second']);
    expect(result.current.items).toHaveLength(2);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-first' });
    expect(result.current.items[0]).toMatchObject({ guardianBusy: true });
    expect(result.current.items[1]).toMatchObject({ status: 'claiming', txId: 'tx-second' });
    expect(result.current.items[1]).not.toMatchObject({ guardianBusy: true });
  });

  it('keeps the wait on its card when another claim starts watching a second transaction', async () => {
    const waiting = { ...note, isBeingClaimed: true, claimingTxId: 'tx-first' };
    mockClaim.safeClaimableNotes = [waiting];
    const { result, rerender } = renderHook(() => useActivityClaims());
    settle([{ id: 'tx-first', status: 0, guardianBusy: true }]);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-first', guardianBusy: true });

    mockClaim.safeClaimableNotes = [waiting, { ...note, id: 'note-two', isBeingClaimed: true, claimingTxId: 'tx-two' }];
    rerender();
    await latestSubscription().query();
    expect(mockAnyOf).toHaveBeenLastCalledWith('id', ['tx-first', 'tx-two']);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-first', guardianBusy: true });
    expect(result.current.items[1]).toMatchObject({ status: 'claiming', txId: 'tx-two' });
    expect(result.current.items[1]).not.toMatchObject({ guardianBusy: true });
  });

  it('clears the wait on pickup, another requeue, missing row and both terminal outcomes', () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-wait' }];
    const transitions: MockRow[][] = [
      [{ id: 'tx-wait', status: 1 }],
      [{ id: 'tx-wait', status: 0 }],
      [],
      [{ id: 'tx-wait', status: 2, completedAt: 123 }],
      [{ id: 'tx-wait', status: 3, held: false, guardianBusy: true }]
    ];

    for (const rows of transitions) {
      const { result, unmount } = renderHook(() => useActivityClaims());
      expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
      settle([{ id: 'tx-wait', status: 0, guardianBusy: true }]);
      expect(result.current.items[0]).toMatchObject({ guardianBusy: true });
      settle(rows);
      expect(result.current.items).toHaveLength(1);
      expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
      unmount();
    }
  });

  it('forgets the wait when no transaction is watched, before the same id is watched again', () => {
    const claiming = { ...note, isBeingClaimed: true, claimingTxId: 'tx-wait' };
    mockClaim.safeClaimableNotes = [claiming];
    const { result, rerender } = renderHook(() => useActivityClaims());
    const previous = latestSubscription();
    settle([{ id: 'tx-wait', status: 0, guardianBusy: true }]);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
    expect(result.current.items[0]).toMatchObject({ guardianBusy: true });

    mockClaim.safeClaimableNotes = [note];
    rerender();
    expect(previous.unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.items[0]).toMatchObject({ status: 'pending' });
    expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
    mockClaim.safeClaimableNotes = [claiming];
    rerender();
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
    expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
    settle([{ id: 'tx-wait', status: 0, guardianBusy: true }]);
    expect(result.current.items[0]).toMatchObject({ guardianBusy: true });
  });

  it.each<[string, () => void]>([
    ['account', () => (mockClaim.account = { publicKey: 'account-other' })],
    ['RPC endpoint', () => (mockEndpoint.rpc = 'rpc-other')],
    ['network', () => (mockEndpoint.network = 'devnet')]
  ])('does not carry the wait into another %s with the same watched transaction id', (_part, change) => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-wait' }];
    const { result, rerender } = renderHook(() => useActivityClaims());
    const previous = latestSubscription();
    settle([{ id: 'tx-wait', status: 0, guardianBusy: true }]);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
    expect(result.current.items[0]).toMatchObject({ guardianBusy: true });

    change();
    rerender();
    expect(previous.unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
    expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
    settle([{ id: 'tx-wait', status: 0, guardianBusy: true }]);
    expect(result.current.items[0]).toMatchObject({ guardianBusy: true });
  });

  it('does not turn historical deferral or a held terminal row into a current Guardian wait', () => {
    mockClaim.safeClaimableNotes = [{ ...note, isBeingClaimed: true, claimingTxId: 'tx-wait' }];
    const { result } = renderHook(() => useActivityClaims());
    for (const status of [0, 1]) {
      settle([{ id: 'tx-wait', status, lastDeferral: 'guardian_backpressure' }]);
      expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait' });
      expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
    }
    for (const status of [3, 4]) {
      settle([{ id: 'tx-wait', status, held: true, guardianBusy: true }]);
      expect(result.current.items[0]).toMatchObject({ status: 'claiming', txId: 'tx-wait', held: true });
      expect(result.current.items[0]).not.toMatchObject({ guardianBusy: true });
    }
  });

  it('shows a real queued claim waiting on Guardian while the card is closed without queueing twice', async () => {
    const { container } = render(React.createElement(ClaimCards));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'activityAcceptTransfer' }));
    });
    settle([{ id: 'tx-one', status: 0, guardianBusy: true }]);

    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { expanded: false })).toHaveAttribute('aria-expanded', 'false');
    const accepting = screen.getByRole('button', { name: 'activityAcceptingTransfer' });
    expect(accepting).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      fireEvent.click(accepting);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(mockRequeue).not.toHaveBeenCalled();
    expect(container.textContent).toContain('guardianBusyStep');
    expect(screen.getByText('guardianBusyStep')).toBeVisible();
  });
});

describe('peer swap payback hold (#2665)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('surfaces a held peer swap payback with peerPaybackHoldUntil, blocks claims while held, and unlocks at expiry', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const currentSec = Math.floor(Date.now() / 1000);
    const receivedAt = currentSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 15);
    const heldNote: ClaimableNoteWithMetadata = {
      ...note,
      id: 'peer-payback-note',
      peerSwapPayback: true,
      receivedAt
    };
    mockClaim.safeClaimableNotes = [heldNote];

    const { result } = renderHook(() => useActivityClaims());

    expect(result.current.items[0]).toMatchObject({
      status: 'pending',
      peerPaybackHoldUntil: receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS
    });

    await act(async () => {
      await result.current.accept(heldNote);
      await result.current.acceptMany([heldNote]);
    });
    expect(mockQueue).not.toHaveBeenCalled();
    expect(mockQueueMany).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(14_000);
    });
    expect(result.current.items[0]?.peerPaybackHoldUntil).toBe(receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS);

    act(() => {
      jest.advanceTimersByTime(1_000);
    });
    expect(result.current.items[0]?.peerPaybackHoldUntil).toBeUndefined();

    await act(async () => {
      await result.current.accept(heldNote);
    });
    expect(mockQueue).toHaveBeenCalledTimes(1);
  });

  it('does not attach a peer hold when receivedAt is unknown', () => {
    mockClaim.safeClaimableNotes = [{ ...note, id: 'peer-undated', peerSwapPayback: true }];
    const { result } = renderHook(() => useActivityClaims());
    expect(result.current.items[0]?.peerPaybackHoldUntil).toBeUndefined();
  });

  it('keeps peerPaybackHoldUntil when a held peer swap payback is failed', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const currentSec = Math.floor(Date.now() / 1000);
    const receivedAt = currentSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 60);
    const heldNote: ClaimableNoteWithMetadata = {
      ...note,
      id: 'peer-payback-failed',
      peerSwapPayback: true,
      receivedAt
    };
    mockClaim.safeClaimableNotes = [heldNote];
    mockClaim.retriableNoteIds = new Set([heldNote.id]);
    mockClaim.retriableTxIds = new Map([[heldNote.id, 'tx-failed']]);

    const { result } = renderHook(() => useActivityClaims());

    expect(result.current.items[0]).toMatchObject({
      status: 'failed',
      peerPaybackHoldUntil: receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS
    });
  });

  it('checks item.note in accept and acceptMany when caller passes a different note object', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const currentSec = Math.floor(Date.now() / 1000);
    const receivedAt = currentSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 60);
    const heldNote: ClaimableNoteWithMetadata = {
      ...note,
      id: 'peer-payback-item-note',
      peerSwapPayback: true,
      receivedAt
    };
    // Simulate a caller passing an unflagged copy while the item holds the flagged note.
    const unflaggedCallerCopy: ClaimableNoteWithMetadata = {
      ...note,
      id: 'peer-payback-item-note'
    };
    mockClaim.safeClaimableNotes = [heldNote];

    const { result } = renderHook(() => useActivityClaims());

    await act(async () => {
      await result.current.accept(unflaggedCallerCopy);
      await result.current.acceptMany([unflaggedCallerCopy]);
    });
    expect(mockQueue).not.toHaveBeenCalled();
    expect(mockQueueMany).not.toHaveBeenCalled();
  });

  it('preserves peerPaybackHoldUntil from current.note on a failed attempts overlay', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const currentSec = Math.floor(Date.now() / 1000);
    const receivedAt = currentSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 60);
    const unflaggedNote: ClaimableNoteWithMetadata = {
      ...note,
      id: 'peer-payback-overlay'
    };
    const heldLiveNote: ClaimableNoteWithMetadata = {
      ...unflaggedNote,
      peerSwapPayback: true,
      receivedAt
    };
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaim.safeClaimableNotes = [unflaggedNote];
    mockQueue.mockRejectedValueOnce(new Error('Queue failed'));

    try {
      const { result, rerender } = renderHook(() => useActivityClaims());

      await act(async () => {
        await result.current.accept(unflaggedNote);
      });
      expect(result.current.items[0]).toMatchObject({ status: 'failed' });
      expect(result.current.items[0]?.peerPaybackHoldUntil).toBeUndefined();

      mockClaim.safeClaimableNotes = [heldLiveNote];
      rerender();

      expect(result.current.items[0]).toMatchObject({
        status: 'failed',
        note: heldLiveNote,
        peerPaybackHoldUntil: receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS
      });

      act(() => {
        jest.advanceTimersByTime(60_000);
      });
      expect(result.current.items[0]).toMatchObject({ status: 'failed' });
      expect(result.current.items[0]?.peerPaybackHoldUntil).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
});

describe('the failed claim of a note', () => {
  const nativeNote: ClaimableNoteWithMetadata = {
    ...note,
    id: 'native-note',
    faucetId: 'faucet-native',
    standardPayment: true
  };
  const failure = (noteId: string): FailedNoteClaim => ({
    noteId,
    claimId: 'tx-old',
    error: 'Note is not consumable',
    rawError: 'raw: note is not consumable',
    failedAt: 1_000,
    failureCount: 2,
    nextAttemptAt: 2_800,
    entryPoint: 'auto_consume'
  });
  const failNote = (target: ClaimableNoteWithMetadata) => {
    mockClaim.safeClaimableNotes = [target];
    mockClaim.retriableNoteIds = new Set([target.id]);
    mockClaim.retriableTxIds = new Map([[target.id, 'tx-old']]);
    mockFailedClaims = new Map([[target.id, failure(target.id)]]);
  };
  const failedItem = (target: ClaimableNoteWithMetadata) => {
    failNote(target);
    return renderHook(() => useActivityClaims());
  };

  it('is attached to the failed item of its note', () => {
    const { result } = failedItem(note);

    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-old', claimFailure: failure(note.id) });
  });

  // An Unconfirmed claim that holds no notes reads as failed, under its own row: an older row's reason is not its reason.
  it("is not attached to a failed item whose own row is not the failed claim's row", () => {
    failNote(note);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-unconfirmed']]);
    const { result } = renderHook(() => useActivityClaims());

    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-unconfirmed' });
    expect(result.current.items[0]?.claimFailure).toBeUndefined();
  });

  // The user's claim A failed, then auto-consume claimed the note again and B failed: the card shows B, the latest
  // failure, not the session's attempt A, which would hide B's reason and its next attempt.
  it('shows the newer failed claim of the note, not an older failed attempt of the session', async () => {
    mockQueue.mockResolvedValue('tx-a');
    const { result, rerender } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    settle([{ id: 'tx-a', status: 3, completedAt: 321 }]);
    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-a' });

    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-b']]);
    mockFailedClaims = new Map([[note.id, { ...failure(note.id), claimId: 'tx-b' }]]);
    rerender();

    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-b' });
    expect(result.current.items[0]?.claimFailure?.claimId).toBe('tx-b');
  });

  // While the session's attempt is the latest failure, it keeps its row and its reason.
  it('keeps the failed attempt of the session while it is the latest failure', async () => {
    mockQueue.mockResolvedValue('tx-a');
    const { result, rerender } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    settle([{ id: 'tx-a', status: 3, completedAt: 321 }]);
    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-a']]);
    mockFailedClaims = new Map([[note.id, { ...failure(note.id), claimId: 'tx-a' }]]);
    rerender();

    // Only the session attempt carries its row's completion time: the row-derived item has none.
    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-a', claimedAt: 321 });
    expect(result.current.items[0]?.claimFailure?.claimId).toBe('tx-a');
  });

  // The queue refused the user's claim before it wrote a row, then auto-consume claimed the note and that claim failed:
  // the card shows the newer claim's row, reason and next attempt, not the refusal.
  it.each([
    ['accept', (claims: ReturnType<typeof useActivityClaims>) => claims.accept(note)],
    ['acceptMany', (claims: ReturnType<typeof useActivityClaims>) => claims.acceptMany([note])]
  ])('shows a newer failed claim over a refusal of %s that wrote no row', async (_label, claim) => {
    mockQueue.mockRejectedValue(new Error('queue write failed'));
    mockQueueMany.mockRejectedValue(new Error('queue write failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(() => useActivityClaims());
    await act(async () => {
      await claim(result.current);
    });
    expect(result.current.items[0]).toMatchObject({ status: 'failed' });
    expect(result.current.items[0]?.txId).toBeUndefined();
    expect(result.current.items[0]?.failure?.diagnostics).toMatchObject({
      noteClaimFailureOrigin: _label === 'accept' ? 'queue_single' : 'queue_batch'
    });

    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-b']]);
    const later = Math.floor(Date.now() / 1000) + 60;
    mockFailedClaims = new Map([[note.id, { ...failure(note.id), claimId: 'tx-b', failedAt: later }]]);
    rerender();

    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-b' });
    expect(result.current.items[0]?.claimFailure).toMatchObject({ claimId: 'tx-b', nextAttemptAt: 2_800 });
    error.mockRestore();
  });

  // Both times are whole seconds, so a claim that fails in the refusal's own second is as new as the refusal: the card
  // shows that claim's row, which carries a reason and a next attempt the refusal does not.
  it.each([
    ['accept', (claims: ReturnType<typeof useActivityClaims>) => claims.accept(note)],
    ['acceptMany', (claims: ReturnType<typeof useActivityClaims>) => claims.acceptMany([note])]
  ])('shows a failed claim of the same second over a refusal of %s that wrote no row', async (_label, claim) => {
    const instant = 1_700_000_000_500;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(instant);
    mockQueue.mockRejectedValue(new Error('queue write failed'));
    mockQueueMany.mockRejectedValue(new Error('queue write failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(() => useActivityClaims());
    await act(async () => {
      await claim(result.current);
    });
    expect(result.current.items[0]?.txId).toBeUndefined();

    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-b']]);
    const sameSecond = Math.floor(instant / 1000);
    mockFailedClaims = new Map([[note.id, { ...failure(note.id), claimId: 'tx-b', failedAt: sameSecond }]]);
    rerender();

    expect(result.current.items[0]).toMatchObject({ status: 'failed', txId: 'tx-b' });
    expect(result.current.items[0]?.claimFailure).toMatchObject({ claimId: 'tx-b', nextAttemptAt: 2_800 });
    error.mockRestore();
    clock.mockRestore();
  });

  // A refusal later than the note's last failed claim is the latest failure: it keeps its own reason and Retry.
  it('keeps a refusal that wrote no row while it is later than the failed claim of its note', async () => {
    mockQueue.mockRejectedValue(new Error('queue write failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(() => useActivityClaims());
    await act(async () => {
      await result.current.accept(note);
    });
    mockClaim.retriableNoteIds = new Set([note.id]);
    mockClaim.retriableTxIds = new Map([[note.id, 'tx-b']]);
    mockFailedClaims = new Map([[note.id, { ...failure(note.id), claimId: 'tx-b' }]]);
    rerender();

    expect(result.current.items[0]).toMatchObject({ status: 'failed' });
    expect(result.current.items[0]?.txId).toBeUndefined();
    expect(result.current.items[0]?.failure?.diagnostics).toMatchObject({ noteClaimFailureOrigin: 'queue_single' });
    // The time that orders the refusal stays in the session's slot: the card's item does not carry it.
    expect(result.current.items[0]).not.toHaveProperty('failedAt');
    error.mockRestore();
  });

  it('is not attached to an item that is not failed', () => {
    mockFailedClaims = new Map([[note.id, failure(note.id)]]);
    const { result } = renderHook(() => useActivityClaims());

    expect(result.current.items[0]).toMatchObject({ status: 'pending' });
    expect(result.current.items[0]?.claimFailure).toBeUndefined();
  });

  it('is not attached to a claim that the queue refused before it wrote a row', async () => {
    mockFailedClaims = new Map([[note.id, failure(note.id)]]);
    mockQueue.mockRejectedValue(new Error('queue write failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useActivityClaims());

    await act(async () => {
      await result.current.accept(note);
    });

    expect(result.current.items[0]).toMatchObject({ status: 'failed' });
    expect(result.current.items[0]?.claimFailure).toBeUndefined();
    error.mockRestore();
  });

  it('promises an automatic attempt for a native note that auto-consume claims', () => {
    mockFloorFee = 10;
    const { result } = failedItem(nativeNote);

    expect(result.current.items[0]).toMatchObject({ status: 'failed', unattendedRetry: true });
  });

  it.each([
    ['a token that is not native', () => note],
    ['a native note that is not a standard payment', () => ({ ...nativeNote, standardPayment: false })],
    ['a payback of a swap that another device placed', () => ({ ...nativeNote, peerSwapPayback: true })]
  ])('promises no automatic attempt for %s', (_label, target) => {
    mockFloorFee = 10;
    const { result } = failedItem(target());

    expect(result.current.items[0]?.claimFailure).toBeDefined();
    expect(result.current.items[0]?.unattendedRetry).toBe(false);
  });

  it('promises no automatic attempt while auto-consume is off', () => {
    mockFloorFee = 10;
    mockAutoConsume = false;
    const { result } = failedItem(nativeNote);

    expect(result.current.items[0]?.unattendedRetry).toBe(false);
  });

  it('promises no automatic attempt while the claim floor is unknown', () => {
    mockFloorFee = null;
    const { result } = failedItem(nativeNote);

    expect(result.current.items[0]?.unattendedRetry).toBe(false);
  });

  it('promises no automatic attempt for an account whose hot-key rotation is pending', () => {
    mockFloorFee = 10;
    mockClaim.account = { publicKey: 'account', requiresHotKeyRotation: true };
    const { result } = failedItem(nativeNote);

    expect(result.current.items[0]?.unattendedRetry).toBe(false);
  });

  it("shows the row's reason, its details and the next attempt on the card", () => {
    mockFloorFee = 10;
    failNote(nativeNote);
    render(React.createElement(ClaimCards));

    fireEvent.click(screen.getByRole('button', { expanded: false }));

    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('Note is not consumable');
    expect(screen.getByTestId('pending-activity-hint')).toHaveTextContent('claimFailedNextAttemptSoon');
    expect(screen.getByTestId('pending-activity-error-details')).toBeInTheDocument();
  });
});
