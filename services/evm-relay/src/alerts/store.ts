// The storage of the low-gas alerts, in the settings instance of the Sender class (SETTINGS_OBJECT_NAME of gas-mode.ts),
// in tables of its own. The settings record that the public routes read (SettingsStore.record) does not hold these
// tables, so no public route makes one more Durable Object call for the alerts.
//
// - alert_recipients: one row per operator email: `enabled` (default 1) and `last_seen` (milliseconds). The gate adds
//   the row when it makes a Google session, and a dashboard read moves `last_seen` at most once in LAST_SEEN_REFRESH_MS.
//   A row older than RECIPIENT_PRUNE_MS is removed.
// - alert_sender: at most one row: the email of the sender, the time of the connection, and the refresh token sealed
//   with the Google client secret (seal.ts). The store never opens the token: only the Worker has the secret. The token
//   never goes into an answer, a log line, an error or a change log entry.
// - alert_meta: the alert state (the JSON of AlertState of rule.ts) and the lease of a scheduled run.
// - alert_tests: the time of each test email of an operator, for the limit of ALERT_TEST_LIMIT in ALERT_TEST_WINDOW_MS.
//
// The lease: a scheduled run takes it (`runClaim`) before it sends, and gives it back with the new state (`runFinish`).
// The claim checks that the stored state is still the state that the run read, so two runs that overlap never send the
// same alert two times. A lease that a run never gave back ends by itself after ALERT_LEASE_MS.
import { isSimpleAddress, MAX_RECIPIENTS } from './gmail';
import { ALERT_TEST_LIMIT, ALERT_TEST_WINDOW_MS } from '../admin/contract';
import { AUDIT_SCHEMA, insertAuditEntry, type AuditInput } from '../audit';
import { notConfigured } from '../errors';
import { SETTINGS_OBJECT_NAME } from '../gas-mode';
import { isRecord } from '../http';
import type { SqlDatabase } from '../sender';
import type { Env } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** An operator gets alerts only when the dashboard saw the operator in this time. */
export const RECIPIENT_ACTIVE_MS = 90 * DAY_MS;
/** A recipient row older than this is removed. */
export const RECIPIENT_PRUNE_MS = 180 * DAY_MS;
/** A dashboard read moves `last_seen` only when it is older than this. */
export const LAST_SEEN_REFRESH_MS = DAY_MS;
/** A scheduled run keeps its lease for this time at most: 4 minutes, less than the 5 minutes of the cron. */
export const ALERT_LEASE_MS = 4 * 60 * 1000;
/** The `by` of a change log entry of a change that the Worker made itself. */
export const RELAY_OPERATOR = 'relay';
/** The stored text of the empty alert state. */
export const EMPTY_STATE = '{}';

/** The stored sender. `sealedToken` is the sealed refresh token: only the Worker can open it. */
export interface StoredSender {
  email: string;
  /** Milliseconds: the time of the connection. */
  at: number;
  sealedToken: string;
}

/** The alerts of one operator. */
export interface AlertsRecord {
  /** The choice of the operator: true when the operator has no row. */
  enabled: boolean;
  sender: StoredSender | null;
}

/** A new sender. */
export interface SenderWrite {
  /** The email of the session, which is also the email of the Google account. */
  email: string;
  sealedToken: string;
  /**
   * The sealed token of a stored sender of another operator that the Worker could not open (a changed client secret),
   * so it can be replaced. Null when no such sender is known.
   */
  replace: string | null;
}

/** `taken`: another operator is the sender. Nothing changed. */
export type SenderWriteResult = 'ok' | 'taken';

export interface SenderRemoval {
  /** The operator, or RELAY_OPERATOR. */
  by: string;
  /** The lines of the change log entry. */
  details: readonly string[];
  /** Remove the sender only when its sealed token is this one. Null: remove each sender. */
  onlyToken: string | null;
}

export interface SenderRemovalResult {
  /** The removed sender, or null when there was none (or another one, see `onlyToken`). */
  removed: StoredSender | null;
  /** The alerts of `by` after the removal. */
  record: AlertsRecord;
}

