// The view model of the transaction list. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import { overviewBody, USDC } from '../../../lib/__fixtures__/overview';
import { readOverview } from '../../../lib/api';
import type { Chain, ChainOk, HistoryRow, TransactionsPage } from '../../../lib/api';
import {
  canLoadMore,
  CHARGE_NOTE,
  chainOptions,
  chargeView,
  costDigits,
  detailText,
  EMPTY_LIST,
  listsReducer,
  listView,
  NOT_TAKEN_TEXT,
  pickChain,
  rowView,
  showingText,
  showsCharges,
  stateTone,
  storedChainId,
  timeTitle,
  type ChainList,
  type Lists
} from '../transactions-model';

const NOW = 1_800_000_600_000;

function chains(options: Parameters<typeof overviewBody>[0] = {}): Chain[] {
  return readOverview(overviewBody(options)).chains;
}

function base(options: Parameters<typeof overviewBody>[0] = {}): ChainOk {
  const chain = chains(options).find(item => item.chainId === 8453);
  if (chain === undefined || chain.status !== 'ok') throw new Error('The fixture has no Base chain.');
  return chain;
}

function withPrice(chain: ChainOk, priceUsd: string | null): ChainOk {
  return { ...chain, native: { ...chain.native, priceUsd } };
}

let next = 0;
function id(): string {
  next += 1;
  return `0x${next.toString(16).padStart(64, '0')}`;
}

function row(over: Partial<HistoryRow> = {}): HistoryRow {
  return {
    id: id(),
    kind: 'relay',
    state: 'succeeded',
    evmAddress: `0x${'11'.repeat(20)}`,
    txHash: `0x${'bb'.repeat(32)}`,
    nonce: 1,
    attempts: 1,
    createdAt: 1_800_000_000_000,
    finishedAt: 1_800_000_010_000,
    gasUsed: '180000',
    feeWei: '117900000000000',
    operator: null,
    charge: null,
    detail: null,
    bridge: null,
    ...over
  };
}

const CHARGE = {
  token: USDC,
  amount: '420000',
  quotedGas: '200000',
  estimatedGas: '190000',
  estimatedCostWei: '124450000000000'
};

function page(chainId: number, rows: HistoryRow[], nextBefore: number | null, pending: HistoryRow[] = []) {
  const result: TransactionsPage = { chainId, pending, rows, nextBefore };
  return result;
}

function listOf(lists: Lists, chainId = 8453): ChainList {
  const list = lists.get(chainId);
  if (list === undefined) throw new Error('No list.');
  return list;
}

describe('the chain choice', () => {
  test('storedChainId reads a chain id, and nothing else', () => {
    expect(storedChainId('8453')).toBe(8453);
    expect(storedChainId(null)).toBeNull();
    expect(storedChainId('')).toBeNull();
    expect(storedChainId('base')).toBeNull();
    expect(storedChainId('-1')).toBeNull();
    expect(storedChainId('1.5')).toBeNull();
  });

  test('pickChain keeps a served choice, else the stored chain, else the first chain', () => {
    const served = [{ chainId: 10 }, { chainId: 8453 }];
    expect(pickChain(served, 8453, 10)).toBe(8453);
    // The chosen chain is not served now: the stored chain.
    expect(pickChain(served, 1, 10)).toBe(10);
    // Neither is served: the first chain.
    expect(pickChain(served, 1, 137)).toBe(10);
    expect(pickChain(served, null, null)).toBe(10);
    expect(pickChain([], 8453, 8453)).toBeNull();
  });

  test('chainOptions gives the count of final relays, and no count for a chain that was not checked', () => {
    expect(chainOptions(chains())).toEqual([
      { chainId: 10, name: 'Optimism', countText: null, label: 'Optimism, not checked' },
      { chainId: 8453, name: 'Base', countText: '8,439', label: 'Base, 8,439 relays' }
    ]);
  });
});

