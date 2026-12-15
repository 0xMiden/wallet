// The view of the targets sheet: the state of each row, the list head, the review of a change and the footer, for
// each mode of the sheet. Pure: the sheet component reads these values and holds no rule of its own.
import {
  MAX_TARGETS,
  changeSummary,
  compareTargets,
  draftChanged,
  initialDraft,
  lastContractText,
  saveRequest,
  staleEntries,
  targetsKey
} from './targets-model';
import type { Draft, DraftCheck, DraftRow, RowProblem, SaveRequest } from './targets-model';
import type { TargetEntry, TargetsView } from '../../lib/api';
import { effectiveList, writeErrorText } from '../../lib/control-model';
import { SESSION_TEXT, SIGN_IN_LABEL } from '../../lib/errors';
import { shortHex } from '../../lib/format';

/**
 * `edit`: the operator edits. `review`: the change shows, the rows do not change. `saving`: the request is out.
 * `failed`: the request failed; the review stays. `session`: the session ended.
 */
export type SheetMode = 'edit' | 'review' | 'saving' | 'failed' | 'session';

/** The tones of this feature. They map to the StatusBadge tones. */
export type ViewTone = 'neutral' | 'success' | 'warning' | 'critical' | 'info';

export const SAVED_TEXT = 'Saved. Every Worker instance uses the new list within 10 seconds.';

export const MOVED_TEXT =
  'The list in effect changed after you started to edit. Your changes are not saved. ' +
  'Compare them with the list in effect, or discard them.';

export const REVIEW_TEXT = 'Check the change, then confirm it.';

/** The sentence after a Save with problems. */
export function problemsText(count: number): string {
  return `Fix ${count === 1 ? 'the problem' : `the ${count} problems`} in the list before you save.`;
}

/** The sentence of a page that could not read the controls of the chain (an old Worker, or a failed read). */
export const UNREAD_TEXT = 'Could not read the controls of this chain. Close this and try again later.';

/** The sentence in the sheet header. */
export function subtitleText(chainName: string): string {
  return `Contracts that a relayed batch can call on ${chainName}`;
}

/**
 * The draft to show: a new one when the chain has none, and the list in effect when it changed and the draft has no
 * change to keep. A draft with changes stays, also when the list in effect moved (see `draftMoved`).
 */
export function syncDraft(draft: Draft | undefined, targets: TargetsView): Draft {
  if (draft === undefined) return initialDraft(targets);
  if (!draftChanged(draft) && draft.base !== targetsKey(targets)) return initialDraft(targets);
  return draft;
}

