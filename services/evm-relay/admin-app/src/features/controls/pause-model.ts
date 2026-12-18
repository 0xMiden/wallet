// The view of the pause dialog: its title, its points, its message and its action, for each phase of the write.
// Pure: no DOM access.
import type { ChainControl } from '../../lib/api';
import { lastPauseText, writeErrorText } from '../../lib/control-model';
import { SESSION_TEXT, SIGN_IN_LABEL } from '../../lib/errors';

/** `confirm`: the operator decides. `sending`: the request is out. `failed`: it failed. `session`: the session ended. */
export type PausePhase = 'confirm' | 'sending' | 'failed' | 'session';

/** `ok`: the state shows the change. `critical`: a failure. `low`: the dialog cannot act. `muted`: a fact. */
export type PauseMessageTone = 'ok' | 'critical' | 'low' | 'muted';

/** What the main action does: send the write, close the dialog, start a new sign-in, or nothing (disabled). */
export type PauseAction = 'send' | 'close' | 'sign-in' | 'none';

export interface PauseViewInput {
  /** True: the dialog asks to pause. False: to resume. The direction is fixed when the dialog opens. */
  pause: boolean;
  phase: PausePhase;
  failure: unknown;
  /** The control of the chain now, or null when the page could not read it. */
  control: ChainControl | null;
  /** The chain name, or null when the chain is not in the overview now. */
  name: string | null;
  now: number;
}

export interface PauseView {
  title: string;
  /** What happens, one sentence each. */
  points: string[];
  /** Who changed the switch last, and when. Empty when the control is not known. */
  last: string;
  message: { tone: PauseMessageTone; text: string } | null;
  confirmLabel: string;
  action: PauseAction;
  /** The request is out: the action shows a spinner and the dialog cannot close. */
  busy: boolean;
}

/** The points of the dialog: what the change does, in plain words. */
export function pausePoints(pause: boolean, name: string): string[] {
  return pause
    ? [
        `Wallet users cannot deposit through ${name}. The wallet shows that the chain is not supported.`,
        'Relays that are pending now still finish.',
        `The dashboard and the rebalance still work for ${name}.`,
        `Every Worker instance stops ${name} within 10 seconds.`
      ]
    : [`Wallet users can deposit through ${name} again.`, 'Every Worker instance uses the change within 10 seconds.'];
}

/** The result of a write that succeeded, for the toast and the screen reader. */
export function pauseDoneText(paused: boolean, name: string): string {
  return paused ? `${name} is paused.` : `${name} is running again.`;
}

export function pauseView(input: PauseViewInput): PauseView {
  const { pause, phase, failure, control } = input;
  const name = input.name ?? 'this chain';
  const view: PauseView = {
    title: pause ? `Pause ${name}` : `Resume ${name}`,
    points: pausePoints(pause, name),
    last: control === null ? '' : lastPauseText(control, input.now),
    message: null,
    confirmLabel: pause ? `Pause ${name}` : `Resume ${name}`,
    action: 'send',
    busy: false
  };
  switch (phase) {
    case 'sending':
      return { ...view, confirmLabel: pause ? 'Pausing' : 'Resuming', action: 'none', busy: true };
    case 'failed':
      if (control !== null && control.paused === pause) {
        // The write got no clear answer, but the overview read after it shows the change.
        const text = `The page read the state again: ${name} is ${pause ? 'paused' : 'running'} now.`;
        return { ...view, message: { tone: 'ok', text }, confirmLabel: 'Close', action: 'close' };
      }
      return { ...view, message: { tone: 'critical', text: writeErrorText(failure) }, confirmLabel: 'Try again' };
    case 'session':
      return {
        ...view,
        message: { tone: 'critical', text: SESSION_TEXT },
        confirmLabel: SIGN_IN_LABEL,
        action: 'sign-in'
      };
    default:
      break;
  }
  if (control === null) {
    const text = 'Could not read the controls of this chain. Close this and try again later.';
    return { ...view, message: { tone: 'low', text }, action: 'none' };
  }
  if (control.paused === pause) {
    // Another operator made the same change: nothing to send.
    const text = `${name} is already ${pause ? 'paused' : 'running'}. Nothing to change.`;
    return { ...view, message: { tone: 'muted', text }, confirmLabel: 'Close', action: 'close' };
  }
  return view;
}
