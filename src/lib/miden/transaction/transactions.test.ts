import { assertSwapVaultBalance } from 'lib/miden/swap/balance';
import { captureCrash } from 'lib/telemetry/crash';

import {
  hasQueuedTransactions,
  getTransactionsInProgress,
  getAllUncompletedTransactions,
  getFailedTransactions,
  getCompletedTransactions,
  getTransactionById,
  cancelTransactionById,
  cancelTransaction,
  updateTransactionStatus,
  initiateSendTransaction,
  initiateSwapTransaction,
  initiateBridgedSendTransaction,
  initiateEarnDepositTransaction,
  BRIDGED_SEND_MISSING_REQUEST_ERROR,
  EARN_DEPOSIT_MISSING_REQUEST_ERROR,
  initiateConsumeTransaction,
  initiateConsumeTransactionFromId,
  initiateUpdateProcedureThresholdTransaction,
  cancelStuckTransactions,
  markStartedInThisRealm,
  cancelStaleQueuedTransactions,
  failInterruptedTransactions,
  SESSION_STARTED_AT,
  generateTransaction,
  MAX_WAIT_BEFORE_CANCEL,
  MAX_QUEUED_AGE,
  REMOTE_PROVER_FAILED_ERROR,
  REMOTE_PROVER_TIMEOUT_ERROR,
  LOCAL_PROVER_FAILED_ERROR,
  RETRY_COOLDOWN_SEC,
  MAX_RETRY_BACKOFF_SEC,
  TRANSACTION_STUCK_ERROR,
  TRANSACTION_ENGINE_RECOVERED_ERROR,
  TRANSACTION_EXPIRED_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_FORCE_CANCELLED_ERROR,
  INVALID_NOTE_ERROR,
  awaitingVerdict,
  isNoteHoldingRow
} from './index';
import { BridgedSendTransaction, ITransaction, ITransactionStatus, Transaction } from '../db/types';
import { hasErrorBeforeSubmit } from '../sdk/sdk-error-code';
import { queueOutgoingTransaction } from '../spending-limits/queue';
import { SpendingLimitAuthorization } from '../spending-limits/types';
import { NoteTypeEnum } from '../types';
// Import after mocks are set up
jest.mock('../back/storage-recovery', () => ({ retainWalletTransfer: jest.fn(async () => {}) }));

jest.mock('lib/miden/swap/balance', () => ({
  assertSwapVaultBalance: jest.fn(async () => {}),
  readSwapFeeContext: jest.fn(async () => ({})),
  assertSwapAccountBalance: jest.fn()
}));

jest.mock('lib/telemetry/crash', () => ({ captureCrash: jest.fn() }));

jest.mock('lib/miden-chain/native-asset', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset');
  return {
    ...actual,
    getVerificationBaseFee: jest.fn(actual.getVerificationBaseFee),
    refreshVerificationBaseFee: jest.fn(actual.refreshVerificationBaseFee),
    getVerificationBaseFeeSync: jest.fn(actual.getVerificationBaseFeeSync)
  };
});

jest.mock('../spending-limits/queue', () => ({
  spendsOf: (transaction: { faucetId: string; amount: bigint }) => [
    { faucetId: transaction.faucetId, amount: transaction.amount }
  ],
  queueOutgoingTransaction: jest.fn(async transaction => {
    const repo = jest.requireMock('lib/miden/repo');
    await repo.transactions.add(transaction);
  })
}));

const AGGLAYER_RECOVERY: import('lib/remote-config/schema').AgglayerRecoveryConfig = {
  chainId: 11155111,
  contractAddress: '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582',
  midenBridgeId: '0x187cabbc404359d16be94954ca9879',
  indexerUrl: 'https://bridge.test/api',
  rollupId: 86,
  evmNetworkId: 0
};

const mockQueueOutgoingTransaction = jest.mocked(queueOutgoingTransaction);

// Only the note-transport predicate is swapped; every other endpoint getter keeps
// its real behaviour, since the send guard is the sole thing under test here.
// Defaults to configured so the rest of the file is unaffected.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  isNoteTransportConfigured: () => (globalThis as { __ntlConfigured?: boolean }).__ntlConfigured ?? true
}));

// Mock functions defined inside factory to avoid hoisting issues with SWC
const mockTransactionsFilter = jest.fn();
const mockTransactionsWhere = jest.fn();
const mockTransactionsAdd = jest.fn();

jest.mock('lib/miden/repo', () => {
  // These will be assigned after module initialization
  return {
    get db() {
      return {
        // Run the body inline so the existing mockTransactionsWhere / mockTransactionsAdd
        // wiring the tests already set up still drives behavior. In prod, Dexie serializes
        // concurrent rw transactions at the DB level - this mock preserves the "body runs
        // with atomic check+add" contract without the real atomicity machinery.
        transaction: (_mode: string, _table: unknown, cb: () => Promise<unknown>) => cb()
      };
    },
    get transactions() {
      return {
        filter: mockTransactionsFilter,
        where: mockTransactionsWhere,
        add: mockTransactionsAdd
      };
    }
  };
});

const mockGetInputNote = jest.fn();
const mockSyncState = jest.fn().mockResolvedValue({ blockNum: () => 1 });
const mockGetMidenClient = jest.fn((): any => ({
  syncState: mockSyncState,
  getInputNote: mockGetInputNote
}));
// The #260 offscreen client proxy reads (syncState/getAccount) through the
// `lib/...` alias of miden-client, which jest mocks separately from the relative
// specifier below; delegate the alias to the same mock so the proxy's flag-off
// passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  getCurrentWasmLockHold: () => null,
  withWasmClientLock: jest.fn((fn: () => Promise<any>) => fn()),
  withHoldSigner: (_hold: unknown, _signer: unknown, run: () => Promise<unknown>) => run()
}));

jest.mock('../activity/notes', () => ({
  importAllNotes: jest.fn(),
  queueNoteImport: jest.fn()
}));

