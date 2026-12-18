// The state machine of the gas bridge: the order of the steps, the end states, and the guards that keep the money of
// the relayer safe (one bridge request for each confirm, no confirm after `quote_changed` before a new quote).
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { BridgeRequest, BridgeState, BridgeStatus, Job } from '../../../lib/api';
import { ApiError } from '../../../lib/errors';
import { activeStep, initialFlow, nextAction, reduce } from '../bridge-machine';
import type { BridgeFlow } from '../bridge-machine';

const DEPOSIT = `0x${'de'.repeat(20)}`;
const REQUEST: BridgeRequest = {
  fromChainId: 1,
  toChainId: 137,
  amountIn: '50000000000000000',
  minAmountOut: '780000000000000000000'
};

function job(state: Job['state'], id = 'job-1'): Job {
  return { id, state, txHash: `0x${'ab'.repeat(32)}` };
}

function status(state: BridgeStatus['state'], over: Partial<BridgeStatus> = {}): BridgeStatus {
  return { depositAddress: DEPOSIT, state, amountOut: null, destinationTxHash: null, ...over };
}

function confirmed(): BridgeFlow {
  return reduce(initialFlow(), { type: 'confirm', request: REQUEST });
}

function posted(jobState: Job['state'] = 'pending'): BridgeFlow {
  return reduce(confirmed(), {
    type: 'posted',
    result: { depositAddress: DEPOSIT, minAmountOut: REQUEST.minAmountOut, job: job(jobState) }
  });
}

function delivering(): BridgeFlow {
  return reduce(posted(), { type: 'transfer', job: job('succeeded') });
}

describe('the steps', () => {
  test('a confirm sends the bridge request once', () => {
    const flow = confirmed();
    expect(flow).toMatchObject({ phase: 'running', request: REQUEST, transfer: { status: 'sending' } });
    expect(nextAction(flow)).toEqual({ type: 'post' });
    expect(activeStep(flow)).toBe('transfer');
    // A second confirm while the flow runs changes nothing.
    expect(reduce(flow, { type: 'confirm', request: REQUEST })).toBe(flow);
  });

  test('the answer gives the deposit address; the page then reads the transfer on the source chain', () => {
    const flow = posted();
    expect(flow).toMatchObject({
      depositAddress: DEPOSIT,
      minAmountOut: REQUEST.minAmountOut,
      transfer: { status: 'pending', jobId: 'job-1' }
    });
    expect(nextAction(flow)).toEqual({ type: 'poll-transfer', chainId: 1, id: 'job-1' });
    // A second answer is not used.
    expect(
      reduce(flow, { type: 'posted', result: { depositAddress: DEPOSIT, minAmountOut: '1', job: job('pending') } })
    ).toBe(flow);
  });

  test('a mined transfer starts the delivery; the page then reads NEAR Intents', () => {
    const flow = delivering();
    expect(flow).toMatchObject({ phase: 'running', transfer: { status: 'done' }, delivery: { status: 'waiting' } });
    expect(nextAction(flow)).toEqual({ type: 'poll-delivery', depositAddress: DEPOSIT });
    expect(activeStep(flow)).toBe('delivery');
    // A transfer that the Sender mined at once skips the transfer read.
    expect(nextAction(posted('succeeded'))).toEqual({ type: 'poll-delivery', depositAddress: DEPOSIT });
  });

  test('the answer of another job or another deposit address is not used', () => {
    const flow = posted();
    expect(reduce(flow, { type: 'transfer', job: job('succeeded', 'job-2') })).toBe(flow);
    const live = delivering();
    const other = status('delivered', { depositAddress: `0x${'11'.repeat(20)}` });
    expect(reduce(live, { type: 'delivery', status: other })).toBe(live);
    // The address compares with no case.
    const upper = status('processing', { depositAddress: DEPOSIT.toUpperCase().replace('0X', '0x') });
    expect(reduce(live, { type: 'delivery', status: upper }).delivery.status).toBe('processing');
  });

  test('delivered: the flow is done, with the amount and the hash that NEAR Intents reports', () => {
    const hash = `0x${'cd'.repeat(32)}`;
    let flow = reduce(delivering(), {
      type: 'delivery',
      status: status('processing', { amountOut: '781000000000000000000' })
    });
    expect(flow).toMatchObject({
      phase: 'running',
      delivery: { status: 'processing', amountOut: '781000000000000000000' }
    });
    flow = reduce(flow, { type: 'delivery', status: status('delivered', { destinationTxHash: hash }) });
    expect(flow).toMatchObject({
      phase: 'done',
      delivery: { status: 'done', amountOut: '781000000000000000000', txHash: hash }
    });
    expect(nextAction(flow)).toBeNull();
    expect(activeStep(flow)).toBeNull();
  });
});