describe('the paged list', () => {
  test('a first read gives the first page and its cursor', () => {
    let lists: Lists = new Map();
    lists = listsReducer(lists, { type: 'refresh-start', chainId: 8453, token: 1 });
    expect(listOf(lists).refreshToken).toBe(1);
    const pending = [row({ state: 'pending', finishedAt: null })];
    const rows = [row(), row()];
    lists = listsReducer(lists, { type: 'refresh-done', chainId: 8453, token: 1, page: page(8453, rows, 99, pending) });
    const list = listOf(lists);
    expect(list).toMatchObject({ loaded: true, pages: 1, nextBefore: 99, refreshToken: 0, refreshError: null });
    expect(list.pending).toEqual(pending);
    expect(list.rows).toEqual(rows);
    expect(canLoadMore(list)).toBe(true);
  });

  test('a refresh that the next one replaced does not clear the token of the next one', () => {
    let lists: Lists = new Map();
    lists = listsReducer(lists, { type: 'refresh-start', chainId: 8453, token: 1 });
    lists = listsReducer(lists, { type: 'refresh-start', chainId: 8453, token: 2 });
    lists = listsReducer(lists, { type: 'refresh-aborted', chainId: 8453, token: 1 });
    expect(listOf(lists).refreshToken).toBe(2);
    lists = listsReducer(lists, { type: 'refresh-done', chainId: 8453, token: 2, page: page(8453, [], null) });
    expect(listOf(lists).refreshToken).toBe(0);
  });

  test('an answer for another chain is not used', () => {
    let lists: Lists = new Map();
    lists = listsReducer(lists, { type: 'refresh-start', chainId: 8453, token: 1 });
    lists = listsReducer(lists, { type: 'refresh-done', chainId: 8453, token: 1, page: page(10, [row()], null) });
    expect(listOf(lists)).toMatchObject({ loaded: false, rows: [], refreshToken: 0 });
  });

  test('"Load more" adds the next page without the rows that are on screen, and keeps its cursor', () => {
    const first = [row(), row()];
    let lists: Lists = listsReducer(new Map(), {
      type: 'refresh-done',
      chainId: 8453,
      token: 1,
      page: page(8453, first, 50)
    });
    lists = listsReducer(lists, { type: 'more-start', chainId: 8453 });
    expect(listOf(lists).loadingMore).toBe(true);
    expect(canLoadMore(listOf(lists))).toBe(false);
    // A second start while one is out changes nothing.
    expect(listsReducer(lists, { type: 'more-start', chainId: 8453 })).toBe(lists);
    const older = row();
    const second = page(8453, [first[1] ?? row(), older], null);
    lists = listsReducer(lists, { type: 'more-done', chainId: 8453, page: second });
    const list = listOf(lists);
    expect(list.rows.map(item => item.id)).toEqual([first[0]?.id, first[1]?.id, older.id]);
    expect(list).toMatchObject({ pages: 2, nextBefore: null, loadingMore: false });
    expect(canLoadMore(list)).toBe(false);
    // The last page is there: a start changes nothing.
    expect(listsReducer(lists, { type: 'more-start', chainId: 8453 })).toBe(lists);
  });

  test('"Load more" does not start before the first page', () => {
    const lists: Lists = new Map();
    expect(listsReducer(lists, { type: 'more-start', chainId: 8453 })).toBe(lists);
    expect(canLoadMore(EMPTY_LIST)).toBe(false);
  });

  test('a refresh after "Load more" keeps the older pages and their cursor', () => {
    const a = row();
    const b = row();
    const c = row();
    let lists: Lists = listsReducer(new Map(), {
      type: 'refresh-done',
      chainId: 8453,
      token: 1,
      page: page(8453, [a, b], 40, [row({ state: 'pending' })])
    });
    lists = listsReducer(lists, { type: 'more-start', chainId: 8453 });
    lists = listsReducer(lists, { type: 'more-done', chainId: 8453, page: page(8453, [c], 30) });
    // A new row came in: the first page now starts with it, and b moved to the second page of the Worker.
    const fresh = row();
    lists = listsReducer(lists, {
      type: 'refresh-done',
      chainId: 8453,
      token: 2,
      page: page(8453, [fresh, a], 40, [])
    });
    const list = listOf(lists);
    expect(list.pending).toEqual([]);
    expect(list.rows.map(item => item.id)).toEqual([fresh.id, a.id, b.id, c.id]);
    expect(list).toMatchObject({ pages: 2, nextBefore: 30 });
  });

  test('a failed refresh keeps the rows; a failed "Load more" gives its sentence', () => {
    const rows = [row()];
    let lists: Lists = listsReducer(new Map(), {
      type: 'refresh-done',
      chainId: 8453,
      token: 1,
      page: page(8453, rows, 9)
    });
    lists = listsReducer(lists, { type: 'refresh-start', chainId: 8453, token: 2 });
    lists = listsReducer(lists, {
      type: 'refresh-failed',
      chainId: 8453,
      token: 2,
      text: 'The Worker did not answer.'
    });
    expect(listOf(lists)).toMatchObject({ rows, refreshError: 'The Worker did not answer.', refreshToken: 0 });
    lists = listsReducer(lists, { type: 'more-start', chainId: 8453 });
    lists = listsReducer(lists, { type: 'more-failed', chainId: 8453, text: 'The Worker did not answer.' });
    expect(listOf(lists)).toMatchObject({
      loadingMore: false,
      moreError: 'Could not load more transactions. The Worker did not answer.'
    });
    // The next successful refresh clears both errors.
    lists = listsReducer(lists, { type: 'refresh-done', chainId: 8453, token: 3, page: page(8453, rows, 9) });
    expect(listOf(lists)).toMatchObject({ refreshError: null, moreError: null });
  });
});

