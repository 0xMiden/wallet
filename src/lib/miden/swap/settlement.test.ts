import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { applyVerifiedLanding } from 'lib/miden/transaction/helper';
import { initiateConsumeNotesTransaction, initiatePswapReclaimTransaction } from 'lib/miden/transaction/initiate';
import { NoteTypeEnum } from 'lib/miden/types';

import {
  __resetRecoveredBuildRetriesForTests,
  __resetShortPaybackLogsForTests,
  classifySwapOrderNotes,
  classifySwapSettlementSnapshot,
  reconcileSwapOrderNotes,
  settleSwapOrders
} from './settlement';
import { OperationAbortedError } from '../back/offscreen-codec';
import {
  __resetSyncFuseStateForTests,
  isSyncFused,
  noteSyncWatchdogEviction,
  type SyncFuseKey,
  syncFuseUntilMs
} from '../front/sync-fuse';
import { withWasmClientLock, type WasmLockHold } from '../sdk/miden-client';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { MAX_CONSECUTIVE_ABANDONED_PROBES, MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } from '../sync-backoff';

// Models hold ownership like production: the tick re-checks its hold before starting the
// lineage reads, so the mock has to be able to take one away.
let currentHold: object | null = null;
const lockOptionsSeen: unknown[] = [];
// Fires at the instant the mutex is handed over, which is the only place a test
// can act on the window between the pre-lock fuse gate and the in-hold one.
let onLockAcquired: (() => void) | null = null;
// Evicts the running hold as the watchdog does: the caller is rejected at once and the mutex moves to a new hold,
// while the abandoned callback runs on unawaited until the test settles whatever it is parked on.
let evictCurrentHold: (() => void) | null = null;

jest.mock('../sdk/miden-client', () => ({
  getCurrentWasmLockHold: () => currentHold,
  assertWasmHoldCurrent: (hold: object, where: string, step?: string): void => {
    if (hold === currentHold) return;
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    throw new WasmClientPoisonedError('watchdog', new Error(`operation abandoned ${where}${step ? `, ${step}` : ''}`));
  },
  withWasmClientLock: async <T>(operation: (hold: object) => Promise<T>, options?: unknown): Promise<T> => {
    lockOptionsSeen.push(options);
    const hold = {};
    currentHold = hold;
    onLockAcquired?.();
    const evicted = new Promise<never>((_resolve, reject) => {
      evictCurrentHold = () => {
        currentHold = {};
        const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
        reject(new WasmClientPoisonedError('watchdog'));
      };
    });
    try {
      const running = operation(hold);
      running.catch(() => {});
      return await Promise.race([running, evicted]);
    } finally {
      evictCurrentHold = null;
      if (currentHold === hold) currentHold = null;
    }
  }
}));

jest.mock('lib/miden/repo', () => ({
  transactions: {
    filter: jest.fn(),
    where: jest.fn()
  }
}));

// The worker store's account list, read for the rotation-pending guard (#805).
let mockStoreAccounts: Array<{ publicKey: string; requiresHotKeyRotation?: boolean }> = [];
jest.mock('lib/miden/back/store', () => ({
  store: { getState: () => ({ accounts: mockStoreAccounts }) }
}));

jest.mock('../sdk/helpers', () => ({
  // Mirrors the real helper: an account id may carry a `_<suffix>` the other spelling lacks.
  sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0]
}));

// What queueConsumeRows' dedup and backoff say about a note; its rules are pinned with real rows in initiate's suite.
const mockNoteClaimCoverage = jest.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ rows: [] }));
jest.mock('lib/miden/transaction/initiate', () => ({
  get ClaimFeeRefusedError() {
    return jest.requireActual('lib/miden/transaction/initiate').ClaimFeeRefusedError;
  },
  get ClaimCohortRefusedError() {
    return jest.requireActual('lib/miden/transaction/initiate').ClaimCohortRefusedError;
  },
  initiateConsumeNotesTransaction: jest.fn(async () => 'consume-1'),
  initiatePswapReclaimTransaction: jest.fn(async () => 'consume-zero-fill'),
  noteClaimCoverage: (...args: unknown[]) => mockNoteClaimCoverage(...args)
}));

// The node check of a recovered order whose cancel was refused; its node reads are pinned in its own suite.
const mockTrackRecoveredSwapOrders = jest.fn(async (..._args: unknown[]) => new Map());
jest.mock('./recovered-order-tracking', () => ({
  trackRecoveredSwapOrders: (...args: unknown[]) => mockTrackRecoveredSwapOrders(...args)
}));

// Keep realm transport at the boundary while the real classifier consumes the snapshot.
jest.mock('lib/miden/back/miden-client-proxy', () => ({
  midenClientProxy: {
    getPswapLineages: jest.fn(),
    getConsumableNotes: jest.fn(),
    buildPswapCancelRequest: jest.fn()
  }
}));

// The queue arguments a settlement consume passes after its delegate flag: none but the entry point that queued it,
// and no claim guard.
const SETTLES = [undefined, undefined, undefined, 'swap_settlement', undefined] as const;
// Then the order link the queue writes in the row's insert (#1644).
const SETTLE = [
  ...SETTLES,
  expect.objectContaining({ swapOrderTxId: expect.any(String), swapSettleKind: 'settle' }),
  expect.any(Array)
];
const RECLAIM = [
  ...SETTLES,
  expect.objectContaining({ swapOrderTxId: expect.any(String), swapSettleKind: 'reclaim' }),
  undefined
];

const tx = (overrides: Record<string, unknown> = {}) => ({
  id: 'swap-1',
  type: 'swap',
  status: ITransactionStatus.Completed,
  accountId: 'account-1',
  faucetId: 'offer',
  amount: 50n,
  initiatedAt: 10,
  completedAt: 100,
  extraInputs: {
    requestedFaucetId: 'requested',
    requestedAmount: 50n,
    orderId: 77n,
    expiresAt: 220
  },
  ...overrides
});

// Since slice 4 (issue #260) classifySwapOrderNotes consumes ConsumableNoteDtos:
// the per-note swap {orderId, depth} is precomputed into `swapAttachment` by the
// reducer, so the fixture mirrors that reduction of a PSWAP payback word
// ([_, orderId, depth, 0]). The classifier reads noteId, swapAttachment, standardPayment and assets.
// A payback is a P2ID note of the order's requested asset, so a note with an attachment is a
// standard payment of `requested` by default; a tip (no attachment) runs the PSWAP script.
const note = (
  id: string,
  attachment?: [bigint, bigint, bigint, bigint],
  standardPayment: boolean = attachment !== undefined
): any => ({
  noteId: id,
  standardPayment,
  assets: attachment ? [{ faucetId: 'requested', amount: '5' }] : [{ faucetId: 'offer', amount: '50' }],
  swapAttachment:
    attachment && attachment[3] === 0n && attachment[1] != null && attachment[2] != null
      ? { orderId: attachment[1].toString(), depth: Number(attachment[2]) }
      : null
});

const consumable = (
  id: string,
  role: 'tip' | 'payback',
  lineageState: 'active' | 'filled' | 'reclaimed' = 'active'
) => ({
  id,
  faucetId: role === 'tip' ? 'offer' : 'request',
  amount: '50',
  senderAddress: 'sender',
  isBeingClaimed: false,
  type: NoteTypeEnum.Public,
  swapOrder: {
    orderId: '77',
    depth: role === 'tip' ? 2 : 1,
    role,
    lineageState,
    expiresAt: 220,
    autoConsume: true
  }
});

/** The `swapPaybackDepths` a payback claim of `notes` records: each note's fill round, by note id. */
const paybackDepthsOf = (notes: Array<{ id: string; swapOrder: { depth: number } }>) =>
  Object.fromEntries(notes.map(n => [n.id, n.swapOrder.depth]));

/** The `swapPaybackAmounts` a payback claim of `notes` records: each note's amount, by note id. */
const paybackAmountsOf = (notes: Array<{ id: string; amount: string }>) =>
  Object.fromEntries(notes.map(n => [n.id, n.amount]));

