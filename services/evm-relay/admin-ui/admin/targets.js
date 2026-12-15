// The targets sheet: the contracts that a relayed batch can call on one chain. The operator edits a draft, sees a
// summary of the change, then confirms it. The draft of each chain stays in memory until it is saved or discarded,
// so a closed sheet, a failed request or a refresh does not lose it.
//
// The sheet has two forms, the same as the draft (targets-model.js):
// - A chain with call rules: one row for each contract of the deploy config, with a label and Turn off / Turn on.
// - A chain with `allowedTargets`: a free list. The operator adds, labels and removes any address.
import { postTargets } from './api.js';
import { el, setAttr, setLink, setText } from './dom.js';
import { SESSION_TEXT, isSessionError } from './errors.js';
import { ADDRESS_RE, explorerUrl, shortHex } from './format.js';
import {
  deployText,
  outcomeUnknown,
  scopeText,
  sourceText,
  writeErrorText,
  writeWithTimeout
} from './control-model.js';
import { dialogById, mountModal, openModal } from './sheet.js';
import {
  MAX_TARGETS,
  changeSummary,
  checkDraft,
  draftChanged,
  initialDraft,
  lastContractText,
  reduceDraft,
  rowIsActive,
  saveRequest,
  targetsKey
} from './targets-model.js';

/** @typedef {import('./api.js').Chain} Chain */
/** @typedef {import('./api.js').ChainControl} ChainControl */
/** @typedef {import('./targets-model.js').Draft} Draft */
/** @typedef {import('./targets-model.js').DraftRow} DraftRow */
/** @typedef {import('./targets-model.js').DraftEvent} DraftEvent */
/** @typedef {import('./targets-model.js').TargetEntry} TargetEntry */
/** @typedef {import('./pause.js').ControlHooks} ControlHooks */

/** @type {ControlHooks} */
let hooks = {
  getOverview: () => null,
  onSessionEnd: () => {},
  onControl: () => {},
  onActivity: () => {},
  announce: () => {}
};

/** @type {number | null} */
let chainId = null;
/** @type {Map<number, Draft>} the unsaved draft of each chain */
const drafts = new Map();
/**
 * `edit`: the operator edits. `review`: the summary shows, the rows do not change. `saving`: the request is out.
 * `failed`: the request failed; the summary stays. `session`: the Access session ended.
 * @type {'edit' | 'review' | 'saving' | 'failed' | 'session'}
 */
let mode = 'edit';
/** @type {TargetEntry[] | 'reset' | null} what the review sends; `reset` sends `targets: null` */
let pending = null;
/** @type {unknown} */
let failure = null;
/** The result of the last save, until the next change. */
let savedText = '';
/** A message of the edit mode, such as the count of problems after a Save. */
let editText = '';

/** @type {Record<string, HTMLElement>} */
const $ = {};

/**
 * @typedef {object} RowView
 * @property {HTMLElement} li
 * @property {HTMLElement} addr
 * @property {HTMLInputElement | null} addressInput
 * @property {HTMLInputElement} labelInput
 * @property {HTMLElement} note the state of a row that has no label field: removed, not allowed, or stale
 * @property {HTMLButtonElement} action
 * @property {HTMLElement} error
 */

/** @type {Map<number, RowView>} */
const rowViews = new Map();

/** @param {string} id */
function byId(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`The page has no #${id}.`);
  return node;
}

/** @param {ControlHooks} next */
export function mountTargets(next) {
  hooks = next;
  for (const id of [
    'tg-sub',
    'tg-scope',
    'tg-source',
    'tg-changed',
    'tg-changed-text',
    'tg-changed-discard',
    'tg-list-title',
    'tg-count',
    'tg-empty',
    'tg-rows',
    'tg-list-error',
    'tg-add',
    'tg-deploy',
    'tg-deploy-text',
    'tg-deploy-list',
    'tg-reset',
    'tg-review',
    'tg-summary',
    'tg-discard',
    'tg-warning',
    'tg-message',
    'tg-back',
    'tg-save'
  ]) {
    $[id] = byId(id);
  }
  mountModal(dialogById('targets'), {
    canClose: () => mode !== 'saving',
    onClose: () => {
      // A review that was not sent goes back to the edit mode; the draft stays for the next open.
      if (mode === 'review' || mode === 'failed') mode = 'edit';
      pending = null;
      savedText = '';
      editText = '';
    }
  });
  $['tg-rows'].addEventListener('input', onRowInput);
  $['tg-rows'].addEventListener('focusout', onRowBlur);
  $['tg-rows'].addEventListener('click', onRowClick);
  $['tg-add'].addEventListener('click', onAdd);
  $['tg-reset'].addEventListener('click', onReset);
  $['tg-save'].addEventListener('click', onSave);
  $['tg-back'].addEventListener('click', onBack);
  $['tg-discard'].addEventListener('click', onDiscard);
  $['tg-changed-discard'].addEventListener('click', onDiscard);
}

