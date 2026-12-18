// The view model of a chain card. The charge and targets cases test chargeTotals and targetsLine as a card shows them.
// Run: yarn admin:test.
import { describe, expect, test } from '@jest/globals';

import type { ChainControl, ChainOk, ChainUnavailable, Limits, TargetsView, TokenBalance } from '../../../lib/api';
import { NATIVE_TOKEN } from '../../../lib/charges';
import { targetsEditView } from '../../../lib/control-model';
import { MINUS } from '../../../lib/format';
import { rebalanceToken } from '../../../lib/rebalance-token';
import {
  bridgeAction,
  chainStatus,
  charges,
  configureLink,
  controls,
  costPerRelay,
  FEE_NOTE,
  gasBalance,
  gasSpent,
  pauseAction,
  rebalanceAction,
  relayCounts,
  runway,
  showsFeeNote,
  stablecoins
} from '../chain-model';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const UNKNOWN = '0x1111111111111111111111111111111111111111';
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const C = `0x${'c3'.repeat(20)}`;
const D = `0x${'d4'.repeat(20)}`;
const E = `0x${'e5'.repeat(20)}`;
const OLD = `0x${'0d'.repeat(20)}`;
const NOW = 1_800_000_000_000;

const LIMITS: Limits = {
  minSwapUsd: 5,
  slippageBps: 50,
  maxPriceDeviationBps: 300,
  lowRelaysLeft: 100,
  criticalRelaysLeft: 25,
  quoteSeconds: 30,
  maxBridgeUsd: 100
};

const entry = (address: string) => ({ address, label: null });

function targets(overrides: Partial<TargetsView> = {}): TargetsView {
  return { source: 'deploy', rules: false, list: [entry(A)], deploy: [A], change: null, ...overrides };
}

function control(overrides: Partial<ChainControl> = {}): ChainControl {
  return { paused: false, pausedChange: null, targets: targets(), ...overrides };
}

function usdc(balance: string, overrides: Partial<TokenBalance> = {}): TokenBalance {
  return { token: USDC, symbol: 'USDC', decimals: 6, balance, stable: true, swappable: true, ...overrides };
}

function okChain(overrides: Partial<ChainOk> = {}): ChainOk {
  return {
    chainId: 8453,
    name: 'Base',
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: control(),
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: false,
    native: { symbol: 'ETH', decimals: 18, balance: '318460000000000000', priceUsd: '3412.55' },
    tokens: [usdc('412180044')],
    gas: { level: 'ok', relaysLeft: 1204, costPerRelayWei: '117900000000000', costSource: 'history' },
    stats: {
      pending: 2,
      relays: { succeeded: 8412, reverted: 21, expired: 6 },
      rebalances: { succeeded: 4, reverted: 0, expired: 0 },
      relaysLast24h: 412,
      gasSpentWei: '981130000000000000',
      recentRelayCostWei: '117900000000000',
      charges: null
    },
    swap: { available: true, reason: null },
    ...overrides
  };
}

function unavailableChain(overrides: Partial<ChainUnavailable> = {}): ChainUnavailable {
  return {
    chainId: 10,
    name: 'Optimism',
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: control(),
    controlAbsent: false,
    rpc: null,
    status: 'unavailable',
    unavailable: true,
    ...overrides
  };
}

const gas = (level: ChainOk['gas']['level'], relaysLeft: number | null = 10): ChainOk['gas'] => ({
  level,
  relaysLeft,
  costPerRelayWei: '1',
  costSource: 'history'
});

describe('chainStatus', () => {
  test('the gas level gives the old words', () => {
    expect(chainStatus(okChain())).toEqual({ key: 'ok', tone: 'success', text: 'OK' });
    expect(chainStatus(okChain({ gas: gas('low') }))).toEqual({ key: 'low', tone: 'warning', text: 'Low' });
    expect(chainStatus(okChain({ gas: gas('critical') }))).toEqual({
      key: 'critical',
      tone: 'critical',
      text: 'Critical'
    });
  });

  test('an unavailable chain is not checked', () => {
    expect(chainStatus(unavailableChain())).toEqual({ key: 'unchecked', tone: 'neutral', text: 'Not checked' });
  });

  test('one badge in the order of the attention list: critical, paused, low, not checked', () => {
    const paused = control({ paused: true });
    expect(chainStatus(okChain({ control: paused })).key).toBe('paused');
    expect(chainStatus(okChain({ control: paused, gas: gas('low') })).key).toBe('paused');
    expect(chainStatus(okChain({ control: paused, gas: gas('critical') })).key).toBe('critical');
    expect(chainStatus(unavailableChain({ control: paused }))).toEqual({
      key: 'paused',
      tone: 'neutral',
      text: 'Paused'
    });
    // Unread controls are not a pause.
    expect(chainStatus(okChain({ control: null })).key).toBe('ok');
  });
});

