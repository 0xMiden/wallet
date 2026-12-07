import { cleanup, renderHook, waitFor } from '@testing-library/react';

import { __resetClaimChecksForTest, useClaimNotes } from 'app/hooks/useClaimNotes';
import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { transactions } from 'lib/miden/repo';
import { resetActivityReadState } from 'lib/settings/activity-read';
import { ACTIVITY_READ_STORAGE_KEY } from 'lib/settings/constants';

import { useHasUnreadActivity } from './useHasUnreadActivity';

// The rows come from the real History loaders over a seeded Dexie table; only the note-side
// collaborators and the SDK are stubbed.
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({ PswapLineageState: {}, InputNoteState: { Invalid: 'Invalid' } }));
jest.mock('lib/miden/back/miden-client-proxy', () => ({ midenClientProxy: {} }));
jest.mock('lib/miden/activity', () => ({
  ...jest.requireActual('lib/miden/activity'),
  getCompletedTransactions: () => {
    throw new Error('The unread indicator must use bounded history reads');
  }
}));
jest.mock('lib/miden/sdk/miden-client', () => ({ withWasmClientLock: (fn: () => unknown) => fn() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

// Counts the live query's deliveries, so a test can wait for a read to land rather than a timer.
const mockDeliveries = { value: 0 };
const mockReadSettled: { first?: () => void } = {};
jest.mock('lib/dexie-live-query', () => {
  const actual = jest.requireActual('lib/dexie-live-query');
  return {
    subscribeToLiveQuery: (query: () => unknown, observer: { next: (value: unknown) => void; error: () => void }) =>
      actual.subscribeToLiveQuery(
        () => {
          const onSettled = mockReadSettled.first;
          mockReadSettled.first = undefined;
          return onSettled
            ? Promise.resolve(query()).then(value => {
                onSettled();
                return value;
              })
            : query();
        },
        {
          ...observer,
          next: (value: unknown) => {
            observer.next(value);
            mockDeliveries.value += 1;
          }
        }
      )
  };
});

const A = 'mtst1accounta';
const B = 'mtst1accountb';
const mockAccount = { publicKey: A };
jest.mock('lib/miden/front', () => ({ useAccount: () => mockAccount }));

interface MockNote {
  id: string;
  receivedAt?: number;
}
const mockNotes: { value: MockNote[] } = { value: [] };
jest.mock('lib/miden/front/auto-managed-notes', () => ({
  useManuallyClaimableNotes: () => ({ data: mockNotes.value })
}));
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({ data: mockNotes.value, mutate: jest.fn(), isLoading: false })
}));
jest.mock('app/hooks/useActivityHiddenNotes', () => ({
  useActivityHiddenNotes: () => ({ ids: new Set<string>() })
}));

// The claim check runs on its extension path, which asks the service worker for note states.
const mockInvalidNoteIds: { value: string[] } = { value: [] };
jest.mock('lib/platform', () => ({ isExtension: () => true, isMobile: () => false }));
jest.mock('lib/store', () => ({
  getIntercom: () => ({
    request: async () => ({
      type: 'GET_INPUT_NOTE_DETAILS_RESPONSE',
      notes: mockInvalidNoteIds.value.map(noteId => ({ noteId, state: 'Invalid' }))
    })
  })
}));

function tx(id: string, overrides: Partial<ITransaction> = {}): ITransaction {
  return {
    id,
    accountId: A,
    initiatedAt: 100,
    completedAt: 100,
    status: ITransactionStatus.Completed,
    type: 'send',
    displayIcon: 'SEND',
    ...overrides
  };
}

/** Every stamp is above the mark, so a row is read only when its id is listed here. */
function setRead(...keys: string[]) {
  resetActivityReadState();
  localStorage.setItem(
    ACTIVITY_READ_STORAGE_KEY,
    JSON.stringify({ seenBefore: 0, ids: Object.fromEntries(keys.map(key => [key, 1])) })
  );
}
const txKey = (id: string) => `tx:${id}`;

/** Renders the hook and waits for the live query's first read, so the answer is not the initial state. */
async function renderUnread(timeout = 5000) {
  const delivered = mockDeliveries.value;
  const rendered = renderHook(() => useHasUnreadActivity());
  await waitFor(() => expect(mockDeliveries.value).toBeGreaterThan(delivered), { timeout });
  return rendered.result;
}

beforeEach(async () => {
  mockAccount.publicKey = A;
  mockNotes.value = [];
  mockInvalidNoteIds.value = [];
  __resetClaimChecksForTest();
  setRead();
  await transactions.clear();
});

afterEach(async () => {
  cleanup();
  await transactions.clear();
});

