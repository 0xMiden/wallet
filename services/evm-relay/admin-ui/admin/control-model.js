// The words and the rules of the run-time controls of a chain (pause, targets). No DOM access, so `node --test` can
// load this file. The shapes are ChainControlView and ControlChange of src/admin/contract.ts.
import { ApiError, errorText, isSessionError } from './errors.js';
import { relativeTime } from './format.js';
import { effectiveList } from './targets-model.js';

/** How long an isolate of the Worker keeps the control of a chain before it reads it again. CONTROL_CACHE_MS. */
export const CONTROL_CACHE_MS = 10_000;
/**
 * After a write, the page keeps the answer of the write over an overview that shows an older change for this long:
 * the overview can come from an isolate that did not read the change yet.
 */
export const CONTROL_HOLD_MS = CONTROL_CACHE_MS + 5_000;

/** @typedef {import('./targets-model.js').ControlChange} ControlChange */
/** @typedef {import('./targets-model.js').TargetsView} TargetsView */
/** @typedef {{ paused: boolean, pausedChange: ControlChange | null, targets: TargetsView }} ChainControl */

/** @param {number} count @param {string} one @param {string} many */
function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The compact line of the chain block: what the targets allow, and whether an operator set the list here. On a rules
 * chain with a list set here, the line gives the part of the deploy contracts that stay allowed: `3 of 5`.
 * @param {TargetsView} targets
 * @returns {{ text: string, setHere: boolean }}
 */
export function targetsLine(targets) {
  const setHere = targets.source === 'dashboard';
  const allowed = effectiveList(targets).length;
  switch (true) {
    case targets.rules && targets.deploy.length === 0:
    case !targets.rules && allowed === 0:
      return { text: 'No call is relayed', setHere };
    case targets.rules && setHere:
      return { text: `${allowed} of ${plural(targets.deploy.length, 'contract', 'contracts')} allowed`, setHere };
    default:
      return { text: `${plural(allowed, 'contract', 'contracts')} allowed`, setHere };
  }
}

/**
 * The line at the top of the targets sheet: what the list does on this chain.
 * @param {TargetsView} targets
 */
export function scopeText(targets) {
  switch (true) {
    case targets.rules && targets.deploy.length === 0:
      return 'The deploy config has no call rule for this chain, so no call is relayed.';
    case targets.rules:
      return 'A call must match a call rule of the deploy config and go to one of these contracts.';
    default:
      return 'This list takes the place of the allowed targets of the deploy config.';
  }
}

/**
 * Who changed a control, and how long ago: `ops@miden.team, 4 min ago`.
 * @param {ControlChange} change
 * @param {number} now
 */
export function changeText(change, now) {
  return `${change.operator}, ${relativeTime(change.at, now)}`;
}

/**
 * The text of the attention line of a paused chain, after the chain name.
 * @param {ChainControl} control
 * @param {number} now
 */
export function pausedText(control, now) {
  return control.pausedChange === null ? 'paused' : `paused by ${changeText(control.pausedChange, now)}`;
}

/**
 * The last change of the switch, as a sentence: `Paused by ops@miden.team, 4 min ago.`
 * @param {ChainControl} control
 * @param {number} now
 */
export function lastPauseText(control, now) {
  if (control.pausedChange === null) return 'No operator changed this switch yet.';
  const what = control.paused ? 'Paused' : 'Resumed';
  return `${what} by ${changeText(control.pausedChange, now)}.`;
}

/**
 * Where the targets in effect come from, as a sentence.
 * @param {TargetsView} targets
 * @param {number} now
 */
export function sourceText(targets, now) {
  if (targets.source === 'dashboard') {
    return targets.change === null ? 'Set here.' : `Set here by ${changeText(targets.change, now)}.`;
  }
  return 'From the deploy config.';
}

/**
 * What a reset to the deploy config gives.
 * @param {TargetsView} targets
 */
export function deployText(targets) {
  if (targets.rules) {
    if (targets.deploy.length === 0) return 'A reset removes the list set here. No call is relayed after it.';
    return 'A reset allows every contract of the call rules again and removes the labels set here.';
  }
  if (targets.deploy.length === 0) return 'The deploy config allows no contract.';
  return `The deploy config allows ${plural(targets.deploy.length, 'contract', 'contracts')}.`;
}

/**
 * True when change `a` is later than change `b`.
 * @param {ControlChange | null} a
 * @param {ControlChange | null} b
 */
function later(a, b) {
  return a !== null && (b === null || a.at > b.at);
}

/**
 * The control to show for a chain: the control of the overview, but for a short time after a write, the answer of
 * that write wherever the overview shows no later change. Each part (the switch, the targets) is compared alone.
 * @param {ChainControl | null} read the control of the overview
 * @param {{ control: ChainControl, receivedAt: number } | null} written the answer of the latest write of the page
 * @param {number} now
 * @returns {ChainControl | null}
 */
export function mergeControl(read, written, now) {
  if (written === null || now - written.receivedAt > CONTROL_HOLD_MS) return read;
  if (read === null) return written.control;
  const own = written.control;
  const pausePart = later(read.pausedChange, own.pausedChange) ? read : own;
  const targets = later(read.targets.change, own.targets.change) ? read.targets : own.targets;
  return { paused: pausePart.paused, pausedChange: pausePart.pausedChange, targets };
}

/**
 * The text of a failed control write. A write that got no answer may or may not have changed the chain, so the text
 * says that, and the page reads the state again.
 * @param {unknown} error
 */
export function writeErrorText(error) {
  if (error instanceof ApiError && !isSessionError(error) && error.kind === 'network') {
    return 'The Worker did not answer, so the page cannot tell if the change was saved. The page reads the state ' +
      'again. Check it before you try again.';
  }
  return errorText(error);
}

/** A control write that gets no answer in this time stops, and the page reads the state again. */
export const WRITE_TIMEOUT_MS = 30_000;

/**
 * Run a write with a time limit. When the limit ends, the write fails as an ApiError of kind `network`: the page
 * cannot tell if the Worker applied it.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} write
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
export async function writeWithTimeout(write, ms = WRITE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await write(controller.signal);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new ApiError({ kind: 'network' });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when a failed write can have changed the chain: no answer, or an answer that the page cannot read. The page
 * then reads the overview again.
 * @param {unknown} error
 */
export function outcomeUnknown(error) {
  return error instanceof ApiError && (error.kind === 'network' || error.kind === 'shape');
}