/** @returns {Chain | null} */
function chain() {
  if (chainId === null) return null;
  return hooks.getOverview()?.chains.find(item => item.chainId === chainId) ?? null;
}

/** @returns {ChainControl | null} */
function control() {
  return chain()?.control ?? null;
}

/** @returns {Draft | null} */
function draft() {
  return chainId === null ? null : drafts.get(chainId) ?? null;
}

/** @param {DraftEvent} event */
function dispatch(event) {
  const current = draft();
  if (chainId === null || current === null) return;
  drafts.set(chainId, reduceDraft(current, event));
  savedText = '';
  render();
}

/**
 * True when the element can take the focus now: it shows, and it is not disabled.
 * @param {Element} node
 */
function canFocus(node) {
  if (!(node instanceof HTMLElement) || node.hidden) return false;
  if ((node instanceof HTMLInputElement || node instanceof HTMLButtonElement) && node.disabled) return false;
  return node.getClientRects().length > 0;
}

/**
 * Put the focus on the first control of the list: a field, else Add a contract, else a row action, else Close.
 */
function focusStart() {
  const rows = $['tg-rows'];
  const field = [...rows.querySelectorAll('input')].find(canFocus);
  const button = [...rows.querySelectorAll('button')].find(canFocus);
  const close = dialogById('targets').querySelector('[data-close]');
  const target = field ?? (canFocus($['tg-add']) ? $['tg-add'] : null) ?? button ?? close;
  if (target instanceof HTMLElement) target.focus();
}

/**
 * Open the sheet of a chain. An unsaved draft of the chain comes back.
 * @param {number} id
 * @param {HTMLElement} opener
 */
export function openTargets(id, opener) {
  if (mode === 'saving' && chainId !== id) return;
  chainId = id;
  const current = control();
  if (current === null) return;
  if (!drafts.has(id)) drafts.set(id, initialDraft(current.targets));
  if (mode !== 'saving') mode = 'edit';
  failure = null;
  savedText = '';
  editText = '';
  openModal(dialogById('targets'), opener);
  render();
  focusStart();
}

/** Render again with a new overview, or a new time for "4 min ago". */
export function refreshTargets() {
  if (chainId !== null && dialogById('targets').open) render();
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Events                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/** @param {Event} event */
function onRowInput(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || mode !== 'edit') return;
  const key = Number(input.dataset.key);
  switch (input.dataset.field) {
    case 'address':
      dispatch({ type: 'address', key, value: input.value });
      break;
    case 'label':
      dispatch({ type: 'label', key, value: input.value });
      break;
    default:
      break;
  }
}

/** @param {FocusEvent} event */
function onRowBlur(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const field = input.dataset.field;
  if (field !== 'address' && field !== 'label') return;
  dispatch({ type: 'touch', key: Number(input.dataset.key), field });
}

/** @param {MouseEvent} event */
function onRowClick(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement) || mode !== 'edit') return;
  const button = target.closest('button[data-key]');
  if (!(button instanceof HTMLButtonElement)) return;
  const key = Number(button.dataset.key);
  const current = draft();
  const row = current?.rows.find(item => item.key === key);
  if (!current || !row) return;
  if (current.rules) {
    toggleRule(row);
    return;
  }
  if (row.removed) {
    dispatch({ type: 'restore', key });
    rowViews.get(key)?.action.focus();
    return;
  }
  const index = current.rows.indexOf(row);
  dispatch({ type: 'remove', key });
  // The focus goes to the same row when it stays (a removed row of the list), else to the next row, else to Add.
  const stays = rowViews.get(key);
  if (stays && stays.li.isConnected) {
    stays.action.focus();
    return;
  }
  const after = draft()?.rows[index] ?? null;
  const next = after ? rowViews.get(after.key) : null;
  (next ? next.addressInput ?? next.labelInput : $['tg-add']).focus();
}

