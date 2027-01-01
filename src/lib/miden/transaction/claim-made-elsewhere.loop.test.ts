// A claim that another device of the same account makes (multi-device): the loop removes the row, or keeps it in the
// queue while the Guardian's history does not name its note yet. Real store and real loop arms; the client and the
// Guardian service are stood in for.
import { InputNoteState } from '@miden-sdk/miden-sdk/lazy';
import { GuardianExecutionInDoubtError } from '@openzeppelin/miden-multisig-client';

import type { ClaimedNotesHistoryRead } from 'lib/miden/guardian';
import { ClaimStartedElsewhereError } from 'lib/miden/guardian/claims-elsewhere';
import { GuardianExecutionFailedError } from 'lib/miden/guardian/execution';
import * as Repo from 'lib/miden/repo';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import {
  annotateClaimElsewhereDiagnostics,
  snapshotClaimElsewhereDiagnostics
} from 'lib/telemetry/claim-elsewhere-diagnostics';

import { CLAIMED_ELSEWHERE_CHECK_SEC } from './claim-made-elsewhere';
import { generateTransaction } from './index';
import { OperationAbortedError } from '../back/offscreen-codec';
import { ITransaction, ITransactionStatus } from '../db/types';

const mockHasOwnPoisoned = jest.fn((error: unknown) =>
  jest.requireActual('lib/miden/sdk/proposal-create-error-family').hasOwnPoisonedRequestNoteConsumedText(error)
);
const mockClassifyProposalCreate = jest.fn((error: unknown) =>
  jest.requireActual('lib/miden/sdk/proposal-create-error-family').classifyProposalCreateRejection(error)
);
jest.mock('lib/miden/sdk/proposal-create-error-family', () => ({
  ...jest.requireActual('lib/miden/sdk/proposal-create-error-family'),
  hasOwnPoisonedRequestNoteConsumedText: (error: unknown) => mockHasOwnPoisoned(error),
  classifyProposalCreateRejection: (error: unknown) => mockClassifyProposalCreate(error)
}));
const mockGetInputNoteDetails = jest.fn();
jest.mock('../back/miden-client-proxy', () => ({
  dispatchGuardianPipeline: jest.fn(),
  midenClientProxy: {
    syncState: jest.fn(async () => {}),
    getInputNoteDetails: (...a: unknown[]) => mockGetInputNoteDetails(...a)
  }
}));
jest.mock('../back/offscreen-prover', () => ({ isOffscreenAvailable: () => true }));
let mockHold: object | null = null;
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => ({ syncState: async () => {} }),
  withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>) => {
    const hold = {};
    mockHold = hold;
    try {
      return await fn(hold);
    } finally {
      if (mockHold === hold) mockHold = null;
    }
  },
  getCurrentWasmLockHold: () => mockHold,
  assertWasmHoldCurrent: () => {},
  withWasmLockWatchdogPaused: async <T>(fn: () => Promise<T>) => fn()
}));

const mockCreateConsumeNotesProposal = jest.fn();
const mockCreateClaimPacketConsumeProposal = jest.fn();
const mockCreatePswapCancelProposal = jest.fn();
const mockNotesClaimedByAccount = jest.fn();
const mockSign = jest.fn();
const mockService = {
  guardianEndpoint: 'https://guardian.test',
  priorCandidateState: jest.fn(async () => 'settled'),
  createConsumeNotesProposal: (...a: unknown[]) => mockCreateConsumeNotesProposal(...a),
  createClaimPacketConsumeProposal: (...a: unknown[]) => mockCreateClaimPacketConsumeProposal(...a),
  createPswapCancelProposal: (...a: unknown[]) => mockCreatePswapCancelProposal(...a),
  notesClaimedByAccount: (onRead?: (outcome: ClaimedNotesHistoryRead) => void) => mockNotesClaimedByAccount(onRead),
  signAndCreateTransactionRequest: (...a: unknown[]) => mockSign(...a),
  abandonCandidate: jest.fn(async () => {}),
  sync: jest.fn(async () => {})
};
const mockGetOrCreateMultisigService = jest.fn(async () => mockService);
jest.mock('lib/miden/front/guardian-manager', () => ({
  isGuardianAccount: async () => true,
  getOrCreateMultisigService: () => mockGetOrCreateMultisigService(),
  clearGuardianServiceFor: jest.fn()
}));
jest.mock('../activity/notes', () => ({ importAllNotes: jest.fn(), queueNoteImport: jest.fn() }));
jest.mock('./proposal-effect-guard', () => ({
  assertProposalEffectApproved: async () => {},
  isEffectChecked: () => false
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetId: async () => 'native-faucet'
}));
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  getBech32AddressFromAccountId: (id: string) => id,
  sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0]
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => ({}),
  initBridgeConfig: async () => ({})
}));
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn(), reportProve: jest.fn() }));
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: () => false,
  isExtension: () => true
}));
jest.mock('lib/intercom', () => ({ getIntercom: () => ({ broadcast: jest.fn(), request: jest.fn() }) }));
jest.mock('lib/store', () => ({
  useWalletStore: { getState: () => ({ accounts: [], setLastCompletedTxHash: jest.fn() }) }
}));
jest.mock('../back/background-notification', () => ({
  notifyBackgroundTransactionFailed: jest.fn(),
  notifyBackgroundTransactionNotConfirmed: jest.fn()
}));

