import {
  SOLVER_POST_SLOW_AFTER_SECONDS,
  swapSolverPostLabelKey,
  swapSolverRefusalReturnsFunds
} from './swapSolverPost';

const NOW = 1_800_000_000;

describe('swapSolverPostLabelKey', () => {
  it('shows nothing for a row with no post', () => {
    expect(swapSolverPostLabelKey(undefined, NOW, false)).toBeUndefined();
  });

  it('reads a fresh pending post as sending to the solver', () => {
    expect(swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - 30 }, NOW, false)).toBe(
      'swapSolverPostPending'
    );
    expect(swapSolverPostLabelKey({ state: 'pending' }, NOW, false)).toBe('swapSolverPostPending');
  });

  it('reads a pending post as not yet with the solver after five minutes', () => {
    expect(
      swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - SOLVER_POST_SLOW_AFTER_SECONDS + 1 }, NOW, false)
    ).toBe('swapSolverPostPending');
    expect(
      swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - SOLVER_POST_SLOW_AFTER_SECONDS }, NOW, false)
    ).toBe('swapSolverPostSlow');
  });

  it('names each answer of the solver, and nothing once it is done', () => {
    expect(swapSolverPostLabelKey({ state: 'live' }, NOW, false)).toBe('swapSolverPostLive');
    expect(swapSolverPostLabelKey({ state: 'settling' }, NOW, false)).toBe('swapSolverPostSettling');
    expect(swapSolverPostLabelKey({ state: 'rejected', reason: 'invalid' }, NOW, true)).toBe('swapSolverPostRejected');
    expect(swapSolverPostLabelKey({ state: 'done' }, NOW, false)).toBeUndefined();
  });

  it('reads a refused order the wallet does not cancel as staying open', () => {
    expect(swapSolverPostLabelKey({ state: 'rejected', reason: 'invalid' }, NOW, false)).toBe(
      'swapSolverPostRejectedOpen'
    );
  });
});

describe('swapSolverRefusalReturnsFunds', () => {
  it('is true for a private order that settles by itself and is not restored', () => {
    expect(swapSolverRefusalReturnsFunds({ noteType: 'private', extraInputs: {} })).toBe(true);
    expect(swapSolverRefusalReturnsFunds({ noteType: 'private', extraInputs: { autoConsume: true } })).toBe(true);
  });

  it.each([
    ['a public order', { noteType: 'public', extraInputs: {} }],
    ['an order with no note type', { extraInputs: {} }],
    ['a private order with manual settlement', { noteType: 'private', extraInputs: { autoConsume: false } }],
    ['a private order restored from a backup', { noteType: 'private', extraInputs: {}, restoredFromBackup: true }]
  ])('is false for %s', (_name, row) => {
    expect(swapSolverRefusalReturnsFunds(row)).toBe(false);
  });
});
