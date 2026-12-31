// The Sender: it chooses the relayer nonce, signs the relay transaction, stores it and only then broadcasts it. A
// timer (the Durable Object alarm) then follows each stored transaction to its receipt: it sends the same bytes again,
// replaces the fee of a slow transaction, and cancels a transaction whose batch deadline passed or whose batch reverts
// in simulation. One Sender serves one chain. The Durable Object in sender-object.ts wraps this class; the tests give
// its dependencies.
import {
  keccak256,
  parseTransaction,
  type TransactionSerializableEIP1559,
  type TransactionSerializableEIP7702
} from 'viem';

import { maxFeeOf, type BroadcastOutcome, type FeeQuote, type ReceiptStatus, type RelayAuthorization } from './chain';
import { notConfigured } from './errors';
import type { Hex } from './parse';
import type { RetryCall, RetrySimulation } from './retry-simulation';
import type { Env } from './types';

/** The time from one tick to the next while a relay is pending. */
export const TICK_INTERVAL_MS = 30_000;
/**
 * A row with no receipt this long after its last signature is late: each tick simulates its batch again, and gives it
 * new fees when its fees are below the market. It is 5 seconds less than a tick. The alarm of a lone relay is armed just
 * before its signature time is stored, so with the full interval, the first tick could come some milliseconds too early.
 */
export const REPLACE_AFTER_MS = TICK_INTERVAL_MS - 5_000;
/** A late row whose fees are not below the market gets higher fees only this long after its last signature. */
export const ESCALATE_AFTER_MS = 3 * 60_000;
/** An escalation does not take the priority fee above this multiple of the priority fee that the node suggests now. */
export const MAX_PRIORITY_FEE_MULTIPLE = 4n;
/** A new fee is at least the old fee plus this percentage. Nodes refuse a replacement below about +10 %. */
export const FEE_BUMP_PERCENT = 15n;
/** A tick or a submit deletes a final row whose last change is older than this. */
export const FINAL_ROW_TTL_MS = 24 * 60 * 60_000;
/**
 * The time in which the Sender counts the recovery relays that the relayer pays for (recovery.ts), from `created_at`.
 * It must not be longer than FINAL_ROW_TTL_MS: the cleanup reads `updated_at`, which is never before `created_at`, so
 * a row in the window is always still in the table.
 */
export const RECOVERY_WINDOW_MS = FINAL_ROW_TTL_MS;
/** The most recovery relays of one address in RECOVERY_WINDOW_MS. */
export const MAX_RECOVERIES_PER_ADDRESS = 10;
/** The most recovery relays of the chain in RECOVERY_WINDOW_MS. */
export const MAX_RECOVERIES_PER_CHAIN = 50;
/** The largest `retryAfter` of a reached recovery limit, in seconds. */
export const MAX_RECOVERY_RETRY_AFTER_S = 3_600;
/** A pending row gets a cancel transaction when its batch deadline is more than this far in the past. */
export const CANCEL_AFTER_DEADLINE_MS = 60_000;
/** The gas limit of a cancel transaction: a plain transfer with no data. */
export const CANCEL_GAS = 21_000n;

export type SqlValue = string | number | null;

/** The SQL access of the Sender. The Durable Object gives its SQLite storage; the tests give node:sqlite. */
export interface SqlDatabase {
  /** Run one statement with its bindings and return its rows. */
  run(query: string, ...bindings: SqlValue[]): Record<string, unknown>[];
  /** Run the closure in one transaction. It commits when the closure returns and rolls back when it throws. */
  transaction<T>(closure: () => T): T;
}

export type RelayTransaction = TransactionSerializableEIP1559 | TransactionSerializableEIP7702;

export interface SenderDeps {
  sql: SqlDatabase;
  /** The address of the current relayer key, lower case. Throws when the key is not valid. */
  relayer(): Hex;
  /** Sign with the current relayer key. Return the signed transaction bytes. */
  sign(transaction: RelayTransaction): Promise<Hex>;
  /** Send signed bytes to the chain. Throws on a failure; a later tick sends the stored bytes again. */
  broadcast(chainId: number, raw: Hex): Promise<BroadcastOutcome>;
  /** The receipt status of each hash, in hash order, in one JSON-RPC batch. Null while the chain has no receipt. */
  receipts(chainId: number, hashes: readonly Hex[]): Promise<(ReceiptStatus | null)[]>;
  /** The fees that the node suggests now. */
  fees(chainId: number): Promise<FeeQuote>;
  /** Simulate the transactions of late rows on the latest state of the chain, in call order. */
  simulate(chainId: number, calls: readonly RetryCall[]): Promise<RetrySimulation[]>;
  /** The time of the armed alarm, or null when none is armed. */
  alarmAt(): Promise<number | null>;
  /** Arm the alarm at this time, in place of an armed one. */
  schedule(atMs: number): Promise<void>;
  now(): number;
}

