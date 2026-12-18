// The change log card: the sentence of each change, its kind (for the icon), the values, the day groups, and the
// state of the paged read. Pure.
//
// The rules (the contract is GET /admin/api/audit of src/admin/contract.ts):
// - The Worker keeps the newest 1000 changes, newest first, in pages with an opaque cursor.
// - An action that this page does not know still shows: its raw name, a neutral icon.
// - A read of the first page again (after a write, or with the page Refresh) keeps the pages that "Load more" added:
//   the new entries go on top, and an entry that is there already shows once.
// - A Worker older than the change log answers 404: one muted line, not an error.
// - The operator of an entry can be the text `relay`: the Worker made the change itself (it disconnected an alert
//   sender that Google refused).
import type { AuditEntry, AuditPage } from '../../lib/api';
import { modeText } from '../../lib/gas-mode';

/** The entries of one read. */
export const PAGE_SIZE = 25;

export const CHANGE_LOG_DESCRIPTION = 'Who changed what. The Worker keeps the newest 1000 changes.';
export const CHANGE_LOG_EMPTY_TITLE = 'No change yet';
export const CHANGE_LOG_EMPTY_TEXT =
  'Each pause, target, gas mode, endpoint, rebalance and gas bridge change shows here.';
export const CHANGE_LOG_OLD_TEXT = 'This Worker does not keep a change log yet. Deploy a new version.';

/** The kind of a change, for its icon. `other`: an action of a newer Worker. */
export type ChangeKind =
  | 'pause'
  | 'resume'
  | 'targets'
  | 'gas-mode'
  | 'rpc'
  | 'rebalance'
  | 'bridge'
  | 'sender'
  | 'other';

export function changeKind(action: string): ChangeKind {
  switch (action) {
    case 'chain_paused':
      return 'pause';
    case 'chain_resumed':
      return 'resume';
    case 'targets_set':
    case 'targets_reset':
      return 'targets';
    case 'gas_mode_set':
    case 'gas_mode_reset':
      return 'gas-mode';
    case 'rpc_set':
    case 'rpc_removed':
      return 'rpc';
    case 'rebalance_started':
      return 'rebalance';
    case 'gas_bridge_started':
      return 'bridge';
    case 'alert_sender_connected':
    case 'alert_sender_disconnected':
      return 'sender';
    default:
      return 'other';
  }
}

/** The chain of an entry in words: its name, else `chain 8453`, else `a chain`. */
function chainText(entry: AuditEntry): string {
  if (entry.chainName !== null && entry.chainName !== '') return entry.chainName;
  return entry.chainId === null ? 'a chain' : `chain ${entry.chainId}`;
}

/** The change in one sentence: `Paused deposits on Arc`. */
export function changeSentence(entry: AuditEntry): string {
  const chain = chainText(entry);
  switch (entry.action) {
    case 'chain_paused':
      return `Paused deposits on ${chain}`;
    case 'chain_resumed':
      return `Resumed deposits on ${chain}`;
    case 'targets_set':
      return `Changed the allowed contracts of ${chain}`;
    case 'targets_reset':
      return `Reset the allowed contracts of ${chain} to the deploy config`;
    case 'gas_mode_set':
      return entry.after === null ? 'Changed the gas mode' : `Set the gas mode to ${modeText(entry.after)}`;
    case 'gas_mode_reset':
      return 'Reset the gas mode to the deploy config';
    case 'rpc_set':
      return `Set the RPC endpoint of ${chain}`;
    case 'rpc_removed':
      return `Removed the RPC endpoint of ${chain}`;
    case 'rebalance_started':
      return `Started a rebalance on ${chain}`;
    case 'gas_bridge_started':
      // The Worker logs the source chain (Ethereum); the value of the entry names the destination.
      return `Started a gas bridge from ${chain}`;
    case 'alert_sender_connected':
      return 'Connected the alert sender';
    case 'alert_sender_disconnected':
      return 'Disconnected the alert sender';
    default:
      return entry.chainId === null && entry.chainName === null ? entry.action : `${entry.action} on ${chain}`;
  }
}

/** A value of an entry as the page shows it: a gas mode in words, else as the Worker sends it. */
function valueText(entry: AuditEntry, value: string): string {
  return changeKind(entry.action) === 'gas-mode' ? modeText(value) : value;
}

/**
 * The values of a change: `before → after` when both are there, `after` alone when there is no `before`, and
 * `before → none` when the change removed the value. Null when the entry has no value.
 */
export function changeValues(entry: AuditEntry): { before: string | null; after: string } | null {
  if (entry.after !== null) {
    return {
      before: entry.before === null ? null : valueText(entry, entry.before),
      after: valueText(entry, entry.after)
    };
  }
  if (entry.before !== null) return { before: valueText(entry, entry.before), after: 'none' };
  return null;
}

