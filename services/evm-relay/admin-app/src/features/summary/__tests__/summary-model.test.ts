// The numbers of the summary row. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { Chain, ChainControl, ChainOk, ChainUnavailable, ChargeTotals, FundsLevel } from '../../../lib/api';
import { chainState, hasNumber, namesText, summaryView, uncheckedText, type SummaryCard } from '../summary-model';

const USDC = `0x${'83'.repeat(20)}`;
const ETHER = 10n ** 18n;

function control(paused: boolean): ChainControl {
  return { paused, pausedChange: null, targets: { source: 'deploy', rules: true, list: [], deploy: [], change: null } };
}

interface OkOptions {
  level?: FundsLevel;
  paused?: boolean;
  priceUsd?: string | null;
  pending?: number;
  day?: number;
  relays?: [number, number, number];
  spentWei?: bigint;
  charges?: ChargeTotals | null;
}

function okChain(chainId: number, name: string, options: OkOptions = {}): ChainOk {
  const [succeeded, reverted, expired] = options.relays ?? [0, 0, 0];
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: options.paused === undefined ? null : control(options.paused),
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: false,
    native: {
      symbol: 'ETH',
      decimals: 18,
      balance: '0',
      priceUsd: options.priceUsd === undefined ? '3000' : options.priceUsd
    },
    tokens: [{ token: USDC, symbol: 'USDC', decimals: 6, balance: '0', stable: true, swappable: false }],
    gas: { level: options.level ?? 'ok', relaysLeft: 500, costPerRelayWei: '100', costSource: 'history' },
    stats: {
      pending: options.pending ?? 0,
      relays: { succeeded, reverted, expired },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: options.day ?? 0,
      gasSpentWei: (options.spentWei ?? 0n).toString(),
      recentRelayCostWei: null,
      charges: options.charges ?? null
    },
    swap: { available: true, reason: null }
  };
}

function unavailable(chainId: number, name: string, paused = false): ChainUnavailable {
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: control(paused),
    controlAbsent: false,
    rpc: null,
    status: 'unavailable',
    unavailable: true
  };
}

function card(chains: Chain[], id: SummaryCard['id'], mode = 'deduct'): SummaryCard | undefined {
  return summaryView({ chains, mode }).cards.find(item => item.id === id);
}

/** Fee totals: `taken` USDC cents taken (6 decimals), `usedWei` gas used. */
function charges(relays: number, takenCents: bigint, usedWei: bigint): ChargeTotals {
  return {
    relays,
    estimatedCostWei: usedWei.toString(),
    usedCostWei: usedWei.toString(),
    taken: [{ token: USDC, amount: (takenCents * 10_000n).toString() }]
  };
}

describe('namesText and uncheckedText', () => {
  test('lists of names', () => {
    expect(namesText([])).toBe('');
    expect(namesText(['Base'])).toBe('Base');
    expect(namesText(['Base', 'Arc'])).toBe('Base and Arc');
    expect(namesText(['Base', 'Arc', 'Polygon'])).toBe('Base, Arc and Polygon');
  });

  test('the note of the chains that the totals leave out', () => {
    expect(uncheckedText([])).toBeNull();
    expect(uncheckedText(['Optimism'])).toBe('The totals leave out Optimism: the Worker could not check it.');
    expect(uncheckedText(['Optimism', 'Arc'])).toBe(
      'The totals leave out Optimism and Arc: the Worker could not check them.'
    );
  });
});

describe('the chain card', () => {
  test('the state of a chain: attention before paused', () => {
    expect(chainState(okChain(1, 'A'))).toBe('in-order');
    expect(chainState(okChain(1, 'A', { paused: false }))).toBe('in-order');
    expect(chainState(okChain(1, 'A', { paused: true }))).toBe('paused');
    expect(chainState(okChain(1, 'A', { level: 'low' }))).toBe('attention');
    expect(chainState(okChain(1, 'A', { level: 'critical', paused: true }))).toBe('attention');
    expect(chainState(unavailable(10, 'B'))).toBe('attention');
  });

  test('the count and the split; the parts add up to the count', () => {
    const chains = [
      okChain(1, 'A'),
      okChain(2, 'B'),
      okChain(3, 'C', { level: 'critical' }),
      unavailable(4, 'D'),
      okChain(5, 'E', { paused: true })
    ];
    expect(card(chains, 'chains')).toEqual({
      id: 'chains',
      label: 'Chains',
      value: '5',
      hint: '2 in order, 2 need attention, 1 paused.',
      status: null
    });
  });

  test('every chain in order', () => {
    expect(card([okChain(1, 'A'), okChain(2, 'B')], 'chains')?.hint).toBe('All in order.');
  });

  test('zero parts are left out', () => {
    expect(card([okChain(1, 'A', { paused: true })], 'chains')?.hint).toBe('1 paused.');
  });
});

