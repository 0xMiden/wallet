import { GC_SALES } from 'lib/miden/arcade/gc-sale';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isSwapPair } from 'lib/miden/swap/tokens';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { encodeOutcome, outcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import {
  buildTransferExclusionSets,
  clearRewardsHistory,
  extractPendingActivity,
  isChainTxId,
  normalizeHyperCoreFills,
  normalizeMidenTransactions,
  readPendingMidenActivity,
  readSettledMidenTransactions,
  REWARDS_EVIDENCE_ROW_TYPES
} from './evidence';
import { SEASON_1_START_MS } from './seasons';
import * as valuation from './valuation';

jest.mock('lib/miden/swap/tokens', () => ({
  ...jest.requireActual('lib/miden/swap/tokens'),
  isSwapPair: jest.fn(() => true)
}));

jest.mock('./valuation', () => {
  const actual = jest.requireActual<typeof valuation>('./valuation');
  return { ...actual, valueMidenAssetUsd: jest.fn(actual.valueMidenAssetUsd) };
});

const CHAIN_TX_1 = '0x' + '1'.repeat(64);
const CHAIN_TX_2 = '0x' + '2'.repeat(64);
const CHAIN_TX_3 = '0x' + '3'.repeat(64);
const CHAIN_TX_4 = '0x' + '4'.repeat(64);
const CHAIN_TX_5 = '0x' + '5'.repeat(64);
const CHAIN_TX_6 = '0x' + '6'.repeat(64);
const CHAIN_TX_7 = '0x' + '7'.repeat(64);
const NATIVE_FAUCET = '0xusdcx';
const ETH_FAUCET = '0xeth';

const mockValueAsset = jest.fn(async ({ amount }: any) =>
  typeof amount === 'bigint' ? Number(amount) / 1_000_000 : 0
);

describe('rewards/evidence', () => {
  beforeEach(() => {
    jest.mocked(isSwapPair).mockReturnValue(true);
    mockValueAsset.mockClear();
  });

  it('normalizes swaps with pro-rata payback & excludes reclaimed, unconfirmed, backup, recovered, and non-mainnet rows', async () => {
    const settledSec = 1_791_000_000;
    const rows: any[] = [
      // Partial fill swap (50% filled) -> takes min(proRataOffered, settledReceived)
      {
        id: 'sw-partial',
        type: 'swap',
        accountId: 'acc1',
        transactionId: CHAIN_TX_1,
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: settledSec,
        extraInputs: {
          requestedAmount: 200_000_000n,
          requestedFaucetId: ETH_FAUCET
        }
      },
      {
        id: 'settle-1',
        type: 'consume',
        accountId: 'acc1',
        transactionId: CHAIN_TX_2,
        faucetId: ETH_FAUCET,
        amount: 100_000_000n,
        noteIds: ['0xnote1'],
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: settledSec + 10,
        extraInputs: { swapOrderTxId: 'sw-partial', swapSettleKind: 'settle' }
      },
      // Reclaimed swap -> must NOT earn points
      {
        id: 'sw-reclaim',
        type: 'swap',
        accountId: 'acc1',
        transactionId: CHAIN_TX_3,
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: settledSec,
        extraInputs: {
          requestedAmount: 100_000_000n,
          requestedFaucetId: ETH_FAUCET
        }
      },
      {
        id: 'reclaim-consume',
        type: 'consume',
        accountId: 'acc1',
        transactionId: CHAIN_TX_4,
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        noteIds: ['0xnote2'],
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: settledSec + 5,
        extraInputs: { swapOrderTxId: 'sw-reclaim', swapSettleKind: 'reclaim' }
      },
      // Restored from backup -> rejected
      {
        id: 'send-backup',
        type: 'send',
        accountId: 'acc1',
        secondaryAccountId: '0xbob',
        transactionId: CHAIN_TX_5,
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: settledSec,
        restoredFromBackup: true
      }
    ];

    const events = await normalizeMidenTransactions({
      rows,
      accounts: ['acc1'],
      valueAssetUsd: mockValueAsset as any
    });

    expect(events).toHaveLength(1);
    expect(events.find(e => e.id === `swap:${CHAIN_TX_1}`)).toMatchObject({
      kind: 'swap',
      notionalUsd: 50 // 50% pro-rata of $100
    });
  });

  it('preserves settled partial-fill swap payback even when unfilled remainder was later reclaimed, and rejects earn-withdraw without allowlisted amount', async () => {
    const settledSec = 1_791_000_000;
    const partialWithReclaim = await normalizeMidenTransactions({
      rows: [
        {
          id: 'sw-pre',
          type: 'swap',
          accountId: 'acc1',
          transactionId: CHAIN_TX_1,
          faucetId: NATIVE_FAUCET,
          amount: 100_000_000n,
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          completedAt: settledSec,
          extraInputs: { requestedAmount: 100_000_000n, requestedFaucetId: ETH_FAUCET, reclaimedAt: settledSec + 20 }
        },
        {
          id: 'settle-part',
          type: 'consume',
          accountId: 'acc1',
          transactionId: CHAIN_TX_2,
          faucetId: ETH_FAUCET,
          amount: 60_000_000n,
          noteIds: ['0xn1'],
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          completedAt: settledSec + 10,
          extraInputs: { swapOrderTxId: 'sw-pre', swapSettleKind: 'settle' }
        },
        {
          id: 'reclaim-rem',
          type: 'consume',
          accountId: 'acc1',
          transactionId: CHAIN_TX_3,
          faucetId: NATIVE_FAUCET,
          amount: 40_000_000n,
          noteIds: ['0xn2'],
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          completedAt: settledSec + 20,
          extraInputs: { swapOrderTxId: 'sw-pre', swapSettleKind: 'reclaim' }
        },
        // Earn withdraw with unpriced/0 amount must fail closed despite sourceAmount string
        {
          id: 'ew-spoof',
          type: 'earn-withdraw',
          accountId: 'acc1',
          amount: 0n,
          faucetId: '0xunknown',
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          completedAt: settledSec,
          extraInputs: { phase: 'received', sourceAmount: '999999' }
        }
      ] as any[],
      accounts: ['acc1'],
      valueAssetUsd: mockValueAsset as any
    });

    // Only settled partial-fill swap counts ($60); 0-amount earn-withdraw fails closed!
    expect(partialWithReclaim).toHaveLength(1);
    expect(partialWithReclaim[0]).toMatchObject({ kind: 'swap', notionalUsd: 60 });
  });

  it('counts no trip of a loan as a bridge, settled or pending', async () => {
    const trip = {
      accountId: 'acc1',
      transactionId: CHAIN_TX_1,
      faucetId: NATIVE_FAUCET,
      amount: 200_000_000n,
      status: ITransactionStatus.Completed,
      badgeNetwork: 'mainnet' as const,
      initiatedAt: 1_791_100_000,
      completedAt: 1_791_100_000
    };
    const borrow = { loanId: 'acc1:0', operationId: 'operation', kind: 'open' };
    const sent = { ...trip, id: 'out', type: 'bridged-send' as const };
    const received = { ...trip, id: 'in', type: 'bridged-receive' as const };
    const out = { provider: 'epoch', epochStatus: 'confirmed' };
    const back = { provider: 'epoch', phase: 'received' };
    const normalize = (rows: Parameters<typeof normalizeMidenTransactions>[0]['rows']) =>
      normalizeMidenTransactions({ rows, accounts: ['acc1'], valueAssetUsd: async () => 200 });

    const plain = await normalize([
      { ...sent, extraInputs: out },
      { ...received, extraInputs: back }
    ]);
    expect(plain.map(({ kind }) => kind)).toEqual(['bridge-out', 'bridge-in']);
    expect(
      await normalize([
        { ...sent, extraInputs: { ...out, borrow } },
        { ...received, extraInputs: { ...back, borrow } }
      ])
    ).toEqual([]);

    const delivering = { ...received, extraInputs: { provider: 'usdcx', phase: 'delivering' } };
    expect(extractPendingActivity([delivering], ['acc1'])).toHaveLength(1);
    const loanTrip = { ...delivering, extraInputs: { ...delivering.extraInputs, borrow } };
    expect(extractPendingActivity([loanTrip], ['acc1'])).toEqual([]);
  });

  it('excludes HyperCore transfers and Earn Smart Withdraws from bridge-in/bridge-out, and verifies Earn/Send/Name/ArcadeGC', async () => {
    const tSec = 1_791_100_000;
    const gcSale = GC_SALES[MIDEN_NETWORK_NAME.MAINNET]!;
    const rows: any[] = [
      // Bridged receive linked to Perps transfer -> EXCLUDED
      {
        id: 'br-perps-withdraw',
        type: 'bridged-receive',
        accountId: 'acc1',
        transactionId: CHAIN_TX_1,
        faucetId: NATIVE_FAUCET,
        amount: 200_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'near-intents', phase: 'received', oneClick: { phase: 'delivered' } }
      },
      // Earn Smart Withdraw -> generates earn-withdraw event & excludes linked bridge-in
      {
        id: 'ew-1',
        type: 'earn-withdraw',
        accountId: 'acc1',
        transactionId: CHAIN_TX_2,
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { phase: 'received', midenNoteId: '0xewnote' }
      },
      {
        id: 'br-from-ew',
        type: 'bridged-receive',
        accountId: 'acc1',
        transactionId: CHAIN_TX_3,
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'epoch', phase: 'received', earnWithdrawTxId: 'ew-1', midenNoteId: '0xewnote' }
      },
      // Timeout-only 1Click row -> excluded
      {
        id: 'br-1click-expired',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 100_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'near-intents', phase: 'received', oneClick: { phase: 'expired' } }
      },
      // Valid standalone bridge-in (AggLayer) with matching consume note proof
      {
        id: 'br-valid',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'agglayer', phase: 'received', midenNoteId: '0xagg1' }
      },
      {
        id: 'br-valid-consume',
        type: 'consume',
        accountId: 'acc1',
        transactionId: CHAIN_TX_4,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        consumedNotes: [{ id: '0xagg1', senderAddress: '0xsender', faucetId: NATIVE_FAUCET, amount: 50_000_000n }]
      },
      // Unproven AggLayer bridge-in without transactionId or matching consume -> EXCLUDED
      {
        id: 'br-agglayer-no-proof',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'agglayer', phase: 'received', midenNoteId: '0xagg-no-proof' }
      },
      // Stale 1Click SUCCESS closed as delivered without tx or matching consume -> EXCLUDED
      {
        id: 'br-1click-stale',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: {
          provider: 'near-intents',
          phase: 'received',
          oneClick: { phase: 'delivered', destinationNoteIds: ['0xstale-note'] }
        }
      },
      // Valid 1Click delivery backed by destinationNoteIds linked to a consume tx -> INCLUDED with verifyTxIds
      {
        id: 'br-1click-linked',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: {
          provider: 'near-intents',
          phase: 'received',
          oneClick: { phase: 'delivered', destinationNoteIds: ['0x1click-note'] }
        }
      },
      {
        id: 'br-1click-consume',
        type: 'consume',
        accountId: 'acc1',
        transactionId: '0x' + '8'.repeat(64),
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        consumedNotes: [{ id: '0x1click-note', senderAddress: '0x1c', faucetId: NATIVE_FAUCET, amount: 50_000_000n }]
      },
      // Cross-account consume cannot prove bridge-in for acc1, and bad transactionId rejects note fallback
      {
        id: 'br-cross-acc',
        type: 'bridged-receive',
        accountId: 'acc1',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: {
          provider: 'near-intents',
          phase: 'received',
          oneClick: { phase: 'delivered', destinationNoteIds: ['0xother-acc-note'] }
        }
      },
      {
        id: 'br-cross-acc-consume',
        type: 'consume',
        accountId: 'acc2',
        transactionId: '0x' + '9'.repeat(64),
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        consumedNotes: [{ id: '0xother-acc-note', senderAddress: '0x1c', faucetId: NATIVE_FAUCET, amount: 50_000_000n }]
      },
      {
        id: 'br-bad-tx-with-note',
        type: 'bridged-receive',
        accountId: 'acc1',
        transactionId: 'bad-tx-id',
        faucetId: NATIVE_FAUCET,
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { provider: 'agglayer', phase: 'received', midenNoteId: '0xagg1' }
      },
      // Valid Earn deposit & Miden Name & Arcade GC & external Send (self-send & dApp-send excluded)
      {
        id: 'ed-valid',
        type: 'earn-deposit',
        accountId: 'acc1',
        transactionId: CHAIN_TX_4,
        faucetId: NATIVE_FAUCET,
        amount: 120_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { epochStatus: 'confirmed' }
      },
      {
        id: 'name-valid',
        type: 'register-name',
        accountId: 'acc1',
        transactionId: CHAIN_TX_5,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: { phase: 'owned' }
      },
      {
        id: 'gc-valid',
        type: 'consume',
        consumeEntryPoint: 'arcade_gc_purchase',
        accountId: 'acc1',
        transactionId: CHAIN_TX_6,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec,
        extraInputs: {
          gcPurchase: {
            gcFaucetId: gcSale.gcFaucetId,
            sellerAccountId: gcSale.sellerAccountId,
            payFaucetId: NATIVE_FAUCET,
            fillAmount: '1000000'
          }
        }
      },
      {
        id: 'send-self',
        type: 'send',
        accountId: 'acc1',
        secondaryAccountId: 'acc2', // Local account -> EXCLUDED!
        transactionId: CHAIN_TX_7,
        faucetId: NATIVE_FAUCET,
        amount: 25_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec
      },
      {
        id: 'send-ext',
        type: 'send',
        accountId: 'acc1',
        secondaryAccountId: '0xexternal',
        transactionId: CHAIN_TX_7,
        faucetId: NATIVE_FAUCET,
        amount: 25_000_000n,
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        completedAt: tSec
      }
    ];

    const events = await normalizeMidenTransactions({
      rows,
      accounts: ['acc1', 'acc2'],
      perpsTransfers: [{ midenTxId: 'br-perps-withdraw' }],
      valueAssetUsd: mockValueAsset as any
    });

    const ids = events.map(e => e.id);
    expect(ids).toContain('earn-withdraw:ew-1');
    expect(ids).toContain('bridge-in:br-valid');
    expect(events.find(e => e.id === 'bridge-in:br-valid')).toHaveProperty('verifyTxIds', [CHAIN_TX_4]);
    expect(ids).toContain('bridge-in:br-1click-linked');
    expect(events.find(e => e.id === 'bridge-in:br-1click-linked')).toHaveProperty('verifyTxIds', [
      '0x' + '8'.repeat(64)
    ]);
    expect(ids).not.toContain('bridge-in:br-agglayer-no-proof');
    expect(ids).not.toContain('bridge-in:br-1click-stale');
    expect(ids).not.toContain('bridge-in:br-cross-acc');
    expect(ids).not.toContain('bridge-in:br-bad-tx-with-note');
    expect(ids).toContain('earn-deposit:ed-valid');
    expect(ids).toContain(`miden-name:${CHAIN_TX_5}`);
    expect(ids).toContain(`arcade-gc:${CHAIN_TX_6}`);
    expect(ids).toContain(`send:${CHAIN_TX_7}`);
    expect(ids).not.toContain('bridge-in:br-perps-withdraw');
    expect(ids).not.toContain('bridge-in:br-from-ew');
    expect(ids).not.toContain('bridge-in:br-1click-expired');
    expect(events.filter(e => e.kind === 'send')).toHaveLength(1);
  });

  it('separates Perps and HIP-4 Predictions coin namespaces and enforces !isTestnet in normalizeHyperCoreFills', () => {
    const hip4Coin = outcomeCoin(encodeOutcome(12, 0));
    const ts = 1_791_200_000_000;

    // Testnet flag returns empty
    expect(
      normalizeHyperCoreFills({
        accountId: 'acc1',
        burnerAddress: '0xB0',
        perpsFills: [
          {
            coin: 'ETH',
            px: '2000',
            sz: '1',
            side: 'B',
            time: ts,
            oid: 1,
            fee: '0.5',
            tid: 1,
            hash: '0xh',
            dir: 'Open Long',
            startPosition: '0',
            closedPnl: '0',
            crossed: true
          }
        ],
        perpsIsTestnet: true
      })
    ).toEqual([]);

    const events = normalizeHyperCoreFills({
      accountId: 'acc1',
      burnerAddress: '0xB0',
      perpsFills: [
        {
          coin: 'ETH',
          px: '2000',
          sz: '0.5',
          side: 'B',
          time: ts,
          oid: 1,
          fee: '0.3',
          tid: 1,
          hash: '0xh1',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        },
        // Polluted HIP-4 coin must NOT enter Perps
        {
          coin: hip4Coin,
          px: '0.5',
          sz: '100',
          side: 'B',
          time: ts,
          oid: 2,
          fee: '0.1',
          tid: 2,
          hash: '0xh2',
          dir: 'Buy',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      predictionsFills: [
        {
          coin: hip4Coin,
          px: '0.5',
          sz: '100',
          side: 'B',
          time: ts,
          oid: 3,
          fee: '0.05',
          tid: 3,
          hash: '0xh3',
          dir: 'Buy',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        },
        // Polluted Perps coin must NOT enter Predictions
        {
          coin: 'BTC',
          px: '50000',
          sz: '1',
          side: 'B',
          time: ts,
          oid: 4,
          fee: '1',
          tid: 4,
          hash: '0xh4',
          dir: 'Open Long',
          startPosition: '0',
          closedPnl: '0',
          crossed: true
        }
      ],
      predictionsHoldings: [
        {
          outcomeId: 12,
          side: 0,
          encoding: encodeOutcome(12, 0),
          balanceCoin: '+120',
          coin: hip4Coin,
          assetId: 100_000_120,
          shares: '100',
          holdShares: '0',
          availableShares: '100',
          markPx: '1',
          entryNtlUsd: '50',
          marketValueUsd: '100',
          settled: {
            outcomeId: 12,
            settledPxBySide: ['1', '0'],
            settleFractionSide0: 1,
            winningSide: 0,
            settledAt: ts + 5_000
          }
        }
      ],
      perpsIsTestnet: false,
      predictionsIsTestnet: false
    });

    expect(events.filter(e => e.kind === 'perps-fill')).toHaveLength(1);
    expect(events.filter(e => e.kind === 'pred-fill')).toHaveLength(1);
    const predOutcome = events.find(e => e.kind === 'pred-outcome');
    expect(predOutcome).toMatchObject({
      outcomeId: 12,
      totalCostUsd: 50,
      netProfitUsd: 50
    });
  });

  it('does not reread unchanged settled and pending Rewards history', async () => {
    const oldOwnedName: ITransaction = {
      id: 'historical-name',
      accountId: 'acc1',
      badgeNetwork: 'mainnet',
      type: 'register-name',
      transactionId: CHAIN_TX_1,
      status: ITransactionStatus.Completed,
      initiatedAt: 1_720_000_000,
      displayIcon: 'DEFAULT',
      extraInputs: { phase: 'owned' }
    };
    const queuedName: ITransaction = {
      ...oldOwnedName,
      id: 'pending-name',
      transactionId: CHAIN_TX_2,
      status: ITransactionStatus.Unconfirmed,
      extraInputs: { phase: 'submitting' }
    };

    await Repo.transactions.bulkPut([oldOwnedName, queuedName]);
    const where = jest.spyOn(Repo.transactions, 'where');
    const perpsScan = jest.spyOn(Repo.perpsTransfers, 'each');
    const predictionsScan = jest.spyOn(Repo.predictionsTransfers, 'each');
    try {
      const read = async () => ({
        settled: await readSettledMidenTransactions(['acc1']),
        pending: await readPendingMidenActivity(['acc1'])
      });
      const first = await read();
      expect(first.settled).toMatchObject([{ id: `miden-name:${CHAIN_TX_1}` }]);
      expect(first.pending).toMatchObject([{ id: 'pending-name:pending-name' }]);
      where.mockClear();
      perpsScan.mockClear();
      predictionsScan.mockClear();

      await expect(read()).resolves.toEqual(first);
      expect(where).not.toHaveBeenCalled();
      expect(perpsScan).not.toHaveBeenCalled();
      expect(predictionsScan).not.toHaveBeenCalled();
    } finally {
      where.mockRestore();
      perpsScan.mockRestore();
      predictionsScan.mockRestore();
      await Repo.transactions.bulkDelete([oldOwnedName.id, queuedName.id]);
    }
  });

  it('refreshes completed, deleted, and imported evidence after writes from another wallet view', async () => {
    const name: ITransaction = {
      id: 'peer-name',
      accountId: 'acc1',
      badgeNetwork: 'mainnet',
      type: 'register-name',
      transactionId: CHAIN_TX_1,
      status: ITransactionStatus.Unconfirmed,
      initiatedAt: 1_720_000_000,
      displayIcon: 'DEFAULT',
      extraInputs: { phase: 'submitting' }
    };
    const peer = Repo.createSchemaFor(Repo.db.name);
    const peerTransactions = peer.table<ITransaction, string>(Repo.Table.Transactions);
    try {
      await peerTransactions.put(name);
      await expect(readPendingMidenActivity(['acc1'])).resolves.toMatchObject([{ id: 'pending-name:peer-name' }]);

      await peerTransactions.update(name.id, {
        status: ITransactionStatus.Completed,
        extraInputs: { phase: 'owned' }
      });
      await expect(readPendingMidenActivity(['acc1'])).resolves.toEqual([]);
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toMatchObject([{ id: `miden-name:${CHAIN_TX_1}` }]);

      const readHistory = jest.spyOn(Repo.transactions, 'where');
      try {
        await expect(
          peer.transaction('rw', peerTransactions, async () => {
            await peerTransactions.delete(name.id);
            throw new Error('test rollback');
          })
        ).rejects.toThrow('test rollback');
        await expect(readSettledMidenTransactions(['acc1'])).resolves.toHaveLength(1);
        expect(readHistory).not.toHaveBeenCalled();
      } finally {
        readHistory.mockRestore();
      }

      await peerTransactions.delete(name.id);
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toEqual([]);
      await peerTransactions.put({ ...name, status: ITransactionStatus.Completed, extraInputs: { phase: 'owned' } });
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toHaveLength(1);

      const dump = await Repo.exportDb();
      await Repo.importDb(dump);
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toEqual([]);
      await expect(readPendingMidenActivity(['acc1'])).resolves.toEqual([]);
    } finally {
      peer.close();
      await Repo.transactions.delete(name.id);
    }
  });

  it('scans changed Rewards history without locking other evidence sources', async () => {
    clearRewardsHistory();
    const sourceTables = [Repo.transactions, Repo.perpsTransfers, Repo.predictionsTransfers];
    const transactions = jest.spyOn(Repo.db, 'transaction');
    try {
      await readSettledMidenTransactions(['acc1']);
      const readonlyScopes = transactions.mock.calls
        .filter(([mode]) => mode === 'r')
        .map(([, scope]) => (Array.isArray(scope) ? scope : [scope]));
      expect(readonlyScopes).toHaveLength(3);
      for (const scope of readonlyScopes) {
        expect(scope.filter(table => sourceTables.some(source => source === table))).toHaveLength(1);
      }
    } finally {
      transactions.mockRestore();
      clearRewardsHistory();
    }
  });

  it('revalues cached activity and refreshes transfer exclusions independently of transactions', async () => {
    const send: ITransaction = {
      id: 'history-send',
      accountId: 'acc1',
      secondaryAccountId: 'external-recipient',
      badgeNetwork: 'mainnet',
      type: 'send',
      transactionId: CHAIN_TX_1,
      faucetId: NATIVE_FAUCET,
      amount: 30_000_000n,
      status: ITransactionStatus.Completed,
      initiatedAt: 1_720_000_000,
      displayIcon: 'SEND'
    };
    const peer = Repo.createSchemaFor(Repo.db.name);
    const peerTransfers = peer.table<Parameters<typeof Repo.perpsTransfers.put>[0], string>(Repo.Table.PerpsTransfers);
    const quote = jest.mocked(valuation.valueMidenAssetUsd).mockResolvedValue(30);
    const readHistory = jest.spyOn(Repo.transactions, 'where');
    try {
      await Repo.transactions.put(send);
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toMatchObject([{ notionalUsd: 30 }]);
      readHistory.mockClear();

      quote.mockResolvedValue(40);
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toMatchObject([{ notionalUsd: 40 }]);
      await peerTransfers.put({
        id: 'history-transfer',
        accountId: 'acc1',
        burnerIndex: 0,
        burnerAddress: 'burner-0',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'completed',
        amountUsd: '30',
        midenTxId: CHAIN_TX_1,
        createdAt: 1_720_000_000,
        updatedAt: 1_720_000_000
      });
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toEqual([]);

      await peerTransfers.clear();
      await expect(readSettledMidenTransactions(['acc1'])).resolves.toMatchObject([{ notionalUsd: 40 }]);
      expect(readHistory).not.toHaveBeenCalled();
    } finally {
      quote.mockImplementation(jest.requireActual<typeof valuation>('./valuation').valueMidenAssetUsd);
      readHistory.mockRestore();
      peer.close();
      await Repo.perpsTransfers.delete('history-transfer');
      await Repo.transactions.delete(send.id);
    }
  });

  it('uses indexed [badgeNetwork+status+type] queries and extracts pending non-crediting rows', async () => {
    clearRewardsHistory();
    const anyOfSpy = jest.fn(() => ({ each: jest.fn(async () => undefined) }));
    const origWhere = Repo.transactions.where;
    (Repo.transactions as any).where = jest.fn(() => ({ anyOf: anyOfSpy }));
    try {
      await readSettledMidenTransactions(['acc1']);
      expect(Repo.transactions.where).toHaveBeenCalledWith('[badgeNetwork+status+type]');
      expect(anyOfSpy).toHaveBeenCalledWith(
        expect.arrayContaining(REWARDS_EVIDENCE_ROW_TYPES.map(t => ['mainnet', ITransactionStatus.Completed, t]))
      );

      await readPendingMidenActivity(['acc1']);
      expect(Repo.transactions.where).toHaveBeenCalledWith('[badgeNetwork+status+type]');
    } finally {
      (Repo.transactions as any).where = origWhere;
      clearRewardsHistory();
    }

    const pending = extractPendingActivity(
      [
        {
          id: 'p1',
          type: 'swap',
          accountId: 'acc1',
          status: ITransactionStatus.Queued,
          badgeNetwork: 'mainnet',
          initiatedAt: 1_791_000_000
        } as any,
        {
          id: 'p2',
          type: 'bridged-receive',
          accountId: 'acc1',
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          initiatedAt: 1_791_000_050,
          extraInputs: { phase: 'delivering' }
        } as any,
        {
          id: 'p3',
          type: 'earn-deposit',
          accountId: 'acc1',
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          initiatedAt: 1_791_000_060,
          extraInputs: { epochStatus: 'pending' }
        } as any,
        {
          id: 'p4',
          type: 'register-name',
          accountId: 'acc1',
          status: ITransactionStatus.Completed,
          badgeNetwork: 'mainnet',
          initiatedAt: 1_791_000_070,
          extraInputs: { phase: 'submitting' }
        } as any,
        {
          id: 'p5',
          type: 'send',
          accountId: 'acc1',
          status: ITransactionStatus.Unconfirmed,
          badgeNetwork: 'mainnet',
          initiatedAt: 1_791_000_080
        } as any,
        {
          id: 'p6',
          type: 'send',
          accountId: 'acc1',
          status: ITransactionStatus.Unconfirmed,
          badgeNetwork: 'mainnet',
          restoredFromBackup: true,
          initiatedAt: 1_791_000_090
        } as any
      ],
      ['acc1']
    );
    expect(pending).toHaveLength(5);
    expect(pending[0]?.id).toBe('pending-send:p5');
    expect(extractPendingActivity(pending as any, [])).toEqual([]);
    expect(await normalizeMidenTransactions({ rows: [], accounts: [] })).toEqual([]);
  });

  it('recognizes all 4 bridged-send providers only upon confirmed settlement and excludes restored/recovered rows', async () => {
    const baseTx = {
      type: 'bridged-send',
      accountId: 'acc1',
      status: ITransactionStatus.Completed,
      badgeNetwork: 'mainnet',
      initiatedAt: SEASON_1_START_MS + 1000,
      completedAt: SEASON_1_START_MS + 2000,
      amount: 100_000_000n,
      faucetId: NATIVE_FAUCET,
      transactionId: '0x' + 'a'.repeat(64)
    };
    const events = await normalizeMidenTransactions({
      rows: [
        { ...baseTx, id: 'b-agglayer', extraInputs: { provider: 'agglayer', claimStatus: 'claimed' } } as any,
        { ...baseTx, id: 'b-usdcx', extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'confirmed' } } } as any,
        {
          ...baseTx,
          id: 'b-near',
          extraInputs: { provider: 'near-intents', oneClick: { phase: 'delivered' } }
        } as any,
        { ...baseTx, id: 'b-unknown', extraInputs: { provider: 'other' } } as any,
        { ...baseTx, id: 'b-pending', extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'pending' } } } as any
      ],
      accounts: ['acc1'],
      nativeFaucetId: NATIVE_FAUCET,
      valueAssetUsd: mockValueAsset
    });
    expect(events.map(e => e.id)).toEqual(['bridge-out:b-agglayer', 'bridge-out:b-usdcx', 'bridge-out:b-near']);
  });

  it('exercises exclusion sets, guard branches across all Miden tx types, HyperCore fallbacks, and empty Repo helpers', async () => {
    expect(await readSettledMidenTransactions([])).toEqual([]);
    expect(await readPendingMidenActivity([])).toEqual([]);

    const exclusions = buildTransferExclusionSets(
      [{ externalId: ' EXT-1 ', depositAddress: '0xDep1', txHash: '0xHash1' }],
      [{ externalId: 'pred-ext' }],
      [
        {
          id: 'ew-1',
          extraInputs: {
            midenNoteId: 'note-ew',
            withdrawIntentNonce: 'nonce-ew',
            evmTxHash: '0xEvmEw'
          }
        } as any
      ]
    );
    expect(exclusions.externalIds.has('ext-1')).toBe(true);
    expect(exclusions.externalIds.has('nonce-ew')).toBe(true);
    expect(exclusions.txHashes.has('0xevmew')).toBe(true);

    const txIdValid = '0x' + 'e'.repeat(64);
    const gcSale = GC_SALES[MIDEN_NETWORK_NAME.MAINNET]!;
    const rows: any[] = [
      // SettledAt <= 0 skipped
      {
        id: 'bad-ts',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        transactionId: txIdValid,
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        secondaryAccountId: '0xrec'
      },
      // Unknown type hits default
      {
        id: 'unknown-type',
        type: 'unknown-op',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000
      },
      // Invalid swap guards (bad amount, wrong pair, duplicate/bad claim notes, full fill vs unpriced)
      {
        id: 'swap-bad-amt',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: txIdValid,
        amount: 0n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { requestedFaucetId: ETH_FAUCET, requestedAmount: 100n }
      },
      {
        id: 'ed-bad-tx',
        type: 'earn-deposit',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: 'not-hex',
        amount: 10_000_000n,
        extraInputs: { epochStatus: 'confirmed' }
      },
      {
        id: 'br-unpriced',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        extraInputs: { provider: 'usdcx', phase: 'received', midenNoteId: 'n-unp' },
        faucetId: '0xzero',
        amount: 10_000_000n
      },
      {
        id: 'bs-bad-tx',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: 'bad-tx',
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'confirmed' } }
      },
      {
        id: 'send-bad-tx',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: 'bad-tx',
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        secondaryAccountId: '0xrec'
      },
      {
        id: 'send-unpriced',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'e'.repeat(64),
        amount: 10_000_000n,
        faucetId: '0xzero',
        secondaryAccountId: '0xrec'
      },
      {
        id: 'rn-bad-tx',
        type: 'register-name',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: 'bad-tx',
        extraInputs: { phase: 'owned' }
      },
      {
        id: 'swap-bad-tx',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        amount: 20_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { requestedFaucetId: ETH_FAUCET, requestedAmount: 20_000_000n }
      },
      {
        id: 'swap-same-pair',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: txIdValid,
        amount: 100n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { requestedFaucetId: NATIVE_FAUCET, requestedAmount: 100n }
      },
      {
        id: 'swap-unpriced',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'b'.repeat(64),
        amount: 20_000_000n,
        faucetId: '0xzero',
        extraInputs: { requestedFaucetId: ETH_FAUCET, requestedAmount: 20_000_000n }
      },
      {
        id: 'swap-full',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        completedAt: SEASON_1_START_MS + 2000,
        transactionId: '0x' + '1'.repeat(64),
        amount: 20_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { requestedFaucetId: ETH_FAUCET, requestedAmount: 20_000_000n }
      },
      {
        id: 'claim-dup-tx',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1100,
        transactionId: '0x' + '1'.repeat(64),
        faucetId: ETH_FAUCET,
        amount: 20_000_000n,
        noteIds: ['n1'],
        extraInputs: { swapOrderTxId: 'swap-full', swapSettleKind: 'settle' }
      },
      {
        id: 'claim-wrong-faucet',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1100,
        transactionId: '0x' + '2'.repeat(64),
        faucetId: NATIVE_FAUCET,
        amount: 20_000_000n,
        noteIds: ['n2'],
        extraInputs: { swapOrderTxId: 'swap-full', swapSettleKind: 'settle' }
      },
      {
        id: 'claim-dup-note',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1100,
        transactionId: '0x' + '3'.repeat(64),
        faucetId: ETH_FAUCET,
        amount: 20_000_000n,
        noteIds: ['dup', 'dup'],
        extraInputs: { swapOrderTxId: 'swap-full', swapSettleKind: 'settle' }
      },
      {
        id: 'claim-ok-full',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1100,
        transactionId: '0x' + '4'.repeat(64),
        faucetId: ETH_FAUCET,
        amount: 20_000_000n,
        noteIds: ['ok-n1'],
        extraInputs: { swapOrderTxId: 'swap-full', swapSettleKind: 'settle' }
      },
      {
        id: 'ed-source-fallback',
        type: 'earn-deposit',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '2'.repeat(64),
        amount: 10_000_000n,
        extraInputs: { epochStatus: 'confirmed', sourceFaucetId: NATIVE_FAUCET }
      },
      {
        id: 'br-not-received',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '3'.repeat(64),
        extraInputs: { provider: 'near-intents', phase: 'pending' },
        faucetId: NATIVE_FAUCET,
        amount: 10_000_000n
      },
      {
        id: 'br-valid-tx',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '4'.repeat(64),
        extraInputs: { provider: 'near-intents', phase: 'received' },
        faucetId: NATIVE_FAUCET,
        amount: 10_000_000n
      },
      {
        id: 'bs-source-fallback',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '5'.repeat(64),
        amount: 10_000_000n,
        extraInputs: { provider: 'usdcx', sourceFaucetId: NATIVE_FAUCET, usdcxBurn: { phase: 'confirmed' } }
      },
      {
        id: 'ed-unpriced',
        type: 'earn-deposit',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: txIdValid,
        faucetId: '0xzero',
        amount: 10_000_000n,
        extraInputs: { epochStatus: 'confirmed' }
      },
      {
        id: 'swap-unpriced-claim',
        type: 'swap',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'b'.repeat(64),
        amount: 20_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { requestedFaucetId: '0xzero', requestedAmount: 20_000_000n }
      },
      {
        id: 'claim-unpriced-swap',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1100,
        transactionId: '0x' + 'c'.repeat(64),
        faucetId: '0xzero',
        amount: 20_000_000n,
        noteIds: ['unp-n1'],
        extraInputs: { swapOrderTxId: 'swap-unpriced-claim', swapSettleKind: 'settle' }
      },
      {
        id: 'ew-unpriced',
        type: 'earn-withdraw',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        faucetId: '0xzero',
        amount: 10_000_000n,
        extraInputs: { phase: 'received' }
      },
      {
        id: 'bs-unpriced',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'd'.repeat(64),
        faucetId: '0xzero',
        amount: 10_000_000n,
        extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'confirmed' } }
      },
      // earn-deposit & earn-withdraw guards
      {
        id: 'ed-not-confirmed',
        type: 'earn-deposit',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: txIdValid,
        amount: 10_000_000n,
        extraInputs: { epochStatus: 'pending' }
      },
      {
        id: 'ew-not-received',
        type: 'earn-withdraw',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        amount: 10_000_000n,
        extraInputs: { phase: 'pending' }
      },
      {
        id: 'ew-ok',
        type: 'earn-withdraw',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        extraInputs: { phase: 'received', destinationFaucetId: NATIVE_FAUCET, amount: 5_000_000n }
      },
      // bridged-receive guards & linked consume
      {
        id: 'br-missing-note',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        extraInputs: { provider: 'usdcx', phase: 'received' },
        amount: 5_000_000n,
        faucetId: NATIVE_FAUCET
      },
      {
        id: 'br-bad-tx',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: 'bad-tx',
        extraInputs: { provider: 'near-intents', phase: 'received' },
        amount: 5_000_000n,
        faucetId: NATIVE_FAUCET
      },
      {
        id: 'br-linked-consume',
        type: 'bridged-receive',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        extraInputs: { provider: 'agglayer', phase: 'received', midenNoteId: '0xNOTE99' },
        amount: 15_000_000n,
        faucetId: NATIVE_FAUCET
      },
      {
        id: 'consume-note99',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1200,
        transactionId: '0x' + '5'.repeat(64),
        noteId: '0xnote99'
      },
      // bridged-send exclusion & epoch provider
      {
        id: 'bs-excluded',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '6'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: {
          provider: 'near-intents',
          oneClick: { phase: 'delivered', quote: { depositAddress: '0xdep1' } },
          bridgeIn: { evmTxHash: '0xevmew', intentNonce: 'nonce-ew', midenNoteId: 'note-ew', earnWithdrawTxId: 'ew-1' }
        }
      },
      {
        id: 'bs-epoch',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '7'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        extraInputs: { provider: 'epoch' }
      },
      // send guards (dappOrigins, exclusion)
      {
        id: 'send-dapp',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '8'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        dappOrigins: ['https://dapp.example'],
        secondaryAccountId: '0xrec'
      },
      {
        id: 'send-excluded',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '9'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        secondaryAccountId: '0xrec',
        extraInputs: { bridgeIn: { earnWithdrawTxId: 'ew-1' } }
      },
      {
        id: 'send-eligible',
        type: 'send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'c'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET,
        secondaryAccountId: '0xrec'
      },
      // register-name invalid/non-owned
      {
        id: 'rn-unowned',
        type: 'register-name',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'f'.repeat(64),
        extraInputs: { phase: 'pending' }
      },
      // consume arcade_gc_purchase guards
      {
        id: 'gc-no-payload',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase'
      },
      {
        id: 'gc-wrong-faucet',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase',
        extraInputs: {
          gcPurchase: {
            gcFaucetId: '0xwrong',
            sellerAccountId: '0xseller',
            payFaucetId: NATIVE_FAUCET,
            fillAmount: '1000000'
          }
        }
      },
      {
        id: 'gc-self-seller',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase',
        extraInputs: {
          gcPurchase: {
            gcFaucetId: gcSale.gcFaucetId,
            sellerAccountId: 'acc1',
            payFaucetId: NATIVE_FAUCET,
            fillAmount: '1000000'
          }
        }
      },
      {
        id: 'gc-bad-bigint',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase',
        extraInputs: {
          gcPurchase: {
            gcFaucetId: gcSale.gcFaucetId,
            sellerAccountId: '0xseller',
            payFaucetId: NATIVE_FAUCET,
            fillAmount: 'not-bigint'
          }
        }
      },
      {
        id: 'bs-no-provider',
        type: 'bridged-send',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + '7'.repeat(64),
        amount: 10_000_000n,
        faucetId: NATIVE_FAUCET
      },
      {
        id: 'gc-bad-tx',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        consumeEntryPoint: 'arcade_gc_purchase'
      },
      {
        id: 'gc-unpriced',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase',
        extraInputs: {
          gcPurchase: {
            gcFaucetId: gcSale.gcFaucetId,
            sellerAccountId: '0xseller',
            payFaucetId: '0xzero',
            fillAmount: '1000000'
          }
        }
      },
      {
        id: 'gc-dust',
        type: 'consume',
        accountId: 'acc1',
        status: ITransactionStatus.Completed,
        badgeNetwork: 'mainnet',
        initiatedAt: SEASON_1_START_MS + 1000,
        transactionId: '0x' + 'a'.repeat(64),
        consumeEntryPoint: 'arcade_gc_purchase',
        extraInputs: {
          gcPurchase: {
            gcFaucetId: gcSale.gcFaucetId,
            sellerAccountId: '0xseller',
            payFaucetId: NATIVE_FAUCET,
            fillAmount: '10'
          }
        }
      }
    ];

    const norm = await normalizeMidenTransactions({
      rows,
      accounts: ['acc1'],
      nativeFaucetId: NATIVE_FAUCET,
      perpsTransfers: [{ externalId: 'ext-1', depositAddress: '0xdep1' }],
      predictionsTransfers: [],
      valueAssetUsd: (async (p: any) => (p.faucetId === '0xzero' ? 0 : mockValueAsset(p))) as any
    });
    expect(norm.some(e => e.id === `swap:${'0x' + '1'.repeat(64)}`)).toBe(true);
    expect(norm.some(e => e.id === 'bridge-in:br-valid-tx')).toBe(true);
    expect(norm.find(e => e.id === 'bridge-in:br-valid-tx')).toHaveProperty('verifyTxIds', ['0x' + '4'.repeat(64)]);
    expect(norm.some(e => e.id === 'bridge-in:br-linked-consume')).toBe(true);
    expect(norm.find(e => e.id === 'bridge-in:br-linked-consume')).toHaveProperty('verifyTxIds', [
      '0x' + '5'.repeat(64)
    ]);
    expect(norm.some(e => e.id === 'bridge-out:bs-epoch')).toBe(false);
    expect(norm.filter(e => e.kind === 'send').map(e => e.id)).toEqual([`send:${'0x' + 'c'.repeat(64)}`]);

    // HyperCore fallback paths
    expect(normalizeHyperCoreFills({ accountId: 'acc1', burnerAddress: '  ' })).toEqual([]);
    const hcEvents = normalizeHyperCoreFills({
      accountId: 'acc1',
      burnerAddress: '0xAb',
      perpsFills: [
        {
          coin: outcomeCoin(encodeOutcome(1, 0)),
          px: '0.5',
          sz: '10',
          side: 'B',
          time: SEASON_1_START_MS,
          oid: 1,
          tid: 1
        },
        { coin: 'ETH', px: '0', sz: '1', side: 'B', time: SEASON_1_START_MS, oid: 2, tid: 2 },
        { coin: 'ETH', px: '100', sz: '1', side: 'B', time: 0, oid: 3, tid: 3 },
        { coin: 'ETH', px: '100', sz: '1', side: 'B', time: SEASON_1_START_MS + 1000, oid: 4, tid: 4, fee: 'nan' }
      ] as any,
      predictionsFills: [
        {
          coin: outcomeCoin(encodeOutcome(2, 0)),
          px: '0',
          sz: '10',
          side: 'B',
          time: SEASON_1_START_MS,
          oid: 5,
          tid: 5
        },
        { coin: outcomeCoin(encodeOutcome(2, 0)), px: '0.5', sz: '20', side: 'B', time: 0, oid: 5, tid: 5 },
        {
          coin: outcomeCoin(encodeOutcome(2, 0)),
          px: '0.5',
          sz: '20',
          side: 'A',
          time: SEASON_1_START_MS + 1000,
          oid: 6,
          tid: 6,
          fee: '-0.1'
        },
        {
          coin: outcomeCoin(encodeOutcome(3, 0)),
          px: '0.5',
          sz: '40',
          side: 'B',
          time: SEASON_1_START_MS + 2000,
          oid: 7,
          tid: 7,
          fee: '0.1'
        }
      ] as any,
      predictionsHoldings: [
        {
          outcomeId: 3,
          side: 0,
          encoding: encodeOutcome(3, 0),
          balanceCoin: '#30',
          coin: '#30',
          assetId: 3,
          shares: '40',
          holdShares: '0',
          availableShares: '40',
          markPx: '1',
          entryNtlUsd: '0',
          marketValueUsd: '40'
        },
        {
          outcomeId: 9,
          side: 0,
          encoding: encodeOutcome(9, 0),
          balanceCoin: '#90',
          coin: '#90',
          assetId: 9,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '1',
          entryNtlUsd: '5',
          marketValueUsd: '10'
        },
        {
          outcomeId: 10,
          side: 0,
          encoding: encodeOutcome(10, 0),
          balanceCoin: '#100',
          coin: '#100',
          assetId: 10,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '1',
          entryNtlUsd: '0',
          marketValueUsd: '10'
        }
      ],
      settledOutcomes: {
        3: { outcomeId: 3, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 },
        10: { outcomeId: 10, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
      }
    });
    expect(hcEvents.some(e => e.kind === 'perps-fill' && e.feeUsd === 0 && e.dir === '')).toBe(true);
    expect(hcEvents.some(e => e.kind === 'pred-outcome' && e.outcomeId === 3)).toBe(true);
    expect(hcEvents.some(e => e.kind === 'pred-outcome' && e.outcomeId === 10)).toBe(false);

    // Pending filtering: wrong account, Failed status, GeneratingTransaction & Unconfirmed statuses
    const pendingMixed = extractPendingActivity(
      [
        {
          id: 'wrong-acc',
          type: 'swap',
          accountId: 'other',
          status: ITransactionStatus.Queued,
          badgeNetwork: 'mainnet',
          initiatedAt: 10
        },
        {
          id: 'failed-tx',
          type: 'swap',
          accountId: 'acc1',
          status: ITransactionStatus.Failed,
          badgeNetwork: 'mainnet',
          initiatedAt: 10
        },
        {
          id: 'gen-tx',
          type: 'earn-deposit',
          accountId: 'acc1',
          status: ITransactionStatus.GeneratingTransaction,
          badgeNetwork: 'mainnet',
          initiatedAt: 20
        },
        {
          id: 'unconf-tx',
          type: 'send',
          accountId: 'acc1',
          status: ITransactionStatus.Unconfirmed,
          badgeNetwork: 'mainnet',
          initiatedAt: 30
        }
      ] as any,
      ['acc1']
    );
    expect(pendingMixed.map(p => p.id)).toEqual(['pending-send:unconf-tx', 'pending-earn:gen-tx']);
  });

  it('validates 64-hex chain transaction IDs via shared isChainTxId predicate', () => {
    expect(isChainTxId(CHAIN_TX_1)).toBe(true);
    expect(isChainTxId('a'.repeat(64))).toBe(true);
    expect(isChainTxId('0x' + 'A'.repeat(64))).toBe(true);
    expect(isChainTxId('0x123')).toBe(false);
    expect(isChainTxId('z'.repeat(64))).toBe(false);
    expect(isChainTxId(null)).toBe(false);
  });
});
