import type { SwapOrder } from './classification';
import {
  __resetSwapNoteVerificationForTests,
  allowImmediateSwapNoteVerify,
  nextPaybackVerification,
  SWAP_NOTE_VERIFY_BACKOFF_BASE_MS,
  SWAP_NOTE_VERIFY_BACKOFF_MAX_MS,
  SWAP_NOTE_VERIFY_MAX_ATTEMPTS,
  SWAP_NOTE_VERIFY_NOTES_PER_PASS,
  SWAP_NOTE_VERIFY_PASS_BUDGET_MS,
  SWAP_NOTE_VERIFY_PASS_INTERVAL_MS,
  verifyStuckSwapNotes
} from './unverified-swap-notes';
import { midenClientProxy } from '../back/miden-client-proxy';
import type { ISwapPaybackVerification, ITransaction } from '../db/types';
import {
  __resetSyncFuseStateForTests,
  grantManualSyncProbe,
  isSyncFused,
  noteProbeFailure,
  syncFuseUntilMs
} from '../front/sync-fuse';
import type { SwapNoteVerification } from '../sdk/miden-client-interface';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from '../storage-health';
import { MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } from '../sync-backoff';

let mockRpcUrl = 'https://rpc-a.example';
let mockCacheScope = 'scope-a';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => mockRpcUrl
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: () => mockCacheScope
}));
jest.mock('./faucet-ids', () => ({
  normalizedFaucetId: (faucetId: string) => faucetId
}));

jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { verifyUnverifiedSwapNotes: jest.fn() }
}));

jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: <T>(fn: (hold: object) => Promise<T>) => fn({})
}));

interface MockRow {
  id: string;
  type: string;
  restoredFromBackup?: boolean;
  extraInputs: { paybackVerification?: ISwapPaybackVerification };
}

const rows = new Map<string, MockRow>();
const written = new Map<string, ISwapPaybackVerification | undefined>();
let modifyError: Error | null = null;
let modifyCalls = 0;

jest.mock('lib/miden/repo', () => ({
  transactions: {
    bulkGet: async (ids: string[]) => ids.map(id => rows.get(id)),
    where: ({ id }: { id: string }) => ({
      modify: async (fn: (tx: MockRow) => unknown) => {
        modifyCalls += 1;
        if (modifyError) throw modifyError;
        const row = rows.get(id);
        if (!row) return 0;
        const result = fn(row);
        if (result === false) return 0;
        written.set(id, row.extraInputs.paybackVerification);
        return 1;
      }
    })
  }
}));

const verify = jest.mocked(midenClientProxy.verifyUnverifiedSwapNotes);

const seedOrder = (
  id: string,
  orderId: bigint,
  paybackVerification?: ISwapPaybackVerification,
  extra?: { restoredFromBackup?: boolean; requestedFaucetId?: string }
): Pick<SwapOrder, 'id' | 'extraInputs'> & Partial<Pick<ITransaction, 'restoredFromBackup'>> => {
  const row: MockRow = {
    id,
    type: 'swap',
    restoredFromBackup: extra?.restoredFromBackup,
    extraInputs: {
      ...(paybackVerification
        ? { paybackVerification: JSON.parse(JSON.stringify(paybackVerification)) as ISwapPaybackVerification }
        : {})
    }
  };
  rows.set(id, row);
  return {
    id,
    ...(extra?.restoredFromBackup !== undefined ? { restoredFromBackup: extra.restoredFromBackup } : {}),
    extraInputs: {
      orderId,
      requestedAmount: 1n,
      requestedFaucetId: extra?.requestedFaucetId ?? 'faucet',
      ...(paybackVerification ? { paybackVerification } : {})
    }
  };
};

const result = (noteId: string, orderId: string, verified: boolean): SwapNoteVerification => ({
  noteId,
  orderId,
  verified,
  ...(verified ? {} : { error: 'header unavailable' })
});

const watchdogError = (): WasmClientPoisonedError => new WasmClientPoisonedError('watchdog', new Error('evicted'));

