import { TRANSACTION_STAGES } from 'lib/miden/db/types';

import {
  REAP_FURTHEST_STAGES,
  classifyReapAgeBucket,
  classifyReapFurthestStage,
  classifyReapGuardianCandidate,
  classifyReapMayHaveSubmitted,
  classifyReapStartRelation,
  classifyReapTrigger
} from './reap-start-diagnostics';
it.each([
  [9, 10, 'before_realm_cutoff'],
  [10, 10, 'at_or_after_realm_cutoff'],
  [11, 10, 'at_or_after_realm_cutoff']
])('classifies %s against %s only numerically', (start, cutoff, expected) =>
  expect(classifyReapStartRelation(start, cutoff)).toBe(expected)
);
it.each([undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', {}, true])(
  'does not coerce invalid timestamps %s',
  value => {
    expect(classifyReapStartRelation(value, 10)).toBe('unavailable');
    expect(classifyReapStartRelation(10, value)).toBe('unavailable');
    expect(classifyReapAgeBucket(value, 2000)).toBe('unavailable');
    expect(classifyReapAgeBucket(100, value)).toBe('unavailable');
  }
);
it('never calls a coercion getter', () => {
  const read = jest.fn();
  const value = {
    get valueOf() {
      read();
      return () => 1;
    }
  };
  expect(classifyReapStartRelation(value, 10)).toBe('unavailable');
  expect(classifyReapAgeBucket(value, 2000)).toBe('unavailable');
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['setup_heal', 'setup_heal'],
  ['alarm_heal', 'alarm_heal'],
  ['tx_loop', 'tx_loop'],
  ['unavailable', 'unavailable'],
  ['other', 'unavailable'],
  [undefined, 'unavailable']
])('classifies reap trigger %s as %s', (input, expected) => {
  expect(classifyReapTrigger(input)).toBe(expected);
});

it.each([
  [1000, 1000, 'unavailable'],
  [1000, 999, 'unavailable'],
  [1000, 1121, 'under_30m'],
  [1000, 2799, 'under_30m'],
  [1000, 2800, '30m_to_1h'],
  [1000, 4599, '30m_to_1h'],
  [1000, 4600, '1h_to_6h'],
  [1000, 22599, '1h_to_6h'],
  [1000, 22600, '6h_to_24h'],
  [1000, 87399, '6h_to_24h'],
  [1000, 87400, 'over_24h']
])('classifies reap age bucket for start=%s now=%s as %s', (start, now, expected) => {
  expect(classifyReapAgeBucket(start, now)).toBe(expected);
});

it('classifies furthest stamped stage without invoking getters', () => {
  expect(classifyReapFurthestStage(undefined)).toBe('none');
  expect(classifyReapFurthestStage({})).toBe('none');
  expect(classifyReapFurthestStage({ syncing: 10 })).toBe('syncing');
  expect(
    classifyReapFurthestStage({
      syncing: 10,
      'creating-proposal': 20,
      'signing-proposal': 30,
      sending: 40
    })
  ).toBe('sending');
  expect(
    classifyReapFurthestStage({
      syncing: 10,
      sending: 20,
      executing: 30,
      proving: 40
    })
  ).toBe('proving');
  expect(classifyReapFurthestStage({ submitting: 50, 'guardian-syncing': 60, complete: 70 })).toBe('complete');
  expect(classifyReapFurthestStage({ 'guardian-syncing': 10, confirming: 20 })).toBe('confirming');
  expect(
    classifyReapFurthestStage({ 'guardian-syncing': 10, 'guardian-synced': 20, confirming: 30, delivering: 40 })
  ).toBe('delivering');
  expect(classifyReapFurthestStage({ 'guardian-synced': 10, confirming: 20 })).toBe('confirming');
  expect(classifyReapFurthestStage({ confirming: 10, 'registering-guardian': 20 })).toBe('registering-guardian');
  expect(classifyReapFurthestStage({ 'guardian-syncing': 10, 'guardian-synced': 20 })).toBe('guardian-synced');
  expect(classifyReapFurthestStage({ toString: 10 })).toBe('unavailable');
  expect(REAP_FURTHEST_STAGES).toEqual(['none', ...TRANSACTION_STAGES, 'unavailable']);
  expect(classifyReapFurthestStage(null)).toBe('unavailable');
  expect(classifyReapFurthestStage([])).toBe('unavailable');
  expect(classifyReapFurthestStage({ syncing: 'bad' })).toBe('unavailable');
  expect(classifyReapFurthestStage({ syncing: 0 })).toBe('unavailable');
  expect(classifyReapFurthestStage({ unknown_stage: 10 })).toBe('unavailable');
  const getter = jest.fn(() => 99);
  const withGetter = Object.defineProperty({}, 'proving', { get: getter, enumerable: true });
  expect(classifyReapFurthestStage(withGetter)).toBe('unavailable');
  expect(getter).not.toHaveBeenCalled();
});

it('classifies persisted guardianCandidate strictly by attempt match', () => {
  expect(classifyReapGuardianCandidate(undefined, 'attempt-1')).toBe('absent');
  expect(classifyReapGuardianCandidate({ attemptId: 'attempt-1' }, 'attempt-1')).toBe('same_attempt');
  expect(classifyReapGuardianCandidate({ attemptId: 'attempt-2' }, 'attempt-1')).toBe('other_attempt');
  expect(classifyReapGuardianCandidate({ attemptId: 'attempt-1' }, undefined)).toBe('unavailable');
  expect(classifyReapGuardianCandidate({}, 'attempt-1')).toBe('unavailable');
  expect(classifyReapGuardianCandidate(null, 'attempt-1')).toBe('unavailable');
  const getter = jest.fn(() => 'attempt-1');
  const withGetter = Object.defineProperty({}, 'attemptId', { get: getter, enumerable: true });
  expect(classifyReapGuardianCandidate(withGetter, 'attempt-1')).toBe('unavailable');
  expect(getter).not.toHaveBeenCalled();
});

it('classifies mayHaveSubmitted strictly', () => {
  expect(classifyReapMayHaveSubmitted(true)).toBe('yes');
  expect(classifyReapMayHaveSubmitted(false)).toBe('no');
  expect(classifyReapMayHaveSubmitted(undefined)).toBe('no');
  expect(classifyReapMayHaveSubmitted('true')).toBe('unavailable');
  expect(classifyReapMayHaveSubmitted(1)).toBe('unavailable');
});

it('works under a partial lib/miden/db/types mock that omits TRANSACTION_STAGES', () => {
  try {
    jest.isolateModules(() => {
      jest.doMock('lib/miden/db/types', () => ({}));
      const reap: typeof import('./reap-start-diagnostics') = require('./reap-start-diagnostics');
      const terminal: typeof import('./terminal-report-diagnostics') = require('./terminal-report-diagnostics');
      expect(reap.REAP_FURTHEST_STAGES).toEqual(['none', ...TRANSACTION_STAGES, 'unavailable']);
      expect(reap.classifyReapFurthestStage({ syncing: 10 })).toBe('syncing');
      const err = new Error('test');
      terminal.annotateTerminalReport(err, { queueSighting: 'selected', reapFurthestStage: 'proving' });
      expect(terminal.snapshotTerminalReport(err)).toEqual({
        queueSighting: 'selected',
        reapFurthestStage: 'proving'
      });
      terminal.annotateTerminalReport(err, undefined);
      expect(terminal.snapshotTerminalReport(err)).toBeUndefined();
    });
  } finally {
    jest.dontMock('lib/miden/db/types');
  }
});