describe('runway', () => {
  test('the count, the meter position and the threshold marks', () => {
    const view = runway(okChain({ gas: gas('critical', 25) }), LIMITS);
    expect(view.text).toBe('25');
    expect(view.known).toBe(true);
    // A square root up to 4 times the low threshold: critical 25 of 400 at 0.25, low 100 of 400 at 0.5.
    expect(view.position).toBe(0.25);
    expect(view.criticalMark).toBe(0.25);
    expect(view.lowMark).toBe(0.5);
    expect(view.label).toBe('25 relays left. Low under 100, critical under 25.');
  });

  test('a large count fills the meter, one relay is singular, zero gas is empty', () => {
    const many = runway(okChain({ gas: gas('ok', 8412) }), LIMITS);
    expect(many.text).toBe('8,412');
    expect(many.position).toBe(1);
    expect(runway(okChain({ gas: gas('critical', 1) }), LIMITS).label).toMatch(/^1 relay left\./);
    const zero = runway(okChain({ gas: gas('critical', 0) }), LIMITS);
    expect(zero.text).toBe('0');
    expect(zero.known).toBe(true);
    expect(zero.position).toBe(0);
  });

  test('an unknown cost reads Unknown with an empty meter', () => {
    const view = runway(okChain({ gas: gas('ok', null) }), LIMITS);
    expect(view).toMatchObject({ known: false, text: 'Unknown', position: 0, level: 'ok' });
    expect(view.label).toBe('Relays left unknown. Low under 100, critical under 25.');
  });
});

describe('amounts', () => {
  test('the gas balance with 5 significant digits and its approximate USD value', () => {
    expect(gasBalance(okChain())).toEqual({ value: '0.31846', unit: 'ETH', usd: '≈ $1,086.76' });
  });

  test('zero gas and a chain with no price', () => {
    const zero = okChain({ native: { symbol: 'ETH', decimals: 18, balance: '0', priceUsd: '3412.55' } });
    expect(gasBalance(zero)).toEqual({ value: '0', unit: 'ETH', usd: '≈ $0.00' });
    const noPrice = okChain({ native: { symbol: 'POL', decimals: 18, balance: '10', priceUsd: null } });
    expect(gasBalance(noPrice).usd).toBe('');
    expect(gasSpent(noPrice).usd).toBe('');
  });

  test('the gas spent with 4 significant digits', () => {
    expect(gasSpent(okChain())).toEqual({ value: '0.9811', unit: 'ETH', usd: '≈ $3,348.15' });
  });

  test('the cost per relay and its source', () => {
    // Rounded down, never up.
    expect(costPerRelay(okChain())).toEqual({ value: '0.000117', unit: 'ETH', source: 'Mean of recent relays' });
    const estimate = okChain({ gas: { ...gas('ok'), costPerRelayWei: '16480000000', costSource: 'estimate' } });
    expect(costPerRelay(estimate).source).toBe('Estimate at current fee');
    const unknown = okChain({ gas: { ...gas('ok'), costPerRelayWei: null, costSource: null } });
    expect(costPerRelay(unknown)).toEqual({ value: null, unit: 'ETH', source: '' });
  });

  test('the relay counts', () => {
    expect(relayCounts(okChain())).toEqual({
      succeeded: '8,412',
      outcomes: '21 reverted, 6 expired',
      last24h: '412',
      pending: '2',
      hasPending: true
    });
  });
});

