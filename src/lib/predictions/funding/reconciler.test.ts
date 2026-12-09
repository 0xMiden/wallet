import type { Address } from 'viem';

import { ITransactionStatus, type IPredictionsTransfer } from 'lib/miden/db/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './adapter';
import { reconcilePredictionsTransfers, type PredictionsReconcileStore } from './reconciler';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const SNAPSHOT = { status: 'ready', network: 'mainnet' } as unknown as BridgeConfigSnapshot;

describe('Predictions funding transfer reconciler', () => {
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
});
