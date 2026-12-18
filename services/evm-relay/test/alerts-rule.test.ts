/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import {
  ALERT_THRESHOLD_RELAYS,
  RECOVERY_FACTOR,
  REMINDER_INTERVAL_MS,
  decideAlerts,
  readAlertState,
  restoreUnsent,
  type AlertState,
  type ChainReading
} from '../src/alerts/rule';

const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const BASE = 8453;
const ARBITRUM = 42161;
const OPTIMISM = 10;

const decide = (state: AlertState, readings: ChainReading[], now: number) => decideAlerts({ state, readings, now });

describe('decideAlerts', () => {
  it('has the agreed constants', () => {
    expect(ALERT_THRESHOLD_RELAYS).toBe(10);
    expect(RECOVERY_FACTOR).toBe(2);
    expect(REMINDER_INTERVAL_MS).toBe(24 * HOUR);
  });

  it('sends nothing for a chain that is not low', () => {
    expect(decide({}, [{ chainId: BASE, relaysLeft: 11 }], T0)).toEqual({ notify: [], state: {} });
  });

  it('sends `low` the first time a chain is low, at the threshold too', () => {
    for (const relaysLeft of [10, 9.5, 3, 0]) {
      expect(decide({}, [{ chainId: BASE, relaysLeft }], T0)).toEqual({
        notify: [{ chainId: BASE, relaysLeft, kind: 'low' }],
        state: { [BASE]: { lowSince: T0, lastSentAt: T0 } }
      });
    }
  });

  it('sends nothing while the chain stays low within 24 hours', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    const result = decide(state, [{ chainId: BASE, relaysLeft: 4 }], T0 + 23 * HOUR);
    expect(result).toEqual({ notify: [], state });
  });

  it('sends a reminder at exactly 24 hours, not 1 ms before', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    expect(decide(state, [{ chainId: BASE, relaysLeft: 4 }], T0 + REMINDER_INTERVAL_MS - 1)).toEqual({
      notify: [],
      state
    });
    expect(decide(state, [{ chainId: BASE, relaysLeft: 4 }], T0 + REMINDER_INTERVAL_MS)).toEqual({
      notify: [{ chainId: BASE, relaysLeft: 4, kind: 'reminder' }],
      state: { [BASE]: { lowSince: T0, lastSentAt: T0 + REMINDER_INTERVAL_MS } }
    });
  });

  it('counts the reminder interval from the last alert', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 + REMINDER_INTERVAL_MS } };
    expect(decide(state, [{ chainId: BASE, relaysLeft: 2 }], T0 + REMINDER_INTERVAL_MS + 23 * HOUR).notify).toEqual([]);
    expect(decide(state, [{ chainId: BASE, relaysLeft: 2 }], T0 + 2 * REMINDER_INTERVAL_MS).notify).toEqual([
      { chainId: BASE, relaysLeft: 2, kind: 'reminder' }
    ]);
  });

  it('sends no reminder when the clock goes back', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    expect(decide(state, [{ chainId: BASE, relaysLeft: 2 }], T0 - HOUR)).toEqual({ notify: [], state });
  });

  it('keeps the state and sends nothing in the band from the threshold to two times the threshold', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    for (const relaysLeft of [10.5, 11, 15, 20]) {
      // Also after 24 hours: a chain in the band is not low, so no reminder.
      expect(decide(state, [{ chainId: BASE, relaysLeft }], T0 + 2 * REMINDER_INTERVAL_MS)).toEqual({
        notify: [],
        state
      });
    }
  });

  it('does not send `low` again when the value moves between 10 and 11', () => {
    let state: AlertState = {};
    const sent: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const result = decide(state, [{ chainId: BASE, relaysLeft: step % 2 === 0 ? 10 : 11 }], T0 + step * HOUR);
      sent.push(...result.notify.map(notice => notice.kind));
      state = result.state;
    }
    expect(sent).toEqual(['low']);
  });

  it('clears the state above two times the threshold, and a new low sends `low` again', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    const cleared = decide(state, [{ chainId: BASE, relaysLeft: 21 }], T0 + HOUR);
    expect(cleared).toEqual({ notify: [], state: {} });
    expect(decide(cleared.state, [{ chainId: BASE, relaysLeft: 5 }], T0 + 2 * HOUR)).toEqual({
      notify: [{ chainId: BASE, relaysLeft: 5, kind: 'low' }],
      state: { [BASE]: { lowSince: T0 + 2 * HOUR, lastSentAt: T0 + 2 * HOUR } }
    });
  });

  it('uses the threshold of the input', () => {
    const result = decideAlerts({ state: {}, readings: [{ chainId: BASE, relaysLeft: 5 }], now: T0, threshold: 4 });
    expect(result.notify).toEqual([]);
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    const kept = decideAlerts({ state, readings: [{ chainId: BASE, relaysLeft: 8 }], now: T0, threshold: 4 });
    expect(kept.state).toEqual(state);
    const cleared = decideAlerts({ state, readings: [{ chainId: BASE, relaysLeft: 9 }], now: T0, threshold: 4 });
    expect(cleared.state).toEqual({});
  });

  it('changes nothing for a reading that is null or not a finite number', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    for (const relaysLeft of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decide(state, [{ chainId: BASE, relaysLeft }], T0 + 2 * REMINDER_INTERVAL_MS)).toEqual({
        notify: [],
        state
      });
      expect(decide({}, [{ chainId: BASE, relaysLeft }], T0)).toEqual({ notify: [], state: {} });
    }
  });

  it('removes the state of a chain that is not in the readings', () => {
    const state = {
      [BASE]: { lowSince: T0, lastSentAt: T0 },
      [ARBITRUM]: { lowSince: T0, lastSentAt: T0 }
    };
    expect(decide(state, [{ chainId: BASE, relaysLeft: 5 }], T0 + HOUR)).toEqual({
      notify: [],
      state: { [BASE]: { lowSince: T0, lastSentAt: T0 } }
    });
    expect(decide(state, [], T0 + HOUR)).toEqual({ notify: [], state: {} });
  });

  it('decides each chain by itself, in the order of the readings', () => {
    const state = {
      [ARBITRUM]: { lowSince: T0, lastSentAt: T0 },
      [OPTIMISM]: { lowSince: T0, lastSentAt: T0 }
    };
    const now = T0 + REMINDER_INTERVAL_MS;
    const result = decide(
      state,
      [
        { chainId: BASE, relaysLeft: 7 },
        { chainId: ARBITRUM, relaysLeft: 1 },
        { chainId: OPTIMISM, relaysLeft: 30 },
        { chainId: 1, relaysLeft: 500 }
      ],
      now
    );
    expect(result).toEqual({
      notify: [
        { chainId: BASE, relaysLeft: 7, kind: 'low' },
        { chainId: ARBITRUM, relaysLeft: 1, kind: 'reminder' }
      ],
      state: {
        [BASE]: { lowSince: now, lastSentAt: now },
        [ARBITRUM]: { lowSince: T0, lastSentAt: now }
      }
    });
  });

  it('ignores a second reading of a chain and a chain id that is not valid', () => {
    const result = decide(
      {},
      [
        { chainId: BASE, relaysLeft: 50 },
        { chainId: BASE, relaysLeft: 1 },
        { chainId: 0, relaysLeft: 1 },
        { chainId: -5, relaysLeft: 1 },
        { chainId: 1.5, relaysLeft: 1 }
      ],
      T0
    );
    expect(result).toEqual({ notify: [], state: {} });
  });

  it('never changes its inputs', () => {
    const state = Object.freeze({ [BASE]: Object.freeze({ lowSince: T0, lastSentAt: T0 }) });
    const readings = Object.freeze([
      Object.freeze({ chainId: BASE, relaysLeft: 3 }),
      Object.freeze({ chainId: ARBITRUM, relaysLeft: 3 })
    ]);
    const result = decideAlerts({ state, readings, now: T0 + REMINDER_INTERVAL_MS });
    expect(state).toEqual({ [BASE]: { lowSince: T0, lastSentAt: T0 } });
    expect(result.state[BASE]).not.toBe(state[BASE]);
  });
});