describe('stablecoins', () => {
  test('a stablecoin keeps its cents, and one under the swap minimum says so', () => {
    const chain = okChain({
      tokens: [usdc('1842316512'), { ...usdc('3204118', { swappable: false }), token: USDT, symbol: 'USDT' }]
    });
    expect(stablecoins(chain, LIMITS)).toEqual({
      rows: [
        { key: USDC, value: '1,842.31', symbol: 'USDC', note: null },
        { key: USDT, value: '3.20', symbol: 'USDT', note: 'Under 5 USD' }
      ],
      reason: null
    });
  });

  test('a chain with no rebalance gives the reason and no per-token note', () => {
    const chain = okChain({
      tokens: [usdc('54120000', { swappable: false })],
      swap: { available: false, reason: 'no_uniswap' }
    });
    const view = stablecoins(chain, LIMITS);
    expect(view.reason).toBe('No Uniswap deployment');
    expect(view.rows[0]?.note).toBeNull();
    const arc = okChain({ tokens: [], swap: { available: false, reason: 'native_is_stable' } });
    expect(stablecoins(arc, LIMITS)).toEqual({ rows: [], reason: 'Gas is paid in USDC here' });
  });
});

describe('charges', () => {
  const ETH = { symbol: 'ETH', decimals: 18, balance: '0', priceUsd: '3000' };

  test('the totals of every fee token against the used gas', () => {
    const chain = okChain({
      native: ETH,
      stats: {
        ...okChain().stats,
        charges: {
          relays: 12,
          estimatedCostWei: '1300000000000000',
          usedCostWei: '1000000000000000',
          taken: [
            { token: USDC, amount: '2500000' },
            { token: NATIVE_TOKEN, amount: '200000000000000' }
          ]
        }
      }
    });
    const view = charges(chain);
    expect(view).not.toBeNull();
    expect(view?.title).toBe('Fees of 12 charged relays');
    expect(view?.estimated).toEqual({ value: '0.0013', unit: 'ETH' });
    expect(view?.used).toEqual({ value: '0.001', unit: 'ETH' });
    expect(view?.taken.map(item => `${item.value} ${item.unit}`)).toEqual(['2.5 USDC', '0.0002 ETH']);
    // Taken: 2.50 USD + 0.0002 ETH (60 cents). Used: 0.001 ETH (300 cents).
    expect(view?.net).toBe('+$0.10');
    expect(view?.netTone).toBe('neutral');
  });

  test('a loss is critical and has the real minus', () => {
    const chain = okChain({
      native: ETH,
      stats: {
        ...okChain().stats,
        charges: { relays: 1, estimatedCostWei: '1', usedCostWei: '1000000000000000', taken: [] }
      }
    });
    expect(charges(chain)?.net).toBe(`${MINUS}$3.00`);
    expect(charges(chain)?.netTone).toBe('critical');
  });

  test('no block without a charged relay, and no net with an unpriced token', () => {
    expect(charges(okChain())).toBeNull();
    const none = okChain({
      stats: { ...okChain().stats, charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] } }
    });
    expect(charges(none)).toBeNull();
    const unpriced = okChain({
      native: ETH,
      stats: {
        ...okChain().stats,
        charges: { relays: 1, estimatedCostWei: '1', usedCostWei: '1', taken: [{ token: UNKNOWN, amount: '5' }] }
      }
    });
    expect(charges(unpriced)?.net).toBe('No price');
  });

  test('the fee note shows when any available chain has a charged relay', () => {
    const charged = okChain({
      stats: { ...okChain().stats, charges: { relays: 3, estimatedCostWei: '1', usedCostWei: '1', taken: [] } }
    });
    expect(showsFeeNote({ chains: [okChain(), unavailableChain()] })).toBe(false);
    expect(showsFeeNote({ chains: [unavailableChain(), charged] })).toBe(true);
    expect(FEE_NOTE).toMatch(/^Fee totals in USD use the current price/);
  });
});