/**
 * Turn a contract of the call rules off or on. The button stays in its place, so the focus stays on it. The draft
 * refuses to turn off the last allowed contract; the row then shows why, and the live region says it.
 * @param {DraftRow} row
 */
function toggleRule(row) {
  if (row.stale) return;
  dispatch({ type: row.removed ? 'on' : 'off', key: row.key });
  const view = chain();
  if (draft()?.refused === row.key && view !== null) hooks.announce(lastContractText(view.name));
  rowViews.get(row.key)?.action.focus();
}

function onAdd() {
  const current = draft();
  if (!current || current.rules || mode !== 'edit') return;
  if (current.rows.filter(rowIsActive).length >= MAX_TARGETS) return;
  dispatch({ type: 'add' });
  const rows = draft()?.rows ?? [];
  const last = rows[rows.length - 1];
  if (last) rowViews.get(last.key)?.addressInput?.focus();
}

function onReset() {
  const current = control();
  if (!current || current.targets.source !== 'dashboard' || mode !== 'edit') return;
  pending = 'reset';
  mode = 'review';
  failure = null;
  editText = '';
  render();
  $['tg-review'].focus();
}

function onSave() {
  switch (mode) {
    case 'session':
      window.location.reload();
      return;
    case 'saving':
      return;
    case 'review':
    case 'failed':
      send();
      return;
    default:
      break;
  }
  const current = draft();
  const view = chain();
  const ctl = view?.control ?? null;
  if (!current || !view || !ctl || !draftChanged(current)) return;
  dispatch({ type: 'attempt' });
  const checked = checkDraft(draft() ?? current, {
    canReset: ctl.targets.source === 'dashboard',
    chainName: view.name
  });
  if (checked.targets === null) {
    const count = checked.problems;
    editText = `Fix ${count === 1 ? 'the problem' : `the ${count} problems`} in the list before you save.`;
    render();
    focusFirstProblem(checked);
    return;
  }
  pending = saveRequest(current, ctl.targets, checked.targets);
  mode = 'review';
  editText = '';
  render();
  $['tg-review'].focus();
}

/** @param {ReturnType<typeof checkDraft>} checked */
function focusFirstProblem(checked) {
  for (const [key, problem] of checked.rows) {
    const view = rowViews.get(key);
    if (!view) continue;
    const input = problem.address !== null ? view.addressInput : view.labelInput;
    if (input) {
      input.focus();
      return;
    }
  }
  focusStart();
}

function onBack() {
  if (mode !== 'review' && mode !== 'failed') return;
  mode = 'edit';
  pending = null;
  failure = null;
  render();
  $['tg-save'].focus();
}

function onDiscard() {
  const current = control();
  if (chainId === null || current === null || mode === 'saving') return;
  drafts.set(chainId, initialDraft(current.targets));
  mode = 'edit';
  pending = null;
  failure = null;
  editText = '';
  render();
  focusStart();
}

