// Real Dexie, real judgement and writes; external reads and bridge adoption are faked.
import { getMessage } from 'lib/i18n/core';
import { inVerdictTurn } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';
import { snapshotPendingRetry } from 'lib/telemetry/ui-producer-diagnostics';

import { ClaimFeeContext, getClaimFeeAhead } from './claim-fee';
import {
  guardianHoldRetryMessage,
  TRANSACTION_BEING_CHECKED_RETRY_ERROR,
  TRANSACTION_LANDING_PENDING_RETRY_ERROR,
  TRANSACTION_RETRY_UNSAFE_ERROR
} from './constants';
import { generateTransactionsLoop } from './index';
import { ClaimFeeRefusedError } from './initiate';
import { NodeReads, RPC_READ_TIMEOUT_MS } from './reconcile-reads';
import { reconcileUnconfirmedTransactions } from './reconcile-unconfirmed';
import { acknowledgementOf, requeueFailedTransaction, RETRY_REFUSAL_COPY, RetryOptions } from './retry';
import { isGuardianHoldRetryError } from './retry-refusal';
import { ISubmitEvidence, ITransaction, ITransactionStatus } from '../db/types';
import { NoteTypeEnum } from '../types';

const mockNode: { current: NodeReads | undefined } = { current: undefined };
jest.mock('./reconcile-reads', () => ({
  ...jest.requireActual('./reconcile-reads'),
  createNodeReads: async () => mockNode.current
}));
const mockVerifySendLanded = jest.fn(async (): Promise<'landed' | 'unknown'> => 'unknown');
jest.mock('./cancel', () => ({
  ...jest.requireActual('./cancel'),
  verifySendLanded: () => mockVerifySendLanded()
}));
jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0]
}));
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn() }));
jest.mock('../activity/notes', () => ({ queueNoteImport: jest.fn(), importAllNotes: jest.fn() }));
jest.mock('../activity/bridge-in', () => ({
  ...jest.requireActual('../activity/bridge-in'),
  adoptLandedConsume: jest.fn()
}));
const mockReadClaimFeeContext = jest.fn<Promise<ClaimFeeContext>, [string]>();
jest.mock('./claim-fee', () => ({
  ...jest.requireActual('./claim-fee'),
  readClaimFeeContext: (accountId: string) => mockReadClaimFeeContext(accountId)
}));

type CopyKey = keyof typeof RETRY_REFUSAL_COPY;

const NOW = Math.floor(Date.now() / 1000);
const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const HEADER = hex(1);
const INITIAL = hex(10);
const FINAL = hex(11);
const OTHER = hex(12);
const NOTE = hex(20);

const node = (
  tip: { blockNum: number; commitment?: string; nonce?: string },
  options: { notes?: Record<string, number>; header?: string; tipFails?: boolean } = {}
): NodeReads => ({
  blockCommitment: async () => options.header ?? HEADER,
  account: async () => (options.tipFails ? { ok: false, pruned: false, timedOut: false } : { ok: true, state: tip }),
  noteInclusions: async ids => {
    const found = new Map<string, number>();
    for (const id of ids) {
      const block = options.notes?.[id];
      if (block !== undefined) found.set(id, block);
    }
    return found;
  },
  nullifierHeight: async () => null
});
const UNDECIDED = node({ blockNum: 150, commitment: OTHER });
const DEAD = node({ blockNum: 750, commitment: INITIAL });
const LANDED = node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } });

const entry = (overrides: Partial<ISubmitEvidence> = {}): ISubmitEvidence => ({
  attemptId: 'a1',
  capturedAt: NOW - 60,
  source: 'stage',
  transactionId: hex(2),
  initialCommitment: INITIAL,
  finalCommitment: FINAL,
  initialNonce: '5',
  outputNoteIds: [NOTE],
  nullifiers: [],
  refBlock: 100,
  refBlockCommitment: HEADER,
  expirationBlock: 700,
  ...overrides
});

const unconfirmedSend = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'tx-1',
  type: 'send',
  accountId: 'mtst1acct_s',
  status: ITransactionStatus.Unconfirmed,
  initiatedAt: NOW - 120,
  processingStartedAt: NOW - 110,
  completedAt: NOW - 100,
  attemptId: 'a1',
  stage: 'sending',
  mayHaveSubmitted: true,
  error: 'no definite outcome',
  noteType: NoteTypeEnum.Public,
  displayIcon: 'SEND',
  submitEvidence: [entry()],
  ...overrides
});

const EMPTY_FEE_CONTEXT: ClaimFeeContext = {
  vaultFeeAsset: 0n,
  nativeAssetId: 'native-faucet',
  verificationBaseFee: 10000
};
const failedConsume = (overrides: Partial<ITransaction> = {}): ITransaction =>
  unconfirmedSend({
    id: 'fee-retry',
    type: 'consume',
    status: ITransactionStatus.Failed,
    stage: 'executing',
    queuedSeq: 1,
    noteId: 'token-note',
    noteIds: ['token-note'],
    faucetId: 'token-faucet',
    amount: 7n,
    consumedNotes: [
      { id: 'token-note', senderAddress: 'sender', faucetId: 'token-faucet', amount: 7n, carriesMoreAssets: false }
    ],
    submitEvidence: [entry({ verdict: 'never-committed' })],
    neverCommittedAt: NOW - 5,
    cancelledInFlightAt: NOW - 7200,
    failureDiagnostics: { authPreparation: 'provided', authLayout: 'fee', commitmentMatch: 'neither' },
    requestBytes: new Uint8Array([1, 2, 3]),
    extraInputs: { swapOrderTxId: 'order-1', swapSettleKind: 'settle' },
    stageTimestamps: { executing: 1000 },
    nextEligibleAt: NOW + 100,
    unauthorizedRetryUntil: NOW + 200,
    claimedElsewhereCheckUntil: NOW + 150,
    requeueStreak: { arm: 'guardian-unreachable', count: 3 },
    guardianBusy: true,
    rawError: 'fee withdrawal failed',
    displayMessage: 'Failed',
    displayIcon: 'FAILED',
    ...overrides
  });
