// The view model of the gas bridge sheet: its rules and its sentences.
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { BridgeQuote, BridgeRequest, Chain, ChainOk, ChainUnavailable, Limits } from '../../../lib/api';
import { ApiError, SESSION_TEXT } from '../../../lib/errors';
import { MINUS } from '../../../lib/format';
import { initialFlow, reduce } from '../bridge-machine';
import type { BridgeFlow } from '../bridge-machine';
import {
  amountNote,
  bridgeErrorText,
  countdown,
  durationText,
  editNotice,
  flowActive,
  flowBarView,
  footerView,
  maxAmountWei,
  pollDelay,
  progressText,
  quotePanel,
  quoteRows,
  quoteUsable,
  readAmount,
  resultView,
  reviewView,
  sheetState,
  stepRows,
  UNKNOWN_TEXT
} from '../bridge-model';

const NOW = 1_800_000_000_000;
const DEPOSIT = `0x${'de'.repeat(20)}`;
const HASH = `0x${'ab'.repeat(32)}`;
const ETHER = 10n ** 18n;

const LIMITS: Limits = {
  minSwapUsd: 5,
  slippageBps: 50,
  maxPriceDeviationBps: 300,
  lowRelaysLeft: 100,
  criticalRelaysLeft: 25,
  quoteSeconds: 30,
  maxBridgeUsd: 100
};

function chain(chainId: number, name: string, over: Partial<ChainOk> = {}): ChainOk {
  return {
    chainId,
    name,
    explorerTxUrl: `https://scan-${chainId}.example/tx/`,
    explorerAddressUrl: `https://scan-${chainId}.example/address/`,
    control: null,
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: true,
    native: { symbol: 'ETH', decimals: 18, balance: (2n * ETHER).toString(), priceUsd: '2500' },
    tokens: [],
    gas: { level: 'critical', relaysLeft: 20, costPerRelayWei: '100000000000000', costSource: 'history' },
    stats: {
      pending: 0,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: 0,
      gasSpentWei: '0',
      recentRelayCostWei: null,
      charges: null
    },
    swap: { available: true, reason: null },
    ...over
  };
}

function unavailable(chainId: number, name: string): ChainUnavailable {
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: null,
    controlAbsent: false,
    rpc: null,
    status: 'unavailable',
    unavailable: true
  };
}

const ETHEREUM = chain(1, 'Ethereum');
const POLYGON = chain(137, 'Polygon', {
  native: { symbol: 'POL', decimals: 18, balance: ETHER.toString(), priceUsd: '0.25' },
  gas: { level: 'critical', relaysLeft: 10, costPerRelayWei: (ETHER / 10n).toString(), costSource: 'history' }
});
const CHAINS: Chain[] = [ETHEREUM, POLYGON];
const CONTEXT = { maxBridgeUsd: 100, fromName: 'Ethereum' };

function quote(over: Partial<BridgeQuote> = {}): BridgeQuote {
  return {
    fromChainId: 1,
    toChainId: 137,
    fromSymbol: 'ETH',
    toSymbol: 'POL',
    amountIn: (ETHER / 100n).toString(),
    amountOut: (99n * ETHER).toString(),
    minAmountOut: (98n * ETHER).toString(),
    referenceOut: (100n * ETHER).toString(),
    deviationBps: -100,
    timeEstimateSeconds: 45,
    gas: { units: '21000', feeWei: '420000000000000' },
    validUntil: NOW / 1000 + 20,
    ...over
  };
}

const REQUEST: BridgeRequest = {
  fromChainId: 1,
  toChainId: 137,
  amountIn: (ETHER / 100n).toString(),
  minAmountOut: (98n * ETHER).toString()
};

function running(): BridgeFlow {
  return reduce(initialFlow(), { type: 'confirm', request: REQUEST });
}

function pending(): BridgeFlow {
  return reduce(running(), {
    type: 'posted',
    result: {
      depositAddress: DEPOSIT,
      minAmountOut: REQUEST.minAmountOut,
      job: { id: 'j', state: 'pending', txHash: HASH }
    }
  });
}

function delivering(): BridgeFlow {
  return reduce(pending(), { type: 'transfer', job: { id: 'j', state: 'succeeded', txHash: HASH } });
}

