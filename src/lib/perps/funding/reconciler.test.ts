import type { Address } from 'viem';

import { ITransactionStatus, type IPerpsTransfer } from 'lib/miden/db/types';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';

import { buildDexiePerpsTransferStore, type PerpsFundingAdapter } from './adapter';
import { buildNearIntentsPerpsFundingAdapter } from './near-intents-adapter';
import { buildDexieReconcileStore, reconcilePerpsTransfers } from './reconciler';
import { buildUsdcxCctpArbitrumAdapter } from './usdcx-cctp-arbitrum-adapter';

const mockDexieTransfers: IPerpsTransfer[] = [];
const mockDexieTransactions: Array<{ id: string; status: ITransactionStatus } & Record<string, unknown>> = [];
jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    get: jest.fn(async (id: string) => mockDexieTransfers.find(row => row.id === id)),
    put: jest.fn(async (row: IPerpsTransfer) => {
      const idx = mockDexieTransfers.findIndex(r => r.id === row.id);
      if (idx >= 0) mockDexieTransfers[idx] = { ...row };
      else mockDexieTransfers.push({ ...row });
    }),
    filter: (fn: (row: IPerpsTransfer) => boolean) => ({
      toArray: async () => mockDexieTransfers.filter(fn)
    }),
    update: jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      const idx = mockDexieTransfers.findIndex(r => r.id === id);
      if (idx >= 0) {
        mockDexieTransfers[idx] = { ...mockDexieTransfers[idx]!, ...patch };
        return 1;
      }
      return 0;
    })
  },
  transactions: {
    get: jest.fn(async (id: string) => mockDexieTransactions.find(tx => tx.id === id))
  }
}));

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const MIDEN_ACC = 'mm1azx6jytj04d48yt09s3pcqxqjy2e9g5p_qr7qqq9wr6w';

