import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import * as Repo from 'lib/miden/repo';

import { executeLocalLedgerQuery, matchAssetBalance, txTimestampMs } from './local-query';
import { redactPrompt } from './redactor';

jest.mock('lib/miden/swap/tokens', () => ({
  tokenQuote: (_prices: unknown, id: string) => {
    if (id === 'faucet-miden') return { price: 2, change24h: 0, observedAt: Date.now() };
    if (id === 'faucet-nominal') return { price: 1, kind: 'nominal', change24h: 0, observedAt: Date.now() };
    return undefined;
  }
}));

const balances: TokenBalanceData[] = [
  {
    tokenId: 'faucet-miden',
    tokenSlug: 'MIDEN',
    balance: 12.5,
    balanceBaseUnits: '12500000',
    fiatPrice: 2,
    change24h: 0,
    metadata: { symbol: 'MIDEN', name: 'Miden', decimals: 6 }
  },
  {
    tokenId: 'faucet-usdcx',
    tokenSlug: 'USDCx',
    balance: 100,
    balanceBaseUnits: '100000000',
    fiatPrice: 1,
    change24h: 0,
    metadata: { symbol: 'USDCx', name: 'USDCx', decimals: 6 }
  }
];

const contacts = [{ id: 'c-alice', name: 'Alice', address: 'mtst1alice' }];

