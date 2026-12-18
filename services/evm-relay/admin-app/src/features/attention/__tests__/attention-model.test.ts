// The rules of the "Needs attention" lines: the items, the count, the quiet line and the runway text.
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { Chain, ChainControl, ChainOk, ChainUnavailable, FundsLevel, TokenBalance } from '../../../lib/api';
import { rebalanceToken } from '../../../lib/rebalance-token';
import { attentionCount, attentionItems, quietLine, runwayText } from '../attention-model';

const NOW = 1_800_000_000_000;
const USDC = `0x${'83'.repeat(20)}`;
const USDT = `0x${'da'.repeat(20)}`;

function control(paused: boolean, change: ChainControl['pausedChange'] = null): ChainControl {
  return {
    paused,
    pausedChange: change,
    targets: { source: 'deploy', rules: true, list: [], deploy: [], change: null }
  };
}

function token(address: string, symbol: string, balance: string, decimals = 6, swappable = true): TokenBalance {
  return { token: address, symbol, decimals, balance, stable: true, swappable };
}

function okChain(
  chainId: number,
  name: string,
  options: {
    level?: FundsLevel;
    relaysLeft?: number | null;
    tokens?: TokenBalance[];
    swap?: boolean;
    control?: ChainControl | null;
  } = {}
): ChainOk {
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: options.control ?? null,
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: false,
    native: { symbol: 'ETH', decimals: 18, balance: '1000', priceUsd: '3000' },
    tokens: options.tokens ?? [],
    gas: {
      level: options.level ?? 'ok',
      relaysLeft: options.relaysLeft === undefined ? 500 : options.relaysLeft,
      costPerRelayWei: '100',
      costSource: 'history'
    },
    stats: {
      pending: 0,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: 0,
      gasSpentWei: '0',
      recentRelayCostWei: null,
      charges: null
    },
    swap: options.swap === false ? { available: false, reason: 'no_uniswap' } : { available: true, reason: null }
  };
}

function unavailable(chainId: number, name: string, chainControl: ChainControl | null = null): ChainUnavailable {
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: chainControl,
    controlAbsent: false,
    rpc: null,
    status: 'unavailable',
    unavailable: true
  };
}

function items(chains: Chain[]) {
  return attentionItems({ chains }, NOW);
}

describe('quietLine', () => {
  test('no chain, stale, and current', () => {
    expect(quietLine(0, false)).toEqual({ text: 'No chain needs attention.', served: false });
    expect(quietLine(0, true)).toEqual({ text: 'No chain needs attention.', served: false });
    expect(quietLine(3, true)).toEqual({ text: 'All chains were in order at the last update.', served: true });
    expect(quietLine(3, false)).toEqual({ text: 'All chains are in order.', served: true });
  });
});

describe('runwayText', () => {
  test('no cost known: the level in words', () => {
    expect(runwayText(null, 'critical')).toBe('gas is critical');
    expect(runwayText(null, 'low')).toBe('gas is low');
  });

  test('zero, one and many relays', () => {
    expect(runwayText(0, 'critical')).toBe('not enough gas for one relay');
    expect(runwayText(1, 'critical')).toBe('about 1 relay left');
    expect(runwayText(1204, 'low')).toBe('about 1,204 relays left');
  });
});

describe('rebalanceToken', () => {
  test('the largest swappable token, compared in whole units', () => {
    // 500 USDT (6 decimals) is more than 400 of an 18-decimal token.
    const chain = okChain(1, 'Ethereum', {
      tokens: [
        token(USDC, 'DAI', `400${'0'.repeat(18)}`, 18),
        token(USDT, 'USDT', '500000000'),
        token(`0x${'11'.repeat(20)}`, 'BIG', '999999999999', 6, false)
      ]
    });
    expect(rebalanceToken(chain)?.symbol).toBe('USDT');
  });

  test('no rebalance on the chain, or no swappable token: null', () => {
    expect(rebalanceToken(okChain(1, 'A', { swap: false, tokens: [token(USDC, 'USDC', '9000000')] }))).toBeNull();
    expect(rebalanceToken(okChain(1, 'A', { tokens: [token(USDC, 'USDC', '9000000', 6, false)] }))).toBeNull();
    expect(rebalanceToken(okChain(1, 'A'))).toBeNull();
  });
});

