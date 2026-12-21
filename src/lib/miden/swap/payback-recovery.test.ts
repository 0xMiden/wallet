import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';

import { paybackVerificationOf, retrySwapPaybackVerification } from './payback-claim';
import { grantManualSyncProbe } from '../front/sync-fuse';

jest.mock('../front/sync-fuse', () => ({
  grantManualSyncProbe: jest.fn()
}));

// The Retry's row write: the test sets the row it runs on.
let current: ITransaction | undefined;
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: () => ({
      modify: async (fn: (row: ITransaction) => unknown) => {
        if (!current) return 0;
        const result = fn(current);
        return result === false ? 0 : 1;
      }
    })
  }
}));

const grantProbe = jest.mocked(grantManualSyncProbe);

const row = (
  extraInputs: Record<string, unknown>,
  overrides: Omit<Partial<ITransaction>, 'displayIcon'> = {}
): ITransaction => ({
  id: 'swap-1',
  type: 'swap',
  status: ITransactionStatus.Completed,
  accountId: 'acct',
  initiatedAt: 100,
  displayIcon: 'SWAP',
  ...overrides,
  extraInputs: { orderId: '7', ...extraInputs }
});

const RESTORED = { restoredFromBackup: true };

describe('paybackVerificationOf', () => {
  it('shows the verification of a stored payout note on a row this install made', () => {
    const state = { attempts: 2, nextAttemptAtMs: 0, noteIds: ['0xa'] };
    expect(paybackVerificationOf(row({ paybackVerification: state }))).toEqual({ kind: 'verify', exhausted: false });
    expect(paybackVerificationOf(row({ paybackVerification: { ...state, exhaustedAtMs: 1 } }))).toEqual({
      kind: 'verify',
      exhausted: true
    });
  });

  it('shows the payout search of a restored private order after a partial or failed search', () => {
    const state = { importedNoteIds: [], attempts: 1, nextAttemptAtMs: 0, lastOutcome: 'partial' as const };
    expect(paybackVerificationOf(row({ recoveredPaybacks: state }, RESTORED))).toEqual({
      kind: 'restore',
      exhausted: false
    });
    expect(
      paybackVerificationOf(row({ recoveredPaybacks: { ...state, lastOutcome: 'failed', exhaustedAtMs: 1 } }, RESTORED))
    ).toEqual({
      kind: 'restore',
      exhausted: true
    });
  });

  it('shows nothing for an open or no-paybacks restored order', () => {
    expect(
      paybackVerificationOf(
        row(
          {
            recoveredPaybacks: {
              importedNoteIds: [],
              attempts: 20,
              nextAttemptAtMs: 0,
              exhaustedAtMs: 1,
              lastOutcome: 'open'
            }
          },
          RESTORED
        )
      )
    ).toBeUndefined();
    expect(
      paybackVerificationOf(
        row(
          {
            recoveredPaybacks: {
              importedNoteIds: [],
              attempts: 20,
              nextAttemptAtMs: 0,
              exhaustedAtMs: 1,
              lastOutcome: 'no-paybacks'
            }
          },
          RESTORED
        )
      )
    ).toBeUndefined();
  });

  it('shows nothing for a restored order before its first search or after a finished one', () => {
    expect(paybackVerificationOf(row({}, RESTORED))).toBeUndefined();
    expect(
      paybackVerificationOf(
        row({ recoveredPaybacks: { importedNoteIds: [], attempts: 0, nextAttemptAtMs: 0 } }, RESTORED)
      )
    ).toBeUndefined();
    expect(
      paybackVerificationOf(
        row(
          { recoveredPaybacks: { importedNoteIds: ['0xa'], attempts: 3, nextAttemptAtMs: 0, finishedAtMs: 1 } },
          RESTORED
        )
      )
    ).toBeUndefined();
  });

  it('never shows a restored row the verification, which runs only for the orders of this install', () => {
    const state = { attempts: 2, nextAttemptAtMs: 0, noteIds: ['0xa'], exhaustedAtMs: 1 };
    expect(paybackVerificationOf(row({ paybackVerification: state }, RESTORED))).toBeUndefined();
  });

  it('shows nothing for a row that is not a completed swap', () => {
    const state = { attempts: 2, nextAttemptAtMs: 0, noteIds: ['0xa'] };
    expect(paybackVerificationOf(undefined)).toBeUndefined();
    expect(
      paybackVerificationOf(row({ paybackVerification: state }, { status: ITransactionStatus.Failed }))
    ).toBeUndefined();
    expect(paybackVerificationOf(row({ paybackVerification: state }, { type: 'send' }))).toBeUndefined();
  });
});

describe('retrySwapPaybackVerification', () => {
  beforeEach(() => grantProbe.mockReset());
  afterEach(() => {
    current = undefined;
  });

  it('starts the verification again with a new count of attempts and grants a manual probe', async () => {
    current = row({ paybackVerification: { attempts: 10, nextAttemptAtMs: 9, noteIds: ['0xa'], exhaustedAtMs: 9 } });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.paybackVerification).toEqual({ noteIds: ['0xa'], attempts: 0, nextAttemptAtMs: 0 });
    expect(grantProbe).toHaveBeenCalledWith('swap-note-verify');
  });

  it('starts the search of a restored order again, clears cursor/outcome, keeps imported payouts, and grants a probe', async () => {
    current = row(
      {
        recoveredPaybacks: {
          importedNoteIds: ['0xa'],
          importedAmounts: { '0xa': '200' },
          scannedThroughBlock: 140,
          lastOutcome: 'failed',
          attempts: 20,
          nextAttemptAtMs: 9,
          exhaustedAtMs: 9
        }
      },
      RESTORED
    );
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.recoveredPaybacks).toEqual({
      importedNoteIds: ['0xa'],
      importedAmounts: { '0xa': '200' },
      attempts: 0,
      nextAttemptAtMs: 0
    });
    expect(grantProbe).toHaveBeenCalledWith('swap-payback-recover');
  });

  it('refuses rows that are not completed or not exhausted', async () => {
    current = row({ paybackVerification: { attempts: 2, nextAttemptAtMs: 9, noteIds: ['0xa'] } });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row(
      { paybackVerification: { attempts: 10, nextAttemptAtMs: 9, noteIds: ['0xa'], exhaustedAtMs: 9 } },
      { status: ITransactionStatus.Failed }
    );
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    expect(grantProbe).not.toHaveBeenCalled();
  });

  it('does nothing for a row with nothing to retry', async () => {
    current = row({});
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row({}, RESTORED);
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    expect(grantProbe).not.toHaveBeenCalled();
  });
});
