import type { SwapOrder } from './classification';
import {
  __resetSwapNoteVerificationForTests,
  nextPaybackVerification,
  SWAP_NOTE_VERIFY_BACKOFF_BASE_MS,
  SWAP_NOTE_VERIFY_BACKOFF_MAX_MS,
  SWAP_NOTE_VERIFY_MAX_ATTEMPTS,
  SWAP_NOTE_VERIFY_NOTES_PER_PASS,
  SWAP_NOTE_VERIFY_PASS_INTERVAL_MS,
  verifyStuckSwapNotes
} from './unverified-swap-notes';
import { midenClientProxy } from '../back/miden-client-proxy';
import type { ISwapPaybackVerification } from '../db/types';
import { __resetSyncFuseStateForTests } from '../front/sync-fuse';
import type { SwapNoteVerification } from '../sdk/miden-client-interface';

jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { verifyUnverifiedSwapNotes: jest.fn() }
}));

jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: <T>(fn: (hold: object) => Promise<T>) => fn({})
}));

// The row writes: a record of what each pass wrote, keyed by row id.
const written = new Map<string, ISwapPaybackVerification | undefined>();
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: ({ id }: { id: string }) => ({
      modify: async (
        fn: (tx: { type: string; extraInputs: { paybackVerification?: ISwapPaybackVerification } }) => unknown
      ) => {
        const tx: { type: string; extraInputs: { paybackVerification?: ISwapPaybackVerification } } = {
          type: 'swap',
          extraInputs: {}
        };
        fn(tx);
        written.set(id, tx.extraInputs.paybackVerification);
      }
    })
  }
}));

const verify = jest.mocked(midenClientProxy.verifyUnverifiedSwapNotes);

const order = (
  id: string,
  orderId: bigint,
  paybackVerification?: ISwapPaybackVerification
): Pick<SwapOrder, 'id' | 'extraInputs'> => ({
  id,
  extraInputs: {
    orderId,
    requestedAmount: 1n,
    requestedFaucetId: 'faucet',
    ...(paybackVerification ? { paybackVerification } : {})
  }
});

const result = (noteId: string, orderId: string, verified: boolean): SwapNoteVerification => ({
  noteId,
  orderId,
  verified,
  ...(verified ? {} : { error: 'header unavailable' })
});

describe('nextPaybackVerification', () => {
  it('clears the state when every note verified', () => {
    expect(nextPaybackVerification(undefined, [result('0xa', '7', true)], 0)).toBeUndefined();
  });

  it('counts a failure and waits the base backoff', () => {
    expect(nextPaybackVerification(undefined, [result('0xa', '7', false)], 1_000)).toEqual({
      attempts: 1,
      nextAttemptAtMs: 1_000 + SWAP_NOTE_VERIFY_BACKOFF_BASE_MS,
      noteIds: ['0xa'],
      lastError: 'header unavailable'
    });
  });

  it('doubles the backoff up to its cap and stops at the last attempt', () => {
    const previous: ISwapPaybackVerification = {
      attempts: SWAP_NOTE_VERIFY_MAX_ATTEMPTS - 1,
      nextAttemptAtMs: 0,
      noteIds: ['0xa']
    };
    const next = nextPaybackVerification(previous, [result('0xa', '7', false)], 5);
    expect(next?.attempts).toBe(SWAP_NOTE_VERIFY_MAX_ATTEMPTS);
    expect(next?.nextAttemptAtMs).toBe(5 + SWAP_NOTE_VERIFY_BACKOFF_MAX_MS);
    expect(next?.exhaustedAtMs).toBe(5);
  });
});

describe('verifyStuckSwapNotes', () => {
  beforeEach(() => {
    __resetSwapNoteVerificationForTests();
    __resetSyncFuseStateForTests();
    verify.mockReset();
    written.clear();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('asks for the notes of every eligible order, at most the per-pass limit', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([order('a', 7n), order('b', 9n)], 0);
    expect(verify).toHaveBeenCalledWith(['7', '9'], SWAP_NOTE_VERIFY_NOTES_PER_PASS, expect.anything());
  });

  it('leaves out an order that waits for its backoff or whose automatic retry stopped', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes(
      [
        order('a', 7n, { attempts: 1, nextAttemptAtMs: 100, noteIds: ['0xa'] }),
        order('b', 9n, { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 0, noteIds: ['0xb'] }),
        order('c', 11n)
      ],
      50
    );
    expect(verify).toHaveBeenCalledWith(['11'], SWAP_NOTE_VERIFY_NOTES_PER_PASS, expect.anything());
  });

  it('does nothing when no order is eligible', async () => {
    await verifyStuckSwapNotes(
      [order('b', 9n, { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 0, noteIds: [] })],
      0
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it('throttles passes to the pass interval', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([order('a', 7n)], 0);
    await verifyStuckSwapNotes([order('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS - 1);
    expect(verify).toHaveBeenCalledTimes(1);
    await verifyStuckSwapNotes([order('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('writes a failure on the order it belongs to and leaves an order with no stuck note untouched', async () => {
    verify.mockResolvedValue([result('0xa', '7', false)]);
    await verifyStuckSwapNotes([order('a', 7n), order('b', 9n)], 0);
    expect(written.get('a')?.attempts).toBe(1);
    expect(written.has('b')).toBe(false);
  });

  it('clears the state of an order whose notes no longer wait', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([order('a', 7n, { attempts: 2, nextAttemptAtMs: 0, noteIds: ['0xa'] })], 0);
    expect(written.has('a')).toBe(true);
    expect(written.get('a')).toBeUndefined();
  });

  it('keeps the state when the listing was cut at the per-pass limit', async () => {
    verify.mockResolvedValue(
      Array.from({ length: SWAP_NOTE_VERIFY_NOTES_PER_PASS }, (_, index) => result(`0x${index}`, '9', true))
    );
    await verifyStuckSwapNotes(
      [order('a', 7n, { attempts: 2, nextAttemptAtMs: 0, noteIds: ['0xa'] }), order('b', 9n)],
      0
    );
    expect(written.has('a')).toBe(false);
  });

  it('never rejects when the pass fails', async () => {
    verify.mockRejectedValueOnce(new Error('node down'));
    await expect(verifyStuckSwapNotes([order('a', 7n)], 0)).resolves.toBeUndefined();
  });
});
