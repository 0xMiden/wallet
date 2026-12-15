// The model of the targets editor: the draft that the operator edits, its checks, and the summary of the change.
// It is pure: no DOM access, so `node --test` can load this file. The checks are the same as the Worker's checks of
// `POST /admin/api/chains/targets` (src/admin/contract.ts), so the page refuses a bad list before the request.
//
// A chain has one of two kinds of deploy config, and the draft has the same kind:
// - Call rules (`rules` is true). A call must match a rule and go to an address of the list, so the list can only
//   narrow the rules. The draft has one row for each contract of `deploy`, which the operator turns off or on. It
//   cannot add an address.
// - `allowedTargets` (`rules` is false). The list takes the place of that list. The operator adds, removes and labels
//   any address.

/** The most targets that the dashboard can set for one chain. MAX_TARGETS of src/admin/contract.ts. */
export const MAX_TARGETS = 32;
/** The most characters of the label of a target. MAX_TARGET_LABEL of src/admin/contract.ts. */
export const MAX_TARGET_LABEL = 40;

const TARGET_RE = /^0x[0-9a-f]{40}$/;
const ZERO = `0x${'0'.repeat(40)}`;
/** A control character or a format character (bidi, zero width): a label must not have one. */
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}]/u;

/** @typedef {{ address: string, label: string | null }} TargetEntry */
/** @typedef {{ operator: string, at: number }} ControlChange */
/**
 * The targets of a chain, as ChainControlView of src/admin/contract.ts gives them.
 * @typedef {object} TargetsView
 * @property {'deploy' | 'dashboard'} source
 * @property {boolean} rules true when the chain has call rules: the list can hold only addresses of `deploy`
 * @property {TargetEntry[]} list the list in effect; empty only when `deploy` is empty
 * @property {string[]} deploy the targets of the deploy config
 * @property {ControlChange | null} change
 */

/**
 * One row of the draft. `origin` is the entry of the list in effect that the row shows, or null: a new row of a list
 * chain, or a contract of a rules chain that is not allowed now.
 * @typedef {object} DraftRow
 * @property {number} key
 * @property {string} address what the operator typed; for a row of the list in effect or of `deploy`, its address
 * @property {string} label
 * @property {TargetEntry | null} origin
 * @property {boolean} removed a list chain: the save removes the row. A rules chain: the contract is not allowed.
 * @property {boolean} stale a rules chain only: the list holds the address, but no rule names it now
 * @property {{ address: boolean, label: boolean }} touched
 */

/**
 * @typedef {object} Draft
 * @property {boolean} rules the kind of the draft: one row for each contract of the call rules
 * @property {DraftRow[]} rows
 * @property {number} nextKey
 * @property {string} base the key of the targets that the draft started from (`targetsKey`)
 * @property {boolean} attempted true after the operator tried to save: every problem shows, also in rows not touched
 * @property {number | null} refused the key of the row that the draft did not turn off, because it is the last one
 */

/**
 * @typedef {{ type: 'add' }
 *   | { type: 'address', key: number, value: string }
 *   | { type: 'label', key: number, value: string }
 *   | { type: 'touch', key: number, field: 'address' | 'label' }
 *   | { type: 'remove', key: number }
 *   | { type: 'restore', key: number }
 *   | { type: 'off', key: number }
 *   | { type: 'on', key: number }
 *   | { type: 'attempt' }} DraftEvent
 */

/**
 * A key that changes when the targets in effect change: the page compares it to see that the list changed while the
 * operator edited it. A deploy that changes the rules or the deploy targets also changes it.
 * @param {TargetsView} targets
 */
export function targetsKey(targets) {
  return JSON.stringify([targets.source, targets.rules, targets.list, targets.deploy, targets.change]);
}

/**
 * The entries of the list in effect that a rule names. On a list chain, the full list.
 * @param {TargetsView} targets
 */
export function effectiveList(targets) {
  if (!targets.rules) return targets.list;
  const deploy = new Set(targets.deploy);
  return targets.list.filter(entry => deploy.has(entry.address));
}