describe('controls', () => {
  test('the targets line of a list chain: the count and "set here"', () => {
    expect(controls(okChain(), NOW)).toEqual({
      kind: 'ok',
      targets: '1 contract allowed',
      setHere: false,
      paused: false,
      pausedBy: null
    });
    const many = targets({ source: 'dashboard', list: [entry(A), entry(B), entry(C)] });
    expect(controls(okChain({ control: control({ targets: many }) }), NOW)).toMatchObject({
      targets: '3 contracts allowed',
      setHere: true
    });
    const none = targets({ list: [], deploy: [] });
    expect(controls(okChain({ control: control({ targets: none }) }), NOW)).toMatchObject({
      targets: 'No call is relayed'
    });
  });

  test('the targets line of a rules chain: the part of the deploy contracts, and no rule', () => {
    const deploy = [A, B, C, D, E];
    const fromDeploy = targets({ rules: true, list: deploy.map(entry), deploy });
    expect(controls(okChain({ control: control({ targets: fromDeploy }) }), NOW)).toMatchObject({
      targets: '5 contracts allowed',
      setHere: false
    });
    // A stored address that no rule names now does not count.
    const set = targets({ ...fromDeploy, source: 'dashboard', list: [entry(A), entry(C), entry(E), entry(OLD)] });
    expect(controls(okChain({ control: control({ targets: set }) }), NOW)).toMatchObject({
      targets: '3 of 5 contracts allowed',
      setHere: true
    });
    const noRule = targets({ rules: true, list: [], deploy: [] });
    expect(controls(okChain({ control: control({ targets: noRule }) }), NOW)).toMatchObject({
      targets: 'No call is relayed'
    });
  });

  test('a paused chain says who paused it and when', () => {
    const paused = control({ paused: true, pausedChange: { operator: 'ops@miden.team', at: NOW - 4 * 60_000 } });
    expect(controls(okChain({ control: paused }), NOW)).toMatchObject({
      paused: true,
      pausedBy: 'Paused by ops@miden.team, 4 min ago'
    });
    expect(controls(okChain({ control: control({ paused: true }) }), NOW)).toMatchObject({ pausedBy: 'Paused' });
  });

  test('unread and absent controls', () => {
    expect(controls(unavailableChain({ control: null }), NOW)).toEqual({
      kind: 'unread',
      text: 'Could not read the controls'
    });
    expect(controls(okChain({ control: null, controlAbsent: true }), NOW)).toEqual({ kind: 'absent' });
  });
});

describe('rebalanceAction', () => {
  test('a chain that can rebalance sells its largest swappable stablecoin first', () => {
    const chain = okChain({
      tokens: [usdc('96400000'), { ...usdc('412180044000000000000'), token: USDT, symbol: 'USDT', decimals: 18 }]
    });
    expect(rebalanceToken(chain)?.symbol).toBe('USDT');
    expect(rebalanceAction(chain, LIMITS)).toEqual({
      enabled: true,
      reason: null,
      text: 'Rebalance',
      label: 'Rebalance USDT on Base',
      token: USDT,
      suggested: false,
      running: false
    });
  });

  test('while a rebalance of the chain runs, the action shows that flow (the old "In progress" button)', () => {
    const chain = okChain({ gas: gas('critical', 0), tokens: [usdc('412180044')] });
    const upper = USDC.toUpperCase().replace('0X', '0x');
    expect(rebalanceAction(chain, LIMITS, { token: upper })).toEqual({
      enabled: true,
      reason: null,
      text: 'In progress',
      label: 'Show the rebalance of USDC on Base',
      token: upper,
      suggested: false,
      running: true
    });
    // The flow keeps its button when the chain cannot start a new rebalance (no stablecoin left, no check).
    expect(rebalanceAction(okChain({ tokens: [] }), LIMITS, { token: USDC })).toMatchObject({
      enabled: true,
      text: 'In progress',
      label: 'Show the rebalance of the stablecoin on Base'
    });
    expect(rebalanceAction(unavailableChain(), LIMITS, { token: null })).toMatchObject({
      enabled: true,
      running: true
    });
  });

  test('low or critical gas makes it the suggested action', () => {
    expect(rebalanceAction(okChain({ gas: gas('low') }), LIMITS).suggested).toBe(true);
    expect(rebalanceAction(okChain({ gas: gas('critical', 0) }), LIMITS).suggested).toBe(true);
  });

  test('a token that is not stable or not swappable is not sold', () => {
    const chain = okChain({ tokens: [usdc('1', { swappable: false }), usdc('9000000000', { stable: false })] });
    expect(rebalanceToken(chain)).toBeNull();
  });

  test('the reason of a disabled action', () => {
    const off = (chain: Parameters<typeof rebalanceAction>[0]) => {
      const view = rebalanceAction(chain, LIMITS);
      expect(view.enabled).toBe(false);
      expect(view.token).toBeNull();
      expect(view.suggested).toBe(false);
      return view.reason;
    };
    expect(off(unavailableChain())).toBe('Could not check. The RPC or the sender of this chain did not answer.');
    expect(off(okChain({ swap: { available: false, reason: 'no_uniswap' } }))).toBe('No Uniswap deployment');
    expect(off(okChain({ tokens: [], swap: { available: false, reason: 'native_is_stable' } }))).toBe(
      'Gas is paid in USDC here'
    );
    expect(off(okChain({ tokens: [usdc('3204118', { swappable: false })] }))).toBe('Each stablecoin is under 5 USD');
    expect(off(okChain({ tokens: [] }))).toBe('No stablecoin to sell');
    expect(off(okChain({ gas: gas('critical'), tokens: [] }))).toBe('No stablecoin to sell');
  });
});

