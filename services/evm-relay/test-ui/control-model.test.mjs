// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONTROL_HOLD_MS,
  changeText,
  deployText,
  lastPauseText,
  mergeControl,
  outcomeUnknown,
  pausedText,
  scopeText,
  sourceText,
  targetsLine,
  writeErrorText,
  writeWithTimeout
} from '../admin-ui/admin/control-model.js';
import { ApiError, SESSION_TEXT } from '../admin-ui/admin/errors.js';

const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const C = `0x${'c3'.repeat(20)}`;
const D = `0x${'d4'.repeat(20)}`;
const E = `0x${'e5'.repeat(20)}`;
const OLD = `0x${'0d'.repeat(20)}`;
const NOW = 1_800_000_000_000;

/** @returns {import('../admin-ui/admin/control-model.js').ChainControl} */
function control(overrides = {}) {
  return {
    paused: false,
    pausedChange: null,
    targets: { source: 'deploy', rules: false, list: [{ address: A, label: null }], deploy: [A], change: null },
    ...overrides
  };
}

const entry = (/** @type {string} */ address) => ({ address, label: null });

test('targetsLine of a list chain: the count and "set here"', () => {
  assert.deepEqual(targetsLine(control().targets), { text: '1 contract allowed', setHere: false });
  const many = { source: 'dashboard', rules: false, list: [entry(A), entry(B), entry(C)], deploy: [A], change: null };
  assert.deepEqual(targetsLine(many), { text: '3 contracts allowed', setHere: true });
  const none = { source: 'deploy', rules: false, list: [], deploy: [], change: null };
  assert.deepEqual(targetsLine(none), { text: 'No call is relayed', setHere: false });
});

test('targetsLine of a rules chain: the part of the deploy contracts, and no rule', () => {
  const deploy = [A, B, C, D, E];
  const fromDeploy = { source: 'deploy', rules: true, list: deploy.map(entry), deploy, change: null };
  assert.deepEqual(targetsLine(fromDeploy), { text: '5 contracts allowed', setHere: false });
  // A stored address that no rule names now does not count.
  const set = { ...fromDeploy, source: 'dashboard', list: [entry(A), entry(C), entry(E), entry(OLD)] };
  assert.deepEqual(targetsLine(set), { text: '3 of 5 contracts allowed', setHere: true });
  const noRule = { source: 'deploy', rules: true, list: [], deploy: [], change: null };
  assert.deepEqual(targetsLine(noRule), { text: 'No call is relayed', setHere: false });
  for (const targets of [fromDeploy, set, noRule]) assert.doesNotMatch(targetsLine(targets).text, /any/i);
});

test('scopeText says what the list does on the chain', () => {
  const rules = { source: 'deploy', rules: true, list: [entry(A)], deploy: [A], change: null };
  assert.equal(
    scopeText(rules),
    'A call must match a call rule of the deploy config and go to one of these contracts.'
  );
  assert.equal(scopeText(control().targets), 'This list takes the place of the allowed targets of the deploy config.');
  assert.match(scopeText({ ...rules, list: [], deploy: [] }), /no call rule for this chain, so no call is relayed/);
});

test('the texts name the operator and the time', () => {
  const change = { operator: 'ops@miden.team', at: NOW - 4 * 60_000 };
  assert.equal(changeText(change, NOW), 'ops@miden.team, 4 min ago');
  const paused = control({ paused: true, pausedChange: change });
  assert.equal(pausedText(paused, NOW), 'paused by ops@miden.team, 4 min ago');
  assert.equal(pausedText(control({ paused: true }), NOW), 'paused');
  assert.equal(lastPauseText(paused, NOW), 'Paused by ops@miden.team, 4 min ago.');
  assert.equal(lastPauseText(control({ pausedChange: change }), NOW), 'Resumed by ops@miden.team, 4 min ago.');
  assert.match(lastPauseText(control(), NOW), /No operator changed/);

  const set = { source: 'dashboard', rules: false, list: [entry(A)], deploy: [], change };
  assert.equal(sourceText(set, NOW), 'Set here by ops@miden.team, 4 min ago.');
  assert.equal(sourceText(control().targets, NOW), 'From the deploy config.');
  assert.equal(deployText(control().targets), 'The deploy config allows 1 contract.');
  assert.equal(deployText(set), 'The deploy config allows no contract.');
  const rules = { ...set, rules: true, deploy: [A] };
  assert.match(deployText(rules), /allows every contract of the call rules again and removes the labels/);
  assert.match(deployText({ ...rules, deploy: [] }), /No call is relayed after it/);
});

test('mergeControl keeps the answer of a write over an older overview, for a short time only', () => {
  const old = control({ pausedChange: { operator: 'a@miden.team', at: NOW - 60_000 } });
  const mine = control({ paused: true, pausedChange: { operator: 'ops@miden.team', at: NOW - 1000 } });
  const written = { control: mine, receivedAt: NOW - 1000 };
  assert.equal(mergeControl(old, written, NOW).paused, true);
  assert.equal(mergeControl(old, written, NOW - 1000 + CONTROL_HOLD_MS + 1), old);
  assert.equal(mergeControl(old, null, NOW), old);
  assert.equal(mergeControl(null, written, NOW), mine);

  // A later change of another operator wins, part by part.
  const later = control({ paused: false, pausedChange: { operator: 'b@miden.team', at: NOW } });
  const merged = mergeControl(later, written, NOW);
  assert.equal(merged?.paused, false);
  assert.equal(merged?.pausedChange?.operator, 'b@miden.team');
  const ownList = [{ address: A, label: 'x' }];
  const ownTargets = { source: 'dashboard', rules: true, list: ownList, deploy: [A], change: mine.pausedChange };
  const both = mergeControl(later, { control: { ...mine, targets: ownTargets }, receivedAt: NOW }, NOW);
  assert.equal(both?.targets.source, 'dashboard');
});

test('a write with no answer says that the outcome is not known', async () => {
  const network = new ApiError({ kind: 'network' });
  assert.match(writeErrorText(network), /cannot tell if the change was saved/);
  assert.equal(outcomeUnknown(network), true);
  assert.equal(outcomeUnknown(new ApiError({ kind: 'shape', status: 200 })), true);
  const refused = new ApiError({ kind: 'api', status: 400, code: 'invalid_request', message: 'targets[0].address' });
  assert.match(writeErrorText(refused), /refused the request: targets\[0\]\.address/);
  assert.equal(outcomeUnknown(refused), false);
  assert.equal(writeErrorText(new ApiError({ kind: 'session', status: 401 })), SESSION_TEXT);
  assert.match(writeErrorText(new ApiError({ kind: 'api', status: 400, code: 'unsupported_chain' })), /does not serve/);
  assert.match(writeErrorText(new ApiError({ kind: 'api', status: 503, code: 'service_unavailable' })), /minute/);

  await assert.rejects(
    writeWithTimeout(
      signal =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      10
    ),
    error => error instanceof ApiError && error.kind === 'network'
  );
  assert.equal(await writeWithTimeout(async () => 7, 10), 7);
});