describe('command-ai local query engine', () => {
  it('computes single-asset and total balances locally without network egress', async () => {
    const { map } = redactPrompt('how much MIDEN do I have?', { contacts });
    const res = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: 'MIDEN',
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      {
        accountId: 'mtst1me',
        balances,
        tokenPrices: {
          MIDEN: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: Date.now() }
        },
        map
      }
    );

    expect(res.empty).toBe(false);
    expect(res.summaryText).toContain('12.5 MIDEN');
    expect(res.summaryText).toContain('25.00 USD');
  });

  it('aggregates outgoing transfers to a contact within the requested window using exact bigint math', async () => {
    const nowMs = new Date(2026, 10, 25, 12, 0, 0).getTime();
    const thisMonthSec = Math.floor(new Date(2026, 10, 10, 12, 0, 0).getTime() / 1000);
    const lastMonthSec = Math.floor(new Date(2026, 9, 10, 12, 0, 0).getTime() / 1000);

    const txs = [
      {
        id: 'tx-1',
        type: 'send',
        accountId: 'mtst1me',
        secondaryAccountId: 'mtst1alice',
        faucetId: 'faucet-miden',
        amount: 3_500_000n,
        status: ITransactionStatus.Completed,
        initiatedAt: thisMonthSec,
        displayIcon: 'SEND'
      },
      {
        id: 'tx-2',
        type: 'send',
        accountId: 'mtst1me',
        secondaryAccountId: 'mtst1alice',
        faucetId: 'faucet-miden',
        amount: 1_500_000n,
        status: ITransactionStatus.Completed,
        initiatedAt: thisMonthSec + 60,
        displayIcon: 'SEND'
      },
      {
        id: 'tx-failed',
        type: 'send',
        accountId: 'mtst1me',
        secondaryAccountId: 'mtst1alice',
        faucetId: 'faucet-miden',
        amount: 99_000_000n,
        status: ITransactionStatus.Failed,
        initiatedAt: thisMonthSec + 120,
        displayIcon: 'SEND'
      },
      {
        id: 'tx-prev-month',
        type: 'send',
        accountId: 'mtst1me',
        secondaryAccountId: 'mtst1alice',
        faucetId: 'faucet-miden',
        amount: 50_000_000n,
        status: ITransactionStatus.Completed,
        initiatedAt: lastMonthSec,
        displayIcon: 'SEND'
      }
    ] as unknown as ITransaction[];

    const { map } = redactPrompt('how much did I send Alice this month?', { contacts });
    const res = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_sum',
        asset: null,
        counterparty_ref: 'CONTACT_1',
        direction: 'out',
        window: 'this_month'
      },
      {
        accountId: 'mtst1me',
        balances,
        tokenPrices: {},
        map,
        nowMs,
        readAccountTransactions: async () => txs
      }
    );

    expect(res.empty).toBe(false);
    expect(res.summaryText).toBe('5 MIDEN');
    expect(res.rows).toHaveLength(2);
  });

  it('ends a calendar window before the next one starts and leaves all time unbounded', async () => {
    const nowMs = new Date(2026, 9, 15, 12, 0, 0).getTime();
    const send = (id: string, at: number) => ({
      id,
      type: 'send',
      accountId: 'mtst1me',
      faucetId: 'faucet-miden',
      amount: 1_000_000n,
      status: ITransactionStatus.Completed,
      initiatedAt: at / 1000,
      displayIcon: 'SEND'
    });
    const txs = [
      send('tx-last-second', new Date(2026, 9, 1).getTime() - 1000),
      send('tx-boundary', new Date(2026, 9, 1).getTime()),
      send('tx-2024', new Date(2024, 5, 1).getTime())
    ] as unknown as ITransaction[];
    const { map } = redactPrompt('how much did I send', { contacts });
    const sum = (window: 'prev_month' | 'all_time') =>
      executeLocalLedgerQuery(
        { op: 'query_ledger', query: 'tx_sum', asset: null, counterparty_ref: null, direction: 'out', window },
        { accountId: 'mtst1me', balances, tokenPrices: {}, map, nowMs, readAccountTransactions: async () => txs }
      );
    expect((await sum('prev_month')).rows.map(row => row.id)).toEqual(['tx-last-second']);
    expect((await sum('all_time')).summaryText).toBe('3 MIDEN');
  });

  it('sums a week, 30 days or a year as a performance question names them', async () => {
    // Wednesday 25 November 2026, local time.
    const nowMs = new Date(2026, 10, 25, 12, 0, 0).getTime();
    const at = [
      new Date(2026, 10, 23, 10, 0, 0),
      new Date(2026, 10, 22, 10, 0, 0),
      new Date(2026, 9, 30, 10, 0, 0),
      new Date(2026, 9, 20, 10, 0, 0),
      new Date(2025, 11, 31, 10, 0, 0)
    ];
    const txs = at.map((date, i) => ({
      id: `tx-${i}`,
      type: 'send',
      accountId: 'mtst1me',
      secondaryAccountId: 'mtst1alice',
      faucetId: 'faucet-miden',
      amount: BigInt(1_000_000 * 2 ** i),
      status: ITransactionStatus.Completed,
      initiatedAt: Math.floor(date.getTime() / 1000),
      displayIcon: 'SEND'
    })) as unknown as ITransaction[];
    const { map } = redactPrompt('how much did I send', { contacts });
    const sum = async (window: 'this_week' | 'last_30d' | 'this_year') =>
      (
        await executeLocalLedgerQuery(
          {
            op: 'query_ledger',
            query: 'tx_sum',
            asset: null,
            counterparty_ref: null,
            direction: 'out',
            window
          },
          { accountId: 'mtst1me', balances, tokenPrices: {}, map, nowMs, readAccountTransactions: async () => txs }
        )
      ).summaryText;

    expect(await sum('this_week')).toBe('1 MIDEN');
    expect(await sum('last_30d')).toBe('7 MIDEN');
    expect(await sum('this_year')).toBe('15 MIDEN');
  });

  it('handles null asset queries, unscaled tokens, missing base units, unpriced multi-asset totals, and empty balance results', async () => {
    const { map } = redactPrompt('show my balances', { contacts });

    expect(matchAssetBalance(balances, null, map)).toHaveLength(2);

    const mixedBalances: TokenBalanceData[] = [
      {
        tokenId: 'faucet-miden',
        tokenSlug: 'MIDEN',
        balance: 5,
        balanceBaseUnits: '5000000',
        fiatPrice: 2,
        change24h: 0,
        metadata: { symbol: 'MIDEN', name: 'Miden', decimals: 6 }
      },
      {
        tokenId: 'faucet-fallback',
        tokenSlug: 'FBT',
        balance: 3.25,
        balanceBaseUnits: 'not-numeric',
        fiatPrice: 0,
        change24h: 0,
        metadata: { symbol: 'FBT', name: 'Fallback', decimals: 4 }
      },
      {
        tokenId: 'faucet-nominal',
        tokenSlug: 'NOM',
        balance: 10,
        balanceBaseUnits: '10000000',
        fiatPrice: 1,
        change24h: 0,
        metadata: { symbol: 'NOM', name: 'Nominal', decimals: 6 }
      },
      {
        tokenId: 'faucet-unscaled',
        tokenSlug: 'UNS',
        balance: 2,
        balanceBaseUnits: '2',
        fiatPrice: 0,
        change24h: 0,
        metadata: { symbol: 'UNS', name: 'Unscaled', decimals: 6, scaleIsUnknown: true }
      }
    ];

    const multiUnpriced = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: null,
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances: mixedBalances, tokenPrices: {}, map }
    );
    expect(multiUnpriced.empty).toBe(false);
    expect(multiUnpriced.summaryText).toBe('5 MIDEN · 3 FBT · 10 NOM');
    expect(multiUnpriced.rows[3]).toMatchObject({
      id: 'faucet-unscaled',
      primaryText: 'UNS',
      secondaryText: undefined
    });

    const singleUnpriced = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: 'FBT',
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances: mixedBalances, tokenPrices: {}, map }
    );
    expect(singleUnpriced.summaryText).toBe('3 FBT');

    const zeroExplicit = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: 'ZERO',
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      {
        accountId: 'mtst1me',
        balances: [
          {
            tokenId: 'faucet-zero',
            tokenSlug: 'ZERO',
            balance: 0,
            balanceBaseUnits: '0',
            fiatPrice: 0,
            change24h: 0,
            metadata: { symbol: 'ZERO', name: 'Zero', decimals: 6 }
          }
        ],
        tokenPrices: {},
        map
      }
    );
    expect(zeroExplicit.empty).toBe(false);
    expect(zeroExplicit.summaryText).toBe('0 ZERO');

    const multiPriced = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: null,
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances: [balances[0]!], tokenPrices: {}, map }
    );
    expect(multiPriced.summaryText).toBe('25.00 USD');

    const emptyAll = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: null,
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances: [], tokenPrices: {}, map }
    );
    expect(emptyAll).toMatchObject({ empty: true, summaryText: '0.00 USD', rows: [] });

    const emptyAsset = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'balance',
        asset: 'DOGE',
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map }
    );
    expect(emptyAsset).toMatchObject({ empty: true, summaryText: 'DOGE: 0', rows: [] });
  });

  it('filters incoming/outgoing bridged and earn txs, raw addresses, assetTotals, unknown tokens, and empty history', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawAddr = '0x00000000000000000000000000000000deadbeef';
    const { map } = redactPrompt(`activity with ${rawAddr}`, { contacts });
    const addrPlaceholder = Object.keys(map.addrs)[0]!;

    expect(txTimestampMs({ completedAt: 1_700_000_000_000 } as ITransaction)).toBe(1_700_000_000_000);
    expect(txTimestampMs({} as ITransaction)).toBe(0);

    const txs = [
      {
        id: 'tx-bridged-out',
        type: 'bridged-send',
        accountId: 'mtst1me',
        extraInputs: { destinationAddress: rawAddr },
        assetTotals: [
          { faucetId: 'faucet-miden', amount: 2_000_000n },
          { faucetId: 'faucet-unknown', amount: 42n },
          { faucetId: 'faucet-zero', amount: 0n }
        ],
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 10,
        displayIcon: 'SEND'
      },
      {
        id: 'tx-earn-out',
        type: 'earn-deposit',
        accountId: 'mtst1me',
        faucetId: 'faucet-miden',
        amount: 1_000_000n,
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 20,
        displayIcon: 'SEND'
      },
      {
        id: 'tx-bridged-in',
        type: 'bridged-receive',
        accountId: 'mtst1me',
        extraInputs: { sourceAddress: rawAddr },
        faucetId: 'faucet-unknown',
        amount: 77n,
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 5,
        displayIcon: 'RECEIVE'
      },
      {
        id: 'tx-earn-in-empty',
        type: 'earn-withdraw',
        accountId: 'mtst1me',
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 3,
        displayIcon: 'RECEIVE'
      },
      {
        id: 'tx-consume-other',
        type: 'consume',
        accountId: 'mtst1me',
        faucetId: 'faucet-usdcx',
        amount: 5_000_000n,
        status: ITransactionStatus.Completed,
        initiatedAt: nowSec - 1,
        displayIcon: 'RECEIVE'
      }
    ] as unknown as ITransaction[];

    // Raw address filter + outgoing direction + asset filter across multi-asset assetTotals.
    const outFiltered = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_list',
        asset: 'MIDEN',
        counterparty_ref: addrPlaceholder,
        direction: 'out',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map, readAccountTransactions: async () => txs }
    );
    expect(outFiltered.titleKey).toBe('commandAiQueryHistoryTitle');
    expect(outFiltered.summaryText).toBe('2 MIDEN');
    expect(outFiltered.rows.map(r => r.id)).toEqual(['tx-bridged-out']);

    // Incoming direction with raw address (skips outgoing txs and missing counterparties).
    const inByAddr = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_list',
        asset: null,
        counterparty_ref: addrPlaceholder,
        direction: 'in',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map, readAccountTransactions: async () => txs }
    );
    expect(inByAddr.rows).toEqual([
      expect.objectContaining({ id: 'tx-bridged-in', primaryText: 'bridged-receive · 77' })
    ]);
    expect(inByAddr.summaryText).toBe('77');

    // Empty-move transaction falls back to tx.type in row label and filtered.length in summaryText.
    const onlyEmptyMove = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_list',
        asset: null,
        counterparty_ref: null,
        direction: 'in',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map, readAccountTransactions: async () => [txs[3]!] }
    );
    expect(onlyEmptyMove.summaryText).toBe('1');
    expect(onlyEmptyMove.rows[0]?.primaryText).toBe('earn-withdraw · earn-withdraw');

    // Empty history for tx_list and tx_sum.
    const emptyHistory = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_list',
        asset: 'MIDEN',
        counterparty_ref: null,
        direction: 'in',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map, readAccountTransactions: async () => txs }
    );
    expect(emptyHistory).toEqual({
      query: 'tx_list',
      titleKey: 'commandAiQueryHistoryTitle',
      summaryText: '0',
      empty: true,
      rows: []
    });

    const emptySum = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_sum',
        asset: 'DOGE',
        counterparty_ref: null,
        direction: 'all',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map, readAccountTransactions: async () => txs }
    );
    expect(emptySum.titleKey).toBe('commandAiQueryTotalTitle');
    expect(emptySum.empty).toBe(true);
  });

  it('reads account transactions through the default Repo reader when no override is supplied', async () => {
    const { map } = redactPrompt('history', { contacts });
    await Repo.transactions.clear();
    await Repo.transactions.put({
      id: 'tx-default-reader',
      type: 'send',
      accountId: 'mtst1me',
      faucetId: 'faucet-miden',
      amount: 1_000_000n,
      status: ITransactionStatus.Completed,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    } as unknown as ITransaction);

    const res = await executeLocalLedgerQuery(
      {
        op: 'query_ledger',
        query: 'tx_sum',
        asset: null,
        counterparty_ref: null,
        direction: 'out',
        window: 'all_time'
      },
      { accountId: 'mtst1me', balances, tokenPrices: {}, map }
    );
    expect(res.empty).toBe(false);
    expect(res.summaryText).toBe('1 MIDEN');
    await Repo.transactions.clear();
  });
});