export type AlertTestStart =
  | { status: 'no_sender' }
  | { status: 'limited'; retryAfterMs: number }
  | { status: 'ok'; sender: StoredSender };

/** The read at the start of a scheduled run. */
export interface AlertRunRead {
  sender: StoredSender | null;
  /** The stored state as stored text. EMPTY_STATE when none is stored. */
  state: string;
}

export interface AlertClaimRequest {
  /** The `state` of the run's read. */
  expectedState: string;
  /** The sealed token of the run's read. */
  sealedToken: string;
  /** The allowed Workspace domain of the recipients, lower case. */
  domain: string;
}

/** A claim: the lease id, and the recipients of the alert, the most recent first. */
export interface AlertClaim {
  lease: string;
  recipients: string[];
}

/** The access of the Worker to the alert storage. */
export interface AlertStoreClient {
  /** The alerts of the operator. `touch`: add the operator, or move `last_seen`, when the row is older than a day. */
  read(email: string, touch: boolean): Promise<AlertsRecord>;
  /** Add the operator of a new Google session, or set its `last_seen` to now. */
  recordOperator(email: string): Promise<void>;
  setEnabled(email: string, enabled: boolean): Promise<AlertsRecord>;
  connectSender(write: SenderWrite): Promise<SenderWriteResult>;
  disconnectSender(removal: SenderRemoval): Promise<SenderRemovalResult>;
  testStart(email: string): Promise<AlertTestStart>;
  runRead(): Promise<AlertRunRead>;
  /** Null: another run holds the lease, the state changed since the read, or the sender changed. */
  runClaim(request: AlertClaimRequest): Promise<AlertClaim | null>;
  /** Store the state and end the lease. False when the lease is no longer this one: nothing is stored. */
  runFinish(lease: string, state: string): Promise<boolean>;
  /** Store the state with no lease, when the stored state is still `expected` and no run holds the lease. */
  runStore(expected: string, next: string): Promise<boolean>;
}