describe('relays and pending', () => {
  const chains = [
    okChain(1, 'Ethereum', { day: 86, pending: 0, relays: [1204, 3, 1] }),
    unavailable(10, 'Optimism'),
    okChain(8453, 'Base', { day: 412, pending: 2, relays: [8412, 21, 6] }),
    okChain(137, 'Polygon', { day: 1154, pending: 1, relays: [2381, 9, 2] })
  ];

  test('the relays of the last 24 h and the all-time split, without the unchecked chain', () => {
    const relays = card(chains, 'relays');
    expect(relays?.value).toBe('1,652');
    expect(relays?.hint).toBe('All time: 11,997 succeeded, 33 reverted, 9 expired.');
  });

  test('the pending total and the chain with the most', () => {
    const pending = card(chains, 'pending');
    expect(pending?.value).toBe('3');
    expect(pending?.hint).toBe('Most on Base: 2.');
  });

  test('all pending relays on one chain', () => {
    expect(card([okChain(1, 'A', { pending: 4 }), okChain(2, 'B')], 'pending')?.hint).toBe('All on A.');
  });

  test('a tie: the first chain in chain order', () => {
    expect(card([okChain(1, 'A', { pending: 2 }), okChain(2, 'B', { pending: 2 })], 'pending')?.hint).toBe(
      'Most on A: 2.'
    );
  });

  test('no pending relay', () => {
    expect(card([okChain(1, 'A')], 'pending')).toMatchObject({ value: '0', hint: 'No relay is pending.' });
  });
});

describe('gas spent', () => {
  test('the USD total of the chains with a price', () => {
    // 0.5 ETH at 3,000 and 2 POL at 0.25: 1,500.50 USD.
    const chains = [
      okChain(1, 'Ethereum', { spentWei: ETHER / 2n }),
      okChain(137, 'Polygon', { spentWei: 2n * ETHER, priceUsd: '0.25' })
    ];
    expect(card(chains, 'gas')).toMatchObject({
      value: '≈ $1,500.50',
      hint: 'All time, at the current price of each native coin.'
    });
  });

  test('a chain with no price is left out and named in the hint', () => {
    const chains = [
      okChain(1, 'Ethereum', { spentWei: ETHER }),
      okChain(4663, 'Robinhood', { spentWei: ETHER, priceUsd: null }),
      okChain(5042, 'Arc', { spentWei: ETHER, priceUsd: null })
    ];
    expect(card(chains, 'gas')).toMatchObject({
      value: '≈ $3,000.00',
      hint: '2 chains have no price and are not in the total.'
    });
  });

  test('a chain with no price that spent nothing does not count as missing', () => {
    const chains = [okChain(1, 'A', { spentWei: ETHER }), okChain(2, 'B', { priceUsd: null })];
    expect(card(chains, 'gas')?.hint).toBe('All time, at the current price of each native coin.');
  });

  test('no chain with a price: no number', () => {
    const chains = [okChain(1, 'A', { spentWei: ETHER, priceUsd: null })];
    expect(card(chains, 'gas')).toMatchObject({
      value: 'No price',
      hint: '1 chain has no price and is not in the total.'
    });
  });
});