/**
 * `succeeded`: the relay transaction was mined with status 1. This does not prove that Calibur ran the batch: when the
 * key of the address itself clears or replaces its EIP-7702 delegation after the route read the chain and before
 * inclusion, the type-2 call runs no Calibur code and, in deduct mode, no fee call. Only that key can do this.
 * `expired`: the batch was not executed and never will be. A cancel transaction took its relayer nonce, and `txHash` is
 * that cancel transaction. The Sender cancels after the batch deadline, or before it after two consecutive reverting
 * simulations of a late row.
 */
export type RelayJobState = 'pending' | 'succeeded' | 'reverted' | 'expired';

/** The answer of the relay routes. */
export interface RelayJob {
  id: Hex;
  state: RelayJobState;
  txHash: Hex;
}

/** A checked relay, which the route hands to the Sender of its chain. */
export interface SubmitJob {
  /** The EIP-712 digest of the batch. */
  id: Hex;
  chainId: number;
  evmAddress: Hex;
  /** The calldata of `execute` on the address. It encodes every call of the batch. */
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Sent in a type 4 transaction when it is not null, else the transaction is type 2. */
  authorization: RelayAuthorization | null;
  /** The batch deadline, in unix seconds. */
  deadline: number;
  /** The pending transaction count of the relayer, as the route read it. */
  chainNonce: number;
  /** True for a recovery batch that pays no fee in `deduct` mode. The recovery limits count it. */
  sponsoredRecovery: boolean;
}

/**
 * `busy`: another relay of the address is pending; `id` is that relay. `recovery_limited`: the address or the chain
 * reached its recovery limit; `retryAfter` is in seconds.
 */
export type SubmitOutcome =
  | { status: 'job'; job: RelayJob }
  | { status: 'busy'; id: Hex }
  | { status: 'recovery_limited'; retryAfter: number };

/** The relay access of a route. One client per chain. */
export interface SenderClient {
  get(id: Hex): Promise<RelayJob | null>;
  refresh?(id: Hex): Promise<RelayJob | null>;
  recoveryRetryAfter?(address: Hex): Promise<number | null>;
  submit(job: SubmitJob): Promise<SubmitOutcome>;
}