describe('nextPaybackVerification', () => {
  it('clears the state when every note verified', () => {
    expect(nextPaybackVerification(undefined, [result('0xa', '7', true)], 0)).toBeUndefined();
  });

  it('counts a failure and waits the base backoff', () => {
    expect(nextPaybackVerification(undefined, [result('0xa', '7', false)], 1_000)).toEqual({
      failedNotes: {
        '0xa': {
          attempts: 1,
          nextAttemptAtMs: 1_000 + SWAP_NOTE_VERIFY_BACKOFF_BASE_MS,
          lastError: 'header unavailable'
        }
      }
    });
  });

  it('doubles the backoff up to its cap and stops at the last attempt', () => {
    const attempt2 = nextPaybackVerification(
      { failedNotes: { '0xa': { attempts: 1, nextAttemptAtMs: 0 } } },
      [result('0xa', '7', false)],
      10
    );
    expect(attempt2?.failedNotes['0xa']?.nextAttemptAtMs).toBe(10 + 2 * SWAP_NOTE_VERIFY_BACKOFF_BASE_MS);

    const attempt3 = nextPaybackVerification(attempt2, [result('0xa', '7', false)], 20);
    expect(attempt3?.failedNotes['0xa']?.nextAttemptAtMs).toBe(20 + 4 * SWAP_NOTE_VERIFY_BACKOFF_BASE_MS);

    const previous: ISwapPaybackVerification = {
      failedNotes: {
        '0xa': { attempts: SWAP_NOTE_VERIFY_MAX_ATTEMPTS - 1, nextAttemptAtMs: 0 }
      }
    };
    const next = nextPaybackVerification(previous, [result('0xa', '7', false)], 5);
    expect(next).toEqual({
      failedNotes: {
        '0xa': {
          attempts: SWAP_NOTE_VERIFY_MAX_ATTEMPTS,
          nextAttemptAtMs: 5 + SWAP_NOTE_VERIFY_BACKOFF_MAX_MS,
          exhaustedAtMs: 5,
          lastError: 'header unavailable'
        }
      }
    });
  });

  it('keeps state when listing is truncated even if seen notes verified', () => {
    const previous: ISwapPaybackVerification = {
      failedNotes: {
        '0xa': { attempts: 2, nextAttemptAtMs: 0, lastError: 'header unavailable' },
        '0xb': { attempts: 2, nextAttemptAtMs: 0, lastError: 'header unavailable' }
      }
    };
    const next = nextPaybackVerification(previous, [result('0xa', '7', true)], 10, false);
    expect(next).toEqual({
      failedNotes: {
        '0xb': { attempts: 2, nextAttemptAtMs: 0, lastError: 'header unavailable' }
      }
    });
  });

  it('never drops notes in skippedNoteIds even when completedAtMs passes nextAttemptAtMs', () => {
    const previous: ISwapPaybackVerification = {
      failedNotes: {
        '0xa': { attempts: 9, nextAttemptAtMs: 5_000, lastError: 'header unavailable' }
      }
    };
    expect(nextPaybackVerification(previous, [], 6_000, true, new Set(['0xa']))).toEqual(previous);
    expect(nextPaybackVerification(previous, [result('0xb', '7', false)], 6_000, true, new Set(['0xa']))).toEqual({
      failedNotes: {
        '0xa': { attempts: 9, nextAttemptAtMs: 5_000, lastError: 'header unavailable' },
        '0xb': {
          attempts: 1,
          nextAttemptAtMs: 6_000 + SWAP_NOTE_VERIFY_BACKOFF_BASE_MS,
          lastError: 'header unavailable'
        }
      }
    });
  });
});