describe('transactions utilities', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('hasQueuedTransactions', () => {
    it('returns true when queued transactions exist', async () => {
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([{ id: 'tx-1', status: ITransactionStatus.Queued }])
      });

      const result = await hasQueuedTransactions();

      expect(result).toBe(true);
    });

    it('returns false when no queued transactions', async () => {
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([])
      });

      const result = await hasQueuedTransactions();

      expect(result).toBe(false);
    });
  });

  describe('getTransactionsInProgress', () => {
    it('returns transactions in GeneratingTransaction status sorted by initiatedAt', async () => {
      const tx1 = { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 200 };
      const tx2 = { id: 'tx-2', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 100 };
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([tx1, tx2])
      });

      const result = await getTransactionsInProgress();

      expect(result[0]!.id).toBe('tx-2'); // Earlier initiatedAt first
      expect(result[1]!.id).toBe('tx-1');
    });
  });

  describe('getAllUncompletedTransactions', () => {
    it('returns queued and generating transactions', async () => {
      const txs = [
        { id: 'tx-1', status: ITransactionStatus.Queued, initiatedAt: 100 },
        { id: 'tx-2', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 200 }
      ];
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce(txs)
      });

      const result = await getAllUncompletedTransactions();

      expect(result).toHaveLength(2);
    });
  });

  describe('getFailedTransactions', () => {
    it('returns failed transactions sorted by initiatedAt', async () => {
      const tx1 = { id: 'tx-1', status: ITransactionStatus.Failed, initiatedAt: 200 };
      const tx2 = { id: 'tx-2', status: ITransactionStatus.Failed, initiatedAt: 100 };
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([tx1, tx2])
      });

      const result = await getFailedTransactions();

      expect(result[0]!.id).toBe('tx-2');
    });
  });

  describe('getCompletedTransactions', () => {
    it('returns completed transactions for account', async () => {
      const txs = [
        { id: 'tx-1', status: ITransactionStatus.Completed, accountId: 'acc-1', completedAt: 100 },
        { id: 'tx-2', status: ITransactionStatus.Completed, accountId: 'acc-2', completedAt: 200 }
      ];
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce(txs)
      });

      const result = await getCompletedTransactions('acc-1');

      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('tx-1');
    });

    it('includes failed transactions when includeFailed is true', async () => {
      const completedTxs = [{ id: 'tx-1', status: ITransactionStatus.Completed, accountId: 'acc-1', completedAt: 100 }];
      const failedTxs = [{ id: 'tx-2', status: ITransactionStatus.Failed, accountId: 'acc-1', initiatedAt: 200 }];

      mockTransactionsFilter
        .mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce(completedTxs) })
        .mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce(failedTxs) })
        // The Unconfirmed read (#1081).
        .mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([]) });

      const result = await getCompletedTransactions('acc-1', undefined, undefined, true);

      expect(result).toHaveLength(2);
    });
  });

  describe('getTransactionById', () => {
    it('returns transaction when found', async () => {
      const tx = { id: 'tx-1', accountId: 'acc-1' };
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(tx)
      });

      const result = await getTransactionById('tx-1');

      expect(result).toEqual(tx);
    });

    it('throws when transaction not found', async () => {
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(undefined)
      });

      await expect(getTransactionById('nonexistent')).rejects.toThrow('Transaction not found');
    });
  });

  describe('cancelTransactionById', () => {
    it('cancels transaction when found', async () => {
      const tx = { id: 'tx-1' };
      const mockModify = jest.fn();
      mockTransactionsWhere
        // 1) cancelTransactionById's own lookup
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(tx) })
        // 2) recordOutOfBandEnd's guarded write, before the cancel (#1081)
        .mockReturnValueOnce({ modify: jest.fn() })
        // 3) cancelTransaction's finalized-guard lookup (non-finalized → falls through)
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(undefined) })
        // 4) cancelTransaction's actual .modify()
        .mockReturnValueOnce({ modify: mockModify });

      await cancelTransactionById('tx-1', 'Test cancellation');

      expect(mockModify).toHaveBeenCalled();
    });

    it('does nothing when transaction not found', async () => {
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(undefined)
      });

      // Should not throw
      await expect(cancelTransactionById('nonexistent', 'Test cancellation')).resolves.toBeUndefined();
    });
  });

  describe('MAX_WAIT_BEFORE_CANCEL', () => {
    it('is 30 minutes in seconds', () => {
      expect(MAX_WAIT_BEFORE_CANCEL).toBe(30 * 60);
    });
  });

  describe('cancelTransaction', () => {
    it('marks transaction as failed with completedAt timestamp', async () => {
      const mockModify = jest.fn();
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(undefined) })
        .mockReturnValueOnce({ modify: mockModify });

      const tx = { id: 'tx-1' } as Transaction;
      await cancelTransaction(tx, 'Test error');

      expect(mockTransactionsWhere).toHaveBeenCalledWith({ id: 'tx-1' });
      expect(mockModify).toHaveBeenCalled();
    });

    it('refuses to fail a row that completed between the read and the write', async () => {
      // The finalized guard above it is a read in its own Dexie transaction, so
      // it only rejects a row that was ALREADY terminal. A pipeline that commits
      // Completed in the gap - a user cancel racing its own finishing send - was
      // overwritten with Failed, turning a settled send into a reported failure.
      // The guarded `onlyIfStatus` path cannot cover this: it is the callers that
      // pass nothing that need it.
      const dbTx: Record<string, unknown> = {
        id: 'tx-1',
        status: ITransactionStatus.Completed,
        displayIcon: 'SUCCESS'
      };
      const mockModify = jest.fn((fn: (t: Record<string, unknown>) => unknown) => fn(dbTx));
      mockTransactionsWhere
        .mockReturnValueOnce({
          first: jest.fn().mockResolvedValueOnce({ id: 'tx-1', status: ITransactionStatus.GeneratingTransaction })
        })
        .mockReturnValueOnce({ modify: mockModify });

      const applied = await cancelTransaction({ id: 'tx-1' } as Transaction, new Error('late failure'));

      expect(applied).toBe(false);
      expect(dbTx.status).toBe(ITransactionStatus.Completed);
      expect(dbTx.displayIcon).toBe('SUCCESS');
      expect(dbTx.error).toBeUndefined();
      // `false`, not a bare `return`. Dexie skips the put on exactly that value
      // and treats `undefined` as "modified", re-putting the unchanged clone and
      // firing a `liveQuery` event for a write that changed nothing. Nothing
      // else can catch that: the clone equals the row, so every field assertion
      // above passes either way.
      expect(mockModify.mock.results[0]?.value).toBe(false);
    });

    // At stage 'proving' the classifier rewrites any string error into prover copy
    // ("Local/Remote proving failed") and moves the real reason to rawError. A
    // reason the wallet wrote itself must be stored exactly as written instead,
    // whether it is a final reason (invalid note) or an unconfirmed one (stuck,
    // interrupted, force-cancelled), since the row's stage says nothing about why
    // the wallet itself gave up on it.
    it.each([
      TRANSACTION_STUCK_ERROR,
      INVALID_NOTE_ERROR,
      TRANSACTION_INTERRUPTED_ERROR,
      TRANSACTION_EXPIRED_ERROR,
      TRANSACTION_FORCE_CANCELLED_ERROR
    ])('stores %p on a consume row at stage proving exactly as written, with no rawError', async reason => {
      const dbTx: Record<string, unknown> = {};
      const mockModify = jest.fn((fn: (t: Record<string, unknown>) => unknown) => fn(dbTx));
      mockTransactionsWhere
        .mockReturnValueOnce({
          first: jest.fn().mockResolvedValueOnce({
            id: 'tx-1',
            type: 'consume',
            status: ITransactionStatus.GeneratingTransaction,
            stage: 'proving'
          })
        })
        .mockReturnValueOnce({ modify: mockModify });

      await cancelTransaction({ id: 'tx-1', type: 'consume' } as Transaction, reason);

      expect(dbTx.error).toBe(reason);
      expect(dbTx.rawError).toBeUndefined();
    });
  });

  describe('updateTransactionStatus', () => {
    it('updates transaction status and other values', async () => {
      const tx = { id: 'tx-1', status: ITransactionStatus.Queued };
      const mockModify = jest.fn();
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(tx) })
        .mockReturnValueOnce({ modify: mockModify });

      await updateTransactionStatus('tx-1', ITransactionStatus.GeneratingTransaction, {
        processingStartedAt: 12345
      });

      expect(mockModify).toHaveBeenCalled();
    });

    it('stamps stage="complete" on success so a finished tx stops reading as in-flight (#618)', async () => {
      // setTransactionStage refuses post-terminal writes, so without this a
      // completed replace-hot-key froze at 'confirming' and a completed guardian
      // consume at 'guardian-synced' - both of which read as still-running.
      const tx = { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, stage: 'confirming' };
      const row: Record<string, unknown> = { ...tx };
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(tx) })
        .mockReturnValueOnce({ modify: jest.fn(async (cb: (t: Record<string, unknown>) => void) => cb(row)) });

      await updateTransactionStatus('tx-1', ITransactionStatus.Completed, {});

      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.stage).toBe('complete');
    });

    it('stamps complete even when the payload is a whole row carrying a stale stage (#618)', async () => {
      // completeCustomTransaction forwards interpretTransactionResult(...), which is
      // the pick-time row object itself - so the payload DOES carry a `stage` key.
      // A presence check on otherValues.stage would skip the stamp here and let
      // Object.assign write the stale pick-time stage back over the DB's current one.
      const tx = { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, stage: 'guardian-synced' };
      const row: Record<string, unknown> = { ...tx };
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(tx) })
        .mockReturnValueOnce({ modify: jest.fn(async (cb: (t: Record<string, unknown>) => void) => cb(row)) });

      await updateTransactionStatus('tx-1', ITransactionStatus.Completed, {
        stage: 'creating-proposal',
        transactionId: 'hash-1'
      } as never);

      expect(row.stage).toBe('complete');
      expect(row.transactionId).toBe('hash-1');
    });

    it('preserves the stage on FAILURE - it records where the failure happened (#618)', async () => {
      const tx = { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, stage: 'creating-proposal' };
      const row: Record<string, unknown> = { ...tx };
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(tx) })
        .mockReturnValueOnce({ modify: jest.fn(async (cb: (t: Record<string, unknown>) => void) => cb(row)) });

      await updateTransactionStatus('tx-1', ITransactionStatus.Failed, {});

      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.stage).toBe('creating-proposal');
    });

    it('throws when transaction not found', async () => {
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(undefined)
      });

      await expect(updateTransactionStatus('nonexistent', ITransactionStatus.Completed, {})).rejects.toThrow(
        'No transaction found to update'
      );
    });

    it('throws when transaction already completed', async () => {
      const tx = { id: 'tx-1', status: ITransactionStatus.Completed };
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(tx)
      });

      await expect(updateTransactionStatus('tx-1', ITransactionStatus.Failed, {})).rejects.toThrow(
        'Transaction already in a finalized state'
      );
    });

    it('throws when transaction already failed', async () => {
      const tx = { id: 'tx-1', status: ITransactionStatus.Failed };
      mockTransactionsWhere.mockReturnValueOnce({
        first: jest.fn().mockResolvedValueOnce(tx)
      });

      await expect(updateTransactionStatus('tx-1', ITransactionStatus.Completed, {})).rejects.toThrow(
        'Transaction already in a finalized state'
      );
    });

    it.each<[string, Record<string, unknown>]>([
      ['Failed', { status: ITransactionStatus.Failed, error: 'Transaction expired', displayIcon: 'FAILED' }],
      // Its pipeline has stopped and only the reconciler's writers move it (#1081).
      ['Unconfirmed', { status: ITransactionStatus.Unconfirmed, stage: 'sending' }]
    ])('refuses to overwrite a row that went %s between the read and the write', async (_label, landed) => {
      // The read above and the write below are separate Dexie transactions, and
      // the terminal writer is no longer always inside the loop lock: the requeue
      // wake's ceiling can fail a stale row from outside it. Lose that race
      // without a write-time check and this writes Completed over the Failed -
      // leaving `error`, `displayIcon: 'FAILED'` and `completedAt` in place,
      // since nothing on the success path clears them. The user sees a FAILED
      // icon and an expiry message on a send that actually went through.
      const row: Record<string, unknown> = { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction };
      mockTransactionsWhere.mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce({ ...row }) });
      let callbackResult: unknown;
      mockTransactionsWhere.mockReturnValueOnce({
        modify: jest.fn(async (cb: (t: Record<string, unknown>) => unknown) => {
          Object.assign(row, landed);
          callbackResult = cb(row);
        })
      });

      await expect(updateTransactionStatus('tx-1', ITransactionStatus.Completed, {})).rejects.toThrow(
        'Transaction already in a finalized state'
      );
      expect(row).toEqual({ id: 'tx-1', ...landed });
      // `false`, not a bare `return`: Dexie only skips the put on that exact
      // value, so a bare return would re-put the clone and fire a `liveQuery`
      // event for a write that changed nothing. Invisible in the field
      // assertions above, since the clone matches the row either way.
      expect(callbackResult).toBe(false);
    });
  });

  describe('initiateSendTransaction', () => {
    it('creates and adds a send transaction', async () => {
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateSendTransaction(
        'sender-account',
        'recipient-account',
        'faucet-id',
        NoteTypeEnum.Public,
        BigInt(1000),
        undefined,
        false
      );

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
    });

    it('refuses a PRIVATE send when no note transport is configured, before anything is queued', async () => {
      // Mainnet has no entry in MIDEN_NOTE_TRANSPORT_LAYER_ENDPOINTS, so the client
      // is built with no transport, every relay fails and no retry can do better:
      // such a send would land on chain and reach nobody. Refusing here is what keeps
      // the assets in the account: nothing has been queued, proved or submitted yet.
      (globalThis as { __ntlConfigured?: boolean }).__ntlConfigured = false;
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      try {
        await expect(
          initiateSendTransaction(
            'sender-account',
            'recipient-account',
            'faucet-id',
            NoteTypeEnum.Private,
            BigInt(1000)
          )
        ).rejects.toThrow(/no note transport service is configured/i);

        // The decisive assertion: no row was written, so there is nothing for the
        // processing loop to pick up and spend.
        expect(mockTransactionsAdd).not.toHaveBeenCalled();
      } finally {
        (globalThis as { __ntlConfigured?: boolean }).__ntlConfigured = true;
      }
    });

    it('still allows a PUBLIC send when no note transport is configured', async () => {
      // A public send carries its whole note on chain and needs no transport, so a
      // transport-less network must not block it.
      (globalThis as { __ntlConfigured?: boolean }).__ntlConfigured = false;
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      try {
        const result = await initiateSendTransaction(
          'sender-account',
          'recipient-account',
          'faucet-id',
          NoteTypeEnum.Public,
          BigInt(1000)
        );

        expect(mockTransactionsAdd).toHaveBeenCalled();
        expect(typeof result).toBe('string');
      } finally {
        (globalThis as { __ntlConfigured?: boolean }).__ntlConfigured = true;
      }
    });

    it('allows a PRIVATE send when note transport IS configured', async () => {
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateSendTransaction(
        'sender-account',
        'recipient-account',
        'faucet-id',
        NoteTypeEnum.Private,
        BigInt(1000)
      );

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
    });
  });

  describe('spending-limit queue routing', () => {
    const authorization: SpendingLimitAuthorization = {
      kind: 'usd',
      id: 'authorization-1',
      accountId: 'account-a',
      usdAmount: 10n,
      spendsDigest: 'digest-1',
      revision: 'revision-1',
      issuedAt: 1,
      expiresAt: 2
    };

    it('routes send through the atomic outgoing queue with its authorization', async () => {
      await initiateSendTransaction(
        'account-a',
        'account-b',
        'faucet-a',
        NoteTypeEnum.Public,
        10n,
        undefined,
        undefined,
        authorization
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'send' }),
        // The spend list is its own argument, never written onto a single-asset row: the policy
        // checks `spentAssetTotals` first and would then ignore the row's own faucet and amount.
        [{ faucetId: expect.any(String), amount: expect.any(BigInt) }],
        authorization
      );
    });

    it('routes swap through the atomic outgoing queue with its authorization', async () => {
      await initiateSwapTransaction(
        'account-a',
        'faucet-a',
        10n,
        'faucet-b',
        5n,
        undefined,
        120,
        true,
        5,
        authorization
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        // The slippage the ask was built with rides on the row: it sets the order's fill target.
        expect.objectContaining({ type: 'swap', extraInputs: expect.objectContaining({ slippageBps: 5 }) }),
        // The spend list is its own argument, never written onto a single-asset row: the policy
        // checks `spentAssetTotals` first and would then ignore the row's own faucet and amount.
        [{ faucetId: expect.any(String), amount: expect.any(BigInt) }],
        authorization,
        undefined,
        expect.any(Function)
      );
    });

    it('keeps the note type only on a private order row', async () => {
      await initiateSwapTransaction(
        'account-a',
        'faucet-a',
        10n,
        'faucet-b',
        5n,
        undefined,
        120,
        true,
        5,
        undefined,
        NoteTypeEnum.Private
      );
      await initiateSwapTransaction('account-a', 'faucet-a', 10n, 'faucet-b', 5n);

      const privateRow = mockQueueOutgoingTransaction.mock.calls[0]?.[0];
      const publicRow = mockQueueOutgoingTransaction.mock.calls[1]?.[0];
      expect(privateRow).toEqual(expect.objectContaining({ type: 'swap', noteType: NoteTypeEnum.Private }));
      expect(publicRow?.noteType).toBeUndefined();
      expect(privateRow?.extraInputs).not.toHaveProperty('solverPost');
    });

    it('does not queue a swap when the SDK vault fell below its reviewed pay amount', async () => {
      jest.mocked(assertSwapVaultBalance).mockRejectedValueOnce(new Error('amountMustBeLessThanBalance'));
      await expect(initiateSwapTransaction('account-a', 'faucet-a', 10n, 'faucet-b', 5n)).rejects.toThrow(
        'amountMustBeLessThanBalance'
      );
      expect(mockQueueOutgoingTransaction).not.toHaveBeenCalled();
    });

    it('routes bridged send through the atomic outgoing queue with its authorization', async () => {
      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        1,
        'agglayer',
        '0xbuilt',
        new Uint8Array([1]),
        undefined,
        undefined,
        authorization,
        undefined,
        undefined,
        AGGLAYER_RECOVERY
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'bridged-send' }),
        // The spend list is its own argument, never written onto a single-asset row: the policy
        // checks `spentAssetTotals` first and would then ignore the row's own faucet and amount.
        [{ faucetId: expect.any(String), amount: expect.any(BigInt) }],
        authorization
      );
    });

    it.each<[string, Uint8Array | undefined]>([
      ['missing', undefined],
      ['empty', new Uint8Array()]
    ])(
      'refuses a bridged send whose request bytes are %s before queueing it or booking its spend',
      async (_, bytes) => {
        await expect(
          initiateBridgedSendTransaction(
            'account-a',
            10n,
            'faucet-a',
            '0xrecipient',
            1,
            'agglayer',
            '0xbuilt',
            // @ts-expect-error the type requires the bytes; this is the run-time guard behind it
            bytes
          )
        ).rejects.toThrow(BRIDGED_SEND_MISSING_REQUEST_ERROR);
        expect(mockQueueOutgoingTransaction).not.toHaveBeenCalled();
      }
    );

    it('copies original Epoch collateral bytes before exposing the native row to its queue', async () => {
      const bytes = new Uint8Array([81, 82]);
      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        1,
        'epoch',
        'original-note',
        bytes
      );
      const queued = mockQueueOutgoingTransaction.mock.calls.at(-1)?.[0];
      if (!(queued instanceof BridgedSendTransaction)) throw new Error('Missing actual Epoch row');
      expect(queued.extraInputs.epochCollateralRequestBytes).toEqual(bytes);
      expect(queued.extraInputs.epochCollateralRequestBytes?.buffer).not.toBe(bytes.buffer);
      expect(queued.requestBytes).toEqual(bytes);
    });

    it('never queues an untrackable USDCx burn', async () => {
      await expect(
        initiateBridgedSendTransaction(
          'account-a',
          1n,
          'faucet-a',
          '0xrecipient',
          11155111,
          'usdcx',
          '0xbuilt',
          new Uint8Array([1])
        )
      ).rejects.toThrow('persisted request and note id');
      expect(mockQueueOutgoingTransaction).not.toHaveBeenCalled();
    });

    it('stores the Agglayer exit hash on the bridged-send row it queues (#1325)', async () => {
      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        0,
        'agglayer',
        '0xbuilt',
        new Uint8Array([1]),
        true,
        undefined,
        undefined,
        '0xexit',
        undefined,
        AGGLAYER_RECOVERY
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'bridged-send',
          extraInputs: expect.objectContaining({
            claimStatus: 'pending',
            agglayerExitTxHash: '0xexit',
            agglayerRoute: AGGLAYER_RECOVERY
          })
        }),
        [{ faucetId: 'faucet-a', amount: 10n }],
        undefined
      );
    });

    // Signing may create only this note (`proposal-effect-guard.ts`), so the row records it as its build reported it.
    it('records the one note its request was built with on the bridged-send row it queues', async () => {
      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        0,
        'agglayer',
        '0xbuilt',
        new Uint8Array([1]),
        true,
        undefined,
        undefined,
        '0xexit',
        undefined,
        AGGLAYER_RECOVERY
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'bridged-send', approvedOutputNoteIds: ['0xbuilt'] }),
        [{ faucetId: 'faucet-a', amount: 10n }],
        undefined
      );
    });

    it('sets extraInputs.shieldFunding: true only when shieldFunding: true is passed', async () => {
      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        1,
        'agglayer',
        '0xbuilt',
        new Uint8Array([1]),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        AGGLAYER_RECOVERY
      );
      const withoutShield = mockQueueOutgoingTransaction.mock.calls.at(-1)?.[0];
      if (!(withoutShield instanceof BridgedSendTransaction)) throw new Error('Missing bridged-send row');
      expect(withoutShield.extraInputs).not.toHaveProperty('shieldFunding');

      await initiateBridgedSendTransaction(
        'account-a',
        10n,
        'faucet-a',
        '0xrecipient',
        1,
        'agglayer',
        '0xbuilt',
        new Uint8Array([1]),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        AGGLAYER_RECOVERY,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      );
      const withShield = mockQueueOutgoingTransaction.mock.calls.at(-1)?.[0];
      if (!(withShield instanceof BridgedSendTransaction)) throw new Error('Missing bridged-send row');
      expect(withShield.extraInputs.shieldFunding).toBe(true);
    });

    it('records the one note its request was built with on the Earn deposit row it queues', async () => {
      await initiateEarnDepositTransaction(
        'account-a',
        10n,
        '0xrecipient',
        'market-a',
        'faucet-a',
        { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
        true,
        new Uint8Array([1, 2, 3]),
        '0xbuilt'
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'earn-deposit', approvedOutputNoteIds: ['0xbuilt'] }),
        [{ faucetId: 'faucet-a', amount: 10n }],
        undefined
      );
    });

    it('routes Earn deposit through the atomic outgoing queue with its authorization', async () => {
      await initiateEarnDepositTransaction(
        'account-a',
        10n,
        '0xrecipient',
        'market-a',
        'faucet-a',
        { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
        true,
        new Uint8Array([1, 2, 3]),
        '0xbuilt',
        authorization
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'earn-deposit' }),
        // The spend list is its own argument, never written onto a single-asset row: the policy
        // checks `spentAssetTotals` first and would then ignore the row's own faucet and amount.
        [{ faucetId: expect.any(String), amount: expect.any(BigInt) }],
        authorization
      );
      const queued = mockQueueOutgoingTransaction.mock.calls.at(-1)?.[0];
      expect(queued?.extraInputs).not.toHaveProperty('protocol');
      expect(queued?.extraInputs).not.toHaveProperty('chainId');
    });

    it('persists the deposit protocol and chain on the queued row', async () => {
      await initiateEarnDepositTransaction(
        'account-a',
        10n,
        '0xrecipient',
        'market-a',
        'faucet-a',
        { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
        true,
        new Uint8Array([1, 2, 3]),
        '0xbuilt',
        undefined,
        'https://allocator.test',
        '1delta',
        8453
      );

      expect(mockQueueOutgoingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'earn-deposit',
          extraInputs: expect.objectContaining({
            protocol: '1delta',
            chainId: 8453,
            epochAllocatorUrl: 'https://allocator.test'
          })
        }),
        [{ faucetId: expect.any(String), amount: expect.any(BigInt) }],
        undefined
      );
    });

    it.each<[string, Uint8Array | undefined]>([
      ['missing', undefined],
      ['empty', new Uint8Array()]
    ])(
      'refuses an Earn deposit whose request bytes are %s before queueing it or booking its spend',
      async (_, bytes) => {
        await expect(
          initiateEarnDepositTransaction(
            'account-a',
            10n,
            '0xrecipient',
            'market-a',
            'faucet-a',
            { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
            true,
            // @ts-expect-error the type requires the bytes; this is the run-time guard behind it
            bytes,
            '0xbuilt',
            authorization
          )
        ).rejects.toThrow(EARN_DEPOSIT_MISSING_REQUEST_ERROR);
        expect(mockQueueOutgoingTransaction).not.toHaveBeenCalled();
      }
    );

    it('rejects an aborted Earn deposit before queue insertion and forwards commitGuards to queueOutgoingTransaction', async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        initiateEarnDepositTransaction(
          'account-a',
          10n,
          '0xrecipient',
          'market-a',
          'faucet-a',
          { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
          true,
          new Uint8Array([1, 2, 3]),
          '0xbuilt',
          undefined,
          undefined,
          undefined,
          undefined,
          { signal: preAborted.signal }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockQueueOutgoingTransaction).not.toHaveBeenCalled();

      const liveController = new AbortController();
      const onRowCommitting = jest.fn();
      const beforeCommit = jest.fn();
      const commitGuards = {
        signal: liveController.signal,
        onRowCommitting,
        beforeCommit
      };
      await initiateEarnDepositTransaction(
        'account-a',
        10n,
        '0xrecipient',
        'market-a',
        'faucet-a',
        { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
        true,
        new Uint8Array([1, 2, 3]),
        '0xbuilt',
        undefined,
        undefined,
        undefined,
        undefined,
        commitGuards
      );
      const lastCall = mockQueueOutgoingTransaction.mock.calls.at(-1);
      expect(lastCall?.[4]).toBeUndefined();
      expect(lastCall?.[5]).toEqual({
        signal: liveController.signal,
        beforeCommit,
        onRowCommitting
      });

      mockQueueOutgoingTransaction.mockRejectedValueOnce(new Error('commit failed'));
      await expect(
        initiateEarnDepositTransaction(
          'account-a',
          10n,
          '0xrecipient',
          'market-a',
          'faucet-a',
          { recipientId: 'account-b', noteType: NoteTypeEnum.Public, recallBlocks: 10 },
          true,
          new Uint8Array([1, 2, 3]),
          '0xbuilt',
          undefined,
          undefined,
          undefined,
          undefined,
          { signal: liveController.signal }
        )
      ).rejects.toThrow('commit failed');
    });
  });

  // The consume dedup reads the account's note-holding rows (`getNoteHoldingTransactions`) before its per-note
  // lookups; these suites hold none. A test's own `mockReturnValueOnce` still comes first.
  const noNoteHoldingRows = () => {
    beforeEach(() => {
      mockTransactionsFilter.mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) });
    });
    afterEach(() => {
      mockTransactionsFilter.mockReturnValue(undefined);
    });
  };

  describe('initiateConsumeTransaction', () => {
    noNoteHoldingRows();
    const note = {
      id: 'note-123',
      faucetId: 'faucet',
      amount: '100',
      senderAddress: 'sender',
      isBeingClaimed: false,
      standardPayment: true,
      type: NoteTypeEnum.Private
    };

    // The dedup reads two indexes per note: scalar `noteId` (legacy/single
    // rows) and multi-entry `noteIds` (batch rows). Tests feed legacy rows
    // through the scalar query; batch rows can be supplied separately. The writer reads them twice: in its
    // read-only pre-pass (may any note be written, or can the fee read be skipped) and in its write transaction.
    const mockDedupQuery = (rows: any[], batchRows: any[] = []) => {
      for (let pass = 0; pass < 2; pass++) {
        mockTransactionsWhere
          .mockReturnValueOnce({
            equals: jest.fn().mockReturnValueOnce({
              toArray: jest.fn().mockResolvedValueOnce(rows)
            })
          })
          .mockReturnValueOnce({
            equals: jest.fn().mockReturnValueOnce({
              toArray: jest.fn().mockResolvedValueOnce(batchRows)
            })
          });
      }
    };

    it('creates consume transaction when none exists', async () => {
      mockDedupQuery([]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
    });

    it('returns existing transaction id when a Queued consume exists for same note', async () => {
      const existingTx = {
        id: 'existing-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Queued,
        initiatedAt: 100
      };
      mockDedupQuery([existingTx]);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(result).toBe('existing-tx');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('returns existing transaction id when a Completed consume exists for same note', async () => {
      // This is the bug from issue #171: after a consume completes, getConsumableNotes()
      // can still return the note briefly. Without Completed dedup, auto-consume would
      // re-enqueue a fresh tx every SWR poll.
      const existingTx = {
        id: 'completed-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 100,
        completedAt: 200
      };
      mockDedupQuery([existingTx]);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(result).toBe('completed-tx');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('creates a new transaction when only an old Failed consume exists (retry allowed after backoff)', async () => {
      // The dedup query now returns ALL consume rows for the noteId (Failed
      // included), and the bounded-retry policy decides whether to allow a new
      // attempt. A single Failed row means the backoff is only RETRY_COOLDOWN_SEC
      // (2^0), and its `completedAt` is past that → the backoff has elapsed → a
      // fresh attempt (re-probe) is enqueued.
      const nowSec = Math.floor(Date.now() / 1000);
      const oldFailedTx = {
        id: 'old-failed-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - RETRY_COOLDOWN_SEC - 100,
        completedAt: nowSec - RETRY_COOLDOWN_SEC - 50
      };
      mockDedupQuery([oldFailedTx]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
      expect(result).not.toBe('old-failed-tx');
    });

    it('blocks a new attempt while the cooldown has not elapsed since the last Failed', async () => {
      // Most recent Failed completed less than RETRY_COOLDOWN_SEC ago →
      // suppress the new attempt and return the most recent Failed id.
      const nowSec = Math.floor(Date.now() / 1000);
      const recentFailed = {
        id: 'recent-failed-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - 30,
        completedAt: nowSec - 10
      };
      mockDedupQuery([recentFailed]);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(result).toBe('recent-failed-tx');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('queues a fresh attempt on a manual retry even while the cooldown has not elapsed', async () => {
      // The bounded-retry gate throttles auto-consume's background polling, but
      // an explicit user retry (manualRetry=true) must bypass it - otherwise the
      // Retry button silently no-ops for up to RETRY_COOLDOWN_SEC.
      const nowSec = Math.floor(Date.now() / 1000);
      const recentFailed = {
        id: 'recent-failed-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - 30,
        completedAt: nowSec - 10
      };
      mockDedupQuery([recentFailed]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note, undefined, true);

      expect(result).not.toBe('recent-failed-tx');
      expect(mockTransactionsAdd).toHaveBeenCalled();
    });

    it('still dedups a manual retry against an in-flight consume for the same note', async () => {
      // manualRetry only bypasses the Failed-row backoff - it must NOT double-queue
      // when a Queued/Generating/Completed row is already in flight.
      const existingTx = {
        id: 'existing-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100
      };
      mockDedupQuery([existingTx]);

      const result = await initiateConsumeTransaction('account-1', note, undefined, true);

      expect(result).toBe('existing-tx');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('clears a requeue cooldown on the blocking Queued row so an explicit retry is not silently ignored (#617)', async () => {
      // A guardian 429 requeues the consume as Queued with nextEligibleAt up to
      // 5 min out, and the FIFO loop skips it until then. Dedup means a fresh tap
      // does NOT queue a second row - so without clearing the cooldown, tapping
      // Claim would appear to do nothing for minutes. Regression guard: this is
      // the interaction that made the guardian e2e drain time out.
      const modify = jest.fn(async (cb: (t: Record<string, unknown>) => void) => {
        cb(rowRef);
      });
      const rowRef: Record<string, unknown> = {
        nextEligibleAt: Math.floor(Date.now() / 1000) + 300,
        unauthorizedRetryUntil: Math.floor(Date.now() / 1000) - 60,
        claimedElsewhereCheckUntil: Math.floor(Date.now() / 1000) - 30,
        requeueStreak: { arm: 'guardian-rate-limited', count: 2 }
      };
      const backedOff = {
        id: 'backed-off-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Queued,
        nextEligibleAt: Math.floor(Date.now() / 1000) + 300,
        initiatedAt: 100
      };
      mockDedupQuery([backedOff]);
      mockTransactionsWhere.mockReturnValue({ modify, first: jest.fn().mockResolvedValue(backedOff) });

      const result = await initiateConsumeTransaction('account-1', note, undefined, true);

      expect(result).toBe('backed-off-tx');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
      expect(modify).toHaveBeenCalled();
      expect(rowRef.nextEligibleAt).toBeUndefined();
      // Same argument for the unauthorized budget: a row whose window expired
      // while it sat here would otherwise get no automatic attempt at all on the
      // retry the user just asked for.
      expect(rowRef.unauthorizedRetryUntil).toBeUndefined();
      expect(rowRef.claimedElsewhereCheckUntil).toBeUndefined();
      // Or the guardian backoff, so the tapped row's next requeue waits its arm's base cooldown (#1223).
      expect(rowRef.requeueStreak).toBeUndefined();
    });

    it('clears claimedElsewhereCheckUntil on manual retry even when nextEligibleAt is unset', async () => {
      const modify = jest.fn(async (cb: (t: Record<string, unknown>) => void) => {
        cb(rowRef);
      });
      const rowRef: Record<string, unknown> = {
        claimedElsewhereCheckUntil: Math.floor(Date.now() / 1000) + 30,
        unauthorizedRetryUntil: Math.floor(Date.now() / 1000) + 30
      };
      const queued = {
        id: 'queued-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Queued,
        claimedElsewhereCheckUntil: Math.floor(Date.now() / 1000) + 30,
        initiatedAt: 100
      };
      mockDedupQuery([queued]);
      mockTransactionsWhere.mockReturnValue({ modify, first: jest.fn().mockResolvedValue(queued) });

      await initiateConsumeTransaction('account-1', note, undefined, true);

      expect(modify).toHaveBeenCalled();
      expect(rowRef.claimedElsewhereCheckUntil).toBeUndefined();
      expect(rowRef.unauthorizedRetryUntil).toBeUndefined();
    });

    it('grows the backoff with each failure: a gap that clears one failure still blocks after several', async () => {
      // The backoff doubles with lifetime failures. Five failures require
      // RETRY_COOLDOWN_SEC · 2^4 = 4 h of idle. The most recent failure is
      // RETRY_COOLDOWN_SEC + 100s ago - enough to clear the base cooldown a
      // single failure would impose, but far short of the grown backoff - so the
      // new attempt is suppressed. This is exactly what a sliding window missed.
      const nowSec = Math.floor(Date.now() / 1000);
      const failedRows = Array.from({ length: 5 }, (_, i) => ({
        id: `failed-tx-${i}`,
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - RETRY_COOLDOWN_SEC - 1000 - i,
        completedAt: nowSec - RETRY_COOLDOWN_SEC - 100 - i
      }));
      mockDedupQuery(failedRows);

      const result = await initiateConsumeTransaction('account-1', note);

      // Should reuse the most-recent Failed id (the one with the smallest age).
      expect(result).toBe('failed-tx-0');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('blocks re-attempt after many lifetime failures even when all are old (terminal-safe backoff #313)', async () => {
      // The original #215 sliding window forgot failures older than 30 min, so a
      // deterministically-unconsumable note that getConsumableNotes keeps offering
      // dripped a fresh failure every RETRY_COOLDOWN_SEC forever. The lifetime
      // exponential backoff counts ALL Failed rows: 10 of them push the required
      // idle gap to MAX_RETRY_BACKOFF_SEC (24h), so a note whose most recent
      // failure was only ~30 min ago is still suppressed rather than re-attempted.
      const nowSec = Math.floor(Date.now() / 1000);
      const failures = Array.from({ length: 10 }, (_, i) => ({
        id: `failed-${i}`,
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - 3600 - 100 - i,
        completedAt: nowSec - 1800 - i // most recent ~30 min ago
      }));
      mockDedupQuery(failures);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(mockTransactionsAdd).not.toHaveBeenCalled();
      expect(result).toBe('failed-0');
    });

    it('does not dedup across different accounts', async () => {
      const otherAccountTx = {
        id: 'other-account-tx',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-2',
        status: ITransactionStatus.Completed,
        initiatedAt: 100
      };
      mockDedupQuery([otherAccountTx]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(result).not.toBe('other-account-tx');
      expect(mockTransactionsAdd).toHaveBeenCalled();
    });

    // Dedup asks "did THIS wallet already claim this note". A restored row is
    // not evidence of that, and counting one would let a dump naming a note id
    // block that note from ever being claimed.
    it('does not dedup against a row restored from a backup', async () => {
      mockDedupQuery([
        {
          id: 'restored-tx',
          type: 'consume',
          noteId: 'note-123',
          accountId: 'account-1',
          status: ITransactionStatus.Completed,
          restoredFromBackup: true,
          initiatedAt: 100
        }
      ]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(result).not.toBe('restored-tx');
      expect(mockTransactionsAdd).toHaveBeenCalled();
    });

    it('falls back to initiatedAt when a Failed row has no completedAt (backoff still applies)', async () => {
      // Edge case: a Failed row whose `completedAt` was never written (e.g. a
      // crash mid-cancel). Both the sort comparator and the backoff check use
      // `completedAt ?? initiatedAt`, so a row missing `completedAt` must still
      // be considered for the gate. This test exercises the `?? initiatedAt`
      // fallback by ranking a no-completedAt Failed first via initiatedAt and
      // verifying the backoff branch suppresses the new attempt.
      const nowSec = Math.floor(Date.now() / 1000);
      const noCompletedAtFailed = {
        id: 'no-completed-at-failed',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - 5,
        completedAt: undefined
      };
      const olderFailed = {
        id: 'older-failed',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - RETRY_COOLDOWN_SEC - 200,
        completedAt: nowSec - RETRY_COOLDOWN_SEC - 100
      };
      mockDedupQuery([olderFailed, noCompletedAtFailed]);

      const result = await initiateConsumeTransaction('account-1', note);

      // The no-completedAt row sorts first (initiatedAt = nowSec - 5 is the
      // highest effective timestamp), and its initiatedAt-derived "recency" is
      // inside the cooldown window, so suppression returns its id.
      expect(result).toBe('no-completed-at-failed');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });

    it('re-probes a single stale failure with no completedAt once its backoff has elapsed (initiatedAt fallback)', async () => {
      // Same `?? initiatedAt` fallback, single failure: the backoff is only
      // RETRY_COOLDOWN_SEC (2^0), and the row's initiatedAt-derived recency is
      // far past that, so the backoff has elapsed and a fresh attempt is enqueued
      // - the re-probe that keeps this a bounded backoff, not a permanent give-up.
      const nowSec = Math.floor(Date.now() / 1000);
      const ancientNoCompletedAt = {
        id: 'ancient-no-completed-at',
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        initiatedAt: nowSec - RETRY_COOLDOWN_SEC - 10_000,
        completedAt: undefined
      };
      mockDedupQuery([ancientNoCompletedAt]);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(result).not.toBe('ancient-no-completed-at');
    });

    it('re-probes even after many lifetime failures once the capped backoff (24h) has elapsed (#313)', async () => {
      // Terminal-safe, not terminal: the backoff is capped at MAX_RETRY_BACKOFF_SEC,
      // so a note stuck for a long time is still retried roughly daily. If it has
      // since become consumable (reclaim height reached, chain advanced), that probe
      // succeeds and the note recovers on its own - no permanent give-up, no
      // failure-class parsing.
      const nowSec = Math.floor(Date.now() / 1000);
      const failures = Array.from({ length: 12 }, (_, i) => ({
        id: `failed-${i}`,
        type: 'consume',
        noteId: 'note-123',
        accountId: 'account-1',
        status: ITransactionStatus.Failed,
        // Most recent failure is just past the 24h ceiling.
        initiatedAt: nowSec - MAX_RETRY_BACKOFF_SEC - 1000 - i,
        completedAt: nowSec - MAX_RETRY_BACKOFF_SEC - 100 - i
      }));
      mockDedupQuery(failures);
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransaction('account-1', note);

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
    });

    it('sort comparator hits the `b.completedAt ?? b.initiatedAt` fallback when an interior row lacks completedAt', async () => {
      // Three Failed rows where the middle one (in input order) has
      // `completedAt: undefined`. The sort comparator's pairwise calls force
      // both arms of the `??` on `b`: the missing-completedAt row eventually
      // appears in the `b` slot of a comparison and exercises the fallback.
      const nowSec = Math.floor(Date.now() / 1000);
      const inputRows = [
        {
          id: 'a-recent',
          type: 'consume',
          noteId: 'note-123',
          accountId: 'account-1',
          status: ITransactionStatus.Failed,
          initiatedAt: nowSec - 200,
          completedAt: nowSec - 100
        },
        {
          id: 'b-no-completedat',
          type: 'consume',
          noteId: 'note-123',
          accountId: 'account-1',
          status: ITransactionStatus.Failed,
          initiatedAt: nowSec - 50,
          completedAt: undefined
        },
        {
          id: 'c-recent',
          type: 'consume',
          noteId: 'note-123',
          accountId: 'account-1',
          status: ITransactionStatus.Failed,
          initiatedAt: nowSec - 400,
          completedAt: nowSec - 300
        }
      ];
      mockDedupQuery(inputRows);

      const result = await initiateConsumeTransaction('account-1', note);

      // After sorting, the no-completedAt row's effective timestamp
      // (initiatedAt = nowSec - 50) is the highest, so it wins as the most
      // recent. The cooldown branch fires because that timestamp is well
      // inside RETRY_COOLDOWN_SEC, suppressing the new attempt.
      expect(result).toBe('b-no-completedat');
      expect(mockTransactionsAdd).not.toHaveBeenCalled();
    });
  });

  describe('initiateConsumeTransactionFromId', () => {
    noNoteHoldingRows();
    it('creates consume transaction from note id', async () => {
      mockGetInputNote.mockReturnValueOnce({
        metadata: () => ({ noteType: () => 'public' }),
        details: () => {
          throw new Error('note details unavailable');
        }
      });
      // Scalar `noteId` query + multi-entry `noteIds` query (batch rows), read by the pre-pass and the write.
      for (let pass = 0; pass < 2; pass++) {
        mockTransactionsWhere
          .mockReturnValueOnce({
            equals: jest.fn().mockReturnValueOnce({
              toArray: jest.fn().mockResolvedValueOnce([])
            })
          })
          .mockReturnValueOnce({
            equals: jest.fn().mockReturnValueOnce({
              toArray: jest.fn().mockResolvedValueOnce([])
            })
          });
      }
      mockTransactionsAdd.mockResolvedValueOnce(undefined);

      const result = await initiateConsumeTransactionFromId(
        'account-1',
        'note-456',
        undefined,
        undefined,
        undefined,
        'bridge_reclaim'
      );

      expect(mockTransactionsAdd).toHaveBeenCalled();
      expect(typeof result).toBe('string');
    });
  });

  describe('initiateUpdateProcedureThresholdTransaction', () => {
    it('rejects when the account is not a Guardian account', async () => {
      // Empty getAccounts() → isGuardianAccount short-circuits to false, so the
      // procedure-threshold hardening tx is rejected up front.
      const guardianProvider = {
        getAccounts: async () => [],
        getPublicKeyForCommitment: async () => '',
        signWord: async () => ''
      } as never;

      await expect(
        initiateUpdateProcedureThresholdTransaction('acc-x', 'update_guardian', 2, false, guardianProvider)
      ).rejects.toThrow('only supported for Guardian accounts');
    });
  });

  // Dexie skips the put when a modify callback returns `false`, which is how the out-of-band end's write (#1081)
  // declines a row with no attempt, so these sweeps count the writes that applied rather than the calls.
  const appliedWrites = (modify: jest.Mock): number =>
    modify.mock.results.filter(result => result.value !== false).length;

  describe('cancelStuckTransactions', () => {
    it('cancels transactions that exceed MAX_WAIT_BEFORE_CANCEL', async () => {
      const nowInSeconds = Math.floor(Date.now() / 1000);
      const stuckTx = {
        id: 'stuck-tx',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        processingStartedAt: nowInSeconds - MAX_WAIT_BEFORE_CANCEL - 10 // 10 seconds past the limit
      };
      const recentTx = {
        id: 'recent-tx',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 200,
        processingStartedAt: nowInSeconds
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([stuckTx, recentTx])
      });

      const mockModify = jest.fn((fn: (t: Record<string, unknown>) => unknown) => fn({}));
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await cancelStuckTransactions();

      // Should only cancel the stuck transaction
      expect(appliedWrites(mockModify)).toBe(1);
    });

    it('does nothing when no transactions are stuck', async () => {
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([])
      });

      await cancelStuckTransactions();

      expect(mockTransactionsWhere).not.toHaveBeenCalled();
    });

    it('cancels transactions with undefined processingStartedAt', async () => {
      const crashedTx = {
        id: 'crashed-tx',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        processingStartedAt: undefined
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([crashedTx])
      });

      const mockModify = jest.fn((fn: (t: Record<string, unknown>) => unknown) => fn({}));
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await cancelStuckTransactions();

      expect(appliedWrites(mockModify)).toBe(1);
    });

    it('reports missing_start and not_started_here when reaping a row without a start stamp', async () => {
      const crashedTx: ITransaction = {
        id: 'reaped-missing-start-not-started-here',
        type: 'consume',
        accountId: 'account-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        displayIcon: 'RECEIVE',
        stage: 'signing-proposal'
      };
      const dbTx: ITransaction = { ...crashedTx };
      mockTransactionsFilter.mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([crashedTx]) });
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue(dbTx),
        modify: jest.fn(async (fn: (tx: ITransaction) => unknown) => fn(dbTx))
      });

      await cancelStuckTransactions();

      expect(dbTx.status).toBe(ITransactionStatus.Failed);
      expect(captureCrash).toHaveBeenCalledTimes(1);
      expect(captureCrash).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'WalletTransactionFailure',
          message: expect.stringContaining('; reap age missing_start; reaped attempt not_started_here')
        }),
        'manual',
        expect.anything()
      );
    });

    it('reports past_limit and started_here when reaping an aged row this realm started', async () => {
      const nowInSeconds = Math.floor(Date.now() / 1000);
      const stuckTx: ITransaction = {
        id: 'reaped-past-limit-started-here',
        type: 'consume',
        accountId: 'account-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        processingStartedAt: nowInSeconds - MAX_WAIT_BEFORE_CANCEL - 10,
        attemptId: 'reaped-started-here-attempt',
        displayIcon: 'RECEIVE',
        stage: 'signing-proposal'
      };
      markStartedInThisRealm(stuckTx.id);
      const dbTx: ITransaction = { ...stuckTx };
      mockTransactionsFilter.mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([stuckTx]) });
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue(dbTx),
        modify: jest.fn(async (fn: (tx: ITransaction) => unknown) => fn(dbTx))
      });

      await cancelStuckTransactions();

      expect(dbTx.status).toBe(ITransactionStatus.Failed);
      expect(captureCrash).toHaveBeenCalledTimes(1);
      expect(captureCrash).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'WalletTransactionFailure',
          message: expect.stringContaining('; reap age past_limit; reaped attempt started_here')
        }),
        'manual',
        expect.anything()
      );
    });

    /** Runs cancelStuckTransactions against one send row stamped a second beyond the threshold ahead of a pinned clock; returns the row as written. */
    async function reapFarFutureSend(id: string, nowSeconds: number) {
      const row = {
        id,
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSeconds - 10,
        processingStartedAt: nowSeconds + MAX_WAIT_BEFORE_CANCEL + 1
      };
      const dbTx: Record<string, unknown> = { ...row };
      mockTransactionsFilter.mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([row]) });
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue(undefined),
        modify: jest.fn(async (fn: (t: Record<string, unknown>) => unknown) => fn(dbTx))
      });
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(nowSeconds * 1000);
      try {
        await cancelStuckTransactions();
      } finally {
        nowSpy.mockRestore();
      }
      return { row, dbTx };
    }

    it('leaves a far-future row untouched, whoever started it (#1202)', async () => {
      // The reaper keeps main's signed rule: a stamp ahead of the clock is never reaped here.
      // Only the cold-start sweep fails such a row (failInterruptedTransactions).
      const nowSeconds = Math.floor(Date.now() / 1000);
      const { row, dbTx } = await reapFarFutureSend('far-future-not-started-here', nowSeconds);

      expect(dbTx).toEqual(row);
    });
  });

  describe('failInterruptedTransactions', () => {
    it('leaves a freshly-orphaned send untouched under cancelStuckTransactions (documents the #282 gap)', async () => {
      // A private send orphaned when the browser closed mid-prove has
      // processingStartedAt set just before this session started (stamped atomically at
      // generateTransaction). The 30-min gate means the reaper does nothing,
      // so the row sits on "Sending" with no feedback until it finally ages out.
      const nowSec = Math.floor(Date.now() / 1000);
      const orphan = {
        id: 'orphan-send',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'sending',
        initiatedAt: nowSec - 5,
        processingStartedAt: SESSION_STARTED_AT - 1
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([orphan])
      });
      const mockModify = jest.fn();
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await cancelStuckTransactions();

      expect(mockModify).not.toHaveBeenCalled();
    });

    it('immediately fails a freshly-orphaned in-progress send with the interrupted message', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const orphan = {
        id: 'orphan-send',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'sending',
        initiatedAt: nowSec - 5,
        processingStartedAt: SESSION_STARTED_AT - 1
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([orphan])
      });
      const dbTx: any = { transactionId: 'preexisting-should-not-be-touched' };
      const mockModify = jest.fn((fn: (t: any) => unknown) => fn(dbTx));
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await failInterruptedTransactions();

      expect(appliedWrites(mockModify)).toBe(1);
      expect(dbTx.status).toBe(ITransactionStatus.Failed);
      expect(dbTx.displayMessage).toMatch(/interrupted/i);
      // We do NOT resubmit, so cancelTransaction must not stamp or alter an on-chain tx id.
      expect(dbTx.transactionId).toBe('preexisting-should-not-be-touched');
    });

    it('no-ops when there are no in-progress transactions', async () => {
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([])
      });
      const mockModify = jest.fn();
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await failInterruptedTransactions();

      expect(mockModify).not.toHaveBeenCalled();
    });

    it('sweeps ONLY GeneratingTransaction rows - Queued/Completed are excluded by the predicate', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const gen = {
        id: 'gen',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec - 1,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      const queued = { id: 'queued', type: 'send', status: ITransactionStatus.Queued, initiatedAt: nowSec - 2 };
      const completed = { id: 'done', type: 'send', status: ITransactionStatus.Completed, initiatedAt: nowSec - 3 };

      // Actually apply getTransactionsInProgress's predicate to a mixed dataset,
      // so a regression that broadened the sweep (e.g. getAllUncompletedTransactions)
      // would be caught.
      mockTransactionsFilter.mockImplementationOnce((pred: (t: any) => boolean) => ({
        toArray: jest.fn().mockResolvedValueOnce([gen, queued, completed].filter(pred))
      }));
      const modifiedIds: string[] = [];
      mockTransactionsWhere.mockImplementation(({ id }: { id: string }) => ({
        first: jest.fn().mockResolvedValue(undefined),
        modify: jest.fn(async (fn: (t: any) => unknown) => {
          if (fn({}) !== false) modifiedIds.push(id);
        })
      }));

      await failInterruptedTransactions();

      expect(modifiedIds).toEqual(['gen']);
    });

    it('fails the rows an earlier process left and spares every row this session started (#1202)', async () => {
      const base = {
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: SESSION_STARTED_AT - 10
      };
      const rows = [
        { ...base, id: 'orphan', processingStartedAt: SESSION_STARTED_AT - 1 },
        { ...base, id: 'legacy' },
        { ...base, id: 'same-second', processingStartedAt: SESSION_STARTED_AT },
        { ...base, id: 'started-this-session', processingStartedAt: SESSION_STARTED_AT + 30 },
        { ...base, id: 'at-threshold', processingStartedAt: SESSION_STARTED_AT + 60 + MAX_WAIT_BEFORE_CANCEL },
        { ...base, id: 'past-threshold', processingStartedAt: SESSION_STARTED_AT + 61 + MAX_WAIT_BEFORE_CANCEL },
        { ...base, id: 'far-future', processingStartedAt: SESSION_STARTED_AT + 60 + MAX_WAIT_BEFORE_CANCEL + 3600 }
      ];
      mockTransactionsFilter.mockImplementationOnce((pred: (t: any) => boolean) => ({
        toArray: jest.fn().mockResolvedValueOnce(rows.filter(pred))
      }));
      const modifiedIds: string[] = [];
      mockTransactionsWhere.mockImplementation(({ id }: { id: string }) => ({
        first: jest.fn().mockResolvedValue(undefined),
        modify: jest.fn(async (fn: (t: any) => unknown) => {
          if (fn({}) !== false) modifiedIds.push(id);
        })
      }));
      // The cutoff is when the module loaded, not when the sweep runs.
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + 60) * 1000);
      try {
        await failInterruptedTransactions();
      } finally {
        nowSpy.mockRestore();
      }

      expect(modifiedIds.sort()).toEqual(['far-future', 'legacy', 'orphan', 'past-threshold']);
    });

    it('bounds a future stamp by the clock read after the table read (#1202)', async () => {
      const row = {
        id: 'stamped-during-read',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: SESSION_STARTED_AT - 10,
        processingStartedAt: SESSION_STARTED_AT + 61 + MAX_WAIT_BEFORE_CANCEL
      };
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + 60) * 1000);
      mockTransactionsFilter.mockImplementationOnce((pred: (t: any) => boolean) => ({
        toArray: jest.fn(async () => {
          nowSpy.mockReturnValue((SESSION_STARTED_AT + 61) * 1000);
          return [row].filter(pred);
        })
      }));
      const modifiedIds: string[] = [];
      mockTransactionsWhere.mockImplementation(({ id }: { id: string }) => ({
        first: jest.fn().mockResolvedValue(undefined),
        modify: jest.fn(async (fn: (t: any) => void) => {
          modifiedIds.push(id);
          fn({});
        })
      }));
      try {
        await failInterruptedTransactions();
      } finally {
        nowSpy.mockRestore();
      }

      expect(modifiedIds).toEqual([]);
    });

    it('leaves a row that completed between the snapshot and the sweep untouched (finalized guard)', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const gen = {
        id: 'raced',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec - 1,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      mockTransactionsFilter.mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([gen]) });
      const raced: Record<string, unknown> = { id: 'raced', status: ITransactionStatus.Completed };
      const mockModify = jest.fn((fn: (t: Record<string, unknown>) => unknown) => fn(raced));
      // The row was marked Completed after the snapshot → cancelTransaction's finalized
      // guard must block the downgrade so the on-chain-landed tx isn't flipped to Failed.
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue({ id: 'raced', status: ITransactionStatus.Completed }),
        modify: mockModify
      });

      await failInterruptedTransactions();

      // Only the out-of-band end's write runs, and declines: the cancel stops at its read (#1081).
      expect(mockModify).toHaveBeenCalledTimes(1);
      expect(appliedWrites(mockModify)).toBe(0);
      expect(raced).toEqual({ id: 'raced', status: ITransactionStatus.Completed });
    });

    it('keeps the interrupted error (not a prover-failure) for a tx interrupted mid-prove', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      // Guardian txs stamp an explicit 'proving' stage while still GeneratingTransaction,
      // which would otherwise make resolveTransactionErrorMessage relabel the error.
      const orphan = {
        id: 'guardian-send',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'proving',
        initiatedAt: nowSec - 1,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      mockTransactionsFilter.mockReturnValueOnce({ toArray: jest.fn().mockResolvedValueOnce([orphan]) });
      const dbTx: any = {};
      const mockModify = jest.fn(async (fn: (t: any) => void) => fn(dbTx));
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(orphan), modify: mockModify });

      await failInterruptedTransactions();

      expect(dbTx.status).toBe(ITransactionStatus.Failed);
      expect(dbTx.displayMessage).toMatch(/interrupted/i);
      // Must NOT be relabelled as a prover failure ("please try again") just because the
      // tx died in the 'proving' stage - that would invite the retry the sweep avoids.
      expect(dbTx.error).toMatch(/interrupted/i);
      expect(dbTx.error).not.toMatch(/prov(e|ing)|try again/i);
    });

    it('reports committed failures and note-holder counts across consume, execute, send, empty, and raced sweeps', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const runSweep = async (
        snapshotRows: Array<Record<string, unknown>>,
        storedById: Map<string, Record<string, unknown>>
      ) => {
        mockTransactionsFilter.mockReturnValueOnce({
          toArray: jest.fn().mockResolvedValueOnce(snapshotRows)
        });
        mockTransactionsWhere.mockImplementation(({ id }: { id: string }) => {
          const target = storedById.get(id);
          return {
            first: jest.fn().mockResolvedValue(target ? { ...target } : undefined),
            modify: jest.fn(async (fn: (t: Record<string, unknown>) => unknown) => (target ? fn(target) : false))
          };
        });
        const result: unknown = await failInterruptedTransactions();
        return result;
      };

      const consumeRow = {
        id: 'orphan-consume',
        type: 'consume',
        noteId: 'note-1',
        noteIds: ['note-1'],
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      expect(await runSweep([consumeRow], new Map([[consumeRow.id, { ...consumeRow }]]))).toEqual({
        failedCount: 1,
        failedNoteHolderCount: 1
      });

      const executeRow = {
        id: 'orphan-execute',
        type: 'execute',
        heldNoteIds: ['note-2'],
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      expect(await runSweep([executeRow], new Map([[executeRow.id, { ...executeRow }]]))).toEqual({
        failedCount: 1,
        failedNoteHolderCount: 1
      });

      const sendRow = {
        id: 'orphan-send-only',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      };
      expect(await runSweep([sendRow], new Map([[sendRow.id, { ...sendRow }]]))).toEqual({
        failedCount: 1,
        failedNoteHolderCount: 0
      });

      const mixedConsume = { ...consumeRow, id: 'orphan-mix-consume' };
      const mixedSend = { ...sendRow, id: 'orphan-mix-send' };
      expect(
        await runSweep(
          [mixedConsume, mixedSend],
          new Map([
            [mixedConsume.id, { ...mixedConsume }],
            [mixedSend.id, { ...mixedSend }]
          ])
        )
      ).toEqual({
        failedCount: 2,
        failedNoteHolderCount: 1
      });

      expect(await runSweep([], new Map())).toEqual({
        failedCount: 0,
        failedNoteHolderCount: 0
      });

      const racedConsumeSnapshot = { ...consumeRow, id: 'raced-consume' };
      const racedConsumeStored = { ...racedConsumeSnapshot, status: ITransactionStatus.Completed };
      expect(await runSweep([racedConsumeSnapshot], new Map([[racedConsumeSnapshot.id, racedConsumeStored]]))).toEqual({
        failedCount: 0,
        failedNoteHolderCount: 0
      });
    });

    it('preserves checkable-submit holds and queued row eligibility when failing an interrupted consume', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const consumeWithEvidence: Record<string, unknown> = {
        id: 'orphan-consume-evidence',
        type: 'consume',
        noteId: 'note-held-1',
        noteIds: ['note-held-1'],
        attemptId: 'attempt-1',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: nowSec - 20,
        processingStartedAt: SESSION_STARTED_AT - 1,
        submitEvidence: [
          {
            attemptId: 'attempt-1',
            capturedAt: nowSec - 10,
            source: 'stage',
            transactionId: '0xtx-orphan',
            initialCommitment: '0xinit',
            finalCommitment: '0xfinal',
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: ['0xnull-1'],
            refBlock: 100,
            refBlockCommitment: '0xref'
          }
        ]
      };
      const queuedSibling: Record<string, unknown> = {
        id: 'queued-sibling',
        type: 'consume',
        noteId: 'note-queued-2',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - 5
      };

      const stored = new Map<string, Record<string, unknown>>([
        ['orphan-consume-evidence', { ...consumeWithEvidence }],
        ['queued-sibling', { ...queuedSibling }]
      ]);

      mockTransactionsFilter.mockImplementationOnce((pred: (t: any) => boolean) => ({
        toArray: jest.fn().mockResolvedValueOnce([consumeWithEvidence, queuedSibling].filter(pred))
      }));
      mockTransactionsWhere.mockImplementation(({ id }: { id: string }) => {
        const target = stored.get(id);
        return {
          first: jest.fn().mockResolvedValue(target ? { ...target } : undefined),
          modify: jest.fn(async (fn: (t: Record<string, unknown>) => unknown) => (target ? fn(target) : false))
        };
      });

      const result: unknown = await failInterruptedTransactions();
      const failedRow = stored.get('orphan-consume-evidence') as unknown as ITransaction;

      expect(result).toEqual({ failedCount: 1, failedNoteHolderCount: 1 });
      expect(failedRow.status).toBe(ITransactionStatus.Failed);
      expect(stored.get('queued-sibling')?.status).toBe(ITransactionStatus.Queued);
      expect(awaitingVerdict(failedRow, nowSec)).toBe(true);
      expect(isNoteHoldingRow(failedRow, nowSec)).toBe(true);
    });
  });

  describe('cancelStaleQueuedTransactions', () => {
    it('cancels queued transactions older than MAX_QUEUED_AGE', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const staleTx = {
        id: 'stale-tx',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - MAX_QUEUED_AGE - 10
      };
      const freshTx = {
        id: 'fresh-tx',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([staleTx, freshTx])
      });

      const mockModify = jest.fn();
      mockTransactionsWhere.mockReturnValue({ first: jest.fn().mockResolvedValue(undefined), modify: mockModify });

      await cancelStaleQueuedTransactions();

      // Should only cancel the stale transaction
      expect(mockModify).toHaveBeenCalledTimes(1);
    });

    it('does nothing when all queued transactions are recent', async () => {
      const freshTx = {
        id: 'fresh-tx',
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(Date.now() / 1000)
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([freshTx])
      });

      await cancelStaleQueuedTransactions();

      expect(mockTransactionsWhere).not.toHaveBeenCalled();
    });

    it('skips stale queuedUncertainBurn rows in both the filter and atomic modify guard', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const staleUncertainBurn = {
        id: 'sepolia-burn-stale',
        type: 'bridged-send',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - MAX_QUEUED_AGE - 10,
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 },
        submitEvidence: [{ attemptId: 'a1', capturedAt: nowSec - MAX_QUEUED_AGE - 10, source: 'send' }]
      };

      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([staleUncertainBurn])
      });

      await cancelStaleQueuedTransactions();
      expect(mockTransactionsWhere).not.toHaveBeenCalled();

      // Race: row looks like a plain stale queued tx on scan, then becomes queuedUncertainBurn before modify runs.
      const racedTx = {
        id: 'sepolia-burn-raced',
        type: 'bridged-send',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - MAX_QUEUED_AGE - 10,
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
      };
      const dbRow: any = {
        ...racedTx,
        submitEvidence: [{ attemptId: 'a2', capturedAt: nowSec - MAX_QUEUED_AGE - 10, source: 'send' }]
      };
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([racedTx])
      });
      const mockModify = jest.fn((fn: (row: any) => boolean | undefined) => fn(dbRow));
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue(racedTx),
        modify: mockModify
      });

      await cancelStaleQueuedTransactions();
      expect(mockModify).toHaveBeenCalledTimes(1);
      expect(mockModify.mock.results[0]!.value).toBe(false);
      expect(dbRow.status).toBe(ITransactionStatus.Queued);
      expect(dbRow.error).toBeUndefined();
    });

    it('excludes restored queuedUncertainBurn rows from onQueuedSnapshot', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const uncertainBurn = {
        id: 'uncertain-burn-snap',
        type: 'bridged-send',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec - MAX_QUEUED_AGE - 10,
        mayHaveSubmitted: true,
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
      };
      mockTransactionsFilter.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValueOnce([uncertainBurn])
      });
      const onQueuedSnapshot = jest.fn();
      const onUncertainBurn = jest.fn(async () => undefined);
      await cancelStaleQueuedTransactions(onQueuedSnapshot, undefined, onUncertainBurn);
      expect(onUncertainBurn).toHaveBeenCalledWith(uncertainBurn);
      expect(onQueuedSnapshot).toHaveBeenCalledWith([]);
    });
  });

  describe('cancelTransaction error serialization', () => {
    it('sets displayMessage, displayIcon, and serializes Error objects', async () => {
      const mockModify = jest.fn((fn: (tx: any) => void) => {
        const dbTx: any = {};
        fn(dbTx);
        return dbTx;
      });
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(undefined) })
        .mockReturnValueOnce({ modify: mockModify });

      const tx = { id: 'tx-1' } as Transaction;
      await cancelTransaction(tx, new Error('Network failure'));

      expect(mockModify).toHaveBeenCalled();
      const modifyFn = mockModify.mock.calls[0]![0];
      const dbTx: any = {};
      modifyFn(dbTx);

      expect(dbTx.status).toBe(ITransactionStatus.Failed);
      expect(dbTx.error).toBe('Error: Network failure');
      expect(dbTx.displayMessage).toBe('Failed');
      expect(dbTx.displayIcon).toBe('FAILED');
    });

    it('serializes plain string errors with String()', async () => {
      const mockModify = jest.fn();
      mockTransactionsWhere
        .mockReturnValueOnce({ first: jest.fn().mockResolvedValueOnce(undefined) })
        .mockReturnValueOnce({ modify: mockModify });

      const tx = { id: 'tx-1' } as Transaction;
      await cancelTransaction(tx, 'simple error string');

      const modifyFn = mockModify.mock.calls[0]![0];
      const dbTx: any = {};
      modifyFn(dbTx);

      expect(dbTx.error).toBe('simple error string');
    });

    it('rewrites a proving-stage failure to the matching prover message (remote vs local) and keeps the raw error', async () => {
      const runProvingCancel = async (delegateTransaction: boolean | undefined) => {
        const mockModify = jest.fn();
        mockTransactionsWhere
          // Finalized-guard lookup returns the live row, exposing the stage it died in.
          .mockReturnValueOnce({
            first: jest.fn().mockResolvedValueOnce({ id: 'tx-1', status: ITransactionStatus.Queued, stage: 'proving' })
          })
          .mockReturnValueOnce({ modify: mockModify });
        await cancelTransaction({ id: 'tx-1', delegateTransaction } as Transaction, new Error('prover exploded'));
        const dbTx: any = {};
        mockModify.mock.calls[0]![0](dbTx);
        return dbTx;
      };

      // Delegated (remote) proving → remote message.
      const remote = await runProvingCancel(true);
      expect(remote.error).toBe(REMOTE_PROVER_FAILED_ERROR);
      expect(remote.rawError).toBe('Error: prover exploded');

      // Local (on-device / native) proving → local message, NOT the remote one.
      const local = await runProvingCancel(false);
      expect(local.error).toBe(LOCAL_PROVER_FAILED_ERROR);
      expect(local.rawError).toBe('Error: prover exploded');
    });

    it('rewrites a sending-stage timeout to the matching prover message but passes through non-timeout sending failures raw', async () => {
      const runCancel = async (message: string, delegateTransaction?: boolean) => {
        const mockModify = jest.fn();
        mockTransactionsWhere
          .mockReturnValueOnce({
            first: jest.fn().mockResolvedValueOnce({ id: 'tx-1', status: ITransactionStatus.Queued, stage: 'sending' })
          })
          .mockReturnValueOnce({ modify: mockModify });
        await cancelTransaction({ id: 'tx-1', delegateTransaction } as Transaction, new Error(message));
        const dbTx: any = {};
        mockModify.mock.calls[0]![0](dbTx);
        return dbTx;
      };

      // The 'sending' stage can't be pinned to pre-submit, so a delegated timeout
      // gets the hedged copy (no false "no funds moved" claim) - not the definitive
      // stage-'proving' REMOTE_PROVER_FAILED_ERROR (#419 review).
      const remoteTimedOut = await runCancel('request timeout hit', true);
      expect(remoteTimedOut.error).toBe(REMOTE_PROVER_TIMEOUT_ERROR);
      expect(remoteTimedOut.rawError).toBe('Error: request timeout hit');

      const localTimedOut = await runCancel('request timeout hit', false);
      expect(localTimedOut.error).toBe(LOCAL_PROVER_FAILED_ERROR);

      const other = await runCancel('insufficient balance');
      expect(other.error).toBe('Error: insufficient balance');
      expect(other.rawError).toBeUndefined();
    });
  });

  describe('generateTransaction', () => {
    it('calls syncState before processing transaction', async () => {
      const callOrder: string[] = [];
      mockSyncState.mockImplementation(async () => {
        callOrder.push('syncState');
        return { blockNum: () => 1 };
      });

      // Mock updateTransactionStatus
      const tx = { id: 'tx-1', status: ITransactionStatus.Queued };
      const mockModify = jest.fn();
      mockTransactionsWhere.mockReturnValue({
        first: jest.fn().mockResolvedValue(tx),
        modify: mockModify.mockImplementation(() => {
          callOrder.push('updateStatus');
        })
      });

      // Mock the WASM client for the actual transaction execution
      // sendTransaction now returns TransactionResult directly (no worker)
      mockGetMidenClient.mockResolvedValue({
        syncState: mockSyncState,
        sendTransaction: jest.fn().mockImplementation(() => {
          callOrder.push('sendTransaction');
          return {
            executedTransaction: () => ({
              id: () => ({ toHex: () => 'tx-hex' }),
              outputNotes: () => ({ notes: () => [] }),
              inputNotes: () => ({ notes: () => [] })
            }),
            serialize: () => new Uint8Array([7])
          };
        })
      });

      // Verify syncState is called and the order is correct by catching the error
      // after syncState + updateStatus
      const signCallback = jest.fn().mockResolvedValue(new Uint8Array());
      const transaction = {
        id: 'tx-1',
        type: 'send',
        accountId: 'acc-1',
        delegateTransaction: false
      } as any;

      try {
        await generateTransaction(transaction, signCallback, false, {
          getAccounts: async () => [],
          getPublicKeyForCommitment: async () => '',
          signWord: async () => ''
        });
      } catch {
        // Expected to fail on TransactionResult.deserialize - that's fine
      }

      // Verify syncState runs before the status flip to GeneratingTransaction.
      // An earlier `updateStatus` entry is the stage='syncing' marker - that's
      // an informational write; what matters is that syncState completes
      // before the final status flip (the last `updateStatus`).
      const syncIdx = callOrder.indexOf('syncState');
      const lastStatusIdx = callOrder.lastIndexOf('updateStatus');
      expect(syncIdx).toBeGreaterThanOrEqual(0);
      expect(syncIdx).toBeLessThan(lastStatusIdx);
      expect(mockSyncState).toHaveBeenCalled();
    });

    describe('the in-realm submit crossing (#1081)', () => {
      const nativeAsset =
        jest.requireMock<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset');
      const actualNativeAsset =
        jest.requireActual<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset');
      beforeEach(() => {
        jest.mocked(nativeAsset.getVerificationBaseFee).mockResolvedValue(0);
        jest.mocked(nativeAsset.refreshVerificationBaseFee).mockResolvedValue(0);
        jest.mocked(nativeAsset.getVerificationBaseFeeSync).mockReturnValue(0);
      });
      afterEach(() => {
        jest.mocked(nativeAsset.getVerificationBaseFee).mockImplementation(actualNativeAsset.getVerificationBaseFee);
        jest
          .mocked(nativeAsset.refreshVerificationBaseFee)
          .mockImplementation(actualNativeAsset.refreshVerificationBaseFee);
        jest
          .mocked(nativeAsset.getVerificationBaseFeeSync)
          .mockImplementation(actualNativeAsset.getVerificationBaseFeeSync);
      });
      const guardianProvider = {
        getAccounts: async () => [],
        getPublicKeyForCommitment: async () => '',
        signWord: async () => ''
      };
      const send = {
        id: 'tx-cross',
        type: 'send',
        accountId: 'acc-1',
        secondaryAccountId: 'recipient',
        faucetId: 'faucet',
        amount: BigInt(1),
        delegateTransaction: true
      };

      // A stored row whose write fails when `fails` says so, and an in-realm leaf that stamps each stage before its
      // submit the way the interface does, passing `submitting` as its 'submitting' detail.
      const arrange = (fails: (draft: Record<string, unknown>, stored: Record<string, unknown>) => boolean) => {
        const stored: Record<string, unknown> = { ...send, status: ITransactionStatus.Queued };
        mockTransactionsWhere.mockReturnValue({
          first: jest.fn(async () => stored),
          modify: jest.fn(async (fn: (draft: Record<string, unknown>) => unknown) => {
            const stamps = stored.stageTimestamps;
            const draft = { ...stored, ...(typeof stamps === 'object' ? { stageTimestamps: { ...stamps } } : {}) };
            if (fn(draft) === false) return;
            if (fails(draft, stored)) throw new Error('QuotaExceededError');
            Object.assign(stored, draft);
          })
        });
        const submit = jest.fn();
        const leaf = (submitting: { reliable?: boolean }) =>
          mockGetMidenClient.mockResolvedValue({
            syncState: mockSyncState,
            sendTransaction: jest.fn(
              async (_tx: unknown, onStage?: (stage: string, detail?: object) => Promise<void>) => {
                await onStage?.('executing');
                await onStage?.('proving');
                await onStage?.('submitting', submitting);
                submit();
                throw new Error('stopped after the submit');
              }
            )
          });
        return { stored, submit, leaf };
      };
      const run = () =>
        generateTransaction({ ...send } as never, jest.fn(), false, guardianProvider).catch((error: unknown) => error);

      it('an in-realm send whose crossing write rejects never calls submit and fails pre-submit', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { stored, submit, leaf } = arrange(
          (draft, before) => draft.mayHaveSubmitted === true && before.mayHaveSubmitted !== true
        );
        leaf({});

        const error = await run();

        expect(submit).not.toHaveBeenCalled();
        expect(hasErrorBeforeSubmit(error)).toBe(true);
        expect(stored.mayHaveSubmitted).toBeUndefined();
        warn.mockRestore();
      });

      it("a failed 'proving' stamp still continues to the submit", async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { stored, submit, leaf } = arrange(draft => draft.stage === 'proving');
        leaf({});

        await run();

        expect(submit).toHaveBeenCalledTimes(1);
        expect(stored.stageTimestamps).not.toHaveProperty('proving');
        expect(stored.mayHaveSubmitted).toBe(true);
        warn.mockRestore();
      });

      it("a replayed 'submitting' stamp whose crossing write rejects still continues to the submit", async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { submit, leaf } = arrange(
          (draft, before) => draft.mayHaveSubmitted === true && before.mayHaveSubmitted !== true
        );
        leaf({ reliable: false });

        await run();

        expect(submit).toHaveBeenCalledTimes(1);
        warn.mockRestore();
      });
    });
  });
});