export type SenderDirectory = (chainId: number) => SenderClient;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  // `relayer` is the address of the key that signed the row. `sent_hashes` is a JSON array of every hash broadcast for
  // the row. `cancel_hashes` is the JSON array of the hashes in `sent_hashes` that are cancel transactions; a row with
  // one is cancelling. A final row has no signed bytes, because they hold the user's signature.
  `CREATE TABLE IF NOT EXISTS inflight (
    id TEXT PRIMARY KEY,
    evm_address TEXT NOT NULL,
    relayer TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    sent_hashes TEXT NOT NULL,
    cancel_hashes TEXT NOT NULL DEFAULT '[]',
    raw_tx TEXT,
    nonce INTEGER NOT NULL,
    max_fee TEXT NOT NULL,
    max_priority_fee TEXT NOT NULL,
    deadline INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'succeeded', 'reverted', 'expired')),
    attempts INTEGER NOT NULL,
    nonce_used INTEGER NOT NULL DEFAULT 0,
    revert_seen INTEGER NOT NULL DEFAULT 0,
    sponsored_recovery INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    signed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (state <> 'pending' OR raw_tx IS NOT NULL)
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS inflight_open_address ON inflight (evm_address) WHERE state = 'pending'",
  // A nonce belongs to one relayer account, so a pending row of an old key can hold the nonce of a new key's row.
  "CREATE UNIQUE INDEX IF NOT EXISTS inflight_pending_nonce ON inflight (relayer, nonce) WHERE state = 'pending'"
];

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** A pending row, as the timer reads it. */
interface PendingRow {
  id: Hex;
  /** The address of the key that signed the row. */
  relayer: Hex;
  nonce: number;
  raw: Hex;
  maxFee: bigint;
  maxPriorityFee: bigint;
  /** Unix seconds. */
  deadline: number;
  attempts: number;
  nonceUsed: boolean;
  revertSeen: boolean;
  signedAt: number;
  /** Every hash broadcast for the row, the current one last. */
  hashes: Hex[];
  /** The hashes of `hashes` that are cancel transactions. The row is cancelling when this is not empty. */
  cancelHashes: Hex[];
}

/**
 * What is due for a pending row that has no receipt. `cancel`: a cancel transaction at the row's nonce. `bump_cancel`:
 * the same cancel with higher fees, when it needs them. `retry`: a simulation of the user's batch, which then decides
 * between higher fees, a cancel and the stored bytes. `resend`: send the stored bytes again.
 */
type RowAction = 'cancel' | 'bump_cancel' | 'retry' | 'resend';

/** The signed bytes that a tick sends after its exclusive section. */
interface Outgoing {
  id: Hex;
  raw: Hex;
}

function corrupt(): Error {
  return new Error('The stored relay has a bad value.');
}

function stateOf(value: unknown): RelayJobState {
  switch (value) {
    case 'pending':
    case 'succeeded':
    case 'reverted':
    case 'expired':
      return value;
    default:
      throw new Error('The stored relay has an unknown state.');
  }
}

// The state follows the receipt status only. It names the transaction, not the batch.
function finalStateOf(status: ReceiptStatus): RelayJobState {
  switch (status) {
    case 'success':
      return 'succeeded';
    case 'reverted':
      return 'reverted';
  }
}

function hexOf(value: unknown): Hex {
  if (typeof value !== 'string' || !value.startsWith('0x')) throw corrupt();
  return `0x${value.slice(2)}`;
}

function integerOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw corrupt();
  return value;
}

function amountOf(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) throw corrupt();
  return BigInt(value);
}

function hashesOf(value: unknown): Hex[] {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
  if (!Array.isArray(parsed)) throw corrupt();
  return parsed.map(hexOf);
}

function pendingRowOf(row: Record<string, unknown>): PendingRow {
  return {
    id: hexOf(row.id),
    relayer: hexOf(row.relayer),
    nonce: integerOf(row.nonce),
    raw: hexOf(row.raw_tx),
    maxFee: amountOf(row.max_fee),
    maxPriorityFee: amountOf(row.max_priority_fee),
    deadline: integerOf(row.deadline),
    attempts: integerOf(row.attempts),
    nonceUsed: integerOf(row.nonce_used) !== 0,
    revertSeen: integerOf(row.revert_seen) !== 0,
    signedAt: integerOf(row.signed_at),
    hashes: hashesOf(row.sent_hashes),
    cancelHashes: hashesOf(row.cancel_hashes)
  };
}

type AuthorizationList = NonNullable<TransactionSerializableEIP7702['authorizationList']>;

function transactionOf(
  chainId: number,
  {
    to,
    data,
    gas,
    authorizationList
  }: { to: Hex; data: Hex; gas: bigint; authorizationList: AuthorizationList | null },
  nonce: number,
  fees: Fees
): RelayTransaction {
  const fields = { chainId, nonce, to, data, value: 0n, gas, ...fees };
  if (authorizationList === null) return { ...fields, type: 'eip1559' };
  return { ...fields, type: 'eip7702', authorizationList };
}

/**
 * The call of a pending row, decoded from its signed bytes. Only the fields that a fee replacement signs again are
 * copied, never the parsed object: its `r`, `s`, `v` and `yParity` would serialize as the old signature.
 */
function callOf(row: PendingRow): { to: Hex; data: Hex; gas: bigint; authorizationList: AuthorizationList | null } {
  const parsed = parseTransaction(row.raw);
  if (parsed.type !== 'eip1559' && parsed.type !== 'eip7702') throw corrupt();
  const { to, data, gas, chainId, nonce, value } = parsed;
  if (to === undefined || to === null || data === undefined || gas === undefined || chainId === undefined)
    throw corrupt();
  if (nonce !== row.nonce || (value !== undefined && value !== 0n)) throw corrupt();
  if (parsed.type === 'eip1559') return { to, data, gas, authorizationList: null };
  if (parsed.authorizationList === undefined || parsed.authorizationList.length === 0) throw corrupt();
  return { to, data, gas, authorizationList: parsed.authorizationList };
}

function larger(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * The old fee plus FEE_BUMP_PERCENT, rounded up, and at least the old fee plus 1. A node takes a replacement at the
 * same nonce only when both fees are higher than the old fees and at least about 10 % higher; the extra 1 makes a fee
 * of 0 higher too.
 */
function bumped(fee: bigint): bigint {
  return larger((fee * (100n + FEE_BUMP_PERCENT) + 99n) / 100n, fee + 1n);
}

/** The fees of a transaction that replaces the row at its nonce: the node's fees or the bumped old fees. */
function replacementFees(row: PendingRow, quote: FeeQuote): Fees {
  return {
    maxFeePerGas: larger(maxFeeOf(quote), bumped(row.maxFee)),
    maxPriorityFeePerGas: larger(quote.priorityFee, bumped(row.maxPriorityFee))
  };
}

/**
 * True when a late row needs higher fees. Fees below the market (the next base fee plus the priority fee of the node)
 * need them now. Other fees need them only ESCALATE_AFTER_MS after the last signature, and only while the bumped
 * priority fee, which the relayer really pays, is at most MAX_PRIORITY_FEE_MULTIPLE times the one of the node. So
 * repeated bumps do not grow without a limit while the market is calm.
 */
function needsHigherFees(row: PendingRow, quote: FeeQuote, now: number): boolean {
  if (row.maxPriorityFee < quote.priorityFee || row.maxFee < quote.baseFee + quote.priorityFee) return true;
  if (now - row.signedAt < ESCALATE_AFTER_MS) return false;
  const capBase = quote.priorityFee > 0n ? quote.priorityFee : 1n;
  return bumped(row.maxPriorityFee) <= MAX_PRIORITY_FEE_MULTIPLE * capBase;
}

/** The cancel transaction of a row: 0 from the relayer to itself, with no data, at the row's nonce. */
function cancelTransactionOf(chainId: number, relayer: Hex, nonce: number, fees: Fees): RelayTransaction {
  return { type: 'eip1559', chainId, nonce, to: relayer, value: 0n, gas: CANCEL_GAS, ...fees };
}

/** The mined hash of the row and its status, or null when no hash of the row has a receipt. */
function minedOf(row: PendingRow, mined: ReadonlyMap<Hex, ReceiptStatus>): { hash: Hex; status: ReceiptStatus } | null {
  for (const hash of row.hashes) {
    const status = mined.get(hash);
    if (status !== undefined) return { hash, status };
  }
  return null;
}

/** What one submit decided inside the exclusive section. `raw` is set only when it stored a new transaction. */
interface Stored {
  outcome: SubmitOutcome;
  raw: Hex | null;
}

/**
 * Insert `key -> value` into a Map capped at `max` entries, moving updated keys to the tail,
 * pruning expired entries first, and evicting the oldest entry if the map is still full.
 */
export function setBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  max: number,
  isExpired: (value: V) => boolean
): void {
  map.delete(key);
  if (map.size >= max) {
    for (const [k, v] of map) {
      if (isExpired(v)) map.delete(k);
    }
  }
  while (map.size >= max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
  map.set(key, value);
}

export class RelaySender {
  /** The tail of the exclusive queue. Each task runs after the one before it settles. */
  private queue: Promise<unknown> = Promise.resolve();
  static readonly REFRESH_THROTTLE_MS = 1_500;
  private static readonly REFRESH_MAP_MAX = 256;
  private readonly lastRefreshAt = new Map<string, number>();

  constructor(private readonly deps: SenderDeps) {
    for (const statement of SCHEMA) deps.sql.run(statement);
    const columns = deps.sql.run('PRAGMA table_info(inflight)');
    if (!columns.some(column => column.name === 'revert_seen')) {
      deps.sql.run('ALTER TABLE inflight ADD COLUMN revert_seen INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.some(column => column.name === 'sponsored_recovery')) {
      deps.sql.run('ALTER TABLE inflight ADD COLUMN sponsored_recovery INTEGER NOT NULL DEFAULT 0');
    }
    deps.sql.run(
      'CREATE INDEX IF NOT EXISTS inflight_sponsored_recovery ON inflight (created_at, evm_address) WHERE sponsored_recovery = 1'
    );
  }

  /** The stored relay, or null. */
  get(id: Hex): RelayJob | null {
    const [row] = this.deps.sql.run('SELECT id, state, tx_hash FROM inflight WHERE id = ?', id);
    if (row === undefined) return null;
    return { id: hexOf(row.id), state: stateOf(row.state), txHash: hexOf(row.tx_hash) };
  }

  /**
   * Poll receipts on-demand for a single pending relay, throttled per job.
   * Never re-broadcasts and never resets the 30s alarm.
   */
  async refresh(id: Hex): Promise<RelayJob | null> {
    const [row] = this.deps.sql.run(
      'SELECT id, state, tx_hash, sent_hashes, cancel_hashes FROM inflight WHERE id = ?',
      id
    );
    if (row === undefined) return null;
    const stored: RelayJob = { id: hexOf(row.id), state: stateOf(row.state), txHash: hexOf(row.tx_hash) };
    if (stored.state !== 'pending') {
      this.lastRefreshAt.delete(id);
      return stored;
    }
    const chainId = this.boundChain();
    if (chainId === null) return stored;

    const now = this.deps.now();
    const last = this.lastRefreshAt.get(id);
    if (last !== undefined && now - last < RelaySender.REFRESH_THROTTLE_MS) return stored;
    setBounded(
      this.lastRefreshAt,
      id,
      now,
      RelaySender.REFRESH_MAP_MAX,
      ts => now - ts >= RelaySender.REFRESH_THROTTLE_MS
    );

    const sentHashes = hashesOf(row.sent_hashes);
    const cancelHashes = hashesOf(row.cancel_hashes);
    let statuses: (ReceiptStatus | null)[];
    try {
      statuses = await this.deps.receipts(chainId, sentHashes);
    } catch {
      return stored;
    }
    if (statuses.length !== sentHashes.length) return stored;

    let matched: { hash: Hex; status: ReceiptStatus } | null = null;
    for (let i = 0; i < sentHashes.length; i += 1) {
      const status = statuses[i];
      const hash = sentHashes[i];
      if (status !== null && status !== undefined && hash !== undefined) {
        matched = { hash, status };
        break;
      }
    }
    if (matched === null) return stored;

    const finalState = cancelHashes.includes(matched.hash) ? 'expired' : finalStateOf(matched.status);
    return this.exclusive(async () => {
      const current = this.get(id);
      if (current === null) return null;
      if (current.state !== 'pending') {
        this.lastRefreshAt.delete(id);
        return current;
      }
      this.finish(id, matched.hash, finalState);
      this.lastRefreshAt.delete(id);
      return this.get(id);
    });
  }

  /**
   * Store and send a relay. The same id again returns the stored relay. The broadcast runs after the exclusive
   * section, and its failure does not fail the submit: the row keeps the signed bytes for a later attempt.
   */
  async submit(job: SubmitJob): Promise<SubmitOutcome> {
    const { outcome, raw } = await this.exclusive(async () => {
      const stored = await this.store(job);
      // A new row armed the alarm before it committed. The known and busy paths heal a pending row without an alarm.
      if (stored.raw === null) await this.armIfIdle();
      return stored;
    });
    if (raw !== null) await this.send(job.chainId, job.id, raw);
    return outcome;
  }

  /**
   * Follow every pending relay once: the alarm handler. A chain failure does not throw: it changes no row, writes one
   * log line, and the next alarm still comes while a pending row remains.
   */
  async tick(): Promise<void> {
    const chainId = this.boundChain();
    try {
      if (chainId !== null) await this.follow(chainId);
    } catch {
      // A fixed text and the chain id only: an error can hold an RPC URL or signed bytes.
      console.error(`evm-relay: a Sender tick failed on chain ${chainId ?? 'unknown'}.`);
    }
    await this.exclusive(async () => {
      if (this.hasPending()) await this.deps.schedule(this.deps.now() + TICK_INTERVAL_MS);
    });
  }

  /**
   * Run the task after every task before it settles. A submit runs its nonce choice and its row commit in it, and a
   * tick its row changes, so no two of them overlap, even when the signer yields to the event loop.
   */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** Choose the nonce, sign and commit the row. It runs only inside `exclusive`. */
  private async store(job: SubmitJob): Promise<Stored> {
    this.cleanup();
    const known = this.get(job.id);
    if (known !== null) return { outcome: { status: 'job', job: known }, raw: null };
    const [open] = this.deps.sql.run(
      "SELECT id FROM inflight WHERE evm_address = ? AND state = 'pending'",
      job.evmAddress
    );
    if (open !== undefined) return { outcome: { status: 'busy', id: hexOf(open.id) }, raw: null };
    const retryAfter = job.sponsoredRecovery ? this.recoveryRetryAfter(job.evmAddress) : null;
    if (retryAfter !== null) return { outcome: { status: 'recovery_limited', retryAfter }, raw: null };
    this.bindChain(job.chainId);
    const relayer = this.bindRelayer();

    const nonce = Math.max(job.chainNonce, this.nextNonce());
    const fees: Fees = { maxFeePerGas: job.maxFeePerGas, maxPriorityFeePerGas: job.maxPriorityFeePerGas };
    const call = {
      to: job.evmAddress,
      data: job.data,
      gas: job.gas,
      authorizationList: job.authorization === null ? null : [job.authorization]
    };
    const raw = await this.deps.sign(transactionOf(job.chainId, call, nonce, fees));
    const txHash = keccak256(raw);
    // Arm before the commit: a failure to arm rejects the submit while it still owes nothing.
    await this.armUnlessFuture();
    const now = this.deps.now();
    // The row and the next nonce commit together, so no nonce is reserved without its signed transaction.
    this.deps.sql.transaction(() => {
      this.deps.sql.run(
        `INSERT INTO inflight (id, evm_address, relayer, tx_hash, sent_hashes, raw_tx, nonce, max_fee,
          max_priority_fee, deadline, state, attempts, sponsored_recovery, created_at, signed_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?)`,
        job.id,
        job.evmAddress,
        relayer,
        txHash,
        JSON.stringify([txHash]),
        raw,
        nonce,
        job.maxFeePerGas.toString(),
        job.maxPriorityFeePerGas.toString(),
        job.deadline,
        job.sponsoredRecovery ? 1 : 0,
        now,
        now,
        now
      );
      this.setMeta('next_nonce', String(nonce + 1));
    });
    return { outcome: { status: 'job', job: { id: job.id, state: 'pending', txHash } }, raw };
  }

  /**
   * The seconds until a new recovery relay of the address can be under both limits, or null when it is under them now
   * or already has an open pending relay (so `busy` stays ahead of `rate_limited`). Each stored relay counts, whatever
   * its state is, because the relayer paid for it.
   */
  recoveryRetryAfter(address: Hex): number | null {
    const [open] = this.deps.sql.run(
      "SELECT id FROM inflight WHERE evm_address = ? AND state = 'pending'",
      address
    );
    if (open !== undefined) return null;
    const now = this.deps.now();
    // One Sender serves one chain, so each row of the table is a relay of the chain.
    const counted = this.deps.sql
      .run(
        `SELECT evm_address, created_at FROM inflight WHERE sponsored_recovery = 1 AND created_at > ?
          ORDER BY created_at`,
        now - RECOVERY_WINDOW_MS
      )
      .map(row => ({ address: hexOf(row.evm_address), createdAt: integerOf(row.created_at) }));
    const ofAddress = counted.filter(row => row.address === address);
    const waits: number[] = [];
    for (const { rows, limit } of [
      { rows: ofAddress, limit: MAX_RECOVERIES_PER_ADDRESS },
      { rows: counted, limit: MAX_RECOVERIES_PER_CHAIN }
    ]) {
      const [oldest] = rows;
      if (oldest !== undefined && rows.length >= limit) waits.push(oldest.createdAt + RECOVERY_WINDOW_MS - now);
    }
    if (waits.length === 0) return null;
    const seconds = Math.ceil(Math.max(...waits) / 1000);
    return Math.min(MAX_RECOVERY_RETRY_AFTER_S, Math.max(1, seconds));
  }

  /**
   * Arm the alarm when a pending row exists and no alarm is armed. Runs inside `exclusive`.
   */
  private async armIfIdle(): Promise<void> {
    if (!this.hasPending()) return;
    await this.armUnlessFuture();
  }

  /**
   * Arm the alarm unless one is armed after now. An alarm at or before now counts as not armed: it can be the running
   * one, which ends without a new alarm when its tick saw no pending row, so an early arm is harmless. Runs inside
   * `exclusive`.
   */
  private async armUnlessFuture(): Promise<void> {
    const armed = await this.deps.alarmAt();
    const now = this.deps.now();
    if (armed !== null && armed > now) return;
    await this.deps.schedule(now + TICK_INTERVAL_MS);
  }

  /**
   * Read the receipts of every pending row in one batch. When a retry or a cancel is due, read the fees and simulate
   * the batches to retry, all before the exclusive section, so a slow RPC does not hold a submit. Then store the
   * results in the exclusive section and send the signed bytes of each row without a receipt, lowest nonce first.
   */
  private async follow(chainId: number): Promise<void> {
    this.cleanup();
    const rows = this.pendingRows();
    if (rows.length === 0) return;
    const hashes = rows.flatMap(row => row.hashes);
    const statuses = await this.deps.receipts(chainId, hashes);
    if (statuses.length !== hashes.length) throw new Error('The receipt read has the wrong length.');
    const mined = new Map<Hex, ReceiptStatus>();
    hashes.forEach((hash, index) => {
      const status = statuses[index];
      if (status !== null && status !== undefined) mined.set(hash, status);
    });
    const relayer = this.currentRelayer();
    const due = rows.filter(row => minedOf(row, mined) === null && this.actionOf(row, relayer) !== 'resend');
    const quote = due.length > 0 ? await this.quote(chainId) : null;
    const simulations =
      quote === null ? new Map<Hex, RetrySimulation>() : await this.simulateRetries(chainId, due, relayer);
    const outgoing = await this.exclusive(() => this.apply(chainId, mined, quote, simulations));
    for (const { id, raw } of outgoing) await this.send(chainId, id, raw);
  }

  /** The simulation of each row whose batch is due for a retry, by row id. The batch of an id never changes. */
  private async simulateRetries(
    chainId: number,
    due: readonly PendingRow[],
    relayer: Hex | null
  ): Promise<ReadonlyMap<Hex, RetrySimulation>> {
    const valid: { id: Hex; call: RetryCall }[] = [];
    for (const row of due) {
      if (this.actionOf(row, relayer) !== 'retry') continue;
      try {
        valid.push({ id: row.id, call: { from: row.relayer, ...callOf(row) } });
      } catch {
        // Unparseable stored bytes stay `unknown` without aborting the batch.
      }
    }
    if (valid.length === 0) return new Map();
    let verdicts: RetrySimulation[];
    try {
      verdicts = await this.deps.simulate(
        chainId,
        valid.map(({ call }) => call)
      );
    } catch {
      return new Map();
    }
    if (verdicts.length !== valid.length) return new Map();
    return new Map(valid.map(({ id }, index) => [id, verdicts[index] ?? 'unknown']));
  }

  /** The node's fees, or null when the read fails: the rows are then sent again with their old fees. */
  private async quote(chainId: number): Promise<FeeQuote | null> {
    try {
      return await this.deps.fees(chainId);
    } catch {
      return null;
    }
  }

  /**
   * Store the receipts, the fee replacements and the cancels. Return the bytes to send. It runs only inside
   * `exclusive`.
   */
  private async apply(
    chainId: number,
    mined: ReadonlyMap<Hex, ReceiptStatus>,
    quote: FeeQuote | null,
    simulations: ReadonlyMap<Hex, RetrySimulation>
  ): Promise<Outgoing[]> {
    const outgoing: Outgoing[] = [];
    // Re-read the relayer inside `exclusive` in case the key changed while awaiting fees or simulations.
    const relayer = this.currentRelayer();
    // Read the rows again: a submit can have stored one since the receipt read. It has no receipt in `mined`.
    for (const row of this.pendingRows()) {
      const receipt = minedOf(row, mined);
      if (receipt !== null) {
        // A mined cancel took the nonce: the batch was not executed. Its status does not matter.
        const state = row.cancelHashes.includes(receipt.hash) ? 'expired' : finalStateOf(receipt.status);
        this.finish(row.id, receipt.hash, state);
        continue;
      }
      const raw = await this.nextBytes(chainId, row, quote, simulations.get(row.id) ?? 'unknown', relayer);
      outgoing.push({ id: row.id, raw });
    }
    return outgoing;
  }

  /** The bytes to send for a row without a receipt: a new signature when one is due and the fees are known. */
  private async nextBytes(
    chainId: number,
    row: PendingRow,
    quote: FeeQuote | null,
    simulation: RetrySimulation,
    relayer: Hex | null
  ): Promise<Hex> {
    if (quote === null) return row.raw;
    switch (this.actionOf(row, relayer)) {
      case 'cancel':
        return this.cancel(chainId, row, quote);
      case 'bump_cancel':
        return needsHigherFees(row, quote, this.deps.now()) ? this.cancel(chainId, row, quote) : row.raw;
      case 'retry':
        return this.retry(chainId, row, quote, simulation);
      case 'resend':
        return row.raw;
    }
  }

  /**
   * The bytes to send for a late row, by the simulation of its batch. A batch that reverts twice in a row is never
   * signed again: a cancel takes its nonce, so the relayer pays 21000 gas and not the gas of a reverted batch. The
   * first revert sets `revert_seen` and keeps the stored bytes without cancelling or replacing, so one lagging RPC
   * replica cannot kill a valid deposit. The original can be mined before the cancel, or before the simulation, which
   * then reverts because the batch nonce is used. The nonce then refuses the cancel, and a later tick reads the receipt
   * of the original.
   */
  private async retry(chainId: number, row: PendingRow, quote: FeeQuote, simulation: RetrySimulation): Promise<Hex> {
    switch (simulation) {
      case 'succeeds':
        if (row.revertSeen) this.setRevertSeen(row.id, false);
        return needsHigherFees(row, quote, this.deps.now()) ? this.replace(chainId, row, quote) : row.raw;
      case 'reverts':
        if (!row.revertSeen) {
          this.setRevertSeen(row.id, true);
          return row.raw;
        }
        return this.cancel(chainId, row, quote);
      case 'unknown':
        if (row.revertSeen) this.setRevertSeen(row.id, false);
        return row.raw;
    }
  }

  /** Record whether the previous retry simulation reverted. */
  private setRevertSeen(id: Hex, seen: boolean): void {
    this.deps.sql.run(
      "UPDATE inflight SET revert_seen = ?, updated_at = ? WHERE id = ? AND state = 'pending'",
      seen ? 1 : 0,
      this.deps.now(),
      id
    );
  }

  /**
   * What is due for a row that has no receipt. The Sender signs only for a row of the current relayer key, and never
   * when a mined transaction holds the nonce. A row that is not cancelling gets a cancel when its batch deadline is
   * more than CANCEL_AFTER_DEADLINE_MS in the past, and a retry before its deadline when it is late: it has no receipt
   * for REPLACE_AFTER_MS after its last signature. Between the two, `execute` would revert, so the row keeps its
   * bytes. A cancelling row never signs the user's batch again: when it is late, its cancel can get higher fees.
   */
  private actionOf(row: PendingRow, relayer: Hex | null): RowAction {
    if (row.relayer !== relayer || row.nonceUsed) return 'resend';
    const now = this.deps.now();
    const late = now - row.signedAt >= REPLACE_AFTER_MS;
    const deadlineMs = row.deadline * 1000;
    switch (true) {
      case row.cancelHashes.length > 0:
        return late ? 'bump_cancel' : 'resend';
      case now > deadlineMs + CANCEL_AFTER_DEADLINE_MS:
        return 'cancel';
      case late && now < deadlineMs:
        return 'retry';
      default:
        return 'resend';
    }
  }

  /**
   * Record the receipt and the final state. Drop the signed bytes, which hold the user's signature.
   */
  private finish(id: Hex, hash: Hex, state: RelayJobState): void {
    this.deps.sql.run(
      `UPDATE inflight SET state = ?, tx_hash = ?, raw_tx = NULL, updated_at = ?
        WHERE id = ? AND state = 'pending'`,
      state,
      hash,
      this.deps.now(),
      id
    );
  }

  /**
   * Sign a cancel transaction at the row's nonce with higher fees, and store its bytes, its fees and its hash in
   * `sent_hashes` and `cancel_hashes` in one statement, before the broadcast. Return the bytes to send: the cancel, or
   * the old bytes when the signature or the write fails. `next_nonce` does not change: the cancel takes the nonce that
   * the row holds already. `actionOf` cancels only a row of the current key, so `row.relayer` is the signer.
   */
  private async cancel(chainId: number, row: PendingRow, quote: FeeQuote): Promise<Hex> {
    try {
      const fees = replacementFees(row, quote);
      const raw = await this.deps.sign(cancelTransactionOf(chainId, row.relayer, row.nonce, fees));
      const txHash = keccak256(raw);
      const cancels = [...row.cancelHashes, txHash];
      const now = this.deps.now();
      this.deps.sql.run(
        `UPDATE inflight SET tx_hash = ?, sent_hashes = ?, cancel_hashes = ?, raw_tx = ?, max_fee = ?,
          max_priority_fee = ?, attempts = ?, revert_seen = 0, signed_at = ?, updated_at = ?
          WHERE id = ? AND state = 'pending'`,
        txHash,
        JSON.stringify([...row.hashes, txHash]),
        JSON.stringify(cancels),
        raw,
        fees.maxFeePerGas.toString(),
        fees.maxPriorityFeePerGas.toString(),
        row.attempts + 1,
        now,
        now,
        row.id
      );
      // Before the deadline, only a simulation that reverts leads to a cancel.
      const reason = now > row.deadline * 1000 ? 'after its deadline' : 'because its batch reverts in simulation';
      // The nonce, the chain id, the reason and the number of cancel signatures only.
      console.warn(`evm-relay: cancelled nonce ${row.nonce} on chain ${chainId} ${reason}, attempt ${cancels.length}.`);
      return raw;
    } catch {
      return row.raw;
    }
  }

  /**
   * Decode the stored signed bytes, sign them again at the same nonce with higher fees, and store the result in one
   * statement. Return the bytes to send: the new bytes, or the old bytes when the decode, the signature or the write
   * fails. `next_nonce` does not change.
   */
  private async replace(chainId: number, row: PendingRow, quote: FeeQuote): Promise<Hex> {
    try {
      const fees = replacementFees(row, quote);
      const raw = await this.deps.sign(transactionOf(chainId, callOf(row), row.nonce, fees));
      const txHash = keccak256(raw);
      const attempts = row.attempts + 1;
      const now = this.deps.now();
      this.deps.sql.run(
        `UPDATE inflight SET tx_hash = ?, sent_hashes = ?, raw_tx = ?, max_fee = ?, max_priority_fee = ?, attempts = ?,
          revert_seen = 0, signed_at = ?, updated_at = ? WHERE id = ? AND state = 'pending'`,
        txHash,
        JSON.stringify([...row.hashes, txHash]),
        raw,
        fees.maxFeePerGas.toString(),
        fees.maxPriorityFeePerGas.toString(),
        attempts,
        now,
        now,
        row.id
      );
      // The chain id, the nonce and the attempt count only.
      console.warn(`evm-relay: replaced the fee of nonce ${row.nonce} on chain ${chainId}, attempt ${attempts}.`);
      return raw;
    } catch {
      return row.raw;
    }
  }

  /** Broadcast signed bytes. A failure changes nothing: the next tick sends the stored bytes again. */
  private async send(chainId: number, id: Hex, raw: Hex): Promise<void> {
    let outcome: BroadcastOutcome;
    try {
      outcome = await this.deps.broadcast(chainId, raw);
    } catch {
      return;
    }
    switch (outcome) {
      case 'accepted':
        return;
      case 'nonce_used':
        // A mined transaction holds the nonce, so a new fee cannot help. A later tick reads its receipt.
        this.deps.sql.run("UPDATE inflight SET nonce_used = 1 WHERE id = ? AND state = 'pending'", id);
    }
  }

  /** Every pending row, lowest nonce first. */
  private pendingRows(): PendingRow[] {
    return this.deps.sql.run("SELECT * FROM inflight WHERE state = 'pending' ORDER BY nonce").map(pendingRowOf);
  }

  private hasPending(): boolean {
    return this.deps.sql.run("SELECT 1 AS one FROM inflight WHERE state = 'pending' LIMIT 1").length > 0;
  }

  /** Delete the final rows older than FINAL_ROW_TTL_MS. A pending row stays whatever its age. */
  private cleanup(): void {
    this.deps.sql.run(
      "DELETE FROM inflight WHERE state <> 'pending' AND updated_at < ?",
      this.deps.now() - FINAL_ROW_TTL_MS
    );
  }

  private meta(key: string): string | null {
    const [row] = this.deps.sql.run('SELECT value FROM meta WHERE key = ?', key);
    if (row === undefined) return null;
    if (typeof row.value !== 'string') throw new Error('The stored meta value is not text.');
    return row.value;
  }

  private setMeta(key: string, value: string): void {
    this.deps.sql.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }

  /** The first nonce after the last stored transaction, or 0. */
  private nextNonce(): number {
    const value = this.meta('next_nonce');
    return value === null ? 0 : Number(value);
  }

  /** The chain of the Sender, or null before its first relay. */
  private boundChain(): number | null {
    const value = this.meta('chain_id');
    return value === null ? null : Number(value);
  }

  /**
   * Store the address of the current relayer key and return it. When the key changed, drop `next_nonce`: it counts
   * the nonces of the old account, so the next nonce is the chain's pending count of the new account.
   */
  private bindRelayer(): Hex {
    const relayer = this.deps.relayer();
    if (this.meta('relayer') === relayer) return relayer;
    this.deps.sql.transaction(() => {
      this.deps.sql.run("DELETE FROM meta WHERE key = 'next_nonce'");
      this.setMeta('relayer', relayer);
    });
    return relayer;
  }

  /** The address of the current relayer key, or null when the key is not valid. */
  private currentRelayer(): Hex | null {
    try {
      return this.deps.relayer();
    } catch {
      return null;
    }
  }

  /** One Sender serves one chain. Refuse a job of another chain, so the nonce counter stays per chain. */
  private bindChain(chainId: number): void {
    const stored = this.meta('chain_id');
    if (stored === null) this.setMeta('chain_id', String(chainId));
    else if (stored !== String(chainId)) throw new Error('The Sender serves another chain.');
  }
}

/** The Senders of the Durable Object binding: one object per chain, named by the chain id. */
export function durableSenders(env: Env): SenderDirectory {
  return chainId => {
    const namespace = env.RELAY_SENDER;
    if (namespace === undefined) throw notConfigured();
    const stub = namespace.get(namespace.idFromName(String(chainId)));
    return {
      get: id => stub.get(id),
      refresh: id => stub.refresh(id),
      recoveryRetryAfter: address => stub.recoveryRetryAfter(address),
      submit: job => stub.submit(job)
    };
  };
}