/**
 * The entries of the list in effect that no rule names now: a deploy changed the rules after an operator set the
 * list. They have no effect, and the next save removes them.
 * @param {TargetsView} targets
 */
export function staleEntries(targets) {
  if (!targets.rules) return [];
  const deploy = new Set(targets.deploy);
  return targets.list.filter(entry => !deploy.has(entry.address));
}

/**
 * @param {number} key
 * @param {string} address
 * @param {TargetEntry | null} origin
 * @param {boolean} removed
 * @param {boolean} [stale]
 * @returns {DraftRow}
 */
function row(key, address, origin, removed, stale = false) {
  return {
    key,
    address,
    label: origin?.label ?? '',
    origin,
    removed,
    stale,
    touched: { address: false, label: false }
  };
}

/**
 * A new draft. A list chain: one row for each target in effect. A rules chain: one row for each contract of `deploy`,
 * in `deploy` order, then one row for each stored address that no rule names now.
 * @param {TargetsView} targets
 * @returns {Draft}
 */
export function initialDraft(targets) {
  /** @type {DraftRow[]} */
  let rows;
  if (targets.rules) {
    const byAddress = new Map(targets.list.map(entry => [entry.address, entry]));
    rows = targets.deploy.map((address, index) => {
      const origin = byAddress.get(address) ?? null;
      return row(index + 1, address, origin, origin === null);
    });
    for (const entry of staleEntries(targets)) rows.push(row(rows.length + 1, entry.address, entry, true, true));
  } else {
    rows = targets.list.map((entry, index) => row(index + 1, entry.address, entry, false));
  }
  return {
    rules: targets.rules,
    rows,
    nextKey: rows.length + 1,
    base: targetsKey(targets),
    attempted: false,
    refused: null
  };
}

/**
 * @param {Draft} draft
 * @param {DraftEvent} event
 * @returns {Draft}
 */
export function reduceDraft(draft, event) {
  const next = applyEvent(draft, event);
  // A refusal shows until the next event.
  return next.refused === null || event.type === 'off' ? next : { ...next, refused: null };
}

/**
 * @param {Draft} draft
 * @param {DraftEvent} event
 * @returns {Draft}
 */
function applyEvent(draft, event) {
  switch (event.type) {
    case 'add': {
      // A rules chain has no free address: its rows are the contracts of the call rules.
      if (draft.rules) return draft;
      return { ...draft, rows: [...draft.rows, row(draft.nextKey, '', null, false)], nextKey: draft.nextKey + 1 };
    }
    case 'address':
      // The address of a row of the list in effect does not change: the operator removes the row and adds a new one.
      return mapRow(draft, event.key, item =>
        item.origin === null && !draft.rules ? { ...item, address: event.value } : item
      );
    case 'label':
      return mapRow(draft, event.key, item => (item.stale ? item : { ...item, label: event.value }));
    case 'touch':
      return mapRow(draft, event.key, item => ({ ...item, touched: { ...item.touched, [event.field]: true } }));
    case 'remove': {
      if (draft.rules) return draft;
      const found = draft.rows.find(item => item.key === event.key);
      if (!found) return draft;
      // A new row goes away. A row of the list in effect stays, marked, so the operator can see it and undo.
      if (found.origin === null) return { ...draft, rows: draft.rows.filter(item => item.key !== event.key) };
      return mapRow(draft, event.key, item => ({ ...item, removed: true }));
    }
    case 'restore':
      if (draft.rules) return draft;
      return mapRow(draft, event.key, item => ({ ...item, removed: false }));
    case 'off': {
      if (!draft.rules) return draft;
      const found = draft.rows.find(item => item.key === event.key);
      if (!found || found.stale || found.removed) return { ...draft, refused: null };
      // The list has 1 contract at least. To stop every call on the chain, the operator pauses the chain.
      if (allowedCount(draft) <= 1) return { ...draft, refused: event.key };
      return { ...mapRow(draft, event.key, item => ({ ...item, removed: true })), refused: null };
    }
    case 'on':
      if (!draft.rules) return draft;
      return mapRow(draft, event.key, item => (item.stale ? item : { ...item, removed: false }));
    case 'attempt':
      return draft.attempted ? draft : { ...draft, attempted: true };
    default:
      return draft;
  }
}

