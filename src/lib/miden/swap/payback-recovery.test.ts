import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';

import { paybackVerificationOf, retrySwapPaybackVerification } from './payback-claim';
import { grantManualSyncProbe } from '../front/sync-fuse';

const mockAllowImmediateRecovered = jest.fn();
const mockAllowImmediateVerify = jest.fn();

jest.mock('./recovered-private-paybacks', () => ({
  allowImmediateRecoveredPaybackPass: (txId?: string, accountId?: string) =>
    mockAllowImmediateRecovered(txId, accountId)
}));
jest.mock('./unverified-swap-notes', () => ({
  allowImmediateSwapNoteVerify: (txId?: string) => mockAllowImmediateVerify(txId)
}));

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

const ORDER_NOTE = new Uint8Array([1, 2, 3]);

const RESTORED = { restoredFromBackup: true };
const WITH_ORDER_BYTES = { orderNoteBytes: new Uint8Array([1]) };

describe('paybackVerificationOf', () => {
  it('shows the verification of a stored payout note on a row this install made', () => {
    const state = { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 0 } } };
    expect(paybackVerificationOf(row({ paybackVerification: state }))).toEqual({ kind: 'verify', exhausted: false });
    expect(
      paybackVerificationOf(
        row({ paybackVerification: { failedNotes: { '0xa': { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 1 } } } })
      )
    ).toEqual({
      kind: 'verify',
      exhausted: true
    });
  });

  it('shows nothing when failedNotes is empty', () => {
    expect(paybackVerificationOf(row({ paybackVerification: { failedNotes: {} } }))).toBeUndefined();
  });

  it('shows the payout search of a restored private order after a partial or failed search', () => {
    const state = { importedAmounts: {}, attempts: 1, nextAttemptAtMs: 0, lastOutcome: 'partial' as const };
    expect(paybackVerificationOf(row({ ...WITH_ORDER_BYTES, recoveredPaybacks: state }, RESTORED))).toEqual({
      kind: 'restore',
      exhausted: false
    });
    expect(
      paybackVerificationOf(
        row({ ...WITH_ORDER_BYTES, recoveredPaybacks: { ...state, lastOutcome: 'failed', exhaustedAtMs: 1 } }, RESTORED)
      )
    ).toEqual({
      kind: 'restore',
      exhausted: true
    });
    expect(
      paybackVerificationOf(row({ ...WITH_ORDER_BYTES, recoveredPaybacks: { ...state, attempts: 0 } }, RESTORED))
    ).toEqual({
      kind: 'restore',
      exhausted: false
    });
  });

  it('shows nothing for Guardian-recovered or note-less restored rows', () => {
    const state = {
      importedAmounts: {},
      attempts: 20,
      nextAttemptAtMs: 0,
      lastOutcome: 'failed' as const,
      exhaustedAtMs: 1
    };
    expect(
      paybackVerificationOf(row({ ...WITH_ORDER_BYTES, recoveredPaybacks: state }, { ...RESTORED, recovered: true }))
    ).toBeUndefined();
    expect(paybackVerificationOf(row({ recoveredPaybacks: state }, RESTORED))).toBeUndefined();
    expect(
      paybackVerificationOf(row({ orderNoteBytes: new Uint8Array(), recoveredPaybacks: state }, RESTORED))
    ).toBeUndefined();
  });

  it('shows nothing for an open or no-paybacks restored order', () => {
    expect(
      paybackVerificationOf(
        row(
          {
            recoveredPaybacks: {
              importedAmounts: {},
              attempts: 20,
              nextAttemptAtMs: 0,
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
              importedAmounts: {},
              attempts: 20,
              nextAttemptAtMs: 0,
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
        row({ recoveredPaybacks: { importedAmounts: {}, attempts: 0, nextAttemptAtMs: 0 } }, RESTORED)
      )
    ).toBeUndefined();
    expect(
      paybackVerificationOf(
        row(
          { recoveredPaybacks: { importedAmounts: { '0xa': '10' }, attempts: 3, nextAttemptAtMs: 0, finishedAtMs: 1 } },
          RESTORED
        )
      )
    ).toBeUndefined();
  });

  it('shows the payout search of an own order the SDK does not track, once a search saw it filled', () => {
    const state = { importedAmounts: {}, lastOutcome: 'no-paybacks', attempts: 1, nextAttemptAtMs: 0 };
    const own = (recoveredPaybacks: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      row({ orderNoteBytes: ORDER_NOTE, recoveredPaybacks, ...extra });
    expect(paybackVerificationOf(own({ ...state, filled: true }))).toEqual({ kind: 'search', exhausted: false });
    expect(paybackVerificationOf(own({ ...state, filled: true, lastOutcome: 'failed', exhaustedAtMs: 1 }))).toEqual({
      kind: 'search',
      exhausted: true
    });
    // Not seen filled, open, finished, settled since, or without the order note bytes: no notice.
    expect(paybackVerificationOf(own(state))).toBeUndefined();
    expect(paybackVerificationOf(own({ ...state, filled: true, lastOutcome: 'open' }))).toBeUndefined();
    expect(paybackVerificationOf(own({ ...state, filled: true, finishedAtMs: 1 }))).toBeUndefined();
    expect(paybackVerificationOf(own({ ...state, filled: true }, { settledAt: 1 }))).toBeUndefined();
    expect(paybackVerificationOf(row({ recoveredPaybacks: { ...state, filled: true } }))).toBeUndefined();
  });

  it('shows an own row the verification before its payout search', () => {
    expect(
      paybackVerificationOf(
        row({
          paybackVerification: { failedNotes: { '0xa': { attempts: 1, nextAttemptAtMs: 0 } } },
          recoveredPaybacks: {
            importedAmounts: {},
            filled: true,
            lastOutcome: 'failed',
            attempts: 1,
            nextAttemptAtMs: 0
          }
        })
      )
    ).toEqual({ kind: 'verify', exhausted: false });
  });

  it('never shows a restored row the verification, which runs only for the orders of this install', () => {
    const state = { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 0, exhaustedAtMs: 1 } } };
    expect(paybackVerificationOf(row({ paybackVerification: state }, RESTORED))).toBeUndefined();
  });

  it('shows nothing for a row that is not a completed swap', () => {
    const state = { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 0 } } };
    expect(paybackVerificationOf(undefined)).toBeUndefined();
    expect(
      paybackVerificationOf(row({ paybackVerification: state }, { status: ITransactionStatus.Failed }))
    ).toBeUndefined();
    expect(paybackVerificationOf(row({ paybackVerification: state }, { type: 'send' }))).toBeUndefined();
  });
});