async function send() {
  const id = chainId;
  const view = chain();
  if (id === null || view === null || pending === null) return;
  const request = { chainId: id, targets: pending === 'reset' ? null : pending };
  const name = view.name;
  mode = 'saving';
  failure = null;
  render();
  try {
    const answer = await writeWithTimeout(signal => postTargets(request, signal));
    if (answer.chainId !== id) throw new Error('The answer names another chain.');
    hooks.onControl(id, answer.control);
    drafts.set(id, initialDraft(answer.control.targets));
    mode = 'edit';
    pending = null;
    savedText = 'Saved. Every Worker instance uses the new list within 10 seconds.';
    hooks.announce(`The targets of ${name} are saved.`);
  } catch (error) {
    failure = error;
    mode = isSessionError(error) ? 'session' : 'failed';
    if (isSessionError(error)) hooks.onSessionEnd(error);
    if (outcomeUnknown(error)) hooks.onActivity();
    hooks.announce(`Could not save the targets of ${name}.`);
  }
  if (chainId === id) render();
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Rendering                                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

function render() {
  const view = chain();
  const current = draft();
  const ctl = view?.control ?? null;
  if (view === null || current === null || ctl === null) return;
  const now = Date.now();
  const targets = ctl.targets;
  const locked = mode !== 'edit';
  const canReset = targets.source === 'dashboard';
  const rules = current.rules;

  setText($['tg-sub'], `Contracts that a relayed batch can call on ${view.name}`);
  setText($['tg-scope'], scopeText(targets));
  setText($['tg-source'], sourceText(targets, now));

  // The list in effect changed after the draft started: say so, and keep the draft.
  const moved = current.base !== targetsKey(targets) && draftChanged(current);
  $['tg-changed'].hidden = !moved || mode === 'saving';
  setText(
    $['tg-changed-text'],
    'The list in effect changed after you started to edit. Your changes are not saved. ' +
      'Compare them with the list in effect, or discard them.'
  );
  if (!draftChanged(current) && current.base !== targetsKey(targets)) {
    // Nothing to keep: follow the list in effect.
    drafts.set(view.chainId, initialDraft(targets));
    render();
    return;
  }

  const checked = checkDraft(current, { canReset, chainName: view.name });
  const ruleCount = current.rows.filter(row => !row.stale).length;
  setText($['tg-list-title'], rules ? 'Contracts of the call rules' : 'Allowed contracts');
  let countText = `${checked.count} of ${MAX_TARGETS}`;
  if (rules) countText = ruleCount === 0 ? '' : `${checked.count} of ${ruleCount} allowed`;
  setText($['tg-count'], countText);

  const emptyText = listEmptyText(current, ruleCount);
  setText($['tg-empty'], emptyText);
  $['tg-empty'].hidden = emptyText === '';
  renderRows(view, current, checked, locked);
  setText($['tg-list-error'], current.attempted && checked.list !== null ? checked.list : '');

  const full = checked.count >= MAX_TARGETS;
  $['tg-add'].hidden = rules;
  setAttr($['tg-add'], 'aria-disabled', locked || full ? 'true' : null);
  setText($['tg-add'], full ? `The list is full (${MAX_TARGETS})` : 'Add a contract');

  // A rules chain shows each contract of the deploy config as a row, so the deploy section shows only the reset.
  $['tg-deploy'].hidden = rules && !canReset;
  setText($['tg-deploy-text'], deployText(targets));
  renderDeployList(view, targets.deploy, canReset && !rules);
  $['tg-reset'].hidden = !canReset;
  setAttr($['tg-reset'], 'aria-disabled', locked ? 'true' : null);

  renderFooter(view, current, checked);
}

/**
 * The sentence in place of an empty list, or ''.
 * @param {Draft} current
 * @param {number} ruleCount the rows that are contracts of the call rules
 */
function listEmptyText(current, ruleCount) {
  switch (true) {
    case current.rules && ruleCount === 0:
      return 'You cannot allow a contract here. To allow calls on this chain, add a call rule to the deploy config.';
    case !current.rules && current.rows.length === 0:
      return 'No contract is allowed now, so no call is relayed. Add a contract to allow calls.';
    default:
      return '';
  }
}

/**
 * @param {Chain} view
 * @param {Draft} current
 * @param {ReturnType<typeof checkDraft>} checked
 * @param {boolean} locked
 */
function renderRows(view, current, checked, locked) {
  const order = [];
  for (const row of current.rows) {
    const needsInput = !current.rules && row.origin === null;
    let rowView = rowViews.get(row.key);
    if (!rowView || (rowView.addressInput !== null) !== needsInput) {
      rowView = buildRow(row, needsInput);
      rowViews.set(row.key, rowView);
    }
    updateRow(rowView, row, view, current, checked.rows.get(row.key) ?? null, locked);
    order.push(rowView.li);
  }
  for (const [key, rowView] of rowViews) {
    if (!order.includes(rowView.li)) rowViews.delete(key);
  }
  const list = $['tg-rows'];
  const same = order.length === list.children.length && order.every((li, i) => list.children[i] === li);
  if (!same) list.replaceChildren(...order);
}

/**
 * @param {DraftRow} row
 * @param {boolean} needsInput a new row of a list chain: the operator types its address
 * @returns {RowView}
 */
function buildRow(row, needsInput) {
  const key = String(row.key);
  const errorId = `tg-e-${key}`;
  const addr = el('div', { class: 'tg-addr' });
  /** @type {HTMLInputElement | null} */
  let addressInput = null;
  if (needsInput) {
    const input = el('input', {
      id: `tg-a-${key}`,
      class: 'tg-input mono',
      type: 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '0x…',
      'data-key': key,
      'data-field': 'address',
      'aria-describedby': errorId
    });
    if (input instanceof HTMLInputElement) addressInput = input;
    addr.append(el('label', { class: 'visually-hidden', for: `tg-a-${key}` }, 'Address of the new contract'), input);
  }
  const labelNode = el('input', {
    id: `tg-l-${key}`,
    class: 'tg-input',
    type: 'text',
    autocomplete: 'off',
    placeholder: 'Label (optional)',
    'data-key': key,
    'data-field': 'label',
    'aria-describedby': errorId
  });
  if (!(labelNode instanceof HTMLInputElement)) throw new Error('A label field is not an input.');
  const labelFor = el('label', { class: 'visually-hidden', for: `tg-l-${key}` });
  const note = el('span', { class: 'tg-note' });
  const action = el('button', { type: 'button', class: 'text-button', 'data-key': key, 'aria-describedby': errorId });
  if (!(action instanceof HTMLButtonElement)) throw new Error('A row action is not a button.');
  const error = el('p', { id: errorId, class: 'field-error tg-error' });
  const li = el(
    'li',
    { class: 'tg-row' },
    addr,
    el('div', { class: 'tg-label' }, labelFor, labelNode, note),
    el('div', { class: 'tg-action' }, action),
    error
  );
  return { li, addr, addressInput, labelInput: labelNode, note, action, error };
}

/**
 * @param {RowView} rowView
 * @param {DraftRow} row
 * @param {Chain} view
 * @param {Draft} current
 * @param {{ address: string | null, label: string | null } | null} problem
 * @param {boolean} locked
 */
function updateRow(rowView, row, view, current, problem, locked) {
  const isNew = rowView.addressInput !== null;
  rowView.li.dataset.state = current.rules ? ruleState(row) : listState(row);
  const short = shortHex(isNew ? row.address.trim() || 'new contract' : row.address, 6, 4);
  if (!isNew) {
    const url = explorerUrl(view.explorerAddressUrl, row.address, ADDRESS_RE);
    setLink(rowView.addr, url, row.address, url === null ? row.address : `Open ${row.address} in the explorer`);
  }
  if (rowView.addressInput) {
    if (rowView.addressInput.value !== row.address) rowView.addressInput.value = row.address;
    rowView.addressInput.disabled = locked;
  }
  const labelInput = rowView.labelInput;
  if (labelInput.value !== row.label) labelInput.value = row.label;
  labelInput.disabled = locked;
  labelInput.hidden = row.removed;
  const labelFor = labelInput.previousElementSibling;
  if (labelFor) setText(labelFor, `Label of ${short}`);

  const note = noteOf(row, current.rules);
  setText(rowView.note, note.text);
  rowView.note.dataset.tone = note.tone;
  rowView.note.hidden = !row.removed;

  const actionText = actionTextOf(row, current.rules);
  setText(rowView.action, actionText);
  setAttr(rowView.action, 'aria-label', `${row.removed && !current.rules ? 'Keep' : actionText} ${short}`);
  setAttr(rowView.action, 'aria-disabled', locked ? 'true' : null);
  rowView.action.hidden = row.stale;

  // An address problem shows after the operator left the field or tried to save; a label problem shows at once,
  // because only typing can make one. A refusal to turn off the last contract shows until the next change.
  const addressText = problem === null ? null : problem.address;
  const labelText = problem === null ? null : problem.label;
  const showAddress = addressText !== null && (current.attempted || row.touched.address);
  const showLabel = labelText !== null;
  const texts = [];
  if (showAddress) texts.push(addressText);
  if (showLabel) texts.push(labelText);
  if (current.refused === row.key) texts.push(lastContractText(view.name));
  setText(rowView.error, texts.join(' '));
  rowView.error.hidden = texts.length === 0;
  if (rowView.addressInput) setAttr(rowView.addressInput, 'aria-invalid', showAddress ? 'true' : null);
  setAttr(labelInput, 'aria-invalid', showLabel ? 'true' : null);
}

/**
 * The text of the row state that takes the place of the label field.
 * @param {DraftRow} row
 * @param {boolean} rules
 * @returns {{ text: string, tone: 'low' | 'muted' }}
 */
function noteOf(row, rules) {
  switch (true) {
    case !rules:
      return { text: 'Removed. Save to stop deposits through it.', tone: 'low' };
    case row.stale:
      return { text: 'No rule names this contract now. It has no effect.', tone: 'muted' };
    case row.origin !== null:
      // One line only, so the row keeps its height. The footer warns that deposits through it stop.
      return { text: 'Not allowed after you save.', tone: 'low' };
    default:
      return { text: 'Not allowed.', tone: 'muted' };
  }
}

/** @param {DraftRow} row @param {boolean} rules */
function actionTextOf(row, rules) {
  if (rules) return row.removed ? 'Turn on' : 'Turn off';
  return row.removed ? 'Undo' : 'Remove';
}

/** @param {DraftRow} row */
function listState(row) {
  if (row.removed) return 'removed';
  if (row.origin === null) return 'new';
  return row.label.trim() === (row.origin.label ?? '') ? 'kept' : 'relabelled';
}

/**
 * The state of a contract of the call rules: `off` and `on` when it does not change, `turned-off` and `turned-on`
 * when the save changes it, `relabelled` for an allowed contract with a new label, `stale` when no rule names it.
 * @param {DraftRow} row
 */
function ruleState(row) {
  switch (true) {
    case row.stale:
      return 'stale';
    case row.removed:
      return row.origin === null ? 'off' : 'turned-off';
    case row.origin === null:
      return 'turned-on';
    default:
      return row.label.trim() === (row.origin.label ?? '') ? 'kept' : 'relabelled';
  }
}

/**
 * The addresses that a reset gives, while the list in effect was set here.
 * @param {Chain} view
 * @param {string[]} deploy
 * @param {boolean} show
 */
function renderDeployList(view, deploy, show) {
  const list = $['tg-deploy-list'];
  const items = show ? deploy : [];
  const key = items.join(',');
  list.hidden = items.length === 0;
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren(
    ...items.map(address => {
      const holder = el('span');
      const url = explorerUrl(view.explorerAddressUrl, address, ADDRESS_RE);
      setLink(holder, url, address, url === null ? address : `Open ${address} in the explorer`);
      return el('li', null, holder);
    })
  );
}

/**
 * @param {Chain} view
 * @param {Draft} current
 * @param {ReturnType<typeof checkDraft>} checked
 */
function renderFooter(view, current, checked) {
  const ctl = view.control;
  if (ctl === null) return;
  const changed = draftChanged(current);
  const message = $['tg-message'];
  const save = $['tg-save'];
  const back = $['tg-back'];
  const review = $['tg-review'];
  let summary = '';
  let warning = '';
  let label = 'Save';
  let disabled = false;
  message.dataset.tone = '';
  review.dataset.mode = mode;
  setText(message, '');

  if (mode !== 'edit' && pending !== null) {
    const result = changeSummary(ctl.targets, pending, view.name);
    summary = result.text;
    warning = result.warning ?? '';
  } else if (changed && checked.targets !== null) {
    const result = changeSummary(ctl.targets, saveRequest(current, ctl.targets, checked.targets), view.name);
    summary = result.text;
    warning = result.warning ?? '';
  } else if (changed && editText === '') {
    const count = checked.problems;
    summary = `${count} ${count === 1 ? 'problem' : 'problems'} to fix.`;
  }

  switch (mode) {
    case 'review':
      label = pending === 'reset' ? 'Confirm reset' : 'Confirm save';
      setText(message, 'Check the change, then confirm it.');
      break;
    case 'saving':
      label = 'Saving';
      disabled = true;
      break;
    case 'failed':
      message.dataset.tone = 'critical';
      setText(message, writeErrorText(failure));
      label = 'Try again';
      break;
    case 'session':
      message.dataset.tone = 'critical';
      setText(message, SESSION_TEXT);
      label = 'Reload page';
      break;
    default:
      disabled = !changed;
      if (editText !== '' && checked.targets === null) {
        message.dataset.tone = 'critical';
        setText(message, editText);
      } else if (savedText !== '' && !changed) {
        message.dataset.tone = 'ok';
        setText(message, savedText);
      }
  }
  setText($['tg-summary'], summary);
  setText($['tg-warning'], warning);
  $['tg-discard'].hidden = !(mode === 'edit' && changed);
  back.hidden = mode !== 'review' && mode !== 'failed';
  setText(save, label);
  setAttr(save, 'aria-disabled', disabled ? 'true' : null);
  save.classList.toggle('is-pending', mode === 'saving');
}