/**
 * Integration test: full network outage recovery flow.
 * Uses jest.isolateModules with a stateful in-memory DB to simulate:
 *   1. Network up → transaction succeeds
 *   2. Network down → syncState fails → transaction requeued
 *   3. Network back up → the same transaction succeeds
 */
describe('Transaction resilience: network outage recovery (isolated)', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('recovers after network outage - full flow', async () => {
    // ---- In-memory DB ----
    const txStore: any[] = [];
    const repoMock = {
      db: { transaction: async (_mode: string, _table: unknown, cb: () => unknown) => cb() },
      transactions: {
        add: jest.fn(async (tx: any) => {
          txStore.push({ ...tx });
        }),
        filter: jest.fn((fn: (tx: any) => boolean) => ({
          toArray: jest.fn(async () => txStore.filter(fn))
        })),
        where: jest.fn((query: any) => ({
          first: jest.fn(async () => txStore.find(tx => tx.id === query.id)),
          modify: jest.fn(async (fn: (tx: any) => void) => {
            const tx = txStore.find(t => t.id === query.id);
            if (tx) fn(tx);
          })
        }))
      }
    };

    // ---- Network toggle ----
    let networkUp = true;
    const mockSyncState = jest.fn(async () => {
      if (!networkUp) throw new Error('Network unreachable');
      return { blockNum: () => 42 };
    });

    const mockNewTransaction = jest.fn(async () => ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'mock-tx-hash' }),
        outputNotes: () => ({ notes: () => [] }),
        inputNotes: () => ({ notes: () => [] })
      }),
      serialize: () => new Uint8Array([1, 2, 3])
    }));

    jest.doMock('lib/miden/repo', () => repoMock);

    jest.doMock('../sdk/miden-client', () => ({
      getMidenClient: jest.fn(async () => ({
        syncState: mockSyncState,
        newTransaction: mockNewTransaction
      })),
      getCurrentWasmLockHold: () => null,
      withWasmClientLock: jest.fn((cb: () => any) => cb()),
      withHoldSigner: (_hold: unknown, _signer: unknown, run: () => Promise<unknown>) => run()
    }));
    // The #260 proxy (routed by index.ts's syncState preflight) imports
    // getMidenClient via the `lib/...` alias - inside this isolate block the
    // relative doMock above doesn't cover it, so delegate the alias to it.
    jest.doMock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      InputNoteState: {
        ConsumedAuthenticatedLocal: 0,
        ConsumedUnauthenticatedLocal: 1,
        ConsumedExternal: 2,
        Invalid: 3,
        Committed: 4,
        Expected: 5,
        Unverified: 6
      }
    }));

    jest.doMock('../helpers', () => ({
      ...jest.requireActual('../helpers'),
      toNoteTypeString: jest.fn(() => 'public')
    }));

    jest.doMock('../activity/helpers', () => ({
      interpretTransactionResult: jest.fn((tx: any) => ({
        ...tx,
        transactionId: 'mock-tx-hash',
        displayMessage: 'Executed',
        displayIcon: 'DEFAULT'
      }))
    }));

    jest.doMock('../activity/notes', () => ({
      importAllNotes: jest.fn(),
      queueNoteImport: jest.fn()
    }));

    jest.doMock('lib/platform', () => ({
      isMobile: jest.fn(() => false),
      isExtension: jest.fn(() => false)
    }));

    jest.doMock('shared/logger', () => ({
      logger: { warning: jest.fn(), error: jest.fn() }
    }));

    // The execute is effect-checked, so the chain fee is decided before it runs.
    jest.doMock('lib/miden-chain/native-asset', () => ({
      ...jest.requireActual('lib/miden-chain/native-asset'),
      getVerificationBaseFee: jest.fn(async () => 0),
      refreshVerificationBaseFee: jest.fn(async () => 0)
    }));

    jest.doMock('./cancel', () => {
      const actual = jest.requireActual('./cancel');
      return {
        ...actual,
        cancelTransactionAfterPipelineStopped: jest.fn(actual.cancelTransactionAfterPipelineStopped)
      };
    });

    let ITransactionStatus: any;
    let generateTransactionsLoop: any;
    let mockCancelTransactionAfterPipelineStopped: jest.Mock | undefined;

    jest.isolateModules(() => {
      ({ ITransactionStatus } = require('../db/types'));
      ({ generateTransactionsLoop } = require('./index'));
      ({ cancelTransactionAfterPipelineStopped: mockCancelTransactionAfterPipelineStopped } = require('./cancel'));
    });

    const signCallback = jest.fn(async () => new Uint8Array());
    // Guardian provider stub - test accounts are non-Guardian, so getAccounts()
    // returns an empty list and the isGuardianAccount check short-circuits.
    const guardianProvider = {
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => '',
      signWord: async () => ''
    };

    // ---- Phase 1: Network up, transaction succeeds ----
    networkUp = true;
    txStore.push({
      id: 'tx-1',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([1])
    });

    const result1 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result1).toBe(true);
    const tx1 = txStore.find((t: any) => t.id === 'tx-1');
    expect(tx1.status).toBe(ITransactionStatus.Completed);
    expect(tx1.transactionId).toBe('mock-tx-hash');
    expect(mockSyncState).toHaveBeenCalled();

    // ---- Phase 2: Network down, the transaction returns to the queue ----
    networkUp = false;
    mockSyncState.mockClear();
    mockNewTransaction.mockClear();
    const requeueStartedAt = Math.floor(Date.now() / 1000);

    txStore.push({
      id: 'tx-2',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      processingStartedAt: requeueStartedAt - 5,
      stageTimestamps: { syncing: requeueStartedAt - 5 },
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([2])
    });

    const result2 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result2).toBe(false);
    const tx2 = txStore.find((t: any) => t.id === 'tx-2');
    const requeueFinishedAt = Math.floor(Date.now() / 1000);
    expect(tx2.status).toBe(ITransactionStatus.Queued);
    expect(tx2.stage).toBe('syncing');
    expect(tx2.processingStartedAt).toBeUndefined();
    expect(tx2.stageTimestamps).toBeUndefined();
    expect(tx2.nextEligibleAt).toBeGreaterThanOrEqual(requeueStartedAt + 30);
    expect(tx2.nextEligibleAt).toBeLessThanOrEqual(requeueFinishedAt + 30);
    expect(tx2.error).toBeUndefined();
    expect(mockCancelTransactionAfterPipelineStopped).not.toHaveBeenCalled();
    expect(mockNewTransaction).not.toHaveBeenCalled();

    // ---- Phase 3: Network back up, the same transaction succeeds ----
    networkUp = true;
    mockSyncState.mockClear();
    mockNewTransaction.mockClear();

    const cooldownResult = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(cooldownResult).toBeUndefined();
    expect(tx2.status).toBe(ITransactionStatus.Queued);
    expect(mockSyncState).not.toHaveBeenCalled();
    expect(mockNewTransaction).not.toHaveBeenCalled();

    tx2.nextEligibleAt = Math.floor(Date.now() / 1000) - 1;

    const result3 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result3).toBe(true);
    expect(tx2.status).toBe(ITransactionStatus.Completed);
    expect(tx2.transactionId).toBe('mock-tx-hash');
    expect(txStore.filter((tx: any) => tx.id === 'tx-2')).toHaveLength(1);
    expect(mockSyncState).toHaveBeenCalled();

    // ---- Phase 4: the pre-flight sync is EVICTED by the watchdog (#777) ----
    // The sync ceiling makes this the likeliest place for an eviction to land,
    // and an eviction ABANDONS its operation rather than cancelling it - so the
    // funds-relevant question is what stage the row is in when the recovery
    // reads it. `syncUnderBoundedLock` runs BEFORE the flip to
    // GeneratingTransaction, while the row still reads 'syncing', which is the
    // one stage whose pre-write property is provable. Anything that let
    // 'sending' be stamped first would make Retry permanently refuse a send that
    // demonstrably never built a request.
    const { WasmClientPoisonedError } = require('lib/miden/sdk/wasm-client-poison');
    networkUp = true;
    mockSyncState.mockClear();
    mockSyncState.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));

    txStore.push({
      id: 'tx-4',
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Sending',
      requestBytes: undefined
    });

    const result4 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result4).toBe(false);
    const tx4 = txStore.find((t: any) => t.id === 'tx-4');
    expect(tx4.status).toBe(ITransactionStatus.Failed);
    // Still 'syncing': the eviction never reached the 'sending' stamp.
    expect(tx4.stage).toBe('syncing');
    // And therefore no permanent crossing, so Retry stays available.
    expect(tx4.mayHaveSubmitted).toBeFalsy();
    expect(tx4.processingStartedAt).toBeFalsy();
    expect(tx4.nextEligibleAt).toBeUndefined();
    expect(mockCancelTransactionAfterPipelineStopped).toHaveBeenCalledTimes(1);

    // ---- Phase 5: an offscreen abort at the same pre-write boundary stays terminal ----
    const { OperationAbortedError } = require('lib/miden/back/offscreen-codec');
    mockSyncState.mockRejectedValueOnce(new OperationAbortedError('op-sync', 'deadline'));

    txStore.push({
      id: 'tx-5',
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Sending',
      requestBytes: undefined
    });

    const result5 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result5).toBe(false);
    const tx5 = txStore.find((t: any) => t.id === 'tx-5');
    expect(tx5.status).toBe(ITransactionStatus.Failed);
    expect(tx5.stage).toBe('syncing');
    expect(tx5.nextEligibleAt).toBeUndefined();
    expect(tx5.mayHaveSubmitted).toBeFalsy();
    expect(mockCancelTransactionAfterPipelineStopped).toHaveBeenCalledTimes(2);

    // ---- Phase 6: a locked sync keeps the existing unlock-retry cooldown ----
    const lockedError = Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
    mockSyncState.mockRejectedValueOnce(lockedError);
    const lockedRequeueStartedAt = Math.floor(Date.now() / 1000);

    txStore.push({
      id: 'tx-6',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([6]),
      // A guardian streak from earlier requeues: this one is the locked arm's, so it ends the streak (#1223).
      requeueStreak: { arm: 'guardian-unreachable', count: 2 }
    });

    const result6 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result6).toBe(false);
    const tx6 = txStore.find((t: any) => t.id === 'tx-6');
    const lockedRequeueFinishedAt = Math.floor(Date.now() / 1000);
    expect(tx6.status).toBe(ITransactionStatus.Queued);
    expect(tx6.stage).toBe('syncing');
    expect(tx6.processingStartedAt).toBeUndefined();
    expect(tx6.stageTimestamps).toBeUndefined();
    expect(tx6.nextEligibleAt).toBeGreaterThanOrEqual(lockedRequeueStartedAt + 15);
    expect(tx6.nextEligibleAt).toBeLessThanOrEqual(lockedRequeueFinishedAt + 15);
    expect(tx6.requeueStreak).toBeUndefined();
    expect(mockCancelTransactionAfterPipelineStopped).toHaveBeenCalledTimes(2);

    // ---- Phase 7: a PERMANENT node rejection is not deferred ----
    // A 400 cannot succeed on retry, so requeueing it would spend the whole 30-minute
    // MAX_QUEUED_AGE budget on lock-held syncs and then report the generic expiry instead of the
    // node's own answer. The thrown text is checked on the error handed to
    // `cancelTransactionAfterPipelineStopped`, not on the row's persisted `error`: the terminal
    // path rewrites that field through `resolveTransactionErrorMessage`.
    networkUp = true;
    mockSyncState.mockRejectedValueOnce(new Error('grpc-status header missing, mapped from HTTP status code 400'));
    txStore.push({
      id: 'tx-7',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([7])
    });

    const result7 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result7).toBe(false);
    const tx7 = txStore.find((t: any) => t.id === 'tx-7');
    expect(tx7.status).not.toBe(ITransactionStatus.Queued);
    expect(tx7.nextEligibleAt).toBeUndefined();
    expect(mockCancelTransactionAfterPipelineStopped).toHaveBeenCalledTimes(3);
    const permanentCall = mockCancelTransactionAfterPipelineStopped?.mock.calls[2];
    expect(String(permanentCall?.[1])).toContain('400');

    // ---- Phase 8: an ordinary failure AFTER the flip is not deferred ----
    // The guard's whole safety argument is that it cannot fire once the row has been picked up.
    // Every phase above injects at the pre-flight sync, so without this case deleting the
    // `status === Queued && stage === 'syncing'` pair leaves the suite green. This case kills the
    // CONJUNCTION only, and that is the honest ceiling: neither conjunct is separately killable,
    // because every path that reaches this catch with the row still Queued has already been
    // stamped 'syncing' by the loop's own first step, and the status flip and stage write land in
    // one Dexie modify. Each conjunct is defended by reachability, not by a test - a seeded row at
    // another stage does not work, because the stamp overwrites it before the guard runs.
    mockNewTransaction.mockRejectedValueOnce(new Error('execution failed'));
    txStore.push({
      id: 'tx-8',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([8])
    });

    const result8 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result8).toBe(false);
    const tx8 = txStore.find((t: any) => t.id === 'tx-8');
    expect(tx8.status).not.toBe(ITransactionStatus.Queued);
    expect(tx8.nextEligibleAt).toBeUndefined();
    expect(mockCancelTransactionAfterPipelineStopped).toHaveBeenCalledTimes(4);

    // ---- Phase 9: an Earn deposit deferred by the pre-flight sync keeps its request ----
    // Its bytes carry the mandate-binding attachment and nothing on the row can rebuild it.
    networkUp = false;
    const earnBytes = new Uint8Array([9, 9]);
    txStore.push({
      id: 'tx-9',
      type: 'earn-deposit',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Depositing',
      extraInputs: { recallBlocks: 10, epochStatus: 'pending' },
      requestBytes: earnBytes
    });

    const result9 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result9).toBe(false);
    const tx9 = txStore.find((t: any) => t.id === 'tx-9');
    expect(tx9.status).toBe(ITransactionStatus.Queued);
    expect(tx9.stage).toBe('syncing');
    expect(tx9.requestBytes).toBe(earnBytes);

    // ---- Phase 10: a pre-flight sync on a terminated client is deferred like any other ----
    // The SDK refused the call or stopped the worker running it, so unlike an eviction or an abort
    // nothing of it runs on, and at 'syncing' nothing was built.
    networkUp = true;
    mockSyncState.mockRejectedValueOnce(new Error('WebClient terminated'));
    const terminatedRequeueStartedAt = Math.floor(Date.now() / 1000);
    txStore.push({
      id: 'tx-10',
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Sending',
      requestBytes: undefined
    });

    const result10 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result10).toBe(false);
    const tx10 = txStore.find(t => t.id === 'tx-10');
    const terminatedRequeueFinishedAt = Math.floor(Date.now() / 1000);
    expect(tx10.status).toBe(ITransactionStatus.Queued);
    expect(tx10.stage).toBe('syncing');
    expect(tx10.nextEligibleAt).toBeGreaterThanOrEqual(terminatedRequeueStartedAt + 30);
    expect(tx10.nextEligibleAt).toBeLessThanOrEqual(terminatedRequeueFinishedAt + 30);
    expect(tx10.mayHaveSubmitted).toBeFalsy();

    // ---- Phase 11: past the flip, a terminated client is a kill ----
    mockNewTransaction.mockRejectedValueOnce(new Error('send failed', { cause: new Error('Client terminated') }));
    txStore.push({
      id: 'tx-11',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Date.now(),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([11])
    });

    const result11 = await generateTransactionsLoop(signCallback, false, guardianProvider);

    expect(result11).toBe(false);
    const tx11 = txStore.find(t => t.id === 'tx-11');
    expect(tx11.status).toBe(ITransactionStatus.Failed);
    expect(tx11.nextEligibleAt).toBeUndefined();
    expect(tx11.error).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);

    // ---- Phases 12-15: a kill that may still be running is never deferred, wrapped or mixed ----
    // A terminated client next to an eviction is still an eviction, and next to an indefinite outcome
    // the submit was reached, so only a chain whose one kill is a terminated client is deferred.
    const indefiniteOutcome =
      `submission of transaction 0x${'ab'.repeat(32)} came back without a definite outcome, ` +
      'so the node may or may not have accepted it; nothing was recorded locally';
    const neverDeferred: Array<[string, Error]> = [
      ['tx-12', new Error('sync failed', { cause: new WasmClientPoisonedError('watchdog') })],
      ['tx-13', new Error('WebClient terminated', { cause: new WasmClientPoisonedError('watchdog') })],
      ['tx-14', new WasmClientPoisonedError('realm-error', new Error('WebClient terminated'))],
      ['tx-15', new Error(indefiniteOutcome, { cause: new Error('Client terminated') })]
    ];
    for (const [id, syncError] of neverDeferred) {
      mockSyncState.mockRejectedValueOnce(syncError);
      txStore.push({
        id,
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.Queued,
        initiatedAt: Date.now(),
        displayIcon: 'DEFAULT',
        displayMessage: 'Sending',
        requestBytes: undefined
      });

      expect(await generateTransactionsLoop(signCallback, false, guardianProvider)).toBe(false);
      const row = txStore.find(t => t.id === id);
      expect({ id, status: row.status }).toEqual({ id, status: ITransactionStatus.Failed });
      expect(row.nextEligibleAt).toBeUndefined();
    }
  });
});