const fundingClaim = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'fee-funding',
  type: 'consume',
  accountId: 'mtst1acct_funding',
  status: ITransactionStatus.Queued,
  initiatedAt: NOW - 180,
  noteId: 'native-note',
  noteIds: ['native-note'],
  consumedNotes: [
    { id: 'native-note', senderAddress: 'sender', faucetId: 'native-faucet', amount: 10000n, carriesMoreAssets: false }
  ],
  displayIcon: 'RECEIVE',
  ...overrides
});

const read = () => Repo.transactions.where({ id: 'tx-1' }).first();
const refusal = (txId = 'tx-1', options: RetryOptions = {}): Promise<unknown> =>
  requeueFailedTransaction(txId, options).then(
    () => undefined,
    (e: unknown) => e
  );

beforeEach(async () => {
  jest.clearAllMocks();
  // clearAllMocks keeps an implementation a test installed, which would leak a late stamp into the next test.
  mockVerifySendLanded.mockImplementation(async () => 'unknown');
  mockReadClaimFeeContext.mockReset();
  mockReadClaimFeeContext.mockResolvedValue(EMPTY_FEE_CONTEXT);
  mockNode.current = UNDECIDED;
  await Repo.transactions.clear();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
});

describe('the manual consume Retry fee gate', () => {
  it('consume Retry refuses a known shortage and requeues behind funding', async () => {
    const failed = failedConsume({ feeAdmission: 'balance_unknown' });
    await Repo.transactions.add(failed);
    const before = await Repo.transactions.get(failed.id);

    await expect(requeueFailedTransaction(failed.id)).rejects.toMatchObject({ name: 'ClaimFeeRefusedError' });
    expect(await Repo.transactions.get(failed.id)).toEqual(before);
    expect(await refusal(failed.id)).toBeInstanceOf(ClaimFeeRefusedError);

    const funding = fundingClaim();
    await Repo.transactions.add(funding);
    await requeueFailedTransaction(failed.id);
    const requeued = await Repo.transactions.get(failed.id);
    expect(requeued).toMatchObject({
      status: ITransactionStatus.Queued,
      feeAdmission: 'ahead_native',
      submitEvidence: failed.submitEvidence,
      requestBytes: failed.requestBytes,
      extraInputs: failed.extraInputs,
      consumedNotes: failed.consumedNotes,
      displayIcon: 'RECEIVE'
    });
    expect(requeued?.queuedSeq).toBeGreaterThan(1);
    expect(requeued).not.toHaveProperty('failureDiagnostics');
    for (const field of [
      'stage',
      'stageTimestamps',
      'processingStartedAt',
      'attemptId',
      'completedAt',
      'mayHaveSubmitted',
      'cancelledInFlightAt',
      'neverCommittedAt',
      'nextEligibleAt',
      'unauthorizedRetryUntil',
      'claimedElsewhereCheckUntil',
      'requeueStreak',
      'guardianBusy',
      'error',
      'rawError',
      'displayMessage'
    ]) {
      expect(requeued).toHaveProperty(field, undefined);
    }
  });

  it.each([
    { vaultFeeAsset: 10000n, admission: 'known_sufficient' },
    { vaultFeeAsset: null, admission: 'balance_unknown' }
  ])('consume Retry replaces the earlier admission with $admission', async ({ vaultFeeAsset, admission }) => {
    const failed = failedConsume({ feeAdmission: 'fee_unknown' });
    await Repo.transactions.add(failed);
    mockReadClaimFeeContext.mockResolvedValue({ ...EMPTY_FEE_CONTEXT, vaultFeeAsset });

    await requeueFailedTransaction(failed.id);

    expect(await Repo.transactions.get(failed.id)).toMatchObject({
      status: ITransactionStatus.Queued,
      feeAdmission: admission
    });
  });

  it('consume Retry treats legacy assets as unknown and excludes itself from ahead', async () => {
    const knownTokenRow = failedConsume();
    await Repo.transactions.add(knownTokenRow);
    await expect(requeueFailedTransaction(knownTokenRow.id)).rejects.toMatchObject({ name: 'ClaimFeeRefusedError' });
    expect(await Repo.transactions.get(knownTokenRow.id)).toEqual(knownTokenRow);

    // A Failed row is already absent by status; pin self-exclusion while the same id is otherwise eligible.
    await Repo.transactions.put(fundingClaim({ id: knownTokenRow.id }));
    expect(await getClaimFeeAhead(knownTokenRow.accountId, knownTokenRow.id)).toEqual([]);
    await Repo.transactions.put(knownTokenRow);

    const refusesWith = async (ahead: ITransaction) => {
      await Repo.transactions.clear();
      await Repo.transactions.add(failedConsume());
      await Repo.transactions.add(ahead);
      await expect(requeueFailedTransaction(knownTokenRow.id)).rejects.toMatchObject({ name: 'ClaimFeeRefusedError' });
      expect(await Repo.transactions.get(knownTokenRow.id)).toEqual(knownTokenRow);
    };
    await refusesWith(fundingClaim({ status: ITransactionStatus.Failed }));
    await refusesWith(fundingClaim({ status: ITransactionStatus.Unconfirmed }));
    await refusesWith(fundingClaim({ status: ITransactionStatus.Completed }));
    await refusesWith(fundingClaim({ accountId: 'mtst1other_s' }));
    await refusesWith(fundingClaim({ type: 'execute' }));

    const admits = async (
      overrides: Partial<ITransaction>,
      context: ClaimFeeContext = EMPTY_FEE_CONTEXT,
      ahead?: ITransaction
    ) => {
      await Repo.transactions.clear();
      const legacyRow = failedConsume(overrides);
      await Repo.transactions.add(legacyRow);
      if (ahead !== undefined) await Repo.transactions.add(ahead);
      mockReadClaimFeeContext.mockResolvedValue(context);
      await requeueFailedTransaction(legacyRow.id);
      expect(await Repo.transactions.get(legacyRow.id)).toMatchObject({ status: ITransactionStatus.Queued });
    };
    await admits({
      consumedNotes: [{ id: 'token-note', senderAddress: 'sender', faucetId: 'token-faucet', amount: 7n }]
    });
    await admits({ consumedNotes: undefined });
    await admits({ consumedNotes: [] });
    await admits({ noteIds: ['token-note', 'missing-record'] });
    await admits({}, { ...EMPTY_FEE_CONTEXT, vaultFeeAsset: null });
    await admits({}, { ...EMPTY_FEE_CONTEXT, nativeAssetId: null });
    await admits({}, { ...EMPTY_FEE_CONTEXT, verificationBaseFee: null });
    await admits({}, EMPTY_FEE_CONTEXT, fundingClaim({ status: ITransactionStatus.Queued }));
    await admits(
      {},
      EMPTY_FEE_CONTEXT,
      fundingClaim({ status: ITransactionStatus.GeneratingTransaction, restoredFromBackup: true })
    );
    await admits({}, EMPTY_FEE_CONTEXT, fundingClaim({ consumedNotes: undefined }));
    await admits({
      consumedNotes: [
        {
          id: 'token-note',
          senderAddress: 'sender',
          faucetId: 'native-faucet',
          amount: 10000n,
          carriesMoreAssets: false
        }
      ]
    });
  });

  it('consume fee refusal does not replace a landed or evidence-changed verdict', async () => {
    const failed = failedConsume();
    await Repo.transactions.add(failed);
    await expect(requeueFailedTransaction(failed.id)).rejects.toMatchObject({ name: 'ClaimFeeRefusedError' });

    await Repo.transactions.clear();
    mockNode.current = LANDED;
    const landedRow = failedConsume({ id: 'fee-landed', neverCommittedAt: undefined, submitEvidence: [entry()] });
    await Repo.transactions.add(landedRow);
    await requeueFailedTransaction(landedRow.id);
    expect(await Repo.transactions.get(landedRow.id)).toMatchObject({ status: ITransactionStatus.Completed });

    await Repo.transactions.clear();
    const changedEvidenceRow = failedConsume({
      id: 'fee-changed',
      neverCommittedAt: undefined,
      submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text' }]
    });
    const newerEvidence: ISubmitEvidence[] = [
      { attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text', transactionId: hex(2) }
    ];
    await Repo.transactions.add(changedEvidenceRow);
    mockReadClaimFeeContext.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: changedEvidenceRow.id }).modify(row => {
        row.submitEvidence = newerEvidence;
      });
      return EMPTY_FEE_CONTEXT;
    });
    // A fresh judgment must read the newly funded vault instead of reusing the first read's shortage.
    mockReadClaimFeeContext.mockResolvedValueOnce({ ...EMPTY_FEE_CONTEXT, vaultFeeAsset: 10000n });
    await requeueFailedTransaction(changedEvidenceRow.id);
    expect(await Repo.transactions.get(changedEvidenceRow.id)).toMatchObject({
      status: ITransactionStatus.Queued,
      submitEvidence: newerEvidence
    });

    await Repo.transactions.put(changedEvidenceRow);
    mockReadClaimFeeContext.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: changedEvidenceRow.id }).modify(row => {
        row.submitEvidence = [entry()];
      });
      return EMPTY_FEE_CONTEXT;
    });
    await requeueFailedTransaction(changedEvidenceRow.id);
    expect(await Repo.transactions.get(changedEvidenceRow.id)).toMatchObject({ status: ITransactionStatus.Completed });

    const declinesAfterRead = async (changes: Partial<ITransaction>) => {
      await Repo.transactions.clear();
      const movedRow = failedConsume();
      await Repo.transactions.add(movedRow);
      mockReadClaimFeeContext.mockImplementationOnce(async () => {
        await Repo.transactions.where({ id: movedRow.id }).modify(row => {
          Object.assign(row, changes);
        });
        return EMPTY_FEE_CONTEXT;
      });
      await requeueFailedTransaction(movedRow.id);
      expect(await Repo.transactions.get(movedRow.id)).toEqual({ ...movedRow, ...changes });
    };
    await declinesAfterRead({ status: ITransactionStatus.Completed });
    await declinesAfterRead({ stage: 'proving' });

    await Repo.transactions.clear();
    await Repo.transactions.add(failed);
    mockReadClaimFeeContext.mockImplementationOnce(async () => {
      await Repo.transactions.delete(failed.id);
      return EMPTY_FEE_CONTEXT;
    });
    await requeueFailedTransaction(failed.id);
    expect(await Repo.transactions.get(failed.id)).toBeUndefined();
  });
});

