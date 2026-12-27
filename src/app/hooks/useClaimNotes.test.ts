/* eslint jest/expect-expect: ["warn", { "assertFunctionNames": ["expect", "expectSelected"] }] */
import { act, renderHook, waitFor } from '@testing-library/react';

import { __resetClaimChecksForTest, useClaimCheckInvalidNoteIds, useClaimNotes } from './useClaimNotes';

// --- Mocked collaborators -------------------------------------------------
// useClaimNotes fans out to the claimable-notes query, the failed-transaction
// store, and the node/client note-state lookup. We mock each so we can drive
// the re-run behaviour (#456) without the SDK or IndexedDB.

const mockGetFailedTransactions = jest.fn();
const mockGetUnconfirmedTransactions = jest.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
const mockGetInputNoteDetails = jest.fn();
const mockVerifyStuckTransactionsFromNode = jest.fn(async (): Promise<number> => 0);
const mockLockOptions: unknown[] = [];

jest.mock('lib/miden/activity', () => ({
  getFailedTransactions: (...args: unknown[]) => mockGetFailedTransactions(...args),
  getUnconfirmedTransactions: (...args: unknown[]) => mockGetUnconfirmedTransactions(...args),
  isFailedClaim: jest.requireActual('lib/miden/transaction/verdict-rules').isFailedClaim,
  verifyStuckTransactionsFromNode: () => mockVerifyStuckTransactionsFromNode()
}));

jest.mock('lib/miden/back/miden-client-proxy', () => ({
  midenClientProxy: {
    getInputNoteDetails: (...args: unknown[]) => mockGetInputNoteDetails(...args)
  }
}));

jest.mock('lib/miden/sdk/miden-client', () => ({
  withWasmClientLock: (fn: () => unknown, options?: unknown) => {
    mockLockOptions.push(options);
    return fn();
  }
}));

const mockUseAccount = jest.fn(() => ({ publicKey: 'mtst1account' }));
jest.mock('lib/miden/front', () => ({
  useAccount: () => mockUseAccount()
}));

const mockUseClaimableNotes = jest.fn();
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => mockUseClaimableNotes()
}));

jest.mock('lib/platform', () => ({
  isExtension: () => false,
  isMobile: () => false
}));

jest.mock('lib/settings/helpers', () => ({
  isDelegateProofEnabled: () => false
}));

jest.mock('lib/store', () => ({
  getIntercom: jest.fn()
}));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const note = (id: string, faucetId = 'f') => ({ id, isBeingClaimed: false, amount: '1', faucetId, metadata: {} });

// Status 3 is Failed: a claim is retriable only when it holds nothing (`isFailedClaim`), and this one carries no evidence.
const failedConsume = (...noteIds: string[]) => ({ type: 'consume', status: 3, noteIds });
const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
/** Every field a verdict reads, unjudged: a claim carrying it holds its notes. */
const checkable = {
  attemptId: 'a1',
  capturedAt: Math.floor(Date.now() / 1000),
  source: 'stage',
  transactionId: hex(1),
  initialCommitment: hex(2),
  finalCommitment: hex(3),
  initialNonce: '1',
  outputNoteIds: [],
  nullifiers: [hex(4)],
  refBlock: 10,
  refBlockCommitment: hex(5)
};

function setNotes(...ids: string[]) {
  mockUseClaimableNotes.mockReturnValue({
    data: ids.map(id => note(id)),
    mutate: jest.fn().mockResolvedValue([])
  });
}

