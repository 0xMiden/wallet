// The confirm dialog of the pause switch of a chain. Pause takes the chain away from the wallet, so the dialog says in
// plain words what happens, and its first focus is on Cancel: one stray click or Enter cannot pause a chain. Resume
// gives the chain back, so its dialog is shorter and its first focus is on Resume.
import { postPause } from './api.js';
import { el, setAttr, setText } from './dom.js';
import { SESSION_TEXT, isSessionError } from './errors.js';
import { lastPauseText, outcomeUnknown, writeErrorText, writeWithTimeout } from './control-model.js';
import { dialogById, mountModal, openModal } from './sheet.js';

/** @typedef {import('./api.js').Overview} Overview */
/** @typedef {import('./api.js').Chain} Chain */
/** @typedef {import('./api.js').ChainControl} ChainControl */

/**
 * @typedef {object} ControlHooks
 * @property {() => Overview | null} getOverview
 * @property {(error: unknown) => void} onSessionEnd
 * @property {(chainId: number, control: ChainControl) => void} onControl a write succeeded: show its answer now
 * @property {() => void} onActivity read the overview again
 * @property {(text: string) => void} announce a short result for the page live region
 */

/** @type {ControlHooks} */
let hooks = {
  getOverview: () => null,
  onSessionEnd: () => {},
  onControl: () => {},
  onActivity: () => {},
  announce: () => {}
};

/** @type {{ chainId: number, pause: boolean } | null} */
let target = null;
/** @type {'confirm' | 'sending' | 'failed' | 'session'} */
let phase = 'confirm';
/** @type {unknown} */
let failure = null;

/** @type {Record<string, HTMLElement>} */
const $ = {};

/** @param {string} id */
function byId(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`The page has no #${id}.`);
  return node;
}

/** @param {ControlHooks} next */
export function mountPause(next) {
  hooks = next;
  for (const id of ['pz-title', 'pz-body', 'pz-last', 'pz-message', 'pz-cancel', 'pz-confirm']) $[id] = byId(id);
  mountModal(dialogById('pause'), {
    canClose: () => phase !== 'sending',
    onClose: () => {
      target = null;
    }
  });
  $['pz-confirm'].addEventListener('click', onConfirm);
}

/** @returns {Chain | null} */
function chainOf(/** @type {number} */ chainId) {
  return hooks.getOverview()?.chains.find(chain => chain.chainId === chainId) ?? null;
}

/**
 * Open the dialog for a chain. It asks to pause a running chain and to resume a paused chain.
 * @param {number} chainId
 * @param {HTMLElement} opener
 */
export function openPause(chainId, opener) {
  const control = chainOf(chainId)?.control ?? null;
  if (control === null) return;
  target = { chainId, pause: !control.paused };
  phase = 'confirm';
  failure = null;
  openModal(dialogById('pause'), opener);
  render();
  // Pause: the first focus is on Cancel. Resume: on the action.
  (target.pause ? $['pz-cancel'] : $['pz-confirm']).focus();
}

async function onConfirm() {
  if (!target || phase === 'sending') return;
  if (phase === 'session') {
    window.location.reload();
    return;
  }
  const chain = chainOf(target.chainId);
  const control = chain?.control ?? null;
  if (!chain || control === null) return;
  if (control.paused === target.pause) {
    // Another operator made the same change: nothing to send.
    dialogById('pause').close();
    return;
  }
  const request = { chainId: target.chainId, paused: target.pause };
  const name = chain.name;
  phase = 'sending';
  failure = null;
  render();
  try {
    const answer = await writeWithTimeout(signal => postPause(request, signal));
    if (answer.chainId !== request.chainId) throw new Error('The answer names another chain.');
    hooks.onControl(answer.chainId, answer.control);
    hooks.announce(answer.control.paused ? `${name} is paused.` : `${name} is running again.`);
    phase = 'confirm';
    if (target && target.chainId === request.chainId) dialogById('pause').close();
  } catch (error) {
    failure = error;
    phase = isSessionError(error) ? 'session' : 'failed';
    if (isSessionError(error)) hooks.onSessionEnd(error);
    if (outcomeUnknown(error)) hooks.onActivity();
    hooks.announce(`Could not ${request.paused ? 'pause' : 'resume'} ${name}.`);
    render();
  }
}

/** Render again with a new overview, or a new time for "4 min ago". */
export function refreshPause() {
  if (target && dialogById('pause').open) render();
}

function render() {
  if (!target) return;
  const chain = chainOf(target.chainId);
  const control = chain?.control ?? null;
  const name = chain?.name ?? 'this chain';
  const pause = target.pause;
  setText($['pz-title'], pause ? `Pause ${name}` : `Resume ${name}`);
  const points = pause
    ? [
        `Wallet users cannot deposit through ${name}. The wallet shows that the chain is not supported.`,
        'Relays that are pending now still finish.',
        `The dashboard and the rebalance still work for ${name}.`,
        `Every Worker instance stops ${name} within 10 seconds.`
      ]
    : [`Wallet users can deposit through ${name} again.`, 'Every Worker instance uses the change within 10 seconds.'];
  const body = $['pz-body'];
  if (body.textContent !== points.join('')) body.replaceChildren(...points.map(point => el('li', null, point)));
  setText($['pz-last'], control === null ? '' : lastPauseText(control, Date.now()));

  const message = $['pz-message'];
  const button = $['pz-confirm'];
  let label = pause ? `Pause ${name}` : `Resume ${name}`;
  let disabled = false;
  message.dataset.tone = '';
  switch (phase) {
    case 'sending':
      label = pause ? 'Pausing' : 'Resuming';
      disabled = true;
      setText(message, '');
      break;
    case 'failed':
      if (control !== null && control.paused === pause) {
        // The write got no clear answer, but the overview read after it shows the change.
        message.dataset.tone = 'ok';
        setText(message, `The page read the state again: ${name} is ${pause ? 'paused' : 'running'} now.`);
        label = 'Close';
      } else {
        message.dataset.tone = 'critical';
        setText(message, writeErrorText(failure));
        label = 'Try again';
      }
      break;
    case 'session':
      message.dataset.tone = 'critical';
      setText(message, SESSION_TEXT);
      label = 'Reload page';
      break;
    default:
      if (control === null) {
        message.dataset.tone = 'low';
        setText(message, 'Could not read the controls of this chain. Close this and try again later.');
        disabled = true;
      } else if (control.paused === pause) {
        setText(message, `${name} is already ${pause ? 'paused' : 'running'}. Nothing to change.`);
        label = 'Close';
      } else {
        setText(message, '');
      }
  }
  setText(button, label);
  setAttr(button, 'aria-disabled', disabled ? 'true' : null);
  button.classList.toggle('is-pending', phase === 'sending');
  setAttr($['pz-cancel'], 'aria-disabled', phase === 'sending' ? 'true' : null);
}
