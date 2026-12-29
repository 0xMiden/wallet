// The decision of when to send a low-gas alert. Pure: no clock, no storage, no network.
//
// A chain is LOW when its relays left are ALERT_THRESHOLD_RELAYS or fewer. The first reading that is low sends a `low`
// alert and stores a state for the chain. While the chain stays low, a `reminder` goes out each REMINDER_INTERVAL_MS.
// The state stays until the relays left are more than RECOVERY_FACTOR times the threshold. This band (hysteresis)
// prevents one email for each move between 10 and 11: the estimate moves with the gas price. In the band, nothing is
// sent and the state stays. A reading that could not be read (null) changes nothing. A chain that is not in the
// readings (no longer served) loses its state.
//
// The shape of the result: `decideAlerts` gives the new state AS IF each email was sent. The caller sends the emails,
// then stores `restoreUnsent(previous, decided.state, failedChainIds)`, which puts back the previous state of each
// chain whose email failed. Then the next run sees that chain as before and tries again: a failed first alert stays
// `low`, and a failed reminder stays due. When the caller sends all chains in one email, a failed email makes all the
// notified chains failed.
import { isRecord } from '../http';

/** A chain is low at this number of relays left or fewer. */
export const ALERT_THRESHOLD_RELAYS = 10;
/** The time between two reminders of a chain that stays low, in milliseconds: 24 hours. */
export const REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A low chain is no longer low when its relays left are more than this factor times the threshold. */
export const RECOVERY_FACTOR = 2;

/** One reading of a chain. `relaysLeft` is null when the Worker could not read it this time. */
export interface ChainReading {
  chainId: number;
  relaysLeft: number | null;
}

/** The stored state of a low chain. Both times are milliseconds since the epoch. */
export interface ChainAlertState {
  /** The time of the first low reading. */
  lowSince: number;
  /** The time of the last alert (`low` or `reminder`) of the chain. */
  lastSentAt: number;
}

/** The stored state of all low chains, keyed by the decimal chain id. A chain with no entry is not low. */
export type AlertState = Readonly<Record<string, ChainAlertState>>;

export type AlertKind = 'low' | 'reminder';

export interface AlertNotice {
  chainId: number;
  relaysLeft: number;
  kind: AlertKind;
}

export interface AlertDecision {
  /** The alerts to send, in the order of the readings. */
  notify: AlertNotice[];
  /** The new state, as if each alert in `notify` was sent. */
  state: AlertState;
}

const keyOf = (chainId: number): string => String(chainId);

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/** True for a chain id that the state can hold: a positive safe integer. */
const isChainId = (chainId: number): boolean => Number.isSafeInteger(chainId) && chainId > 0;

/**
 * Decide the alerts of one run. It never changes its inputs. A reading with a chain id that is not a positive safe
 * integer is ignored, and so is a second reading of the same chain (the first one counts). A `relaysLeft` that is not
 * a finite number is the same as null.
 */
export function decideAlerts(input: {
  state: AlertState;
  readings: readonly ChainReading[];
  now: number;
  threshold?: number;
}): AlertDecision {
  const threshold = input.threshold ?? ALERT_THRESHOLD_RELAYS;
  const notify: AlertNotice[] = [];
  const state: Record<string, ChainAlertState> = {};
  const seen = new Set<string>();
  for (const { chainId, relaysLeft } of input.readings) {
    const key = keyOf(chainId);
    if (!isChainId(chainId) || seen.has(key)) continue;
    seen.add(key);
    const previous = Object.hasOwn(input.state, key) ? input.state[key] : undefined;
    if (relaysLeft === null || !Number.isFinite(relaysLeft)) {
      if (previous !== undefined) state[key] = { ...previous };
      continue;
    }
    const low = relaysLeft <= threshold;
    if (previous === undefined) {
      if (low) {
        notify.push({ chainId, relaysLeft, kind: 'low' });
        state[key] = { lowSince: input.now, lastSentAt: input.now };
      }
      continue;
    }
    switch (true) {
      case relaysLeft > RECOVERY_FACTOR * threshold:
        // The chain is no longer low: no entry.
        break;
      case low && input.now - previous.lastSentAt >= REMINDER_INTERVAL_MS:
        notify.push({ chainId, relaysLeft, kind: 'reminder' });
        state[key] = { lowSince: previous.lowSince, lastSentAt: input.now };
        break;
      default:
        state[key] = { ...previous };
    }
  }
  return { notify, state };
}

/**
 * The state to store after the emails: `next` (the state of `decideAlerts`), but with the `previous` entry (or no
 * entry) for each chain whose email failed, so that the next run sends it again. It never changes its inputs. A failed
 * chain that `next` does not hold (the chain is no longer served) stays out.
 */
export function restoreUnsent(previous: AlertState, next: AlertState, failedChainIds: readonly number[]): AlertState {
  const state: Record<string, ChainAlertState> = {};
  for (const [key, entry] of Object.entries(next)) state[key] = { ...entry };
  for (const chainId of failedChainIds) {
    const key = keyOf(chainId);
    if (!Object.hasOwn(state, key)) continue;
    const before = Object.hasOwn(previous, key) ? previous[key] : undefined;
    if (before === undefined) delete state[key];
    else state[key] = { ...before };
  }
  return state;
}

/**
 * The alert state of a stored JSON value. The read is strict per entry: an entry with a key that is not a positive
 * decimal chain id, or with other fields or times that are not safe integers, is dropped. A value that is not an object
 * gives the empty state, so damaged storage can send a `low` alert again, never stop the alerts.
 */
export function readAlertState(value: unknown): AlertState {
  const state: Record<string, ChainAlertState> = {};
  if (!isRecord(value)) return state;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (!/^[1-9][0-9]*$/.test(key) || !isChainId(Number(key)) || !isRecord(entry)) continue;
    if (Object.keys(entry).length !== 2) continue;
    const { lowSince, lastSentAt } = entry;
    if (!isTime(lowSince) || !isTime(lastSentAt)) continue;
    state[key] = { lowSince, lastSentAt };
  }
  return state;
}
