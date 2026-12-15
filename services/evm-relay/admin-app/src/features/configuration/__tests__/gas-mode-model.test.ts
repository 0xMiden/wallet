// The gas mode card and the gas mode dialog: what each state shows and what each action sends.
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { GasModeView } from '../../../lib/api';
import { ApiError, SESSION_TEXT } from '../../../lib/errors';
import {
  gasModeApplied,
  gasModeCardView,
  gasModeDialogView,
  gasModeDoneText,
  OLD_WORKER_TEXT,
  QUOTE_RULE_TEXT,
  type GasModeDialogInput
} from '../gas-mode-model';

const NOW = 1_800_000_000_000;
const PROBLEM = 'The deploy config does not have the values that deduct mode needs: FEE_RECIPIENT is missing.';

function view(patch: Partial<GasModeView> = {}): GasModeView {
  return {
    effective: 'deduct',
    deploy: 'deduct',
    source: 'deploy',
    change: null,
    deductAvailable: true,
    deductProblem: null,
    ...patch
  };
}

const SET_HERE = view({
  effective: 'sponsor',
  source: 'dashboard',
  change: { by: 'ops@miden.team', at: NOW - 4 * 60_000 }
});

describe('gasModeCardView', () => {
  test('an older Worker: the mode, read only, with one line', () => {
    expect(gasModeCardView('deduct', null, NOW)).toEqual({
      kind: 'read-only',
      modeText: 'Deduct',
      line: OLD_WORKER_TEXT
    });
  });

  test('the deploy config: the mode in effect has no button, the other mode can be set, no reset', () => {
    const card = gasModeCardView('deduct', view(), NOW);
    expect(card).toMatchObject({ kind: 'ready', sourceText: 'From the deploy config.', lastText: null, reset: null });
    if (card.kind !== 'ready') throw new Error('ready');
    expect(card.options).toEqual([
      {
        mode: 'sponsor',
        name: 'Sponsor',
        sentence: 'The relayer pays the gas of each relay.',
        inEffect: false,
        fromDeploy: false,
        action: { kind: 'set', label: 'Use Sponsor' }
      },
      {
        mode: 'deduct',
        name: 'Deduct',
        sentence: 'Each batch pays a fee to the relayer for its gas.',
        inEffect: true,
        fromDeploy: true,
        action: { kind: 'current' }
      }
    ]);
  });

  test('a value set here: who and when, and the reset', () => {
    const card = gasModeCardView('sponsor', SET_HERE, NOW);
    expect(card).toMatchObject({
      kind: 'ready',
      sourceText: 'Set here by ops@miden.team, 4 min ago.',
      reset: { label: 'Reset to deploy config', hint: 'The deploy config sets Deduct.' }
    });
  });

  test('after a reset: the deploy config, and the last change', () => {
    const card = gasModeCardView('deduct', view({ change: { by: 'ops@miden.team', at: NOW - 60_000 } }), NOW);
    expect(card).toMatchObject({ lastText: 'Last change: reset by ops@miden.team, 1 min ago.', reset: null });
  });

  test('deduct not available: the Deduct button is blocked with the reason of the Worker', () => {
    const card = gasModeCardView(
      'sponsor',
      view({ effective: 'sponsor', deploy: 'sponsor', deductAvailable: false, deductProblem: PROBLEM }),
      NOW
    );
    if (card.kind !== 'ready') throw new Error('ready');
    expect(card.options[1]?.action).toEqual({ kind: 'blocked', reason: PROBLEM });
    expect(card.options[0]?.action).toEqual({ kind: 'current' });
  });
});