describe('Sepolia burns with an unresolved submit', () => {
  const burn = (overrides: Partial<ITransaction>) =>
    unconfirmedSend({
      type: 'bridged-send',
      amount: 2_830_000n,
      extraInputs: {
        provider: 'usdcx',
        destinationNetwork: 11155111,
        destinationAddress: '0xrecipient',
        usdcxBurn: {
          noteId: NOTE,
          destinationDomain: 0,
          sourceNetwork: 'testnet',
          phase: 'pending',
          payoutFeeAllowance: '1500000'
        }
      },
      processingStartedAt: undefined,
      completedAt: undefined,
      attemptId: undefined,
      stage: undefined,
      mayHaveSubmitted: undefined,
      ...overrides
    });

  it('refuses a crossing that arrived during the Retry check, even without an evidence array', async () => {
    const row = burn({ status: ITransactionStatus.Failed, submitEvidence: undefined });
    await Repo.transactions.put(row);
    mockVerifySendLanded.mockImplementationOnce(async () => {
      await Repo.transactions.update(row.id, { mayHaveSubmitted: true });
      return 'unknown';
    });
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(TRANSACTION_RETRY_UNSAFE_ERROR);
    expect(await read()).toEqual({ ...row, mayHaveSubmitted: true });
  });

  it('keeps a definitive verdict from the node instead of requeueing an old burn with a transaction id', async () => {
    mockNode.current = DEAD;
    const row = burn({ transactionId: hex(2), requestBytes: new Uint8Array([9]), mayHaveSubmitted: true });
    await Repo.transactions.put(row);
    const error = await refusal(row.id);
    const failed = await read();
    expect(failed).toMatchObject({
      status: ITransactionStatus.Failed,
      transactionId: row.transactionId,
      neverCommittedAt: expect.any(Number),
      submitEvidence: [expect.objectContaining({ verdict: 'never-committed' })]
    });
    expect(error).toHaveProperty('message', getMessage('withdrawalRecoveryUnavailable'));
    mockNode.current = LANDED;
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(getMessage('withdrawalRecoveryUnavailable'));
    expect(mockVerifySendLanded).not.toHaveBeenCalled();
    expect(await read()).toEqual(failed);
  });

  it('preserves a pre-submit stop and the negative verdict recorded before the requeue write', async () => {
    const row = burn({
      status: ITransactionStatus.Failed,
      requestBytes: new Uint8Array([9]),
      preSubmitKill: true,
      submitEvidence: undefined
    });
    await Repo.transactions.put(row);
    mockVerifySendLanded.mockImplementationOnce(async () => {
      await Repo.transactions.update(row.id, { neverCommittedAt: NOW });
      return 'unknown';
    });
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(getMessage('withdrawalRecoveryUnavailable'));
    expect(await read()).toEqual({ ...row, neverCommittedAt: NOW });
  });

  it('refuses a non-kill pre-submit stopped Sepolia burn with withdrawalRecoveryUnavailable instead of unsafe_retry', async () => {
    const row = burn({
      status: ITransactionStatus.Failed,
      processingStartedAt: NOW - 10,
      requestBytes: new Uint8Array([9]),
      preSubmitStop: true,
      submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 10, source: 'stage', preSubmitEnd: true }]
    });
    await Repo.transactions.put(row);
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(getMessage('withdrawalRecoveryUnavailable'));
    expect(await read()).toEqual(row);
  });

  it('respects a negative verdict recorded during the transaction id lookup', async () => {
    const row = burn({ status: ITransactionStatus.Failed, transactionId: hex(2), submitEvidence: undefined });
    await Repo.transactions.put(row);
    mockVerifySendLanded.mockImplementationOnce(async () => {
      await Repo.transactions.update(row.id, { neverCommittedAt: NOW });
      return 'landed';
    });
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(TRANSACTION_BEING_CHECKED_RETRY_ERROR);
    expect(await read()).toEqual({ ...row, neverCommittedAt: NOW });
  });

  it('refuses manual Retry on a reviewed Sepolia burn with neverCommittedAt and transactionId without erasing its verdict', async () => {
    const row = burn({
      status: ITransactionStatus.Failed,
      transactionId: hex(2),
      neverCommittedAt: NOW,
      preSubmitKill: true,
      submitEvidence: undefined,
      extraInputs: {
        provider: 'usdcx',
        destinationNetwork: 11155111,
        bridgeOperation: {
          version: 1,
          owner: 'wallet',
          operationId: 'op-sepolia',
          revision: '1',
          review: {},
          sepoliaBurn: {
            unlockId: 'unlock-1',
            noteId: hex(1),
            requestHash: hex(3),
            expiresAt: NOW * 1000 - 1
          }
        }
      }
    });
    await Repo.transactions.put(row);
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(getMessage('withdrawalRecoveryUnavailable'));
    expect(await read()).toEqual(row);
  });

  it('returns uncertain Queued burns to passive reconciliation and selects the next transaction in the same lap', async () => {
    const stale = burn({ status: ITransactionStatus.Queued, requestBytes: new Uint8Array([9]) });
    const legacy = burn({
      id: 'legacy',
      status: ITransactionStatus.Queued,
      submitEvidence: undefined,
      mayHaveSubmitted: true,
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    });
    const next = fundingClaim({ id: 'later', initiatedAt: NOW });
    await Repo.transactions.bulkPut([stale, legacy, next]);
    const prepare = jest.fn(async (_id: string) => ({ ready: false }));
    const sign = jest.fn();
    const signWord = jest.fn();
    await generateTransactionsLoop(sign, false, {
      prepareRecoveryTransaction: prepare,
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => '',
      signWord
    });
    expect(prepare.mock.calls).toEqual([[next.id]]);
    expect((await Repo.transactions.get(legacy.id))?.status).toBe(ITransactionStatus.Unconfirmed);
    const identity = {
      id: stale.id,
      amount: stale.amount,
      extraInputs: stale.extraInputs,
      submitEvidence: stale.submitEvidence,
      requestBytes: stale.requestBytes
    };
    expect(await read()).toMatchObject({ ...identity, status: ITransactionStatus.Unconfirmed });
    const storage = { get: async () => ({}), set: async () => {}, remove: async () => {} };
    await reconcileUnconfirmedTransactions({ storage, createReads: async () => LANDED });
    expect(await read()).toMatchObject({ ...identity, status: ITransactionStatus.Completed });
    // Legacy rows without provable submitEvidence stay Unconfirmed for manual status checks.
    expect((await Repo.transactions.get(legacy.id))?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(await Repo.transactions.count()).toBe(3);
    expect(sign).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });
});