describe('the end states', () => {
  test.each<[Job['state']]>([['reverted'], ['expired']])('a %s transfer stops the flow', state => {
    const flow = reduce(posted(), { type: 'transfer', job: job(state) });
    expect(flow).toMatchObject({ phase: 'failed', transfer: { status: 'failed' }, failedJob: { state } });
    expect(nextAction(flow)).toBeNull();
  });

  test.each<[BridgeState]>([['refunded'], ['failed']])('%s is an end state of the delivery', state => {
    const flow = reduce(delivering(), { type: 'delivery', status: status(state) });
    expect(flow).toMatchObject({ phase: 'failed', delivery: { status: state } });
    expect(nextAction(flow)).toBeNull();
  });

  test('unknown keeps the last state and reads again', () => {
    const processing = reduce(delivering(), { type: 'delivery', status: status('processing') });
    const flow = reduce(processing, { type: 'delivery', status: status('unknown') });
    expect(flow).toMatchObject({ phase: 'running', delivery: { status: 'processing', unknown: true } });
    expect(nextAction(flow)).toEqual({ type: 'poll-delivery', depositAddress: DEPOSIT });
    // The next known state clears the flag.
    expect(reduce(flow, { type: 'delivery', status: status('processing') }).delivery.unknown).toBe(false);
  });

  test('a failed read marks the trouble and keeps the flow; the next answer clears it', () => {
    const flow = reduce(posted(), { type: 'poll_failed' });
    expect(flow).toMatchObject({ phase: 'running', pollTrouble: true });
    expect(nextAction(flow)).toEqual({ type: 'poll-transfer', chainId: 1, id: 'job-1' });
    expect(reduce(flow, { type: 'transfer', job: job('pending') }).pollTrouble).toBe(false);
  });
});

describe('a failed bridge request', () => {
  test('an error of the Worker stops the flow; the Sender did not get the transfer', () => {
    const error = new ApiError({ kind: 'api', status: 409, code: 'no_liquidity' });
    const flow = reduce(confirmed(), { type: 'error', error });
    expect(flow).toMatchObject({ phase: 'failed', error, outcomeUnknown: false, transfer: { status: 'todo' } });
    expect(nextAction(flow)).toBeNull();
  });

  test('no readable answer: the page cannot tell if the transfer was sent', () => {
    const flow = reduce(confirmed(), { type: 'error', error: new ApiError({ kind: 'network' }) });
    expect(flow).toMatchObject({ phase: 'failed', outcomeUnknown: true });
    expect(reduce(confirmed(), { type: 'error', error: new Error('boom') }).outcomeUnknown).toBe(true);
  });

  test('quote_changed goes back to the edit, and no confirm runs before a new quote', () => {
    const error = new ApiError({ kind: 'api', status: 409, code: 'quote_changed' });
    const flow = reduce(confirmed(), { type: 'error', error });
    expect(flow).toMatchObject({ phase: 'edit', needsQuote: true, error });
    expect(reduce(flow, { type: 'confirm', request: REQUEST })).toBe(flow);
    const fresh = reduce(flow, { type: 'quote' });
    expect(fresh.needsQuote).toBe(false);
    expect(reduce(fresh, { type: 'confirm', request: REQUEST }).phase).toBe('running');
  });

  test('a session error ends the flow in every phase that can send', () => {
    const session = new ApiError({ kind: 'session' });
    expect(reduce(confirmed(), { type: 'error', error: session }).phase).toBe('session');
    expect(reduce(initialFlow(), { type: 'error', error: session }).phase).toBe('session');
    expect(reduce(delivering(), { type: 'error', error: session }).phase).toBe('session');
  });

  test('a failed flow can start again; a running flow cannot restart', () => {
    const failed = reduce(confirmed(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 409, code: 'busy' })
    });
    expect(reduce(failed, { type: 'confirm', request: REQUEST }).phase).toBe('running');
    expect(reduce(failed, { type: 'restart' })).toEqual(initialFlow());
    const running = posted();
    expect(reduce(running, { type: 'restart' })).toBe(running);
  });
});
