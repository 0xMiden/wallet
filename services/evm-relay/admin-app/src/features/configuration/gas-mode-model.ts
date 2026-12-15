// The views of the gas mode card and of the gas mode dialog. Pure: the card and the dialog only render them.
//
// The rules (the contract is GasModeView of src/admin/contract.ts):
// - One gas mode applies to every chain. The mode in effect is the value set here when there is one, else GAS_MODE of
//   the deploy config.
// - `deduct` needs values that `sponsor` does not. While `deductAvailable` is false, the page offers no change to
//   `deduct`, and the card says why (`deductProblem`). `sponsor` is always available.
// - "Reset to deploy config" removes the value set here (`mode: null`). The page offers it only while a value is set.
// - A Worker that sends no `gasMode` field cannot change the mode: the card shows the mode and no action.
// - The write: the same phases, messages and session rule as the pause dialog (pause-model.ts).
import type { GasMode, GasModeView } from '../../lib/api';
import { writeErrorText } from '../../lib/control-model';
import { SESSION_TEXT, SIGN_IN_LABEL } from '../../lib/errors';
import { relativeTime } from '../../lib/format';
import { modeSentence, modeText } from '../../lib/gas-mode';

export const GAS_MODES: readonly GasMode[] = ['sponsor', 'deduct'];

/** The sentence of a Worker that sends no `gasMode` field. */
export const OLD_WORKER_TEXT = 'This Worker cannot change the gas mode from the dashboard yet. Deploy a new version.';

/** The sentence that each change of the mode in effect shows before the operator confirms it. */
export const QUOTE_RULE_TEXT =
  'New quotes use the new mode at once. A batch that a wallet quoted in the old mode can be refused; the wallet then asks for a new quote.';

/** What the button of a mode does: change to it, nothing (it is in effect), or nothing for a reason. */
export type GasModeOptionAction =
  | { kind: 'set'; label: string }
  | { kind: 'current' }
  | { kind: 'blocked'; reason: string };

export interface GasModeOption {
  mode: GasMode;
  name: string;
  sentence: string;
  /** The mode is in effect now. */
  inEffect: boolean;
  /** The deploy config sets this mode (GAS_MODE). */
  fromDeploy: boolean;
  action: GasModeOptionAction;
}

export type GasModeCardView =
  | {
      kind: 'read-only';
      /** The mode as the Worker sends it, in words. */
      modeText: string;
      line: string;
    }
  | {
      kind: 'ready';
      options: GasModeOption[];
      /** Where the mode in effect comes from: "From the deploy config." or "Set here by …". */
      sourceText: string;
      /** The last change on the dashboard when the deploy config applies (a reset), else null. */
      lastText: string | null;
      /** Null: no value is set here, so there is nothing to reset. */
      reset: { label: string; hint: string } | null;
    };

function sourceText(view: GasModeView, now: number): string {
  if (view.source === 'deploy') return 'From the deploy config.';
  if (view.change === null) return 'Set here.';
  return `Set here by ${view.change.by}, ${relativeTime(view.change.at, now)}.`;
}

function optionAction(view: GasModeView, mode: GasMode): GasModeOptionAction {
  if (mode === view.effective) return { kind: 'current' };
  if (mode === 'deduct' && view.deductProblem !== null) return { kind: 'blocked', reason: view.deductProblem };
  return { kind: 'set', label: `Use ${modeText(mode)}` };
}

/** The card. `gasMode: null`: a Worker that sends no `gasMode` field. */
export function gasModeCardView(mode: string, gasMode: GasModeView | null, now: number): GasModeCardView {
  if (gasMode === null) return { kind: 'read-only', modeText: modeText(mode), line: OLD_WORKER_TEXT };
  const options = GAS_MODES.map(option => ({
    mode: option,
    name: modeText(option),
    sentence: modeSentence(option),
    inEffect: option === gasMode.effective,
    fromDeploy: option === gasMode.deploy,
    action: optionAction(gasMode, option)
  }));
  const lastText =
    gasMode.source === 'deploy' && gasMode.change !== null
      ? `Last change: reset by ${gasMode.change.by}, ${relativeTime(gasMode.change.at, now)}.`
      : null;
  const reset =
    gasMode.source === 'dashboard'
      ? { label: 'Reset to deploy config', hint: `The deploy config sets ${modeText(gasMode.deploy)}.` }
      : null;
  // An outage of the gas mode (gasModeOutage of lib/gas-mode.ts) shows as a notice of the page, on every tab.
  return { kind: 'ready', options, sourceText: sourceText(gasMode, now), lastText, reset };
}