describe('the tap-time proof (#1081)', () => {
  it('completes a row whose attempt landed, and queues nothing', async () => {
    mockNode.current = LANDED;
    await Repo.transactions.put(unconfirmedSend());
    await requeueFailedTransaction('tx-1');
    expect((await read())?.status).toBe(ITransactionStatus.Completed);
  });

  it('proves a dead row and requeues it in the same call, with no acknowledgement', async () => {
    mockNode.current = DEAD;
    await Repo.transactions.put(unconfirmedSend());
    await requeueFailedTransaction('tx-1');
    const row = await read();
    expect(row).toMatchObject({ status: ITransactionStatus.Queued });
    expect(row?.mayHaveSubmitted).toBeUndefined();
    expect(row?.attemptId).toBeUndefined();
    expect(row?.neverCommittedAt).toBeUndefined();
    expect(row?.submitEvidence?.[0]?.verdict).toBe('never-committed');
  });

  it('leaves an undecided row on today`s path: the acknowledgeable refusal, naming its attempt', async () => {
    await Repo.transactions.put(unconfirmedSend());
    const error = await refusal();
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.sendChecking);
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });

  it('a first sighting of a landing whose header re-read fails refuses with the wait message and requeues nothing', async () => {
    // The node answers the first header read and none after: the note is seen, the post-read check cannot be made.
    let headerReads = 0;
    mockNode.current = {
      ...LANDED,
      blockCommitment: async () => {
        headerReads += 1;
        return headerReads === 1 ? HEADER : undefined;
      }
    };
    await Repo.transactions.put(unconfirmedSend());
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(error).toHaveProperty('message', TRANSACTION_LANDING_PENDING_RETRY_ERROR);
    expect(snapshotPendingRetry(error)).toBe('landing_pending');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(row?.submitEvidence?.[0]?.landingSeenAtBlock).toBeUndefined();
  });

  it('a recorded landing whose reads fail this time refuses with the wait message, never the acknowledgement', async () => {
    mockNode.current = node({ blockNum: 150 }, { tipFails: true });
    await Repo.transactions.put(
      unconfirmedSend({ submitEvidence: [entry({ landingSeenAtBlock: 140, landingSeenBy: 2 })] })
    );
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(error).toHaveProperty('message', TRANSACTION_LANDING_PENDING_RETRY_ERROR);
    expect(snapshotPendingRetry(error)).toBe('landing_pending');
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
  });

  it('a row with evidence and no transactionId never reaches the hard refusal', async () => {
    await Repo.transactions.put(unconfirmedSend());
    const error = await refusal();
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty('message', expect.stringMatching(/cannot be retried automatically/));
  });
});