describe('retrySwapPaybackVerification', () => {
  beforeEach(() => {
    grantProbe.mockReset();
    mockAllowImmediateRecovered.mockReset();
    mockAllowImmediateVerify.mockReset();
  });
  afterEach(() => {
    current = undefined;
  });

  it('starts the verification again for every failed note, grants a probe, and prioritizes the retried tx', async () => {
    current = row({
      paybackVerification: {
        failedNotes: {
          '0xa': { attempts: 10, nextAttemptAtMs: 9, exhaustedAtMs: 9, lastError: 'old' },
          '0xb': { attempts: 3, nextAttemptAtMs: 99 }
        }
      }
    });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.paybackVerification).toEqual({
      failedNotes: {
        '0xa': { attempts: 0, nextAttemptAtMs: 0 },
        '0xb': { attempts: 0, nextAttemptAtMs: 0 }
      }
    });
    expect(grantProbe).toHaveBeenCalledWith('swap-note-verify');
    expect(mockAllowImmediateVerify).toHaveBeenCalledWith('swap-1');
    expect(mockAllowImmediateRecovered).not.toHaveBeenCalled();
  });

  it('resets a restored order search, clears cursors, keeps searching state visible, and prioritizes the retried tx', async () => {
    current = row(
      {
        ...WITH_ORDER_BYTES,
        recoveredPaybacks: {
          importedAmounts: { '0xa': '200' },
          scannedThroughBlock: 140,
          scannedCursorNoteId: 'note-199',
          lastOutcome: 'partial',
          attempts: 20,
          nextAttemptAtMs: 9,
          exhaustedAtMs: 9
        }
      },
      RESTORED
    );
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.recoveredPaybacks).toEqual({
      importedAmounts: { '0xa': '200' },
      lastOutcome: 'partial',
      attempts: 0,
      nextAttemptAtMs: 0
    });
    expect(paybackVerificationOf(current)).toEqual({ kind: 'restore', exhausted: false });
    expect(grantProbe).toHaveBeenCalledWith('swap-payback-recover');
    expect(mockAllowImmediateRecovered).toHaveBeenCalledWith('swap-1', 'acct');
    expect(mockAllowImmediateVerify).not.toHaveBeenCalled();
  });

  it('refuses restored rows that are Guardian-recovered or lack orderNoteBytes', async () => {
    const exhausted = {
      importedAmounts: {},
      lastOutcome: 'failed',
      attempts: 20,
      nextAttemptAtMs: 9,
      exhaustedAtMs: 9
    };
    current = row({ ...WITH_ORDER_BYTES, recoveredPaybacks: exhausted }, { ...RESTORED, recovered: true });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row({ recoveredPaybacks: exhausted }, RESTORED);
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row({ orderNoteBytes: new Uint8Array(), recoveredPaybacks: exhausted }, RESTORED);
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    expect(grantProbe).not.toHaveBeenCalled();
    expect(mockAllowImmediateRecovered).not.toHaveBeenCalled();
  });

  it('refuses rows that are not completed or not exhausted', async () => {
    current = row({ paybackVerification: { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 9 } } } });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row(
      { paybackVerification: { failedNotes: { '0xa': { attempts: 10, nextAttemptAtMs: 9, exhaustedAtMs: 9 } } } },
      { status: ITransactionStatus.Failed }
    );
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    expect(grantProbe).not.toHaveBeenCalled();
    expect(mockAllowImmediateVerify).not.toHaveBeenCalled();
    expect(mockAllowImmediateRecovered).not.toHaveBeenCalled();
  });

  it('starts the payout search of an own order again and keeps what it knows', async () => {
    current = row({
      orderNoteBytes: ORDER_NOTE,
      recoveredPaybacks: {
        importedAmounts: { '0xa': '100' },
        filled: true,
        lastOutcome: 'partial',
        scannedThroughBlock: 40,
        attempts: 20,
        nextAttemptAtMs: 9,
        exhaustedAtMs: 9
      }
    });
    expect(await retrySwapPaybackVerification('swap-1')).toBe(true);
    expect(current.extraInputs.recoveredPaybacks).toEqual({
      importedAmounts: { '0xa': '100' },
      filled: true,
      lastOutcome: 'partial',
      attempts: 0,
      nextAttemptAtMs: 0
    });
    expect(grantProbe).toHaveBeenCalledWith('swap-payback-recover');
  });

  it('does nothing for a row with nothing to retry', async () => {
    current = row({});
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    current = row({}, RESTORED);
    expect(await retrySwapPaybackVerification('swap-1')).toBe(false);
    expect(grantProbe).not.toHaveBeenCalled();
  });
});