describe('the amount', () => {
  test('the limit in the source coin, from the USD limit and the price', () => {
    // 100 USD at 2500 USD for 1 ETH: 0.04 ETH.
    expect(maxAmountWei(ETHEREUM, 100)).toBe((4n * ETHER) / 100n);
    expect(maxAmountWei(ETHEREUM, null)).toBeNull();
    expect(maxAmountWei(chain(1, 'Ethereum', { native: { ...ETHEREUM.native, priceUsd: null } }), 100)).toBeNull();
  });

  test('readAmount: a number, its decimals, above 0, the balance and the limit', () => {
    expect(readAmount('', ETHEREUM, 100)).toEqual({ ok: false, text: '' });
    expect(readAmount('abc', ETHEREUM, 100)).toEqual({ ok: false, text: 'Enter a number, such as 0.05.' });
    expect(readAmount('0.0000000000000000001', ETHEREUM, 100)).toEqual({
      ok: false,
      text: 'ETH has 18 decimals. Use fewer digits after the dot.'
    });
    expect(readAmount('0', ETHEREUM, 100)).toEqual({ ok: false, text: 'Enter an amount above 0.' });
    expect(readAmount('3', ETHEREUM, null)).toEqual({ ok: false, text: 'The relayer holds 2 ETH on Ethereum.' });
    expect(readAmount('0.05', ETHEREUM, 100)).toEqual({
      ok: false,
      text: 'The limit is 100 USD a bridge, about 0.04 ETH.'
    });
    expect(readAmount('0.04', ETHEREUM, 100)).toEqual({ ok: true, value: (4n * ETHER) / 100n });
    // No limit from the Worker: only the balance limits the amount.
    expect(readAmount('1.5', ETHEREUM, null)).toEqual({ ok: true, value: (15n * ETHER) / 10n });
  });

  test('the note gives the balance and the limit', () => {
    expect(amountNote(ETHEREUM, 100)).toBe('Available 2 ETH on Ethereum. Limit 100 USD a bridge (about 0.04 ETH).');
    expect(amountNote(ETHEREUM, null)).toBe('Available 2 ETH on Ethereum.');
  });
});

describe('the chains of the sheet', () => {
  test('ready: the source is Ethereum, the destination is the chain of the card', () => {
    expect(sheetState(CHAINS, 137, LIMITS, false)).toEqual({ kind: 'ready', from: ETHEREUM, to: POLYGON });
    expect(sheetState(null, 137, LIMITS, false)).toEqual({ kind: 'loading' });
    expect(sheetState(CHAINS, null, LIMITS, false)).toEqual({ kind: 'loading' });
  });

  test('a destination that cannot take a bridge', () => {
    expect(sheetState(CHAINS, 1, LIMITS, false)).toMatchObject({
      kind: 'blocked',
      title: 'Ethereum pays every bridge'
    });
    expect(sheetState(CHAINS, 42, LIMITS, false)).toMatchObject({ kind: 'blocked', title: 'Chain not served' });
    expect(sheetState([ETHEREUM, unavailable(137, 'Polygon')], 137, LIMITS, false)).toMatchObject({
      kind: 'blocked',
      title: 'Could not read this chain'
    });
    expect(sheetState([ETHEREUM, { ...POLYGON, gasBridge: false }], 137, LIMITS, false)).toMatchObject({
      kind: 'blocked',
      title: 'Gas bridge is not available'
    });
  });

  test('a source that cannot pay blocks a new bridge, but not a bridge that was confirmed', () => {
    expect(sheetState([POLYGON], 137, LIMITS, false)).toEqual({
      kind: 'blocked',
      title: 'Nothing to bridge from',
      text: 'Add Ethereum on the Configuration tab to bridge gas.'
    });
    const empty = chain(1, 'Ethereum', { native: { ...ETHEREUM.native, balance: '0' } });
    expect(sheetState([empty, POLYGON], 137, LIMITS, false)).toMatchObject({
      kind: 'blocked',
      text: 'The relayer holds no ETH on Ethereum. Top it up there first.'
    });
    expect(sheetState([empty, POLYGON], 137, LIMITS, true)).toEqual({ kind: 'ready', from: empty, to: POLYGON });
    expect(sheetState([unavailable(1, 'Ethereum'), POLYGON], 137, LIMITS, true).kind).toBe('blocked');
  });
});