/** `confirm`: the operator decides. `sending`: the request is out. `failed`: it failed. `session`: the session ended. */
export type GasModePhase = 'confirm' | 'sending' | 'failed' | 'session';

/** `ok`: the state shows the change. `critical`: a failure. `low`: the dialog cannot act. `muted`: a fact. */
export type GasModeMessageTone = 'ok' | 'critical' | 'low' | 'muted';

/** What the main action does: send the write, close the dialog, start a new sign-in, or nothing (disabled). */
export type GasModeAction = 'send' | 'close' | 'sign-in' | 'none';

export interface GasModeDialogInput {
  /** The request: a mode, or null to reset to the deploy config. Fixed when the dialog opens. */
  target: GasMode | null;
  phase: GasModePhase;
  failure: unknown;
  /** The gas mode now, or null when the Worker sends none (or no overview is on the page). */
  gasMode: GasModeView | null;
}

export interface GasModeDialogView {
  title: string;
  /** What happens, one sentence each. */
  points: string[];
  message: { tone: GasModeMessageTone; text: string } | null;
  confirmLabel: string;
  action: GasModeAction;
  busy: boolean;
}

/** The mode in effect after the request. */
function modeAfter(target: GasMode | null, view: GasModeView): GasMode {
  return target ?? view.deploy;
}

/** The request is done: the mode in effect and the source are what the request asks for. */
export function gasModeApplied(target: GasMode | null, view: GasModeView): boolean {
  return target === null ? view.source === 'deploy' : view.source === 'dashboard' && view.effective === target;
}

function points(target: GasMode | null, view: GasModeView | null): string[] {
  if (view === null) return target === null ? [] : [modeSentence(target)];
  const after = modeAfter(target, view);
  const changes = after !== view.effective;
  const what = `${modeText(after)}: ${modeSentence(after)}`;
  const list = target === null ? [`The deploy config sets ${what}`] : [what];
  list.push(changes ? QUOTE_RULE_TEXT : `The mode in effect stays ${modeText(after)}.`);
  if (target === null) list.push('From now on, the gas mode follows GAS_MODE of each deploy.');
  else list.push('The value stays set here after a deploy, until an operator resets it.');
  return list;
}

/** The result of a write that succeeded, for the toast and the screen reader. */
export function gasModeDoneText(view: GasModeView): string {
  return view.source === 'deploy'
    ? `The gas mode follows the deploy config: ${modeText(view.effective)}.`
    : `The gas mode is ${modeText(view.effective)}.`;
}

export function gasModeDialogView(input: GasModeDialogInput): GasModeDialogView {
  const { target, phase, failure, gasMode } = input;
  const label = target === null ? 'Reset' : `Use ${modeText(target)}`;
  const view: GasModeDialogView = {
    title: target === null ? 'Reset the gas mode to the deploy config' : `Use ${modeText(target)} mode`,
    points: points(target, gasMode),
    message: null,
    confirmLabel: label,
    action: 'send',
    busy: false
  };
  switch (phase) {
    case 'sending':
      return { ...view, confirmLabel: 'Saving', action: 'none', busy: true };
    case 'failed':
      if (gasMode !== null && gasModeApplied(target, gasMode)) {
        // The write got no clear answer, but the overview read after it shows the change.
        const text = `The page read the state again: ${gasModeDoneText(gasMode)}`;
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
  if (gasMode === null) return { ...view, message: { tone: 'low', text: OLD_WORKER_TEXT }, action: 'none' };
  if (target === 'deduct' && gasMode.deductProblem !== null) {
    return { ...view, message: { tone: 'low', text: gasMode.deductProblem }, action: 'none' };
  }
  if (gasModeApplied(target, gasMode)) {
    // Another operator made the same change: nothing to send.
    const text =
      target === null
        ? 'The gas mode already follows the deploy config. Nothing to change.'
        : `The gas mode is already ${modeText(target)}. Nothing to change.`;
    return { ...view, message: { tone: 'muted', text }, confirmLabel: 'Close', action: 'close' };
  }
  return view;
}
