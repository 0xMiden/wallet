// The change log of the operator dashboard: one entry for each operator action that changes how the relay works (who,
// when, what, the value before and after). The settings instance of the Sender class (gas-mode.ts) keeps it in one
// table, and keeps only the newest AUDIT_MAX_ENTRIES entries.
//
// An entry never holds a secret, a URL, a token, a cookie or a request body. The writers give short texts only: a host
// name (never a URL), a gas mode, a count, an address with its label, an amount with its symbols. The functions here
// also cut each text to AUDIT_VALUE_MAX characters and remove control characters, so a stored entry stays short.
import {
  AUDIT_DETAILS_MAX,
  AUDIT_MAX_ENTRIES,
  AUDIT_VALUE_MAX,
  type AuditAction,
  type AuditEntry,
  type TargetEntry
} from './admin/contract';
import type { Hex } from './parse';
import type { SqlDatabase, SqlValue } from './sender';

/** A new entry, as a route gives it. The store adds the id and the time. */
export interface AuditInput {
  /** The verified email of the operator's session, or `relay` for a change that the Worker made itself. */
  by: string;
  chainId: number | null;
  action: AuditAction;
  before: string | null;
  after: string | null;
  details: readonly string[];
}

/** A stored entry: an entry of the API without `chainName`, which the route adds. */
export type AuditRecord = Omit<AuditEntry, 'chainName'>;

export interface AuditQuery {
  /** 1 to AUDIT_PAGE_MAX. */
  limit: number;
  /** The id of the last entry of the page before, or null for the first page. */
  before: number | null;
}

export interface AuditRecordPage {
  entries: AuditRecord[];
  /** The id that the next page starts below, or null on the last page. */
  nextBefore: number | null;
}

// The id is the rowid. The table never removes its newest row, so an id is never used again.
export const AUDIT_SCHEMA = `CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  by TEXT NOT NULL,
  chain_id INTEGER,
  action TEXT NOT NULL,
  before TEXT,
  after TEXT,
  details TEXT NOT NULL
)`;

/** Control characters and format characters (bidi, zero width). */
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

/** The text with each unprintable character as a space, cut to AUDIT_VALUE_MAX characters. */
export function clipText(text: string): string {
  const clean = text.replace(UNPRINTABLE, ' ').trim();
  return clean.length <= AUDIT_VALUE_MAX ? clean : `${clean.slice(0, AUDIT_VALUE_MAX - 1)}…`;
}

function clipValue(value: string | null): string | null {
  return value === null ? null : clipText(value);
}

/** At most AUDIT_DETAILS_MAX lines. A longer list keeps its first lines and ends with the count of the others. */
export function clipDetails(details: readonly string[]): string[] {
  const lines = details.map(clipText);
  if (lines.length <= AUDIT_DETAILS_MAX) return lines;
  const kept = lines.slice(0, AUDIT_DETAILS_MAX - 1);
  return [...kept, `And ${lines.length - kept.length} more changes.`];
}

/**
 * Insert the entry and remove the entries older than the newest AUDIT_MAX_ENTRIES. The caller runs it inside its own
 * storage transaction, so the entry commits with the change that it records.
 */
export function insertAuditEntry(sql: SqlDatabase, input: AuditInput, at: number): void {
  sql.run(
    'INSERT INTO audit_log (at, by, chain_id, action, before, after, details) VALUES (?, ?, ?, ?, ?, ?, ?)',
    at,
    clipText(input.by),
    input.chainId,
    input.action,
    clipValue(input.before),
    clipValue(input.after),
    JSON.stringify(clipDetails(input.details))
  );
  sql.run(
    'DELETE FROM audit_log WHERE id <= (SELECT id FROM audit_log ORDER BY id DESC LIMIT 1 OFFSET ?)',
    AUDIT_MAX_ENTRIES
  );
}

function corrupt(): Error {
  return new Error('The stored change log entry has a bad value.');
}

function integerOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw corrupt();
  return value;
}

function textOrNull(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw corrupt();
  return value;
}

function actionOf(value: unknown): AuditAction {
  switch (value) {
    case 'chain_paused':
    case 'chain_resumed':
    case 'targets_set':
    case 'targets_reset':
    case 'gas_mode_set':
    case 'gas_mode_reset':
    case 'rpc_set':
    case 'rpc_removed':
    case 'rebalance_started':
    case 'gas_bridge_started':
    case 'alert_sender_connected':
    case 'alert_sender_disconnected':
      return value;
    default:
      throw corrupt();
  }
}

function detailsOf(value: unknown): string[] {
  if (typeof value !== 'string') throw corrupt();
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw corrupt();
  return parsed.map((line: unknown) => {
    if (typeof line !== 'string') throw corrupt();
    return line;
  });
}

function recordOf(row: Record<string, unknown>): AuditRecord {
  const by = textOrNull(row.by);
  if (by === null) throw corrupt();
  return {
    id: String(integerOf(row.id)),
    at: integerOf(row.at),
    by,
    chainId: row.chain_id === null ? null : integerOf(row.chain_id),
    action: actionOf(row.action),
    before: textOrNull(row.before),
    after: textOrNull(row.after),
    details: detailsOf(row.details)
  };
}

/** One page of the change log, newest first. The read asks for one entry more than the page. */
export function readAuditPage(sql: SqlDatabase, query: AuditQuery): AuditRecordPage {
  const bindings: SqlValue[] = [query.before ?? Number.MAX_SAFE_INTEGER, query.limit + 1];
  const rows = sql.run('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?', ...bindings);
  const page = rows.slice(0, query.limit).map(recordOf);
  const last = page.at(-1);
  return { entries: page, nextBefore: rows.length > query.limit && last !== undefined ? Number(last.id) : null };
}

// ---------------------------------------------------------------------------------------------------------------
// The texts of the entries.
// ---------------------------------------------------------------------------------------------------------------

/** `0x1234…abcd`: the first 4 and the last 4 hex digits of an address. */
export function shortAddress(address: Hex): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** `3 of 5 contracts`: the count of the list in effect, and the count of the deploy targets. */
export function targetsCountText(list: readonly TargetEntry[], deploy: readonly Hex[]): string {
  return `${list.length} of ${deploy.length} ${deploy.length === 1 ? 'contract' : 'contracts'}`;
}

function targetLine(verb: 'Added' | 'Removed', entry: TargetEntry): string {
  const label = entry.label === null ? '' : ` (${entry.label})`;
  return `${verb} ${shortAddress(entry.address)}${label}`;
}

/**
 * One line for each contract that the change removes from the allowed list, then one for each that it adds, in list
 * order. The label of a line is the label of its list: the old list for a removal, the new list for an addition.
 */
export function targetsChangeLines(before: readonly TargetEntry[], after: readonly TargetEntry[]): string[] {
  const has = (list: readonly TargetEntry[], entry: TargetEntry) => list.some(item => item.address === entry.address);
  return [
    ...before.filter(entry => !has(after, entry)).map(entry => targetLine('Removed', entry)),
    ...after.filter(entry => !has(before, entry)).map(entry => targetLine('Added', entry))
  ];
}

/** The amount in whole tokens with no trailing zero, for example `412.18`. */
export function tokenAmountText(amount: bigint, decimals: number): string {
  if (decimals === 0) return amount.toString();
  const digits = amount.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  const whole = digits.slice(0, -decimals);
  return fraction === '' ? whole : `${whole}.${fraction}`;
}

/** A token symbol of the chain for a log text: printable ASCII only, at most 16 characters, else `TOKEN`. */
export function symbolText(symbol: string): string {
  return /^[\x21-\x7e]{1,16}$/.test(symbol) ? symbol : 'TOKEN';
}