describe('the error sentences', () => {
  const api = (code: string, status = 409) => new ApiError({ kind: 'api', status, code });

  test.each([
    ['unsupported_chain', 'The Worker cannot bridge gas to this chain now.'],
    ['amount_too_high', 'The amount is above the limit of 100 USD a bridge. Lower the amount.'],
    ['amount_too_low', 'NEAR Intents does not take an amount this small. Use a larger amount.'],
    ['insufficient_balance', 'the gas of the transfer on Ethereum'],
    ['no_liquidity', 'NEAR Intents has no liquidity for this route now.'],
    ['bridge_unavailable', 'NEAR Intents does not list its gas token'],
    ['no_route', 'NEAR Intents does not quote this route now.'],
    ['near_unavailable', 'NEAR Intents did not give a quote now.'],
    ['quote_invalid', 'the Worker sent nothing'],
    ['price_check_failed', 'pays less than the reference price'],
    ['quote_changed', 'Check the new quote, then confirm again.'],
    ['bridge_in_progress', 'The Worker already sent this bridge. Check the transactions of Ethereum'],
    ['busy', 'An operator transaction of the relayer on Ethereum is still pending.'],
    ['simulation_failed', 'The transfer failed in a simulation']
  ])('%s', (code, part) => {
    expect(bridgeErrorText(api(code), CONTEXT)).toContain(part);
  });

  test('a code that the bridge does not name gets the sentence of the page', () => {
    const text = bridgeErrorText(api('rpc_unavailable', 502), CONTEXT);
    expect(text).not.toBe('');
    expect(bridgeErrorText(api('amount_too_high', 400), { ...CONTEXT, maxBridgeUsd: null })).toBe(
      'The amount is above the limit of one bridge. Lower the amount.'
    );
  });
});

describe('the quote', () => {
  const amount = readAmount('0.01', ETHEREUM, 100);

  test('quoteUsable: the same chains, the same amount, not expired', () => {
    expect(quoteUsable(quote(), amount, 137, NOW)).toBe(true);
    expect(quoteUsable(null, amount, 137, NOW)).toBe(false);
    expect(quoteUsable(quote(), readAmount('0.02', ETHEREUM, 100), 137, NOW)).toBe(false);
    expect(quoteUsable(quote(), amount, 8453, NOW)).toBe(false);
    expect(quoteUsable(quote({ fromChainId: 10 }), amount, 137, NOW)).toBe(false);
    expect(quoteUsable(quote(), amount, 137, NOW + 20_000)).toBe(false);
  });

  test('quoteRows: you send, you receive, the minimum, the cost, the time, the gas', () => {
    expect(quoteRows(quote(), ETHEREUM, POLYGON)).toEqual({
      send: '0.01',
      sendSymbol: 'ETH',
      sendUsd: '≈ $25.00',
      receive: '99',
      receiveSymbol: 'POL',
      receiveUsd: '≈ $24.75',
      minimum: '98',
      deviation: `${MINUS}1.00%`,
      deviationWorse: false,
      deviationTitle: 'Reference price gives 100 POL',
      time: 'About 45 s',
      gas: { amount: '0.00042', usd: '≈ $1.05' }
    });
    const worse = quoteRows(quote({ deviationBps: -250, gas: null }), ETHEREUM, POLYGON);
    expect(worse).toMatchObject({ deviationWorse: true, gas: null });
  });

  test('durationText', () => {
    expect(durationText(0)).toBe('About 1 s');
    expect(durationText(45)).toBe('About 45 s');
    expect(durationText(150)).toBe('About 3 min');
    expect(durationText(7200)).toBe('About 2 h');
  });

  test('quotePanel: the quote, the loading line, the error, the hint', () => {
    const base = { quote: null, loading: false, error: null, amount, editable: true, context: CONTEXT };
    expect(quotePanel({ ...base, quote: quote(), loading: true })).toEqual({ mode: 'shown', text: '', updating: true });
    expect(quotePanel({ ...base, loading: true }).mode).toBe('loading');
    expect(
      quotePanel({ ...base, error: new ApiError({ kind: 'api', status: 409, code: 'no_liquidity' }) })
    ).toMatchObject({
      mode: 'error'
    });
    expect(quotePanel({ ...base, amount: readAmount('', ETHEREUM, 100) }).text).toBe('Enter an amount to get a quote.');
  });

  test('countdown: the time from the arrival to validUntil is the full bar', () => {
    const at = NOW - 10_000;
    const timer = countdown(quote(), at, NOW, false, 'edit');
    expect(timer).toEqual({ text: 'Refreshes in 20 s', fraction: 20 / 30, expired: false, low: false });
    expect(countdown(quote(), at, NOW + 15_000, false, 'edit')).toMatchObject({ low: true });
    expect(countdown(quote(), at, NOW + 25_000, false, 'edit')).toMatchObject({ expired: true, fraction: 0 });
    expect(countdown(quote(), at, NOW, true, 'edit').text).toBe('Updating');
    expect(countdown(quote(), at, NOW, false, 'running').text).toBe('Confirmed quote');
  });

  test('reviewView: the exact amounts above the confirm', () => {
    expect(reviewView(quote(), true, ETHEREUM, POLYGON)).toEqual({
      send: '0.01 ETH on Ethereum',
      minimum: '98 POL on Polygon',
      sends: 'This sends 1 transaction from the relayer on Ethereum.'
    });
    expect(reviewView(quote(), false, ETHEREUM, POLYGON)).toBeNull();
  });
});