const SCHEMAS = [
  `CREATE TABLE IF NOT EXISTS alert_recipients (
    email TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alert_sender (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    email TEXT NOT NULL,
    at INTEGER NOT NULL,
    token TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS alert_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS alert_tests (email TEXT NOT NULL, at INTEGER NOT NULL)',
  AUDIT_SCHEMA
];

const STATE_KEY = 'state';
const LEASE_KEY = 'lease';

function corrupt(): Error {
  return new Error('The stored alert value has a bad value.');
}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/** A lease id: 16 random bytes in hex. */
function leaseId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The domain of an email, after its last `@`. */
function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/** The alert storage in the SQLite storage of the settings instance. The tests give node:sqlite. */
export class AlertStore {
  constructor(
    private readonly sql: SqlDatabase,
    private readonly now: () => number
  ) {
    for (const schema of SCHEMAS) sql.run(schema);
  }

  read(email: string, touch: boolean): AlertsRecord {
    if (touch) {
      const seen = this.lastSeen(email);
      if (seen === null || this.now() - seen >= LAST_SEEN_REFRESH_MS) this.seen(email);
    }
    return this.record(email);
  }

  recordOperator(email: string): void {
    this.sql.transaction(() => {
      this.seen(email);
      this.prune();
    });
  }

  setEnabled(email: string, enabled: boolean): AlertsRecord {
    this.sql.run(
      `INSERT INTO alert_recipients (email, enabled, last_seen) VALUES (?, ?, ?)
        ON CONFLICT (email) DO UPDATE SET enabled = excluded.enabled, last_seen = excluded.last_seen`,
      email,
      enabled ? 1 : 0,
      this.now()
    );
    return this.record(email);
  }

  /**
   * Store the sender, with its change log entry in the same transaction. A sender of another operator stays, unless
   * its sealed token is `write.replace`.
   */
  connectSender(write: SenderWrite): SenderWriteResult {
    const at = this.now();
    return this.sql.transaction((): SenderWriteResult => {
      const current = this.sender();
      const replaceable =
        current === null ||
        current.email === write.email ||
        (write.replace !== null && current.sealedToken === write.replace);
      if (!replaceable) return 'taken';
      this.sql.run(
        `INSERT INTO alert_sender (id, email, at, token) VALUES (1, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET email = excluded.email, at = excluded.at, token = excluded.token`,
        write.email,
        at,
        write.sealedToken
      );
      const entry: AuditInput = {
        by: write.email,
        chainId: null,
        action: 'alert_sender_connected',
        before: current?.email ?? null,
        after: write.email,
        details: []
      };
      insertAuditEntry(this.sql, entry, at);
      return 'ok';
    });
  }

  /**
   * Remove the sender, the alert state and the lease, with the change log entry in the same transaction. Nothing
   * changes when there is no sender, or when `onlyToken` is not the stored token.
   */
  disconnectSender(removal: SenderRemoval): SenderRemovalResult {
    const at = this.now();
    const removed = this.sql.transaction((): StoredSender | null => {
      const current = this.sender();
      if (current === null) return null;
      if (removal.onlyToken !== null && current.sealedToken !== removal.onlyToken) return null;
      this.sql.run('DELETE FROM alert_sender');
      this.sql.run('DELETE FROM alert_meta WHERE key IN (?, ?)', STATE_KEY, LEASE_KEY);
      const entry: AuditInput = {
        by: removal.by,
        chainId: null,
        action: 'alert_sender_disconnected',
        before: current.email,
        after: null,
        details: removal.details
      };
      insertAuditEntry(this.sql, entry, at);
      return current;
    });
    return { removed, record: this.record(removal.by) };
  }

  /** Count one test email of the operator, when the sender exists and the operator is under the limit. */
  testStart(email: string): AlertTestStart {
    const now = this.now();
    return this.sql.transaction((): AlertTestStart => {
      const sender = this.sender();
      if (sender === null) return { status: 'no_sender' };
      this.sql.run('DELETE FROM alert_tests WHERE at <= ?', now - ALERT_TEST_WINDOW_MS);
      const times = this.sql
        .run('SELECT at FROM alert_tests WHERE email = ? ORDER BY at', email)
        .map(row => (isTime(row.at) ? row.at : now));
      const [oldest] = times;
      if (times.length >= ALERT_TEST_LIMIT && oldest !== undefined) {
        return { status: 'limited', retryAfterMs: Math.max(1, oldest + ALERT_TEST_WINDOW_MS - now) };
      }
      this.sql.run('INSERT INTO alert_tests (email, at) VALUES (?, ?)', email, now);
      return { status: 'ok', sender };
    });
  }

  runRead(): AlertRunRead {
    return { sender: this.sender(), state: this.meta(STATE_KEY) ?? EMPTY_STATE };
  }

  runClaim(request: AlertClaimRequest): AlertClaim | null {
    const now = this.now();
    return this.sql.transaction((): AlertClaim | null => {
      const lease = this.lease();
      if (lease !== null && lease.until > now) return null;
      if ((this.meta(STATE_KEY) ?? EMPTY_STATE) !== request.expectedState) return null;
      if (this.sender()?.sealedToken !== request.sealedToken) return null;
      const id = leaseId();
      this.setMeta(LEASE_KEY, JSON.stringify({ id, until: now + ALERT_LEASE_MS }));
      this.prune();
      return { lease: id, recipients: this.recipients(request.domain, now) };
    });
  }

  runFinish(lease: string, state: string): boolean {
    return this.sql.transaction((): boolean => {
      if (this.lease()?.id !== lease) return false;
      this.setMeta(STATE_KEY, state);
      this.sql.run('DELETE FROM alert_meta WHERE key = ?', LEASE_KEY);
      return true;
    });
  }

  runStore(expected: string, next: string): boolean {
    const now = this.now();
    return this.sql.transaction((): boolean => {
      const lease = this.lease();
      if (lease !== null && lease.until > now) return false;
      if ((this.meta(STATE_KEY) ?? EMPTY_STATE) !== expected) return false;
      this.setMeta(STATE_KEY, next);
      return true;
    });
  }

  /**
   * The recipients of an alert: each operator with `enabled`, seen in RECIPIENT_ACTIVE_MS, with a simple address of
   * the domain. At most MAX_RECIPIENTS, the most recently seen first.
   */
  private recipients(domain: string, now: number): string[] {
    const rows = this.sql.run(
      'SELECT email FROM alert_recipients WHERE enabled = 1 AND last_seen >= ? ORDER BY last_seen DESC, email',
      now - RECIPIENT_ACTIVE_MS
    );
    const emails: string[] = [];
    for (const { email } of rows) {
      if (typeof email !== 'string' || !isSimpleAddress(email) || domainOf(email) !== domain) continue;
      emails.push(email);
      if (emails.length === MAX_RECIPIENTS) break;
    }
    return emails;
  }

  private record(email: string): AlertsRecord {
    const [row] = this.sql.run('SELECT enabled FROM alert_recipients WHERE email = ?', email);
    return { enabled: row === undefined ? true : row.enabled === 1, sender: this.sender() };
  }

  private lastSeen(email: string): number | null {
    const [row] = this.sql.run('SELECT last_seen FROM alert_recipients WHERE email = ?', email);
    if (row === undefined) return null;
    if (!isTime(row.last_seen)) throw corrupt();
    return row.last_seen;
  }

  /** Add the operator with alerts on, or set its `last_seen` to now. */
  private seen(email: string): void {
    this.sql.run(
      `INSERT INTO alert_recipients (email, enabled, last_seen) VALUES (?, 1, ?)
        ON CONFLICT (email) DO UPDATE SET last_seen = excluded.last_seen`,
      email,
      this.now()
    );
  }

  private prune(): void {
    this.sql.run('DELETE FROM alert_recipients WHERE last_seen < ?', this.now() - RECIPIENT_PRUNE_MS);
  }

  private sender(): StoredSender | null {
    const [row] = this.sql.run('SELECT email, at, token FROM alert_sender WHERE id = 1');
    if (row === undefined) return null;
    const { email, at, token } = row;
    if (typeof email !== 'string' || !isTime(at) || typeof token !== 'string') throw corrupt();
    return { email, at, sealedToken: token };
  }

  private lease(): { id: string; until: number } | null {
    const value = this.meta(LEASE_KEY);
    if (value === null) return null;
    try {
      const parsed: unknown = JSON.parse(value);
      if (!isRecord(parsed)) return null;
      const { id, until } = parsed;
      return typeof id === 'string' && isTime(until) ? { id, until } : null;
    } catch {
      // A damaged lease is no lease: the alerts never stop for it.
      return null;
    }
  }

  private meta(key: string): string | null {
    const [row] = this.sql.run('SELECT value FROM alert_meta WHERE key = ?', key);
    if (row === undefined) return null;
    if (typeof row.value !== 'string') throw corrupt();
    return row.value;
  }

  private setMeta(key: string, value: string): void {
    this.sql.run(
      'INSERT INTO alert_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }
}

/** The alert storage of the Durable Object binding: the settings instance. A missing binding fails each call. */
export function durableAlerts(env: Env): AlertStoreClient {
  const stub = () => {
    const namespace = env.RELAY_SENDER;
    if (namespace === undefined) throw notConfigured();
    return namespace.get(namespace.idFromName(SETTINGS_OBJECT_NAME));
  };
  return {
    read: async (email, touch) => stub().alertsRead(email, touch),
    recordOperator: async email => stub().alertsRecordOperator(email),
    setEnabled: async (email, enabled) => stub().alertsSetEnabled(email, enabled),
    connectSender: async write => stub().alertsConnectSender(write),
    disconnectSender: async removal => stub().alertsDisconnectSender(removal),
    testStart: async email => stub().alertsTestStart(email),
    runRead: async () => stub().alertsRunRead(),
    runClaim: async request => stub().alertsRunClaim(request),
    runFinish: async (lease, state) => stub().alertsRunFinish(lease, state),
    runStore: async (expected, next) => stub().alertsRunStore(expected, next)
  };
}