describe('the safe marker (#1081)', () => {
  it('skips both may-have-submitted refusals', async () => {
    await Repo.transactions.put(unconfirmedSend({ status: ITransactionStatus.Failed, neverCommittedAt: NOW - 5 }));
    await requeueFailedTransaction('tx-1');
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });

  it('keeps the liveness refusal, with copy that says the attempt is proven dead (PN-1), and keeps the marker', async () => {
    await Repo.transactions.put(
      unconfirmedSend({ status: ITransactionStatus.Failed, neverCommittedAt: NOW - 5, cancelledInFlightAt: NOW - 1 })
    );
    const error = await refusal();
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.sendLiveProven);
    expect(acknowledgementOf(error)).toBeNull();
    expect((await read())?.neverCommittedAt).toBe(NOW - 5);
  });

  it.each<['execute' | 'swap' | 'bridged-send', CopyKey]>([
    ['execute', 'executeLiveProven'],
    ['swap', 'swapLiveProven'],
    ['bridged-send', 'sendLiveProven']
  ])(
    'a proven %s still meets the liveness refusal through a recent end, with the proven copy (PN-1)',
    async (type, copy) => {
      await Repo.transactions.put(
        unconfirmedSend({
          type,
          ...(type === 'bridged-send'
            ? { extraInputs: { provider: 'agglayer' }, requestBytes: new Uint8Array([1]) }
            : {}),
          status: ITransactionStatus.Failed,
          neverCommittedAt: NOW - 5,
          submitEvidence: [entry({ verdict: 'never-committed', endedBy: 'out-of-band', endedAt: NOW - 1 })]
        })
      );
      const error = await refusal();
      expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY[copy]);
      expect(error).toHaveProperty('message', expect.stringMatching(/^The network confirmed this/));
    }
  );

  it('a proven Agglayer row whose pipeline may still run meets the liveness refusal, which no acknowledgement passes', async () => {
    await Repo.transactions.put(
      unconfirmedSend({
        type: 'bridged-send',
        extraInputs: { provider: 'agglayer' },
        requestBytes: new Uint8Array([1]),
        status: ITransactionStatus.Failed,
        neverCommittedAt: NOW - 5,
        cancelledInFlightAt: NOW - 1,
        submitEvidence: [entry({ verdict: 'never-committed', endedBy: 'kill', endedAt: NOW - 1 })]
      })
    );
    const error = await refusal();
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.sendLiveProven);
    expect(acknowledgementOf(error)).toBeNull();
    expect(await refusal('tx-1', { acknowledged: { attemptId: 'a1' } })).toHaveProperty(
      'message',
      RETRY_REFUSAL_COPY.sendLiveProven
    );
    expect((await read())?.status).toBe(ITransactionStatus.Failed);
  });
});