describe('the steps and the progress', () => {
  test('a confirmed flow: the transfer sends, the delivery waits', () => {
    const rows = stepRows(running(), 'running', ETHEREUM, POLYGON, ETHER / 100n);
    expect(rows.map(row => [row.label, row.marker, row.statusText])).toEqual([
      ['Send 0.01 ETH on Ethereum', 'live', 'Sending'],
      ['NEAR Intents delivers POL on Polygon', 'todo', '']
    ]);
    expect(progressText(running(), ETHEREUM, POLYGON)).toBe('Send 0.01 ETH on Ethereum: sending.');
    expect(progressText(pending(), ETHEREUM, POLYGON)).toBe(
      'Send 0.01 ETH on Ethereum: waiting for the transaction to be mined.'
    );
  });

  test('the transfer is mined: the delivery waits for NEAR Intents, with the transfer hash on the source chain', () => {
    const rows = stepRows(delivering(), 'running', ETHEREUM, POLYGON, ETHER / 100n);
    expect(rows[0]).toMatchObject({
      marker: 'done',
      statusText: 'Done',
      txHash: HASH,
      explorerTxUrl: ETHEREUM.explorerTxUrl
    });
    expect(rows[1]).toMatchObject({ marker: 'live', statusText: 'Waiting' });
    expect(progressText(delivering(), ETHEREUM, POLYGON)).toBe(
      'NEAR Intents delivers POL on Polygon: waiting for NEAR Intents to see the deposit.'
    );
  });

  test('unknown: the step says that the status cannot be read now', () => {
    const flow = reduce(delivering(), {
      type: 'delivery',
      status: { depositAddress: DEPOSIT, state: 'unknown', amountOut: null, destinationTxHash: null }
    });
    expect(stepRows(flow, 'running', ETHEREUM, POLYGON, null)[1]).toMatchObject({
      marker: 'live',
      statusText: 'Not known now',
      tone: 'warning',
      note: UNKNOWN_TEXT
    });
    expect(progressText(flow, ETHEREUM, POLYGON)).toContain(UNKNOWN_TEXT);
  });

  test('a refund: the delivery says that the deposit went back', () => {
    const flow = reduce(delivering(), {
      type: 'delivery',
      status: { depositAddress: DEPOSIT, state: 'refunded', amountOut: null, destinationTxHash: null }
    });
    expect(stepRows(flow, 'failed', ETHEREUM, POLYGON, null)[1]).toMatchObject({
      marker: 'failed',
      statusText: 'Refunded',
      note: 'NEAR Intents sent the deposit back to the relayer on Ethereum.'
    });
  });

  test('a session end stops a step that was open', () => {
    const rows = stepRows(pending(), 'session', ETHEREUM, POLYGON, null);
    expect(rows[0]).toMatchObject({ marker: 'stopped', statusText: 'Not known' });
  });
});