/** A promise plus its resolver, for pausing an async check at a known point. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const realSetTimeout = setTimeout;
// Node reports unhandled rejections and late microtask commits to Jest only after a macrotask.
const flushUnhandled = () => new Promise<void>(resolve => realSetTimeout(resolve, 0));

describe('useClaimNotes failed-note check (#456)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFailedTransactions.mockResolvedValue([]);
    mockGetUnconfirmedTransactions.mockReset();
    mockGetUnconfirmedTransactions.mockResolvedValue([]);
    mockGetInputNoteDetails.mockResolvedValue([]);
    setNotes('a');
  });

  it('flags a note reported by getFailedTransactions as retriable (not invalid) on mount', async () => {
    mockGetFailedTransactions.mockResolvedValue([failedConsume('a')]);

    const { result } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(result.current.retriableNoteIds.has('a')).toBe(true));
    expect(result.current.invalidNoteIds.has('a')).toBe(false);
  });

  it('leaves the note of a held Failed claim not retriable, since a fresh claim of it is refused (#1081)', async () => {
    setNotes('a', 'b');
    mockGetFailedTransactions.mockResolvedValue([
      { type: 'consume', status: 3, noteIds: ['a'], submitEvidence: [checkable] },
      failedConsume('b')
    ]);

    const { result } = renderHook(() => useClaimNotes());

    // 'b' proves the check ran to its end, so the absence of 'a' is the hold, not a check still in flight.
    await waitFor(() => expect(result.current.retriableNoteIds.has('b')).toBe(true));
    expect(result.current.retriableNoteIds.has('a')).toBe(false);
  });

  it('flags the note of an Unconfirmed claim that holds nothing as retriable (#1081)', async () => {
    mockGetUnconfirmedTransactions.mockResolvedValue([
      { type: 'consume', status: 4, noteIds: ['a'], submitEvidence: [{ attemptId: 'x', capturedAt: 1, source: 'end' }] }
    ]);

    const { result } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(result.current.retriableNoteIds.has('a')).toBe(true));
  });

  it('flags a note the client reports as Invalid as invalid (not retriable), terminally', async () => {
    mockGetInputNoteDetails.mockResolvedValue([{ noteId: 'a', state: 'Invalid' }]);

    const { result } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(result.current.invalidNoteIds.has('a')).toBe(true));
    expect(result.current.retriableNoteIds.has('a')).toBe(false);
  });

  it('bounds the note-state read at the sync ceiling, like every other foreground read hold', async () => {
    mockLockOptions.length = 0;
    renderHook(() => useClaimNotes());

    await waitFor(() => expect(mockGetInputNoteDetails).toHaveBeenCalled());
    expect(mockLockOptions).toContainEqual({ label: 'claim-note-state-check', watchdogMs: 120_000 });
  });

  it('re-runs the check on signature change and REPLACES the set so a recovered note clears', async () => {
    // First check reports 'a' as failed; the second (after the list changes)
    // reports nothing — 'a' has recovered and must clear.
    mockGetFailedTransactions.mockResolvedValueOnce([failedConsume('a')]).mockResolvedValue([]);
    setNotes('a', 'b');

    const { result, rerender } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(result.current.retriableNoteIds.has('a')).toBe(true));
    expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1);

    // 'b' leaves the list -> claimable-id signature changes -> re-run.
    setNotes('a');
    rerender();

    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.retriableNoteIds.has('a')).toBe(false));
  });

  it('names the row each retriable note last failed on, so its card can follow that row (#2060)', async () => {
    setNotes('a', 'b');
    mockGetFailedTransactions.mockResolvedValue([
      { ...failedConsume('a'), id: 'tx-old' },
      { ...failedConsume('a', 'b'), id: 'tx-new' }
    ]);

    const { result } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-new'));
    expect(result.current.retriableTxIds.get('b')).toBe('tx-new');
  });

  describe('chooses the newest eligible claim row per note (#2069)', () => {
    const now = Math.floor(Date.now() / 1000);

    const failedRow = (id: string, noteIds: string[], initiatedAt: number, queuedSeq: number) => ({
      ...failedConsume(...noteIds),
      id,
      initiatedAt,
      queuedSeq
    });

    const unconfirmedRow = (id: string, noteIds: string[], initiatedAt: number, queuedSeq: number) => ({
      type: 'consume',
      status: 4,
      id,
      noteIds,
      initiatedAt,
      queuedSeq,
      submitEvidence: [{ attemptId: `${id}-attempt`, capturedAt: now, source: 'end' }]
    });

    async function expectSelected(
      noteIds: string[],
      failedRows: unknown[],
      unconfirmedRows: unknown[],
      expected: Array<[string, string]>
    ) {
      setNotes(...noteIds);
      mockGetFailedTransactions.mockResolvedValue(failedRows);
      mockGetUnconfirmedTransactions.mockResolvedValue(unconfirmedRows);

      const { result, unmount } = renderHook(() => useClaimNotes());
      await waitFor(() => {
        for (const [noteId, txId] of expected) {
          expect(result.current.retriableTxIds.get(noteId)).toBe(txId);
        }
      });
      unmount();
    }

    it('Older Unconfirmed loses, newer Unconfirmed still wins', async () => {
      await expectSelected(
        ['a'],
        [
          {
            ...failedRow('tx-failed', ['a'], 200, 1),
            neverCommittedAt: now,
            submitEvidence: [{ attemptId: 'kept', capturedAt: now - 60, source: 'end', candidateKept: true }]
          }
        ],
        [unconfirmedRow('tx-unconfirmed', ['a'], 100, 9)],
        [['a', 'tx-failed']]
      );

      await expectSelected(
        ['a'],
        [failedRow('tx-failed', ['a'], 100, 1)],
        [unconfirmedRow('tx-unconfirmed', ['a'], 200, 9)],
        [['a', 'tx-unconfirmed']]
      );
    });

    it('uses queuedSeq to order rows from the same second', async () => {
      await expectSelected(
        ['a'],
        [failedRow('tx-failed', ['a'], 100, 5)],
        [unconfirmedRow('tx-unconfirmed', ['a'], 100, 1)],
        [['a', 'tx-failed']]
      );

      await expectSelected(
        ['a'],
        [failedRow('tx-failed', ['a'], 100, 1)],
        [unconfirmedRow('tx-unconfirmed', ['a'], 100, 5)],
        [['a', 'tx-unconfirmed']]
      );
    });

    it('chooses the newest row independently for each note', async () => {
      await expectSelected(
        ['a', 'b'],
        [failedRow('tx-a', ['a'], 300, 1)],
        [unconfirmedRow('tx-ab', ['a', 'b'], 100, 1)],
        [
          ['a', 'tx-a'],
          ['b', 'tx-ab']
        ]
      );
    });

    it('filters ineligible rows before comparing timestamps', async () => {
      await expectSelected(
        ['a'],
        [failedRow('tx-failed', ['a'], 100, 1)],
        [
          {
            ...unconfirmedRow('tx-unconfirmed', ['a'], 300, 1),
            submitEvidence: [checkable]
          }
        ],
        [['a', 'tx-failed']]
      );
    });
  });

  it('checks again as soon as a claim stops holding its note, with no tab switch (#2060)', async () => {
    mockUseClaimableNotes.mockReturnValue({
      data: [{ ...note('a'), isBeingClaimed: true, claimingTxId: 'tx-held' }],
      mutate: jest.fn().mockResolvedValue([])
    });
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));

    mockGetFailedTransactions.mockResolvedValue([{ ...failedConsume('a'), id: 'tx-held' }]);
    setNotes('a');
    rerender();

    await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-held'));
    expect(result.current.retriableNoteIds.has('a')).toBe(true);
  });

  it('re-runs the check on window focus and picks up a newly-failed note', async () => {
    const { result } = renderHook(() => useClaimNotes());

    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));
    expect(result.current.retriableNoteIds.has('a')).toBe(false);

    // A consume fails while the page is backgrounded; on focus the check re-runs.
    mockGetFailedTransactions.mockResolvedValue([failedConsume('a')]);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(result.current.retriableNoteIds.has('a')).toBe(true));
    expect(mockGetFailedTransactions.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('shows the checking spinner on the first mount check but NOT on a focus re-run', async () => {
    // Pause the mount check at getFailedTransactions to observe the spinner.
    const mountGate = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(mountGate.promise);

    const { result } = renderHook(() => useClaimNotes());

    // Mount check is in flight -> spinner is on for the claimable notes.
    await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

    await act(async () => {
      mountGate.resolve([]);
    });
    await waitFor(() => expect(result.current.checkingNoteIds.size).toBe(0));

    // Focus re-run: pause it the same way and assert NO spinner this time.
    const focusGate = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(focusGate.promise);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    // The re-run is in flight (getFailedTransactions called again) yet no spinner.
    await waitFor(() => expect(mockGetFailedTransactions.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(result.current.checkingNoteIds.size).toBe(0);

    await act(async () => {
      focusGate.resolve([]);
    });
  });

  it('reports notes as fetching only while no list has loaded, not during a background refresh', async () => {
    mockUseClaimableNotes.mockReturnValue({ data: undefined, mutate: jest.fn(), isLoading: true, isValidating: true });
    const { result, rerender } = renderHook(() => useClaimNotes());
    expect(result.current.isFetchingNotes).toBe(true);

    mockUseClaimableNotes.mockReturnValue({
      data: [note('a')],
      mutate: jest.fn(),
      isLoading: false,
      isValidating: true
    });
    rerender();
    expect(result.current.isFetchingNotes).toBe(false);
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalled());
  });

  it('does not report fetching while the persisted list is on screen during the first live read', async () => {
    mockUseClaimableNotes.mockReturnValue({
      data: [{ ...note('a'), fromCache: true }],
      mutate: jest.fn(),
      isLoading: true,
      isValidating: true
    });
    const { result } = renderHook(() => useClaimNotes());
    expect(result.current.isFetchingNotes).toBe(false);
    await act(async () => {});
  });

  // The batch claimer that used to live here — Claim All and the per-asset group claim — went
  // with the "Pending notes" pages it belonged to. The one bulk action left is the Activity
  // Pending list's Accept All, covered by `useActivityClaims`.
});

describe('useClaimNotes publishes its invalid set per account', () => {
  const allInvalid = (request: { ids: string[] }) => request.ids.map(noteId => ({ noteId, state: 'Invalid' }));

  /** The published set for `account`, read the way the tab's unread hook reads it. */
  function readStore(account: string) {
    return renderHook(() => useClaimCheckInvalidNoteIds(account)).result;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset, not just cleared: a run a failing case never started would leave its queued gate
    // for the next case's first call.
    mockGetFailedTransactions.mockReset();
    mockGetUnconfirmedTransactions.mockReset();
    mockGetInputNoteDetails.mockReset();
    __resetClaimChecksForTest();
    mockUseAccount.mockReturnValue({ publicKey: 'A' });
    mockGetFailedTransactions.mockResolvedValue([]);
    mockGetUnconfirmedTransactions.mockResolvedValue([]);
    mockGetInputNoteDetails.mockResolvedValue([]);
    setNotes('a');
  });

  afterAll(() => {
    mockUseAccount.mockReturnValue({ publicKey: 'mtst1account' });
  });

  it('publishes a finished check under the account that started it', async () => {
    mockGetInputNoteDetails.mockImplementation(allInvalid);
    const storeA = readStore('A');
    const storeB = readStore('B');
    renderHook(() => useClaimNotes());

    await waitFor(() => expect([...storeA.current]).toEqual(['a']));
    expect(storeB.current.size).toBe(0);
  });

  it('keeps each account right when B resolves before A after a switch', async () => {
    const gateA = deferred<unknown[]>();
    const gateB = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
    mockGetInputNoteDetails.mockImplementation(allInvalid);
    const storeA = readStore('A');
    const storeB = readStore('B');
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));

    mockUseAccount.mockReturnValue({ publicKey: 'B' });
    setNotes('b');
    rerender();
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      gateB.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect([...storeB.current]).toEqual(['b']));
    expect([...result.current.invalidNoteIds]).toEqual(['b']);
    await act(async () => {
      gateA.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect([...storeA.current]).toEqual(['a']));
    expect([...storeB.current]).toEqual(['b']);
    expect([...result.current.invalidNoteIds]).toEqual(['b']);
  });

  it('does not let an older run of one account overwrite the newer set', async () => {
    const first = deferred<unknown[]>();
    const second = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    // Whichever run reaches the note-state read first (the newer one) sees the note invalid.
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]).mockResolvedValueOnce([]);
    const storeA = readStore('A');
    const { result } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect([...storeA.current]).toEqual(['a']));
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
    await act(async () => {
      first.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect(mockGetInputNoteDetails).toHaveBeenCalledTimes(2));
    expect([...storeA.current]).toEqual(['a']);
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
  });

  it("starts B's own run on a switch with identical claimable ids and no focus", async () => {
    const gateA = deferred<unknown[]>();
    const gateB = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
    // B resolves first and reads the note invalid; A's read afterwards finds it fine.
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]).mockResolvedValueOnce([]);
    const storeA = readStore('A');
    const storeB = readStore('B');
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));

    mockUseAccount.mockReturnValue({ publicKey: 'B' });
    rerender();
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      gateB.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect([...storeB.current]).toEqual(['a']));
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
    await act(async () => {
      gateA.resolve([]);
      await flushUnhandled();
    });
    await waitFor(() => expect(mockGetInputNoteDetails).toHaveBeenCalledTimes(2));
    expect(storeA.current.size).toBe(0);
    expect([...storeB.current]).toEqual(['a']);
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
  });

  it('re-renders a reader mounted before the publish', async () => {
    const gate = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gate.promise);
    mockGetInputNoteDetails.mockImplementation(allInvalid);
    const storeA = readStore('A');
    renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));
    expect(storeA.current.size).toBe(0);

    await act(async () => gate.resolve([]));
    await waitFor(() => expect(storeA.current.has('a')).toBe(true));
  });

  it('does not let a stale same-account run overwrite newer invalidNoteIds or retriableTxIds', async () => {
    setNotes('a', 'b');
    const first = deferred<unknown[]>();
    const second = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mockGetInputNoteDetails
      .mockResolvedValueOnce([{ noteId: 'b', state: 'Invalid' }])
      .mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
    const storeA = readStore('A');
    const { result } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve([{ ...failedConsume('a'), id: 'tx-new' }]);
      await flushUnhandled();
    });
    expect(result.current.retriableTxIds.get('a')).toBe('tx-new');
    expect([...result.current.invalidNoteIds]).toEqual(['b']);
    expect([...storeA.current]).toEqual(['b']);

    await act(async () => {
      first.resolve([{ ...failedConsume('b'), id: 'tx-old' }]);
      await flushUnhandled();
    });
    expect(result.current.retriableTxIds.get('a')).toBe('tx-new');
    expect(result.current.retriableTxIds.has('b')).toBe(false);
    expect([...result.current.invalidNoteIds]).toEqual(['b']);
    expect([...storeA.current]).toEqual(['b']);
  });

  it('keeps prior state when a newer focus run rejects and an older in-flight run resolves later', async () => {
    setNotes('a', 'b');
    const seedError = new Error('focus failed');
    mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-seed' }]);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'b', state: 'Invalid' }]);
    const storeA = readStore('A');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { result } = renderHook(() => useClaimNotes());
      await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-seed'));
      expect([...result.current.invalidNoteIds]).toEqual(['b']);
      expect([...storeA.current]).toEqual(['b']);

      const older = deferred<unknown[]>();
      mockGetFailedTransactions.mockReturnValueOnce(older.promise).mockRejectedValueOnce(seedError);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flushUnhandled();
      });
      expect(warnSpy).toHaveBeenCalledWith('[useClaimNotes] Error checking failed notes:', seedError);

      mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
      await act(async () => {
        older.resolve([{ ...failedConsume('b'), id: 'tx-stale' }]);
        await flushUnhandled();
      });
      expect(result.current.retriableTxIds.get('a')).toBe('tx-seed');
      expect(result.current.retriableTxIds.has('b')).toBe(false);
      expect([...result.current.invalidNoteIds]).toEqual(['b']);
      expect([...storeA.current]).toEqual(['b']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears local state on account switch during render and on rejected new-account read, then preserves B state on later error', async () => {
    setNotes('a');
    const firstErr = new Error('B first read failed');
    const laterErr = new Error('B later read failed');
    const snapshots: Array<{ account: string; invalid: string[]; retriable: string[]; checking: string[] }> = [];
    const storeA = readStore('A');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-a' }]);
      mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
      const { result, rerender } = renderHook(() => {
        const state = useClaimNotes();
        snapshots.push({
          account: state.account.publicKey,
          invalid: [...state.invalidNoteIds],
          retriable: [...state.retriableTxIds.keys()],
          checking: [...state.checkingNoteIds]
        });
        return state;
      });
      await waitFor(() => expect([...result.current.invalidNoteIds]).toEqual(['a']));
      expect([...storeA.current]).toEqual(['a']);

      mockGetFailedTransactions.mockRejectedValueOnce(firstErr);
      mockUseAccount.mockReturnValue({ publicKey: 'B' });
      rerender();
      await act(async () => {
        await flushUnhandled();
      });

      const firstBRender = snapshots.find(s => s.account === 'B');
      expect(firstBRender).toEqual({ account: 'B', invalid: [], retriable: [], checking: [] });
      expect(result.current.invalidNoteIds.size).toBe(0);
      expect(result.current.retriableTxIds.size).toBe(0);
      expect([...storeA.current]).toEqual(['a']);

      mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-b' }]);
      mockGetInputNoteDetails.mockResolvedValueOnce([]);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flushUnhandled();
      });
      await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-b'));

      mockGetFailedTransactions.mockRejectedValueOnce(laterErr);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flushUnhandled();
      });
      expect(warnSpy).toHaveBeenLastCalledWith('[useClaimNotes] Error checking failed notes:', laterErr);
      expect(result.current.retriableTxIds.get('a')).toBe('tx-b');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears checkingNoteIds immediately on account switch while A initial run is still pending', async () => {
    const gateA = deferred<unknown[]>();
    const gateB = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

    mockUseAccount.mockReturnValue({ publicKey: 'B' });
    rerender();
    expect(result.current.checkingNoteIds.size).toBe(0);

    await act(async () => {
      gateB.resolve([]);
      gateA.resolve([]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.size).toBe(0);
  });

  it('clears checkingNoteIds and sets immediately when notes become empty during initial run', async () => {
    const gate = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gate.promise);
    mockGetInputNoteDetails.mockImplementation(allInvalid);
    const storeA = readStore('A');
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

    setNotes();
    rerender();
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect(result.current.invalidNoteIds.size).toBe(0);
    expect(result.current.retriableTxIds.size).toBe(0);
    expect(storeA.current.size).toBe(0);

    await act(async () => {
      gate.resolve([{ ...failedConsume('a'), id: 'tx-old' }]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect(result.current.invalidNoteIds.size).toBe(0);
    expect(result.current.retriableTxIds.size).toBe(0);
    expect(storeA.current.size).toBe(0);
  });

  it('clears checkingNoteIds when a newer run finishes before a superseded initial run', async () => {
    const initial = deferred<unknown[]>();
    const newer = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(initial.promise).mockReturnValueOnce(newer.promise);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]).mockResolvedValueOnce([]);
    const { result } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      newer.resolve([]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect([...result.current.invalidNoteIds]).toEqual(['a']);

    await act(async () => {
      initial.resolve([]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
  });

  it('keeps checkingNoteIds until newer run settles when superseded initial run resolves or rejects first', async () => {
    const initial = deferred<unknown[]>();
    const newer = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(initial.promise).mockReturnValueOnce(newer.promise);
    mockGetInputNoteDetails.mockResolvedValueOnce([]).mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
    const { result, unmount } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      initial.resolve([]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.has('a')).toBe(true);

    await act(async () => {
      newer.resolve([]);
      await flushUnhandled();
    });
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect([...result.current.invalidNoteIds]).toEqual(['a']);
    unmount();

    __resetClaimChecksForTest();
    let rejectInitial!: (reason: unknown) => void;
    const rejectingInitial = new Promise<unknown[]>((_resolve, reject) => {
      rejectInitial = reject;
    });
    const newerAfterReject = deferred<unknown[]>();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockGetFailedTransactions.mockReturnValueOnce(rejectingInitial).mockReturnValueOnce(newerAfterReject.promise);
      mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
      const second = renderHook(() => useClaimNotes());
      await waitFor(() => expect(second.result.current.checkingNoteIds.has('a')).toBe(true));

      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(4));

      await act(async () => {
        rejectInitial(new Error('initial failed'));
        await flushUnhandled();
      });
      expect(second.result.current.checkingNoteIds.has('a')).toBe(true);

      await act(async () => {
        newerAfterReject.resolve([]);
        await flushUnhandled();
      });
      expect(second.result.current.checkingNoteIds.size).toBe(0);
      expect([...second.result.current.invalidNoteIds]).toEqual(['a']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears A committed and pending state across an A -> B (rejected) -> A (rejected) round trip', async () => {
    setNotes('a', 'b');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const storeA = readStore('A');
    try {
      mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-a' }]);
      mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'b', state: 'Invalid' }]);
      const { result, rerender } = renderHook(() => useClaimNotes());
      await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-a'));
      expect([...result.current.invalidNoteIds]).toEqual(['b']);
      expect([...storeA.current]).toEqual(['b']);

      mockGetFailedTransactions.mockRejectedValueOnce(new Error('B read failed'));
      mockUseAccount.mockReturnValue({ publicKey: 'B' });
      rerender();
      await act(async () => {
        await flushUnhandled();
      });

      mockGetFailedTransactions.mockRejectedValueOnce(new Error('A read failed'));
      mockUseAccount.mockReturnValue({ publicKey: 'A' });
      rerender();
      await act(async () => {
        await flushUnhandled();
      });

      expect(result.current.retriableTxIds.size).toBe(0);
      expect(result.current.invalidNoteIds.size).toBe(0);
      expect(result.current.checkingNoteIds.size).toBe(0);
      expect([...storeA.current]).toEqual(['b']);

      __resetClaimChecksForTest();
      let rejectA!: (reason: unknown) => void;
      const pendingA = new Promise<unknown[]>((_resolve, reject) => {
        rejectA = reject;
      });
      mockGetFailedTransactions.mockReturnValueOnce(pendingA);
      const pendingHook = renderHook(() => useClaimNotes());
      await waitFor(() => expect(pendingHook.result.current.checkingNoteIds.has('a')).toBe(true));

      mockGetFailedTransactions.mockRejectedValueOnce(new Error('B pending switch failed'));
      mockUseAccount.mockReturnValue({ publicKey: 'B' });
      pendingHook.rerender();
      await act(async () => {
        await flushUnhandled();
      });

      mockGetFailedTransactions.mockRejectedValueOnce(new Error('A return failed'));
      mockUseAccount.mockReturnValue({ publicKey: 'A' });
      pendingHook.rerender();
      await act(async () => {
        rejectA(new Error('late A failed'));
        await flushUnhandled();
      });
      expect(pendingHook.result.current.checkingNoteIds.size).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears already-populated invalidNoteIds, retriableTxIds, and publishedInvalid when notes become empty', async () => {
    setNotes('a', 'b');
    mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-a' }]);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'b', state: 'Invalid' }]);
    const storeA = readStore('A');
    const { result, rerender } = renderHook(() => useClaimNotes());
    await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-a'));
    expect([...result.current.invalidNoteIds]).toEqual(['b']);
    expect([...storeA.current]).toEqual(['b']);

    setNotes();
    rerender();
    expect(result.current.retriableTxIds.size).toBe(0);
    expect(result.current.invalidNoteIds.size).toBe(0);
    expect(result.current.checkingNoteIds.size).toBe(0);
    expect(storeA.current.size).toBe(0);
  });

  it('keeps independent hook instances isolated while publishedInvalid tracks newest run across instances', async () => {
    const gate1 = deferred<unknown[]>();
    const gate2 = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gate1.promise).mockReturnValueOnce(gate2.promise);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]).mockResolvedValueOnce([]);
    const storeA = readStore('A');
    const first = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(1));
    const second = renderHook(() => useClaimNotes());
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(2));

    await act(async () => {
      gate1.resolve([{ ...failedConsume('a'), id: 'tx-1' }]);
      await flushUnhandled();
    });
    expect([...first.result.current.invalidNoteIds]).toEqual(['a']);
    expect(storeA.current.size).toBe(0);

    await act(async () => {
      gate2.resolve([]);
      await flushUnhandled();
    });
    expect(storeA.current.size).toBe(0);
    expect(second.result.current.invalidNoteIds.size).toBe(0);

    const gate3 = deferred<unknown[]>();
    const gate4 = deferred<unknown[]>();
    mockGetFailedTransactions.mockReturnValueOnce(gate3.promise).mockReturnValueOnce(gate4.promise);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]).mockResolvedValueOnce([]);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mockGetFailedTransactions).toHaveBeenCalledTimes(4));
    await act(async () => {
      gate4.resolve([]);
      await flushUnhandled();
    });
    expect([...storeA.current]).toEqual(['a']);
    await act(async () => {
      gate3.resolve([]);
      await flushUnhandled();
    });
    expect([...storeA.current]).toEqual(['a']);
  });
});