/**
 * @param {Draft} draft
 * @param {number} key
 * @param {(row: DraftRow) => DraftRow} change
 * @returns {Draft}
 */
function mapRow(draft, key, change) {
  return { ...draft, rows: draft.rows.map(item => (item.key === key ? change(item) : item)) };
}

/**
 * True when the row goes into the list that Save sends.
 * @param {DraftRow} row
 */
export function rowIsActive(row) {
  return !row.removed && !row.stale;
}

/**
 * The count of rows that the save keeps: on a rules chain, the allowed contracts.
 * @param {Draft} draft
 */
export function allowedCount(draft) {
  return draft.rows.filter(rowIsActive).length;
}

/**
 * The address as the Worker stores it: no spaces around it, lower case.
 * @param {string} text
 */
export function normalizeAddress(text) {
  return text.trim().toLowerCase();
}

/**
 * The label as the Worker stores it: no spaces around it; an empty label is null.
 * @param {string} text
 * @returns {string | null}
 */
export function normalizeLabel(text) {
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * The problem of an address, in plain words, or null.
 * @param {string} address a normalized address
 */
function addressProblem(address) {
  if (address === '') return 'Enter the address of the contract.';
  if (!address.startsWith('0x')) return 'An address starts with 0x.';
  if (!TARGET_RE.test(address)) {
    const digits = address.length - 2;
    if (/^0x[0-9a-f]*$/.test(address)) return `An address has 40 hex characters after 0x. This one has ${digits}.`;
    return 'An address has only the characters 0 to 9 and a to f after 0x.';
  }
  if (address === ZERO) return 'The zero address cannot be a target.';
  return null;
}

/**
 * The problem of a label, in plain words, or null.
 * @param {string | null} label a normalized label
 */
function labelProblem(label) {
  if (label === null) return null;
  if (HIDDEN_CHAR.test(label)) return 'Remove the control or invisible characters from the label.';
  if (label.length > MAX_TARGET_LABEL) {
    return `Use ${MAX_TARGET_LABEL} characters or fewer. This label has ${label.length}.`;
  }
  return null;
}

/**
 * The sentence that refuses to turn off the last allowed contract of a rules chain.
 * @param {string} chainName
 */
export function lastContractText(chainName) {
  return `This is the last allowed contract. To stop every call on ${chainName}, pause the chain.`;
}

/**
 * @typedef {object} DraftCheck
 * @property {TargetEntry[] | null} targets the list to send, or null while a problem stays
 * @property {Map<number, { address: string | null, label: string | null }>} rows the problems of each row, by key
 * @property {string | null} list a problem of the whole list
 * @property {number} count the rows that stay in the list
 * @property {number} problems the count of problems
 */

/**
 * Check the draft with the rules of the Worker: 1 to MAX_TARGETS rows, each address `0x` and 40 hex characters, not
 * the zero address, no address two times, each label 1 to MAX_TARGET_LABEL characters with no control character. On
 * a rules chain each address comes from `deploy`, so only the labels and the count can have a problem.
 * @param {Draft} draft
 * @param {{ canReset: boolean, chainName?: string }} context canReset: the list was set here, so a reset to the
 *   deploy config is possible
 * @returns {DraftCheck}
 */
export function checkDraft(draft, context) {
  /** @type {DraftCheck['rows']} */
  const rows = new Map();
  /** @type {TargetEntry[]} */
  const targets = [];
  const seen = new Set();
  let problems = 0;
  for (const item of draft.rows) {
    if (!rowIsActive(item)) continue;
    const address = normalizeAddress(item.address);
    const label = normalizeLabel(item.label);
    let addressText = draft.rules ? null : addressProblem(address);
    if (addressText === null && seen.has(address)) addressText = 'This address is already in the list.';
    const labelText = labelProblem(label);
    if (addressText !== null || labelText !== null) {
      rows.set(item.key, { address: addressText, label: labelText });
      problems += (addressText === null ? 0 : 1) + (labelText === null ? 0 : 1);
    }
    if (addressText === null) seen.add(address);
    targets.push({ address, label });
  }
  let list = null;
  if (targets.length === 0) {
    list = emptyListText(draft, context);
  } else if (targets.length > MAX_TARGETS) {
    const extra = targets.length - MAX_TARGETS;
    list = draft.rules
      ? `The list can have ${MAX_TARGETS} contracts at most. Turn off ${extra}.`
      : `The list can have ${MAX_TARGETS} contracts at most. Remove ${extra}.`;
  }
  if (list !== null) problems += 1;
  return { targets: problems === 0 ? targets : null, rows, list, count: targets.length, problems };
}

/**
 * @param {Draft} draft
 * @param {{ canReset: boolean, chainName?: string }} context
 */
function emptyListText(draft, context) {
  const chain = context.chainName ?? 'this chain';
  switch (true) {
    case draft.rules && draft.rows.some(item => !item.stale):
      return `Allow at least 1 contract. To stop every call on ${chain}, pause the chain.`;
    case draft.rules:
      return 'The deploy config has no call rule for this chain, so you cannot allow a contract here.';
    case context.canReset:
      return 'Keep at least 1 contract. To go back to the deploy config, use Reset to deploy config.';
    default:
      return 'Add at least 1 contract.';
  }
}

/**
 * What Save sends for a list that passed the checks: the list, or `reset` (`targets: null`, no operator list).
 *
 * On a rules chain, a list that allows every contract of the deploy config and has no label is the deploy config.
 * When the list in effect was set here, Save then sends `targets: null`: the operator's list goes, and the chain
 * follows the deploy config again, also after a later deploy adds a rule. In every other case Save sends the list.
 * @param {Draft} draft
 * @param {TargetsView} targets the targets in effect
 * @param {TargetEntry[]} list the list of `checkDraft`
 * @returns {TargetEntry[] | 'reset'}
 */
export function saveRequest(draft, targets, list) {
  const isDeploy =
    draft.rules &&
    targets.rules &&
    targets.source === 'dashboard' &&
    list.length === targets.deploy.length &&
    list.every(entry => entry.label === null && targets.deploy.includes(entry.address));
  return isDeploy ? 'reset' : list;
}

/**
 * True when the draft is different from the list that it started from. A list chain: a new row, a removed row, or a
 * changed label. A rules chain: a contract turned off or on, or a changed label of an allowed contract. A stale row is
 * not a change: it has no effect.
 * @param {Draft} draft
 */
export function draftChanged(draft) {
  if (draft.rules) {
    return draft.rows.some(item => {
      if (item.stale) return false;
      if (item.removed !== (item.origin === null)) return true;
      return !item.removed && normalizeLabel(item.label) !== (item.origin?.label ?? null);
    });
  }
  return draft.rows.some(
    item => item.origin === null || item.removed || normalizeLabel(item.label) !== (item.origin.label ?? null)
  );
}

/**
 * @typedef {object} TargetChanges
 * @property {string[]} added
 * @property {string[]} removed
 * @property {string[]} relabelled addresses in both lists whose label changed
 */

/**
 * The difference between two lists of targets, by address.
 * @param {TargetEntry[]} before
 * @param {TargetEntry[]} after
 * @returns {TargetChanges}
 */
export function compareTargets(before, after) {
  const old = new Map(before.map(entry => [entry.address, entry.label ?? null]));
  const next = new Map(after.map(entry => [entry.address, entry.label ?? null]));
  const added = [...next.keys()].filter(address => !old.has(address));
  const removed = [...old.keys()].filter(address => !next.has(address));
  const relabelled = [...next.keys()].filter(address => old.has(address) && old.get(address) !== next.get(address));
  return { added, removed, relabelled };
}

/** @param {number} count @param {string} one @param {string} many */
function plural(count, one, many) {
  return count === 1 ? one : many;
}

/**
 * The short summary of a change that the page shows before Save sends it, and the warning about what stops.
 * @param {TargetsView} current the targets in effect
 * @param {TargetEntry[] | 'reset'} next the list to send, or `reset` for "go back to the deploy config"
 * @param {string} chainName
 * @returns {{ text: string, warning: string | null, removed: number }}
 */
export function changeSummary(current, next, chainName) {
  if (current.rules) return rulesSummary(current, next, chainName);
  if (next === 'reset') {
    const deployList = current.deploy.map(address => ({ address, label: null }));
    const changes = compareTargets(current.list, deployList);
    const parts = countsText({ ...changes, relabelled: [] });
    const hadLabels = current.list.some(entry => entry.label !== null);
    const text =
      parts === ''
        ? 'Reset to the deploy config. The same contracts stay allowed.'
        : `Reset to the deploy config: ${parts}.`;
    const labels = hadLabels ? 'The labels set here are removed.' : null;
    return {
      text,
      warning: joinWarnings(removedWarning(changes.removed.length, chainName), labels),
      removed: changes.removed.length
    };
  }
  const changes = compareTargets(current.list, next);
  const parts = countsText(changes);
  return {
    text: parts === '' ? 'No change.' : `${capitalize(parts)}.`,
    warning: removedWarning(changes.removed.length, chainName),
    removed: changes.removed.length
  };
}

/**
 * The summary on a rules chain: the contracts turned off and on, the changed labels, and the stored addresses that
 * no rule names now, which every save removes.
 * @param {TargetsView} current
 * @param {TargetEntry[] | 'reset'} next
 * @param {string} chainName
 */
function rulesSummary(current, next, chainName) {
  const before = effectiveList(current);
  const isReset = next === 'reset';
  const after = isReset ? current.deploy.map(address => ({ address, label: null })) : next;
  const changes = compareTargets(before, after);
  const turned = [];
  if (changes.added.length > 0) turned.push(`turn on ${changes.added.length}`);
  if (changes.removed.length > 0) turned.push(`turn off ${changes.removed.length}`);
  const labelCount = changes.relabelled.length;
  // A reset removes every label: one sentence says that, so the count of labels does not show.
  if (!isReset && labelCount > 0) turned.push(`change ${labelCount} ${plural(labelCount, 'label', 'labels')}`);
  const parts = turned.join(', ');

  let text;
  switch (true) {
    case isReset && current.deploy.length === 0:
      text = 'Reset to deploy config. The deploy config has no call rule for this chain, so no call is relayed.';
      break;
    case isReset && parts === '':
      text = 'Reset to deploy config. The same contracts stay allowed.';
      break;
    case isReset:
      text = `Reset to deploy config: ${parts}. Every contract of the call rules is allowed.`;
      break;
    default:
      text = parts === '' ? 'No change.' : `${capitalize(parts)}.`;
  }
  const stale = staleEntries(current).length;
  if (stale > 0) {
    const what = plural(stale, 'contract', 'contracts');
    text = `${text} The change also removes ${stale} ${what} that no rule names now.`;
  }

  const off = changes.removed.length;
  const offWarning =
    off === 0
      ? null
      : `Deposits through the ${plural(off, 'contract', `${off} contracts`)} that you turn off on ${chainName} ` +
        'stop at once.';
  const hadLabels = before.some(entry => entry.label !== null);
  const labels = isReset && hadLabels ? 'The labels set here are removed.' : null;
  return { text, warning: joinWarnings(offWarning, labels), removed: off };
}

/** @param {TargetChanges} changes */
function countsText(changes) {
  const parts = [];
  if (changes.added.length > 0) parts.push(`add ${changes.added.length}`);
  if (changes.removed.length > 0) parts.push(`remove ${changes.removed.length}`);
  if (changes.relabelled.length > 0) {
    const count = changes.relabelled.length;
    parts.push(`change ${count} ${plural(count, 'label', 'labels')}`);
  }
  return parts.join(', ');
}

/** @param {string} text */
function capitalize(text) {
  return text === '' ? '' : `${text[0].toUpperCase()}${text.slice(1)}`;
}

/** @param {number} count @param {string} chainName */
function removedWarning(count, chainName) {
  if (count === 0) return null;
  return `Deposits through the removed ${plural(count, 'contract', 'contracts')} on ${chainName} stop at once.`;
}

/** @param {...(string | null)} parts */
function joinWarnings(...parts) {
  const text = parts.filter(part => part !== null).join(' ');
  return text === '' ? null : text;
}