/** True when the list in effect changed after the draft started, and the draft has changes. */
export function draftMoved(draft: Draft, targets: TargetsView): boolean {
  return draft.base !== targetsKey(targets) && draftChanged(draft);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Rows                                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

/**
 * A list chain: `kept`, `new`, `removed`, `relabelled`. A rules chain: `off` and `kept` when the save does not change
 * the row, `turned-off` and `turned-on` when it does, `relabelled` for an allowed contract with a new label, `stale`
 * when no rule names it.
 */
export type RowState = 'kept' | 'new' | 'removed' | 'relabelled' | 'off' | 'turned-off' | 'turned-on' | 'stale';

export interface RowView {
  state: RowState;
  /** The state as words, or null for a row that the save does not change (its note says "Not allowed."). */
  badge: { tone: ViewTone; text: string } | null;
  /** A new row of a list chain: the operator types its address. */
  needsInput: boolean;
  /** The short address for the accessible names: `0x7a3f2c…91c2`, or `new contract`. */
  short: string;
  /** The label field shows (a row that stays in the list). */
  showLabel: boolean;
  /** The text in place of the label field, or null. */
  note: { text: string; tone: 'low' | 'muted' } | null;
  /** A list chain: Remove or Undo, and its accessible name. */
  actionText: string;
  actionLabel: string;
  /** A rules chain: the contract is allowed (the switch is on). */
  allowed: boolean;
  /** A rules chain: the row has a switch (a stale row has none). */
  hasSwitch: boolean;
  /** The problems to show now, in this order: address, label, refusal. */
  addressError: string | null;
  labelError: string | null;
  refusal: string | null;
}

function listState(item: DraftRow): RowState {
  if (item.removed) return 'removed';
  if (item.origin === null) return 'new';
  return item.label.trim() === (item.origin.label ?? '') ? 'kept' : 'relabelled';
}

function ruleState(item: DraftRow): RowState {
  switch (true) {
    case item.stale:
      return 'stale';
    case item.removed:
      return item.origin === null ? 'off' : 'turned-off';
    case item.origin === null:
      return 'turned-on';
    default:
      return item.label.trim() === (item.origin.label ?? '') ? 'kept' : 'relabelled';
  }
}

function badgeOf(state: RowState): RowView['badge'] {
  switch (state) {
    case 'new':
      return { tone: 'success', text: 'New' };
    case 'removed':
      return { tone: 'critical', text: 'Removed' };
    case 'turned-off':
      return { tone: 'critical', text: 'Turned off' };
    case 'turned-on':
      return { tone: 'success', text: 'Turned on' };
    case 'relabelled':
      return { tone: 'info', text: 'Label changed' };
    case 'stale':
      return { tone: 'neutral', text: 'No rule' };
    default:
      return null;
  }
}

/** The text of the row state that takes the place of the label field. */
function noteOf(item: DraftRow, rules: boolean): { text: string; tone: 'low' | 'muted' } {
  switch (true) {
    case !rules:
      return { text: 'Removed. Save to stop deposits through it.', tone: 'low' };
    case item.stale:
      return { text: 'No rule names this contract now. It has no effect.', tone: 'muted' };
    case item.origin !== null:
      // One line only, so the row keeps its height. The review warns that deposits through it stop.
      return { text: 'Not allowed after you save.', tone: 'low' };
    default:
      return { text: 'Not allowed.', tone: 'muted' };
  }
}

/**
 * The view of one row. An address problem shows after the operator left the field or tried to save; a label problem
 * shows at once, because only typing can make one. A refusal to turn off the last contract shows until the next
 * change.
 */
export function rowView(item: DraftRow, draft: Draft, problem: RowProblem | null, chainName: string): RowView {
  const needsInput = !draft.rules && item.origin === null;
  const state = draft.rules ? ruleState(item) : listState(item);
  const short = shortHex(needsInput ? item.address.trim() || 'new contract' : item.address, 6, 4);
  const actionText = item.removed ? 'Undo' : 'Remove';
  const addressError = problem?.address ?? null;
  return {
    state,
    badge: badgeOf(state),
    needsInput,
    short,
    showLabel: !item.removed,
    note: item.removed ? noteOf(item, draft.rules) : null,
    actionText,
    actionLabel: `${item.removed ? 'Keep' : 'Remove'} ${short}`,
    allowed: !item.removed,
    hasSwitch: !item.stale,
    addressError: addressError !== null && (draft.attempted || item.touched.address) ? addressError : null,
    labelError: problem?.label ?? null,
    refusal: draft.refused === item.key ? lastContractText(chainName) : null
  };
}

/**
 * The field to focus after a Save with problems: the first row with a problem, its address field when the address
 * is the problem and the row has that field, else its label field. Null when only the list has a problem.
 */
export function firstProblem(draft: Draft, checked: DraftCheck): { key: number; field: 'address' | 'label' } | null {
  for (const [key, problem] of checked.rows) {
    const item = draft.rows.find(entry => entry.key === key);
    if (item === undefined) continue;
    const hasAddressField = !draft.rules && item.origin === null;
    const field = problem.address !== null && hasAddressField ? 'address' : 'label';
    return { key, field };
  }
  return null;
}

/** A control of the sheet that takes the focus: a field or the action of a row, or Add a contract. */
export type FocusTarget = { field: 'address' | 'label' | 'action'; key: number } | { field: 'add' };

/**
 * Where the focus goes after Remove or Undo on a list chain: the same row when it stays (Undo, or a removed row of the
 * list), else the next row (its address field, its label field, or its Undo when it is removed), else Add a contract.
 */
export function focusAfterRowAction(draft: Draft, item: DraftRow): FocusTarget {
  if (item.removed || item.origin !== null) return { field: 'action', key: item.key };
  const after = draft.rows[draft.rows.indexOf(item) + 1];
  if (after === undefined) return { field: 'add' };
  if (after.origin === null) return { field: 'address', key: after.key };
  return { field: after.removed ? 'action' : 'label', key: after.key };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The list                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

export interface ListView {
  title: string;
  /** `3 of 32`, or `3 of 5 allowed` on a rules chain, or empty. */
  count: string;
  /** The sentence in place of an empty list, or empty. */
  empty: string;
  /** The problem of the whole list, after the operator tried to save. */
  error: string | null;
  /** Add a contract: hidden on a rules chain. */
  add: { hidden: boolean; disabled: boolean; text: string };
}

export function listView(draft: Draft, checked: DraftCheck, locked: boolean): ListView {
  const ruleCount = draft.rows.filter(item => !item.stale).length;
  let count = `${checked.count} of ${MAX_TARGETS}`;
  if (draft.rules) count = ruleCount === 0 ? '' : `${checked.count} of ${ruleCount} allowed`;
  const full = checked.count >= MAX_TARGETS;
  return {
    title: draft.rules ? 'Contracts of the call rules' : 'Allowed contracts',
    count,
    empty: listEmptyText(draft, ruleCount),
    error: draft.attempted && checked.list !== null ? checked.list : null,
    add: {
      hidden: draft.rules,
      disabled: locked || full,
      text: full ? `The list is full (${MAX_TARGETS})` : 'Add a contract'
    }
  };
}

function listEmptyText(draft: Draft, ruleCount: number): string {
  switch (true) {
    case draft.rules && ruleCount === 0:
      return 'You cannot allow a contract here. To allow calls on this chain, add a call rule to the deploy config.';
    case !draft.rules && draft.rows.length === 0:
      return 'No contract is allowed now, so no call is relayed. Add a contract to allow calls.';
    default:
      return '';
  }
}

/** The deploy section: hidden on a rules chain with no list set here; the addresses that a reset gives. */
export function deployView(targets: TargetsView): { hidden: boolean; canReset: boolean; addresses: string[] } {
  const canReset = targets.source === 'dashboard';
  return {
    hidden: targets.rules && !canReset,
    canReset,
    addresses: canReset && !targets.rules ? targets.deploy : []
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The review of a change                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

/**
 * One line of the review. A list chain: `added`, `removed`, `label`. A rules chain: `on`, `off`, `label`, and
 * `dropped` for a stored address that no rule names now, which every save removes.
 */
export type DiffKind = 'added' | 'removed' | 'on' | 'off' | 'label' | 'dropped';

export interface DiffItem {
  address: string;
  kind: DiffKind;
  /** The label before the change (null: none). */
  before: string | null;
  /** The label after the change (null: none, or the contract goes). */
  after: string | null;
}

const DIFF_ORDER: DiffKind[] = ['added', 'on', 'removed', 'off', 'label', 'dropped'];

/** The words and the tone of a line of the review. */
export function diffBadge(kind: DiffKind): { tone: ViewTone; text: string } {
  switch (kind) {
    case 'added':
      return { tone: 'success', text: 'Added' };
    case 'on':
      return { tone: 'success', text: 'Turned on' };
    case 'removed':
      return { tone: 'critical', text: 'Removed' };
    case 'off':
      return { tone: 'critical', text: 'Turned off' };
    case 'label':
      return { tone: 'info', text: 'Label' };
    default:
      return { tone: 'neutral', text: 'No rule' };
  }
}

/** The label change of a line, as words: `Agglayer → Agglayer bridge`, `No label → CCTP`. Empty for no change. */
export function labelChangeText(item: DiffItem): string {
  const name = (label: string | null) => label ?? 'No label';
  switch (item.kind) {
    case 'label':
      return `${name(item.before)} → ${name(item.after)}`;
    case 'added':
    case 'on':
      return item.after ?? '';
    default:
      return item.before ?? '';
  }
}

/** Each address that the change adds, removes, turns on or off, or labels again, in the order of DIFF_ORDER. */
export function diffItems(current: TargetsView, next: SaveRequest): DiffItem[] {
  const before = current.rules ? effectiveList(current) : current.list;
  const after: TargetEntry[] = next === 'reset' ? current.deploy.map(address => ({ address, label: null })) : next;
  const changes = compareTargets(before, after);
  const labelBefore = new Map(before.map(entry => [entry.address, entry.label]));
  const labelAfter = new Map(after.map(entry => [entry.address, entry.label]));
  const was = (address: string) => labelBefore.get(address) ?? null;
  const will = (address: string) => labelAfter.get(address) ?? null;
  const line = (address: string, kind: DiffKind, from: string | null, to: string | null): DiffItem => ({
    address,
    kind,
    before: from,
    after: to
  });
  const items: DiffItem[] = [
    ...changes.added.map(address => line(address, current.rules ? 'on' : 'added', null, will(address))),
    ...changes.removed.map(address => line(address, current.rules ? 'off' : 'removed', was(address), null)),
    ...changes.relabelled.map(address => line(address, 'label', was(address), will(address))),
    ...staleEntries(current).map(entry => line(entry.address, 'dropped', entry.label, null))
  ];
  return items.sort((a, b) => DIFF_ORDER.indexOf(a.kind) - DIFF_ORDER.indexOf(b.kind));
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The footer                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

export interface FooterInput {
  mode: SheetMode;
  /** What the review sends, or null in the edit mode. */
  pending: SaveRequest | null;
  failure: unknown;
  draft: Draft;
  checked: DraftCheck;
  targets: TargetsView;
  chainName: string;
  /** True after a Review with problems: the message counts the problems until the list has none. */
  showProblems: boolean;
  /** The result of the last save, until the next change. */
  savedText: string;
}

/** What the main action does. */
export type PrimaryAction = 'review' | 'send' | 'sign-in' | 'none';

export interface FooterView {
  /** The summary sentence of the change, or empty. */
  summary: string;
  warning: string | null;
  message: { tone: 'ok' | 'critical' | 'muted'; text: string } | null;
  primaryLabel: string;
  primaryAction: PrimaryAction;
  primaryDisabled: boolean;
  /** Why the main action is disabled, for its tooltip; null when it is not disabled or the label says why. */
  disabledReason: string | null;
  busy: boolean;
  /** Back to the edit mode (review and failed). */
  showBack: boolean;
  /** Discard changes (edit mode with a change). */
  showDiscard: boolean;
}

export function footerView(input: FooterInput): FooterView {
  const { mode, pending, draft, checked, targets, chainName } = input;
  const changed = draftChanged(draft);
  let summary = '';
  let warning: string | null = null;
  if (mode !== 'edit' && pending !== null) {
    const result = changeSummary(targets, pending, chainName);
    summary = result.text;
    warning = result.warning;
  } else if (changed && checked.targets !== null) {
    const result = changeSummary(targets, saveRequest(draft, targets, checked.targets), chainName);
    summary = result.text;
    warning = result.warning;
  } else if (changed && !input.showProblems) {
    const count = checked.problems;
    summary = `${count} ${count === 1 ? 'problem' : 'problems'} to fix.`;
  }

  const view: FooterView = {
    summary,
    warning,
    message: null,
    primaryLabel: 'Review',
    primaryAction: 'review',
    primaryDisabled: false,
    disabledReason: null,
    busy: false,
    showBack: mode === 'review' || mode === 'failed',
    showDiscard: mode === 'edit' && changed
  };
  switch (mode) {
    case 'review':
      return {
        ...view,
        primaryLabel: pending === 'reset' ? 'Confirm reset' : 'Confirm save',
        primaryAction: 'send',
        message: { tone: 'muted', text: REVIEW_TEXT }
      };
    case 'saving':
      return { ...view, primaryLabel: 'Saving', primaryAction: 'none', primaryDisabled: true, busy: true };
    case 'failed':
      return {
        ...view,
        primaryLabel: 'Try again',
        primaryAction: 'send',
        message: { tone: 'critical', text: writeErrorText(input.failure) }
      };
    case 'session':
      return {
        ...view,
        primaryLabel: SIGN_IN_LABEL,
        primaryAction: 'sign-in',
        message: { tone: 'critical', text: SESSION_TEXT }
      };
    default:
      break;
  }
  let message: FooterView['message'] = null;
  if (input.showProblems && checked.targets === null) {
    // The count follows the list, so a fix lowers it at once.
    message = { tone: 'critical', text: problemsText(checked.problems) };
  } else if (input.savedText !== '' && !changed) {
    message = { tone: 'ok', text: input.savedText };
  }
  return { ...view, message, primaryDisabled: !changed, disabledReason: changed ? null : NO_CHANGE_TEXT };
}

/** Why Review is disabled in the edit mode. */
export const NO_CHANGE_TEXT = 'No change to review. Change the list first.';