describe('an unproven execute is acknowledgeable (#1081)', () => {
  const execute = (overrides: Partial<ITransaction> = {}) =>
    unconfirmedSend({
      type: 'execute',
      requestBytes: new Uint8Array([1]),
      submitEvidence: [entry({ fromExecute: true, expirationBlock: undefined })],
      ...overrides
    });

  it('an Unconfirmed execute whose entries list no nullifier requeues only with a matching acknowledgement', async () => {
    await Repo.transactions.put(execute());
    const error = await refusal();
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.executeChecking);
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });

  it('one whose landing is seen at the tip while the follow-up account read fails refuses with the wait message', async () => {
    // The tip holds E.final; the read at the reference block (within the history the node keeps) fails.
    mockNode.current = {
      ...node({ blockNum: 150, commitment: FINAL, nonce: '6' }),
      account: async (_id, atBlock) =>
        atBlock === undefined
          ? { ok: true, state: { blockNum: 150, commitment: FINAL, nonce: '6' } }
          : { ok: false, pruned: false, timedOut: false }
    };
    await Repo.transactions.put(
      execute({
        submitEvidence: [entry({ fromExecute: true, outputNoteIds: [], refBlock: 140, expirationBlock: undefined })]
      })
    );
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(error).toHaveProperty('message', TRANSACTION_LANDING_PENDING_RETRY_ERROR);
    expect(snapshotPendingRetry(error)).toBe('landing_pending');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(row?.submitEvidence?.[0]?.landingSeenAtBlock).toBeUndefined();
  });

  describe('the account that created its attempt note (#2147)', () => {
    /** NOTE on chain as `creator` created it: a read naming another sender gets no answer, as the real read's. */
    const heldBy = (creator: string) => {
      const noteInclusions = jest.fn(
        async (
          ...[, , sender]: Parameters<NodeReads['noteInclusions']>
        ): Promise<ReadonlyMap<string, number> | undefined> =>
          sender === undefined || sender === creator ? new Map([[NOTE, 140]]) : undefined
      );
      mockNode.current = { ...node({ blockNum: 150, commitment: OTHER }), noteInclusions };
      return noteInclusions;
    };

    it('a note the node holds only as another account`s meets the acknowledgeable refusal, never a completion', async () => {
      const noteInclusions = heldBy('mtst1other');
      await Repo.transactions.put(execute());
      const error = await refusal();
      expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.executeChecking);
      expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row?.submitEvidence?.[0]?.landingSeenAtBlock).toBeUndefined();
      expect(noteInclusions.mock.calls).toStrictEqual([[[NOTE], RPC_READ_TIMEOUT_MS, 'mtst1acct_s']]);
    });

    it('a note its own account created completes it on the first Retry', async () => {
      const noteInclusions = heldBy('mtst1acct_s');
      await Repo.transactions.put(execute());
      expect(await refusal()).toBeUndefined();
      expect(await read()).toMatchObject({ status: ITransactionStatus.Completed, transactionId: hex(2) });
      expect(noteInclusions.mock.calls).toStrictEqual([[[NOTE], RPC_READ_TIMEOUT_MS, 'mtst1acct_s']]);
    });
  });

  it('one whose entry lists a nullifier requeues as today', async () => {
    await Repo.transactions.put(
      execute({ submitEvidence: [entry({ fromExecute: true, nullifiers: [hex(30)], expirationBlock: undefined })] })
    );
    await requeueFailedTransaction('tx-1');
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });

  it('a killed execute meets the liveness refusal inside the window, with no acknowledgement to give', async () => {
    await Repo.transactions.put(
      execute({
        status: ITransactionStatus.Failed,
        submitEvidence: [
          { attemptId: 'a1', capturedAt: NOW - 5, source: 'kill', endedBy: 'kill', endedAt: NOW - 5, fromExecute: true }
        ]
      })
    );
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.executeLive);
    expect(acknowledgementOf(error)).toBeNull();
    expect((await read())?.status).toBe(ITransactionStatus.Failed);
  });

  it('past the window it meets the acknowledgeable refusal, answered by that attempt`s id', async () => {
    await Repo.transactions.put(
      execute({
        status: ITransactionStatus.Failed,
        submitEvidence: [
          {
            attemptId: 'a1',
            capturedAt: NOW - 7200,
            source: 'kill',
            endedBy: 'kill',
            endedAt: NOW - 7200,
            fromExecute: true
          }
        ]
      })
    );
    const error = await refusal();
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.executeStopped);
  });

  it('a #1250 Failed execute with no entries and no attempt id is refused with a null attempt', async () => {
    await Repo.transactions.put(
      execute({ status: ITransactionStatus.Failed, attemptId: undefined, submitEvidence: undefined })
    );
    expect(acknowledgementOf(await refusal())).toEqual({ attemptId: null });
  });

  it('an execute whose run has an id and no entry provably ended before its submit, and requeues as today', async () => {
    await Repo.transactions.put(
      execute({ status: ITransactionStatus.Failed, mayHaveSubmitted: undefined, submitEvidence: [] })
    );
    await requeueFailedTransaction('tx-1');
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });

  it('an end entry with no flag still meets the refusal', async () => {
    await Repo.transactions.put(
      execute({
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: undefined,
        submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 7200, source: 'end', fromExecute: true }]
      })
    );
    expect(acknowledgementOf(await refusal())).toEqual({ attemptId: 'a1' });
  });

  it('A dead by row 5 beside a retired pin B requeues with no acknowledgement', async () => {
    mockNode.current = node({ blockNum: 150, commitment: OTHER, nonce: '6' });
    await Repo.transactions.put(
      execute({
        attemptId: 'b',
        submitEvidence: [
          entry({ fromExecute: true, expirationBlock: undefined }),
          { attemptId: 'b', capturedAt: NOW, source: 'pin', preSubmitEnd: true, fromExecute: true }
        ]
      })
    );
    await requeueFailedTransaction('tx-1');
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
  });
});

