// The model of the targets editor: the draft that the operator edits, its checks, and the summary of the change.
// It is pure: no DOM access. The checks are the same as the Worker's checks of `POST /admin/api/chains/targets`
// (src/admin/contract.ts), so the page refuses a bad list before the request.
//
// A chain has one of two kinds of deploy config, and the draft has the same kind:
// - Call rules (`rules` is true). A call must match a rule and go to an address of the list, so the list can only
//   narrow the rules. The draft has one row for each contract of `deploy`, which the operator turns off or on. It
//   cannot add an address.
// - `allowedTargets` (`rules` is false). The list takes the place of that list. The operator adds, removes and labels
//   any address.
import { MAX_TARGETS, MAX_TARGET_LABEL } from '../../lib/api';
import type { TargetEntry, TargetsView } from '../../lib/api';
import { effectiveList } from '../../lib/control-model';

export { MAX_TARGETS, MAX_TARGET_LABEL, effectiveList };

const TARGET_RE = /^0x[0-9a-f]{40}$/;
const ZERO = `0x${'0'.repeat(40)}`;
/** A control character or a format character (bidi, zero width): a label must not have one. */
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}]/u;

/**
 * One row of the draft. `origin` is the entry of the list in effect that the row shows, or null: a new row of a list
 * chain, or a contract of a rules chain that is not allowed now.
 */
export interface DraftRow {
  key: number;
  /** What the operator typed; for a row of the list in effect or of `deploy`, its address. */
  address: string;
  label: string;
  origin: TargetEntry | null;
  /** A list chain: the save removes the row. A rules chain: the contract is not allowed. */
  removed: boolean;
  /** A rules chain only: the list holds the address, but no rule names it now. */
  stale: boolean;
  touched: { address: boolean; label: boolean };
}

export interface Draft {
  /** The kind of the draft: one row for each contract of the call rules. */
  rules: boolean;
  rows: DraftRow[];
  nextKey: number;
  /** The key of the targets that the draft started from (`targetsKey`). */
  base: string;
  /** True after the operator tried to save: every problem shows, also in rows not touched. */
  attempted: boolean;
  /** The key of the row that the draft did not turn off, because it is the last one. */
  refused: number | null;
}

export type DraftEvent =
  | { type: 'add' }
  | { type: 'address'; key: number; value: string }
  | { type: 'label'; key: number; value: string }
  | { type: 'touch'; key: number; field: 'address' | 'label' }
  | { type: 'remove'; key: number }
  | { type: 'restore'; key: number }
  | { type: 'off'; key: number }
  | { type: 'on'; key: number }
  | { type: 'attempt' };

/**
 * A key that changes when the targets in effect change: the page compares it to see that the list changed while the
 * operator edited it. A deploy that changes the rules or the deploy targets also changes it.
 */
export function targetsKey(targets: TargetsView): string {
  return JSON.stringify([targets.source, targets.rules, targets.list, targets.deploy, targets.change]);
}

/**
 * The entries of the list in effect that no rule names now: a deploy changed the rules after an operator set the
 * list. They have no effect, and the next save removes them.
 */
export function staleEntries(targets: TargetsView): TargetEntry[] {
  if (!targets.rules) return [];
  const deploy = new Set(targets.deploy);
  return targets.list.filter(entry => !deploy.has(entry.address));
}

