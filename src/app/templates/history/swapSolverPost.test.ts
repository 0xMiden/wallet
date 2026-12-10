import { SOLVER_POST_SLOW_AFTER_SECONDS, swapSolverPostLabelKey } from './swapSolverPost';

const NOW = 1_800_000_000;

describe('swapSolverPostLabelKey', () => {
  it('shows nothing for a row with no post', () => {
    expect(swapSolverPostLabelKey(undefined, NOW)).toBeUndefined();
  });

  it('reads a fresh pending post as sending to the solver', () => {
    expect(swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - 30 }, NOW)).toBe('swapSolverPostPending');
    expect(swapSolverPostLabelKey({ state: 'pending' }, NOW)).toBe('swapSolverPostPending');
  });

  it('reads a pending post as not yet with the solver after five minutes', () => {
    expect(
      swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - SOLVER_POST_SLOW_AFTER_SECONDS + 1 }, NOW)
    ).toBe('swapSolverPostPending');
    expect(
      swapSolverPostLabelKey({ state: 'pending', firstAttemptAt: NOW - SOLVER_POST_SLOW_AFTER_SECONDS }, NOW)
    ).toBe('swapSolverPostSlow');
  });

  it('names each answer of the solver, and nothing once it is done', () => {
    expect(swapSolverPostLabelKey({ state: 'live' }, NOW)).toBe('swapSolverPostLive');
    expect(swapSolverPostLabelKey({ state: 'settling' }, NOW)).toBe('swapSolverPostSettling');
    expect(swapSolverPostLabelKey({ state: 'rejected', reason: 'invalid' }, NOW)).toBe('swapSolverPostRejected');
    expect(swapSolverPostLabelKey({ state: 'done' }, NOW)).toBeUndefined();
  });
});