describe('the view of the list', () => {
  const chain = base();

  test('no read yet: loading; a failed first read: failed with the error sentence alone', () => {
    expect(listView(undefined, chain, 'deduct', NOW)).toMatchObject({
      phase: 'loading',
      rows: [],
      showingText: null,
      hasMore: false,
      errorText: null,
      emptyText: 'No transactions on Base yet.',
      caption: 'Transactions on Base'
    });
    const failed: ChainList = { ...EMPTY_LIST, refreshError: 'The Worker did not answer.' };
    expect(listView(failed, chain, 'deduct', NOW)).toMatchObject({
      phase: 'failed',
      errorText: 'The Worker did not answer.'
    });
    expect(listView(undefined, null, 'deduct', NOW).emptyText).toBe('No transactions on this chain yet.');
  });

  test('an empty chain, and a list with rows and a failed refresh', () => {
    const empty: ChainList = { ...EMPTY_LIST, loaded: true, pages: 1 };
    expect(listView(empty, chain, 'deduct', NOW)).toMatchObject({ phase: 'empty', note: null, showingText: null });
    const full: ChainList = {
      ...EMPTY_LIST,
      loaded: true,
      pages: 1,
      pending: [row({ state: 'pending', finishedAt: null, gasUsed: null, feeWei: null })],
      rows: [row({ charge: CHARGE })],
      nextBefore: 12,
      refreshToken: 3,
      refreshError: 'The Worker did not answer.'
    };
    const view = listView(full, chain, 'deduct', NOW);
    expect(view).toMatchObject({
      phase: 'rows',
      charges: true,
      note: CHARGE_NOTE,
      showingText: 'Showing 2 transactions',
      hasMore: true,
      refreshing: true,
      errorText: 'Could not refresh the transactions. The Worker did not answer.'
    });
    // Pending rows first.
    expect(view.rows.map(item => item.state)).toEqual(['pending', 'succeeded']);
  });

  test('sponsor mode shows no charge, even for a row with fee terms', () => {
    const list: ChainList = { ...EMPTY_LIST, loaded: true, pages: 1, rows: [row({ charge: CHARGE })] };
    const view = listView(list, chain, 'sponsor', NOW);
    expect(view).toMatchObject({ charges: false, note: null });
    expect(view.rows[0]?.charge).toBeNull();
  });

  test('showingText', () => {
    expect(showingText(1)).toBe('Showing 1 transaction');
    expect(showingText(1250)).toBe('Showing 1,250 transactions');
  });

  test('showsCharges: deduct mode, with charged relays on the chain or a charged row', () => {
    expect(showsCharges('deduct', chain, [])).toBe(true);
    const uncharged = base({ charges: false });
    expect(showsCharges('deduct', uncharged, [])).toBe(false);
    expect(showsCharges('deduct', uncharged, [{ charge: CHARGE }])).toBe(true);
    expect(showsCharges('sponsor', chain, [{ charge: CHARGE }])).toBe(false);
    expect(showsCharges('deduct', null, [{ charge: CHARGE }])).toBe(false);
  });
});

