// The view model of the rebalance sheet: its rules and its sentences.
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { ChainOk, Job, Limits, Quote, TokenBalance } from '../../../lib/api';
import { ApiError, SESSION_TEXT } from '../../../lib/errors';
import { MINUS } from '../../../lib/format';
import { initialFlow, reduce } from '../../../lib/rebalance-machine';
import type { FlowState } from '../../../lib/rebalance-machine';
import { rebalanceToken } from '../../../lib/rebalance-token';
import {
  POLL_TROUBLE_TEXT,
  amountNote,
  countdown,
  editNotice,
  effectView,
  exactText,
  flowActive,
  flowBarView,
  footerView,
  maxAmountText,
  pollDelay,
  progressText,
  quotePanel,
  quoteRows,
  quoteUsable,
  readAmount,
  resolveToken,
  resultView,
  reviewView,
  sheetState,
  slippageText,
  stepRows,
  swapRequestOf,
  tokenOptions
} from '../rebalance-model';
import type { AmountCheck } from '../rebalance-model';

const USDC = `0x${'83'.repeat(20)}`;
const USDT = `0x${'dA'.repeat(20)}`;
const DAI = `0x${'6b'.repeat(20)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const LIMITS: Limits = {
  minSwapUsd: 5,
  slippageBps: 50,
  maxPriceDeviationBps: 300,
  lowRelaysLeft: 100,
  criticalRelaysLeft: 25,
  quoteSeconds: 30,
  maxBridgeUsd: 100
};

function stable(token: string, symbol: string, balance: string, swappable = true): TokenBalance {
  return { token, symbol, decimals: 6, balance, stable: true, swappable };
}

function chain(tokens: TokenBalance[] = [stable(USDC, 'USDC', '412180044')]): ChainOk {
  return {
    chainId: 8453,
    name: 'Base',
    explorerTxUrl: 'https://basescan.org/tx/',
    explorerAddressUrl: 'https://basescan.org/address/',
    control: null,
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: false,
    native: { symbol: 'ETH', decimals: 18, balance: '2141000000000000', priceUsd: '3412.55' },
    tokens,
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
    swap: { available: true, reason: null }
  };
}

function quote(overrides: Partial<Quote> = {}): Quote {
  return {
    chainId: 8453,
    token: USDC,
    tokenSymbol: 'USDC',
    tokenDecimals: 6,
    nativeSymbol: 'ETH',
    amountIn: '412180044',
    amountOut: '120000000000000000',
    minAmountOut: '119400000000000000',
    poolFee: 500,
    referenceOut: '120780000000000000',
    deviationBps: -65,
    gas: { units: '152400', feeWei: '99822000000000' },
    steps: ['approve', 'swap'],
    validUntil: 1_800_000_030,
    ...overrides
  };
}

const NOW = 1_800_000_000_000;
const ok = (value: bigint): AmountCheck => ({ ok: true, value });

describe('amounts', () => {
  test('exactText keeps every digit and at least two fraction digits', () => {
    expect(exactText(412180044n, 6)).toBe('412.180044');
    expect(exactText(5_000_000n, 6)).toBe('5.00');
    expect(exactText(1_234_500_000n, 6)).toBe('1,234.50');
    expect(exactText(7n, 0)).toBe('7');
  });

  test('maxAmountText is the whole balance with no grouping', () => {
    expect(maxAmountText(stable(USDC, 'USDC', '1842316512'))).toBe('1842.316512');
    expect(maxAmountText(stable(USDC, 'USDC', '5000000'))).toBe('5');
  });

  test('readAmount gives the old sentences', () => {
    const token = stable(USDC, 'USDC', '412180044');
    expect(readAmount('', token, LIMITS)).toEqual({ ok: false, text: '' });
    expect(readAmount('  ', token, LIMITS)).toEqual({ ok: false, text: '' });
    expect(readAmount('1,5', token, LIMITS)).toEqual({ ok: false, text: 'Enter a number, such as 25.50.' });
    expect(readAmount('abc', token, LIMITS)).toEqual({ ok: false, text: 'Enter a number, such as 25.50.' });
    expect(readAmount('10.1234567', token, LIMITS)).toEqual({
      ok: false,
      text: 'USDC has 6 decimals. Use fewer digits after the dot.'
    });
    expect(readAmount('4.99', token, LIMITS)).toEqual({ ok: false, text: 'The minimum is 5 USDC.' });
    expect(readAmount('500', token, LIMITS)).toEqual({ ok: false, text: 'The relayer holds 412.180044 USDC.' });
    expect(readAmount('5', token, LIMITS)).toEqual(ok(5_000_000n));
    expect(readAmount('412.180044', token, LIMITS)).toEqual(ok(412_180_044n));
  });

  test('the note names the balance and the minimum', () => {
    expect(amountNote(stable(USDC, 'USDC', '412180044'), LIMITS)).toBe('Available 412.180044 USDC. Minimum 5 USDC.');
  });
});

describe('the chain and the token', () => {
  test('the largest swappable token wins, compared in whole units', () => {
    const tokens = [
      stable(USDC, 'USDC', '96400000'),
      { ...stable(DAI, 'DAI', '120000000000000000000'), decimals: 18 },
      stable(USDT, 'USDT', '3204118', false)
    ];
    expect(rebalanceToken(chain(tokens))?.symbol).toBe('DAI');
    expect(rebalanceToken(chain([stable(USDT, 'USDT', '3204118', false)]))).toBeNull();
  });

  test('resolveToken takes the requested stablecoin, else the largest swappable one', () => {
    const tokens = [stable(USDC, 'USDC', '1842316512'), stable(USDT, 'USDT', '3204118', false)];
    expect(resolveToken(chain(tokens), USDT.toUpperCase().replace('0X', '0x'))).toBe(USDT.toLowerCase());
    expect(resolveToken(chain(tokens), null)).toBe(USDC);
    expect(resolveToken(chain(tokens), `0x${'11'.repeat(20)}`)).toBe(USDC);
    expect(resolveToken(chain([stable(USDT, 'USDT', '3204118', false)]), null)).toBeNull();
  });

  test('sheetState names why the sheet cannot sell', () => {
    expect(sheetState(null, null, LIMITS)).toEqual({ kind: 'loading' });
    expect(sheetState(chain(), USDC, null)).toEqual({ kind: 'loading' });
    const down = sheetState(
      {
        chainId: 10,
        name: 'Optimism',
        explorerTxUrl: null,
        explorerAddressUrl: null,
        control: null,
        controlAbsent: false,
        rpc: null,
        status: 'unavailable',
        unavailable: true
      },
      null,
      LIMITS
    );
    expect(down).toEqual({
      kind: 'blocked',
      title: 'Could not read this chain',
      text: 'The Worker could not read Optimism now. The page tries again every 30 s.'
    });
    const noUniswap: ChainOk = { ...chain(), swap: { available: false, reason: 'no_uniswap' } };
    expect(sheetState(noUniswap, USDC, LIMITS)).toEqual({
      kind: 'blocked',
      title: 'Rebalance is not available',
      text: 'No Uniswap deployment. Top up the relayer by hand.'
    });
    expect(sheetState(chain(), null, LIMITS)).toEqual({
      kind: 'blocked',
      title: 'Nothing to sell',
      text: 'The relayer holds no stablecoin above the minimum of 5 USD on Base.'
    });
    const ready = sheetState(chain(), USDC, LIMITS);
    expect(ready.kind).toBe('ready');
  });

  test('tokenOptions lists every stablecoin and disables one under the minimum', () => {
    const tokens = [stable(USDC, 'USDC', '1842316512'), stable(USDT, 'USDT', '3204118', false)];
    expect(tokenOptions(chain(tokens), LIMITS)).toEqual([
      { token: USDC, label: 'USDC · 1,842.316512', disabled: false },
      { token: USDT.toLowerCase(), label: 'USDT · 3.204118 · under 5 USD', disabled: true }
    ]);
  });
});

describe('the quote', () => {
  test('a quote is usable only for the typed amount and before its time is over', () => {
    const q = quote();
    expect(quoteUsable(q, ok(412_180_044n), NOW)).toBe(true);
    expect(quoteUsable(q, ok(412_180_045n), NOW)).toBe(false);
    expect(quoteUsable(q, { ok: false, text: '' }, NOW)).toBe(false);
    expect(quoteUsable(q, ok(412_180_044n), 1_800_000_030_000)).toBe(false);
    expect(quoteUsable(null, ok(412_180_044n), NOW)).toBe(false);
  });

  test('the request sends the quoted amounts and no recipient: the output goes to the relayer', () => {
    expect(swapRequestOf(quote())).toEqual({
      chainId: 8453,
      token: USDC,
      amountIn: '412180044',
      minAmountOut: '119400000000000000'
    });
  });

  test('quotePanel: shown, updating, loading, error and empty', () => {
    const base = { loading: false, error: null, amount: ok(1n), editable: true, limits: LIMITS };
    expect(quotePanel({ ...base, quote: quote() })).toEqual({ mode: 'shown', text: '', updating: false });
    expect(quotePanel({ ...base, quote: quote(), loading: true })).toEqual({ mode: 'shown', text: '', updating: true });
    expect(quotePanel({ ...base, quote: null, loading: true })).toEqual({
      mode: 'loading',
      text: 'Getting a quote',
      updating: false
    });
    expect(quotePanel({ ...base, quote: null, amount: { ok: false, text: '' } })).toEqual({
      mode: 'empty',
      text: 'Enter an amount to get a quote.',
      updating: false
    });
    expect(quotePanel({ ...base, quote: null }).text).toBe('');
  });

  test('every quote error of errors.ts shows its sentence, with the limits', () => {
    const base = { quote: null, loading: false, amount: ok(1n), editable: true, limits: LIMITS };
    const text = (code: string, status = 400) =>
      quotePanel({ ...base, error: new ApiError({ kind: 'api', status, code }) }).text;
    expect(text('price_check_failed', 422)).toBe(
      'The pool pays less than the reference price by more than 3%. Try a smaller amount, or try again later.'
    );
    expect(text('amount_too_low')).toBe('The amount is under the minimum of 5 USD.');
    expect(text('insufficient_balance', 409)).toBe('The relayer does not hold this amount now. Lower the amount.');
    expect(text('swap_unavailable')).toBe('Rebalance is not available for this token on this chain.');
    expect(text('no_route')).toBe(
      'Uniswap has no pool for this token and the native coin. Top up the relayer by hand.'
    );
    expect(text('rpc_unavailable', 503)).toBe('The chain’s RPC did not answer. Try again in a minute.');
    expect(text('price_unavailable', 503)).toBe(
      'No price source answered, so the Worker cannot check the quote. Try again in a minute.'
    );
    expect(quotePanel({ ...base, error: new ApiError({ kind: 'network' }) }).text).toBe(
      'The Worker did not answer. Check your connection and try again.'
    );
    expect(quotePanel({ ...base, error: new ApiError({ kind: 'session', status: 401 }) }).text).toBe(SESSION_TEXT);
  });

  test('quoteRows formats each value of the quote card', () => {
    const rows = quoteRows(quote(), chain());
    expect(rows.pay).toBe('412.180044');
    expect(rows.receive).toBe('0.12');
    expect(rows.receiveUsd).toBe('≈ $409.50');
    expect(rows.minimum).toBe('0.1194');
    expect(rows.rate).toBe('1 ETH = 3,434.83 USDC');
    expect(rows.deviation).toBe(`${MINUS}0.65%`);
    expect(rows.deviationWorse).toBe(false);
    expect(rows.deviationTitle).toBe('Reference price gives 0.12078 ETH');
    expect(rows.poolFee).toBe('0.05%');
    expect(rows.gas).toEqual({ amount: '0.0000998', usd: '≈ $0.34' });
    expect(quoteRows(quote({ deviationBps: -101 }), chain()).deviationWorse).toBe(true);
    expect(quoteRows(quote({ gas: null }), chain()).gas).toBeNull();
  });

  test('the slippage rule names the limit', () => {
    expect(slippageText(LIMITS)).toBe('After 0.5% slippage');
  });

  test('effectView: the balance after is the output less the gas of the swap', () => {
    const before = effectView(chain(), null, 2_141_000_000_000_000n);
    expect(before).toEqual({
      symbol: 'ETH',
      balanceBefore: '0.002141',
      balanceAfter: null,
      leftBefore: '21',
      leftAfter: null
    });
    const after = effectView(chain(), quote(), 2_141_000_000_000_000n);
    expect(after.balanceAfter).toBe('0.12204');
    expect(after.leftAfter).toBe('1,220');
    const unknown = effectView({ ...chain(), gas: { ...chain().gas, costPerRelayWei: null } }, quote(), 1n);
    expect(unknown.leftBefore).toBe('Unknown');
    expect(unknown.leftAfter).toBe('Unknown');
  });

  test('countdown: seconds left, updating, expired, confirmed', () => {
    const q = quote();
    expect(countdown(q, NOW, 30, false, 'edit')).toEqual({
      text: 'Refreshes in 30 s',
      fraction: 1,
      expired: false,
      low: false
    });
    expect(countdown(q, NOW + 15_500, 30, false, 'edit')).toEqual({
      text: 'Refreshes in 15 s',
      fraction: 0.5,
      expired: false,
      low: false
    });
    expect(countdown(q, NOW + 20_000, 30, false, 'edit').low).toBe(true);
    expect(countdown(q, NOW + 31_000, 30, false, 'failed')).toEqual({
      text: 'Refreshes in 0 s',
      fraction: 0,
      expired: true,
      low: true
    });
    expect(countdown(q, NOW, 30, true, 'edit').text).toBe('Updating');
    expect(countdown(q, NOW, 30, false, 'running')).toEqual({
      text: 'Confirmed quote',
      fraction: 0,
      expired: false,
      low: false
    });
    expect(countdown(q, NOW, 30, false, 'done').text).toBe('Confirmed quote');
    expect(countdown(q, NOW, 30, false, 'session')).toEqual({ text: '', fraction: 0, expired: false, low: false });
    expect(countdown(null, NOW, 30, false, 'edit')).toEqual({ text: '', fraction: 0, expired: false, low: false });
  });
});

const REQUEST = { chainId: 8453, token: USDC, amountIn: '412180044', minAmountOut: '119400000000000000' };
const job = (n: number, state: Job['state']): Job => ({ id: hash(n), state, txHash: hash(n + 1000) });

function running(): FlowState {
  let flow = reduce(initialFlow(), { type: 'quote', steps: ['approve', 'swap'] });
  flow = reduce(flow, { type: 'confirm', request: REQUEST });
  return flow;
}

describe('the steps and the progress', () => {
  test('each machine state gives its step list', () => {
    const quoted = reduce(initialFlow(), { type: 'quote', steps: ['reset', 'approve', 'swap'] });
    expect(stepRows(quoted, 'USDT', 'ETH').map(row => [row.label, row.statusText, row.tone])).toEqual([
      ['Reset the USDT allowance', '', null],
      ['Approve USDT for Uniswap', '', null],
      ['Swap USDT for ETH', '', null]
    ]);

    let flow = running();
    expect(stepRows(flow, 'USDC', 'ETH').map(row => [row.statusText, row.tone])).toEqual([
      ['Sending', 'info'],
      ['', null]
    ]);
    flow = reduce(flow, { type: 'posted', step: 'approve', job: job(1, 'pending') });
    const pending = stepRows(flow, 'USDC', 'ETH');
    expect(pending[0]).toEqual({
      step: 'approve',
      label: 'Approve USDC for Uniswap',
      status: 'pending',
      live: true,
      statusText: 'Pending',
      tone: 'info',
      txHash: hash(1001)
    });
    // The session ended in the flow: the open step is not live, and its result is not known.
    const ended = stepRows(flow, 'USDC', 'ETH', 'session');
    expect(ended.map(row => [row.statusText, row.tone, row.live])).toEqual([
      ['Not known', 'neutral', false],
      ['', null, false]
    ]);
    expect(ended[0]?.txHash).toBe(hash(1001));
    expect(stepRows(running(), 'USDC', 'ETH', 'session')[0]?.statusText).toBe('Stopped');
    flow = reduce(flow, { type: 'status', job: job(1, 'succeeded') });
    flow = reduce(flow, { type: 'posted', step: 'swap', job: job(2, 'pending') });
    flow = reduce(flow, { type: 'status', job: job(2, 'reverted') });
    expect(stepRows(flow, 'USDC', 'ETH').map(row => [row.statusText, row.tone])).toEqual([
      ['Done', 'success'],
      ['Reverted', 'critical']
    ]);

    let expired = reduce(running(), { type: 'posted', step: 'approve', job: job(3, 'pending') });
    expired = reduce(expired, { type: 'status', job: job(3, 'expired') });
    expect(stepRows(expired, 'USDC', 'ETH')[0]?.statusText).toBe('Expired');

    const skipped = reduce(running(), { type: 'posted', step: 'swap', job: job(4, 'pending') });
    expect(stepRows(skipped, 'USDC', 'ETH').map(row => [row.statusText, row.tone])).toEqual([
      ['Not needed', 'neutral'],
      ['Pending', 'info']
    ]);

    const waiting = reduce(running(), { type: 'busy', id: hash(5) });
    expect(stepRows(waiting, 'USDC', 'ETH').map(row => row.statusText)).toEqual(['', '']);
  });

  test('a hash that is not a 32-byte hex value is not shown', () => {
    const flow = reduce(running(), {
      type: 'posted',
      step: 'approve',
      job: { id: hash(1), state: 'pending', txHash: '0x12' }
    });
    expect(stepRows(flow, 'USDC', 'ETH')[0]?.txHash).toBeNull();
  });

  test('progressText reads the active step, the busy wait and the read trouble', () => {
    expect(progressText(initialFlow(), 'USDC', 'ETH')).toBe('');
    let flow = running();
    expect(progressText(flow, 'USDC', 'ETH')).toBe('Approve USDC for Uniswap: sending.');
    flow = reduce(flow, { type: 'posted', step: 'approve', job: job(1, 'pending') });
    expect(progressText(flow, 'USDC', 'ETH')).toBe(
      'Approve USDC for Uniswap: waiting for the transaction to be mined.'
    );
    flow = reduce(flow, { type: 'poll_failed' });
    expect(progressText(flow, 'USDC', 'ETH')).toBe(
      `Approve USDC for Uniswap: waiting for the transaction to be mined. ${POLL_TROUBLE_TEXT}`
    );
    const waiting = reduce(running(), { type: 'busy', id: hash(5) });
    expect(progressText(waiting, 'USDC', 'ETH')).toBe(
      'An earlier transaction of this token is pending. The flow continues when it is final.'
    );
  });

  test('the poll waits 3 s, then longer after failed reads, up to 30 s', () => {
    expect([0, 1, 2, 3, 4, 10].map(pollDelay)).toEqual([3000, 6000, 12000, 24000, 30000, 30000]);
  });
});

describe('the result, the review, the footer and the flow bar', () => {
  test('resultView: done, reverted, expired, a failed request, session', () => {
    let done = reduce(running(), { type: 'posted', step: 'swap', job: job(2, 'pending') });
    done = reduce(done, { type: 'status', job: job(2, 'succeeded') });
    expect(resultView(done, 'done', chain(), LIMITS)).toEqual({
      tone: 'success',
      title: 'Rebalance done',
      text: 'The relayer received at least 0.1194 ETH.',
      txHash: hash(1002)
    });

    let reverted = reduce(running(), { type: 'posted', step: 'swap', job: job(3, 'pending') });
    reverted = reduce(reverted, { type: 'status', job: job(3, 'reverted') });
    expect(resultView(reverted, 'failed', chain(), LIMITS)).toEqual({
      tone: 'critical',
      title: 'Rebalance stopped',
      text: 'The transaction reverted. Nothing else was sent. Check the quote and try again.',
      txHash: hash(1003)
    });

    let expired = reduce(running(), { type: 'posted', step: 'swap', job: job(4, 'pending') });
    expired = reduce(expired, { type: 'status', job: job(4, 'expired') });
    expect(resultView(expired, 'failed', chain(), LIMITS)?.text).toBe(
      'The transaction expired before it was mined. Nothing else was sent. Check the quote and try again.'
    );

    const refused = reduce(running(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 503, code: 'relayer_unfunded' })
    });
    expect(resultView(refused, 'failed', chain(), LIMITS)).toEqual({
      tone: 'critical',
      title: 'Rebalance stopped',
      text: 'The relayer has too little gas to send this transaction. Top up the relayer by hand.',
      txHash: null
    });

    expect(resultView(running(), 'session', chain(), LIMITS)).toEqual({
      tone: 'warning',
      title: 'Session ended',
      text: SESSION_TEXT,
      txHash: null
    });
    expect(resultView(running(), 'running', chain(), LIMITS)).toBeNull();
  });

  test('editNotice shows quote_changed in the edit phase', () => {
    const changed = reduce(running(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 409, code: 'quote_changed' })
    });
    expect(editNotice(changed, 'edit', LIMITS)).toBe(
      'The price moved after the quote. Check the new quote, then confirm again.'
    );
    expect(editNotice(initialFlow(), 'edit', LIMITS)).toBe('');
  });

  test('reviewView gives the exact amounts and the count of transactions', () => {
    const quoted = reduce(initialFlow(), { type: 'quote', steps: ['approve', 'swap'] });
    expect(reviewView(quote(), true, chain(), quoted)).toEqual({
      pay: '412.180044 USDC',
      minimum: '0.1194 ETH',
      sends: 'This sends 2 transactions from the relayer.'
    });
    const one = reduce(initialFlow(), { type: 'quote', steps: ['swap'] });
    expect(reviewView(quote(), true, chain(), one)?.sends).toBe('This sends 1 transaction from the relayer.');
    expect(reviewView(quote(), false, chain(), one)).toBeNull();
    expect(reviewView(null, true, chain(), one)).toBeNull();
  });

  test('footerView keeps the old labels and guards', () => {
    const base = {
      needsQuote: false,
      usable: true,
      quote: quote(),
      quoteLoading: false,
      expired: false,
      amount: ok(412_180_044n),
      quoteFailed: false
    };
    expect(footerView({ ...base, phase: 'edit' })).toEqual({
      label: 'Rebalance',
      action: 'confirm',
      disabled: false,
      busy: false,
      reason: ''
    });
    expect(footerView({ ...base, phase: 'edit', quoteLoading: true }).label).toBe('Updating quote');
    expect(footerView({ ...base, phase: 'edit', needsQuote: true })).toMatchObject({
      disabled: true,
      reason: 'Wait for the new quote.'
    });
    expect(footerView({ ...base, phase: 'edit', usable: false, expired: true }).reason).toBe(
      'The quote expired. A new quote is on the way.'
    );
    expect(footerView({ ...base, phase: 'edit', usable: false, amount: { ok: false, text: 'x' } }).reason).toBe(
      'Enter a valid amount to get a quote.'
    );
    expect(footerView({ ...base, phase: 'edit', usable: false, quote: null }).reason).toBe('Wait for the quote.');
    expect(footerView({ ...base, phase: 'edit', usable: false, quote: null, quoteFailed: true }).reason).toBe(
      'There is no quote. Get a new quote to continue.'
    );
    expect(footerView({ ...base, phase: 'running' })).toEqual({
      label: 'Rebalancing',
      action: 'none',
      disabled: true,
      busy: true,
      reason: ''
    });
    expect(footerView({ ...base, phase: 'done' })).toMatchObject({ label: 'Done', action: 'close', disabled: false });
    expect(footerView({ ...base, phase: 'failed' })).toMatchObject({ label: 'Try again', disabled: false });
    expect(footerView({ ...base, phase: 'failed', usable: false })).toMatchObject({
      label: 'Try again',
      disabled: true
    });
    expect(footerView({ ...base, phase: 'session' })).toMatchObject({ label: 'Sign in again', action: 'sign-in' });
  });

  test('flowActive: a running flow, or a result that the operator did not see', () => {
    expect(flowActive(initialFlow(), false)).toBe(false);
    expect(flowActive(running(), true)).toBe(true);
    let done = reduce(running(), { type: 'posted', step: 'swap', job: job(2, 'pending') });
    done = reduce(done, { type: 'status', job: job(2, 'succeeded') });
    expect(flowActive(done, false)).toBe(true);
    expect(flowActive(done, true)).toBe(false);
  });

  test('flowBarView says what the flow does', () => {
    const pending = reduce(running(), { type: 'posted', step: 'approve', job: job(1, 'pending') });
    expect(flowBarView(pending, 'Base', 'USDC', 'ETH')).toEqual({
      tone: 'info',
      text: 'Rebalance on Base: approve USDC for Uniswap, pending'
    });
    const waiting = reduce(running(), { type: 'busy', id: hash(5) });
    expect(flowBarView(waiting, 'Base', 'USDC', 'ETH').text).toBe(
      'Rebalance on Base: waiting for an earlier transaction'
    );
    let done = reduce(running(), { type: 'posted', step: 'swap', job: job(2, 'pending') });
    done = reduce(done, { type: 'status', job: job(2, 'succeeded') });
    expect(flowBarView(done, 'Base', 'USDC', 'ETH')).toEqual({ tone: 'success', text: 'Rebalance on Base done' });
    const failed = reduce(running(), { type: 'error', error: new ApiError({ kind: 'network' }) });
    expect(flowBarView(failed, 'Base', 'USDC', 'ETH')).toEqual({
      tone: 'critical',
      text: 'Rebalance on Base stopped'
    });
  });
});