describe('perps funding reconciler', () => {
  it('settles a deposit with no Spot USDC, keeps an unchanged pending note, and skips an unavailable rail', async () => {
    const deposit: IPerpsTransfer = {
      id: 'active-deposit',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '25',
      createdAt: 1,
      updatedAt: 1
    };
    const pending: IPerpsTransfer = {
      ...deposit,
      id: 'pending-withdrawal',
      direction: 'withdraw',
      status: 'pending',
      errorMessage: 'Still waiting'
    };
    const unavailable: IPerpsTransfer = { ...deposit, id: 'other-rail', rail: 'usdcx-cctp' };
    const pollTransferStatus = jest
      .fn<
        ReturnType<PerpsFundingAdapter['pollTransferStatus']>,
        Parameters<PerpsFundingAdapter['pollTransferStatus']>
      >()
      .mockResolvedValueOnce({ status: 'completed' })
      .mockResolvedValueOnce({ status: 'pending', errorMessage: pending.errorMessage });
    const usdClassTransfer = jest.fn();
    const update = jest.fn();
    const adapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus
    };

    const result = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [], time: 2 }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: { listNonTerminal: async () => [deposit, pending, unavailable], update },
      getNow: () => 2
    });

    expect(result).toEqual({ checked: 3, updated: 1 });
    expect(pollTransferStatus).toHaveBeenCalledTimes(2);
    expect(update.mock.calls).toEqual([
      [deposit.id, { status: 'settling', updatedAt: 2 }],
      [deposit.id, { status: 'completed', updatedAt: 2 }]
    ]);
    expect(usdClassTransfer).not.toHaveBeenCalled();
  });

  it('completes restored rows via read-only polling without executing side-effecting sweeps and sweeps active completed deposits to Perp margin', async () => {
    const rows: IPerpsTransfer[] = [
      {
        id: 't-restored',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'restored',
        amountUsd: '25',
        depositAddress: '0xdep1',
        createdAt: 1,
        updatedAt: 1,
        restoredFromBackup: true
      },
      {
        id: 't-active',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '40',
        depositAddress: '0xdep2',
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 't-settling-id',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'near-intents',
        status: 'settling',
        txHash: '0xpending',
        amountUsd: '10',
        createdAt: 3,
        updatedAt: 3
      }
    ];

    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const adapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async row =>
        row.id === 't-settling-id'
          ? { status: 'settling' as const, externalId: '0xjob-settling', txHash: '0xpending' }
          : {
              status: 'completed' as const,
              externalId: row.id === 't-active' ? '0xjob-active' : undefined,
              txHash: row.id === 't-restored' ? '0x1' : '0x2'
            }
      )
    };

    const result = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '39', hold: '0' }]
        }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => rows,
        update: async (id, patch) => {
          const target = rows.find(r => r.id === id)!;
          Object.assign(target, patch);
        }
      }
    });

    expect(result.updated).toBe(3);
    expect(rows[0]!.status).toBe('completed');
    expect(rows[1]!.status).toBe('completed');
    expect(rows[1]!.externalId).toBe('0xjob-active');
    expect(rows[2]!.externalId).toBe('0xjob-settling');
    // Only the active (non-restored) row sweeps Spot -> Perp!
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '39', true, expect.any(AbortSignal));
  });

  it('persists externalId on settling transition without rewriting unchanged rows that omit externalId', async () => {
    const rows: IPerpsTransfer[] = [
      {
        id: 't-settling',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '25',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 't-existing-ext',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'near-intents',
        status: 'submitted',
        externalId: 'corr-1',
        amountUsd: '20',
        createdAt: 2,
        updatedAt: 2
      }
    ];
    const update = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      const target = rows.find(r => r.id === id)!;
      Object.assign(target, patch);
    });
    const cctpAdapter: PerpsFundingAdapter = {
      rail: 'usdcx-cctp',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async () => ({
        status: 'settling' as const,
        externalId: `0x${'ab'.repeat(32)}`,
        txHash: `0x${'cd'.repeat(32)}`
      }))
    };
    const nearAdapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async () => ({ status: 'submitted' as const }))
    };

    const result = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: false,
      adapters: [cctpAdapter, nearAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store: { listNonTerminal: async () => rows, update }
    });

    expect(result).toEqual({ checked: 2, updated: 1 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(rows[0]!.status).toBe('settling');
    expect(rows[0]!.externalId).toBe(`0x${'ab'.repeat(32)}`);
    expect(rows[1]!.externalId).toBe('corr-1');
  });

  it('skips store.update when poll omits txHash/errorMessage, clears stale errorMessage on refund/completion, and logs warnings on errors', async () => {
    const closeOnlyNote = 'Returning Arbitrum USDC to Miden (Close-Only mode)';
    const rows: IPerpsTransfer[] = [
      {
        id: 'settling-close-only',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        externalId: 'job-1',
        txHash: '0xpending-refund',
        errorMessage: closeOnlyNote,
        amountUsd: '50',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'restored-with-note',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'restored',
        txHash: '0xrestored-hash',
        errorMessage: 'Restored note',
        amountUsd: '25',
        createdAt: 2,
        updatedAt: 2,
        restoredFromBackup: true
      }
    ];
    const update = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      const target = rows.find(r => r.id === id)!;
      Object.assign(target, patch);
    });
    let phase: 'still-settling' | 'refunded' = 'still-settling';
    const cctpAdapter: PerpsFundingAdapter = {
      rail: 'usdcx-cctp',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async row =>
        row.id === 'restored-with-note'
          ? { status: 'restored' as const }
          : phase === 'still-settling'
            ? { status: 'settling' as const, externalId: 'job-1' }
            : { status: 'refunded' as const, externalId: 'job-1', txHash: '0xrefunded-hash' }
      )
    };

    const stillSettling = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: true,
      adapters: [cctpAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store: { listNonTerminal: async () => rows, update }
    });
    expect(stillSettling).toEqual({ checked: 2, updated: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(rows[0]!.txHash).toBe('0xpending-refund');
    expect(rows[0]!.errorMessage).toBe(closeOnlyNote);
    expect(rows[1]!.txHash).toBe('0xrestored-hash');
    expect(rows[1]!.errorMessage).toBe('Restored note');

    phase = 'refunded';
    const refunded = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: true,
      adapters: [cctpAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store: { listNonTerminal: async () => rows, update }
    });
    expect(refunded).toEqual({ checked: 2, updated: 1 });
    expect(rows[0]!.status).toBe('refunded');
    expect(rows[0]!.txHash).toBe('0xrefunded-hash');
    expect(rows[0]!.errorMessage).toBeUndefined();

    // Completing a row with a prior transient errorMessage clears stale errorMessage too.
    const completedRows: IPerpsTransfer[] = [
      {
        id: 'completing-stale-err',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'usdcx-cctp',
        status: 'settling',
        errorMessage: 'Transient note',
        amountUsd: '20',
        createdAt: 1,
        updatedAt: 1
      }
    ];
    await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: false,
      adapters: [
        {
          rail: 'usdcx-cctp',
          isAvailable: () => true,
          quoteDeposit: jest.fn(),
          executeDeposit: jest.fn(),
          quoteWithdraw: jest.fn(),
          executeWithdraw: jest.fn(),
          pollTransferStatus: jest.fn(async () => ({ status: 'completed' as const }))
        }
      ],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => completedRows,
        update: async (id, patch) => {
          const target = completedRows.find(r => r.id === id)!;
          Object.assign(target, patch);
        }
      }
    });
    expect(completedRows[0]!.status).toBe('completed');
    expect(completedRows[0]!.errorMessage).toBeUndefined();

    // Errors in Spot sweep and pollTransferStatus log console.warn instead of failing silently.
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const errorRows: IPerpsTransfer[] = [
        {
          id: 'sweep-fail-row',
          accountId: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'near-intents',
          status: 'submitted',
          amountUsd: '30',
          createdAt: 3,
          updatedAt: 3
        },
        {
          id: 'poll-fail-row',
          accountId: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'withdraw',
          rail: 'near-intents',
          status: 'submitted',
          amountUsd: '15',
          createdAt: 4,
          updatedAt: 4
        }
      ];
      const failingAdapter: PerpsFundingAdapter = {
        rail: 'near-intents',
        isAvailable: () => true,
        quoteDeposit: jest.fn(),
        executeDeposit: jest.fn(),
        quoteWithdraw: jest.fn(),
        executeWithdraw: jest.fn(),
        pollTransferStatus: jest.fn(async row => {
          if (row.id === 'poll-fail-row') throw new Error('poll boom');
          return { status: 'completed' as const };
        })
      };

      await reconcilePerpsTransfers({
        network: 'mainnet',
        closeOnly: false,
        adapters: [failingAdapter],
        infoClient: {
          fetchSpotClearinghouseState: jest.fn(async () => {
            throw new Error('spot boom');
          })
        } as unknown as PerpsInfoClient,
        exchangeClient: {} as PerpsExchangeClient,
        store: { listNonTerminal: async () => errorRows, update: async () => {} }
      });

      expect(warnSpy).toHaveBeenCalledWith(
        '[perps-reconcile] spot sweep failed; keeping settling for retry',
        'sweep-fail-row',
        expect.any(Error)
      );
      expect(warnSpy).toHaveBeenCalledWith(
        '[perps-reconcile] transfer reconcile failed',
        'poll-fail-row',
        'near-intents',
        expect.any(Error)
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('scopes Dexie store by accountId, subtracts .hold on case-insensitive USDC, updates store before sweep, and serializes per-row reconciliation', async () => {
    mockDexieTransfers.length = 0;
    mockDexieTransfers.push(
      {
        id: 'acct-a-open',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '60',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'acct-b-open',
        accountId: 'mm1otheraccount',
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '25',
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 'acct-a-done',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'completed',
        amountUsd: '10',
        createdAt: 3,
        updatedAt: 3
      }
    );

    const dexieStore = buildDexieReconcileStore();
    const scopedRows = await dexieStore.listNonTerminal(MIDEN_ACC);
    expect(scopedRows.map(r => r.id)).toEqual(['acct-a-open']);
    await expect(dexieStore.getById?.('acct-a-open')).resolves.toMatchObject({ id: 'acct-a-open' });
    mockDexieTransactions.length = 0;
    mockDexieTransactions.push(
      { id: 'tx-dead', status: ITransactionStatus.Failed },
      { id: 'tx-ambiguous-submit', status: ITransactionStatus.Failed, mayHaveSubmitted: true },
      {
        id: 'tx-awaiting-verdict',
        status: ITransactionStatus.Failed,
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx' },
        submitEvidence: [
          {
            attemptId: 'att-1',
            transactionId: '0xmiden',
            initialCommitment: '0x1',
            finalCommitment: '0x2',
            initialNonce: '1',
            outputNoteIds: ['0xn1'],
            nullifiers: ['0xnull'],
            refBlock: 10,
            refBlockCommitment: '0xref'
          }
        ]
      }
    );
    await expect(dexieStore.getTransactionStatus?.('tx-dead')).resolves.toBe(ITransactionStatus.Failed);
    await expect(dexieStore.getTransactionStatus?.('tx-ambiguous-submit')).resolves.toBe(
      ITransactionStatus.Unconfirmed
    );
    await expect(dexieStore.getTransactionStatus?.('tx-awaiting-verdict')).resolves.toBe(
      ITransactionStatus.Unconfirmed
    );

    // Default store omitted + unscoped custom store both filter to deps.accountId only.
    const defaultPoll = jest.fn(async (_row: IPerpsTransfer) => ({ status: 'submitted' as const }));
    const scopedAdapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: defaultPoll
    };
    const defaultScopedRes = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [scopedAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });
    expect(defaultScopedRes).toEqual({ checked: 1, updated: 0 });
    expect(defaultPoll).toHaveBeenCalledTimes(1);
    expect(defaultPoll).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'acct-a-open' }),
      expect.anything(),
      expect.objectContaining({ closeOnly: false, signal: expect.any(AbortSignal) })
    );

    defaultPoll.mockClear();
    const customScopedRes = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [scopedAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => [mockDexieTransfers[0]!, mockDexieTransfers[1]!],
        update: async () => {}
      }
    });
    expect(customScopedRes).toEqual({ checked: 1, updated: 0 });
    expect(defaultPoll).toHaveBeenCalledTimes(1);

    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const failingUpdate = jest.fn(async () => {
      throw new Error('indexeddb write failed');
    });
    const activeRow: IPerpsTransfer = {
      id: 't-order-check',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '60',
      createdAt: 1,
      updatedAt: 1
    };
    const nearAdapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async () => ({ status: 'completed' as const, txHash: '0xok' }))
    };

    // If store.update throws, usdClassTransfer MUST NOT be invoked.
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [nearAdapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'usdc', token: 0, total: '100', hold: '40' }]
        }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => [activeRow],
        update: failingUpdate
      }
    });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // When store.update succeeds, lowercase 'usdc' subtracts .hold ('100' - '40' = '60').
    const events: string[] = [];
    let releaseFirstPoll!: () => void;
    let firstPoll = true;
    const slowAdapter: PerpsFundingAdapter = {
      ...nearAdapter,
      pollTransferStatus: jest.fn(async () => {
        if (firstPoll) {
          firstPoll = false;
          events.push('poll-1-start');
          await new Promise<void>(r => {
            releaseFirstPoll = r;
          });
          events.push('poll-1-end');
        } else {
          events.push('poll-2');
        }
        return { status: 'completed' as const, txHash: '0xok' };
      })
    };

    let dbRow: IPerpsTransfer = { ...activeRow, id: 't-mutex-row' };
    const cloneStore = () => ({
      listNonTerminal: async () => [{ ...dbRow }],
      getById: async (id: string) => (id === dbRow.id ? { ...dbRow } : undefined),
      update: async (id: string, patch: Partial<IPerpsTransfer>) => {
        if (id === dbRow.id) dbRow = { ...dbRow, ...patch };
      }
    });
    const run1 = reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [slowAdapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'usdc', token: 0, total: '100', hold: '40' }]
        }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: cloneStore()
    });
    await new Promise(r => setTimeout(r, 20));
    const run2 = reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [slowAdapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'usdc', token: 0, total: '100', hold: '40' }]
        }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: cloneStore()
    });
    await new Promise(r => setTimeout(r, 25));
    try {
      expect(events).toEqual(['poll-1-start']);
    } finally {
      releaseFirstPoll();
    }
    await Promise.all([run1, run2]);
    expect(events).toEqual(['poll-1-start', 'poll-1-end']);
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '60', true, expect.any(AbortSignal));
  });

  it('fails submitted deposits whose local midenTxId resolved Failed and persists settling before NEAR Intents Spot sweep', async () => {
    const failedMidenRow: IPerpsTransfer = {
      id: 't-miden-failed',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '20',
      midenTxId: 'miden-tx-dead',
      createdAt: 1,
      updatedAt: 1
    };
    const sweepRow: IPerpsTransfer = {
      id: 't-near-sweep',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '35',
      createdAt: 2,
      updatedAt: 2
    };
    const storeRows: Record<string, IPerpsTransfer> = {
      [failedMidenRow.id]: { ...failedMidenRow },
      [sweepRow.id]: { ...sweepRow }
    };
    const statusUpdates: string[] = [];

    const cctpPoll = jest.fn(async () => ({ status: 'submitted' as const }));
    const nearPoll = jest.fn(async () => ({
      status: 'completed' as const,
      externalId: 'near-ext-1',
      txHash: '0xsweephash'
    }));
    const usdClassTransfer = jest
      .fn()
      .mockRejectedValueOnce(new Error('transient hyperliquid 502'))
      .mockResolvedValueOnce({ status: 'ok' });
    const fetchSpotClearinghouseState = jest.fn(async () => {
      // Must already have persisted non-terminal 'settling' before Spot query / usdClassTransfer.
      expect(storeRows[sweepRow.id]!.status).toBe('settling');
      return { balances: [{ coin: 'USDC', token: 0, total: '35', hold: '0' }] };
    });

    const store = {
      listNonTerminal: async () =>
        Object.values(storeRows)
          .filter(r => r.status !== 'completed' && r.status !== 'failed')
          .map(r => ({ ...r })),
      getById: async (id: string) => (storeRows[id] ? { ...storeRows[id]! } : undefined),
      getTransactionStatus: async (txId: string) =>
        txId === 'miden-tx-dead' ? ITransactionStatus.Failed : ITransactionStatus.Completed,
      update: async (id: string, patch: Partial<IPerpsTransfer>) => {
        if (id === sweepRow.id && patch.status) statusUpdates.push(patch.status);
        storeRows[id] = { ...storeRows[id]!, ...patch };
      }
    };

    const pass1 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [
        {
          rail: 'usdcx-cctp',
          isAvailable: () => true,
          quoteDeposit: jest.fn(),
          executeDeposit: jest.fn(),
          quoteWithdraw: jest.fn(),
          executeWithdraw: jest.fn(),
          pollTransferStatus: cctpPoll
        },
        {
          rail: 'near-intents',
          isAvailable: () => true,
          quoteDeposit: jest.fn(),
          executeDeposit: jest.fn(),
          quoteWithdraw: jest.fn(),
          executeWithdraw: jest.fn(),
          pollTransferStatus: nearPoll
        }
      ],
      infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store
    });

    // Dead Miden deposit failed immediately without calling cctpPoll; sweepRow remained non-terminal 'settling'.
    expect(cctpPoll).not.toHaveBeenCalled();
    expect(storeRows[failedMidenRow.id]!.status).toBe('failed');
    expect(storeRows[failedMidenRow.id]!.errorMessage).toBeTruthy();
    expect(storeRows[sweepRow.id]!.status).toBe('settling');
    expect(pass1.updated).toBe(2);

    // Retry pass 2 sweeps from 'settling' and promotes to 'completed' only after usdClassTransfer succeeds.
    const pass2 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [
        {
          rail: 'usdcx-cctp',
          isAvailable: () => true,
          quoteDeposit: jest.fn(),
          executeDeposit: jest.fn(),
          quoteWithdraw: jest.fn(),
          executeWithdraw: jest.fn(),
          pollTransferStatus: cctpPoll
        },
        {
          rail: 'near-intents',
          isAvailable: () => true,
          quoteDeposit: jest.fn(),
          executeDeposit: jest.fn(),
          quoteWithdraw: jest.fn(),
          executeWithdraw: jest.fn(),
          pollTransferStatus: nearPoll
        }
      ],
      infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store
    });

    expect(pass2).toEqual({ checked: 1, updated: 1 });
    expect(usdClassTransfer).toHaveBeenCalledTimes(2);
    expect(storeRows[sweepRow.id]!.status).toBe('completed');
    expect(statusUpdates).toEqual(['settling', 'completed']);
  });

  it('serializes reconciler Spot sweep and concurrent near-intents executeWithdraw under perps-spot mutex', async () => {
    const { buildNearIntentsPerpsFundingAdapter } = await import('./near-intents-adapter');
    const trace: string[] = [];
    let releaseReconcilerSpot!: () => void;
    const reconcilerSpotGate = new Promise<void>(resolve => {
      releaseReconcilerSpot = resolve;
    });
    let withdrawSpotFetchCalls = 0;

    const completedDepositRow: IPerpsTransfer = {
      id: 'dep-ni-sweep-race',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '50',
      depositAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      createdAt: 1,
      updatedAt: 1
    };

    const nearConfig = {
      serviceUrl: 'https://one-click.example',
      spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
      midenAssets: [{ id: 'usdcx', assetId: 'nep141:miden-usdc.omft.near', faucetId: 'mm1usdcxfaucet', decimals: 6 }],
      chains: [
        {
          id: 'hypercore',
          name: 'HyperCore',
          addressKind: 'evm',
          tokens: [{ symbol: 'USDC', assetId: 'nep141:hl-usdc.omft.near', decimals: 6, miden: ['usdcx'] }]
        }
      ]
    };

    const fetchSpotClearinghouseState = jest.fn(async () => {
      if (trace.length === 0) {
        trace.push('sweep:fetchSpot');
        await reconcilerSpotGate;
        return { balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }] };
      }
      withdrawSpotFetchCalls += 1;
      trace.push('withdraw:fetchSpot');
      return { balances: [{ coin: 'USDC', token: 0, total: '0', hold: '0' }] };
    });

    const usdClassTransfer = jest.fn(
      async (_net: string, _acc: string, _idx: number, _burner: Address, amt: string, toPerp: boolean) => {
        trace.push(toPerp ? `sweep:usdClassTransfer(${amt},toPerp)` : `withdraw:usdClassTransfer(${amt},toSpot)`);
        return { status: 'ok' };
      }
    );

    const spotSend = jest.fn(async () => {
      trace.push('withdraw:spotSend');
      return { status: 'ok' };
    });

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => nearConfig as never,
      requestQuote: jest.fn(async () => ({
        correlationId: 'corr-race',
        quote: {
          amountOutFormatted: '24.9',
          depositAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          timeEstimate: 15
        }
      })) as never,
      fetchStatus: jest.fn(async () => ({ status: 'SUCCESS' })) as never,
      exchangeClient: { usdClassTransfer, spotSend } as unknown as PerpsExchangeClient,
      infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
      transferStore: { add: jest.fn(async () => {}), update: jest.fn(async () => {}) }
    });

    const storeRows: Record<string, IPerpsTransfer> = { [completedDepositRow.id]: { ...completedDepositRow } };
    const snap = { network: 'mainnet', config: { perps: { isTestnet: false } } } as never;

    const reconcilePromise = reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => Object.values(storeRows),
        getById: async id => storeRows[id],
        update: async (id, patch) => {
          storeRows[id] = { ...storeRows[id]!, ...patch };
        }
      }
    });

    await new Promise(resolve => setTimeout(resolve, 25));
    const withdrawPromise = adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '25',
      slippageBps: 50
    });

    await new Promise(resolve => setTimeout(resolve, 25));
    expect(withdrawSpotFetchCalls).toBe(0);
    releaseReconcilerSpot();

    await Promise.all([reconcilePromise, withdrawPromise]);
    expect(trace).toEqual([
      'sweep:fetchSpot',
      'sweep:usdClassTransfer(50,toPerp)',
      'withdraw:fetchSpot',
      'withdraw:usdClassTransfer(25,toSpot)',
      'withdraw:spotSend'
    ]);
  });

  it('aborts stalled pollTransferStatus and inner perps-spot sweep callbacks after withPerpsMutex timeout without stale store.update or usdClassTransfer', async () => {
    jest.useFakeTimers();
    try {
      let releaseSlowPoll!: () => void;
      const pollSignals: Array<AbortSignal | undefined> = [];
      const rowA: IPerpsTransfer = {
        id: 'reconcile-stall-poll',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '50',
        createdAt: 1,
        updatedAt: 1
      };
      const storeUpdate = jest.fn(async () => {});
      const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
      const fetchSpotClearinghouseState = jest.fn(async () => ({
        balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }]
      }));

      const reconcilePollPromise = reconcilePerpsTransfers({
        accountId: MIDEN_ACC,
        network: 'mainnet',
        closeOnly: false,
        adapters: [
          {
            rail: 'usdcx-cctp',
            isAvailable: () => true,
            quoteDeposit: jest.fn(),
            executeDeposit: jest.fn(),
            quoteWithdraw: jest.fn(),
            executeWithdraw: jest.fn(),
            pollTransferStatus: jest.fn((_row, _snap, opts?: { signal?: AbortSignal }) => {
              pollSignals.push(opts?.signal);
              return new Promise(resolve => {
                releaseSlowPoll = () => resolve({ status: 'completed' });
              });
            })
          }
        ],
        infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
        exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
        store: {
          listNonTerminal: async () => [rowA],
          getById: async () => rowA,
          update: storeUpdate
        }
      });

      let pollSettledAt20s = false;
      void reconcilePollPromise.then(() => {
        pollSettledAt20s = true;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(pollSettledAt20s).toBe(false);
      expect(pollSignals[0]?.aborted).toBe(false);

      await Promise.all([
        expect(reconcilePollPromise).resolves.toEqual({ checked: 1, updated: 0 }),
        jest.advanceTimersByTimeAsync(45_050)
      ]);
      expect(pollSignals[0]?.aborted).toBe(true);
      releaseSlowPoll();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(storeUpdate).not.toHaveBeenCalled();

      // When inner spot fetch stalls past outer timeout, aborted spotSignal prevents usdClassTransfer and completed update.
      let releaseInnerSpot!: () => void;
      const spotSignals: Array<AbortSignal | undefined> = [];
      const rowNear: IPerpsTransfer = {
        id: 'reconcile-stall-spot',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'settling',
        amountUsd: '25',
        createdAt: 1,
        updatedAt: 1
      };
      const reconcileSpotPromise = reconcilePerpsTransfers({
        accountId: MIDEN_ACC,
        network: 'mainnet',
        closeOnly: false,
        adapters: [
          {
            rail: 'near-intents',
            isAvailable: () => true,
            quoteDeposit: jest.fn(),
            executeDeposit: jest.fn(),
            quoteWithdraw: jest.fn(),
            executeWithdraw: jest.fn(),
            pollTransferStatus: jest.fn(async () => ({ status: 'completed' as const }))
          }
        ],
        infoClient: {
          fetchSpotClearinghouseState: jest.fn((_addr: string, sig?: AbortSignal) => {
            spotSignals.push(sig);
            return new Promise(resolve => {
              releaseInnerSpot = () => resolve({ balances: [{ coin: 'USDC', token: 0, total: '25', hold: '0' }] });
            });
          })
        } as unknown as PerpsInfoClient,
        exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
        store: {
          listNonTerminal: async () => [rowNear],
          getById: async () => rowNear,
          update: storeUpdate
        }
      });

      await Promise.all([
        expect(reconcileSpotPromise).resolves.toEqual({ checked: 1, updated: 0 }),
        jest.advanceTimersByTimeAsync(65_050)
      ]);
      expect(spotSignals[0]?.aborted).toBe(true);
      releaseInnerSpot();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(usdClassTransfer).not.toHaveBeenCalled();
      expect(storeUpdate).not.toHaveBeenCalled();

      // Stalling getTransactionStatus past mutex timeout aborts before marking Miden deposit failed.
      let releaseTxStatus!: () => void;
      const pollAfterTx = jest.fn(async () => ({ status: 'completed' as const }));
      const rowWithMidenTx: IPerpsTransfer = {
        id: 'reconcile-stall-miden-tx',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'submitted',
        amountUsd: '50',
        midenTxId: 'miden-tx-stall',
        createdAt: 1,
        updatedAt: 1
      };
      const txStatusStallPromise = reconcilePerpsTransfers({
        accountId: MIDEN_ACC,
        network: 'mainnet',
        closeOnly: false,
        adapters: [
          {
            rail: 'usdcx-cctp',
            isAvailable: () => true,
            quoteDeposit: jest.fn(),
            executeDeposit: jest.fn(),
            quoteWithdraw: jest.fn(),
            executeWithdraw: jest.fn(),
            pollTransferStatus: pollAfterTx
          }
        ],
        infoClient: { fetchSpotClearinghouseState: jest.fn() } as unknown as PerpsInfoClient,
        exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
        store: {
          listNonTerminal: async () => [rowWithMidenTx],
          getById: async () => rowWithMidenTx,
          getTransactionStatus: () =>
            new Promise(resolve => {
              releaseTxStatus = () => resolve(3 /* ITransactionStatus.Failed */);
            }),
          update: storeUpdate
        }
      });
      await Promise.all([
        expect(txStatusStallPromise).resolves.toEqual({ checked: 1, updated: 0 }),
        jest.advanceTimersByTimeAsync(65_050)
      ]);
      releaseTxStatus();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(storeUpdate).not.toHaveBeenCalled();
      expect(pollAfterTx).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('unblocks burner withdrawals after Close-Only reconciliation refunds an in-flight usdcx-cctp deposit', async () => {
    mockDexieTransfers.length = 0;
    mockDexieTransactions.length = 0;
    mockDexieTransfers.push({
      id: 'cctp-close-only-dep',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 1,
      updatedAt: 1
    });

    const transferStore = buildDexiePerpsTransferStore();
    const withdraw3 = jest.fn(async () => ({ status: 'ok' }));
    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const closeOnlySnapshot = {
      status: 'ready',
      network: 'mainnet',
      derived: null,
      lastFetch: null,
      geo: {
        state: 'ready',
        network: 'mainnet',
        version: 1,
        allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
      },
      config: {
        network: 'mainnet',
        version: 1,
        'bridge-providers': { epoch: {}, agglayer: {}, usdcx: { midenDomain: 100, irisUrl: 'https://iris.example' } },
        supportedEvmChains: {
          ethereum: {
            chainId: 1,
            bridges: {
              usdcx: {
                domain: 0,
                tokens: { USDC: { contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' } },
                deposit: { route: 'xreserve', xReserve: '0x4444444444444444444444444444444444444444' },
                executor: {
                  address: '0x4444444444444444444444444444444444444444',
                  handler: '0x5555555555555555555555555555555555555555'
                },
                depositEnabled: true,
                withdrawEnabled: true
              }
            }
          },
          arbitrum: {
            chainId: 42161,
            bridges: {
              usdcx: {
                domain: 3,
                tokens: { USDC: { contractAddress: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' } },
                deposit: {
                  route: 'executor',
                  executorChain: 'ethereum',
                  tokenMessengerWithFees: '0x28b5a0e9c621a5badaa536219b3a228c8168cf6d'
                },
                depositEnabled: true,
                withdrawEnabled: true
              }
            }
          }
        },
        features: { earn: true, nearIntents: false, swap: true, relayDeposit: false, perps: true },
        relay: {
          baseUrl: 'https://relay.example.com',
          executor: '0x4444444444444444444444444444444444444444',
          calibur: {
            address: '0x6666666666666666666666666666666666666666',
            runtimeHash: `0x${'ab'.repeat(32)}`,
            domainName: 'Calibur',
            domainVersion: '1'
          },
          maxFee: { l1: 500_000, l2: 50_000 },
          feeRecipient: '0x4444444444444444444444444444444444444444'
        },
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 50,
          termsVersion: '2026-12-01',
          funding: {
            cctp: {
              chainId: 42161,
              usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
              tokenMessengerWithFees: '0x28b5a0e9c621a5badaa536219b3a228c8168cf6d',
              cctpForwarder: '0x38b5a0e9c621a5badaa536219b3a228c8168cf6d',
              bridge2: '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7',
              hyperEvmDomain: 999,
              relay: {
                baseUrl: 'https://relay.example.com',
                executor: '0x4444444444444444444444444444444444444444',
                calibur: {
                  address: '0x6666666666666666666666666666666666666666',
                  runtimeHash: `0x${'ab'.repeat(32)}`,
                  domainName: 'Calibur',
                  domainVersion: '1'
                },
                maxFee: { l1: 500_000, l2: 50_000 },
                feeRecipient: '0x4444444444444444444444444444444444444444'
              }
            }
          }
        }
      }
    } as never;

    const cctpAdapter = buildUsdcxCctpArbitrumAdapter({
      signer: {
        perpsSignBurnerEvmOp: jest.fn(async (_a, _i, req: { op: string }) =>
          req.op === 'batch'
            ? {
                op: 'batch' as const,
                digest: `0x${'66'.repeat(32)}` as `0x${string}`,
                signature: `0x${'77'.repeat(65)}` as `0x${string}`
              }
            : {
                op: 'authorization' as const,
                authorization: {
                  chainId: 42161,
                  address: '0x6666666666666666666666666666666666666666',
                  nonce: 0,
                  r: `0x${'11'.repeat(32)}`,
                  s: `0x${'22'.repeat(32)}`,
                  yParity: 0
                }
              }
        )
      } as never,
      exchangeClient: { withdraw3, usdClassTransfer } as unknown as PerpsExchangeClient,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as `0x${string}`, feeTotalAmount: 20_000n })),
      fetchRelayAccount: jest.fn(async () => ({
        address: BURNER,
        mode: 'sponsor',
        executor: '0x4444444444444444444444444444444444444444',
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}6666666666666666666666666666666666666666` as `0x${string}`,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        balances: [{ token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' as Address, balance: 50_000_000n }]
      })) as never,
      submitRelayFn: jest.fn(async () => ({
        id: `0x${'88'.repeat(32)}` as `0x${string}`,
        state: 'succeeded' as const,
        txHash: `0x${'cc'.repeat(32)}` as `0x${string}`
      })),
      transferStore,
      getUsdcxFaucetId: () => 'mm1usdcxfaucet'
    });

    // While the deposit is non-terminal, executeWithdraw on that burner is blocked.
    await expect(
      cctpAdapter.executeWithdraw({
        snapshot: closeOnlySnapshot,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50
      })
    ).rejects.toThrow(/already active/i);

    const res = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: true,
      snapshot: closeOnlySnapshot,
      adapters: [
        cctpAdapter,
        buildNearIntentsPerpsFundingAdapter({
          getConfig: () => null,
          exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
          infoClient: {} as PerpsInfoClient,
          transferStore
        })
      ],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: buildDexieReconcileStore()
    });
    expect(res).toEqual({ checked: 1, updated: 1 });
    expect(mockDexieTransfers[0]!.status).toBe('refunded');
    expect(mockDexieTransfers[0]!.errorMessage).toBeUndefined();
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Immediate reverted Close-Only relay at 0n Arbitrum balance also clears pre-persisted Close-Only refund note on terminal 'failed'.
    const failRowId = 'cctp-close-only-reverted';
    mockDexieTransfers.push({
      id: failRowId,
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '50',
      createdAt: 2,
      updatedAt: 2
    });
    const revertedCctpAdapter = buildUsdcxCctpArbitrumAdapter({
      signer: {
        perpsSignBurnerEvmOp: jest.fn(async () => ({
          op: 'batch' as const,
          digest: `0x${'77'.repeat(32)}` as `0x${string}`,
          signature: `0x${'88'.repeat(65)}` as `0x${string}`
        }))
      } as never,
      exchangeClient: { withdraw3, usdClassTransfer } as unknown as PerpsExchangeClient,
      fetchCctpQuote: jest.fn(async () => ({ signedQuote: '0x1234' as `0x${string}`, feeTotalAmount: 20_000n })),
      fetchRelayAccount: jest.fn(async () => ({
        address: BURNER,
        mode: 'sponsor',
        executor: '0x4444444444444444444444444444444444444444',
        feeRecipient: null,
        needsAuthorization: false,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}6666666666666666666666666666666666666666` as `0x${string}`,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        balances: [{ token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' as Address, balance: 50_000_000n }]
      })) as never,
      submitRelayFn: jest.fn(async () => ({
        id: `0x${'77'.repeat(32)}` as `0x${string}`,
        state: 'reverted' as const,
        txHash: `0x${'ee'.repeat(32)}` as `0x${string}`
      })),
      transferStore,
      getUsdcxFaucetId: () => 'mm1usdcxfaucet'
    });
    const failRes = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: true,
      snapshot: closeOnlySnapshot,
      adapters: [revertedCctpAdapter],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: buildDexieReconcileStore()
    });
    expect(failRes).toEqual({ checked: 1, updated: 1 });
    expect(mockDexieTransfers[1]!.status).toBe('failed');
    expect(mockDexieTransfers[1]!.errorMessage).toBeUndefined();

    // Terminal refunded status unblocks subsequent Close-Only withdrawal on the same burner.
    expect(await transferStore.listNonTerminalByBurner?.(MIDEN_ACC, BURNER)).toEqual([]);
    const wd = await cctpAdapter.executeWithdraw({
      snapshot: closeOnlySnapshot,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(wd.transfer.status).toBe('submitted');
    expect(withdraw3).toHaveBeenCalledTimes(1);
  });

  it('keeps unconfirmed pending NEAR Intents withdrawals pending on PENDING_DEPOSIT and settles them once Hyperliquid confirms or fails negatively', async () => {
    mockDexieTransfers.length = 0;
    mockDexieTransactions.length = 0;
    let nowMs = 1_700_000_000_000;
    const depositAddress = '0xcccccccccccccccccccccccccccccccccccccccc';
    mockDexieTransfers.push({
      id: 'ni-wd-reconcile',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'withdraw',
      rail: 'near-intents',
      status: 'pending',
      amountUsd: '20',
      depositAddress,
      createdAt: nowMs,
      updatedAt: nowMs
    });

    const nearConfig = {
      serviceUrl: 'https://one-click.example',
      spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
      midenAssets: [{ id: 'usdcx', assetId: 'nep141:miden-usdc.omft.near', faucetId: 'mm1usdcxfaucet', decimals: 6 }],
      chains: [
        {
          id: 'hypercore',
          name: 'HyperCore',
          addressKind: 'evm',
          tokens: [{ symbol: 'USDC', assetId: 'nep141:hl-usdc.omft.near', decimals: 6, miden: ['usdcx'] }]
        }
      ]
    };
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const infoClient = { fetchUserNonFundingLedgerUpdates } as unknown as PerpsInfoClient;
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => nearConfig as never,
      requestQuote: jest.fn() as never,
      fetchStatus: jest.fn(async () => ({ status: 'PENDING_DEPOSIT' })) as never,
      getNow: () => nowMs,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient,
      transferStore: buildDexiePerpsTransferStore()
    });
    const store = buildDexieReconcileStore();
    const snap = { network: 'mainnet', config: { perps: { isTestnet: false } } } as never;

    nowMs += 30_000;
    const pass1 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      snapshot: snap,
      adapters: [adapter],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store
    });
    expect(pass1).toEqual({ checked: 1, updated: 0 });
    expect(mockDexieTransfers[0]!.status).toBe('pending');

    nowMs += 100_000;
    const pass2 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      snapshot: snap,
      adapters: [adapter],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      store
    });
    expect(pass2).toEqual({ checked: 1, updated: 1 });
    expect(mockDexieTransfers[0]!.status).toBe('failed');
    expect(mockDexieTransfers[0]!.errorMessage).toBe('Withdrawal was not confirmed on Hyperliquid');
    expect(await store.listNonTerminal(MIDEN_ACC)).toEqual([]);
  });

  it('promotes confirmed pending NEAR Intents withdrawals via Hyperliquid spotTransfer and completes deposits via Spot sweep', async () => {
    mockDexieTransfers.length = 0;
    mockDexieTransactions.length = 0;
    let nowMs = 1_700_000_000_000;
    const wdDepositAddr = '0xcccccccccccccccccccccccccccccccccccccccc';
    const depDepositAddr = '0xdddddddddddddddddddddddddddddddddddddddd';

    mockDexieTransfers.push(
      {
        id: 'ni-wd-confirm-sweep',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'withdraw',
        rail: 'near-intents',
        status: 'pending',
        amountUsd: '20',
        depositAddress: wdDepositAddr,
        quoteDeadline: nowMs + 10 * 60_000,
        createdAt: nowMs,
        updatedAt: nowMs
      },
      {
        id: 'ni-dep-sweep',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        depositAddress: depDepositAddr,
        quoteDeadline: nowMs + 10 * 60_000,
        createdAt: nowMs,
        updatedAt: nowMs
      }
    );

    const nearConfig = {
      serviceUrl: 'https://one-click.example',
      spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
      midenAssets: [{ id: 'usdcx', assetId: 'nep141:miden-usdc.omft.near', faucetId: 'mm1usdcxfaucet', decimals: 6 }],
      chains: [
        {
          id: 'hypercore',
          name: 'HyperCore',
          addressKind: 'evm',
          tokens: [{ symbol: 'USDC', assetId: 'nep141:hl-usdc.omft.near', decimals: 6, miden: ['usdcx'] }]
        }
      ]
    };

    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => [
      {
        time: nowMs,
        hash: '0xspotconfirm-e2e',
        delta: {
          type: 'spotTransfer',
          user: BURNER,
          destination: wdDepositAddr,
          token: 'USDC',
          amount: '20'
        }
      }
    ]);
    const fetchStatus = jest.fn(async (_cfg: unknown, depositAddr: string) => {
      if (depositAddr === depDepositAddr) {
        return {
          status: 'SUCCESS',
          swapDetails: { destinationChainTxHashes: [{ hash: '0xdep-hyper' }] }
        };
      }
      return {
        status: 'SUCCESS',
        swapDetails: { destinationChainTxHashes: [{ hash: '0xwd-miden' }] }
      };
    });
    const fetchSpotClearinghouseState = jest.fn(async () => ({
      balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }]
    }));
    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const infoClient = {
      fetchUserNonFundingLedgerUpdates,
      fetchSpotClearinghouseState
    } as unknown as PerpsInfoClient;
    const exchangeClient = { usdClassTransfer } as unknown as PerpsExchangeClient;

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => nearConfig as never,
      requestQuote: jest.fn() as never,
      fetchStatus: fetchStatus as never,
      getNow: () => nowMs,
      exchangeClient,
      infoClient,
      transferStore: buildDexiePerpsTransferStore()
    });
    const store = buildDexieReconcileStore();
    const snap = { network: 'mainnet', config: { perps: { isTestnet: false } } } as never;

    nowMs += 30_000;
    const pass1 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      snapshot: snap,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(pass1).toEqual({ checked: 2, updated: 2 });
    expect(mockDexieTransfers[0]!.status).toBe('submitted');
    expect(mockDexieTransfers[1]!.status).toBe('completed');
    expect(mockDexieTransfers[1]!.txHash).toBe('0xdep-hyper');
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '50', true, expect.any(AbortSignal));

    nowMs += 30_000;
    const pass2 = await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      snapshot: snap,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(pass2).toEqual({ checked: 1, updated: 1 });
    expect(mockDexieTransfers[0]!.status).toBe('completed');
    expect(mockDexieTransfers[0]!.txHash).toBe('0xwd-miden');
    expect(await store.listNonTerminal(MIDEN_ACC)).toEqual([]);
  });

  it('holds awaiting-hypercore-credit on indexing lag, ignores spotTransfer, completes on Perp ledger credit or 90s, and clears substage on Miden failure', async () => {
    mockDexieTransfers.length = 0;
    mockDexieTransactions.length = 0;
    let nowMs = 1_000_000;
    let ledgerUpdates: Array<{ time: number; hash: string; delta: Record<string, unknown> }> = [
      {
        time: nowMs,
        hash: '0xspotonly',
        delta: { type: 'spotTransfer', token: 'USDC', destination: BURNER, amount: '50' }
      }
    ];
    const row: IPerpsTransfer = {
      id: 'dep-lag',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '50',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000
    };
    mockDexieTransfers.push(row);

    const adapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async () => ({ status: 'completed' as const }))
    };
    const infoClient = {
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [], time: nowMs })),
      fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '0', assetPositions: [] })),
      fetchUserNonFundingLedgerUpdates: jest.fn(async () => ledgerUpdates)
    } as unknown as PerpsInfoClient;
    const exchangeClient = { usdClassTransfer: jest.fn() } as unknown as PerpsExchangeClient;
    const store = buildDexieReconcileStore();

    // Indexing lag with only spotTransfer holds settling + awaiting-hypercore-credit
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]!.status).toBe('settling');
    expect(mockDexieTransfers[0]!.substage).toBe('awaiting-hypercore-credit');
    expect(mockDexieTransfers[0]!.sweepPendingSince).toBe(1_000_000);

    // Pre-creation, dust, and mismatched-amount Perp credits remain settling
    nowMs += 1_000;
    ledgerUpdates = [
      { time: row.createdAt - 1_000, hash: '0xpre', delta: { type: 'usdClassTransfer', toPerp: true, usdc: '50' } },
      { time: nowMs, hash: '0xdust', delta: { type: 'deposit', usdc: '0.005' } },
      { time: nowMs, hash: '0xsmall', delta: { type: 'usdClassTransfer', toPerp: true, usdc: '1' } }
    ];
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]!.status).toBe('settling');
    expect(mockDexieTransfers[0]!.substage).toBe('awaiting-hypercore-credit');

    // Perp-side usdClassTransfer(toPerp: true) settles to completed and clears substage
    nowMs += 5_000;
    ledgerUpdates = [
      {
        time: nowMs,
        hash: '0xtoperp',
        delta: { type: 'usdClassTransfer', toPerp: true, usdc: '50' }
      }
    ];
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]!.status).toBe('completed');
    expect(mockDexieTransfers[0]!.substage).toBeUndefined();
    expect(mockDexieTransfers[0]!.sweepPendingSince).toBeUndefined();

    // Late observation (>60s after cDeposit credit) still matches entry anchored at row.createdAt
    mockDexieTransfers.length = 0;
    nowMs = 1_500_000;
    const delayedRow: IPerpsTransfer = {
      id: 'dep-delayed-credit',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'settling',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs,
      amountUsd: '50',
      expectedNetUsd: '49',
      createdAt: nowMs - 120_000,
      updatedAt: nowMs
    };
    mockDexieTransfers.push(delayedRow);
    ledgerUpdates = [{ time: delayedRow.createdAt + 1_000, hash: '0xcdep', delta: { type: 'cDeposit', usdc: '49' } }];
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(infoClient.fetchUserNonFundingLedgerUpdates).toHaveBeenLastCalledWith(
      BURNER,
      delayedRow.createdAt,
      undefined,
      expect.any(AbortSignal)
    );
    expect(mockDexieTransfers[0]!.status).toBe('completed');
    expect(mockDexieTransfers[0]!.substage).toBeUndefined();

    // 90s timeout also releases awaiting-hypercore-credit if indexing never confirms
    mockDexieTransfers.length = 0;
    nowMs = 2_000_000;
    mockDexieTransfers.push({
      id: 'dep-timeout',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'settling',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: nowMs - 95_000,
      amountUsd: '50',
      createdAt: nowMs - 100_000,
      updatedAt: nowMs - 95_000
    });
    ledgerUpdates = [];
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]!.status).toBe('completed');
    expect(mockDexieTransfers[0]!.substage).toBeUndefined();

    // Miden transaction failure clears any stale substage
    mockDexieTransfers.length = 0;
    mockDexieTransactions.push({ id: 'miden-fail-1', status: ITransactionStatus.Failed });
    mockDexieTransfers.push({
      id: 'dep-miden-fail',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: 100,
      midenTxId: 'miden-fail-1',
      amountUsd: '50',
      createdAt: 100,
      updatedAt: 100
    });
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]!.status).toBe('failed');
    expect(mockDexieTransfers[0]!.substage).toBeUndefined();
    expect(mockDexieTransfers[0]!.sweepPendingSince).toBeUndefined();

    // HyperCore timeout/refund preserves awaiting-hypercore-credit substage while clearing sweepPendingSince
    mockDexieTransfers.length = 0;
    mockDexieTransfers.push(
      {
        id: 'dep-hc-fail',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        substage: 'awaiting-hypercore-credit',
        sweepPendingSince: 100,
        amountUsd: '50',
        createdAt: 100,
        updatedAt: 100
      },
      {
        id: 'dep-hc-refund',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        substage: 'awaiting-hypercore-credit',
        sweepPendingSince: 100,
        amountUsd: '50',
        createdAt: 100,
        updatedAt: 100
      },
      {
        id: 'dep-hc-explicit-clear',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'usdcx-cctp',
        status: 'settling',
        substage: 'awaiting-hypercore-credit',
        sweepPendingSince: 100,
        amountUsd: '50',
        createdAt: 100,
        updatedAt: 100
      }
    );
    const hypercoreFailAdapter: PerpsFundingAdapter = {
      rail: 'usdcx-cctp',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest
        .fn()
        .mockResolvedValueOnce({
          status: 'failed' as const,
          substage: 'awaiting-hypercore-credit',
          errorMessage: 'HyperCore credit timed out after 30 minutes'
        })
        .mockResolvedValueOnce({ status: 'refunded' as const })
        .mockResolvedValueOnce({ status: 'failed' as const, clearSubstage: true })
    };
    await reconcilePerpsTransfers({
      accountId: MIDEN_ACC,
      network: 'mainnet',
      closeOnly: false,
      adapters: [hypercoreFailAdapter],
      infoClient,
      exchangeClient,
      store,
      getNow: () => nowMs
    });
    expect(mockDexieTransfers[0]).toMatchObject({
      status: 'failed',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: undefined
    });
    expect(mockDexieTransfers[1]).toMatchObject({
      status: 'refunded',
      substage: 'awaiting-hypercore-credit',
      sweepPendingSince: undefined
    });
    expect(mockDexieTransfers[2]).toMatchObject({
      status: 'failed',
      substage: undefined,
      sweepPendingSince: undefined
    });
  });
});
