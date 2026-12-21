import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';

import { paybackVerificationOf, retrySwapPaybackVerification } from './payback-claim';

// The Retry's row write: the test sets the row it runs on.
let current: ITransaction | undefined;
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: () => ({
      modify: async (fn: (row: ITransaction) => unknown) => {
        if (current) fn(current);
        return current ? 1 : 0;
      }
    })
  }
}));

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

  it('shows the payout search of a restored private order after a search that did not finish', () => {
    const state = { importedNoteIds: [], attempts: 1, nextAttemptAtMs: 0 };
    expect(paybackVerificationOf(row({ recoveredPaybacks: state }, RESTORED))).toEqual({
      kind: 'restore',
      exhausted: false
    });
    expect(paybackVerificationOf(row({ recoveredPaybacks: { ...state, exhaustedAtMs: 1 } }, RESTORED))).toEqual({
      kind: 'restore',
      exhausted: true
    });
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
  afterEach(() => {
    current = undefined;
  });

  it('starts the verification again with a new count of attempts', async () => {
    current = row({ paybackVerification: { attempts: 10, nextAttemptAtMs: 9, noteIds: ['0xa'], exhaustedAtMs: 9 } });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.paybackVerification).toEqual({ noteIds: ['0xa'], attempts: 0, nextAttemptAtMs: 0 });
  });

  it('starts the search of a restored order again and keeps the imported payouts', async () => {
    current = row(
      { recoveredPaybacks: { importedNoteIds: ['0xa'], attempts: 20, nextAttemptAtMs: 9, exhaustedAtMs: 9 } },
      RESTORED
    );
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.recoveredPaybacks).toEqual({
      importedNoteIds: ['0xa'],
      attempts: 0,
      nextAttemptAtMs: 0
    });
  });

  it('does nothing for a row with nothing to retry', async () => {
    current = row({});
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row({}, RESTORED);
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
  });
});