describe('fees less gas', () => {
  test('only in deduct mode', () => {
    const chains = [okChain(1, 'A')];
    expect(card(chains, 'fees', 'sponsor')).toBeUndefined();
    expect(summaryView({ chains, mode: 'sponsor' }).cards.map(item => item.id)).toEqual([
      'chains',
      'relays',
      'pending',
      'gas'
    ]);
    expect(card(chains, 'fees', 'deduct')).toBeDefined();
  });

  test('a gain over two chains, with a sign and a tone', () => {
    // A: 30.00 taken less 0.005 ETH (15.00) used. B: 10.00 taken less 0.001 ETH (3.00) used. Net +22.00.
    const chains = [
      okChain(1, 'A', { charges: charges(100, 3000n, ETHER / 200n) }),
      okChain(2, 'B', { charges: charges(20, 1000n, ETHER / 1000n) })
    ];
    expect(card(chains, 'fees')).toEqual({
      id: 'fees',
      label: 'Fees less gas',
      value: '+$22.00',
      hint: 'Of 120 charged relays.',
      status: { tone: 'success', text: 'Gain' }
    });
  });

  test('a loss', () => {
    const chains = [okChain(1, 'A', { charges: charges(1, 100n, ETHER / 1000n) })];
    expect(card(chains, 'fees')).toMatchObject({ value: '−$2.00', status: { tone: 'warning', text: 'Loss' } });
  });

  test('even', () => {
    const chains = [okChain(1, 'A', { charges: charges(1, 300n, ETHER / 1000n) })];
    expect(card(chains, 'fees')).toMatchObject({ value: '$0.00', status: { tone: 'neutral', text: 'Even' } });
  });

  test('a chain with no price is left out of the net', () => {
    const chains = [
      okChain(1, 'A', { charges: charges(10, 3000n, ETHER / 200n) }),
      okChain(2, 'B', { charges: charges(5, 1000n, ETHER / 1000n), priceUsd: null })
    ];
    expect(card(chains, 'fees')).toMatchObject({
      value: '+$15.00',
      hint: '1 chain has no price and is not in the total.'
    });
  });

  test('no charged relay yet', () => {
    const chains = [
      okChain(1, 'A', { charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] } }),
      okChain(2, 'B')
    ];
    expect(card(chains, 'fees')).toMatchObject({ value: '$0.00', hint: 'No relay was charged yet.', status: null });
  });

  test('every charged chain has no price: no number', () => {
    const chains = [okChain(1, 'A', { charges: charges(10, 3000n, ETHER / 200n), priceUsd: null })];
    expect(card(chains, 'fees')).toMatchObject({ value: 'No price', status: null });
  });
});

describe('chains that could not be checked', () => {
  test('they add nothing to the totals and are named', () => {
    const chains = [okChain(1, 'A', { day: 5, pending: 1, spentWei: ETHER }), unavailable(10, 'Optimism')];
    const view = summaryView({ chains, mode: 'deduct' });
    expect(view.unchecked).toEqual(['Optimism']);
    expect(view.cards.find(item => item.id === 'relays')?.value).toBe('5');
    expect(view.cards.find(item => item.id === 'pending')?.value).toBe('1');
    expect(view.cards.find(item => item.id === 'gas')?.value).toBe('≈ $3,000.00');
  });

  test('no chain could be checked: no number, never zero', () => {
    const view = summaryView({ chains: [unavailable(10, 'Optimism'), unavailable(11, 'Other')], mode: 'deduct' });
    const ids: SummaryCard['id'][] = ['relays', 'pending', 'gas', 'fees'];
    for (const id of ids) {
      expect(view.cards.find(item => item.id === id)).toMatchObject({
        value: 'Not checked',
        hint: 'No chain was checked.'
      });
    }
    expect(view.cards.find(item => item.id === 'chains')).toMatchObject({ value: '2', hint: '2 need attention.' });
    expect(view.cards.map(hasNumber)).toEqual([true, false, false, false, false]);
  });

  test('hasNumber: words in place of a number', () => {
    expect(hasNumber({ value: '≈ $3,000.00' })).toBe(true);
    expect(hasNumber({ value: '0' })).toBe(true);
    expect(hasNumber({ value: 'Not checked' })).toBe(false);
    expect(hasNumber({ value: 'No price' })).toBe(false);
  });
});

describe('zero chains', () => {
  test('zeros, and a hint that says why', () => {
    const view = summaryView({ chains: [], mode: 'deduct' });
    expect(view.unchecked).toEqual([]);
    expect(view.cards.map(item => [item.id, item.value, item.hint])).toEqual([
      ['chains', '0', 'The Worker serves no chain.'],
      ['relays', '0', 'All time: 0 succeeded, 0 reverted, 0 expired.'],
      ['pending', '0', 'No relay is pending.'],
      ['gas', '$0.00', 'All time, at the current price of each native coin.'],
      ['fees', '$0.00', 'No relay was charged yet.']
    ]);
  });
});
