// The words and the rules of the run-time controls of a chain. Run: yarn admin:test (in services/evm-relay).
// The mergeControl case imports mergeControl through control-model.ts: no other unit test of it exists in admin-app.
import { describe, expect, test } from '@jest/globals';

import type { ChainControl, TargetEntry, TargetsView } from '../api';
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
} from '../control-model';
import { ApiError, SESSION_TEXT } from '../errors';

const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const C = `0x${'c3'.repeat(20)}`;
const D = `0x${'d4'.repeat(20)}`;
const E = `0x${'e5'.repeat(20)}`;
const OLD = `0x${'0d'.repeat(20)}`;
const NOW = 1_800_000_000_000;

function control(overrides: Partial<ChainControl> = {}): ChainControl {
  return {
    paused: false,
    pausedChange: null,
    targets: { source: 'deploy', rules: false, list: [{ address: A, label: null }], deploy: [A], change: null },
    ...overrides
  };
}

const entry = (address: string): TargetEntry => ({ address, label: null });

describe('control-model', () => {
  test('targetsLine of a list chain: the count and "set here"', () => {
    expect(targetsLine(control().targets)).toEqual({ text: '1 contract allowed', setHere: false });
    const many: TargetsView = {
      source: 'dashboard',
      rules: false,
      list: [entry(A), entry(B), entry(C)],
      deploy: [A],
      change: null
    };
    expect(targetsLine(many)).toEqual({ text: '3 contracts allowed', setHere: true });
    const none: TargetsView = { source: 'deploy', rules: false, list: [], deploy: [], change: null };
    expect(targetsLine(none)).toEqual({ text: 'No call is relayed', setHere: false });
  });

  test('targetsLine of a rules chain: the part of the deploy contracts, and no rule', () => {
    const deploy = [A, B, C, D, E];
    const fromDeploy: TargetsView = { source: 'deploy', rules: true, list: deploy.map(entry), deploy, change: null };
    expect(targetsLine(fromDeploy)).toEqual({ text: '5 contracts allowed', setHere: false });
    // A stored address that no rule names now does not count.
    const set: TargetsView = {
      ...fromDeploy,
      source: 'dashboard',
      list: [entry(A), entry(C), entry(E), entry(OLD)]
    };
    expect(targetsLine(set)).toEqual({ text: '3 of 5 contracts allowed', setHere: true });
    const noRule: TargetsView = { source: 'deploy', rules: true, list: [], deploy: [], change: null };
    expect(targetsLine(noRule)).toEqual({ text: 'No call is relayed', setHere: false });
    for (const targets of [fromDeploy, set, noRule]) expect(targetsLine(targets).text).not.toMatch(/any/i);
  });

  test('scopeText says what the list does on the chain', () => {
    const rules: TargetsView = { source: 'deploy', rules: true, list: [entry(A)], deploy: [A], change: null };
    expect(scopeText(rules)).toBe(
      'A call must match a call rule of the deploy config and go to one of these contracts.'
    );
    expect(scopeText(control().targets)).toBe('This list takes the place of the allowed targets of the deploy config.');
    expect(scopeText({ ...rules, list: [], deploy: [] })).toMatch(/no call rule for this chain, so no call is relayed/);
  });

  test('the texts name the operator and the time', () => {
    const change = { operator: 'ops@miden.team', at: NOW - 4 * 60_000 };
    expect(changeText(change, NOW)).toBe('ops@miden.team, 4 min ago');
    const paused = control({ paused: true, pausedChange: change });
    expect(pausedText(paused, NOW)).toBe('paused by ops@miden.team, 4 min ago');
    expect(pausedText(control({ paused: true }), NOW)).toBe('paused');
    expect(lastPauseText(paused, NOW)).toBe('Paused by ops@miden.team, 4 min ago.');
    expect(lastPauseText(control({ pausedChange: change }), NOW)).toBe('Resumed by ops@miden.team, 4 min ago.');
    expect(lastPauseText(control(), NOW)).toMatch(/No operator changed/);

    const set: TargetsView = { source: 'dashboard', rules: false, list: [entry(A)], deploy: [], change };
    expect(sourceText(set, NOW)).toBe('Set here by ops@miden.team, 4 min ago.');
    expect(sourceText(control().targets, NOW)).toBe('From the deploy config.');
    expect(deployText(control().targets)).toBe('The deploy config allows 1 contract.');
    expect(deployText(set)).toBe('The deploy config allows no contract.');
    const rules: TargetsView = { ...set, rules: true, deploy: [A] };
    expect(deployText(rules)).toMatch(/allows every contract of the call rules again and removes the labels/);
    expect(deployText({ ...rules, deploy: [] })).toMatch(/No call is relayed after it/);
  });

  test('mergeControl keeps the answer of a write over an older overview, for a short time only', () => {
    const old = control({ pausedChange: { operator: 'a@miden.team', at: NOW - 60_000 } });
    const mine = control({ paused: true, pausedChange: { operator: 'ops@miden.team', at: NOW - 1000 } });
    const written = { control: mine, receivedAt: NOW - 1000 };
    expect(mergeControl(old, written, NOW)?.paused).toBe(true);
    expect(mergeControl(old, written, NOW - 1000 + CONTROL_HOLD_MS + 1)).toBe(old);
    expect(mergeControl(old, null, NOW)).toBe(old);
    expect(mergeControl(null, written, NOW)).toBe(mine);

    // A later change of another operator wins, part by part.
    const later = control({ paused: false, pausedChange: { operator: 'b@miden.team', at: NOW } });
    const merged = mergeControl(later, written, NOW);
    expect(merged?.paused).toBe(false);
    expect(merged?.pausedChange?.operator).toBe('b@miden.team');
    const ownList = [{ address: A, label: 'x' }];
    const ownTargets: TargetsView = {
      source: 'dashboard',
      rules: true,
      list: ownList,
      deploy: [A],
      change: mine.pausedChange
    };
    const both = mergeControl(later, { control: { ...mine, targets: ownTargets }, receivedAt: NOW }, NOW);
    expect(both?.targets.source).toBe('dashboard');
  });

  test('a write with no answer says that the outcome is not known', async () => {
    const network = new ApiError({ kind: 'network' });
    expect(writeErrorText(network)).toMatch(/cannot tell if the change was saved/);
    expect(outcomeUnknown(network)).toBe(true);
    expect(outcomeUnknown(new ApiError({ kind: 'shape', status: 200 }))).toBe(true);
    const refused = new ApiError({ kind: 'api', status: 400, code: 'invalid_request', message: 'targets[0].address' });
    expect(writeErrorText(refused)).toMatch(/refused the request: targets\[0\]\.address/);
    expect(outcomeUnknown(refused)).toBe(false);
    expect(writeErrorText(new ApiError({ kind: 'session', status: 401 }))).toBe(SESSION_TEXT);
    expect(writeErrorText(new ApiError({ kind: 'api', status: 400, code: 'unsupported_chain' }))).toMatch(
      /does not serve/
    );
    expect(writeErrorText(new ApiError({ kind: 'api', status: 503, code: 'service_unavailable' }))).toMatch(/minute/);

    const timedOut = writeWithTimeout(
      signal =>
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      10
    );
    await expect(timedOut).rejects.toBeInstanceOf(ApiError);
    await expect(timedOut).rejects.toMatchObject({ kind: 'network' });
    expect(await writeWithTimeout(async () => 7, 10)).toBe(7);
  });
});
