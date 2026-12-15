// The state machine of one rebalance flow. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { Job, JobState, SwapRequest } from '../api';
import { ApiError } from '../errors';
import { activeStep, initialFlow, nextAction, reduce } from '../rebalance-machine';
import type { FlowState, Step } from '../rebalance-machine';

const REQUEST: SwapRequest = {
  chainId: 8453,
  token: `0x${'83'.repeat(20)}`,
  amountIn: '412180044',
  minAmountOut: '120110000000000000'
};
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const job = (n: number, state: JobState): Job => ({ id: id(n), state, txHash: id(n + 1000) });

const statuses = (state: FlowState) => state.steps.map(entry => `${entry.step}:${entry.status}`);

function confirmed(steps: Step[] = ['approve', 'swap']): FlowState {
  let state = reduce(initialFlow(), { type: 'quote', steps });
  state = reduce(state, { type: 'confirm', request: REQUEST });
  return state;
}

describe('rebalance machine', () => {
  test('a quote sets the steps; the confirm sends the first one', () => {
    const quoted = reduce(initialFlow(), { type: 'quote', steps: ['approve', 'swap'] });
    expect(statuses(quoted)).toEqual(['approve:todo', 'swap:todo']);
    expect(nextAction(quoted)).toBeNull();
    const state = reduce(quoted, { type: 'confirm', request: REQUEST });
    expect(state.phase).toBe('running');
    expect(state.request).toEqual(REQUEST);
    expect(statuses(state)).toEqual(['approve:sending', 'swap:todo']);
    expect(nextAction(state)).toEqual({ type: 'post' });
    expect(activeStep(state)?.step).toBe('approve');
  });

  test('approve then swap: each mined job sends the same request again, the mined swap ends the flow', () => {
    let state = confirmed();
    state = reduce(state, { type: 'posted', step: 'approve', job: job(1, 'pending') });
    expect(statuses(state)).toEqual(['approve:pending', 'swap:todo']);
    expect(nextAction(state)).toEqual({ type: 'poll', id: id(1) });

    state = reduce(state, { type: 'status', job: job(1, 'pending') });
    expect(nextAction(state)).toEqual({ type: 'poll', id: id(1) });

    state = reduce(state, { type: 'status', job: job(1, 'succeeded') });
    expect(statuses(state)).toEqual(['approve:done', 'swap:sending']);
    expect(nextAction(state)).toEqual({ type: 'post' });

    state = reduce(state, { type: 'posted', step: 'swap', job: job(2, 'pending') });
    state = reduce(state, { type: 'status', job: job(2, 'succeeded') });
    expect(state.phase).toBe('done');
    expect(state.finalJob).toEqual(job(2, 'succeeded'));
    expect(nextAction(state)).toBeNull();
  });

  test('the Worker skips a step that is not needed', () => {
    let state = confirmed(['reset', 'approve', 'swap']);
    state = reduce(state, { type: 'posted', step: 'swap', job: job(3, 'pending') });
    expect(statuses(state)).toEqual(['reset:skipped', 'approve:skipped', 'swap:pending']);
  });

  test('the Worker adds a step that the quote did not name', () => {
    let state = confirmed(['swap']);
    state = reduce(state, { type: 'posted', step: 'approve', job: job(4, 'pending') });
    expect(statuses(state)).toEqual(['approve:pending', 'swap:todo']);
  });

  test('a reverted or expired job stops the flow with that job', () => {
    const finals: JobState[] = ['reverted', 'expired'];
    for (const final of finals) {
      let state = confirmed();
      state = reduce(state, { type: 'posted', step: 'approve', job: job(5, 'pending') });
      state = reduce(state, { type: 'status', job: job(5, final) });
      expect(state.phase).toBe('failed');
      expect(state.failedJob).toEqual(job(5, final));
      expect(statuses(state)).toEqual(['approve:failed', 'swap:todo']);
      expect(nextAction(state)).toBeNull();
    }
  });

  test('busy: the flow follows the pending job, then sends the request again', () => {
    let state = confirmed();
    state = reduce(state, { type: 'busy', id: id(6) });
    expect(nextAction(state)).toEqual({ type: 'poll', id: id(6) });
    expect(statuses(state)).toEqual(['approve:todo', 'swap:todo']);
    state = reduce(state, { type: 'status', job: job(6, 'pending') });
    expect(state.waitingFor?.txHash).toBe(id(1006));
    state = reduce(state, { type: 'status', job: job(6, 'succeeded') });
    expect(state.waitingFor).toBeNull();
    expect(nextAction(state)).toEqual({ type: 'post' });
  });

  test('quote_changed returns to edit, keeps the finished steps and asks for a new quote first', () => {
    let state = confirmed();
    state = reduce(state, { type: 'posted', step: 'approve', job: job(7, 'succeeded') });
    expect(statuses(state)).toEqual(['approve:done', 'swap:sending']);
    state = reduce(state, { type: 'error', error: new ApiError({ kind: 'api', status: 409, code: 'quote_changed' }) });
    expect(state.phase).toBe('edit');
    expect(state.needsQuote).toBe(true);
    expect(statuses(state)).toEqual(['approve:done', 'swap:todo']);
    // No confirm before the new quote.
    expect(reduce(state, { type: 'confirm', request: REQUEST }).phase).toBe('edit');
    state = reduce(state, { type: 'quote', steps: ['swap'] });
    expect(statuses(state)).toEqual(['approve:done', 'swap:todo']);
    expect(state.error?.code).toBe('quote_changed');
    state = reduce(state, { type: 'confirm', request: REQUEST });
    expect(state.phase).toBe('running');
    expect(state.error).toBeNull();
    expect(statuses(state)).toEqual(['approve:done', 'swap:sending']);
  });

  test('a session error ends the flow; another error fails it and allows a new confirm', () => {
    const session = reduce(confirmed(), { type: 'error', error: new ApiError({ kind: 'session', status: 401 }) });
    expect(session.phase).toBe('session');
    expect(nextAction(session)).toBeNull();

    let state = reduce(confirmed(), {
      type: 'error',
      error: new ApiError({ kind: 'api', status: 503, code: 'rpc_unavailable' })
    });
    expect(state.phase).toBe('failed');
    expect(statuses(state)).toEqual(['approve:todo', 'swap:todo']);
    state = reduce(state, { type: 'confirm', request: REQUEST });
    expect(state.phase).toBe('running');
  });

  test('a failed status read keeps the flow running and marks the trouble until the next answer', () => {
    let state = confirmed();
    state = reduce(state, { type: 'posted', step: 'approve', job: job(8, 'pending') });
    state = reduce(state, { type: 'poll_failed' });
    expect(state.phase).toBe('running');
    expect(state.pollTrouble).toBe(true);
    expect(nextAction(state)).toEqual({ type: 'poll', id: id(8) });
    state = reduce(state, { type: 'status', job: job(8, 'pending') });
    expect(state.pollTrouble).toBe(false);
  });

  test('events that do not fit the phase change nothing', () => {
    const idle = initialFlow();
    expect(reduce(idle, { type: 'posted', step: 'swap', job: job(9, 'pending') })).toBe(idle);
    expect(reduce(idle, { type: 'status', job: job(9, 'succeeded') })).toBe(idle);
    const running = confirmed();
    expect(reduce(running, { type: 'quote', steps: ['swap'] })).toBe(running);
    expect(reduce(running, { type: 'confirm', request: REQUEST })).toBe(running);
    expect(reduce(running, { type: 'restart' })).toBe(running);
    // A status of an unknown job is ignored.
    expect(reduce(running, { type: 'status', job: job(99, 'succeeded') })).toBe(running);
  });
});