describe('acknowledgements name their attempt (#1081)', () => {
  it('a stale acknowledgement counts as absent', async () => {
    await Repo.transactions.put(
      unconfirmedSend({ attemptId: 'a2', submitEvidence: [entry(), entry({ attemptId: 'a2', transactionId: hex(3) })] })
    );
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a2' });
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
  });

  it('a row from before this change takes { attemptId: null }, which stops working once the row runs again', async () => {
    const legacy = unconfirmedSend({
      status: ITransactionStatus.Failed,
      attemptId: undefined,
      submitEvidence: undefined
    });
    await Repo.transactions.put(legacy);
    expect(acknowledgementOf(await refusal())).toEqual({ attemptId: null });
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: null } });
    expect((await read())?.status).toBe(ITransactionStatus.Queued);
    await Repo.transactions.put({ ...legacy, attemptId: 'a9', mayHaveSubmitted: true });
    expect(acknowledgementOf(await refusal('tx-1', { acknowledged: { attemptId: null } }))).toEqual({
      attemptId: 'a9'
    });
  });
});

describe('the requeue write and evidence that moves under Retry (#1081)', () => {
  it('a late stamp filling evidence makes the write a no-op, and the rejudge finds the landing', async () => {
    await Repo.transactions.put(
      unconfirmedSend({
        submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text', transactionId: hex(2) }]
      })
    );
    mockNode.current = LANDED;
    mockVerifySendLanded.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'tx-1' }).modify(row => {
        row.submitEvidence = [entry()];
      });
      return 'unknown';
    });
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect((await read())?.status).toBe(ITransactionStatus.Completed);
  });

  it('the second judging takes no acknowledgement: a send whose evidence moved under Retry is refused again', async () => {
    await Repo.transactions.put(
      unconfirmedSend({ submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text' }] })
    );
    mockVerifySendLanded.mockImplementationOnce(async () => {
      await Repo.transactions.where({ id: 'tx-1' }).modify(row => {
        row.submitEvidence = [{ attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text', transactionId: hex(2) }];
      });
      return 'unknown';
    });
    const error = await refusal('tx-1', { acknowledged: { attemptId: 'a1' } });
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
  });

  it('two changes end the call with the being-checked refusal and queue nothing', async () => {
    // An execute whose entry lists a nullifier needs no acknowledgement, so both judgings reach the write (a send's
    // second, unacknowledged judging refuses before it).
    await Repo.transactions.put(
      unconfirmedSend({
        type: 'execute',
        requestBytes: new Uint8Array([1]),
        submitEvidence: [{ attemptId: 'a1', capturedAt: NOW - 60, source: 'error-text', nullifiers: [hex(30)] }]
      })
    );
    let n = 0;
    mockVerifySendLanded.mockImplementation(async () => {
      n += 1;
      await Repo.transactions.where({ id: 'tx-1' }).modify(row => {
        row.submitEvidence = [
          ...(row.submitEvidence ?? []),
          { attemptId: `late-${n}`, capturedAt: NOW, source: 'end' }
        ];
      });
      return 'unknown';
    });
    const error = await refusal();
    expect(error).toHaveProperty('message', TRANSACTION_BEING_CHECKED_RETRY_ERROR);
    expect(snapshotPendingRetry(error)).toBe('verdict_busy');
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
  });

  it('Retry`s own writes never void it: a persisted network mark still requeues an acknowledged send', async () => {
    mockNode.current = node({ blockNum: 150, commitment: OTHER }, { header: OTHER });
    await Repo.transactions.put(unconfirmedSend());
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Queued);
    expect(row?.submitEvidence?.[0]?.otherNetworkSince).toEqual(expect.any(Number));
  });
});

describe('the verdict lock (#1081)', () => {
  it('a Retry started during a pass waits for it, then judges the row as the pass left it', async () => {
    mockNode.current = LANDED;
    await Repo.transactions.put(unconfirmedSend());
    let release: () => void = () => {};
    const pass = inVerdictTurn(
      'tx-1',
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
      { ifAvailable: true }
    );
    const retry = requeueFailedTransaction('tx-1');
    await Repo.transactions.where({ id: 'tx-1' }).modify(row => {
      row.status = ITransactionStatus.Completed;
    });
    release();
    await pass;
    // It judged the row as the pass left it: Completed, so not requeued.
    await expect(retry).rejects.toThrow(/not retryable/);
    expect((await read())?.status).toBe(ITransactionStatus.Completed);
  });

  it('a pass still running after 10 s gives the being-checked refusal', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    let release: () => void = () => {};
    let pass: Promise<unknown> = Promise.resolve();
    try {
      await Repo.transactions.put(unconfirmedSend());
      pass = inVerdictTurn(
        'tx-1',
        () =>
          new Promise<void>(resolve => {
            release = resolve;
          }),
        { ifAvailable: true }
      );
      const pending = refusal();
      await jest.advanceTimersByTimeAsync(10_001);
      const error = await pending;
      expect(error).toHaveProperty('message', TRANSACTION_BEING_CHECKED_RETRY_ERROR);
      expect(snapshotPendingRetry(error)).toBe('verdict_busy');
    } finally {
      // Released here, so tx-1's verdict lock is free for every later test.
      release();
      await pass;
      jest.useRealTimers();
    }
  });
});

