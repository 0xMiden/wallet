// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ApiError } from '../admin-ui/admin/errors.js';
import { activeStep, initialFlow, nextAction, reduce } from '../admin-ui/admin/rebalance-machine.js';

const REQUEST = {
  chainId: 8453,
  token: `0x${'83'.repeat(20)}`,
  amountIn: '412180044',
  minAmountOut: '120110000000000000'
};
const id = (/** @type {number} */ n) => `0x${n.toString(16).padStart(64, '0')}`;
const job = (/** @type {number} */ n, /** @type {string} */ state) => ({ id: id(n), state, txHash: id(n + 1000) });

/** @param {import('../admin-ui/admin/rebalance-machine.js').FlowState} state */
const statuses = state => state.steps.map(entry => `${entry.step}:${entry.status}`);

function confirmed(steps = ['approve', 'swap']) {
  let state = reduce(initialFlow(), { type: 'quote', steps });
  state = reduce(state, { type: 'confirm', request: REQUEST });
  return state;
}

test('a quote sets the steps; the confirm sends the first one', () => {
  const quoted = reduce(initialFlow(), { type: 'quote', steps: ['approve', 'swap'] });
  assert.deepEqual(statuses(quoted), ['approve:todo', 'swap:todo']);
  assert.equal(nextAction(quoted), null);
  const state = reduce(quoted, { type: 'confirm', request: REQUEST });
  assert.equal(state.phase, 'running');
  assert.deepEqual(state.request, REQUEST);
  assert.deepEqual(statuses(state), ['approve:sending', 'swap:todo']);
  assert.deepEqual(nextAction(state), { type: 'post' });
  assert.equal(activeStep(state)?.step, 'approve');
});

test('approve then swap: each mined job sends the same request again, the mined swap ends the flow', () => {
  let state = confirmed();
  state = reduce(state, { type: 'posted', step: 'approve', job: job(1, 'pending') });
  assert.deepEqual(statuses(state), ['approve:pending', 'swap:todo']);
  assert.deepEqual(nextAction(state), { type: 'poll', id: id(1) });

  state = reduce(state, { type: 'status', job: job(1, 'pending') });
  assert.deepEqual(nextAction(state), { type: 'poll', id: id(1) });

  state = reduce(state, { type: 'status', job: job(1, 'succeeded') });
  assert.deepEqual(statuses(state), ['approve:done', 'swap:sending']);
  assert.deepEqual(nextAction(state), { type: 'post' });

  state = reduce(state, { type: 'posted', step: 'swap', job: job(2, 'pending') });
  state = reduce(state, { type: 'status', job: job(2, 'succeeded') });
  assert.equal(state.phase, 'done');
  assert.deepEqual(state.finalJob, job(2, 'succeeded'));
  assert.equal(nextAction(state), null);
});

test('the Worker skips a step that is not needed', () => {
  let state = confirmed(['reset', 'approve', 'swap']);
  state = reduce(state, { type: 'posted', step: 'swap', job: job(3, 'pending') });
  assert.deepEqual(statuses(state), ['reset:skipped', 'approve:skipped', 'swap:pending']);
});

test('the Worker adds a step that the quote did not name', () => {
  let state = confirmed(['swap']);
  state = reduce(state, { type: 'posted', step: 'approve', job: job(4, 'pending') });
  assert.deepEqual(statuses(state), ['approve:pending', 'swap:todo']);
});

test('a reverted or expired job stops the flow with that job', () => {
  for (const final of ['reverted', 'expired']) {
    let state = confirmed();
    state = reduce(state, { type: 'posted', step: 'approve', job: job(5, 'pending') });
    state = reduce(state, { type: 'status', job: job(5, final) });
    assert.equal(state.phase, 'failed');
    assert.deepEqual(state.failedJob, job(5, final));
    assert.deepEqual(statuses(state), ['approve:failed', 'swap:todo']);
    assert.equal(nextAction(state), null);
  }
});

test('busy: the flow follows the pending job, then sends the request again', () => {
  let state = confirmed();
  state = reduce(state, { type: 'busy', id: id(6) });
  assert.deepEqual(nextAction(state), { type: 'poll', id: id(6) });
  assert.deepEqual(statuses(state), ['approve:todo', 'swap:todo']);
  state = reduce(state, { type: 'status', job: job(6, 'pending') });
  assert.equal(state.waitingFor?.txHash, id(1006));
  state = reduce(state, { type: 'status', job: job(6, 'succeeded') });
  assert.equal(state.waitingFor, null);
  assert.deepEqual(nextAction(state), { type: 'post' });
});

test('quote_changed returns to edit, keeps the finished steps and asks for a new quote first', () => {
  let state = confirmed();
  state = reduce(state, { type: 'posted', step: 'approve', job: job(7, 'succeeded') });
  assert.deepEqual(statuses(state), ['approve:done', 'swap:sending']);
  state = reduce(state, { type: 'error', error: new ApiError({ kind: 'api', status: 409, code: 'quote_changed' }) });
  assert.equal(state.phase, 'edit');
  assert.equal(state.needsQuote, true);
  assert.deepEqual(statuses(state), ['approve:done', 'swap:todo']);
  // No confirm before the new quote.
  assert.equal(reduce(state, { type: 'confirm', request: REQUEST }).phase, 'edit');
  state = reduce(state, { type: 'quote', steps: ['swap'] });
  assert.deepEqual(statuses(state), ['approve:done', 'swap:todo']);
  assert.equal(state.error?.code, 'quote_changed');
  state = reduce(state, { type: 'confirm', request: REQUEST });
  assert.equal(state.phase, 'running');
  assert.equal(state.error, null);
  assert.deepEqual(statuses(state), ['approve:done', 'swap:sending']);
});

test('a session error ends the flow; another error fails it and allows a new confirm', () => {
  const session = reduce(confirmed(), { type: 'error', error: new ApiError({ kind: 'session', status: 401 }) });
  assert.equal(session.phase, 'session');
  assert.equal(nextAction(session), null);

  let state = reduce(confirmed(), {
    type: 'error',
    error: new ApiError({ kind: 'api', status: 503, code: 'rpc_unavailable' })
  });
  assert.equal(state.phase, 'failed');
  assert.deepEqual(statuses(state), ['approve:todo', 'swap:todo']);
  state = reduce(state, { type: 'confirm', request: REQUEST });
  assert.equal(state.phase, 'running');
});

test('a failed status read keeps the flow running and marks the trouble until the next answer', () => {
  let state = confirmed();
  state = reduce(state, { type: 'posted', step: 'approve', job: job(8, 'pending') });
  state = reduce(state, { type: 'poll_failed' });
  assert.equal(state.phase, 'running');
  assert.equal(state.pollTrouble, true);
  assert.deepEqual(nextAction(state), { type: 'poll', id: id(8) });
  state = reduce(state, { type: 'status', job: job(8, 'pending') });
  assert.equal(state.pollTrouble, false);
});

test('events that do not fit the phase change nothing', () => {
  const idle = initialFlow();
  assert.equal(reduce(idle, { type: 'posted', step: 'swap', job: job(9, 'pending') }), idle);
  assert.equal(reduce(idle, { type: 'status', job: job(9, 'succeeded') }), idle);
  const running = confirmed();
  assert.equal(reduce(running, { type: 'quote', steps: ['swap'] }), running);
  assert.equal(reduce(running, { type: 'confirm', request: REQUEST }), running);
  assert.equal(reduce(running, { type: 'restart' }), running);
  // A status of an unknown job is ignored.
  assert.equal(reduce(running, { type: 'status', job: job(99, 'succeeded') }), running);
});