describe('useHasUnreadActivity - the account feed rows', () => {
  it('does not light for an unread row of another account', async () => {
    await transactions.add(tx('other', { accountId: B }));
    expect((await renderUnread()).current).toBe(false);
  });

  it('lights for one unread row of this account behind 50 newer rows of another', async () => {
    const others = Array.from({ length: 50 }, (_, i) => tx(`b${i}`, { accountId: B, completedAt: 200 + i }));
    await transactions.bulkAdd([tx('mine', { initiatedAt: 10, completedAt: 10 }), ...others]);
    setRead(...others.map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('lights for an old unread uncompleted row behind more than 50 newer completed rows', async () => {
    const completed = Array.from({ length: 60 }, (_, i) => tx(`c${i}`, { initiatedAt: 200 + i, completedAt: 300 + i }));
    const queued = tx('queued', { initiatedAt: 10, completedAt: undefined, status: ITransactionStatus.Queued });
    await transactions.bulkAdd([queued, ...completed]);
    setRead(...completed.map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('lights for an unread failed row of this account behind more than 50 newer failed rows of another', async () => {
    const others = Array.from({ length: 60 }, (_, i) =>
      tx(`f${i}`, { accountId: B, status: ITransactionStatus.Failed, initiatedAt: 200 + i, completedAt: 300 + i })
    );
    await transactions.bulkAdd([
      tx('mine', { status: ITransactionStatus.Failed, initiatedAt: 10, completedAt: 20 }),
      ...others
    ]);
    setRead(...others.map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('does not light for a completed settlement consume linked to a swap', async () => {
    await transactions.bulkAdd([
      tx('swap', { type: 'swap', displayIcon: 'SWAP', completedAt: 50 }),
      tx('settle', { type: 'consume', displayIcon: 'RECEIVE', extraInputs: { swapOrderTxId: 'swap' } })
    ]);
    setRead(txKey('swap'));
    expect((await renderUnread()).current).toBe(false);
  });

  it('does not light for an uncompleted settlement consume linked to a swap', async () => {
    await transactions.bulkAdd([
      tx('swap', { type: 'swap', displayIcon: 'SWAP', completedAt: 50 }),
      tx('settle', {
        type: 'consume',
        displayIcon: 'RECEIVE',
        status: ITransactionStatus.Queued,
        completedAt: undefined,
        extraInputs: { swapOrderTxId: 'swap' }
      })
    ]);
    setRead(txKey('swap'));
    expect((await renderUnread()).current).toBe(false);
  });

  it('does not light for a failed claim of a note this account has since claimed (#771)', async () => {
    await transactions.bulkAdd([
      tx('claimed', { type: 'consume', noteId: 'n1', noteIds: ['n1'], initiatedAt: 20, completedAt: 20 }),
      tx('attempt', { type: 'consume', noteId: 'n1', status: ITransactionStatus.Failed, initiatedAt: 10 })
    ]);
    setRead(txKey('claimed'));
    expect((await renderUnread()).current).toBe(false);
  });

  it('lights for an unread ordinary row behind more than 50 newer raw rows, most of them settlement consumes', async () => {
    const consumes = Array.from({ length: 55 }, (_, i) =>
      tx(`settle${i}`, {
        type: 'consume',
        displayIcon: 'RECEIVE',
        initiatedAt: 200 + i,
        completedAt: 300 + i,
        extraInputs: { swapOrderTxId: 'swap' }
      })
    );
    const reads = [tx('swap', { type: 'swap', displayIcon: 'SWAP', initiatedAt: 150, completedAt: 400 })];
    await transactions.bulkAdd([tx('mine', { initiatedAt: 10, completedAt: 20 }), ...reads, ...consumes]);
    // Read, so only suppression keeps them out of the newest-50 window.
    setRead(...[...reads, ...consumes].map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('lights for more than RECENT_ROWS uncompleted rows with only the oldest unread', async () => {
    const queued = Array.from({ length: 51 }, (_, i) =>
      tx(`q${i}`, { initiatedAt: 100 + i, completedAt: undefined, status: ITransactionStatus.Queued })
    );
    await transactions.bulkAdd(queued);
    setRead(...queued.slice(1).map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('does not light when the newest RECENT_ROWS completed rows are read and only an older one is not', async () => {
    const completed = Array.from({ length: 51 }, (_, i) => tx(`c${i}`, { initiatedAt: 100 + i, completedAt: 200 + i }));
    await transactions.bulkAdd(completed);
    setRead(...completed.slice(1).map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(false);
  });

  it('follows the account when it switches while the hook stays mounted', async () => {
    await transactions.bulkAdd([tx('a-unread'), tx('b-read', { accountId: B })]);
    setRead(txKey('b-read'));
    const { result, rerender } = renderHook(() => useHasUnreadActivity());
    await waitFor(() => expect(result.current).toBe(true));

    mockAccount.publicKey = B;
    rerender();
    await waitFor(() => expect(result.current).toBe(false));

    mockAccount.publicKey = A;
    rerender();
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('clears an unread queued row when it completes outside the recent window', async () => {
    const completed = Array.from({ length: 70 }, (_, i) => tx(`recent-${i}`, { completedAt: 200 + i }));
    const queued = tx('queued', { initiatedAt: 10, completedAt: undefined, status: ITransactionStatus.Queued });
    await transactions.bulkAdd([queued, ...completed]);
    setRead(...completed.map(row => txKey(row.id)));

    const result = await renderUnread();
    expect(result.current).toBe(true);
    await transactions.update(queued.id, { status: ITransactionStatus.Completed, completedAt: 20 });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('keeps the newest 50 visible rows when a timestamp tie spans pages', async () => {
    const visible = Array.from({ length: 51 }, (_, i) => tx(`row-${String(i).padStart(3, '0')}`));
    const hidden = Array.from({ length: 55 }, (_, i) =>
      tx(`settle-${i}`, { type: 'consume', extraInputs: { swapOrderTxId: 'swap' } })
    );
    await transactions.bulkAdd([
      tx('swap', { type: 'swap', displayIcon: 'SWAP', initiatedAt: 1, completedAt: 1 }),
      ...visible,
      ...hidden
    ]);
    setRead(...visible.slice(1).map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(false);
  });

  it('includes the oldest visible row in the recent window across tied pages', async () => {
    const visible = Array.from({ length: 50 }, (_, i) => tx(`row-${String(i).padStart(3, '0')}`));
    const hidden = Array.from({ length: 55 }, (_, i) =>
      tx(`settle-${i}`, { type: 'consume', extraInputs: { swapOrderTxId: 'swap' } })
    );
    await transactions.bulkAdd([
      tx('swap', { type: 'swap', displayIcon: 'SWAP', initiatedAt: 1, completedAt: 1 }),
      ...visible,
      ...hidden
    ]);
    setRead(txKey('swap'), ...visible.slice(1).map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('updates when a new transaction enters the recent window', async () => {
    const completed = Array.from({ length: 60 }, (_, i) => tx(`c${i}`, { completedAt: 200 + i }));
    await transactions.bulkAdd(completed);
    setRead(...completed.map(row => txKey(row.id)));
    const result = await renderUnread();
    expect(result.current).toBe(false);
    await transactions.add(tx('new', { completedAt: 500 }));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it.each([ITransactionStatus.Failed, ITransactionStatus.Unconfirmed])(
    'keeps the unread status-ranked row at a timestamp boundary (%s)',
    async status => {
      const read = Array.from({ length: 50 }, (_, i) => tx(`z-${String(i).padStart(3, '0')}`, { completedAt: 500 }));
      await transactions.bulkAdd([...read, tx('a-unread', { status, completedAt: 500 })]);
      setRead(...read.map(row => txKey(row.id)));
      expect((await renderUnread()).current).toBe(true);
    }
  );

  it('keeps the newest initiated failure at a timestamp boundary', async () => {
    const read = Array.from({ length: 50 }, (_, i) =>
      tx(`z-${String(i).padStart(3, '0')}`, { status: ITransactionStatus.Failed, completedAt: 500 })
    );
    await transactions.bulkAdd([
      ...read,
      tx('a-unread', { status: ITransactionStatus.Failed, initiatedAt: 200, completedAt: 500 })
    ]);
    setRead(...read.map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(true);
  });

  it('excludes the lower-ranked row outside the tied recent window', async () => {
    const completed = Array.from({ length: 50 }, (_, i) => tx(`z-${String(i).padStart(3, '0')}`, { completedAt: 500 }));
    await transactions.bulkAdd([...completed, tx('a-read', { status: ITransactionStatus.Failed, completedAt: 500 })]);
    setRead(txKey('a-read'), ...completed.slice(1).map(row => txKey(row.id)));
    expect((await renderUnread()).current).toBe(false);
  });

  it('looks up each claim note once across suppressed pages', async () => {
    const failed = Array.from({ length: 150 }, (_, i) =>
      tx(`failed-${i}`, {
        type: 'consume',
        status: ITransactionStatus.Failed,
        noteId: 'claimed-note',
        completedAt: 500 + i
      })
    );
    const visible = Array.from({ length: 50 }, (_, i) => tx(`visible-${i}`, { completedAt: 200 + i }));
    await transactions.bulkAdd([
      ...failed,
      ...visible,
      tx('claim', { type: 'consume', noteId: 'other-note', noteIds: ['other-note', 'claimed-note'], completedAt: 1 })
    ]);
    setRead(...visible.map(row => txKey(row.id)));
    const where = jest.spyOn(transactions, 'where');
    try {
      expect((await renderUnread()).current).toBe(false);
      expect(where.mock.calls.filter(([index]) => typeof index === 'string' && index === 'noteId')).toHaveLength(1);
      expect(where.mock.calls.filter(([index]) => typeof index === 'string' && index === 'noteIds')).toHaveLength(1);
    } finally {
      where.mockRestore();
    }
  });

  it('checks claim evidence again when a new claim changes the visible window', async () => {
    const failed = Array.from({ length: 150 }, (_, i) =>
      tx(`failed-${i}`, {
        type: 'consume',
        status: ITransactionStatus.Failed,
        noteId: 'claimed-note',
        completedAt: 500 + i
      })
    );
    const visible = Array.from({ length: 49 }, (_, i) => tx(`visible-${i}`, { completedAt: 200 + i }));
    await transactions.bulkAdd([...failed, ...visible, tx('older-unread', { completedAt: 100 })]);
    setRead(...[...failed, ...visible].map(row => txKey(row.id)));
    const result = await renderUnread();
    expect(result.current).toBe(false);
    await transactions.add(tx('claim', { type: 'consume', noteId: 'claimed-note', completedAt: 1 }));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('observes a new GeneratingTransaction row for account A past >64 Queued rows for account B', async () => {
    await transactions.bulkAdd(
      Array.from({ length: 70 }, (_, i) =>
        tx(`b-queued-${i}`, {
          accountId: B,
          status: ITransactionStatus.Queued,
          completedAt: undefined,
          initiatedAt: 100 + i
        })
      )
    );
    const result = await renderUnread();
    expect(result.current).toBe(false);

    await transactions.add(
      tx('a-generating', {
        accountId: A,
        status: ITransactionStatus.GeneratingTransaction,
        completedAt: undefined,
        initiatedAt: 500
      })
    );
    await waitFor(() => expect(result.current).toBe(true), { timeout: 5000 });
  });

  it('lets a transaction write commit before the unread history read settles', async () => {
    const completed = Array.from({ length: 24 }, (_, i) => tx(`old-${i}`, { completedAt: 200 + i }));
    // Walk past more than a full read chunk before reaching this account's rows.
    const other = Array.from({ length: 80 }, (_, i) => tx(`other-${i}`, { accountId: B, completedAt: 400 + i }));
    await transactions.bulkAdd([...completed, ...other]);
    setRead(...completed.map(row => txKey(row.id)));

    const order: string[] = [];
    const origOpenCursor = transactions.core.openCursor.bind(transactions.core);
    let signalCursor = () => {};
    let writeTimer: ReturnType<typeof setTimeout> | undefined;
    const write = new Promise<void>((resolve, reject) => {
      signalCursor = () => {
        if (writeTimer !== undefined) return;
        // Leave Dexie's live-query scope before creating the independent writer.
        writeTimer = setTimeout(() => {
          transactions.add(tx('new', { completedAt: 1000 })).then(() => {
            order.push('write committed');
            resolve();
          }, reject);
        }, 0);
      };
    });
    const cursor = jest.spyOn(transactions.core, 'openCursor').mockImplementation(request => {
      signalCursor();
      return origOpenCursor(request);
    });
    mockReadSettled.first = () => order.push('read settled');

    try {
      const [result] = await Promise.all([renderUnread(10000), write]);
      expect(cursor).toHaveBeenCalled();
      expect(order).toEqual(['write committed', 'read settled']);
      await waitFor(() => expect(result.current).toBe(true), { timeout: 5000 });
    } finally {
      clearTimeout(writeTimer);
      cursor.mockRestore();
      mockReadSettled.first = undefined;
    }
  }, 20000);
});

describe('useHasUnreadActivity - transfers the claim check found unavailable', () => {
  it('does not light for a note the check marked invalid for this account', async () => {
    mockNotes.value = [{ id: 'n1', receivedAt: 100 }];
    mockInvalidNoteIds.value = ['n1'];
    const delivered = mockDeliveries.value;
    const { result } = renderHook(() => ({ unread: useHasUnreadActivity(), claim: useClaimNotes() }));
    await waitFor(() => expect(result.current.claim.invalidNoteIds.has('n1')).toBe(true));
    await waitFor(() => expect(mockDeliveries.value).toBeGreaterThan(delivered));
    expect(result.current.unread).toBe(false);
  });

  it('lights for the same note marked invalid only for another account', async () => {
    mockNotes.value = [{ id: 'n1', receivedAt: 100 }];
    mockInvalidNoteIds.value = ['n1'];
    mockAccount.publicKey = B;
    const claim = renderHook(() => useClaimNotes());
    await waitFor(() => expect(claim.result.current.invalidNoteIds.has('n1')).toBe(true));
    claim.unmount();

    mockAccount.publicKey = A;
    expect((await renderUnread()).current).toBe(true);
  });

  it('lights for a claimable note before any check has run for the account', async () => {
    mockNotes.value = [{ id: 'n1', receivedAt: 100 }];
    expect((await renderUnread()).current).toBe(true);
  });
});
