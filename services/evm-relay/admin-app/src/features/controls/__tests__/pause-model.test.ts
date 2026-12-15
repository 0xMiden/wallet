// The view of the pause dialog: its rules and its sentences. Run: yarn admin:test.
import { describe, expect, test } from '@jest/globals';

import type { ChainControl } from '../../../lib/api';
import { ApiError, SESSION_TEXT } from '../../../lib/errors';
import { pauseDoneText, pausePoints, pauseView } from '../pause-model';
import type { PauseViewInput } from '../pause-model';

const NOW = 1_800_000_000_000;

function control(paused: boolean, change = true): ChainControl {
  return {
    paused,
    pausedChange: change ? { operator: 'ops@miden.team', at: NOW - 4 * 60_000 } : null,
    targets: { source: 'deploy', rules: true, list: [], deploy: [], change: null }
  };
}

function input(overrides: Partial<PauseViewInput>): PauseViewInput {
  return {
    pause: true,
    phase: 'confirm',
    failure: null,
    control: control(false),
    name: 'Base',
    now: NOW,
    ...overrides
  };
}

describe('pauseView', () => {
  test('pause: the title, the points, the last change and the action with the chain name', () => {
    const view = pauseView(input({ control: control(false, false) }));
    expect(view.title).toBe('Pause Base');
    expect(view.points).toEqual([
      'Wallet users cannot deposit through Base. The wallet shows that the chain is not supported.',
      'Relays that are pending now still finish.',
      'The dashboard and the rebalance still work for Base.',
      'Every Worker instance stops Base within 10 seconds.'
    ]);
    expect(view.last).toBe('No operator changed this switch yet.');
    expect(view.confirmLabel).toBe('Pause Base');
    expect(view.action).toBe('send');
    expect(view.message).toBe(null);
    expect(view.busy).toBe(false);
  });

  test('resume: who paused and when, and the shorter points', () => {
    const view = pauseView(input({ pause: false, control: control(true) }));
    expect(view.title).toBe('Resume Base');
    expect(view.points).toEqual([
      'Wallet users can deposit through Base again.',
      'Every Worker instance uses the change within 10 seconds.'
    ]);
    expect(view.last).toBe('Paused by ops@miden.team, 4 min ago.');
    expect(view.confirmLabel).toBe('Resume Base');
  });

  test('sending: a busy action with no other action', () => {
    expect(pauseView(input({ phase: 'sending' }))).toMatchObject({
      confirmLabel: 'Pausing',
      action: 'none',
      busy: true
    });
    expect(pauseView(input({ pause: false, phase: 'sending', control: control(true) })).confirmLabel).toBe('Resuming');
  });

  test('failed: the error sentence and Try again; the unknown outcome says to check the state', () => {
    const failure = new ApiError({ kind: 'api', status: 503, code: 'service_unavailable' });
    const refused = pauseView(input({ phase: 'failed', failure }));
    expect(refused.message).toEqual({ tone: 'critical', text: 'The Worker failed to answer. Try again in a minute.' });
    expect(refused.confirmLabel).toBe('Try again');
    expect(refused.action).toBe('send');

    const unknown = pauseView(input({ phase: 'failed', failure: new ApiError({ kind: 'network' }) }));
    expect(unknown.message?.text).toMatch(/cannot tell if the change was saved/);
  });

  test('failed, but the state read after it shows the change: Close', () => {
    const view = pauseView(
      input({ phase: 'failed', failure: new ApiError({ kind: 'network' }), control: control(true) })
    );
    expect(view.message).toEqual({ tone: 'ok', text: 'The page read the state again: Base is paused now.' });
    expect(view.confirmLabel).toBe('Close');
    expect(view.action).toBe('close');
  });

  test('session ended: the session sentence and a new sign-in', () => {
    const view = pauseView(input({ phase: 'session', failure: new ApiError({ kind: 'session', status: 401 }) }));
    expect(view.message).toEqual({ tone: 'critical', text: SESSION_TEXT });
    expect(view.confirmLabel).toBe('Sign in again');
    expect(view.action).toBe('sign-in');
  });

  test('no control: the action does nothing and the dialog says why', () => {
    const view = pauseView(input({ control: null }));
    expect(view.message).toEqual({
      tone: 'low',
      text: 'Could not read the controls of this chain. Close this and try again later.'
    });
    expect(view.action).toBe('none');
    expect(view.last).toBe('');
  });

  test('another operator made the same change: nothing to change', () => {
    const view = pauseView(input({ control: control(true) }));
    expect(view.message).toEqual({ tone: 'muted', text: 'Base is already paused. Nothing to change.' });
    expect(view.confirmLabel).toBe('Close');
    expect(view.action).toBe('close');
  });

  test('an unknown chain is "this chain"', () => {
    expect(pauseView(input({ name: null })).title).toBe('Pause this chain');
  });

  test('the result sentences', () => {
    expect(pauseDoneText(true, 'Base')).toBe('Base is paused.');
    expect(pauseDoneText(false, 'Base')).toBe('Base is running again.');
    expect(pausePoints(false, 'Arc')).toHaveLength(2);
  });
});