function row(key: number, address: string, origin: TargetEntry | null, removed: boolean, stale = false): DraftRow {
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
 */
export function initialDraft(targets: TargetsView): Draft {
  let rows: DraftRow[];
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

export function reduceDraft(draft: Draft, event: DraftEvent): Draft {
  const next = applyEvent(draft, event);
  // A refusal shows until the next event.
  return next.refused === null || event.type === 'off' ? next : { ...next, refused: null };
}

function applyEvent(draft: Draft, event: DraftEvent): Draft {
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

function mapRow(draft: Draft, key: number, change: (row: DraftRow) => DraftRow): Draft {
  return { ...draft, rows: draft.rows.map(item => (item.key === key ? change(item) : item)) };
}

/** True when the row goes into the list that Save sends. */
export function rowIsActive(item: DraftRow): boolean {
  return !item.removed && !item.stale;
}

/** The count of rows that the save keeps: on a rules chain, the allowed contracts. */
export function allowedCount(draft: Draft): number {
  return draft.rows.filter(rowIsActive).length;
}

/** The address as the Worker stores it: no spaces around it, lower case. */
export function normalizeAddress(text: string): string {
  return text.trim().toLowerCase();
}

/** The label as the Worker stores it: no spaces around it; an empty label is null. */
export function normalizeLabel(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

/** The problem of an address, in plain words, or null. `address` is normalized. */
function addressProblem(address: string): string | null {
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

/** The problem of a label, in plain words, or null. `label` is normalized. */
function labelProblem(label: string | null): string | null {
  if (label === null) return null;
  if (HIDDEN_CHAR.test(label)) return 'Remove the control or invisible characters from the label.';
  if (label.length > MAX_TARGET_LABEL) {
    return `Use ${MAX_TARGET_LABEL} characters or fewer. This label has ${label.length}.`;
  }
  return null;
}

/** The sentence that refuses to turn off the last allowed contract of a rules chain. */
export function lastContractText(chainName: string): string {
  return `This is the last allowed contract. To stop every call on ${chainName}, pause the chain.`;
}

export interface RowProblem {
  address: string | null;
  label: string | null;
}

export interface DraftCheck {
  /** The list to send, or null while a problem stays. */
  targets: TargetEntry[] | null;
  /** The problems of each row, by key. */
  rows: Map<number, RowProblem>;
  /** A problem of the whole list. */
  list: string | null;
  /** The rows that stay in the list. */
  count: number;
  /** The count of problems. */
  problems: number;
}

export interface CheckContext {
  /** The list was set here, so a reset to the deploy config is possible. */
  canReset: boolean;
  chainName?: string;
}

/**
 * Check the draft with the rules of the Worker: 1 to MAX_TARGETS rows, each address `0x` and 40 hex characters, not
 * the zero address, no address two times, each label 1 to MAX_TARGET_LABEL characters with no control character. On
 * a rules chain each address comes from `deploy`, so only the labels and the count can have a problem.
 */
export function checkDraft(draft: Draft, context: CheckContext): DraftCheck {
  const rows = new Map<number, RowProblem>();
  const targets: TargetEntry[] = [];
  const seen = new Set<string>();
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
  let list: string | null = null;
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

function emptyListText(draft: Draft, context: CheckContext): string {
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

/** What Save sends: the list, or `reset` (`targets: null`, no operator list). */
export type SaveRequest = TargetEntry[] | 'reset';

/**
 * What Save sends for a list that passed the checks: the list, or `reset` (`targets: null`, no operator list).
 *
 * On a rules chain, a list that allows every contract of the deploy config and has no label is the deploy config.
 * When the list in effect was set here, Save then sends `targets: null`: the operator's list goes, and the chain
 * follows the deploy config again, also after a later deploy adds a rule. In every other case Save sends the list.
 */
export function saveRequest(draft: Draft, targets: TargetsView, list: TargetEntry[]): SaveRequest {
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
 */
export function draftChanged(draft: Draft): boolean {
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

export interface TargetChanges {
  added: string[];
  removed: string[];
  /** Addresses in both lists whose label changed. */
  relabelled: string[];
}

/** The difference between two lists of targets, by address. */
export function compareTargets(before: TargetEntry[], after: TargetEntry[]): TargetChanges {
  const old = new Map(before.map(entry => [entry.address, entry.label ?? null]));
  const next = new Map(after.map(entry => [entry.address, entry.label ?? null]));
  const added = [...next.keys()].filter(address => !old.has(address));
  const removed = [...old.keys()].filter(address => !next.has(address));
  const relabelled = [...next.keys()].filter(address => old.has(address) && old.get(address) !== next.get(address));
  return { added, removed, relabelled };
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

export interface ChangeSummary {
  text: string;
  warning: string | null;
  removed: number;
}

/** The short summary of a change that the page shows before Save sends it, and the warning about what stops. */
export function changeSummary(current: TargetsView, next: SaveRequest, chainName: string): ChangeSummary {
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
 */
function rulesSummary(current: TargetsView, next: SaveRequest, chainName: string): ChangeSummary {
  const before = effectiveList(current);
  const isReset = next === 'reset';
  const after = next === 'reset' ? current.deploy.map(address => ({ address, label: null })) : next;
  const changes = compareTargets(before, after);
  const turned: string[] = [];
  if (changes.added.length > 0) turned.push(`turn on ${changes.added.length}`);
  if (changes.removed.length > 0) turned.push(`turn off ${changes.removed.length}`);
  const labelCount = changes.relabelled.length;
  // A reset removes every label: one sentence says that, so the count of labels does not show.
  if (!isReset && labelCount > 0) turned.push(`change ${labelCount} ${plural(labelCount, 'label', 'labels')}`);
  const parts = turned.join(', ');

  let text: string;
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

function countsText(changes: TargetChanges): string {
  const parts: string[] = [];
  if (changes.added.length > 0) parts.push(`add ${changes.added.length}`);
  if (changes.removed.length > 0) parts.push(`remove ${changes.removed.length}`);
  if (changes.relabelled.length > 0) {
    const count = changes.relabelled.length;
    parts.push(`change ${count} ${plural(count, 'label', 'labels')}`);
  }
  return parts.join(', ');
}

function capitalize(text: string): string {
  return text === '' ? '' : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function removedWarning(count: number, chainName: string): string | null {
  if (count === 0) return null;
  return `Deposits through the removed ${plural(count, 'contract', 'contracts')} on ${chainName} stop at once.`;
}

function joinWarnings(...parts: (string | null)[]): string | null {
  const text = parts.filter(part => part !== null).join(' ');
  return text === '' ? null : text;
}
