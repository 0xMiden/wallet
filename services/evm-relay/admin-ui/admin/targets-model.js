// The model of the targets editor: the draft that the operator edits, its checks, and the summary of the change.
// It is pure: no DOM access, so `node --test` can load this file. The checks are the same as the Worker's checks of
// `POST /admin/api/chains/targets` (src/admin/contract.ts), so the page refuses a bad list before the request.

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
 * @typedef {object} TargetsView
 * @property {'deploy' | 'dashboard'} source
 * @property {TargetEntry[] | null} list
 * @property {string[] | null} deploy
 * @property {ControlChange | null} change
 */

/**
 * One row of the draft. `origin` is the entry of the list in effect that the row shows, or null for a new row.
 * @typedef {object} DraftRow
 * @property {number} key
 * @property {string} address what the operator typed; for a row of the list in effect, its address
 * @property {string} label
 * @property {TargetEntry | null} origin
 * @property {boolean} removed
 * @property {{ address: boolean, label: boolean }} touched
 */

/**
 * @typedef {object} Draft
 * @property {DraftRow[]} rows
 * @property {number} nextKey
 * @property {string} base the key of the targets that the draft started from (`targetsKey`)
 * @property {boolean} attempted true after the operator tried to save: every problem shows, also in rows not touched
 */

/**
 * @typedef {{ type: 'add' }
 *   | { type: 'address', key: number, value: string }
 *   | { type: 'label', key: number, value: string }
 *   | { type: 'touch', key: number, field: 'address' | 'label' }
 *   | { type: 'remove', key: number }
 *   | { type: 'restore', key: number }
 *   | { type: 'attempt' }} DraftEvent
 */

/**
 * A key that changes when the targets in effect change: the page compares it to see that the list changed while the
 * operator edited it.
 * @param {TargetsView} targets
 */
export function targetsKey(targets) {
  return JSON.stringify([targets.source, targets.list, targets.change]);
}

/**
 * A new draft with one row for each target in effect. "Any target" gives no row.
 * @param {TargetsView} targets
 * @returns {Draft}
 */
export function initialDraft(targets) {
  const rows = (targets.list ?? []).map((entry, index) => ({
    key: index + 1,
    address: entry.address,
    label: entry.label ?? '',
    origin: entry,
    removed: false,
    touched: { address: false, label: false }
  }));
  return { rows, nextKey: rows.length + 1, base: targetsKey(targets), attempted: false };
}

/**
 * @param {Draft} draft
 * @param {DraftEvent} event
 * @returns {Draft}
 */
export function reduceDraft(draft, event) {
  switch (event.type) {
    case 'add': {
      /** @type {DraftRow} */
      const row = {
        key: draft.nextKey,
        address: '',
        label: '',
        origin: null,
        removed: false,
        touched: { address: false, label: false }
      };
      return { ...draft, rows: [...draft.rows, row], nextKey: draft.nextKey + 1 };
    }
    case 'address':
      // The address of a row of the list in effect does not change: the operator removes the row and adds a new one.
      return mapRow(draft, event.key, row => (row.origin === null ? { ...row, address: event.value } : row));
    case 'label':
      return mapRow(draft, event.key, row => ({ ...row, label: event.value }));
    case 'touch':
      return mapRow(draft, event.key, row => ({ ...row, touched: { ...row.touched, [event.field]: true } }));
    case 'remove': {
      const row = draft.rows.find(item => item.key === event.key);
      if (!row) return draft;
      // A new row goes away. A row of the list in effect stays, marked, so the operator can see it and undo.
      if (row.origin === null) return { ...draft, rows: draft.rows.filter(item => item.key !== event.key) };
      return mapRow(draft, event.key, item => ({ ...item, removed: true }));
    }
    case 'restore':
      return mapRow(draft, event.key, row => ({ ...row, removed: false }));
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
  return { ...draft, rows: draft.rows.map(row => (row.key === key ? change(row) : row)) };
}

/** @param {DraftRow} row */
export function rowIsActive(row) {
  return !row.removed;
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
 * @typedef {object} DraftCheck
 * @property {TargetEntry[] | null} targets the list to send, or null while a problem stays
 * @property {Map<number, { address: string | null, label: string | null }>} rows the problems of each row, by key
 * @property {string | null} list a problem of the whole list
 * @property {number} count the rows that stay in the list
 * @property {number} problems the count of problems
 */

/**
 * Check the draft with the rules of the Worker: 1 to MAX_TARGETS rows, each address `0x` and 40 hex characters, not
 * the zero address, no address two times, each label 1 to MAX_TARGET_LABEL characters with no control character.
 * @param {Draft} draft
 * @param {{ canReset: boolean }} context canReset: the list was set here, so a reset to the deploy config is possible
 * @returns {DraftCheck}
 */
export function checkDraft(draft, context) {
  /** @type {DraftCheck['rows']} */
  const rows = new Map();
  /** @type {TargetEntry[]} */
  const targets = [];
  const seen = new Set();
  let problems = 0;
  for (const row of draft.rows) {
    if (!rowIsActive(row)) continue;
    const address = normalizeAddress(row.address);
    const label = normalizeLabel(row.label);
    let addressText = addressProblem(address);
    if (addressText === null && seen.has(address)) addressText = 'This address is already in the list.';
    const labelText = labelProblem(label);
    if (addressText !== null || labelText !== null) {
      rows.set(row.key, { address: addressText, label: labelText });
      problems += (addressText === null ? 0 : 1) + (labelText === null ? 0 : 1);
    }
    if (addressText === null) seen.add(address);
    targets.push({ address, label });
  }
  let list = null;
  if (targets.length === 0) {
    list = context.canReset
      ? 'Keep at least 1 contract. To go back to the deploy config, use Reset to deploy config.'
      : 'Add at least 1 contract.';
  } else if (targets.length > MAX_TARGETS) {
    const extra = targets.length - MAX_TARGETS;
    list = `The list can have ${MAX_TARGETS} contracts at most. Remove ${extra}.`;
  }
  if (list !== null) problems += 1;
  return { targets: problems === 0 ? targets : null, rows, list, count: targets.length, problems };
}

/**
 * True when the draft is different from the list that it started from: a new row, a removed row, or a changed label.
 * @param {Draft} draft
 */
export function draftChanged(draft) {
  return draft.rows.some(
    row => row.origin === null || row.removed || normalizeLabel(row.label) !== (row.origin.label ?? null)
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
  if (next === 'reset') {
    if (current.deploy === null) {
      return {
        text: 'Reset to the deploy config: any contract is allowed.',
        warning: current.list === null ? null : 'The labels set here are removed.',
        removed: 0
      };
    }
    const deployList = current.deploy.map(address => ({ address, label: null }));
    if (current.list === null) {
      const count = deployList.length;
      return {
        text: `Reset to the deploy config: ${count} ${plural(count, 'contract', 'contracts')} allowed.`,
        warning: `Deposits through other contracts on ${chainName} stop at once.`,
        removed: 0
      };
    }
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
  if (current.list === null) {
    const count = next.length;
    return {
      text: `Allow only ${count} ${plural(count, 'contract', 'contracts')}. Now any contract is allowed.`,
      warning: `Deposits through every other contract on ${chainName} stop at once.`,
      removed: 0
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