describe('the view of a row', () => {
  const chain = base();

  test('each state has its words and its tone', () => {
    expect(stateTone('succeeded')).toBe('success');
    expect(stateTone('reverted')).toBe('critical');
    expect(stateTone('expired')).toBe('warning');
    expect(stateTone('pending')).toBe('info');
    const texts = (['pending', 'succeeded', 'reverted', 'expired'] as const).map(
      state => rowView(row({ state }), chain, false, NOW).stateText
    );
    expect(texts).toEqual(['Pending', 'Succeeded', 'Reverted', 'Expired']);
  });

  test('a final relay: gas units, the gas cost in the native coin and in USD, the time', () => {
    const view = rowView(row({ attempts: 2 }), chain, false, NOW);
    expect(view).toMatchObject({
      kindText: 'Relay',
      detailText: null,
      attemptsText: '2 attempts',
      gasText: '180,000',
      cost: { value: '0.000117', unit: 'ETH', usd: '≈ $0.40' },
      at: 1_800_000_010_000,
      timeText: '9 min ago',
      pending: false,
      charge: null,
      explorerTxUrl: 'https://basescan.org/tx/',
      explorerAddressUrl: 'https://basescan.org/address/'
    });
    expect(view.timeTitle).toMatch(/^Sent .+, final .+$/);
  });

  test('a pending relay has no gas, no cost and no final time', () => {
    const pending = row({ state: 'pending', finishedAt: null, gasUsed: null, feeWei: null });
    const view = rowView(pending, chain, true, NOW);
    expect(view).toMatchObject({ pending: true, gasText: null, cost: null, at: pending.createdAt });
    // The date text depends on the locale: en-US has a comma in the date itself.
    expect(view.timeTitle).toMatch(/^Sent \S.*$/);
    expect(timeTitle(pending).includes('final')).toBe(false);
  });

  test('no USD value with no price; no cost on a chain that was not checked', () => {
    expect(rowView(row(), withPrice(chain, null), false, NOW).cost).toEqual({
      value: '0.000117',
      unit: 'ETH',
      usd: null
    });
    const optimism = chains().find(item => item.chainId === 10) ?? null;
    expect(rowView(row(), optimism, false, NOW)).toMatchObject({ cost: null, gasText: '180,000' });
  });

  test('costDigits: three significant digits of the cost per relay', () => {
    expect(costDigits(chain)).toBe(6);
    expect(costDigits(null)).toBe(6);
    const big = { ...chain, gas: { ...chain.gas, costPerRelayWei: '2000000000000000000' } };
    expect(costDigits(big)).toBe(4);
    const none = { ...chain, gas: { ...chain.gas, costPerRelayWei: null } };
    expect(costDigits(none)).toBe(6);
  });

  test('a rebalance step: what it sold, and the operator', () => {
    const swap = row({
      kind: 'swap',
      operator: 'ops@miden.team',
      detail: { token: USDC, amountIn: '150000000', minAmountOut: '43000000000000000' }
    });
    expect(rowView(swap, chain, true, NOW)).toMatchObject({
      kindText: 'Swap',
      detailText: '150.00 USDC for at least 0.043 ETH',
      operator: 'ops@miden.team'
    });
    const approve = { ...swap, kind: 'approve' as const };
    expect(detailText(approve, chain)).toBe('150.00 USDC');
    const unknown = { ...swap, detail: { token: `0x${'99'.repeat(20)}`, amountIn: '150000000', minAmountOut: null } };
    expect(detailText(unknown, chain)).toBe('150000000 units of 0x9999…9999');
    expect(detailText(swap, null)).toBeNull();
  });

  test('a gas bridge: what it sent, where, the minimum and the deposit address; never a swap', () => {
    const deposit = `0x${'de'.repeat(20)}`;
    const bridge = row({
      kind: 'bridge',
      operator: 'ops@miden.team',
      bridge: {
        toChainId: 8453,
        amountIn: '50000000000000000',
        minAmountOut: '49000000000000000',
        depositAddress: deposit
      }
    });
    const view = rowView(bridge, chain, false, NOW, chains());
    expect(view).toMatchObject({
      kindText: 'Bridge',
      detailText: null,
      operator: 'ops@miden.team',
      bridge: { text: '0.05 ETH to Base', minimum: 'At least 0.049 ETH', depositAddress: deposit }
    });
    // A destination that the page does not know: its chain id, and no minimum (its decimals are not known).
    const away = row({
      kind: 'bridge',
      bridge: { toChainId: 999, amountIn: '50000000000000000', minAmountOut: '1', depositAddress: deposit }
    });
    expect(rowView(away, chain, false, NOW, chains()).bridge).toEqual({
      text: '0.05 ETH to chain 999',
      minimum: null,
      depositAddress: deposit
    });
    // A bridge row with no detail, and every other kind, show no bridge line.
    expect(rowView(row({ kind: 'bridge' }), chain, false, NOW).bridge).toBeNull();
    expect(rowView(row(), chain, false, NOW, chains()).bridge).toBeNull();
  });
});