describe('attentionItems', () => {
  test('a healthy page has no line', () => {
    expect(items([okChain(1, 'Ethereum'), okChain(8453, 'Base', { control: control(false) })])).toEqual([]);
  });

  test('critical first, then paused, then low, then not checked; the shortest runway first in each group', () => {
    const list = items([
      unavailable(10, 'Optimism'),
      okChain(137, 'Polygon', { level: 'low', relaysLeft: 80 }),
      okChain(5042, 'Arc', { control: control(true) }),
      okChain(8453, 'Base', { level: 'critical', relaysLeft: 18 }),
      okChain(42161, 'Arbitrum One', { level: 'low', relaysLeft: 40 }),
      okChain(4663, 'Robinhood', { level: 'critical', relaysLeft: 0 })
    ]);
    expect(list.map(item => [item.key, item.level])).toEqual([
      ['g4663', 'critical'],
      ['g8453', 'critical'],
      ['p5042', 'paused'],
      ['g42161', 'low'],
      ['g137', 'low'],
      ['u10', 'unknown']
    ]);
    expect(list.map(item => `${item.chainName}: ${item.text}`)).toEqual([
      'Robinhood: not enough gas for one relay',
      'Base: about 18 relays left',
      'Arc: paused',
      'Arbitrum One: about 40 relays left',
      'Polygon: about 80 relays left',
      'Optimism: could not check the balance'
    ]);
  });

  test('a low line with no known runway sorts first in its group (the old rule: an unknown runway counts as 0)', () => {
    const list = items([
      okChain(1, 'A', { level: 'low', relaysLeft: 30 }),
      okChain(2, 'B', { level: 'low', relaysLeft: null })
    ]);
    expect(list.map(item => item.text)).toEqual(['gas is low', 'about 30 relays left']);
  });

  test('a paused chain: who paused it and when, with the Resume shortcut', () => {
    const [line] = items([
      okChain(5042, 'Arc', { control: control(true, { operator: 'operator-a@miden.team', at: NOW - 18 * 60_000 }) })
    ]);
    expect(line?.text).toBe('paused by operator-a@miden.team, 18 min ago');
    expect(line?.action).toEqual({
      kind: 'resume',
      label: 'Resume deposits on Arc (paused by operator-a@miden.team, 18 min ago)'
    });
  });

  test('a paused chain with critical gas has two lines', () => {
    const list = items([
      okChain(8453, 'Base', {
        level: 'critical',
        relaysLeft: 3,
        control: control(true),
        tokens: [token(USDC, 'USDC', '412180044')]
      })
    ]);
    expect(list.map(item => item.key)).toEqual(['g8453', 'p8453']);
  });

  test('an unavailable chain that is paused has a paused line and a not checked line, with no rebalance', () => {
    const list = items([unavailable(10, 'Optimism', control(true))]);
    expect(list.map(item => [item.level, item.action?.kind ?? null])).toEqual([
      ['paused', 'resume'],
      ['unknown', null]
    ]);
  });

  test('a chain whose control could not be read (null) has no paused line', () => {
    expect(items([unavailable(10, 'Optimism', null)]).map(item => item.level)).toEqual(['unknown']);
  });

  test('the Rebalance shortcut: the largest swappable token, only when the chain has a rebalance', () => {
    const tokens = [token(USDC, 'USDC', '412180044'), token(USDT, 'USDT', '3204118')];
    const [line] = items([okChain(1, 'Ethereum', { level: 'low', relaysLeft: 60, tokens })]);
    expect(line?.action).toEqual({
      kind: 'rebalance',
      token: USDC,
      symbol: 'USDC',
      label: 'Rebalance USDC on Ethereum (about 60 relays left)'
    });
    const [none] = items([okChain(4663, 'Robinhood', { level: 'low', relaysLeft: 60, tokens, swap: false })]);
    expect(none?.action).toBeNull();
  });

  test('the count for the Overview tab: the number of lines and the level of the most severe line', () => {
    expect(attentionCount([])).toBeNull();
    const list = items([
      okChain(1, 'A', { level: 'low', relaysLeft: 30 }),
      okChain(5042, 'Arc', { control: control(true) }),
      unavailable(10, 'Optimism', null)
    ]);
    expect(attentionCount(list)).toEqual({ count: 3, level: 'paused' });
    const critical = items([okChain(1, 'A', { level: 'low', relaysLeft: 30 }), okChain(2, 'B', { level: 'critical' })]);
    expect(attentionCount(critical)).toEqual({ count: 2, level: 'critical' });
  });

  test('the paused text follows the time', () => {
    const chain = okChain(5042, 'Arc', { control: control(true, { operator: 'ops@miden.team', at: NOW }) });
    expect(attentionItems({ chains: [chain] }, NOW)[0]?.text).toBe('paused by ops@miden.team, just now');
    expect(attentionItems({ chains: [chain] }, NOW + 4 * 60_000)[0]?.text).toBe('paused by ops@miden.team, 4 min ago');
  });
});