describe('swap order note settlement', () => {
  const toArray = jest.fn();
  const modify = jest.fn(async (_writer: unknown) => 1);
  // The payback claims classification reads for the orders with a payback, through the same index.
  const claimRows = jest.fn(async (): Promise<unknown[]> => []);
  const claimRowsReadFor = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    __resetSyncFuseStateForTests();
    __resetShortPaybackLogsForTests();
    toArray.mockResolvedValue([tx()]);
    claimRows.mockReset().mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([]);
    jest.mocked(midenClientProxy.buildPswapCancelRequest).mockResolvedValue(new Uint8Array([1, 4, 7, 6]));
    mockNoteClaimCoverage.mockReset().mockResolvedValue({ rows: [] });
    (Repo.transactions.filter as jest.Mock).mockReturnValue({ toArray });
    // `where` serves the stamp writes and the repair's read of an order's claims through its swapOrderTxId index.
    (Repo.transactions.where as jest.Mock).mockReturnValue({
      modify,
      equals: () => ({ toArray }),
      anyOf: (ids: string[]) => {
        claimRowsReadFor(ids);
        return { toArray: claimRows };
      }
    });
    mockStoreAccounts = [];
  });

  it('classifies the lineage tip and PSWAP-attached paybacks without amount heuristics', async () => {
    const notes = [
      note('tip-2'),
      note('payback-1', [999n, 77n, 1n, 0n]),
      note('future-depth-unrelated', [999n, 77n, 99n, 0n]),
      note('same-amount-unrelated', [999n, 88n, 1n, 0n])
    ];
    // The proxy returns a plain PswapLineageDto (slice 7a); classify consumes it.
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip-2',
        currentDepth: 2,
        state: 0,
        remainingOffered: '0',
        remainingRequested: '45'
      }
    ]);

    // A hold is required by the signature; this direct unit test of the classifier is not
    // inside one, so it passes a sentinel the ownership check will accept.
    const classifyHold = { id: 'direct-classify-call' } as unknown as WasmLockHold;
    currentHold = classifyHold;
    const result = await classifySwapOrderNotes(notes as any, 'account-1', undefined, classifyHold);

    expect(result.get('tip-2')).toEqual(expect.objectContaining({ orderId: '77', depth: 2, role: 'tip' }));
    expect(result.get('payback-1')).toEqual(expect.objectContaining({ orderId: '77', depth: 1, role: 'payback' }));
    expect(result.has('future-depth-unrelated')).toBe(false);
    expect(result.has('same-amount-unrelated')).toBe(false);
  });

  // The order id is public: every payback carries it. A note with another script and a
  // copied attachment must not be tagged as a payback, or settlement consumes it unattended
  // and its script runs against this account's vault (#2118).
  it('does not classify a note with a payback attachment as a payback unless it is a standard payment', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip-2',
        currentDepth: 2,
        state: 0,
        remainingOffered: '0',
        remainingRequested: '45'
      }
    ]);
    const notes = [
      note('tip-2'),
      note('payback-1', [999n, 77n, 1n, 0n]),
      note('forged-custom-script', [0n, 77n, 0n, 0n], false),
      { ...note('forged-unreadable-script', [0n, 77n, 0n, 0n]), standardPayment: undefined }
    ];

    const result = await withWasmClientLock(hold => classifySwapOrderNotes(notes as any, 'account-1', undefined, hold));

    expect(result.get('tip-2')).toEqual(expect.objectContaining({ role: 'tip' }));
    expect(result.get('payback-1')).toEqual(expect.objectContaining({ role: 'payback' }));
    expect(result.has('forged-custom-script')).toBe(false);
    expect(result.has('forged-unreadable-script')).toBe(false);
  });

  it('stamps tip notes autoConsume true for non-recovered Auto accept off orders and false until a recovered order is cancelled', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip-2',
        currentDepth: 2,
        state: 0,
        remainingOffered: '25',
        remainingRequested: '45'
      }
    ]);
    const notes = [note('tip-2'), note('payback-1', [5n, 77n, 1n, 0n])];
    const manualOrder = tx({
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        orderId: 77n,
        expiresAt: 220,
        autoConsume: false
      }
    });
    const manualResult = await withWasmClientLock(hold =>
      classifySwapOrderNotes(notes as any, 'account-1', [manualOrder] as never, hold)
    );
    expect(manualResult.get('tip-2')).toEqual(expect.objectContaining({ role: 'tip', autoConsume: true }));
    expect(manualResult.get('payback-1')).toEqual(expect.objectContaining({ role: 'payback', autoConsume: false }));

    const uncancelledRecovered = tx({
      id: 'recovered-swap',
      restoredFromBackup: true,
      recovered: true,
      outputNoteIds: ['order-note'],
      recovery: {
        outputNotes: [
          { id: 'order-note', swap: { orderId: '77', requestedAsset: { faucetId: 'requested', amount: '50' } } }
        ]
      },
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        orderId: '77',
        autoConsume: false
      }
    });
    const uncancelledResult = await withWasmClientLock(hold =>
      classifySwapOrderNotes(notes as any, 'account-1', [uncancelledRecovered] as never, hold)
    );
    expect(uncancelledResult.get('tip-2')).toEqual(expect.objectContaining({ role: 'tip', autoConsume: false }));

    const cancelledRecovered = {
      ...uncancelledRecovered,
      extraInputs: { ...uncancelledRecovered.extraInputs, expiryTriggeredAt: 220 }
    };
    const cancelledResult = await withWasmClientLock(hold =>
      classifySwapOrderNotes(notes as any, 'account-1', [cancelledRecovered] as never, hold)
    );
    expect(cancelledResult.get('tip-2')).toEqual(expect.objectContaining({ role: 'tip', autoConsume: true }));
  });

  // An order 77 filled in rounds 1 and 2: each fill paid one payback of the requested asset. 5 of the 50 asked were
  // filled, which one default payback of 5 covers.
  const filledLineage = (overrides: Record<string, unknown> = {}) => ({
    orderId: '77',
    currentTipNoteId: 'spent-tip',
    currentDepth: 2,
    state: 1,
    remainingOffered: '0',
    remainingRequested: '45',
    ...overrides
  });
  const classify = (notes: unknown[]) =>
    withWasmClientLock(hold => classifySwapOrderNotes(notes as any, 'account-1', undefined, hold));
  const settlementSnapshot = (notes: unknown[]) =>
    withWasmClientLock(hold => classifySwapSettlementSnapshot(notes as any, 'account-1', [tx()] as never, hold));
  const paybackIds = (result: Map<string, { role: string }>) =>
    [...result].filter(([, meta]) => meta.role === 'payback').map(([id]) => id);

  // The order id is public, so a copied attachment on dust of any token made each order that carries it cost this
  // account one settlement fee, unattended, on every lap (#2147).
  it('settles a real payback but leaves a copy of its attachment on another token unclaimed and unmanaged', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage()]);
    jest
      .mocked(midenClientProxy.getConsumableNotes)
      .mockResolvedValue([
        note('payback-1', [5n, 77n, 1n, 0n]),
        { ...note('copy-on-dust', [1n, 77n, 1n, 0n]), assets: [{ faucetId: 'worthless', amount: '1' }] }
      ]);

    const result = await settleSwapOrders('account-1', false);

    expect(jest.mocked(initiateConsumeNotesTransaction).mock.calls).toEqual([
      ['account-1', [expect.objectContaining({ id: 'payback-1' })], false, ...SETTLE]
    ]);
    expect(result.managedNoteIds).toEqual(new Set(['payback-1']));
  });

  it.each([
    ['one asset of the requested faucet', [{ faucetId: 'requested', amount: '5' }], true],
    ['one asset of another faucet', [{ faucetId: 'offer', amount: '5' }], false],
    [
      'the requested asset and one more',
      [
        { faucetId: 'requested', amount: '5' },
        { faucetId: 'worthless', amount: '1' }
      ],
      false
    ],
    ['no asset', [], false]
  ])('takes a note carrying %s as a payback: %s', async (_case, assets, payback) => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage()]);

    const result = await classify([{ ...note('candidate', [5n, 77n, 1n, 0n]), assets }]);

    expect(paybackIds(result)).toEqual(payback ? ['candidate'] : []);
  });

  it.each([
    // Round 0 is the order note itself, which no fill paid.
    ['an active order', { state: 0 }, [1, 2], undefined],
    ['a filled order', { state: 1 }, [1, 2], undefined],
    // The reclaim is round 2 and pays nothing, so the last payback is round 1. A reclaimed order settles only a
    // round a claim holds, so a live claim holds round 1.
    ['a reclaimed order', { state: 2 }, [1], { 'round-1': 1 }]
  ])('takes paybacks of %s only at the rounds a fill paid', async (_case, lineage, paidDepths, heldRounds) => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage(lineage)]);
    if (heldRounds) claimRows.mockResolvedValue([claimRow('live', ITransactionStatus.Queued, heldRounds)]);
    const depths = [0, 1, 2, 3];

    const result = await classify(depths.map(depth => note(`round-${depth}`, [5n, 77n, BigInt(depth), 0n])));

    expect(paybackIds(result)).toEqual(paidDepths.map(depth => `round-${depth}`));
  });

  it('keeps one unnamed payback per round: the largest requested amount, the lowest note id on a tie', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage({ currentDepth: 1 })]);
    const shaped = (id: string, amount: string) => ({
      ...note(id, [5n, 77n, 1n, 0n]),
      assets: [{ faucetId: 'requested', amount }]
    });
    // Nine notes at one round and no claim. '10' is the largest; a string compare would pick '9' over it.
    const nine = ['3', '10', '1', '8', '4', '7', '2', '6', '9'].map((amount, index) => shaped(`copy-${index}`, amount));

    expect(paybackIds(await classify(nine))).toEqual(['copy-1']);

    // Among equal amounts the lowest note id wins: 'payback-10' sorts before 'payback-2' and 'payback-9'.
    const tied = [
      shaped('payback-2', '5'),
      shaped('payback-10', '5'),
      shaped('payback-9', '5'),
      shaped('payback-1', '4')
    ];
    expect(paybackIds(await classify(tied))).toEqual(['payback-10']);
  });

  // One fill pays one payback: once a claim holds a round, any other note at that round is a copy.
  // `amounts` is what the claim recorded for each note, 5 each by default; null records none, as a claim written
  // before amounts were recorded.
  const claimRow = (
    id: string,
    status: ITransactionStatus,
    depths: Record<string, number>,
    extra = {},
    amounts: Record<string, string> | null = Object.fromEntries(Object.keys(depths).map(noteId => [noteId, '5']))
  ) => ({
    id,
    type: 'consume',
    status,
    accountId: 'account-1',
    noteIds: Object.keys(depths),
    extraInputs: {
      swapOrderTxId: 'swap-1',
      swapSettleKind: 'settle',
      swapPaybackDepths: depths,
      ...(amounts ? { swapPaybackAmounts: amounts } : {})
    },
    ...extra
  });

  it('refuses a further note at a round a claim of the order holds, and keeps the note that claim names', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage({ currentDepth: 5 })]);
    claimRows.mockResolvedValue([
      claimRow('settled', ITransactionStatus.Completed, { 'payback-1': 1 }),
      claimRow('in-flight', ITransactionStatus.GeneratingTransaction, { 'payback-2': 2 }),
      // A row restored from a backup is whatever its author wrote, and holds no round.
      claimRow('restored', ITransactionStatus.Completed, { 'backup-3': 3 }, { restoredFromBackup: true }),
      // A partly deduplicated batch records the round of a note another row took; this row holds only its own.
      {
        ...claimRow('partial', ITransactionStatus.Queued, { 'payback-4': 4, 'elsewhere-5': 5 }),
        noteIds: ['payback-4']
      }
    ]);

    const result = await classify([
      note('copy-1', [1n, 77n, 1n, 0n]),
      note('payback-2', [5n, 77n, 2n, 0n]),
      note('copy-2', [1n, 77n, 2n, 0n]),
      note('payback-3', [5n, 77n, 3n, 0n]),
      note('copy-4', [1n, 77n, 4n, 0n]),
      note('payback-5', [5n, 77n, 5n, 0n])
    ]);

    expect(claimRowsReadFor).toHaveBeenCalledWith(['swap-1']);
    expect(paybackIds(result).sort()).toEqual(['payback-2', 'payback-3', 'payback-5']);
  });

  it('keeps the note a failed claim named, and both named notes once another claim holds that round', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage({ currentDepth: 1 })]);
    const failed = claimRow('failed', ITransactionStatus.Failed, { 'payback-1': 1 });
    claimRows.mockResolvedValue([failed]);
    const notes = [note('payback-1', [5n, 77n, 1n, 0n]), note('copy-1', [1n, 77n, 1n, 0n])];

    // The failed claim named payback-1, so that note stays and the unnamed copy is an ordinary payment.
    expect(paybackIds(await classify(notes))).toEqual(['payback-1']);

    // A later claim named the copy as well. Both named notes stay; the new unnamed copy does not.
    claimRows.mockResolvedValue([failed, claimRow('copy-claim', ITransactionStatus.Queued, { 'copy-1': 1 })]);
    const later = [...notes, note('copy-1b', [1n, 77n, 1n, 0n])];

    expect(paybackIds(await classify(later)).sort()).toEqual(['copy-1', 'payback-1']);
  });

  // A payback of `amount` requested-asset units at fill round `depth` of order 77, which asks 50.
  const paying = (id: string, depth: number, amount: string) => ({
    ...note(id, [5n, 77n, BigInt(depth), 0n]),
    assets: [{ faucetId: 'requested', amount }]
  });
  // Rounds 1 and 2 filled 30 of the 50 asked.
  const filledThirty = () => filledLineage({ state: 0, currentDepth: 2, remainingRequested: '20' });

  it('leaves every unheld payback of an order whose paybacks fall short of its fill as an ordinary payment', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledThirty()]);
    const notes = [paying('copy-1', 1, '1'), paying('payback-2', 2, '20')];

    const classified = await classify(notes);
    expect(classified.get('copy-1')).toEqual(expect.objectContaining({ role: 'payback', coverageShort: true }));
    expect(classified.get('payback-2')).toEqual(expect.objectContaining({ role: 'payback', coverageShort: true }));
    const snapshot = await settlementSnapshot(notes);
    expect(snapshot.classified.has('copy-1')).toBe(false);
    expect(snapshot.classified.has('payback-2')).toBe(false);

    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue(notes);
    const result = await settleSwapOrders('account-1', false);

    expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    expect(result.managedNoteIds).toEqual(new Set());
  });

  it('logs once when paybacks fall short of the fill', async () => {
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledThirty()]);
      const notes = [paying('copy-1', 1, '1'), paying('payback-2', 2, '20')];
      const line = '[swap-settlement] paybacks fall short of the fill';
      const shortLogs = () => debug.mock.calls.filter(call => call[0] === line);

      await settlementSnapshot(notes);
      await settlementSnapshot(notes);
      expect(shortLogs()).toEqual([[line, '77']]);

      // A later snapshot that keeps the paybacks forgets the order, so the next shortfall logs once more.
      await settlementSnapshot([paying('covered', 1, '30')]);
      expect(shortLogs()).toEqual([[line, '77']]);
      await settlementSnapshot(notes);
      expect(shortLogs()).toEqual([
        [line, '77'],
        [line, '77']
      ]);
    } finally {
      debug.mockRestore();
    }
  });

  it('settles a later round on its own once the claims here recorded the earlier rounds', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledThirty()]);
    claimRows.mockResolvedValue([
      claimRow('settled', ITransactionStatus.Completed, { 'payback-1': 1 }, {}, { 'payback-1': '10' })
    ]);

    expect(paybackIds(await classify([paying('payback-2', 2, '20')]))).toEqual(['payback-2']);
  });

  it('counts a round whose claim recorded no amount as paying nothing', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledThirty()]);
    claimRows.mockResolvedValue([claimRow('settled', ITransactionStatus.Completed, { 'payback-1': 1 }, {}, null)]);

    const noRecordedAmount = [paying('payback-2', 2, '20')];
    expect((await classify(noRecordedAmount)).get('payback-2')).toEqual(
      expect.objectContaining({ role: 'payback', coverageShort: true })
    );
    expect((await settlementSnapshot(noRecordedAmount)).classified.has('payback-2')).toBe(false);

    claimRows.mockResolvedValue([
      claimRow('settled', ITransactionStatus.Completed, { 'payback-1': 1 }, {}, { 'payback-1': 'ten' })
    ]);

    const unparsedAmount = [paying('payback-2', 2, '20')];
    expect((await classify(unparsedAmount)).get('payback-2')).toEqual(
      expect.objectContaining({ role: 'payback', coverageShort: true })
    );
    expect((await settlementSnapshot(unparsedAmount)).classified.has('payback-2')).toBe(false);
  });

  it('settles an over-fill', async () => {
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([filledLineage({ state: 1, currentDepth: 1, remainingRequested: '0' })]);

    expect(paybackIds(await classify([paying('payback-1', 1, '60')]))).toEqual(['payback-1']);
  });

  it('settles no unheld payback of a reclaimed order, and keeps the one a live claim holds', async () => {
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage({ state: 2, currentDepth: 3 })]);
    claimRows.mockResolvedValue([
      claimRow('live', ITransactionStatus.Queued, { 'payback-1': 1 }, {}, { 'payback-1': '10' })
    ]);

    const reclaimed = [paying('payback-1', 1, '10'), paying('payback-2', 2, '20')];
    const classified = await classify(reclaimed);
    expect(classified.get('payback-1')).toEqual(expect.objectContaining({ role: 'payback' }));
    expect(classified.get('payback-1')?.coverageShort).toBeUndefined();
    expect(classified.get('payback-2')).toEqual(expect.objectContaining({ role: 'payback', coverageShort: true }));
    expect(paybackIds((await settlementSnapshot(reclaimed)).classified)).toEqual(['payback-1']);
  });

  it("records each payback's round on its claim, merged into the round record of a claim that already held one", async () => {
    const paybacks = [consumable('payback-a', 'payback', 'filled'), consumable('payback-b', 'payback', 'filled')];
    paybacks[1]!.swapOrder.depth = 2;

    await reconcileSwapOrderNotes('account-1', paybacks, false, 150);

    expect(jest.mocked(initiateConsumeNotesTransaction).mock.calls[0]![8]).toEqual(
      expect.objectContaining({ swapPaybackDepths: { 'payback-a': 1, 'payback-b': 2 } })
    );
    const tagWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const winner = {
      type: 'consume',
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapPaybackDepths: { 'payback-0': 1 } }
    };
    tagWriter(winner);
    expect(winner.extraInputs.swapPaybackDepths).toEqual({ 'payback-0': 1, 'payback-a': 1, 'payback-b': 2 });
  });

  it("records each payback's amount on its claim, merged into the amounts of a claim that already held one", async () => {
    const paybacks = [consumable('payback-a', 'payback', 'filled'), consumable('payback-b', 'payback', 'filled')];
    paybacks[0]!.amount = '50';
    paybacks[1]!.swapOrder.depth = 2;
    paybacks[1]!.amount = '30';

    await reconcileSwapOrderNotes('account-1', paybacks, false, 150);

    expect(jest.mocked(initiateConsumeNotesTransaction).mock.calls[0]![8]).toEqual(
      expect.objectContaining({ swapPaybackAmounts: { 'payback-a': '50', 'payback-b': '30' } })
    );
    const tagWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const winner = {
      type: 'consume',
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapPaybackAmounts: { 'payback-0': '7' } }
    };
    tagWriter(winner);
    expect(winner.extraInputs.swapPaybackAmounts).toEqual({ 'payback-0': '7', 'payback-a': '50', 'payback-b': '30' });
  });

  it('records no payback amounts on a tip reclaim', async () => {
    const tip = consumable('tip', 'tip', 'reclaimed');

    await reconcileSwapOrderNotes('account-1', [tip], false, 300);

    const link = jest.mocked(initiateConsumeNotesTransaction).mock.calls[0]![8];
    expect(link).toEqual(expect.objectContaining({ swapSettleKind: 'reclaim' }));
    expect(link).not.toHaveProperty('swapPaybackAmounts');
  });

  it('classifies multiple orders from one snapshot and skips missing entries', async () => {
    toArray.mockResolvedValue([
      tx(),
      tx({ id: 'swap-2', extraInputs: { ...tx().extraInputs, orderId: 88n } }),
      tx({ id: 'missing', extraInputs: { ...tx().extraInputs, orderId: 99n } })
    ]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip-77',
        currentDepth: 2,
        state: 0,
        remainingOffered: '10',
        remainingRequested: '20'
      },
      {
        orderId: '88',
        currentTipNoteId: 'tip-88',
        currentDepth: 3,
        state: 2,
        remainingOffered: '0',
        remainingRequested: '0'
      }
    ]);
    // A reclaim leaves no record of the fill, so order 88's payback is one only at a round a claim holds.
    claimRows.mockResolvedValue([
      {
        ...claimRow('live', ITransactionStatus.Queued, { 'payback-88': 1 }),
        extraInputs: { swapOrderTxId: 'swap-2', swapSettleKind: 'settle', swapPaybackDepths: { 'payback-88': 1 } }
      }
    ]);
    const result = await withWasmClientLock(hold =>
      classifySwapOrderNotes(
        [note('tip-77'), note('tip-88'), note('payback-88', [0n, 88n, 1n, 0n]), note('absent', [0n, 99n, 1n, 0n])],
        'account-1',
        undefined,
        hold
      )
    );
    expect(midenClientProxy.getPswapLineages).toHaveBeenCalledTimes(1);
    expect(result.get('tip-77')).toEqual(
      expect.objectContaining({ orderId: '77', role: 'tip', lineageState: 'active' })
    );
    expect(result.get('tip-88')).toEqual(
      expect.objectContaining({ orderId: '88', role: 'tip', lineageState: 'reclaimed' })
    );
    expect(result.get('payback-88')).toEqual(expect.objectContaining({ orderId: '88', role: 'payback', depth: 1 }));
    expect(result.has('absent')).toBe(false);
  });

  // The fill target labels the receipt only; reclaim follows the lineage, or a solver that fills an
  // order exactly to its target strands the remainder on a publicly fillable note.
  it.each([
    // 50 requested at 5 bps: the target is ceil(50 × 0.9995) = 50.
    ['at its fill target', { slippageBps: 5 }, '0'],
    // 5000 requested at 100 bps: the target is 4950.
    ['inside the slippage of a larger order', { requestedAmount: 5000n, slippageBps: 100 }, '50']
  ])('reads an open lineage %s as active', async (_case, extra, remainingRequested) => {
    toArray.mockResolvedValue([tx({ extraInputs: { ...tx().extraInputs, ...extra } })]);
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([
        { orderId: '77', currentTipNoteId: 'tip', currentDepth: 1, state: 0, remainingOffered: '1', remainingRequested }
      ]);
    const result = await withWasmClientLock(hold =>
      classifySwapOrderNotes([note('tip')], 'account-1', undefined, hold)
    );
    expect(result.get('tip')).toEqual(expect.objectContaining({ lineageState: 'active' }));
  });

  it('claims the payback of an expired order that reached its fill target, then reclaims its tip', async () => {
    // 5000 requested at 100 bps: 4950 arrived, which is the target, and 50 is still on the tip.
    toArray.mockResolvedValue([tx({ extraInputs: { ...tx().extraInputs, requestedAmount: 5000n, slippageBps: 100 } })]);
    const lineage = { orderId: '77', currentTipNoteId: 'tip', currentDepth: 2, state: 0 };
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([{ ...lineage, remainingOffered: '1', remainingRequested: '50' }]);
    const paidTarget = { ...note('payback', [0n, 77n, 1n, 0n]), assets: [{ faucetId: 'requested', amount: '4950' }] };
    const classified = await withWasmClientLock(hold =>
      classifySwapOrderNotes([note('tip'), paidTarget], 'account-1', undefined, hold)
    );
    const tip = { ...consumable('tip', 'tip'), swapOrder: classified.get('tip')! };
    const payback = { ...consumable('payback', 'payback'), swapOrder: classified.get('payback')! };
    (initiateConsumeNotesTransaction as jest.Mock)
      .mockResolvedValueOnce('consume-payback')
      .mockResolvedValueOnce('consume-tip');

    await reconcileSwapOrderNotes('account-1', [tip, payback], false, 300);

    expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls).toEqual([
      ['account-1', [payback], false, ...SETTLE],
      ['account-1', [tip], false, ...RECLAIM]
    ]);
    // The first read is classification's, of the order's payback claims; the first write is the expiry stamp.
    expect(Repo.transactions.where).toHaveBeenNthCalledWith(2, { id: 'swap-1' });
    const expiryWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const swapRow: Record<string, unknown> = tx();
    expiryWriter(swapRow);
    expect(swapRow.extraInputs).toEqual(expect.objectContaining({ expiryTriggeredAt: 300 }));
  });

  it("in-process settlement hands the queue each note's first asset and whether it carries more", async () => {
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([
      {
        ...note('token-payback', [999n, 77n, 1n, 0n]),
        assets: [{ faucetId: 'requested', amount: '35' }]
      },
      {
        ...note('two-asset-remainder'),
        assets: [
          { faucetId: 'offered-token', amount: '15' },
          { faucetId: 'native-fee-token', amount: '5' }
        ]
      },
      { ...note('later-payback', [999n, 77n, 2n, 0n]), assets: [{ faucetId: 'requested', amount: '7' }] }
    ]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'two-asset-remainder',
        currentDepth: 2,
        state: 0,
        remainingOffered: '15',
        remainingRequested: '15'
      }
    ]);

    const result = await settleSwapOrders('account-1', false);

    // The notes of one row are in id order (the claim chunks are stable across ticks, #1644).
    expect(jest.mocked(initiateConsumeNotesTransaction).mock.calls).toEqual([
      [
        'account-1',
        [
          expect.objectContaining({
            id: 'later-payback',
            faucetId: 'requested',
            amount: '7',
            carriesMoreAssets: false
          }),
          expect.objectContaining({
            id: 'token-payback',
            faucetId: 'requested',
            amount: '35',
            carriesMoreAssets: false
          })
        ],
        false,
        ...SETTLE
      ],
      [
        'account-1',
        [
          expect.objectContaining({
            id: 'two-asset-remainder',
            faucetId: 'offered-token',
            amount: '15',
            carriesMoreAssets: true
          })
        ],
        false,
        ...RECLAIM
      ]
    ]);
    expect(result.managedNoteIds).toEqual(new Set(['token-payback', 'two-asset-remainder', 'later-payback']));
  });

  it('leaves partial-fill paybacks untouched while active and unexpired', async () => {
    await reconcileSwapOrderNotes(
      'account-1',
      [consumable('tip', 'tip'), consumable('payback', 'payback')],
      false,
      219
    );

    expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
  });

  it('reproduces and closes the zero-fill expiry gap by reclaiming the depth-0 output note', async () => {
    toArray.mockResolvedValue([tx({ outputNoteIds: ['zero-fill-tip'] })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'zero-fill-tip',
        currentDepth: 0,
        state: 0,
        remainingOffered: '50',
        remainingRequested: '50'
      }
    ]);

    const result = await settleSwapOrders('account-1', true);

    // A live order's note is never read from the node: the flag goes down false (#1487).
    expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledWith(
      'account-1',
      'zero-fill-tip',
      expect.any(Function),
      { allowNodeNote: false }
    );
    expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({
        id: 'zero-fill-tip',
        faucetId: 'offer',
        amount: expect.any(String),
        swapOrder: expect.objectContaining({ depth: 0, role: 'tip', lineageState: 'active' })
      }),
      new Uint8Array([1, 4, 7, 6]),
      'swap-1',
      true,
      undefined
    );
    expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    expect(result).toEqual({
      queuedTransactionIds: ['consume-zero-fill'],
      managedNoteIds: new Set(['zero-fill-tip'])
    });
    // The expiry intent is durable before the queue write.
    expect(modify.mock.invocationCallOrder[0]).toBeLessThan(
      (initiatePswapReclaimTransaction as jest.Mock).mock.invocationCallOrder[0]!
    );
  });

  it('reclaims the order note of an expired swap a verified landing completed from the order its landing decided', async () => {
    const orderNote = `0x${'ab'.repeat(32)}`;
    const landed: ITransaction = {
      id: 'swap-1',
      type: 'swap',
      status: ITransactionStatus.Failed,
      accountId: 'account-1',
      faucetId: 'offer',
      amount: 50n,
      initiatedAt: 10,
      completedAt: 100,
      displayIcon: 'FAILED',
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        landedOrder: { orderId: '77', expiresAt: 220, noteId: orderNote }
      }
    };
    applyVerifiedLanding(landed);
    toArray.mockResolvedValue([landed]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: orderNote,
        currentDepth: 0,
        state: 0,
        remainingOffered: '50',
        remainingRequested: '50'
      }
    ]);

    await settleSwapOrders('account-1', true);

    expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledWith(
      'account-1',
      orderNote,
      expect.any(Function),
      { allowNodeNote: false }
    );
    expect(initiatePswapReclaimTransaction).toHaveBeenCalledTimes(1);
  });

  it('a zero-fill reclaim of a non-native token meets the fee gate as a known single asset', async () => {
    toArray.mockResolvedValue([tx({ faucetId: 'non-native-offer', outputNoteIds: ['zero-fill-token-tip'] })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'zero-fill-token-tip',
        currentDepth: 0,
        state: 0,
        remainingOffered: '50',
        remainingRequested: '50'
      }
    ]);

    await settleSwapOrders('account-1', true);

    expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({
        id: 'zero-fill-token-tip',
        faucetId: 'non-native-offer',
        amount: '50',
        carriesMoreAssets: false
      }),
      new Uint8Array([1, 4, 7, 6]),
      'swap-1',
      true,
      undefined
    );
  });

  it.each([
    ['unexpired', 0, 0, Number.MAX_SAFE_INTEGER],
    ['partial-fill', 0, 1, 1],
    ['fully-filled', 1, 0, 1],
    ['already-reclaimed', 2, 0, 1]
  ])('does not build a depth-0 output reclaim for %s lineage state', async (_label, state, currentDepth, expiresAt) => {
    toArray.mockResolvedValue([tx({ outputNoteIds: ['tip'], extraInputs: { ...tx().extraInputs, expiresAt } })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'tip',
        currentDepth,
        state,
        remainingOffered: '50',
        remainingRequested: '50'
      }
    ]);

    await settleSwapOrders('account-1');

    expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
    expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
  });

  it('skips a locally unavailable zero-fill output without blocking the settlement pass', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    toArray.mockResolvedValue([tx({ outputNoteIds: ['missing-output'] })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
      {
        orderId: '77',
        currentTipNoteId: 'missing-output',
        currentDepth: 0,
        state: 0,
        remainingOffered: '50',
        remainingRequested: '50'
      }
    ]);
    jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValueOnce(new Error('not tracked'));

    await expect(settleSwapOrders('account-1')).resolves.toEqual({
      queuedTransactionIds: [],
      managedNoteIds: new Set()
    });

    expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      '[Swap] Could not prepare zero-fill reclaim for order 77:',
      expect.any(Error)
    );
  });

  const zeroFillLineage = (currentTipNoteId: string) => ({
    orderId: '77',
    currentTipNoteId,
    currentDepth: 0,
    state: 0,
    remainingOffered: '50',
    remainingRequested: '50'
  });

  it("builds no reclaim for a tip that is not one of the order's own output notes", async () => {
    // A lineage the store maps wrongly names another order's note; cancelling it would take back the wrong offer.
    toArray.mockResolvedValue([tx({ outputNoteIds: ['own-pswap-note'] })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([zeroFillLineage('another-orders-note')]);

    await settleSwapOrders('account-1');

    expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
    expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['queued', { liveOrCompleted: { id: 'reclaim-row', status: ITransactionStatus.Queued } }],
    ['completed', { liveOrCompleted: { id: 'reclaim-row', status: ITransactionStatus.Completed } }],
    ['backing off', { backingOff: { id: 'reclaim-row', status: ITransactionStatus.Failed } }]
  ])('builds no second reclaim while the tip has a %s reclaim row', async (_label, coverage) => {
    toArray.mockResolvedValue([tx({ outputNoteIds: ['zero-fill-tip'] })]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([zeroFillLineage('zero-fill-tip')]);
    mockNoteClaimCoverage.mockResolvedValueOnce({ rows: Object.values(coverage), ...coverage });

    await settleSwapOrders('account-1', false);

    expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
    expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
    expect(mockNoteClaimCoverage).toHaveBeenCalledWith('account-1', 'zero-fill-tip', expect.any(Number));
  });

  it('lets a trap from the cancel-request build reach the hold, so the lock retires the client', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([zeroFillLineage('zero-fill-tip'), { ...zeroFillLineage('second-tip'), orderId: '88' }]);
    jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValueOnce(trap);
    const orders = [
      tx({ outputNoteIds: ['zero-fill-tip'] }),
      tx({ id: 'swap-2', outputNoteIds: ['second-tip'], extraInputs: { ...tx().extraInputs, orderId: 88n } })
    ];

    await expect(
      withWasmClientLock(hold => classifySwapSettlementSnapshot([], 'account-1', orders as never, hold, 300))
    ).rejects.toBe(trap);

    // The trapped client is not asked for the next order's request.
    expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an offscreen abort', () => new OperationAbortedError('op-1', 'deadline')],
    ['a terminated client', () => new Error('Client terminated')],
    ['a terminated inner client', () => new Error('WebClient terminated')]
  ])('ends the pass on %s from the cancel-request build, asking the dead client nothing more', async (_label, kill) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = kill();
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([zeroFillLineage('zero-fill-tip'), { ...zeroFillLineage('second-tip'), orderId: '88' }]);
    jest.mocked(midenClientProxy.buildPswapCancelRequest).mockImplementation(async (_accountId, noteId) => {
      if (noteId === 'zero-fill-tip') throw error;
      return new Uint8Array([8, 8]);
    });
    const orders = [
      tx({ outputNoteIds: ['zero-fill-tip'] }),
      tx({ id: 'swap-2', outputNoteIds: ['second-tip'], extraInputs: { ...tx().extraInputs, orderId: 88n } })
    ];

    await expect(
      withWasmClientLock(hold => classifySwapSettlementSnapshot([], 'account-1', orders as never, hold, 300))
    ).rejects.toBe(error);

    expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(1);
    expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalledWith(
      'account-1',
      'second-tip',
      expect.any(Function),
      expect.anything()
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('never treats a pre-upgrade order without an explicit expiresAt as expired', async () => {
    toArray.mockResolvedValue([
      tx({
        completedAt: 100,
        extraInputs: {
          requestedFaucetId: 'requested',
          requestedAmount: 50n,
          orderId: 77n
        }
      })
    ]);

    // Far past completedAt + any fabricated default — must still not reclaim.
    await reconcileSwapOrderNotes(
      'account-1',
      [consumable('tip', 'tip'), consumable('payback', 'payback')],
      false,
      10_000
    );

    expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
  });

  describe('an order with Auto accept off (#2635)', () => {
    const manualOrder = (extraInputs: Record<string, unknown> = {}) =>
      tx({
        outputNoteIds: ['zero-fill-tip'],
        extraInputs: {
          requestedFaucetId: 'requested',
          requestedAmount: 50n,
          orderId: 77n,
          expiresAt: 220,
          autoConsume: false,
          ...extraInputs
        }
      });
    const manualNote = (...args: Parameters<typeof consumable>) => {
      const base = consumable(...args);
      return { ...base, swapOrder: { ...base.swapOrder, autoConsume: false } };
    };

    it('returns the unfilled remainder at expiry and leaves the payback for the user', async () => {
      toArray.mockResolvedValue([manualOrder()]);
      const tip = manualNote('tip', 'tip');

      await reconcileSwapOrderNotes('account-1', [tip, manualNote('payback', 'payback')], false, 220);

      expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls).toEqual([
        ['account-1', [tip], false, ...RECLAIM]
      ]);
    });

    it('leaves every note alone before the expiry', async () => {
      toArray.mockResolvedValue([manualOrder()]);

      await reconcileSwapOrderNotes(
        'account-1',
        [manualNote('tip', 'tip'), manualNote('payback', 'payback')],
        false,
        219
      );

      expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();
    });

    it('claims no payback and stamps no expiry intent on an order that filled', async () => {
      toArray.mockResolvedValue([manualOrder()]);

      await reconcileSwapOrderNotes('account-1', [manualNote('payback', 'payback', 'filled')], false, 220);

      expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();
    });

    it('reclaims the order note of a zero-fill order at expiry', async () => {
      toArray.mockResolvedValue([manualOrder()]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
        {
          orderId: '77',
          currentTipNoteId: 'zero-fill-tip',
          currentDepth: 0,
          state: 0,
          remainingOffered: '50',
          remainingRequested: '50'
        }
      ]);

      const result = await settleSwapOrders('account-1', true);

      expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
        'account-1',
        expect.objectContaining({ id: 'zero-fill-tip', faucetId: 'offer' }),
        new Uint8Array([1, 4, 7, 6]),
        'swap-1',
        true,
        undefined
      );
      expect(result.queuedTransactionIds).toEqual(['consume-zero-fill']);
    });

    it('drops the expiry intent when a solver filled the order before the return landed', async () => {
      const stamped = manualOrder({ expiryTriggeredAt: 220 });
      toArray.mockResolvedValue([stamped]);
      modify.mockImplementationOnce(async writer => {
        if (typeof writer === 'function') writer(stamped);
        return 1;
      });

      await reconcileSwapOrderNotes('account-1', [manualNote('payback', 'payback', 'filled')], false, 230);

      expect(stamped.extraInputs).not.toHaveProperty('expiryTriggeredAt');
      expect(stamped.extraInputs).toMatchObject({ orderId: 77n, expiresAt: 220, autoConsume: false });
      expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    });

    it('clears expiryTriggeredAt from authoritative filled lineage when no tip or open reclaim remains', async () => {
      const stamped = manualOrder({ expiryTriggeredAt: 220 });
      toArray.mockResolvedValue([stamped]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
        filledLineage(),
        {
          orderId: '88',
          currentTipNoteId: 'active-tip',
          currentDepth: 0,
          state: 0,
          remainingOffered: '50',
          remainingRequested: '50'
        }
      ]);
      modify.mockImplementationOnce(async writer => {
        if (typeof writer === 'function') writer(stamped);
        return 1;
      });

      await settleSwapOrders('account-1', false);

      expect(stamped.extraInputs).not.toHaveProperty('expiryTriggeredAt');
      expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();

      const lockedSnapshot = await withWasmClientLock(hold =>
        classifySwapSettlementSnapshot([], 'account-1', [stamped] as never, hold, 230, false)
      );
      expect(lockedSnapshot.filledOrderIds).toEqual(new Set(['77']));
    });

    it('keeps expiryTriggeredAt while a tip note or open reclaim consume remains', async () => {
      const withTip = manualOrder({ expiryTriggeredAt: 220 });
      toArray.mockResolvedValue([withTip]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([note('tip-2')]);
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage({ currentTipNoteId: 'tip-2' })]);
      modify.mockImplementation(async writer => {
        const where: unknown = jest.mocked(Repo.transactions.where).mock.calls.at(-1)?.[0];
        if (typeof where === 'object' && where !== null && 'id' in where && where.id === 'swap-1') {
          if (typeof writer === 'function') writer(withTip);
        }
        return 1;
      });
      try {
        await settleSwapOrders('account-1', false);

        expect(withTip.extraInputs).toHaveProperty('expiryTriggeredAt', 220);
        expect(Repo.transactions.where).not.toHaveBeenCalledWith({ id: 'swap-1' });

        modify.mockClear();
        const withOpenReclaim = manualOrder({ expiryTriggeredAt: 220 });
        const openReclaim = {
          id: 'reclaim-open',
          type: 'consume',
          status: ITransactionStatus.Unconfirmed,
          extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
        };
        toArray.mockResolvedValue([withOpenReclaim, openReclaim]);
        jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
        jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([filledLineage()]);

        await settleSwapOrders('account-1', false);

        expect(withOpenReclaim.extraInputs).toHaveProperty('expiryTriggeredAt', 220);
        expect(modify).not.toHaveBeenCalled();
      } finally {
        modify.mockImplementation(async () => 1);
      }
    });

    it('skips repairSettlementStamp on terminal or untriggered manual orders and reads swapOrderTxId once on open reclaim', async () => {
      const swapOrderTxIdQueries = () =>
        jest
          .mocked(Repo.transactions.where)
          .mock.calls.filter(call => (call[0] as unknown) === 'extraInputs.swapOrderTxId').length;

      // Already reclaimed (with expiryTriggeredAt set, not filled).
      toArray.mockResolvedValue([manualOrder({ expiryTriggeredAt: 220, reclaimedAt: 250 })]);
      await reconcileSwapOrderNotes('account-1', [], false, 260);
      expect(swapOrderTxIdQueries()).toBe(0);

      // Untriggered (no expiryTriggeredAt, no reclaimedAt, not filled).
      jest.mocked(Repo.transactions.where).mockClear();
      toArray.mockResolvedValue([manualOrder()]);
      await reconcileSwapOrderNotes('account-1', [], false, 260);
      expect(swapOrderTxIdQueries()).toBe(0);

      // Filled via filledOrderIds (expiryTriggeredAt cleared or absent).
      jest.mocked(Repo.transactions.where).mockClear();
      toArray.mockResolvedValue([manualOrder()]);
      await reconcileSwapOrderNotes('account-1', [], false, 260, undefined, undefined, undefined, new Set(['77']));
      expect(swapOrderTxIdQueries()).toBe(0);

      // Filled via a manual payback note in allOrderNotes (expiryTriggeredAt absent).
      jest.mocked(Repo.transactions.where).mockClear();
      toArray.mockResolvedValue([manualOrder()]);
      await reconcileSwapOrderNotes('account-1', [manualNote('payback', 'payback', 'filled')], false, 260);
      expect(swapOrderTxIdQueries()).toBe(0);

      // Filled manual order with expiryTriggeredAt still set and an open reclaim consume queries swapOrderTxId once.
      jest.mocked(Repo.transactions.where).mockClear();
      const withOpenReclaim = manualOrder({ expiryTriggeredAt: 220 });
      const openReclaim = {
        id: 'reclaim-open',
        type: 'consume',
        status: ITransactionStatus.Unconfirmed,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      };
      toArray.mockResolvedValue([withOpenReclaim, openReclaim]);
      await reconcileSwapOrderNotes('account-1', [], false, 260, undefined, undefined, undefined, new Set(['77']));
      expect(swapOrderTxIdQueries()).toBe(1);
      expect(withOpenReclaim.extraInputs).toHaveProperty('expiryTriggeredAt', 220);

      // Triggered manual order missing reclaimedAt still repairs reclaimedAt from completed reclaim consume.
      jest.mocked(Repo.transactions.where).mockClear();
      const needsHeal = manualOrder({ expiryTriggeredAt: 220 });
      const completedReclaim = {
        id: 'reclaim-done',
        type: 'consume',
        status: ITransactionStatus.Completed,
        completedAt: 260,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      };
      toArray.mockResolvedValue([needsHeal, completedReclaim]);
      modify.mockImplementationOnce(async writer => {
        if (typeof writer === 'function') writer(needsHeal);
        return 1;
      });
      await reconcileSwapOrderNotes('account-1', [], false, 270);
      expect(swapOrderTxIdQueries()).toBe(1);
      expect(needsHeal.extraInputs).toHaveProperty('reclaimedAt', 260);
    });
  });

  it('settles every accumulated payback, but not the tip, after a full fill', async () => {
    const payback0 = consumable('payback-0', 'payback', 'filled');
    const payback1 = consumable('payback-1', 'payback', 'filled');
    await reconcileSwapOrderNotes('account-1', [consumable('tip', 'tip', 'filled'), payback0, payback1], false, 150);

    expect(initiateConsumeNotesTransaction).toHaveBeenCalledTimes(1);
    expect(initiateConsumeNotesTransaction).toHaveBeenCalledWith('account-1', [payback0, payback1], false, ...SETTLE);
    // One row covers the whole kind, so its completion may stamp the order.
    expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls[0][8]).toEqual({
      swapOrderTxId: 'swap-1',
      swapSettleKind: 'settle',
      swapPaybackDepths: { 'payback-0': 1, 'payback-1': 1 },
      swapPaybackAmounts: { 'payback-0': '50', 'payback-1': '50' }
    });
  });

  it('claims the paybacks of one order at most MAX_NOTES_PER_UNATTENDED_CLAIM to a row, in a stable order (#1644)', async () => {
    const paybacks = Array.from({ length: 9 }, (_, i) => consumable(`payback-${i}`, 'payback', 'filled'));
    // Handed over in reverse, so the chunking (not the caller) decides which notes share a row.
    const tip = consumable('tip', 'tip', 'filled');
    (initiateConsumeNotesTransaction as jest.Mock)
      .mockResolvedValueOnce('consume-a')
      .mockResolvedValueOnce('consume-b');

    await reconcileSwapOrderNotes('account-1', [tip, ...[...paybacks].reverse()], false, 150);

    // 63 paybacks of one order went into one consume whose on-device proof overran the extension's write deadline on
    // every attempt; now a set over the cap is several rows, and a repeated tick sorts them the same way so the dedup
    // covers each whole chunk.
    expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls).toEqual([
      ['account-1', paybacks.slice(0, 8), false, ...SETTLE],
      ['account-1', paybacks.slice(8), false, ...SETTLE]
    ]);
    // Every chunk is linked to the order in its insert and marked partial, so history suppresses each and none of
    // them alone stamps the order.
    for (const call of (initiateConsumeNotesTransaction as jest.Mock).mock.calls) {
      expect(call[8]).toEqual({
        swapOrderTxId: 'swap-1',
        swapSettleKind: 'settle',
        swapSettlePartial: true,
        swapPaybackDepths: paybackDepthsOf(call[1]),
        swapPaybackAmounts: paybackAmountsOf(call[1])
      });
    }
    expect(Repo.transactions.where).toHaveBeenNthCalledWith(1, { id: 'consume-a' });
    expect(Repo.transactions.where).toHaveBeenNthCalledWith(2, { id: 'consume-b' });
    expect(modify).toHaveBeenCalledTimes(2);
  });

  it('falls back to the swap row delegate preference when no delegate flag is passed', async () => {
    toArray.mockResolvedValue([tx({ delegateTransaction: true })]);
    const payback = consumable('payback', 'payback', 'filled');

    await reconcileSwapOrderNotes('account-1', [payback], undefined, 150);

    expect(initiateConsumeNotesTransaction).toHaveBeenCalledWith('account-1', [payback], true, ...SETTLE);
  });

  it('marks every row of an expired order partial when its paybacks need more than one claim (#1644)', async () => {
    const paybacks = Array.from({ length: 9 }, (_, i) => consumable(`payback-${i}`, 'payback'));
    const tip = consumable('tip', 'tip');
    (initiateConsumeNotesTransaction as jest.Mock)
      .mockResolvedValueOnce('consume-a')
      .mockResolvedValueOnce('consume-b')
      .mockResolvedValueOnce('consume-tip');

    await reconcileSwapOrderNotes('account-1', [tip, ...paybacks], true, 220);

    // A lone tip row that stamped Reclaimed on completion would leave the order Reclaimed for good: the payback
    // chunks never stamp, and the repair runs only while both stamps are absent.
    expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls.map(call => call[8])).toEqual([
      {
        swapOrderTxId: 'swap-1',
        swapSettleKind: 'settle',
        swapSettlePartial: true,
        swapPaybackDepths: paybackDepthsOf(paybacks.slice(0, 8)),
        swapPaybackAmounts: paybackAmountsOf(paybacks.slice(0, 8))
      },
      {
        swapOrderTxId: 'swap-1',
        swapSettleKind: 'settle',
        swapSettlePartial: true,
        swapPaybackDepths: paybackDepthsOf(paybacks.slice(8)),
        swapPaybackAmounts: paybackAmountsOf(paybacks.slice(8))
      },
      { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim', swapSettlePartial: true }
    ]);
  });

  it('persists expiry intent before queueing, and never batches the still-fillable tip with the paybacks', async () => {
    const tip = consumable('tip', 'tip');
    const payback = consumable('payback', 'payback');
    (initiateConsumeNotesTransaction as jest.Mock)
      .mockResolvedValueOnce('consume-payback')
      .mockResolvedValueOnce('consume-tip');

    await reconcileSwapOrderNotes('account-1', [tip, payback], true, 220);

    // One consume per role, paybacks first. A Miden transaction is atomic and an
    // expired order's tip is still publicly fillable, so a solver that fills it
    // would fail a combined batch — and the #215 backoff gate, which counts a
    // note's failures through the shared batch row, would then throttle the
    // payback claim (funds already delivered to this account) for 5, 10, 20 …
    // minutes.
    expect((initiateConsumeNotesTransaction as jest.Mock).mock.calls).toEqual([
      ['account-1', [payback], true, ...SETTLE],
      ['account-1', [tip], true, ...RECLAIM]
    ]);
    // Three writes: the expiry intent on the swap row, then one settlement tag
    // per queued consume row.
    expect(modify).toHaveBeenCalledTimes(3);
    expect(modify.mock.invocationCallOrder[0]).toBeLessThan(
      (initiateConsumeNotesTransaction as jest.Mock).mock.invocationCallOrder[0]!
    );
  });

  it('tags the payback consume settle and the tip consume reclaim, each on its own row', async () => {
    (initiateConsumeNotesTransaction as jest.Mock)
      .mockResolvedValueOnce('consume-payback')
      .mockResolvedValueOnce('consume-tip');

    await reconcileSwapOrderNotes('account-1', [consumable('tip', 'tip'), consumable('payback', 'payback')], true, 220);

    // where() call 1 is the expiry-intent write on the swap row; 2 and 3 are the
    // two settlement tags, in queueing order.
    expect(Repo.transactions.where).toHaveBeenNthCalledWith(2, { id: 'consume-payback' });
    expect(Repo.transactions.where).toHaveBeenNthCalledWith(3, { id: 'consume-tip' });

    const tagsWrittenBy = (modifyCall: number) => {
      const tagWriter = modify.mock.calls[modifyCall]![0] as unknown as (tx: {
        type: string;
        extraInputs?: Record<string, unknown>;
      }) => void;
      const consumeRow = { type: 'consume', extraInputs: undefined as Record<string, unknown> | undefined };
      tagWriter(consumeRow);
      return consumeRow.extraInputs;
    };
    expect(tagsWrittenBy(1)).toEqual({
      swapOrderTxId: 'swap-1',
      swapSettleKind: 'settle',
      swapPaybackDepths: { payback: 1 },
      swapPaybackAmounts: { payback: '50' }
    });
    // The unfilled remainder is a reclaim — and now that it has its own row,
    // `getSwapSettlementNotes` no longer buckets it as a settled (received) note.
    expect(tagsWrittenBy(2)).toEqual({ swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' });
  });

  it('fee refusal skips one role batch and prepared reclaim without aborting later orders', async () => {
    const { ClaimFeeRefusedError } = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    const orders = [
      tx(),
      tx({ id: 'swap-prepared', extraInputs: { ...tx().extraInputs, orderId: 88n } }),
      tx({ id: 'swap-later', extraInputs: { ...tx().extraInputs, orderId: 99n } })
    ];
    toArray.mockResolvedValue(orders);
    const later = consumable('later-payback', 'payback', 'filled');
    later.swapOrder.orderId = '99';
    jest
      .mocked(initiateConsumeNotesTransaction)
      .mockRejectedValueOnce(new ClaimFeeRefusedError())
      .mockRejectedValueOnce(new ClaimFeeRefusedError())
      .mockResolvedValueOnce('later-tx');
    jest.mocked(initiatePswapReclaimTransaction).mockRejectedValueOnce(new ClaimFeeRefusedError());
    const written: Array<{ id: string; extraInputs?: Record<string, unknown> }> = [];
    modify.mockImplementation(async writer => {
      const where: unknown = jest.mocked(Repo.transactions.where).mock.calls.at(-1)?.[0];
      const id = typeof where === 'object' && where !== null && 'id' in where ? String(where.id) : '';
      const row = orders.find(order => order.id === id) ?? { id, type: 'consume', extraInputs: {} };
      if (typeof writer === 'function') writer(row);
      written.push(row);
      return 1;
    });
    try {
      const result = await reconcileSwapOrderNotes(
        'account-1',
        [consumable('tip', 'tip'), consumable('payback', 'payback'), later],
        true,
        220,
        undefined,
        new Map([['88', { noteId: 'prepared-tip', requestBytes: new Uint8Array([1]) }]])
      );

      expect(result.queuedTransactionIds).toEqual(['later-tx']);
      expect(result.managedNoteIds).toEqual(new Set(['tip', 'payback', 'later-payback', 'prepared-tip']));
      expect(initiateConsumeNotesTransaction).toHaveBeenCalledTimes(3);
      expect(initiatePswapReclaimTransaction).toHaveBeenCalledTimes(1);
      expect(written.filter(row => row.id === 'later-tx')).toHaveLength(1);
      expect(written.filter(row => row.id !== 'later-tx').every(row => row.id.startsWith('swap-'))).toBe(true);
      for (const order of orders.slice(0, 2)) {
        expect(order.extraInputs).toHaveProperty('expiryTriggeredAt', 220);
        expect(order.extraInputs).not.toHaveProperty('settledAt');
        expect(order.extraInputs).not.toHaveProperty('reclaimedAt');
        expect(order.extraInputs).not.toHaveProperty('swapOrderTxId');
      }
    } finally {
      modify.mockImplementation(async () => 1);
    }
  });

  it.each([
    ['cohort refusal', 'ClaimCohortRefusedError'],
    ['fee refusal', 'ClaimFeeRefusedError']
  ] as const)(
    'a %s of the first payback chunk queues no later one, still queues the tip, and re-tags no payback row',
    async (_kind, errorName) => {
      const initiate = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
        'lib/miden/transaction/initiate'
      );
      const refusal =
        errorName === 'ClaimCohortRefusedError'
          ? new initiate.ClaimCohortRefusedError()
          : new initiate.ClaimFeeRefusedError();
      const paybacks = Array.from({ length: 9 }, (_, i) => consumable(`payback-${i}`, 'payback'));
      const tip = consumable('tip', 'tip');
      jest.mocked(initiateConsumeNotesTransaction).mockRejectedValueOnce(refusal).mockResolvedValueOnce('consume-tip');
      const modifiedIds: string[] = [];
      modify.mockImplementation(async () => {
        const where: unknown = jest.mocked(Repo.transactions.where).mock.calls.at(-1)?.[0];
        modifiedIds.push(typeof where === 'object' && where !== null && 'id' in where ? String(where.id) : '');
        return 1;
      });
      try {
        const result = await reconcileSwapOrderNotes('account-1', [tip, ...paybacks], false, 220);

        // The first chunk carries eight paybacks; the cohort is every payback of the order. The later chunk is not
        // queued, and the refusal does not re-tag a row. The tip reclaim still runs.
        const calls = jest.mocked(initiateConsumeNotesTransaction).mock.calls;
        expect(calls.map(call => call[1])).toEqual([paybacks.slice(0, 8), [tip]]);
        expect(calls[0]![9]).toEqual(paybacks.map(note => note.id));
        expect(calls[1]![9]).toBeUndefined();
        expect(result.queuedTransactionIds).toEqual(['consume-tip']);
        expect(modifiedIds).toEqual(['swap-1', 'consume-tip']);
      } finally {
        modify.mockImplementation(async () => 1);
        jest.mocked(initiateConsumeNotesTransaction).mockReset();
        jest.mocked(initiateConsumeNotesTransaction).mockResolvedValue('consume-1');
      }
    }
  );

  it('logs once while a held-back payback stops an order, and again after the cohort was admitted', async () => {
    const initiate = jest.requireActual<typeof import('lib/miden/transaction/initiate')>(
      'lib/miden/transaction/initiate'
    );
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    const line = '[swap-settlement] paybacks wait for a held-back payback of the order';
    const heldBackLogs = () => debug.mock.calls.filter(call => call[0] === line);
    // A filled order settles its paybacks whatever the clock, so every pass reaches the queue.
    const paybacks = [consumable('payback-1', 'payback', 'filled')];
    try {
      jest
        .mocked(initiateConsumeNotesTransaction)
        .mockRejectedValueOnce(new initiate.ClaimCohortRefusedError())
        .mockRejectedValueOnce(new initiate.ClaimCohortRefusedError());
      await reconcileSwapOrderNotes('account-1', paybacks, false, 0);
      await reconcileSwapOrderNotes('account-1', paybacks, false, 0);
      expect(heldBackLogs()).toEqual([[line, 'swap-1']]);

      // The cohort is admitted, so the next hold-back is a new stretch and logs again.
      await reconcileSwapOrderNotes('account-1', paybacks, false, 0);
      jest.mocked(initiateConsumeNotesTransaction).mockRejectedValueOnce(new initiate.ClaimCohortRefusedError());
      await reconcileSwapOrderNotes('account-1', paybacks, false, 0);
      expect(heldBackLogs()).toEqual([
        [line, 'swap-1'],
        [line, 'swap-1']
      ]);
    } finally {
      debug.mockRestore();
      jest.mocked(initiateConsumeNotesTransaction).mockReset();
      jest.mocked(initiateConsumeNotesTransaction).mockResolvedValue('consume-1');
    }
  });

  it('tags a fund-less expired batch (tip only) as reclaim', async () => {
    await reconcileSwapOrderNotes('account-1', [consumable('tip', 'tip')], true, 220);

    const tagWriter = modify.mock.calls[modify.mock.calls.length - 1]![0] as unknown as (tx: {
      type: string;
      extraInputs?: Record<string, unknown>;
    }) => void;
    const consumeRow = { type: 'consume', extraInputs: undefined as Record<string, unknown> | undefined };
    tagWriter(consumeRow);
    expect(consumeRow.extraInputs).toEqual({ swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' });
  });

  it('repairs a lost settlement stamp when no consumable notes remain', async () => {
    const order = tx();
    const completedConsume = {
      id: 'consume-done',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: 500,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
    };
    // First filter call = localSwapOrders scan, second = the repair's consume scan.
    toArray.mockResolvedValueOnce([order]).mockResolvedValueOnce([completedConsume]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
    expect(Repo.transactions.where).toHaveBeenCalledWith({ id: 'swap-1' });
    const stampWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const swapRow = { ...order };
    stampWriter(swapRow);
    expect(swapRow.extraInputs).toEqual(expect.objectContaining({ settledAt: 500 }));
  });

  it('repairs no stamp while a same-kind claim of the order still waits for its verdict (#1644)', async () => {
    const order = tx();
    const completedChunk = {
      id: 'consume-done',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: 500,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapSettlePartial: true }
    };
    // A submitted chunk's notes leave the consumable list before the node answers.
    const submittedChunk = {
      ...completedChunk,
      id: 'consume-submitted',
      status: ITransactionStatus.Unconfirmed,
      completedAt: undefined
    };
    toArray.mockResolvedValueOnce([order]).mockResolvedValueOnce([completedChunk, submittedChunk]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    expect(modify).not.toHaveBeenCalled();

    toArray
      .mockResolvedValueOnce([order])
      .mockResolvedValueOnce([completedChunk, { ...submittedChunk, status: ITransactionStatus.Completed }]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    const stampWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const swapRow = { ...order };
    stampWriter(swapRow);
    expect(swapRow.extraInputs).toEqual(expect.objectContaining({ settledAt: 500 }));
  });

  it('repairs no reclaim stamp while a payback claim of the order is still in flight (#1644)', async () => {
    const order = tx();
    const completedReclaim = {
      id: 'consume-tip',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: 500,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
    };
    const submittedPayback = {
      id: 'consume-payback',
      type: 'consume',
      status: ITransactionStatus.Unconfirmed,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapSettlePartial: true }
    };
    toArray.mockResolvedValueOnce([order]).mockResolvedValueOnce([completedReclaim, submittedPayback]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    expect(modify).not.toHaveBeenCalled();
  });

  it('writes settledAt on an order already stamped Reclaimed once its split payback claims completed (#1644)', async () => {
    // Guardian history recovery, a reclaim's completion or an earlier repair can write reclaimedAt before a split
    // payback settlement finishes, and its chunks stamp nothing themselves.
    const order = tx({
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        orderId: 77n,
        expiresAt: 220,
        reclaimedAt: 300
      }
    });
    const completedChunk = {
      id: 'consume-done',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: 500,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapSettlePartial: true }
    };
    toArray.mockResolvedValueOnce([order]).mockResolvedValueOnce([completedChunk]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    const stampWriter = modify.mock.calls[0]![0] as unknown as (tx: Record<string, unknown>) => void;
    const swapRow = { ...order };
    stampWriter(swapRow);
    expect(swapRow.extraInputs).toEqual(expect.objectContaining({ settledAt: 500, reclaimedAt: 300 }));
  });

  it('leaves a reclaimed order with no payback claim untouched on every lap', async () => {
    const order = tx({
      extraInputs: {
        requestedFaucetId: 'requested',
        requestedAmount: 50n,
        orderId: 77n,
        expiresAt: 220,
        reclaimedAt: 300
      }
    });
    const completedReclaim = {
      id: 'consume-tip',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: 300,
      extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
    };
    toArray.mockResolvedValueOnce([order]).mockResolvedValueOnce([completedReclaim]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    expect(modify).not.toHaveBeenCalled();
  });

  it('does not run the stamp repair for an already-stamped order', async () => {
    toArray.mockResolvedValue([
      tx({
        extraInputs: {
          requestedFaucetId: 'requested',
          requestedAmount: 50n,
          orderId: 77n,
          expiresAt: 220,
          settledAt: 400
        }
      })
    ]);

    await reconcileSwapOrderNotes('account-1', [], false, 150);

    expect(modify).not.toHaveBeenCalled();
    expect(toArray).toHaveBeenCalledTimes(1);
  });

  describe('rotation-pending accounts (#805)', () => {
    it("leaves a rotation-pending account's open swap order to its rotation gate", async () => {
      mockStoreAccounts = [{ publicKey: 'account-1', requiresHotKeyRotation: true }];
      const payback = consumable('payback', 'payback', 'filled');

      await reconcileSwapOrderNotes('account-1', [payback], false, 150);

      expect(initiateConsumeNotesTransaction).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();
    });

    it('does not affect a non-pending account even while another account in the store is pending', async () => {
      mockStoreAccounts = [
        { publicKey: 'account-1', requiresHotKeyRotation: false },
        { publicKey: 'account-2', requiresHotKeyRotation: true }
      ];
      const payback = consumable('payback', 'payback', 'filled');

      await reconcileSwapOrderNotes('account-1', [payback], false, 150);

      expect(initiateConsumeNotesTransaction).toHaveBeenCalledWith('account-1', [payback], false, ...SETTLE);
    });
  });

  // The settlement tick is a 3s timer that rebuilds the client whenever the slot is
  // empty — which after any eviction it is — so before #777 it was one more unattended
  // probe that could park the realm's only WASM mutex for the FIVE-minute backstop and
  // leak a poisoned client, once every three seconds, with nothing watching.
  describe('the settlement tick as an unattended probe (#777)', () => {
    beforeEach(() => {
      __resetSyncFuseStateForTests();
      lockOptionsSeen.length = 0;
      (midenClientProxy.getConsumableNotes as jest.Mock).mockResolvedValue([]);
    });

    afterEach(() => __resetSyncFuseStateForTests());

    it('bounds and labels its hold instead of taking the five-minute backstop', async () => {
      await settleSwapOrders('account-1');

      expect(lockOptionsSeen).toHaveLength(1);
      expect(lockOptionsSeen[0]).toMatchObject({ label: 'swap-settlement' });
      // The number matters, not just the presence of a key: the backstop is what the
      // bound exists to replace.
      expect(lockOptionsSeen[0]).toMatchObject({ watchdogMs: expect.any(Number) });
      const { watchdogMs } = lockOptionsSeen[0] as { watchdogMs: number };
      expect(watchdogMs).toBeLessThan(5 * 60_000);
    });

    it('takes no hold at all once the shared claimable-notes fuse is lit', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');

      const result = await settleSwapOrders('account-1');

      expect(lockOptionsSeen).toHaveLength(0);
      expect(midenClientProxy.getConsumableNotes).not.toHaveBeenCalled();
      // Skipping is "nothing to settle this lap", not an error: the caller is a timer.
      expect(result).toEqual({ queuedTransactionIds: [], managedNoteIds: new Set() });
    });

    it('re-asks the fuse once the mutex is ours, so a tick that queued behind a park still turns back', async () => {
      // The pre-lock gate runs before the QUEUE. This probe shares its key with
      // the claimable-notes poll deliberately, and while that poll sits parked for
      // its full two minutes this tick passes an unlit fuse and lines up behind
      // it — then reaches the same parked node just after the poll's eviction lit
      // the fuse. One check on either side of the queue is what makes the fuse
      // cost one park per cycle rather than one per waiter.
      const { noteSyncWatchdogEviction } = require('../front/sync-fuse');
      const { MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } = require('../sync-backoff');
      __resetSyncFuseStateForTests();
      lockOptionsSeen.length = 0;
      (midenClientProxy.getConsumableNotes as jest.Mock).mockClear();
      // Lit at the handover, so the pre-lock gate was open on the way in.
      onLockAcquired = () => {
        for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');
      };

      const result = await settleSwapOrders('account-1');
      onLockAcquired = null;

      // It took the lock — so this is not the pre-lock skip being re-tested…
      expect(lockOptionsSeen).toHaveLength(1);
      // …and then turned back without touching the node.
      expect(midenClientProxy.getConsumableNotes).not.toHaveBeenCalled();
      expect(result).toEqual({ queuedTransactionIds: [], managedNoteIds: new Set() });
      // Critically NOT reported as a success: booking one here would withdraw the
      // very evidence that just turned this tick away.
      expect(isSyncFused('claimable-notes')).toBe(true);
      __resetSyncFuseStateForTests();
    });

    // A trap abandons the tick without learning anything about the node.
    it('books a realm-error eviction as abandoned, never erasing eviction evidence', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) noteSyncWatchdogEviction('claimable-notes');
      (midenClientProxy.getConsumableNotes as jest.Mock).mockRejectedValueOnce(
        new WasmClientPoisonedError('realm-error')
      );

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      noteSyncWatchdogEviction('claimable-notes');

      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('feeds its own evictions into that fuse, so four parked ticks stop the fifth', async () => {
      (midenClientProxy.getConsumableNotes as jest.Mock).mockRejectedValue(new WasmClientPoisonedError('watchdog'));

      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
        await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      }

      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('the settlement read forwards the reader check that parked into its own label', async () => {
      let thrown: unknown;
      (midenClientProxy.getConsumableNotes as jest.Mock).mockImplementationOnce(async (...called: unknown[]) => {
        const assertLive = called[1] as (step?: string) => void;
        currentHold = null; // an eviction hands the mutex on
        try {
          assertLive('after the reader build');
        } catch (e) {
          thrown = e;
          throw e;
        }
        return [];
      });

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(((thrown as Error).cause as Error).message).toBe(
        'operation abandoned inside the settlement consumable-notes read, after the reader build'
      );
    });

    it('withdraws the shared fuse evidence on its own success, so it is not write-only (#777)', async () => {
      // This probe shares the `claimable-notes` key with the SWR poll, and a producer that
      // only ever ADDS evidence is a one-way door: four evictions of the settlement tick
      // would fuse the claimable-notes poll for half an hour at a time with nothing on
      // this path able to put it out.
      const { noteSyncWatchdogEviction, isSyncFused, __resetSyncFuseStateForTests } = require('../front/sync-fuse');
      const { MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } = require('../sync-backoff');
      __resetSyncFuseStateForTests();
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);

      // Fused, so this call is a no-op and must NOT report a success it did not observe.
      await settleSwapOrders('account-1');
      expect(isSyncFused('claimable-notes')).toBe(true);

      // Serve out the window; the probe that gets through and succeeds clears it.
      jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 40 * 60_000);
      await settleSwapOrders('account-1');
      jest.restoreAllMocks();
      expect(isSyncFused('claimable-notes')).toBe(false);
      __resetSyncFuseStateForTests();
    });

    it('rejects a bulk lineage snapshot whose hold was evicted during the read', async () => {
      toArray.mockResolvedValue([tx(), tx({ id: 'swap-2', extraInputs: { ...tx().extraInputs, orderId: 78n } })]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([note('tip-2')]);
      jest.mocked(midenClientProxy.getPswapLineages).mockImplementationOnce(async () => {
        currentHold = null;
        return [];
      });
      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(midenClientProxy.getPswapLineages).toHaveBeenCalledTimes(1);

      jest.mocked(midenClientProxy.getPswapLineages).mockClear();
      await settleSwapOrders('account-1');
      expect(midenClientProxy.getPswapLineages).toHaveBeenCalledTimes(1);
    });

    it('reports an ordinary bulk snapshot failure instead of withdrawing probe failure evidence', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) noteSyncWatchdogEviction('claimable-notes');
      const now = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 40 * 60_000);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([note('tip-2')]);
      jest.mocked(midenClientProxy.getPswapLineages).mockRejectedValue(new Error('snapshot unavailable'));
      try {
        await expect(settleSwapOrders('account-1')).rejects.toThrow('snapshot unavailable');
        expect(isSyncFused('claimable-notes')).toBe(true);
      } finally {
        now.mockRestore();
      }
    });

    it('stops before the lineage read when the note read was evicted mid-flight', async () => {
      // The mutex is released the moment the watchdog evicts, but this callback keeps
      // running — so the lineage read below would be WASM work with no lock held.
      (midenClientProxy.getConsumableNotes as jest.Mock).mockImplementationOnce(async () => {
        currentHold = null;
        return [note('tip-2')];
      });

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(midenClientProxy.getPswapLineages).not.toHaveBeenCalled();
    });
  });

  // A node call the claimable-notes poll never makes, so it parks independently of the read the hold shares with it.
  describe('the zero-fill cancel-request build as a probe of its own', () => {
    const ZERO_FILL_BUILD: SyncFuseKey = 'swap-zero-fill-build';
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      toArray.mockResolvedValue([tx({ outputNoteIds: ['zero-fill-tip'] })]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([zeroFillLineage('zero-fill-tip')]);
    });

    afterEach(() => {
      warn.mockRestore();
      __resetSyncFuseStateForTests();
      currentHold = null;
    });

    // One settlement pass whose build fails with `error`; nothing books a success on either key between passes.
    const failedPass = async (error: Error) => {
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValue(error);
      await expect(settleSwapOrders('account-1')).rejects.toBe(error);
    };
    const evictedPass = () => failedPass(new WasmClientPoisonedError('watchdog'));
    const flushAbandonedCallback = () => new Promise(resolve => setTimeout(resolve, 0));

    it('lights its own key on evicted builds and leaves claimable-notes unfused, so the next pass still settles', async () => {
      // Order 88 was filled: its payback is consumable and needs no build.
      toArray.mockResolvedValue([
        tx({ outputNoteIds: ['zero-fill-tip'] }),
        tx({ id: 'swap-2', extraInputs: { ...tx().extraInputs, orderId: 88n } })
      ]);
      jest
        .mocked(midenClientProxy.getPswapLineages)
        .mockResolvedValue([
          zeroFillLineage('zero-fill-tip'),
          { ...zeroFillLineage('tip-88'), orderId: '88', currentDepth: 1, state: 1, remainingRequested: '45' }
        ]);
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([note('payback-88', [999n, 88n, 1n, 0n])]);
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) await evictedPass();

      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(false);
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockClear();
      jest.mocked(midenClientProxy.getPswapLineages).mockClear();

      await expect(settleSwapOrders('account-1')).resolves.toEqual({
        queuedTransactionIds: ['consume-1'],
        managedNoteIds: new Set(['payback-88'])
      });
      expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
      // The pass still reads and classifies the orders; only the build waits.
      expect(midenClientProxy.getPswapLineages).toHaveBeenCalledTimes(1);
      expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
      expect(initiateConsumeNotesTransaction).toHaveBeenCalledWith(
        'account-1',
        [expect.objectContaining({ id: 'payback-88' })],
        undefined,
        ...SETTLE
      );
    });

    it('books a build parked until its hold is evicted on its own key, not on claimable-notes', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        noteSyncWatchdogEviction(ZERO_FILL_BUILD);
        noteSyncWatchdogEviction('claimable-notes');
      }
      // The node never answers, so the build's own catch is never reached.
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockImplementation(() => {
        evictCurrentHold!();
        return new Promise<Uint8Array>(() => undefined);
      });

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });

      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(false);
      // Untouched rather than withdrawn: the poll's own next eviction still lights it.
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    // How an abandoned build answers once the test lets it, handed the build's own hold re-check.
    const lateAnswers: Array<[string, (assertLive: (step?: string) => void) => Uint8Array]> = [
      ['resolves', () => new Uint8Array([1, 4, 7, 6])],
      [
        'rejects at its own hold re-check',
        assertLive => {
          assertLive('after the request round trip');
          return new Uint8Array([1, 4, 7, 6]);
        }
      ],
      [
        'traps',
        () => {
          throw new WebAssembly.RuntimeError('unreachable');
        }
      ]
    ];

    it.each(lateAnswers)(
      'books a build evicted mid-call once, whatever it does when it %s late',
      async (_label, answer) => {
        const evictedMidBuild = async () => {
          let settleBuild!: () => void;
          jest
            .mocked(midenClientProxy.buildPswapCancelRequest)
            .mockImplementation((_accountId, _noteId, assertLive) => {
              const late = new Promise<Uint8Array>((resolve, reject) => {
                settleBuild = () => {
                  try {
                    resolve(answer(step => assertLive?.(step)));
                  } catch (e) {
                    reject(e);
                  }
                };
              });
              evictCurrentHold!();
              return late;
            });
          await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
          settleBuild();
          await flushAbandonedCallback();
        };

        for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) await evictedMidBuild();
        expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);

        await evictedMidBuild();
        expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
        expect(isSyncFused('claimable-notes')).toBe(false);
      }
    );

    it('keeps the eviction of a build refused on the data after it, with no success from the build before', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) noteSyncWatchdogEviction('claimable-notes');
      toArray.mockResolvedValue([
        tx({ outputNoteIds: ['zero-fill-tip'] }),
        tx({ id: 'swap-2', outputNoteIds: ['second-tip'], extraInputs: { ...tx().extraInputs, orderId: 88n } })
      ]);
      jest
        .mocked(midenClientProxy.getPswapLineages)
        .mockResolvedValue([zeroFillLineage('zero-fill-tip'), { ...zeroFillLineage('second-tip'), orderId: '88' }]);
      const passRefusedAfterEviction = async () => {
        let refuse = (): void => undefined;
        jest.mocked(midenClientProxy.buildPswapCancelRequest).mockImplementation((_accountId, noteId) => {
          if (noteId === 'zero-fill-tip') return Promise.resolve(new Uint8Array([1, 4, 7, 6]));
          evictCurrentHold!();
          return new Promise<Uint8Array>((_resolve, reject) => {
            refuse = () => reject(new Error('note not found'));
          });
        });
        await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
        refuse();
        await flushAbandonedCallback();
      };

      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) await passRefusedAfterEviction();
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);
      await passRefusedAfterEviction();

      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_WATCHDOG_EVICTIONS);
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      expect(warn).not.toHaveBeenCalledWith(
        '[Swap] Could not prepare zero-fill reclaim for order 88:',
        expect.any(Error)
      );
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('books a build evicted in the tick it is refused on the data on its own key, not on claimable-notes', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        noteSyncWatchdogEviction(ZERO_FILL_BUILD);
        noteSyncWatchdogEviction('claimable-notes');
      }
      // The refusal reaches the build's catch before the eviction reaches the hold's handler.
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockImplementation(() => {
        evictCurrentHold!();
        return Promise.reject(new Error('note not found'));
      });

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      await flushAbandonedCallback();

      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      expect(isSyncFused('claimable-notes')).toBe(false);
      noteSyncWatchdogEviction('claimable-notes');
      expect(isSyncFused('claimable-notes')).toBe(true);
    });

    it('books a hold evicted during the note read on claimable-notes only', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) {
        noteSyncWatchdogEviction(ZERO_FILL_BUILD);
        noteSyncWatchdogEviction('claimable-notes');
      }
      jest.mocked(midenClientProxy.getConsumableNotes).mockImplementation(() => {
        evictCurrentHold!();
        return new Promise<never>(() => undefined);
      });

      await expect(settleSwapOrders('account-1')).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });

      expect(isSyncFused('claimable-notes')).toBe(true);
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);
      expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
      noteSyncWatchdogEviction(ZERO_FILL_BUILD);
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
    });

    it('clears its key on a pass whose build returns the request', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) await evictedPass();
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      // The window served out, the one probe it grants gets the request bytes back.
      const now = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 40 * 60_000);
      try {
        jest.mocked(midenClientProxy.buildPswapCancelRequest).mockResolvedValue(new Uint8Array([1, 4, 7, 6]));

        await settleSwapOrders('account-1');

        expect(initiatePswapReclaimTransaction).toHaveBeenCalledTimes(1);
        expect(syncFuseUntilMs(ZERO_FILL_BUILD)).toBeNull();
      } finally {
        now.mockRestore();
      }
    });

    it('leaves its evidence as it was on a pass whose only build refuses on the data', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) await evictedPass();
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValue(new Error('note already consumed'));

      await expect(settleSwapOrders('account-1')).resolves.toEqual({
        queuedTransactionIds: [],
        managedNoteIds: new Set()
      });
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);

      await evictedPass();
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
    });

    it('lights its key at the abandoned-probe threshold on offscreen deadline kills', async () => {
      const deadlineKill = () => new OperationAbortedError('op-1', 'deadline');
      for (let i = 0; i < MAX_CONSECUTIVE_ABANDONED_PROBES - 1; i++) await failedPass(deadlineKill());
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);

      await failedPass(deadlineKill());
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockClear();

      await settleSwapOrders('account-1');
      expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
    });

    it('leaves its evidence unchanged on an abort that tore nothing down', async () => {
      for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS - 1; i++) await evictedPass();

      await failedPass(new OperationAbortedError('op-1', 'deadline-no-kill'));
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(false);

      await evictedPass();
      expect(isSyncFused(ZERO_FILL_BUILD)).toBe(true);
    });
  });

  it('tags a payback settlement consume with the settle kind', async () => {
    const payback = consumable('payback', 'payback', 'filled');
    await reconcileSwapOrderNotes('account-1', [payback], false, 150);

    expect(modify).toHaveBeenCalledTimes(1);
    const tagWriter = modify.mock.calls[0]![0] as unknown as (tx: {
      type: string;
      extraInputs?: Record<string, unknown>;
    }) => void;
    const consumeRow = { type: 'consume', extraInputs: undefined as Record<string, unknown> | undefined };
    tagWriter(consumeRow);
    expect(consumeRow.extraInputs).toEqual({
      swapOrderTxId: 'swap-1',
      swapSettleKind: 'settle',
      swapPaybackDepths: { payback: 1 },
      swapPaybackAmounts: { payback: '50' }
    });
  });
  describe('a Guardian-recovered order returned on its Cancel (#1487)', () => {
    // This device's SDK never tracked the order, so there is no lineage and no output-note record: the order note is
    // the one the recovered record names, and only the node holds it.
    const recoveredOrder = (extraInputs: Record<string, unknown> = {}) =>
      tx({
        id: 'recovered-swap',
        restoredFromBackup: true,
        recovered: true,
        outputNoteIds: ['order-note'],
        recovery: {
          outputNotes: [
            { id: 'order-note', swap: { orderId: '77', requestedAsset: { faucetId: 'requested', amount: '50' } } }
          ]
        },
        extraInputs: {
          requestedFaucetId: 'requested',
          requestedAmount: 50n,
          orderId: '77',
          autoConsume: false,
          expiresAt: 220,
          expiryTriggeredAt: 220,
          ...extraInputs
        }
      });

    beforeEach(() => {
      __resetRecoveredBuildRetriesForTests();
      jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([]);
    });

    it('reclaims the order note from the node, past the Auto accept setting recovery wrote', async () => {
      toArray.mockResolvedValue([recoveredOrder()]);

      const result = await settleSwapOrders('account-1', true);

      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledWith(
        'account-1',
        'order-note',
        expect.any(Function),
        { allowNodeNote: true }
      );
      expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
        'account-1',
        expect.objectContaining({
          id: 'order-note',
          faucetId: 'offer',
          swapOrder: expect.objectContaining({ orderId: '77', depth: 0, role: 'tip' })
        }),
        new Uint8Array([1, 4, 7, 6]),
        'recovered-swap',
        true,
        undefined
      );
      expect(result.queuedTransactionIds).toEqual(['consume-zero-fill']);
    });

    it('builds nothing for a recovered order this wallet was not asked to return', async () => {
      toArray.mockResolvedValue([recoveredOrder({ expiresAt: undefined, expiryTriggeredAt: undefined })]);

      await settleSwapOrders('account-1');

      expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
      expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
    });

    it('builds nothing while the order note already has a reclaim of this wallet', async () => {
      toArray.mockResolvedValue([recoveredOrder()]);
      mockNoteClaimCoverage.mockResolvedValueOnce({ rows: [], liveOrCompleted: { id: 'reclaim-row' } });

      await settleSwapOrders('account-1');

      expect(mockNoteClaimCoverage).toHaveBeenCalledWith('account-1', 'order-note', expect.any(Number));
      expect(midenClientProxy.buildPswapCancelRequest).not.toHaveBeenCalled();
    });

    // The service worker restarts often and forgets the wait, and only an open page closed a spent order, so a
    // refused cancel was rebuilt for good. The realm that saw the refusal asks the node once its hold is released.
    it("checks a refused recovered build's order on the node once the hold is released, and builds no more once closed", async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      toArray.mockResolvedValue([recoveredOrder()]);
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValue(new Error('already consumed on chain'));
      let holdAtCheck: object | null | 'unchecked' = 'unchecked';
      mockTrackRecoveredSwapOrders.mockImplementationOnce(async () => {
        holdAtCheck = currentHold;
        // The close it writes, as the next pass reads the row.
        toArray.mockResolvedValue([recoveredOrder({ orderNoteSpentAt: 400 })]);
        return new Map([['77', { kind: 'closed' }]]);
      });

      await settleSwapOrders('account-1');

      expect(mockTrackRecoveredSwapOrders).toHaveBeenCalledWith([
        expect.objectContaining({ txId: 'recovered-swap', noteId: 'order-note', tipNoteId: 'order-note' })
      ]);
      expect(holdAtCheck).toBeNull();
      // Not the backoff: the closed order is out of settlement altogether.
      __resetRecoveredBuildRetriesForTests();
      await settleSwapOrders('account-1');
      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(1);
      expect(mockTrackRecoveredSwapOrders).toHaveBeenCalledTimes(1);
    });

    it("leaves a live order's refused build to its next lap, asking the node nothing", async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      toArray.mockResolvedValue([tx({ outputNoteIds: ['zero-fill-tip'] })]);
      jest.mocked(midenClientProxy.getPswapLineages).mockResolvedValue([
        {
          orderId: '77',
          currentTipNoteId: 'zero-fill-tip',
          currentDepth: 0,
          state: 0,
          remainingOffered: '50',
          remainingRequested: '50'
        }
      ]);
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValueOnce(new Error('not tracked'));

      await settleSwapOrders('account-1');

      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(1);
      expect(mockTrackRecoveredSwapOrders).not.toHaveBeenCalled();
    });

    // A partial fill spent the order note; what is left on offer is the remainder the tracking recorded (#1487).
    it('cancels the remainder a fill left, not the spent order note', async () => {
      toArray.mockResolvedValue([
        recoveredOrder({ recoveredTip: { noteId: 'remainder-1', depth: 1, remainingOffered: 20n } })
      ]);

      await settleSwapOrders('account-1', true);

      expect(mockNoteClaimCoverage).toHaveBeenCalledWith('account-1', 'remainder-1', expect.any(Number));
      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledWith(
        'account-1',
        'remainder-1',
        expect.any(Function),
        { allowNodeNote: true }
      );
      expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
        'account-1',
        expect.objectContaining({
          id: 'remainder-1',
          amount: '20',
          swapOrder: expect.objectContaining({ orderId: '77', depth: 1, role: 'tip' })
        }),
        new Uint8Array([1, 4, 7, 6]),
        'recovered-swap',
        true,
        undefined
      );
    });

    // A partial fill's payout this wallet claimed is linked to the order while the remainder is still open on the node,
    // and the stamp repair read that link as the order's settlement: closed, it lost its tracking and its Cancel.
    it('stamps no close from a linked payout on a recovered order whose remainder its cancel could not build', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const order: ITransaction = {
        id: 'recovered-swap',
        type: 'swap',
        accountId: 'account-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 10,
        completedAt: 100,
        displayIcon: 'SWAP',
        faucetId: 'offer',
        amount: 70n,
        outputNoteIds: ['order-note'],
        restoredFromBackup: true,
        recovered: true,
        recovery: {
          version: 1,
          network: 'testnet',
          operators: ['https://one'],
          nonce: 2,
          inputNotes: [],
          outputNotes: [
            {
              id: 'order-note',
              visibility: 'public',
              assets: [{ faucetId: 'offer', amount: '70' }],
              swap: { orderId: '77', requestedAsset: { faucetId: 'requested', amount: '30' } }
            }
          ],
          completeness: 'decoded',
          reclaimed: false
        },
        extraInputs: {
          requestedFaucetId: 'requested',
          requestedAmount: 30n,
          orderId: '77',
          autoConsume: false,
          expiresAt: 220,
          expiryTriggeredAt: 220,
          // 70 for 30 filled 10 pays 23, leaving 47 for 20.
          recoveredTip: { noteId: 'remainder-1', depth: 1, remainingOffered: 47n }
        }
      };
      const payout: ITransaction = {
        id: 'payout-claim',
        type: 'consume',
        accountId: 'account-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 400,
        completedAt: 500,
        displayIcon: 'RECEIVE',
        faucetId: 'requested',
        amount: 10n,
        extraInputs: { swapOrderTxId: 'recovered-swap', swapSettleKind: 'settle' }
      };
      const rows = [order, payout];
      // Each scan returns what its own filter keeps, so the order list and the repair's consume read see the real rows.
      toArray.mockImplementation(async () => {
        const keep = jest.mocked(Repo.transactions.filter).mock.lastCall?.[0];
        return keep ? rows.filter(keep) : [];
      });
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValue(new Error('remainder not open'));

      await settleSwapOrders('account-1');

      expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledWith(
        'account-1',
        'remainder-1',
        expect.any(Function),
        { allowNodeNote: true }
      );
      expect(modify).not.toHaveBeenCalled();
      expect(mockTrackRecoveredSwapOrders).toHaveBeenCalledWith([
        expect.objectContaining({ txId: 'recovered-swap', tipNoteId: 'remainder-1', tipDepth: 1 })
      ]);
    });

    it('waits 30, then 60 seconds after refused builds instead of reading the node on every lap', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      toArray.mockResolvedValue([recoveredOrder()]);
      jest.mocked(midenClientProxy.buildPswapCancelRequest).mockRejectedValue(new Error('already consumed on chain'));
      const nowSpy = jest.spyOn(Date, 'now');
      const lapAt = async (seconds: number) => {
        nowSpy.mockReturnValue(seconds * 1000);
        await settleSwapOrders('account-1');
      };

      try {
        await lapAt(300);
        await lapAt(329);
        expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(1);
        await lapAt(330);
        await lapAt(389);
        expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(2);
        await lapAt(390);
        expect(midenClientProxy.buildPswapCancelRequest).toHaveBeenCalledTimes(3);
        expect(initiatePswapReclaimTransaction).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('settleSwapOrders hands its claim guard to every claim its pass queues', async () => {
    // Order 77 expired with no fill, so it reclaims its tip; order 88 was filled, so it settles its payback.
    toArray.mockResolvedValue([
      tx({ outputNoteIds: ['zero-fill-tip'] }),
      tx({ id: 'swap-2', extraInputs: { ...tx().extraInputs, orderId: 88n } })
    ]);
    jest
      .mocked(midenClientProxy.getPswapLineages)
      .mockResolvedValue([
        zeroFillLineage('zero-fill-tip'),
        { ...zeroFillLineage('tip-88'), orderId: '88', currentDepth: 1, state: 1, remainingRequested: '45' }
      ]);
    jest.mocked(midenClientProxy.getConsumableNotes).mockResolvedValue([note('payback-88', [999n, 88n, 1n, 0n])]);
    const canSign = () => true;

    await settleSwapOrders('account-1', false, canSign);

    expect(initiatePswapReclaimTransaction).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({ id: 'zero-fill-tip' }),
      new Uint8Array([1, 4, 7, 6]),
      'swap-1',
      false,
      canSign
    );
    expect(initiateConsumeNotesTransaction).toHaveBeenCalledWith(
      'account-1',
      [expect.objectContaining({ id: 'payback-88' })],
      false,
      undefined,
      undefined,
      undefined,
      'swap_settlement',
      canSign,
      {
        swapOrderTxId: 'swap-2',
        swapSettleKind: 'settle',
        swapPaybackDepths: { 'payback-88': 1 },
        swapPaybackAmounts: { 'payback-88': '5' }
      },
      ['payback-88']
    );
  });
});