describe('the charge of a relay', () => {
  const chain = base();

  test('a relay that ran: estimated, taken, used, the net and the bars', () => {
    const view = chargeView(row({ charge: CHARGE }), chain);
    expect(view).toEqual({
      estimated: { value: '0.000124', unit: 'ETH', second: '190,000 gas', usd: '≈ $0.42', cents: 42n },
      taken: { value: '0.42', unit: 'USDC', second: null, usd: '≈ $0.42', cents: 42n },
      wasTaken: true,
      takenNote: null,
      used: { value: '0.000117', unit: 'ETH', second: '180,000 gas', usd: '≈ $0.40', cents: 40n },
      net: '+$0.02',
      netNegative: false,
      bars: { estimated: 100, taken: 100, used: 95.2 }
    });
  });

  test('a relay that did not run took no fee: the net is the gas it paid, below zero', () => {
    const view = chargeView(row({ state: 'reverted', charge: CHARGE }), chain);
    expect(view).toMatchObject({
      taken: { value: 'None', unit: '', second: 'quoted 0.42 USDC', usd: null, cents: 0n },
      wasTaken: false,
      takenNote: NOT_TAKEN_TEXT,
      net: '−$0.40',
      netNegative: true,
      bars: { estimated: 100, taken: 0, used: 95.2 }
    });
  });

  test('a pending relay: no used, no net, no bars', () => {
    const pending = row({ state: 'pending', finishedAt: null, gasUsed: null, feeWei: null, charge: CHARGE });
    expect(chargeView(pending, chain)).toMatchObject({ wasTaken: true, used: null, net: null, bars: null });
  });

  test('no price: no USD value, no net and no bars, never a partial comparison', () => {
    const view = chargeView(row({ charge: CHARGE }), withPrice(chain, null));
    expect(view).toMatchObject({
      estimated: { usd: null, cents: null },
      taken: { usd: '≈ $0.42', cents: 42n },
      used: { usd: null },
      net: null,
      bars: null
    });
  });

  test('a row with no charge has no charge view', () => {
    expect(chargeView(row(), chain)).toBeNull();
  });
});