describe('bridgeAction', () => {
  const ethereum = okChain({ chainId: 1, name: 'Ethereum', gasBridge: true });
  const base = okChain({ gasBridge: true });
  const polygon = okChain({ chainId: 137, name: 'Polygon', gasBridge: true });

  test('a bridge chain that is not Ethereum gets the action; Ethereum and other chains get none', () => {
    const chains = [ethereum, base, polygon];
    expect(bridgeAction(base, chains)).toEqual({
      enabled: true,
      reason: null,
      text: 'Bridge gas',
      label: 'Bridge gas from Ethereum to Base',
      running: false
    });
    expect(bridgeAction(ethereum, chains)).toBeNull();
    expect(bridgeAction(okChain(), chains)).toBeNull();
    expect(bridgeAction(unavailableChain(), chains)).toBeNull();
  });

  test('the action says why when Ethereum cannot pay', () => {
    const reason = (chains: Parameters<typeof bridgeAction>[1]) => bridgeAction(base, chains)?.reason;
    expect(reason([base])).toBe('Add Ethereum on the Configuration tab to bridge gas.');
    expect(reason([unavailableChain({ chainId: 1, name: 'Ethereum' }), base])).toBe(
      'The Worker could not read Ethereum now, so it cannot send ETH from there.'
    );
    expect(reason([okChain({ chainId: 1, name: 'Ethereum' }), base])).toBe(
      'NEAR Intents does not take ETH on Ethereum now.'
    );
    const empty = okChain({
      chainId: 1,
      name: 'Ethereum',
      gasBridge: true,
      native: { ...ethereum.native, balance: '0' }
    });
    expect(reason([empty, base])).toBe('The relayer holds no ETH on Ethereum. Top it up there first.');
    expect(bridgeAction(base, [empty, base])?.enabled).toBe(false);
  });

  test('a running bridge: "In progress" on its chain, disabled on the other chains', () => {
    const chains = [ethereum, base, polygon];
    expect(bridgeAction(base, chains, { toChainId: 8453 })).toMatchObject({
      enabled: true,
      text: 'In progress',
      label: 'Show the gas bridge to Base',
      running: true
    });
    expect(bridgeAction(polygon, chains, { toChainId: 8453 })).toMatchObject({
      enabled: false,
      reason: 'A gas bridge to another chain runs now. Wait for it to end.',
      running: false
    });
  });
});

describe('targets and pause actions', () => {
  test('the words and the accessible names', () => {
    expect(targetsEditView(okChain())).toEqual({
      enabled: true,
      reason: null,
      text: 'Edit',
      label: 'Edit the targets of Base'
    });
    expect(pauseAction(okChain())).toMatchObject({ enabled: true, text: 'Pause', label: 'Pause deposits on Base' });
    expect(pauseAction(okChain({ control: control({ paused: true }) }))).toMatchObject({
      text: 'Resume',
      label: 'Resume deposits on Base',
      paused: true
    });
  });

  test('the controls of an unavailable chain still work', () => {
    expect(targetsEditView(unavailableChain())?.enabled).toBe(true);
    expect(pauseAction(unavailableChain())?.enabled).toBe(true);
  });

  test('unread controls disable the actions and say why; absent controls hide them', () => {
    const unread = unavailableChain({ control: null });
    expect(targetsEditView(unread)).toMatchObject({ enabled: false, reason: 'Could not read the controls' });
    expect(pauseAction(unread)).toMatchObject({ enabled: false, reason: 'Could not read the controls' });
    const absent = okChain({ control: null, controlAbsent: true });
    expect(targetsEditView(absent)).toBeNull();
    expect(pauseAction(absent)).toBeNull();
  });

  test('the Configure link goes to the row of the chain on the Configuration tab', () => {
    expect(configureLink(okChain())).toEqual({
      href: '#configuration/8453',
      text: 'Configure',
      label: 'Configure Base: targets and deposits'
    });
  });
});