// Note: The completeCustomTransaction test below uses jest.isolateModules
// which conflicts with module-level mocks. It's kept as a separate isolated test.
describe('completeCustomTransaction (isolated)', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('marks transaction completed even when output notes are non-private', async () => {
    const dbTx: any = { id: 'tx-1', status: 0 };
    const modify = jest.fn(async (fn: (tx: any) => void) => fn(dbTx));

    jest.doMock('lib/miden/repo', () => ({
      transactions: {
        where: jest.fn(() => ({
          first: jest.fn(async () => dbTx),
          modify
        }))
      }
    }));

    jest.doMock('../helpers', () => ({
      ...jest.requireActual('../helpers'),
      toNoteTypeString: jest.fn(() => 'public')
    }));

    jest.doMock('../activity/helpers', () => ({
      interpretTransactionResult: jest.fn((tx: any) => ({ ...tx }))
    }));

    jest.doMock('../activity/notes', () => ({
      importAllNotes: jest.fn(),
      queueNoteImport: jest.fn()
    }));

    jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
      InputNoteState: {
        ConsumedAuthenticatedLocal: 'ConsumedAuthenticatedLocal',
        ConsumedUnauthenticatedLocal: 'ConsumedUnauthenticatedLocal',
        ConsumedExternal: 'ConsumedExternal',
        Invalid: 'Invalid',
        Committed: 'Committed',
        Expected: 'Expected',
        Unverified: 'Unverified'
      }
    }));

    jest.doMock('../sdk/miden-client', () => ({
      getMidenClient: jest.fn()
    }));

    jest.doMock('lib/platform', () => ({
      isMobile: jest.fn(() => false),
      isExtension: jest.fn(() => false)
    }));

    let ITransactionStatus: any;
    let completeCustomTransaction: any;

    jest.isolateModules(() => {
      ({ ITransactionStatus } = require('../db/types'));
      ({ completeCustomTransaction } = require('./index'));
    });

    const nonPrivateNote = {
      metadata: () => ({ noteType: () => ({}) })
    };

    const result: any = {
      executedTransaction: () => ({
        outputNotes: () => ({
          notes: () => [nonPrivateNote]
        })
      })
    };

    const tx: any = { id: 'tx-1' };

    await completeCustomTransaction(tx, result);

    expect(modify).toHaveBeenCalledTimes(1);
    expect(dbTx.status).toBe(ITransactionStatus.Completed);
    expect(dbTx.completedAt).toEqual(expect.any(Number));
  });
});