/** The values in one line for a screen reader: `from Sponsor to Deduct`. */
export function changeValuesLabel(values: { before: string | null; after: string }): string {
  return values.before === null ? `to ${values.after}` : `from ${values.before} to ${values.after}`;
}

function dayStart(at: number): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** The heading of a day: `Today`, `Yesterday`, or the local date (`Mon, Dec 14`). */
export function dayLabel(at: number, now: number): string {
  const days = Math.round((dayStart(now) - dayStart(at)) / 86_400_000);
  switch (days) {
    case 0:
      return 'Today';
    case 1:
      return 'Yesterday';
    default: {
      const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
      return new Date(at).toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(sameYear ? {} : { year: 'numeric' })
      });
    }
  }
}

export interface DayGroup {
  /** The start of the local day (ms), a stable key. */
  key: number;
  label: string;
  entries: AuditEntry[];
}

/** The entries in groups of one local day, in the order of the entries (newest first). */
export function groupByDay(entries: readonly AuditEntry[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const entry of entries) {
    const key = dayStart(entry.at);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.key === key) last.entries.push(entry);
    else groups.push({ key, label: dayLabel(entry.at, now), entries: [entry] });
  }
  return groups;
}

// ---------------------------------------------------------------------------------------------------------------
// The state of the paged read.
// ---------------------------------------------------------------------------------------------------------------

/**
 * `loading`: the first read is out. `ready`: entries are on screen (`entries` can be empty: the empty state).
 * `failed`: the first read failed. `old`: the Worker has no change log (404).
 */
export type LogPhase = 'loading' | 'ready' | 'failed' | 'old';

export interface LogState {
  phase: LogPhase;
  entries: AuditEntry[];
  nextCursor: string | null;
  /** The pages on screen: 1 after the first read, one more after each "Load more". */
  pages: number;
  /** A read of the first page is out (the first load, a retry, or a refresh with data on screen). */
  refreshing: boolean;
  /** The text of the failed first read, or of a failed refresh while data is on screen. */
  error: string | null;
  loadingMore: boolean;
  moreError: string | null;
}

export const INITIAL_LOG: LogState = {
  phase: 'loading',
  entries: [],
  nextCursor: null,
  pages: 0,
  refreshing: false,
  error: null,
  loadingMore: false,
  moreError: null
};

export type LogEvent =
  | { type: 'refresh-start' }
  | { type: 'refresh-done'; page: AuditPage }
  | { type: 'refresh-failed'; text: string }
  | { type: 'old' }
  | { type: 'more-start' }
  | { type: 'more-done'; page: AuditPage }
  | { type: 'more-failed'; text: string };

/** The entries of `first`, then the entries of `rest` that `first` does not hold. */
function mergeEntries(first: readonly AuditEntry[], rest: readonly AuditEntry[]): AuditEntry[] {
  const seen = new Set(first.map(entry => entry.id));
  return [...first, ...rest.filter(entry => !seen.has(entry.id))];
}

export function logReducer(state: LogState, event: LogEvent): LogState {
  switch (event.type) {
    case 'refresh-start':
      return { ...state, refreshing: true };
    case 'refresh-done': {
      // With more than one page on screen, the new first page goes on top and the cursor of the last page stays.
      const keep = state.phase === 'ready' && state.pages > 1;
      return {
        ...state,
        phase: 'ready',
        entries: keep ? mergeEntries(event.page.entries, state.entries) : event.page.entries,
        nextCursor: keep ? state.nextCursor : event.page.nextCursor,
        pages: keep ? state.pages : 1,
        refreshing: false,
        error: null
      };
    }
    case 'refresh-failed':
      return { ...state, phase: state.phase === 'ready' ? 'ready' : 'failed', refreshing: false, error: event.text };
    case 'old':
      return { ...INITIAL_LOG, phase: 'old' };
    case 'more-start':
      return { ...state, loadingMore: true, moreError: null };
    case 'more-done':
      return {
        ...state,
        entries: mergeEntries(state.entries, event.page.entries),
        nextCursor: event.page.nextCursor,
        pages: state.pages + 1,
        loadingMore: false,
        moreError: null
      };
    case 'more-failed':
      return { ...state, loadingMore: false, moreError: event.text };
  }
}

/** The count line under the list: `25 changes`, `1 change`. */
export function countText(state: LogState): string {
  const count = state.entries.length;
  const words = `${count} ${count === 1 ? 'change' : 'changes'}`;
  return state.nextCursor === null ? words : `${words} shown`;
}
