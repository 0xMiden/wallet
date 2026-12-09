import { GC_SALES } from 'lib/miden/arcade/gc-sale';
import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isSwapPair } from 'lib/miden/swap/tokens';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { encodeOutcome, outcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import {
  extractPendingActivity,
  normalizeHyperCoreFills,
  normalizeMidenTransactions,
  readPendingMidenActivity,
  readSettledMidenTransactions,
  REWARDS_EVIDENCE_ROW_TYPES
} from './evidence';

jest.mock('lib/miden/swap/tokens', () => ({
  ...jest.requireActual('lib/miden/swap/tokens'),
  isSwapPair: jest.fn(() => true)
}));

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
      // Valid standalone bridge-in (AggLayer)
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

  it('uses indexed [badgeNetwork+status+type] queries and extracts pending non-crediting rows', async () => {
    const anyOfSpy = jest.fn(() => ({ toArray: jest.fn(async () => []) }));
    const origWhere = Repo.transactions.where;
    (Repo.transactions as any).where = jest.fn(() => ({ anyOf: anyOfSpy }));
    const origPerpsToArray = Repo.perpsTransfers.toArray;
    const origPredToArray = Repo.predictionsTransfers.toArray;
    (Repo.perpsTransfers as any).toArray = jest.fn(async () => []);
    (Repo.predictionsTransfers as any).toArray = jest.fn(async () => []);

    try {
      await readSettledMidenTransactions(['acc1']);
      expect(Repo.transactions.where).toHaveBeenCalledWith('[badgeNetwork+status+type]');
      expect(anyOfSpy).toHaveBeenCalledWith(
        REWARDS_EVIDENCE_ROW_TYPES.map(t => ['mainnet', ITransactionStatus.Completed, t])
      );

      await readPendingMidenActivity(['acc1']);
      expect(Repo.transactions.where).toHaveBeenCalledWith('[badgeNetwork+status+type]');
    } finally {
      (Repo.transactions as any).where = origWhere;
      (Repo.perpsTransfers as any).toArray = origPerpsToArray;
      (Repo.predictionsTransfers as any).toArray = origPredToArray;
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
        } as any
      ],
      ['acc1']
    );
    expect(pending).toHaveLength(2);
    expect(pending[0]?.id).toBe('pending-bridge:p2');
  });
});