describe('gasModeDialogView', () => {
  const input = (patch: Partial<GasModeDialogInput> = {}): GasModeDialogInput => ({
    target: 'sponsor',
    phase: 'confirm',
    failure: null,
    gasMode: view(),
    ...patch
  });

  test('a change of the mode: what the mode does, the quote rule, and that the value stays', () => {
    expect(gasModeDialogView(input())).toEqual({
      title: 'Use Sponsor mode',
      points: [
        'Sponsor: The relayer pays the gas of each relay.',
        QUOTE_RULE_TEXT,
        'The value stays set here after a deploy, until an operator resets it.'
      ],
      message: null,
      confirmLabel: 'Use Sponsor',
      action: 'send',
      busy: false
    });
  });

  test('a reset that changes the mode', () => {
    expect(gasModeDialogView(input({ target: null, gasMode: SET_HERE }))).toMatchObject({
      title: 'Reset the gas mode to the deploy config',
      points: [
        'The deploy config sets Deduct: Each batch pays a fee to the relayer for its gas.',
        QUOTE_RULE_TEXT,
        'From now on, the gas mode follows GAS_MODE of each deploy.'
      ],
      confirmLabel: 'Reset',
      action: 'send'
    });
  });

  test('a reset that keeps the mode: no quote rule', () => {
    const same = view({ source: 'dashboard', change: { by: 'ops@miden.team', at: NOW } });
    expect(gasModeDialogView(input({ target: null, gasMode: same })).points).toEqual([
      'The deploy config sets Deduct: Each batch pays a fee to the relayer for its gas.',
      'The mode in effect stays Deduct.',
      'From now on, the gas mode follows GAS_MODE of each deploy.'
    ]);
  });

  test('sending: busy, and no action', () => {
    expect(gasModeDialogView(input({ phase: 'sending' }))).toMatchObject({
      confirmLabel: 'Saving',
      action: 'none',
      busy: true
    });
  });

  test('a failure: the text of the error, and Try again', () => {
    const failed = gasModeDialogView(
      input({ phase: 'failed', failure: new ApiError({ kind: 'api', status: 503, code: 'service_unavailable' }) })
    );
    expect(failed).toMatchObject({ confirmLabel: 'Try again', action: 'send' });
    expect(failed.message?.tone).toBe('critical');
    const refused = gasModeDialogView(
      input({
        target: 'deduct',
        gasMode: view({ effective: 'sponsor', deploy: 'sponsor' }),
        phase: 'failed',
        failure: new ApiError({ kind: 'api', status: 400, code: 'invalid_request', message: PROBLEM })
      })
    );
    expect(refused.message).toEqual({ tone: 'critical', text: `The Worker refused the request: ${PROBLEM}` });
  });

  test('no answer, but the read after it shows the change: Close', () => {
    const view = gasModeDialogView(
      input({ phase: 'failed', failure: new ApiError({ kind: 'network' }), gasMode: SET_HERE })
    );
    expect(view).toMatchObject({
      message: { tone: 'ok', text: 'The page read the state again: The gas mode is Sponsor.' },
      confirmLabel: 'Close',
      action: 'close'
    });
  });

  test('the session ended: sign in again', () => {
    expect(gasModeDialogView(input({ phase: 'session' }))).toMatchObject({
      message: { tone: 'critical', text: SESSION_TEXT },
      confirmLabel: 'Sign in again',
      action: 'sign-in'
    });
  });

  test('deduct while the Worker says it is not available: no action, and the reason', () => {
    const blocked = view({ effective: 'sponsor', deploy: 'sponsor', deductAvailable: false, deductProblem: PROBLEM });
    expect(gasModeDialogView(input({ target: 'deduct', gasMode: blocked }))).toMatchObject({
      message: { tone: 'low', text: PROBLEM },
      action: 'none'
    });
  });

  test('an older Worker: no action', () => {
    expect(gasModeDialogView(input({ gasMode: null }))).toMatchObject({
      message: { tone: 'low', text: OLD_WORKER_TEXT },
      action: 'none'
    });
  });

  test('another operator made the same change: nothing to send', () => {
    expect(gasModeDialogView(input({ gasMode: SET_HERE }))).toMatchObject({
      message: { tone: 'muted', text: 'The gas mode is already Sponsor. Nothing to change.' },
      action: 'close'
    });
    expect(gasModeDialogView(input({ target: null, gasMode: view() }))).toMatchObject({
      message: { tone: 'muted', text: 'The gas mode already follows the deploy config. Nothing to change.' },
      action: 'close'
    });
  });
});

describe('the result of a write', () => {
  test('gasModeApplied and gasModeDoneText', () => {
    expect(gasModeApplied('sponsor', SET_HERE)).toBe(true);
    expect(gasModeApplied('deduct', SET_HERE)).toBe(false);
    // The same mode as the deploy config, but from the deploy config: a set request is not done yet.
    expect(gasModeApplied('deduct', view())).toBe(false);
    expect(gasModeApplied(null, view())).toBe(true);
    expect(gasModeDoneText(SET_HERE)).toBe('The gas mode is Sponsor.');
    expect(gasModeDoneText(view())).toBe('The gas mode follows the deploy config: Deduct.');
  });
});