describe('useClaimNotes stuck-transaction poll error handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockGetFailedTransactions.mockResolvedValue([]);
    mockGetUnconfirmedTransactions.mockResolvedValue([]);
    mockGetInputNoteDetails.mockResolvedValue([]);
    mockVerifyStuckTransactionsFromNode.mockReset();
    mockVerifyStuckTransactionsFromNode.mockResolvedValue(0);
    setNotes('a');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('catches and warns on rejections on mount and 3s interval while subsequent ticks continue', async () => {
    const dbClosed = () =>
      Object.assign(new Error('AbortError The connection was closed.'), { name: 'DatabaseClosedError' });
    const mountError = dbClosed();
    const intervalError = dbClosed();
    const mutate = jest.fn().mockResolvedValue([]);
    mockUseClaimableNotes.mockReturnValue({ data: [note('a')], mutate });
    mockVerifyStuckTransactionsFromNode
      .mockRejectedValueOnce(mountError)
      .mockRejectedValueOnce(intervalError)
      .mockResolvedValueOnce(1);

    // Node reports an unhandled rejection to Jest only after a macrotask, so flush via a real setTimeout.
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { unmount } = renderHook(() => useClaimNotes());
      await act(async () => {
        await flushUnhandled();
      });

      expect(mockVerifyStuckTransactionsFromNode).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenLastCalledWith('[useClaimNotes] Error verifying stuck transactions:', mountError);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3000);
        await flushUnhandled();
      });

      expect(mockVerifyStuckTransactionsFromNode).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith('[useClaimNotes] Error verifying stuck transactions:', intervalError);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3000);
        await flushUnhandled();
      });

      expect(mockVerifyStuckTransactionsFromNode).toHaveBeenCalledTimes(3);
      expect(mutate).toHaveBeenCalledTimes(1);

      unmount();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('useClaimNotes failed-notes check IndexedDB error handling', () => {
  const dbClosed = () =>
    Object.assign(new Error('AbortError The connection was closed.'), { name: 'DatabaseClosedError' });

  beforeEach(() => {
    jest.clearAllMocks();
    __resetClaimChecksForTest();
    mockUseAccount.mockReturnValue({ publicKey: 'mtst1account' });
    mockGetFailedTransactions.mockReset();
    mockGetUnconfirmedTransactions.mockReset();
    mockGetInputNoteDetails.mockReset();
    mockVerifyStuckTransactionsFromNode.mockReset();
    mockGetFailedTransactions.mockResolvedValue([]);
    mockGetUnconfirmedTransactions.mockResolvedValue([]);
    mockGetInputNoteDetails.mockResolvedValue([]);
    mockVerifyStuckTransactionsFromNode.mockResolvedValue(0);
    setNotes('a', 'b');
  });

  it('catches and warns on mount rejection in getFailedTransactions and clears checkingNoteIds', async () => {
    const mountError = dbClosed();
    let rejectMount!: (reason: unknown) => void;
    const mountPromise = new Promise<unknown[]>((_resolve, reject) => {
      rejectMount = reject;
    });
    mockGetFailedTransactions.mockReturnValueOnce(mountPromise);
    const store = renderHook(() => useClaimCheckInvalidNoteIds('mtst1account')).result;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { result } = renderHook(() => useClaimNotes());
      await waitFor(() => expect(result.current.checkingNoteIds.has('a')).toBe(true));

      await act(async () => {
        rejectMount(mountError);
        await flushUnhandled();
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenLastCalledWith('[useClaimNotes] Error checking failed notes:', mountError);
      expect(result.current.checkingNoteIds.size).toBe(0);
      expect(result.current.retriableTxIds.size).toBe(0);
      expect(result.current.invalidNoteIds.size).toBe(0);
      expect(store.current.size).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('catches and warns on focus rejection in getUnconfirmedTransactions, preserves prior state, and updates on recovery', async () => {
    const focusError = dbClosed();
    mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('a'), id: 'tx-a' }]);
    mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'b', state: 'Invalid' }]);
    const store = renderHook(() => useClaimCheckInvalidNoteIds('mtst1account')).result;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { result } = renderHook(() => useClaimNotes());
      await waitFor(() => expect(result.current.retriableTxIds.get('a')).toBe('tx-a'));
      expect(result.current.invalidNoteIds.has('b')).toBe(true);
      expect([...store.current]).toEqual(['b']);

      mockGetFailedTransactions.mockResolvedValueOnce([]);
      mockGetUnconfirmedTransactions.mockRejectedValueOnce(focusError);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flushUnhandled();
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenLastCalledWith('[useClaimNotes] Error checking failed notes:', focusError);
      expect(result.current.retriableTxIds.get('a')).toBe('tx-a');
      expect(result.current.invalidNoteIds.has('b')).toBe(true);
      expect([...store.current]).toEqual(['b']);

      mockGetFailedTransactions.mockResolvedValueOnce([{ ...failedConsume('b'), id: 'tx-b' }]);
      mockGetUnconfirmedTransactions.mockResolvedValueOnce([]);
      mockGetInputNoteDetails.mockResolvedValueOnce([{ noteId: 'a', state: 'Invalid' }]);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flushUnhandled();
      });

      await waitFor(() => expect(result.current.retriableTxIds.get('b')).toBe('tx-b'));
      expect(result.current.retriableTxIds.has('a')).toBe(false);
      expect([...result.current.invalidNoteIds]).toEqual(['a']);
      expect([...store.current]).toEqual(['a']);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