describe('the result', () => {
  test('done: what the relayer received, and the delivery on the destination chain', () => {
    const flow = reduce(delivering(), {
      type: 'delivery',
      status: {
        depositAddress: DEPOSIT,
        state: 'delivered',
        amountOut: (99n * ETHER).toString(),
        destinationTxHash: HASH
      }
    });
    expect(resultView(flow, 'done', ETHEREUM, POLYGON, CONTEXT)).toEqual({
      tone: 'success',
      title: 'Bridge done',
      text: 'The relayer received 99 POL on Polygon.',
      txHash: HASH,
      explorerTxUrl: POLYGON.explorerTxUrl,
      depositAddress: null
    });
    const noAmount = reduce(delivering(), {
      type: 'delivery',
      status: { depositAddress: DEPOSIT, state: 'delivered', amountOut: null, destinationTxHash: null }
    });
    expect(resultView(noAmount, 'done', ETHEREUM, POLYGON, CONTEXT)?.text).toBe(
      'The relayer received at least 98 POL on Polygon.'
    );
  });

  test('refunded and failed have their own sentences and give the deposit address', () => {
    const at = (state: 'refunded' | 'failed') =>
      reduce(delivering(), {
        type: 'delivery',
        status: { depositAddress: DEPOSIT, state, amountOut: null, destinationTxHash: null }
      });
    expect(resultView(at('refunded'), 'failed', ETHEREUM, POLYGON, CONTEXT)).toMatchObject({
      tone: 'warning',
      title: 'Bridge refunded',
      depositAddress: DEPOSIT
    });
    expect(resultView(at('failed'), 'failed', ETHEREUM, POLYGON, CONTEXT)).toMatchObject({
      tone: 'critical',
      title: 'Bridge failed',
      depositAddress: DEPOSIT
    });
  });

  test('a reverted transfer, an error, a lost answer and a session end', () => {
    const reverted = reduce(pending(), { type: 'transfer', job: { id: 'j', state: 'reverted', txHash: HASH } });
    expect(resultView(reverted, 'failed', ETHEREUM, POLYGON, CONTEXT)).toMatchObject({
      title: 'Bridge stopped',
      text: 'The transfer reverted. NEAR Intents got nothing. Check the quote and try again.',
      txHash: HASH
    });
    const refused = reduce(running(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 409, code: 'no_liquidity' })
    });
    expect(resultView(refused, 'failed', ETHEREUM, POLYGON, CONTEXT)?.text).toContain('no liquidity');
    const lost = reduce(running(), { type: 'error', error: new ApiError({ kind: 'network' }) });
    expect(resultView(lost, 'failed', ETHEREUM, POLYGON, CONTEXT)).toMatchObject({
      title: 'Result not known',
      text: expect.stringContaining('Check the transactions of Ethereum before you try again.')
    });
    expect(resultView(running(), 'session', ETHEREUM, POLYGON, CONTEXT)?.text).toBe(SESSION_TEXT);
    expect(resultView(running(), 'running', ETHEREUM, POLYGON, CONTEXT)).toBeNull();
  });

  test('editNotice: the sentence of quote_changed in the edit phase', () => {
    const changed = reduce(running(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 409, code: 'quote_changed' })
    });
    expect(editNotice(changed, 'edit', CONTEXT)).toContain('Check the new quote');
    expect(editNotice(initialFlow(), 'edit', CONTEXT)).toBe('');
  });
});

describe('the footer and the flow bar', () => {
  const amount = readAmount('0.01', ETHEREUM, 100);
  const base = {
    phase: 'edit' as const,
    needsQuote: false,
    usable: true,
    quote: quote(),
    quoteLoading: false,
    expired: false,
    amount,
    quoteFailed: false
  };

  test('the confirm needs a usable quote', () => {
    expect(footerView(base)).toEqual({ label: 'Bridge', action: 'confirm', disabled: false, busy: false, reason: '' });
    expect(footerView({ ...base, usable: false, expired: true })).toMatchObject({
      disabled: true,
      reason: 'The quote expired. A new quote is on the way.'
    });
    expect(footerView({ ...base, needsQuote: true })).toMatchObject({
      disabled: true,
      reason: 'Wait for the new quote.'
    });
    expect(footerView({ ...base, usable: false, quote: null, quoteFailed: true }).reason).toBe(
      'There is no quote. Get a new quote to continue.'
    );
    expect(footerView({ ...base, phase: 'failed' }).label).toBe('Try again');
    expect(footerView({ ...base, phase: 'running' })).toMatchObject({ label: 'Bridging', busy: true, action: 'none' });
    expect(footerView({ ...base, phase: 'done' })).toMatchObject({ label: 'Done', action: 'close' });
    expect(footerView({ ...base, phase: 'session' }).action).toBe('sign-in');
  });

  test('the flow bar shows a running flow, and a result until the operator saw it', () => {
    expect(flowActive(initialFlow(), false)).toBe(false);
    expect(flowActive(running(), true)).toBe(true);
    const done = reduce(delivering(), {
      type: 'delivery',
      status: { depositAddress: DEPOSIT, state: 'delivered', amountOut: null, destinationTxHash: null }
    });
    expect(flowActive(done, false)).toBe(true);
    expect(flowActive(done, true)).toBe(false);
    expect(flowBarView(pending(), ETHEREUM, POLYGON)).toEqual({
      tone: 'info',
      text: 'Gas bridge to Polygon: transfer on Ethereum, pending'
    });
    expect(flowBarView(delivering(), ETHEREUM, POLYGON).text).toBe('Gas bridge to Polygon: NEAR Intents delivers');
    expect(flowBarView(done, ETHEREUM, POLYGON)).toEqual({ tone: 'success', text: 'Gas bridge to Polygon done' });
  });

  test('pollDelay: 3 s, then longer after failed reads, up to 30 s', () => {
    expect([0, 1, 2, 3, 4, 10].map(pollDelay)).toEqual([3000, 6000, 12_000, 24_000, 30_000, 30_000]);
  });
});