describe('the refusal copy (#1081)', () => {
  it('an execute`s copy names no send and no balance; a swap`s names no send; a stopped send keeps today`s text', () => {
    const executeKeys: CopyKey[] = ['executeChecking', 'executeStopped', 'executeLive', 'executeLiveProven'];
    for (const key of executeKeys) {
      expect(RETRY_REFUSAL_COPY[key]).not.toMatch(/send|balance/i);
    }
    const swapKeys: CopyKey[] = ['swapChecking', 'swapStopped', 'swapLive', 'swapLiveProven'];
    for (const key of swapKeys) {
      expect(RETRY_REFUSAL_COPY[key]).not.toMatch(/send/i);
    }
    expect(RETRY_REFUSAL_COPY.sendStopped).toBe(
      'This send may already have reached the network, and there is no way to confirm it. Retrying could send it twice. Check your balance first - if it did not go through, you can retry anyway.'
    );
  });

  it('says the wallet is still checking exactly while the reconciler judges the row', async () => {
    await Repo.transactions.put(unconfirmedSend({ submitEvidence: [entry({ verdict: 'unresolvable' })] }));
    expect(await refusal()).toHaveProperty('message', RETRY_REFUSAL_COPY.sendStopped);
  });

  it('reads the row as the tap-time check left it: a check that just stopped the reconciler gives the stopped copy', async () => {
    // Past the initial nonce with no proof either way (7 is not 5 + 1, so not superseded), so the check marks the only
    // checkable entry 'unresolvable'.
    mockNode.current = node({ blockNum: 150, commitment: OTHER, nonce: '7' });
    await Repo.transactions.put(unconfirmedSend());
    const error = await refusal();
    expect(error).toHaveProperty('message', RETRY_REFUSAL_COPY.sendStopped);
    expect(acknowledgementOf(error)).toEqual({ attemptId: 'a1' });
    expect((await read())?.submitEvidence?.[0]?.verdict).toBe('unresolvable');
  });
});

describe('the Guardian hold (#1081)', () => {
  const kept = (capturedAt: number) => entry({ candidateKept: true, guardianProposalNonce: 9, capturedAt });

  it('refuses with the typed hold, carrying when it clears and keeping its English message and annotation', async () => {
    await Repo.transactions.put(unconfirmedSend({ submitEvidence: [kept(NOW - 100)] }));
    const error = await refusal();
    expect(isGuardianHoldRetryError(error)).toBe(true);
    expect(error).toHaveProperty('clearsAtSec', NOW + 980);
    expect(error).toHaveProperty('message', guardianHoldRetryMessage(NOW + 980));
    expect(snapshotPendingRetry(error)).toBe('guardian_hold');
    expect(acknowledgementOf(error)).toBeNull();
  });

  it('refuses while a kept candidate is under 1080 s old, naming when it clears; an acknowledgement does not bypass it', async () => {
    await Repo.transactions.put(unconfirmedSend({ submitEvidence: [kept(NOW - 100)] }));
    const expected = guardianHoldRetryMessage(NOW + 980);
    expect(snapshotPendingRetry(await refusal())).toBe('guardian_hold');
    expect(await refusal()).toHaveProperty('message', expected);
    expect(await refusal('tx-1', { acknowledged: { attemptId: 'a1' } })).toHaveProperty('message', expected);
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
  });

  // Before the tap-time proof: a held Retry that proved the row dead would write the never-committed verdict itself,
  // and the pass releases a kept candidate only after its own such write.
  it('refuses before the tap-time proof, so a held Retry never writes the verdict the release follows', async () => {
    mockNode.current = DEAD;
    await Repo.transactions.put(unconfirmedSend({ submitEvidence: [kept(NOW - 100)] }));
    expect(await refusal()).toHaveProperty('message', guardianHoldRetryMessage(NOW + 980));
    expect((await read())?.neverCommittedAt).toBeUndefined();
    expect((await read())?.submitEvidence?.[0]?.verdict).toBeUndefined();
  });

  it('holds a proven row too', async () => {
    await Repo.transactions.put(
      unconfirmedSend({
        status: ITransactionStatus.Failed,
        neverCommittedAt: NOW - 10,
        submitEvidence: [kept(NOW - 100)]
      })
    );
    expect(await refusal()).toHaveProperty('message', guardianHoldRetryMessage(NOW + 980));
  });

  it('holds a guardian Agglayer row too', async () => {
    await Repo.transactions.put(
      unconfirmedSend({
        type: 'bridged-send',
        extraInputs: { provider: 'agglayer' },
        requestBytes: new Uint8Array([1]),
        submitEvidence: [kept(NOW - 100)]
      })
    );
    expect(await refusal()).toHaveProperty('message', guardianHoldRetryMessage(NOW + 980));
  });

  // Hold bounds, on an injected clock: refused at capturedAt + 1079 s, today's path at + 1080 s.
  it('holds until capturedAt + 1080 s exactly, then takes the acknowledgeable path', async () => {
    const clock = jest.spyOn(Date, 'now');
    try {
      await Repo.transactions.put(unconfirmedSend({ submitEvidence: [kept(NOW - 1079)] }));
      clock.mockReturnValue(NOW * 1000);
      expect(await refusal()).toHaveProperty('message', guardianHoldRetryMessage(NOW + 1));
      clock.mockReturnValue((NOW + 1) * 1000);
      expect(acknowledgementOf(await refusal())).toEqual({ attemptId: 'a1' });
      await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
      expect((await read())?.status).toBe(ITransactionStatus.Queued);
    } finally {
      clock.mockRestore();
    }
  });

  it('lets the row through once the hold has passed, and never asks for an abandon itself', async () => {
    mockNode.current = DEAD;
    await Repo.transactions.put(unconfirmedSend({ submitEvidence: [kept(NOW - 1081)] }));
    await requeueFailedTransaction('tx-1');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Queued);
    // Retry runs in the UI realm, which on the extension holds no Guardian service: the entry stays as it was.
    expect(row?.submitEvidence?.[0]?.candidateKept).toBe(true);
  });
});