const NOW = Math.floor(Date.now() / 1000);
const signCallback = jest.fn(async () => new Uint8Array([1]));
const provider = {
  getAccounts: async () => [],
  getPublicKeyForCommitment: async () => 'pk',
  signWord: async () => 'sig'
};

const claim = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'claim',
  type: 'consume',
  accountId: 'account',
  noteId: '0xNOTE',
  noteIds: ['0xNOTE'],
  faucetId: 'native-faucet',
  amount: 5n,
  status: ITransactionStatus.Queued,
  initiatedAt: NOW,
  displayIcon: 'RECEIVE',
  consumeEntryPoint: 'auto_consume',
  ...overrides
});

/** The multisig client's refusal of a note it cannot authenticate, as it reaches the loop. */
const notAuthenticated = () =>
  Object.assign(new Error('consume_notes: note 0xNOTE could not be authenticated'), {
    name: 'ConsumeNoteNotAuthenticatedError',
    code: 'consume_notes_note_not_authenticated'
  });

/** The SDK's preview refusal when a note's details commitment was already consumed on chain. */
const requestNoteConsumed = () =>
  new Error(
    'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
  );

const run = async (row: ITransaction) => {
  await Repo.transactions.put(row);
  await generateTransaction(row, signCallback, false, provider);
  return Repo.transactions.get(row.id);
};

beforeEach(async () => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockGetInputNoteDetails.mockResolvedValue([{ noteId: '0xNOTE', state: InputNoteState.ConsumedExternal }]);
  mockNotesClaimedByAccount.mockResolvedValue(new Set(['note']));
  await Repo.transactions.clear();
});
afterEach(() => jest.restoreAllMocks());

it('removes a claim that another device already started, and proposes nothing', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(new ClaimStartedElsewhereError(['0xNOTE']));

  expect(await run(claim())).toBeUndefined();
  expect(mockCreateConsumeNotesProposal).toHaveBeenCalledWith(['0xNOTE'], { stopIfStartedElsewhere: true });
  expect(mockSign).not.toHaveBeenCalled();
});

it('removes a claim whose consumed note the Guardian history names as an input of this account', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());

  expect(await run(claim())).toBeUndefined();
});

it('keeps a claim in the queue while the Guardian history does not name its consumed note yet', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());
  mockNotesClaimedByAccount.mockResolvedValue(new Set(['another-note']));

  const row = await run(claim());

  expect(row).toMatchObject({
    status: ITransactionStatus.Queued,
    lastDeferral: 'guardian_backpressure',
    backpressureReason: 'claim_history_pending',
    deferralCount: 1,
    guardianBusy: true
  });
  expect(row?.claimedElsewhereCheckUntil).toBeGreaterThanOrEqual(NOW + CLAIMED_ELSEWHERE_CHECK_SEC);
  expect(row?.nextEligibleAt).toBeGreaterThan(NOW);
});

it('keeps the first deadline on a later wait, and waits again when the Guardian gave no answer', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());
  mockNotesClaimedByAccount.mockResolvedValue(undefined);

  const row = await run(claim({ claimedElsewhereCheckUntil: NOW + 60 }));

  expect(row).toMatchObject({ status: ITransactionStatus.Queued, claimedElsewhereCheckUntil: NOW + 60 });
});

it('fails the claim with its own error when the wait is over', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());
  mockNotesClaimedByAccount.mockResolvedValue(new Set());

  const row = await run(claim({ claimedElsewhereCheckUntil: NOW + 5 }));

  expect(row?.status).toBe(ITransactionStatus.Failed);
  expect(`${row?.error} ${row?.rawError}`).toContain('could not be authenticated');
});

it('fails the claim when the local store does not show its note consumed', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());
  mockGetInputNoteDetails.mockResolvedValue([{ noteId: '0xNOTE', state: InputNoteState.Committed }]);

  const row = await run(claim());

  expect(row?.status).toBe(ITransactionStatus.Failed);
  expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
});

