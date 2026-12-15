// The words and the rules of the run-time controls of a chain (pause, targets). No DOM access.
// The shapes are ChainControl, TargetsView and ControlChange of api.ts. The merge rule of a control write lives in
// control-merge.ts, because the overview store needs it; this file exports it again.
import type { Chain, ChainControl, ControlChange, TargetEntry, TargetsView } from './api';
import { ApiError, errorText, isSessionError } from './errors';
import { relativeTime } from './format';

export { CONTROL_CACHE_MS, CONTROL_HOLD_MS, mergeControl } from './control-merge';
export type { WrittenControl } from './control-merge';
export type { ChainControl, ControlChange, TargetsView } from './api';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The entries of the list in effect that a rule names. On a list chain, the full list. This is the only copy: the
 * controls feature imports it from here, because the targets line of a chain needs it too, and a file of lib/ must
 * not import a feature.
 */
export function effectiveList(targets: TargetsView): TargetEntry[] {
  if (!targets.rules) return targets.list;
  const deploy = new Set(targets.deploy);
  return targets.list.filter(entry => deploy.has(entry.address));
}

/**
 * The compact line of the chain block: what the targets allow, and whether an operator set the list here. On a rules
 * chain with a list set here, the line gives the part of the deploy contracts that stay allowed: `3 of 5`.
 */
export function targetsLine(targets: TargetsView): { text: string; setHere: boolean } {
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

/** The line at the top of the targets sheet: what the list does on this chain. */
export function scopeText(targets: TargetsView): string {
  switch (true) {
    case targets.rules && targets.deploy.length === 0:
      return 'The deploy config has no call rule for this chain, so no call is relayed.';
    case targets.rules:
      return 'A call must match a call rule of the deploy config and go to one of these contracts.';
    default:
      return 'This list takes the place of the allowed targets of the deploy config.';
  }
}

/** Who changed a control, and how long ago: `ops@miden.team, 4 min ago`. */
export function changeText(change: ControlChange, now: number): string {
  return `${change.operator}, ${relativeTime(change.at, now)}`;
}

/** The text of the attention line of a paused chain, after the chain name. */
export function pausedText(control: ChainControl, now: number): string {
  return control.pausedChange === null ? 'paused' : `paused by ${changeText(control.pausedChange, now)}`;
}

/** The text of a chain whose controls the Worker could not read. The chain card and the configuration use it. */
export const CONTROLS_UNREAD_TEXT = 'Could not read the controls';

/** The pause state of a paused chain: `Paused by ops@miden.team, 4 min ago`, or `Paused`. */
export function pausedByText(control: ChainControl, now: number): string {
  return control.pausedChange === null ? 'Paused' : `Paused by ${changeText(control.pausedChange, now)}`;
}

/** An action of a chain control: a button with words, an accessible name, and why it cannot start now. */
export interface ControlActionView {
  /** False: the button shows, but does nothing, and `reason` says why. */
  enabled: boolean;
  /** Why the action cannot start now. Null when it can. */
  reason: string | null;
  /** The visible words. */
  text: string;
  /** The accessible name, with the chain name. */
  label: string;
}

/**
 * The Pause or Resume action of a chain: the same on the chain card and on the row of the configuration. Null when the
 * Worker sends no controls (the action hides).
 */
export function pauseActionView(chain: Chain): (ControlActionView & { paused: boolean }) | null {
  if (chain.controlAbsent) return null;
  const paused = chain.control !== null && chain.control.paused;
  const text = paused ? 'Resume' : 'Pause';
  return {
    enabled: chain.control !== null,
    reason: chain.control === null ? CONTROLS_UNREAD_TEXT : null,
    text,
    label: `${text} deposits on ${chain.name}`,
    paused
  };
}

/** The Edit action of the targets of a chain (it opens the targets sheet). Null when the Worker sends no controls. */
export function targetsEditView(chain: Chain): ControlActionView | null {
  if (chain.controlAbsent) return null;
  return {
    enabled: chain.control !== null,
    reason: chain.control === null ? CONTROLS_UNREAD_TEXT : null,
    text: 'Edit',
    label: `Edit the targets of ${chain.name}`
  };
}

/** The last change of the switch, as a sentence: `Paused by ops@miden.team, 4 min ago.` */
export function lastPauseText(control: ChainControl, now: number): string {
  if (control.pausedChange === null) return 'No operator changed this switch yet.';
  const what = control.paused ? 'Paused' : 'Resumed';
  return `${what} by ${changeText(control.pausedChange, now)}.`;
}

/** Where the targets in effect come from, as a sentence. */
export function sourceText(targets: TargetsView, now: number): string {
  if (targets.source === 'dashboard') {
    return targets.change === null ? 'Set here.' : `Set here by ${changeText(targets.change, now)}.`;
  }
  return 'From the deploy config.';
}

/** What a reset to the deploy config gives. */
export function deployText(targets: TargetsView): string {
  switch (true) {
    case targets.rules && targets.deploy.length === 0:
      return 'A reset removes the list set here. No call is relayed after it.';
    case targets.rules:
      return 'A reset allows every contract of the call rules again and removes the labels set here.';
    case targets.deploy.length === 0:
      return 'The deploy config allows no contract.';
    default:
      return `The deploy config allows ${plural(targets.deploy.length, 'contract', 'contracts')}.`;
  }
}

/**
 * The text of a failed control write. A write that got no answer may or may not have changed the chain, so the text
 * says that, and the page reads the state again.
 */
export function writeErrorText(error: unknown): string {
  if (error instanceof ApiError && !isSessionError(error) && error.kind === 'network') {
    return (
      'The Worker did not answer, so the page cannot tell if the change was saved. The page reads the state ' +
      'again. Check it before you try again.'
    );
  }
  return errorText(error);
}

/** A control write that gets no answer in this time stops, and the page reads the state again. */
export const WRITE_TIMEOUT_MS = 30_000;

/**
 * Run a write with a time limit. When the limit ends, the write fails as an ApiError of kind `network`: the page
 * cannot tell if the Worker applied it.
 */
export async function writeWithTimeout<T>(
  write: (signal: AbortSignal) => Promise<T>,
  ms = WRITE_TIMEOUT_MS
): Promise<T> {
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
 */
export function outcomeUnknown(error: unknown): boolean {
  return error instanceof ApiError && (error.kind === 'network' || error.kind === 'shape');
}