describe('restoreUnsent', () => {
  it('tries a failed first alert again in the next run', () => {
    const first = decide({}, [{ chainId: BASE, relaysLeft: 5 }], T0);
    const stored = restoreUnsent({}, first.state, [BASE]);
    expect(stored).toEqual({});
    expect(decide(stored, [{ chainId: BASE, relaysLeft: 5 }], T0 + 5 * 60 * 1000).notify).toEqual([
      { chainId: BASE, relaysLeft: 5, kind: 'low' }
    ]);
  });

  it('tries a failed reminder again in the next run', () => {
    const previous = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    const now = T0 + REMINDER_INTERVAL_MS;
    const decided = decide(previous, [{ chainId: BASE, relaysLeft: 5 }], now);
    expect(decided.notify).toEqual([{ chainId: BASE, relaysLeft: 5, kind: 'reminder' }]);
    const stored = restoreUnsent(previous, decided.state, [BASE]);
    expect(stored).toEqual(previous);
    expect(decide(stored, [{ chainId: BASE, relaysLeft: 5 }], now + 5 * 60 * 1000).notify).toEqual([
      { chainId: BASE, relaysLeft: 5, kind: 'reminder' }
    ]);
  });

  it('keeps the sent chains and the chains with no alert', () => {
    const previous = { [ARBITRUM]: { lowSince: T0, lastSentAt: T0 }, [OPTIMISM]: { lowSince: T0, lastSentAt: T0 } };
    const now = T0 + HOUR;
    const decided = decide(
      previous,
      [
        { chainId: BASE, relaysLeft: 5 },
        { chainId: ARBITRUM, relaysLeft: 5 },
        { chainId: OPTIMISM, relaysLeft: 40 },
        { chainId: 1, relaysLeft: 2 }
      ],
      now
    );
    const stored = restoreUnsent(previous, decided.state, [BASE]);
    expect(stored).toEqual({
      [ARBITRUM]: { lowSince: T0, lastSentAt: T0 },
      1: { lowSince: now, lastSentAt: now }
    });
  });

  it('does not bring back a chain that the new state does not hold', () => {
    const previous = { [BASE]: { lowSince: T0, lastSentAt: T0 } };
    expect(restoreUnsent(previous, {}, [BASE])).toEqual({});
  });

  it('never changes its inputs', () => {
    const previous = Object.freeze({ [BASE]: Object.freeze({ lowSince: T0, lastSentAt: T0 }) });
    const next = Object.freeze({ [BASE]: Object.freeze({ lowSince: T0, lastSentAt: T0 + 1 }) });
    const stored = restoreUnsent(previous, next, [BASE]);
    expect(stored).toEqual(previous);
    expect(stored[BASE]).not.toBe(previous[BASE]);
    expect(next[BASE]).toEqual({ lowSince: T0, lastSentAt: T0 + 1 });
  });
});

describe('readAlertState', () => {
  it('reads a stored state as JSON', () => {
    const state = { [BASE]: { lowSince: T0, lastSentAt: T0 + 1 } };
    expect(readAlertState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('drops each entry that is not valid', () => {
    expect(
      readAlertState({
        [BASE]: { lowSince: T0, lastSentAt: T0 },
        '0': { lowSince: T0, lastSentAt: T0 },
        '010': { lowSince: T0, lastSentAt: T0 },
        base: { lowSince: T0, lastSentAt: T0 },
        '99999999999999999999': { lowSince: T0, lastSentAt: T0 },
        '1': { lowSince: T0 },
        '2': { lowSince: T0, lastSentAt: '1' },
        '3': { lowSince: T0, lastSentAt: T0, extra: true },
        '4': { lowSince: 1.5, lastSentAt: T0 },
        '5': [T0, T0],
        '6': null
      })
    ).toEqual({ [BASE]: { lowSince: T0, lastSentAt: T0 } });
  });

  it('gives the empty state for a value that is not an object', () => {
    for (const value of [null, undefined, 'x', 5, [], [{ lowSince: T0, lastSentAt: T0 }]]) {
      expect(readAlertState(value)).toEqual({});
    }
  });
});
