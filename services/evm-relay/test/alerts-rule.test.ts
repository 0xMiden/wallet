/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import {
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
/** Base is low since T0, and its last alert went out at T0. */
const LOW: AlertState = { [BASE]: { lowSince: T0, lastSentAt: T0 } };

const decide = (state: AlertState, relaysLeft: ChainReading['relaysLeft'], now: number) =>
  decideAlerts({ state, readings: [{ chainId: BASE, relaysLeft }], now });

describe('decideAlerts', () => {
  it('sends `low` the first time a chain is low, at the threshold too', () => {
    for (const relaysLeft of [10, 9.5, 0]) {
      expect(decide({}, relaysLeft, T0)).toEqual({ notify: [{ chainId: BASE, relaysLeft, kind: 'low' }], state: LOW });
    }
    expect(decide({}, 11, T0)).toEqual({ notify: [], state: {} });
  });

  it('sends a reminder at exactly 24 hours, not 1 ms before', () => {
    expect(decide(LOW, 4, T0 + 24 * HOUR - 1)).toEqual({ notify: [], state: LOW });
    expect(decide(LOW, 4, T0 + 24 * HOUR)).toEqual({
      notify: [{ chainId: BASE, relaysLeft: 4, kind: 'reminder' }],
      state: { [BASE]: { lowSince: T0, lastSentAt: T0 + 24 * HOUR } }
    });
  });

  it('does not send `low` again when the value moves between 10 and 11', () => {
    let state: AlertState = {};
    const sent: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const result = decide(state, step % 2 === 0 ? 10 : 11, T0 + step * HOUR);
      sent.push(...result.notify.map(notice => notice.kind));
      state = result.state;
    }
    expect(sent).toEqual(['low']);
  });

  it('clears the state above two times the threshold, and a new low sends `low` again', () => {
    expect(decide(LOW, 20, T0 + HOUR)).toEqual({ notify: [], state: LOW });
    const cleared = decide(LOW, 21, T0 + HOUR);
    expect(cleared).toEqual({ notify: [], state: {} });
    expect(decide(cleared.state, 5, T0 + 2 * HOUR).notify).toEqual([{ chainId: BASE, relaysLeft: 5, kind: 'low' }]);
  });

  it('changes nothing for a reading that is null or not a finite number', () => {
    for (const relaysLeft of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decide(LOW, relaysLeft, T0 + 2 * REMINDER_INTERVAL_MS)).toEqual({ notify: [], state: LOW });
      expect(decide({}, relaysLeft, T0)).toEqual({ notify: [], state: {} });
    }
  });

  it('removes the state of a chain that is not in the readings', () => {
    const state = { ...LOW, [ARBITRUM]: { lowSince: T0, lastSentAt: T0 } };
    expect(decide(state, 5, T0 + HOUR)).toEqual({ notify: [], state: LOW });
  });
});

describe('restoreUnsent', () => {
  it('tries a failed first alert again in the next run', () => {
    const stored = restoreUnsent({}, decide({}, 5, T0).state, [BASE]);
    expect(stored).toEqual({});
    expect(decide(stored, 5, T0 + HOUR).notify).toEqual([{ chainId: BASE, relaysLeft: 5, kind: 'low' }]);
  });

  it('tries a failed reminder again in the next run', () => {
    const now = T0 + REMINDER_INTERVAL_MS;
    const stored = restoreUnsent(LOW, decide(LOW, 5, now).state, [BASE]);
    expect(stored).toEqual(LOW);
    expect(decide(stored, 5, now + HOUR).notify).toEqual([{ chainId: BASE, relaysLeft: 5, kind: 'reminder' }]);
  });
});

describe('readAlertState', () => {
  it('drops each entry that is not valid', () => {
    const damaged = {
      base: { lowSince: T0, lastSentAt: T0 },
      '1': { lowSince: T0 },
      '2': { lowSince: T0, lastSentAt: '1' },
      '3': { lowSince: T0, lastSentAt: T0, extra: true }
    };
    expect(readAlertState({ ...LOW, ...damaged })).toEqual(LOW);
  });
});