describe('verifyStuckSwapNotes', () => {
  beforeEach(() => {
    __resetSwapNoteVerificationForTests();
    __resetSyncFuseStateForTests();
    verify.mockReset();
    rows.clear();
    written.clear();
    modifyError = null;
    modifyCalls = 0;
    mockRpcUrl = 'https://rpc-a.example';
    mockCacheScope = 'scope-a';
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('asks for the notes of every eligible order one note per hold', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n), seedOrder('b', 9n)], 0);
    expect(verify).toHaveBeenCalledWith(['7', '9'], 1, expect.anything(), [], {
      '7': ['faucet'],
      '9': ['faucet']
    });
  });

  it('skips backed-off and exhausted note ids while keeping orders eligible for newer fills', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes(
      [
        seedOrder('a', 7n, { failedNotes: { '0xa': { attempts: 1, nextAttemptAtMs: 100 } } }),
        seedOrder('b', 9n, { failedNotes: { '0xb': { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 0 } } }),
        seedOrder('c', 11n)
      ],
      50
    );
    expect(verify).toHaveBeenCalledWith(['7', '9', '11'], 1, expect.anything(), ['0xa', '0xb'], {
      '7': ['faucet'],
      '9': ['faucet'],
      '11': ['faucet']
    });
    expect(modifyCalls).toBe(0);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('keeps a skipped note when wall time crosses its backoff deadline mid-pass', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(59_500);
    const state: ISwapPaybackVerification = {
      failedNotes: { '0xa': { attempts: 9, nextAttemptAtMs: 60_000, lastError: 'header unavailable' } }
    };
    const order = seedOrder('a', 7n, state);
    verify.mockImplementationOnce(async () => {
      jest.setSystemTime(61_500);
      return [];
    });

    await verifyStuckSwapNotes([order]);

    expect(written.size).toBe(0);
    expect(rows.get('a')?.extraInputs.paybackVerification).toEqual(state);
    expect(console.info).not.toHaveBeenCalled();
  });

  it('prunes a gone non-exhausted sibling note even when another note on the order is exhausted', async () => {
    const order = seedOrder('a', 7n, {
      failedNotes: {
        '0xa': { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 10, lastError: 'stuck' },
        '0xb': { attempts: 1, nextAttemptAtMs: 0, lastError: 'temp' }
      }
    });
    verify.mockResolvedValue([]);

    await verifyStuckSwapNotes([order], 50);

    expect(rows.get('a')?.extraInputs.paybackVerification).toEqual({
      failedNotes: {
        '0xa': { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 10, lastError: 'stuck' }
      }
    });
  });

  it('persists note 1 failure immediately even when note 2 throws and respects the intra-pass budget', async () => {
    verify.mockResolvedValueOnce([result('0xa', '7', false)]).mockRejectedValueOnce(new Error('deadline'));
    await verifyStuckSwapNotes([seedOrder('a', 7n), seedOrder('b', 9n)], 0);
    expect(rows.get('a')?.extraInputs.paybackVerification?.failedNotes['0xa']?.attempts).toBe(1);

    __resetSwapNoteVerificationForTests();
    jest.useFakeTimers();
    jest.setSystemTime(0);
    verify.mockImplementationOnce(async () => {
      await jest.advanceTimersByTimeAsync(SWAP_NOTE_VERIFY_PASS_BUDGET_MS + 1);
      return [result('0xc', '7', false)];
    });
    await verifyStuckSwapNotes([seedOrder('a', 7n)]);
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('prioritizes the retried order ahead of unrelated due orders on manual retry', async () => {
    verify
      .mockResolvedValueOnce([result('0xretried', '9', true)])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    allowImmediateSwapNoteVerify('b');
    await verifyStuckSwapNotes([seedOrder('a', 7n), seedOrder('b', 9n)], 0);
    expect(verify.mock.calls[0]?.[0]).toEqual(['9']);
    expect(verify.mock.calls[1]?.[0]).toEqual(['9']);
    expect(verify.mock.calls[2]?.[0]).toEqual(['7', '9']);
  });

  it('skips restored return orders', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n, undefined, { restoredFromBackup: true })], 0);
    expect(verify).not.toHaveBeenCalled();
  });

  it('throttles passes to the pass interval, resets on scope change, and honors manual retry bypass once', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 0);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS - 1);
    expect(verify).toHaveBeenCalledTimes(1);
    allowImmediateSwapNoteVerify();
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS - 1);
    expect(verify).toHaveBeenCalledTimes(2);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(verify).toHaveBeenCalledTimes(2);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 2 * SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(verify).toHaveBeenCalledTimes(3);
    mockCacheScope = 'scope-b';
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 2 * SWAP_NOTE_VERIFY_PASS_INTERVAL_MS + 1);
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it('writes a failure on the order it belongs to and leaves an order with no stuck note untouched', async () => {
    verify.mockResolvedValueOnce([result('0xa', '7', false)]).mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n), seedOrder('b', 9n)], 0);
    expect(written.get('a')?.failedNotes['0xa']?.attempts).toBe(1);
    expect(written.has('b')).toBe(false);
  });

  it('clears the state of an order whose notes no longer wait', async () => {
    verify.mockResolvedValue([]);
    await verifyStuckSwapNotes(
      [seedOrder('a', 7n, { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 0 } } })],
      0
    );
    expect(written.has('a')).toBe(true);
    expect(rows.get('a')?.extraInputs).not.toHaveProperty('paybackVerification');
  });

  it('skips Dexie write when a healthy order verifies on the first try', async () => {
    verify.mockResolvedValueOnce([result('0xa', '7', true)]).mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 0);
    expect(modifyCalls).toBe(0);
    expect(written.has('a')).toBe(false);
  });

  it('keeps the state when the listing was cut at the per-pass limit', async () => {
    for (let i = 0; i < SWAP_NOTE_VERIFY_NOTES_PER_PASS; i++) {
      verify.mockResolvedValueOnce([result(`0x${i}`, '9', true)]);
    }
    await verifyStuckSwapNotes(
      [seedOrder('a', 7n, { failedNotes: { '0xa': { attempts: 2, nextAttemptAtMs: 0 } } }), seedOrder('b', 9n)],
      0
    );
    expect(written.has('a')).toBe(false);
    expect(rows.get('a')?.extraInputs.paybackVerification?.failedNotes['0xa']?.attempts).toBe(2);
  });

  it('does not overwrite a concurrent manual retry reset', async () => {
    const preRead: ISwapPaybackVerification = {
      failedNotes: { '0xa': { attempts: 9, nextAttemptAtMs: 0 } }
    };
    const reset: ISwapPaybackVerification = {
      failedNotes: { '0xa': { attempts: 0, nextAttemptAtMs: 0 } }
    };
    const order = seedOrder('a', 7n, preRead);
    verify
      .mockImplementationOnce(async () => {
        rows.get('a')!.extraInputs.paybackVerification = reset;
        return [result('0xa', '7', false)];
      })
      .mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([order], 0);
    expect(rows.get('a')?.extraInputs.paybackVerification).toEqual(reset);
  });

  it('preserves real watchdog eviction evidence across Dexie write errors and empty listings', async () => {
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
      noteProbeFailure('swap-note-verify', watchdogError());
    }
    expect(isSyncFused('swap-note-verify')).toBe(false);

    verify.mockResolvedValueOnce([result('0xa', '7', false)]).mockResolvedValueOnce([]);
    modifyError = new Error('dexie disk full');
    await expect(verifyStuckSwapNotes([seedOrder('a', 7n)], 0)).resolves.toBeUndefined();
    expect(isSyncFused('swap-note-verify')).toBe(false);

    modifyError = null;
    verify.mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(isSyncFused('swap-note-verify')).toBe(false);

    // One more real watchdog eviction must still trip the fuse, proving neither step cleared prior evidence.
    noteProbeFailure('swap-note-verify', watchdogError());
    expect(isSyncFused('swap-note-verify')).toBe(true);
    expect(syncFuseUntilMs('swap-note-verify')).not.toBeNull();
  });

  it('re-arms a lit/expired fuse on non-empty all-failed verification results without clearing on empty results', async () => {
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
      noteProbeFailure('swap-note-verify', watchdogError());
    }
    expect(isSyncFused('swap-note-verify')).toBe(true);

    grantManualSyncProbe('swap-note-verify');
    expect(isSyncFused('swap-note-verify')).toBe(false);
    verify.mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 0);
    expect(syncFuseUntilMs('swap-note-verify')).not.toBeNull();

    verify.mockResolvedValueOnce([result('0xa', '7', false)]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(isSyncFused('swap-note-verify')).toBe(true);
  });

  it('releases passInFlight even if pre-lock input preparation throws', async () => {
    const malformed = { id: 'bad', extraInputs: { orderId: undefined, requestedAmount: 1n } } as unknown as Pick<
      SwapOrder,
      'id' | 'extraInputs'
    >;
    await expect(verifyStuckSwapNotes([malformed], 0)).resolves.toBeUndefined();
    verify.mockResolvedValueOnce([]);
    await verifyStuckSwapNotes([seedOrder('a', 7n)], SWAP_NOTE_VERIFY_PASS_INTERVAL_MS);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('re-reads pending manual retries from Dexie against a stale exhausted snapshot', async () => {
    const staleOrder = seedOrder('a', 7n, {
      failedNotes: { '0xa': { attempts: 10, nextAttemptAtMs: 0, exhaustedAtMs: 1 } }
    });
    // Simulate manual retry having cleared exhaustedAtMs in Dexie after swapOrderRows was read.
    rows.get('a')!.extraInputs.paybackVerification = {
      failedNotes: { '0xa': { attempts: 0, nextAttemptAtMs: 0 } }
    };
    allowImmediateSwapNoteVerify('a');
    verify.mockResolvedValueOnce([result('0xa', '7', true)]).mockResolvedValueOnce([]);

    await verifyStuckSwapNotes([staleOrder], 0);

    expect(verify.mock.calls[0]?.[3]).toEqual([]);
    expect(rows.get('a')?.extraInputs).not.toHaveProperty('paybackVerification');
  });

  it('preserves watchdog eviction evidence when verify throws WalletStorageUnavailableError', async () => {
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
      noteProbeFailure('swap-note-verify', watchdogError());
    }
    verify.mockRejectedValueOnce(new WalletStorageUnavailableError());
    await expect(verifyStuckSwapNotes([seedOrder('a', 7n)], 0)).resolves.toBeUndefined();
    expect(isSyncFused('swap-note-verify')).toBe(false);
    noteProbeFailure('swap-note-verify', watchdogError());
    expect(isSyncFused('swap-note-verify')).toBe(true);
  });

  it('skips writes when the endpoint changes mid-pass', async () => {
    verify.mockImplementationOnce(async () => {
      mockRpcUrl = 'https://rpc-b.example';
      return [result('0xa', '7', false)];
    });
    await verifyStuckSwapNotes([seedOrder('a', 7n)], 0);
    expect(written.has('a')).toBe(false);
  });

  it('never rejects when the pass fails', async () => {
    verify.mockRejectedValueOnce(new Error('node down'));
    await expect(verifyStuckSwapNotes([seedOrder('a', 7n)], 0)).resolves.toBeUndefined();
  });
});