it('fails the claim when the note read fails', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());
  mockGetInputNoteDetails.mockRejectedValue(new Error('store read failed'));

  expect((await run(claim()))?.status).toBe(ITransactionStatus.Failed);
});

it('never removes the claim of a dApp, which waits for the row, and does not gate it', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(notAuthenticated());

  const row = await run(claim({ consumeEntryPoint: 'dapp' }));

  expect(row?.status).toBe(ITransactionStatus.Failed);
  expect(mockCreateConsumeNotesProposal).toHaveBeenCalledWith(['0xNOTE']);
  expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
});

it('fails another proposal failure as before', async () => {
  mockCreateConsumeNotesProposal.mockRejectedValue(new Error('failed to build transaction request: boom'));

  const row = await run(claim());

  expect(row?.status).toBe(ITransactionStatus.Failed);
  expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
});

describe('request_note_consumed during proposal creation', () => {
  const swapClaim = (overrides: Partial<ITransaction> = {}) =>
    claim({ consumeEntryPoint: 'swap_settlement', ...overrides });

  it('removes a swap_settlement claim whose consumed note the Guardian history names', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());

    expect(await run(swapClaim())).toBeUndefined();
    expect(mockGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['0xNOTE'] }, expect.any(Function));
    expect(mockNotesClaimedByAccount).toHaveBeenCalledTimes(1);
  });

  it('removes a swap_settlement claim when request_note_consumed is wrapped in cause', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(new Error('proposal failed', { cause: requestNoteConsumed() }));

    expect(await run(swapClaim())).toBeUndefined();
    expect(mockNotesClaimedByAccount).toHaveBeenCalledTimes(1);
  });

  it('waits until the deadline and then fails when Guardian history does not name the consumed note', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());
    mockNotesClaimedByAccount.mockResolvedValue(new Set(['another-note']));

    const waiting = await run(swapClaim());

    expect(waiting).toMatchObject({
      status: ITransactionStatus.Queued,
      lastDeferral: 'guardian_backpressure',
      guardianBusy: true
    });
    expect(waiting?.claimedElsewhereCheckUntil).toBeGreaterThanOrEqual(NOW + CLAIMED_ELSEWHERE_CHECK_SEC);

    const failed = await run(swapClaim({ id: 'claim-expired', claimedElsewhereCheckUntil: NOW + 5 }));

    expect(failed?.status).toBe(ITransactionStatus.Failed);
    expect(`${failed?.error} ${failed?.rawError}`).toContain('has already been consumed');
  });

  it.each([InputNoteState.Committed, InputNoteState.ConsumedAuthenticatedLocal])(
    'fails without consulting Guardian history when local note state is %s',
    async state => {
      mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());
      mockGetInputNoteDetails.mockResolvedValue([{ noteId: '0xNOTE', state }]);

      const row = await run(swapClaim());

      expect(row?.status).toBe(ITransactionStatus.Failed);
      expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
    }
  );

  it('never removes a non-removable dApp claim on request_note_consumed', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());

    const row = await run(claim({ consumeEntryPoint: 'dapp' }));

    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
  });

  it('fails Red Packet claim and reclaim rows immediately on request_note_consumed without removal or requeue', async () => {
    const packetLink = {
      packId: 'pack-1',
      slotIndex: 0,
      noteId: '0xNOTE',
      nullifierHex: '0xnull',
      serialHex: '0xserial',
      digestHex: '0xdigest',
      amount: '5',
      faucetId: 'native-faucet',
      senderAccountId: 'sender',
      secretWordHex: '0xsecret'
    };
    mockCreateClaimPacketConsumeProposal.mockRejectedValue(requestNoteConsumed());

    const claimRow = await run(
      claim({
        id: 'packet-claim',
        consumeEntryPoint: undefined,
        delegateTransaction: false,
        extraInputs: { claimPacketClaim: packetLink }
      })
    );
    expect(claimRow?.status).toBe(ITransactionStatus.Failed);
    expect(mockCreateClaimPacketConsumeProposal).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumeNotesProposal).not.toHaveBeenCalled();
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();

    const reclaimRow = await run(
      claim({
        id: 'packet-reclaim',
        consumeEntryPoint: undefined,
        extraInputs: { claimPacketReclaimSlots: [{ ...packetLink, isReclaim: true }] }
      })
    );
    expect(reclaimRow?.status).toBe(ITransactionStatus.Failed);
    expect(mockCreateClaimPacketConsumeProposal).toHaveBeenCalledTimes(2);
    expect(mockCreateConsumeNotesProposal).not.toHaveBeenCalled();
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
  });

  it('fails Miden Name, dApp-granted and PSWAP reclaim rows immediately on request_note_consumed', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());
    mockCreatePswapCancelProposal.mockRejectedValue(requestNoteConsumed());

    const nameRow = await run(
      claim({
        id: 'miden-name',
        consumeEntryPoint: undefined,
        extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } }
      })
    );
    expect(nameRow?.status).toBe(ITransactionStatus.Failed);
    expect(mockCreateConsumeNotesProposal).toHaveBeenLastCalledWith(['0xNOTE']);

    const dappGranted = await run(
      claim({
        id: 'dapp-granted',
        consumeEntryPoint: 'auto_consume',
        dappOrigins: ['https://dapp.example']
      })
    );
    expect(dappGranted?.status).toBe(ITransactionStatus.Failed);
    expect(mockCreateConsumeNotesProposal).toHaveBeenLastCalledWith(['0xNOTE']);

    const pswapReclaim = await run(
      claim({
        id: 'pswap-reclaim',
        consumeEntryPoint: 'swap_settlement',
        requestBytes: new Uint8Array([1, 2, 3]),
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      })
    );
    expect(pswapReclaim?.status).toBe(ITransactionStatus.Failed);
    expect(mockCreatePswapCancelProposal).toHaveBeenCalledTimes(1);
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
  });

  it('skips stopIfStartedElsewhere when the stored row becomes non-removable before createConsumeNotesProposal', async () => {
    mockGetOrCreateMultisigService.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'claim' }).modify(t => {
        t.dappOrigins = ['https://dapp.example'];
      });
      return mockService;
    });
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());

    const row = await run(claim({ consumeEntryPoint: 'auto_consume' }));

    expect(mockCreateConsumeNotesProposal).toHaveBeenCalledWith(['0xNOTE']);
    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
  });

  it.each<[string, (row: ITransaction) => void]>([
    [
      'dappOrigins',
      t => {
        t.dappOrigins = ['https://dapp.example'];
      }
    ],
    [
      'midenNameClaim',
      t => {
        t.extraInputs = { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } };
      }
    ],
    [
      'mayHaveSubmitted',
      t => {
        t.mayHaveSubmitted = true;
      }
    ]
  ])('fails immediately without reading notes when %s lands mid-proposal', async (_label, mutate) => {
    mockNotesClaimedByAccount.mockResolvedValue(new Set(['another-note']));
    mockCreateConsumeNotesProposal.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'claim' }).modify(mutate);
      throw requestNoteConsumed();
    });

    const row = await run(claim({ consumeEntryPoint: 'auto_consume' }));

    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(row?.guardianBusy).toBeUndefined();
    expect(row?.claimedElsewhereCheckUntil).toBeUndefined();
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
  });

  it.each<[string, (row: ITransaction) => void]>([
    [
      'dappOrigins',
      t => {
        t.dappOrigins = ['https://dapp.example'];
      }
    ],
    [
      'midenNameClaim',
      t => {
        t.extraInputs = { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } };
      }
    ],
    [
      'mayHaveSubmitted',
      t => {
        t.mayHaveSubmitted = true;
      }
    ],
    [
      'unresolved submitEvidence',
      t => {
        t.submitEvidence = [{ attemptId: 'prior-attempt', capturedAt: NOW - 10, source: 'stage' }];
      }
    ],
    [
      'attemptId mismatch',
      t => {
        t.attemptId = 'other-attempt';
      }
    ],
    [
      'status change',
      t => {
        t.status = ITransactionStatus.Queued;
      }
    ]
  ])('declines requeue when %s lands during notesClaimedByAccount', async (_label, mutate) => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());
    mockNotesClaimedByAccount.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'claim' }).modify(mutate);
      return new Set(['another-note']);
    });

    const row = await run(claim({ consumeEntryPoint: 'auto_consume' }));

    expect(row?.lastDeferral).toBeUndefined();
    expect(row?.guardianBusy).toBeUndefined();
    expect(row?.claimedElsewhereCheckUntil).toBeUndefined();
  });

  it('respects a claimedElsewhereCheckUntil update landing during notesClaimedByAccount', async () => {
    mockCreateConsumeNotesProposal.mockRejectedValue(requestNoteConsumed());
    mockNotesClaimedByAccount.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'claim' }).modify(t => {
        t.claimedElsewhereCheckUntil = NOW + 5;
      });
      return new Set(['another-note']);
    });

    const row = await run(claim({ consumeEntryPoint: 'auto_consume' }));

    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(row?.lastDeferral).toBeUndefined();
    expect(row?.guardianBusy).toBeUndefined();
  });

  it('shifts claimedElsewhereCheckUntil forward on an unrelated guardian 409 backpressure requeue', async () => {
    const initialDeadline = NOW + 60;
    mockCreateConsumeNotesProposal.mockRejectedValue(
      Object.assign(new Error('HTTP 409 conflict_pending_delta'), { status: 409, code: 'conflict_pending_delta' })
    );

    const row = await run(claim({ consumeEntryPoint: 'auto_consume', claimedElsewhereCheckUntil: initialDeadline }));

    expect(row).toMatchObject({
      status: ITransactionStatus.Queued,
      lastDeferral: 'guardian_backpressure',
      guardianBusy: true
    });
    expect(row?.claimedElsewhereCheckUntil).toBeGreaterThan(initialDeadline);
  });

  it('fails immediately on a guardian 500 wrapping request_note_consumed when the check window is over', async () => {
    const serverError = Object.assign(
      new Error(
        'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
      ),
      { status: 500 }
    );
    mockCreateConsumeNotesProposal.mockRejectedValue(serverError);
    mockNotesClaimedByAccount.mockResolvedValue(new Set());
    const expiredDeadline = NOW + 5;

    const row = await run(claim({ consumeEntryPoint: 'auto_consume', claimedElsewhereCheckUntil: expiredDeadline }));

    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(row?.lastDeferral).toBeUndefined();
    expect(row?.claimedElsewhereCheckUntil).toBe(expiredDeadline);
    expect(snapshotClaimElsewhereDiagnostics(serverError)).toEqual({
      claimElsewhereExit: 'deadline_exhausted',
      claimElsewhereHistoryState: 'unavailable'
    });
  });

  it.each([
    ['read_timeout', 'read_timeout', undefined, 'read_timeout'],
    ['read_error', 'read_error', undefined, 'read_error'],
    ['read_error when callback omitted', undefined, undefined, 'read_error'],
    ['read_error when decode_warning returned undefined', 'decode_warning', undefined, 'read_error'],
    ['read_error when page_truncated returned undefined', 'page_truncated', undefined, 'read_error'],
    ['read_error when complete returned undefined', 'complete', undefined, 'read_error'],
    ['decode_warning_unlisted', 'decode_warning', new Set<string>(), 'decode_warning_unlisted'],
    ['page_truncated_unlisted', 'page_truncated', new Set<string>(), 'page_truncated_unlisted'],
    ['complete_unlisted', 'complete', new Set<string>(), 'complete_unlisted'],
    ['unavailable when read_timeout returned set', 'read_timeout', new Set<string>(), 'unavailable'],
    ['unavailable when read_error returned set', 'read_error', new Set<string>(), 'unavailable'],
    ['unavailable when callback omitted', undefined, new Set<string>(), 'unavailable']
  ] as const)(
    'records claimElsewhereHistoryState %s on deadline_exhausted',
    async (_label, callbackOutcome, returnedSet, expectedState) => {
      const serverError = requestNoteConsumed();
      mockCreateConsumeNotesProposal.mockRejectedValueOnce(serverError);
      mockNotesClaimedByAccount.mockImplementationOnce(async (onRead?: (outcome: ClaimedNotesHistoryRead) => void) => {
        if (callbackOutcome !== undefined) onRead?.(callbackOutcome);
        return returnedSet;
      });
      const expiredDeadline = NOW + 5;

      const row = await run(
        claim({
          id: `deadline-${expectedState}`,
          consumeEntryPoint: 'auto_consume',
          claimedElsewhereCheckUntil: expiredDeadline
        })
      );

      expect(row?.status).toBe(ITransactionStatus.Failed);
      expect(row?.lastDeferral).toBeUndefined();
      expect(row?.claimedElsewhereCheckUntil).toBe(expiredDeadline);
      expect(snapshotClaimElsewhereDiagnostics(serverError)).toEqual({
        claimElsewhereExit: 'deadline_exhausted',
        claimElsewhereHistoryState: expectedState
      });
    }
  );

  it('records closed claimElsewhereExit and claimElsewhereNoteState for every false return without altering control flow', async () => {
    const ineligibleErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(ineligibleErr);
    await run(
      claim({
        id: 'ineligible-reclaim',
        consumeEntryPoint: 'swap_settlement',
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      })
    );
    expect(snapshotClaimElsewhereDiagnostics(ineligibleErr)).toEqual({ claimElsewhereExit: 'ineligible_row' });

    const poisonedErr = new WasmClientPoisonedError('watchdog', requestNoteConsumed());
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(poisonedErr);
    await run(swapClaim({ id: 'poisoned-eligible' }));
    // abandonedWrite (isKilledPipeline) skips settleClaimMadeElsewhere and records poisoned_pipeline at the skip gate.
    expect(snapshotClaimElsewhereDiagnostics(poisonedErr)).toEqual({ claimElsewhereExit: 'poisoned_pipeline' });
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();

    const poisonedIneligibleErr = new WasmClientPoisonedError('watchdog', requestNoteConsumed());
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(poisonedIneligibleErr);
    await run(claim({ id: 'poisoned-ineligible', consumeEntryPoint: 'dapp' }));
    expect(snapshotClaimElsewhereDiagnostics(poisonedIneligibleErr)).toBeUndefined();

    // Reusing the exact same poisoned Error clears stale diagnostics before eligibility/stage checks.
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(poisonedErr);
    await run(claim({ id: 'poisoned-reused-ineligible', consumeEntryPoint: 'dapp' }));
    expect(snapshotClaimElsewhereDiagnostics(poisonedErr)).toBeUndefined();

    // Accessor-backed or inherited message/cause/name fields never run getters inside the skip-gate scan
    // and never emit poisoned_pipeline. Record observations inside the mock so production catch {} cannot
    // swallow assertion failures.
    const realHasOwnPoisoned = jest.requireActual(
      'lib/miden/sdk/proposal-create-error-family'
    ).hasOwnPoisonedRequestNoteConsumedText;
    const realClassify = jest.requireActual(
      'lib/miden/sdk/proposal-create-error-family'
    ).classifyProposalCreateRejection;
    const assertNoNewCalls = <T>(
      mockFn: jest.Mock,
      realFn: (error: unknown) => T,
      getterFn: jest.Mock,
      target: unknown,
      expected: T
    ): (() => void) => {
      mockFn.mockClear();
      let captured: { before: number; after: number; result: T | undefined; threw: boolean } | undefined;
      mockFn.mockImplementationOnce(err => {
        const before = getterFn.mock.calls.length;
        try {
          const result = realFn(err);
          captured = { before, after: getterFn.mock.calls.length, result, threw: false };
          return result;
        } catch {
          captured = { before, after: getterFn.mock.calls.length, result: undefined, threw: true };
          return expected;
        }
      });
      return () => {
        expect(mockFn).toHaveBeenCalledWith(target);
        expect(captured?.threw).toBe(false);
        expect(captured?.after).toBe(captured?.before);
        expect(captured?.result).toBe(expected);
      };
    };

    const msgGetter = jest.fn(
      () =>
        'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
    );
    const accessorPoisonErr = new WasmClientPoisonedError(
      'watchdog',
      Object.defineProperty(new Error('trap'), 'message', { get: msgGetter })
    );
    const verifyMsgGetter = assertNoNewCalls(
      mockHasOwnPoisoned,
      realHasOwnPoisoned,
      msgGetter,
      accessorPoisonErr,
      false
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(accessorPoisonErr);
    await run(swapClaim({ id: 'poisoned-accessor-msg' }));
    expect(snapshotClaimElsewhereDiagnostics(accessorPoisonErr)).toBeUndefined();
    verifyMsgGetter();

    const inheritedMsgPoisonErr = new WasmClientPoisonedError(
      'watchdog',
      Object.create({
        message:
          'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
      })
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(inheritedMsgPoisonErr);
    await run(swapClaim({ id: 'poisoned-inherited-msg' }));
    expect(snapshotClaimElsewhereDiagnostics(inheritedMsgPoisonErr)).toBeUndefined();

    const causeGetter = jest.fn(() => new WasmClientPoisonedError('watchdog'));
    const abortedWithAccessorCause = Object.defineProperty(new OperationAbortedError('op-1', 'cancelled'), 'cause', {
      get: causeGetter
    });
    const verifyCauseGetter = assertNoNewCalls(
      mockHasOwnPoisoned,
      realHasOwnPoisoned,
      causeGetter,
      abortedWithAccessorCause,
      false
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(abortedWithAccessorCause);
    await run(swapClaim({ id: 'aborted-accessor-cause' }));
    expect(snapshotClaimElsewhereDiagnostics(abortedWithAccessorCause)).toBeUndefined();
    verifyCauseGetter();

    const nameGetter = jest.fn(() => 'WasmClientPoisonedError');
    const abortedWithNameGetterCause = Object.assign(new OperationAbortedError('op-2', 'cancelled'), {
      cause: Object.defineProperty(new Error('trap'), 'name', { get: nameGetter })
    });
    const verifyNameGetter = assertNoNewCalls(
      mockHasOwnPoisoned,
      realHasOwnPoisoned,
      nameGetter,
      abortedWithNameGetterCause,
      false
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(abortedWithNameGetterCause);
    await run(swapClaim({ id: 'aborted-name-getter-cause' }));
    expect(snapshotClaimElsewhereDiagnostics(abortedWithNameGetterCause)).toBeUndefined();
    verifyNameGetter();

    const inheritedPoisonErr = Object.setPrototypeOf(requestNoteConsumed(), {
      cause: new WasmClientPoisonedError('watchdog')
    });
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(inheritedPoisonErr);
    await run(swapClaim({ id: 'inherited-poison-cause' }));
    expect(snapshotClaimElsewhereDiagnostics(inheritedPoisonErr)).toBeUndefined();

    // Early Guardian catch exits clear stale diagnostics, and unconfirmed-routed errors skip poisoned_pipeline.
    const lockedErr = Object.assign(new Error('Wallet locked'), { reason: 'locked' });
    annotateClaimElsewhereDiagnostics(lockedErr, { claimElsewhereExit: 'ineligible_row' });
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(lockedErr);
    await expect(run(swapClaim({ id: 'locked-clears-stale' }))).rejects.toBe(lockedErr);
    expect(snapshotClaimElsewhereDiagnostics(lockedErr)).toBeUndefined();

    const unconfirmedExecErr = Object.assign(
      new GuardianExecutionFailedError({
        proposalId: '0x01',
        execution: { status: 'failed' } as never,
        pendingTransactionId: null,
        rolledBack: false
      }),
      { cause: new WasmClientPoisonedError('watchdog', requestNoteConsumed()) }
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(unconfirmedExecErr);
    await run(swapClaim({ id: 'unconfirmed-exec-no-poison-exit' }));
    expect(snapshotClaimElsewhereDiagnostics(unconfirmedExecErr)).toBeUndefined();

    const inDoubtExecErr = new GuardianExecutionInDoubtError({
      proposalId: '0x01',
      pendingTransactionId: '0x02',
      cause: new WasmClientPoisonedError('watchdog', requestNoteConsumed())
    });
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(inDoubtExecErr);
    await run(swapClaim({ id: 'in-doubt-no-poison-exit' }));
    expect(snapshotClaimElsewhereDiagnostics(inDoubtExecErr)).toBeUndefined();

    // Poisoned chain with indefinite-submit text at depth 6 emits no poisoned_pipeline exit.
    let depth6Indef: Error = new Error('submission came back without a definite outcome');
    for (let i = 0; i < 4; i++) depth6Indef = new Error('outer', { cause: depth6Indef });
    const poisonedIndefErr = new WasmClientPoisonedError(
      'watchdog',
      Object.assign(requestNoteConsumed(), { cause: depth6Indef })
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(poisonedIndefErr);
    await run(swapClaim({ id: 'poisoned-indef-depth6' }));
    expect(snapshotClaimElsewhereDiagnostics(poisonedIndefErr)).toBeUndefined();

    // Tagged callable rejections never enter recovery or annotate ineligible_row.
    mockGetInputNoteDetails.mockClear();
    mockNotesClaimedByAccount.mockClear();
    const fnAuth = Object.defineProperties(() => {}, {
      name: { value: 'ConsumeNoteNotAuthenticatedError' },
      code: { value: 'consume_notes_note_not_authenticated' }
    });
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(fnAuth);
    await run(swapClaim({ id: 'callable-eligible-ignored' }));
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(mockNotesClaimedByAccount).not.toHaveBeenCalled();
    expect(snapshotClaimElsewhereDiagnostics(fnAuth)).toBeUndefined();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(fnAuth);
    await run(claim({ id: 'callable-ineligible-ignored', consumeEntryPoint: 'dapp' }));
    expect(snapshotClaimElsewhereDiagnostics(fnAuth)).toBeUndefined();

    const wrappedProtoNameGetter = jest.fn(() => 'OtherError');
    const poisonedWithUnreadableProto = new WasmClientPoisonedError(
      'watchdog',
      Object.assign(Object.create(Object.defineProperty({}, 'name', { get: wrappedProtoNameGetter })), {
        message:
          'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed',
        cause: undefined
      })
    );
    const verifyUnreadableProto = assertNoNewCalls(
      mockHasOwnPoisoned,
      realHasOwnPoisoned,
      wrappedProtoNameGetter,
      poisonedWithUnreadableProto,
      false
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(poisonedWithUnreadableProto);
    await run(swapClaim({ id: 'unreadable-proto-no-poison-exit' }));
    expect(snapshotClaimElsewhereDiagnostics(poisonedWithUnreadableProto)).toBeUndefined();
    verifyUnreadableProto();

    // Ineligible rows classify via own-data classifyProposalCreateRejection only (no getter calls, no precedence bypass).
    const ineligibleGetter = jest.fn(
      () =>
        'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
    );
    const ineligibleAccessorErr = Object.defineProperty(new Error('trap'), 'message', { get: ineligibleGetter });
    const verifyIneligibleGetter = assertNoNewCalls(
      mockClassifyProposalCreate,
      realClassify,
      ineligibleGetter,
      ineligibleAccessorErr,
      'unreadable'
    );
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(ineligibleAccessorErr);
    await run(claim({ id: 'ineligible-accessor-msg', consumeEntryPoint: 'dapp' }));
    expect(snapshotClaimElsewhereDiagnostics(ineligibleAccessorErr)).toBeUndefined();
    verifyIneligibleGetter();

    for (const [id, err] of [
      [
        'ineligible-inherited-msg',
        Object.create({
          message:
            'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
        })
      ],
      ['ineligible-inherited-cause', Object.setPrototypeOf(new Error('outer'), { cause: requestNoteConsumed() })],
      [
        'ineligible-prefix-precedence',
        new Error(
          'failed to get input note: failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
        )
      ],
      [
        'ineligible-vault-shortfall-precedence',
        new Error(
          'assertion failed with error code: 644413868907058392 failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed'
        )
      ]
    ] as const) {
      mockCreateConsumeNotesProposal.mockRejectedValueOnce(err);
      await run(
        claim({
          id,
          consumeEntryPoint: 'swap_settlement',
          extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
        })
      );
      expect(snapshotClaimElsewhereDiagnostics(err)).toBeUndefined();
    }

    const noIdsErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(noIdsErr);
    await run(swapClaim({ id: 'no-note-ids', noteId: undefined, noteIds: [] }));
    expect(snapshotClaimElsewhereDiagnostics(noIdsErr)).toEqual({ claimElsewhereExit: 'no_note_ids' });

    const missingErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(missingErr);
    mockGetInputNoteDetails.mockResolvedValueOnce([]);
    await run(swapClaim({ id: 'missing-details' }));
    expect(snapshotClaimElsewhereDiagnostics(missingErr)).toEqual({
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereNoteState: 'missing'
    });

    const localErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(localErr);
    mockGetInputNoteDetails.mockResolvedValueOnce([
      { noteId: '0xNOTE', state: InputNoteState.ConsumedAuthenticatedLocal }
    ]);
    await run(swapClaim({ id: 'local-consumed' }));
    expect(snapshotClaimElsewhereDiagnostics(localErr)).toEqual({
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereNoteState: 'consumed_local'
    });

    const readErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(readErr);
    mockGetInputNoteDetails.mockRejectedValueOnce(new Error('lock timeout'));
    await run(swapClaim({ id: 'read-error' }));
    expect(snapshotClaimElsewhereDiagnostics(readErr)).toEqual({ claimElsewhereExit: 'read_error' });

    const removeRaceErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(removeRaceErr);
    mockNotesClaimedByAccount.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'remove-race' }).modify(t => {
        t.mayHaveSubmitted = true;
      });
      return new Set(['note']);
    });
    await run(swapClaim({ id: 'remove-race' }));
    expect(snapshotClaimElsewhereDiagnostics(removeRaceErr)).toEqual({ claimElsewhereExit: 'remove_lost_race' });

    const requeueRaceErr = requestNoteConsumed();
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(requeueRaceErr);
    mockNotesClaimedByAccount.mockImplementationOnce(async (onRead?: (outcome: ClaimedNotesHistoryRead) => void) => {
      onRead?.('complete');
      await Repo.transactions.where({ id: 'requeue-race' }).modify(t => {
        t.mayHaveSubmitted = true;
      });
      return new Set(['other']);
    });
    await run(swapClaim({ id: 'requeue-race' }));
    expect(snapshotClaimElsewhereDiagnostics(requeueRaceErr)).toEqual({ claimElsewhereExit: 'requeue_lost_race' });
    expect(snapshotClaimElsewhereDiagnostics(requeueRaceErr)).not.toHaveProperty('claimElsewhereHistoryState');

    const otherErr = new Error('failed to build transaction request: boom');
    mockCreateConsumeNotesProposal.mockRejectedValueOnce(otherErr);
    await run(swapClaim({ id: 'unrelated-err' }));
    expect(snapshotClaimElsewhereDiagnostics(otherErr)).toBeUndefined();
  });
});
