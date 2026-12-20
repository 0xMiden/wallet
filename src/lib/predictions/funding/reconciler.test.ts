import type { Address } from 'viem';

import { ITransactionStatus, type IPredictionsTransfer } from 'lib/miden/db/types';
import { predictionsTransfers, transactions } from 'lib/miden/repo';
import { CCTP_CLOSE_ONLY_REFUND_NOTE } from 'lib/perps/funding/cctp-arbitrum-core';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { buildDexiePredictionsTransferStore, type PredictionsFundingAdapter } from './adapter';
import { reconcilePredictionsTransfers, type PredictionsReconcileStore } from './reconciler';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const SNAPSHOT = { status: 'ready', network: 'mainnet' } as unknown as BridgeConfigSnapshot;

describe('Predictions funding transfer reconciler', () => {
  it('persists changed 1Click metadata without a status transition and skips unchanged rows', async () => {
    const base: IPredictionsTransfer = {
      id: 'unchanged',
      accountId: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '30',
      externalId: 'deposit-address',
      txHash: '0xoriginal',
      errorMessage: 'Awaiting settlement',
      createdAt: 1,
      updatedAt: 1
    };
    const changes = [
      { id: 'new-hash', txHash: '0xsettlement' },
      { id: 'new-note', errorMessage: 'Settlement delayed' },
      { id: 'new-deposit', externalId: 'new-deposit-address' }
    ];
    const ignored = [
      { ...base, id: 'other-account', accountId: 'acc2' },
      { ...base, id: 'completed', status: 'completed' }
    ] satisfies IPredictionsTransfer[];
    await predictionsTransfers.bulkAdd([base, ...changes.map(({ id }) => ({ ...base, id })), ...ignored]);

    const adapter: PredictionsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async (row: IPredictionsTransfer) => ({
        status: row.status,
        txHash: row.txHash,
        errorMessage: row.errorMessage,
        externalId: row.externalId,
        ...changes.find(change => change.id === row.id)
      }))
    };
    const deps = {
      accountId: base.accountId,
      closeOnly: false,
      adapters: [adapter],
      snapshot: SNAPSHOT,
      getNow: () => 25
    };

    await expect(reconcilePredictionsTransfers(deps)).resolves.toEqual({ checked: 4, updated: 3 });
    expect(await predictionsTransfers.bulkGet(['unchanged', ...changes.map(change => change.id)])).toMatchObject([
      base,
      ...changes.map(change => ({ ...base, ...change, updatedAt: 25 }))
    ]);
    await expect(reconcilePredictionsTransfers(deps)).resolves.toEqual({ checked: 4, updated: 0 });
  });

  it('completes NEAR Intents deposits directly and persists Hop 3 substage updates', async () => {
    const rows = new Map<string, IPredictionsTransfer>([
      [
        'ni-1',
        {
          id: 'ni-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'near-intents',
          status: 'submitted',
          amountUsd: '30',
          createdAt: 1,
          updatedAt: 1
        }
      ],
      [
        'cctp-1',
        {
          id: 'cctp-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'usdcx-cctp',
          status: 'settling',
          externalId: `0x${'ab'.repeat(32)}`,
          amountUsd: '50',
          createdAt: 2,
          updatedAt: 2
        }
      ]
    ]);

    const store: PredictionsReconcileStore = {
      listNonTerminal: async () => [...rows.values()],
      getById: async id => rows.get(id),
      getTransactionStatus: async () => ITransactionStatus.Completed,
      update: async (id, patch) => {
        const cur = rows.get(id);
        if (cur) rows.set(id, { ...cur, ...patch });
      }
    };

    const niAdapter = {
      rail: 'near-intents',
      pollTransferStatus: jest.fn(async () => ({ status: 'completed' as const, txHash: '0xni' }))
    } as unknown as PredictionsFundingAdapter;

    const cctpAdapter = {
      rail: 'usdcx-cctp',
      pollTransferStatus: jest
        .fn()
        .mockResolvedValueOnce({
          status: 'settling' as const,
          substage: 'awaiting-hypercore-sweep' as const,
          sweepPendingSince: 500
        })
        .mockResolvedValueOnce({
          status: 'completed' as const,
          clearSubstage: true
        })
    } as unknown as PredictionsFundingAdapter;

    const pass1 = await reconcilePredictionsTransfers({
      accountId: 'acc1',
      closeOnly: false,
      adapters: [niAdapter, cctpAdapter],
      snapshot: SNAPSHOT,
      store,
      getNow: () => 500
    });
    expect(pass1).toEqual({ checked: 2, updated: 2 });
    expect(rows.get('ni-1')?.status).toBe('completed');
    expect(rows.get('cctp-1')).toMatchObject({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 500
    });

    const pass2 = await reconcilePredictionsTransfers({
      accountId: 'acc1',
      closeOnly: false,
      adapters: [niAdapter, cctpAdapter],
      snapshot: SNAPSHOT,
      store,
      getNow: () => 600
    });
    expect(pass2).toEqual({ checked: 2, updated: 1 });
    expect(rows.get('cctp-1')).toMatchObject({
      status: 'completed',
      substage: undefined,
      sweepPendingSince: undefined
    });
  });

  it('treats omitted txHash/errorMessage as no-ops during reconciliation', async () => {
    const sampleRows: IPredictionsTransfer[] = [
      {
        id: 'live-1',
        accountId: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'usdcx-cctp',
        status: 'submitted',
        txHash: '0xexisting',
        errorMessage: 'keep-existing-note',
        amountUsd: '20',
        createdAt: 3,
        updatedAt: 3
      }
    ];

    const rowMap = new Map(sampleRows.map(r => [r.id, r]));
    const updateSpy = jest.fn(async () => {});
    const pollSpy = jest.fn(async () => ({ status: 'submitted' as const }));
    const customStore: PredictionsReconcileStore = {
      listNonTerminal: async () => [...rowMap.values()],
      getById: async id => rowMap.get(id),
      getTransactionStatus: async () => ITransactionStatus.Completed,
      update: updateSpy
    };
    const cctpAdapter = {
      rail: 'usdcx-cctp',
      pollTransferStatus: pollSpy
    } as unknown as PredictionsFundingAdapter;

    const result = await reconcilePredictionsTransfers({
      accountId: 'acc1',
      closeOnly: false,
      adapters: [cctpAdapter],
      snapshot: SNAPSHOT,
      store: customStore,
      getNow: () => 100
    });

    expect(result.updated).toBe(0);
    expect(pollSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('ignores empty poll strings without clobbering existing fields and clears Close-Only refund notes on terminal completion or refund', async () => {
    const sampleRows: IPredictionsTransfer[] = [
      {
        id: 'non-clobber-1',
        accountId: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'usdcx-cctp',
        status: 'submitted',
        externalId: `0x${'ab'.repeat(32)}`,
        txHash: '0xexisting-tx',
        errorMessage: 'transient-note',
        amountUsd: '25',
        createdAt: 10,
        updatedAt: 10
      },
      {
        id: 'refund-note-1',
        accountId: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        externalId: `0x${'cd'.repeat(32)}`,
        errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE,
        amountUsd: '30',
        createdAt: 11,
        updatedAt: 11
      },
      {
        id: 'completed-note-1',
        accountId: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        externalId: `0x${'ef'.repeat(32)}`,
        errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE,
        amountUsd: '40',
        createdAt: 12,
        updatedAt: 12
      }
    ];
    const rowMap = new Map(sampleRows.map(r => [r.id, r]));
    const patches = new Map<string, Partial<IPredictionsTransfer>>();
    const customStore: PredictionsReconcileStore = {
      listNonTerminal: async () => [...rowMap.values()],
      getById: async id => rowMap.get(id),
      getTransactionStatus: async () => ITransactionStatus.Completed,
      update: async (id, patch) => {
        patches.set(id, patch);
        const cur = rowMap.get(id);
        if (cur) rowMap.set(id, { ...cur, ...patch });
      }
    };
    const cctpAdapter = {
      rail: 'usdcx-cctp',
      pollTransferStatus: jest
        .fn()
        .mockResolvedValueOnce({ status: 'submitted' as const, externalId: '', txHash: '', errorMessage: '' })
        .mockResolvedValueOnce({ status: 'refunded' as const, clearSubstage: true })
        .mockResolvedValueOnce({ status: 'completed' as const, clearSubstage: true })
    } as unknown as PredictionsFundingAdapter;

    const res = await reconcilePredictionsTransfers({
      accountId: 'acc1',
      closeOnly: false,
      adapters: [cctpAdapter],
      snapshot: SNAPSHOT,
      store: customStore,
      getNow: () => 999
    });

    expect(res).toEqual({ checked: 3, updated: 2 });
    expect(patches.has('non-clobber-1')).toBe(false);
    expect(rowMap.get('non-clobber-1')).toMatchObject({
      externalId: `0x${'ab'.repeat(32)}`,
      txHash: '0xexisting-tx',
      errorMessage: 'transient-note'
    });
    expect(patches.get('refund-note-1')).toMatchObject({ status: 'refunded', errorMessage: undefined });
    expect(rowMap.get('refund-note-1')?.errorMessage).toBeUndefined();
    expect(patches.get('completed-note-1')).toMatchObject({ status: 'completed', errorMessage: undefined });
    expect(rowMap.get('completed-note-1')?.errorMessage).toBeUndefined();
  });

  it('preserves awaiting-hypercore-sweep substage on failed/refunded while clearing sweepPendingSince', async () => {
    const rowMap = new Map<string, IPredictionsTransfer>([
      [
        'hc-timeout-1',
        {
          id: 'hc-timeout-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'usdcx-cctp',
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: 500,
          amountUsd: '40',
          createdAt: 100,
          updatedAt: 500
        }
      ],
      [
        'hc-refund-1',
        {
          id: 'hc-refund-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'usdcx-cctp',
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: 600,
          amountUsd: '40',
          createdAt: 100,
          updatedAt: 600
        }
      ],
      [
        'hc-done-1',
        {
          id: 'hc-done-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'usdcx-cctp',
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: 700,
          amountUsd: '40',
          createdAt: 100,
          updatedAt: 700
        }
      ],
      [
        'hc-explicit-clear-1',
        {
          id: 'hc-explicit-clear-1',
          accountId: 'acc1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'usdcx-cctp',
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: 800,
          amountUsd: '40',
          createdAt: 100,
          updatedAt: 800
        }
      ]
    ]);
    const customStore: PredictionsReconcileStore = {
      listNonTerminal: async () => [...rowMap.values()],
      getById: async id => rowMap.get(id),
      getTransactionStatus: async () => ITransactionStatus.Completed,
      update: async (id, patch) => {
        const cur = rowMap.get(id);
        if (cur) rowMap.set(id, { ...cur, ...patch });
      }
    };
    const cctpAdapter = {
      rail: 'usdcx-cctp',
      pollTransferStatus: jest
        .fn()
        .mockResolvedValueOnce({
          status: 'failed' as const,
          substage: 'awaiting-hypercore-sweep',
          errorMessage: 'HyperCore Spot sweep timed out after 30 minutes'
        })
        .mockResolvedValueOnce({ status: 'refunded' as const })
        .mockResolvedValueOnce({ status: 'completed' as const })
        .mockResolvedValueOnce({ status: 'failed' as const, clearSubstage: true })
    } as unknown as PredictionsFundingAdapter;

    await reconcilePredictionsTransfers({
      accountId: 'acc1',
      closeOnly: false,
      adapters: [cctpAdapter],
      snapshot: SNAPSHOT,
      store: customStore,
      getNow: () => 999
    });

    expect(rowMap.get('hc-timeout-1')).toMatchObject({
      status: 'failed',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: undefined
    });
    expect(rowMap.get('hc-refund-1')).toMatchObject({
      status: 'refunded',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: undefined
    });
    expect(rowMap.get('hc-done-1')).toMatchObject({
      status: 'completed',
      substage: undefined,
      sweepPendingSince: undefined
    });
    expect(rowMap.get('hc-explicit-clear-1')).toMatchObject({
      status: 'failed',
      substage: undefined,
      sweepPendingSince: undefined
    });

    const txSpy = jest
      .spyOn(transactions, 'get')
      .mockResolvedValueOnce({ status: ITransactionStatus.Failed } as never)
      .mockResolvedValueOnce({ status: ITransactionStatus.Failed, mayHaveSubmitted: true } as never)
      .mockResolvedValueOnce(undefined);
    try {
      const dexieStore = buildDexiePredictionsTransferStore();
      await expect(dexieStore.getTransactionStatus?.('tx-pred-failed')).resolves.toBe(ITransactionStatus.Failed);
      await expect(dexieStore.getTransactionStatus?.('tx-pred-may-submit')).resolves.toBe(
        ITransactionStatus.Unconfirmed
      );
      await expect(dexieStore.getTransactionStatus?.('tx-pred-missing')).resolves.toBeUndefined();
    } finally {
      txSpy.mockRestore();
    }
  });
});
