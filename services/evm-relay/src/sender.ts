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

import type { ControlChange, TargetEntry } from './admin/contract';
import {
  maxFeeOf,
  type BroadcastOutcome,
  type FeeQuote,
  type MinedReceipt,
  type ReceiptStatus,
  type RelayAuthorization
} from './chain';
import { notConfigured } from './errors';
import { isRecord } from './http';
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
/** The cleanup keeps this many of the newest history rows. The lifetime counters do not go down. */
export const HISTORY_MAX_ROWS = 2000;
/** The period of `SenderStats.relaysLast24h`. */
const DAY_MS = 24 * 60 * 60_000;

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
  /** The receipt of each hash, in hash order, in one JSON-RPC batch. Null while the chain has no receipt. */
  receipts(chainId: number, hashes: readonly Hex[]): Promise<(MinedReceipt | null)[]>;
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

/**
 * What a stored transaction is. `relay`: a signed batch of a relay address. `approve` and `swap`: the two transactions
 * of a rebalance, which an operator starts from the dashboard (src/admin). `bridge`: the native transfer of a gas
 * bridge, which an operator also starts from the dashboard. The storage keeps a `bridge` as `swap` (see StoredKind).
 */
export type JobKind = 'relay' | 'approve' | 'swap' | 'bridge';

/**
 * The kind that the storage keeps. The tables `history`, `job_notes` and `outcome_counts` of deployed Durable Objects
 * have `CHECK (kind IN ('relay', 'approve', 'swap'))`, and SQLite cannot change a CHECK of a table that exists. So the
 * Sender stores a `bridge` as `swap`, with the JSON of its BridgeDetail as `detail`, and a read gives the kind `bridge`
 * to a row whose detail has `toChainId` (`rowKindAndDetailOf`). The lifetime `outcome_counts` thus count a bridge under
 * `swap`, and `SenderStats.rebalances` includes it.
 */
type StoredKind = Exclude<JobKind, 'bridge'>;

/**
 * The terms of a gas bridge transaction (`bridge`): the transfer of the relayer's native coin to the deposit address
 * that NEAR Intents gave, for a delivery of the native coin of another chain to the relayer (src/admin/routes/bridge.ts).
 * Decimal strings in wei.
 */
export interface BridgeDetail {
  /** The chain that receives its native coin at the relayer. */
  toChainId: number;
  /** The amount that the relayer sends, in wei of the native coin of the Sender's chain. */
  amountIn: string;
  /** The lowest output of the deposit quote, in wei of the native coin of `toChainId`. */
  minAmountOut: string;
  /** The deposit address of NEAR Intents: the `to` of the transaction. */
  depositAddress: Hex;
}

/** The stable token and the amounts of a rebalance transaction. Decimal strings in base units. */
export interface RebalanceDetail {
  /** The stable token that the rebalance sells. */
  token: Hex;
  amountIn: string;
  /** The lowest accepted amount of the native coin, in wei. Null for an `approve`. */
  minAmountOut: string | null;
}

/** The note of an operator job. A relay has no note. */
export type JobNote =
  | {
      kind: 'approve' | 'swap';
      /** The email of the operator, from the Access token. */
      operator: string;
      detail: RebalanceDetail;
    }
  | {
      kind: 'bridge';
      operator: string;
      detail: BridgeDetail;
    };

/** The fee terms of a relay in `deduct` mode, for the dashboard. Decimal strings. */
export interface RelayCharge {
  /** The fee token. The zero address is the native coin. */
  token: Hex;
  /** The fee that the batch pays to the fee recipient, in base units of `token`. */
  amount: string;
  /** The gas units that the signed fee quote priced. */
  quotedGas: string;
  /** The gas units that the relay route estimated for the batch before the submit. */
  estimatedGas: string;
  /** The expected cost at the submit, in wei: `estimatedGas × (base fee + priority fee)`, plus the OP Stack L1 fee. */
  estimatedCostWei: string;
}

/** The fee totals of the relays that had a charge, since the Sender started to count them. */
export interface ChargeTotals {
  /** The final relays that had a charge, in any final state. */
  relays: number;
  /** The sum of `estimatedCostWei` of those relays. */
  estimatedCostWei: string;
  /** The sum of the known `feeWei` of those relays: what the relayer paid for them, cancels included. */
  usedCostWei: string;
  /** The sum of the fee amounts of the SUCCEEDED relays only, per fee token: a reverted or expired batch paid no fee. */
  taken: { token: Hex; amount: string }[];
}

/** One transaction of the history list: a final one, or a pending one (`finishedAt` is then null). */
export interface HistoryRow {
  id: Hex;
  kind: JobKind;
  state: RelayJobState;
  /** The `to` of the transaction: the relay address, or the contract of an operator job. */
  evmAddress: Hex;
  /** The mined hash of a final row. The last signed hash of a pending row. */
  txHash: Hex;
  nonce: number;
  /** The number of signatures of the row, fee replacements and cancels included. */
  attempts: number;
  /** Milliseconds. */
  createdAt: number;
  /** Milliseconds. Null while the row is pending. */
  finishedAt: number | null;
  /** The gas that the mined transaction used, a decimal string. Null when the receipt gave none, and while pending. */
  gasUsed: string | null;
  /** The cost of the mined transaction to the relayer, in wei, a decimal string. Null as for `gasUsed`. */
  feeWei: string | null;
  operator: string | null;
  /** A RebalanceDetail for an `approve` or a `swap`, a BridgeDetail for a `bridge` (it has `toChainId`), else null. */
  detail: RebalanceDetail | BridgeDetail | null;
  /** The fee terms of a relay in `deduct` mode. Null for any other row. */
  charge: RelayCharge | null;
}

/** One page of the history, newest first. */
export interface HistoryPage {
  /** Every pending row, newest first. Only the first page has them. */
  pending: HistoryRow[];
  rows: HistoryRow[];
  /** Pass it as `before` to read the next page. Null when no older row is stored. */
  nextBefore: number | null;
}

export interface HistoryQuery {
  /** 1 to HISTORY_PAGE_MAX rows. */
  limit: number;
  /** Return only rows older than this cursor (a `nextBefore`). Null for the first page. */
  before: number | null;
}

/** The count of final transactions of one kind since the Sender started to count. A prune does not lower it. */
export interface OutcomeCounts {
  succeeded: number;
  reverted: number;
  expired: number;
}

/** The numbers of one chain's Sender for the dashboard. */
export interface SenderStats {
  pending: number;
  relays: OutcomeCounts;
  /**
   * The `approve` and `swap` transactions together. The storage keeps a `bridge` as `swap` (see StoredKind), so the
   * gas bridges are in these counts too.
   */
  rebalances: OutcomeCounts;
  /** The relays that became final in the last 24 hours. */
  relaysLast24h: number;
  /** The sum of `feeWei` of every final transaction since the Sender started to count, a decimal string. */
  gasSpentWei: string;
  /** The mean `feeWei` of the latest succeeded relays (at most RECENT_RELAYS_WINDOW), or null when none has a fee. */
  recentRelayCostWei: string | null;
  charges: ChargeTotals;
}

/** The largest page of the history. */
export const HISTORY_PAGE_MAX = 100;
/** The mean relay cost reads this many of the latest succeeded relays. */
export const RECENT_RELAYS_WINDOW = 20;

/** A checked relay, or an operator job, which the route hands to the Sender of its chain. */
export interface SubmitJob {
  /** The EIP-712 digest of the batch. For an operator job: a digest that the route makes (src/admin). */
  id: Hex;
  chainId: number;
  /**
   * The `to` of the transaction, and the key of the "one pending row" rule. A relay: the relay address. An operator
   * job: the contract that it calls (the token of an `approve`, the router of a `swap`), so one such job is pending
   * for each contract. A contract cannot sign a batch, so a relay never has this address.
   */
  evmAddress: Hex;
  /** The calldata of `execute` on the address. It encodes every call of the batch. */
  data: Hex;
  /**
   * The native value of the transaction, in wei. Absent is 0. Only a gas bridge (a note of kind `bridge`) can have a
   * value above 0: the Sender refuses a value on any other job, so a relay never carries value.
   */
  value?: bigint;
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
  /** Set for an operator job only. The history keeps it. */
  note?: JobNote;
  /** Set for a relay in `deduct` mode only. The history keeps it. */
  charge?: RelayCharge;
}

/**
 * `busy`: another relay of the address is pending; `id` is that relay. `recovery_limited`: the address or the chain
 * reached its recovery limit; `retryAfter` is in seconds.
 */
export type SubmitOutcome =
  | { status: 'job'; job: RelayJob }
  | { status: 'busy'; id: Hex }
  | { status: 'recovery_limited'; retryAfter: number };

/**
 * The answer of `submit` across the Durable Object boundary. The runtime does not keep the class of an error that an
 * RPC method throws, so the object (sender-object.ts) answers `paused` in place of ChainPausedError, and
 * `durableSenders` throws ChainPausedError again.
 */
export type SubmitReply = SubmitOutcome | { status: 'paused' };

/**
 * The run-time controls of the chain, as the Sender stores them. An operator sets them from the dashboard
 * (src/admin/routes/control.ts). `ChainControlView` of src/admin/contract.ts adds the deploy values for the page.
 */
export interface ChainControl {
  /** True: the public routes do not serve the chain, and the Sender refuses a new relay. */
  paused: boolean;
  /** Null when no operator changed the switch. */
  pausedChange: ControlChange | null;
  /** The list of the operator, in its order. Null: the operator set no list, so RELAY_CONFIG applies. */
  targets: TargetEntry[] | null;
  /** Null when no operator changed the list. */
  targetsChange: ControlChange | null;
}

/** A new relay on a paused chain. The Sender refuses it before it takes a nonce, and the route answers 400. */
export class ChainPausedError extends Error {
  constructor() {
    super('The chain is paused.');
    this.name = 'ChainPausedError';
  }
}

/** The relay access of a route. One client per chain. */
export interface SenderClient {
  get(id: Hex): Promise<RelayJob | null>;
  refresh?(id: Hex): Promise<RelayJob | null>;
  /** Throws ChainPausedError for a new relay (a job with no `note`) while the chain is paused. */
  submit(job: SubmitJob): Promise<SubmitOutcome>;
  /** One page of the transaction history of the chain, for the dashboard. */
  history(query: HistoryQuery): Promise<HistoryPage>;
  /** The counts and the costs of the chain's Sender, for the dashboard. */
  stats(): Promise<SenderStats>;
  /** The run-time controls of the chain. */
  control(): Promise<ChainControl>;
  /** Pause or resume the chain. Record the operator and the time. Return the controls before and after the change. */
  setPaused(paused: boolean, operator: string): Promise<ControlWrite>;
  /**
   * Set the target list of the chain, or remove it with null. Record the operator and the time. Return the controls
   * before and after the change. The caller checks the list (src/admin/routes/control.ts).
   */
  setTargets(targets: TargetEntry[] | null, operator: string): Promise<ControlWrite>;
}

/** The controls just before a control write and just after it, from the same storage transaction. */
export interface ControlWrite {
  before: ChainControl;
  after: ChainControl;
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
  "CREATE UNIQUE INDEX IF NOT EXISTS inflight_pending_nonce ON inflight (relayer, nonce) WHERE state = 'pending'",
  // The tables below came after the first deploy. A Sender that has only `meta` and `inflight` gets them here, so they
  // are only new tables: a change to `inflight` would need a migration of stored rows.
  // `history`: one row for each transaction that became final, for the dashboard. It has no signed bytes. `seq` is the
  // page cursor, because several rows can become final in one millisecond. AUTOINCREMENT never gives a `seq` again,
  // and the cleanup deletes only the oldest rows, so the `seq` values have no gaps. `id` is not unique: the cleanup of
  // `inflight` can let the same id come again after 24 hours. `detail` is the JSON of a RebalanceDetail, or of a
  // BridgeDetail for a gas bridge, which this table and the two below keep as `swap` (see StoredKind).
  `CREATE TABLE IF NOT EXISTS history (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('relay', 'approve', 'swap')),
    state TEXT NOT NULL CHECK (state IN ('succeeded', 'reverted', 'expired')),
    evm_address TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    nonce INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    gas_used TEXT,
    fee_wei TEXT,
    operator TEXT,
    detail TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS history_kind_finished ON history (kind, finished_at)',
  'CREATE INDEX IF NOT EXISTS history_kind_state ON history (kind, state, seq)',
  // `job_notes`: the note of a pending operator job. A relay has none. It goes with the row's final state into
  // `history`, and then the note is deleted.
  `CREATE TABLE IF NOT EXISTS job_notes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('approve', 'swap')),
    operator TEXT NOT NULL,
    detail TEXT NOT NULL
  )`,
  // `outcome_counts`: the lifetime count of final transactions per kind and state. The cleanup never changes it.
  `CREATE TABLE IF NOT EXISTS outcome_counts (
    kind TEXT NOT NULL CHECK (kind IN ('relay', 'approve', 'swap')),
    state TEXT NOT NULL CHECK (state IN ('succeeded', 'reverted', 'expired')),
    count INTEGER NOT NULL,
    PRIMARY KEY (kind, state)
  )`,
  // The charge of a relay in `deduct` mode: the fee terms and the route's estimate, as decimal text. They came after
  // `history`, and SQLite cannot add a column to a table that exists, so they have tables of their own.
  // `pending_charges` holds the charge of a pending row, keyed by the row id. When the row becomes final, the charge
  // moves to `history_charges`, keyed by the `seq` of its history row, and the prune deletes it with that row.
  `CREATE TABLE IF NOT EXISTS pending_charges (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    amount TEXT NOT NULL,
    quoted_gas TEXT NOT NULL,
    estimated_gas TEXT NOT NULL,
    estimated_cost_wei TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS history_charges (
    seq INTEGER PRIMARY KEY,
    token TEXT NOT NULL,
    amount TEXT NOT NULL,
    quoted_gas TEXT NOT NULL,
    estimated_gas TEXT NOT NULL,
    estimated_cost_wei TEXT NOT NULL
  )`,
  // `charge_taken`: the lifetime sum of the fees of the succeeded charged relays per fee token, decimal text. The other
  // totals of ChargeTotals are `meta` keys. The prune never changes them.
  'CREATE TABLE IF NOT EXISTS charge_taken (token TEXT PRIMARY KEY, amount TEXT NOT NULL)'
  // The run-time controls (ChainControl) are `meta` keys, so they need no new table: `paused` (`1` or `0`; absent is
  // `0`), `targets` (the JSON of the operator's TargetEntry list; absent is no list), and `paused_change` and
  // `targets_change` (the JSON of a ControlChange; absent is no change).
];

/** The `meta` keys of the run-time controls. */
const PAUSED_KEY = 'paused';
const PAUSED_CHANGE_KEY = 'paused_change';
const TARGETS_KEY = 'targets';
const TARGETS_CHANGE_KEY = 'targets_change';

/** The columns of a charge, as `historyRowOf` reads them. */
const CHARGE_COLUMNS = `c.token AS charge_token, c.amount AS charge_amount, c.quoted_gas AS charge_quoted_gas,
  c.estimated_gas AS charge_estimated_gas, c.estimated_cost_wei AS charge_estimated_cost_wei`;

/** The state of a final transaction. */
type FinalState = Exclude<RelayJobState, 'pending'>;

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** A pending row, as the timer reads it. */
interface PendingRow {
  id: Hex;
  /** The `to` of the transaction. */
  evmAddress: Hex;
  /** The address of the key that signed the row. */
  relayer: Hex;
  nonce: number;
  createdAt: number;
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
  /** True when the note of the row is a gas bridge: only such a row can carry value. */
  bridge: boolean;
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

function finalOf(value: unknown): FinalState {
  switch (value) {
    case 'succeeded':
    case 'reverted':
    case 'expired':
      return value;
    default:
      throw corrupt();
  }
}

/** A stored kind. A stored row never has the kind `bridge` (see StoredKind). */
function kindOf(value: unknown): StoredKind {
  switch (value) {
    case 'relay':
    case 'approve':
    case 'swap':
      return value;
    default:
      throw corrupt();
  }
}

// The state follows the receipt status only. It names the transaction, not the batch.
function finalStateOf(status: ReceiptStatus): FinalState {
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

/** A stored decimal amount, as text. */
function decimalOf(value: unknown): string {
  return amountOf(value).toString();
}

function textOf(value: unknown): string {
  if (typeof value !== 'string') throw corrupt();
  return value;
}

/** Null for a stored null, else the value that `read` gives. */
function nullableOf<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function hashesOf(value: unknown): Hex[] {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
  if (!Array.isArray(parsed)) throw corrupt();
  return parsed.map(hexOf);
}

/** A stored detail as JSON, or null for a stored null. */
function detailRecordOf(value: unknown): Record<string, unknown> | null {
  if (value === null) return null;
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
  if (!isRecord(parsed)) throw corrupt();
  return parsed;
}

/** True when a stored detail is the detail of a gas bridge: only a BridgeDetail has `toChainId`. */
function isBridgeRecord(record: Record<string, unknown> | null): boolean {
  return record !== null && record.toChainId !== undefined;
}

function rebalanceDetailOf(record: Record<string, unknown>): RebalanceDetail {
  return {
    token: hexOf(record.token),
    amountIn: decimalOf(record.amountIn),
    minAmountOut: nullableOf(record.minAmountOut, decimalOf)
  };
}

function bridgeDetailOf(record: Record<string, unknown>): BridgeDetail {
  return {
    toChainId: integerOf(record.toChainId),
    amountIn: decimalOf(record.amountIn),
    minAmountOut: decimalOf(record.minAmountOut),
    depositAddress: hexOf(record.depositAddress)
  };
}

/**
 * The kind and the detail of a stored row, from its stored kind and its stored detail. This is the one read of the
 * StoredKind rule: a `swap` row whose detail has `toChainId` is a `bridge` with a BridgeDetail. A BridgeDetail on a row
 * of another stored kind is corrupt.
 */
function rowKindAndDetailOf(
  storedKind: unknown,
  storedDetail: unknown
): { kind: JobKind; detail: RebalanceDetail | BridgeDetail | null } {
  const kind = kindOf(storedKind);
  const record = detailRecordOf(storedDetail);
  if (record === null) return { kind, detail: null };
  if (!isBridgeRecord(record)) return { kind, detail: rebalanceDetailOf(record) };
  if (kind !== 'swap') throw corrupt();
  return { kind: 'bridge', detail: bridgeDetailOf(record) };
}

/** The kind that the storage keeps for a note (see StoredKind). */
function storedKindOf(note: JobNote): StoredKind {
  switch (note.kind) {
    case 'approve':
    case 'swap':
      return note.kind;
    case 'bridge':
      return 'swap';
  }
}

/** A stored `paused` value. No value is `false`. */
function pausedOf(value: string | null): boolean {
  switch (value) {
    case null:
    case '0':
      return false;
    case '1':
      return true;
    default:
      throw corrupt();
  }
}

function changeOf(value: unknown): ControlChange {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
  if (!isRecord(parsed)) throw corrupt();
  return { operator: textOf(parsed.operator), at: integerOf(parsed.at) };
}

function targetsOf(value: unknown): TargetEntry[] {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
  if (!Array.isArray(parsed)) throw corrupt();
  return parsed.map((entry: unknown) => {
    if (!isRecord(entry)) throw corrupt();
    return { address: hexOf(entry.address), label: nullableOf(entry.label, textOf) };
  });
}

/** The stored text of a change. Only the known fields go in. */
function changeText(operator: string, at: number): string {
  return JSON.stringify({ operator, at } satisfies ControlChange);
}

/** The stored text of a target list. Only the known fields go in. */
function targetsText(targets: readonly TargetEntry[]): string {
  return JSON.stringify(targets.map(({ address, label }) => ({ address, label })));
}

/** The stored text of a note's detail. Only the known fields go in. */
function detailText(note: JobNote): string {
  switch (note.kind) {
    case 'approve':
    case 'swap': {
      const { token, amountIn, minAmountOut } = note.detail;
      return JSON.stringify({ token, amountIn, minAmountOut });
    }
    case 'bridge': {
      const { toChainId, amountIn, minAmountOut, depositAddress } = note.detail;
      return JSON.stringify({ toChainId, amountIn, minAmountOut, depositAddress });
    }
  }
}

/**
 * The value of a job, in wei. Only a gas bridge (a note of kind `bridge`) carries value: a relay and a rebalance never
 * do, so a value on any other job is refused before the Sender takes a nonce.
 */
function jobValueOf(job: SubmitJob): bigint {
  const value = job.value ?? 0n;
  if (value < 0n) throw new RangeError('The value of a job is below 0.');
  if (value > 0n && job.note?.kind !== 'bridge') throw new Error('Only a gas bridge job can carry value.');
  return value;
}

/** The charge of a history read (CHARGE_COLUMNS), or null when the row has none. */
function chargeOf(row: Record<string, unknown>): RelayCharge | null {
  if (row.charge_token === null) return null;
  return {
    token: hexOf(row.charge_token),
    amount: decimalOf(row.charge_amount),
    quotedGas: decimalOf(row.charge_quoted_gas),
    estimatedGas: decimalOf(row.charge_estimated_gas),
    estimatedCostWei: decimalOf(row.charge_estimated_cost_wei)
  };
}

/**
 * A row of `history`, or a pending row of `inflight` that the read gives the same column names (`historyRowOf` reads
 * both), with its charge.
 */
function historyRowOf(row: Record<string, unknown>): HistoryRow {
  const { kind, detail } = rowKindAndDetailOf(row.kind, row.detail);
  return {
    id: hexOf(row.id),
    kind,
    state: stateOf(row.state),
    evmAddress: hexOf(row.evm_address),
    txHash: hexOf(row.tx_hash),
    nonce: integerOf(row.nonce),
    attempts: integerOf(row.attempts),
    createdAt: integerOf(row.created_at),
    finishedAt: nullableOf(row.finished_at, integerOf),
    gasUsed: nullableOf(row.gas_used, decimalOf),
    feeWei: nullableOf(row.fee_wei, decimalOf),
    operator: nullableOf(row.operator, textOf),
    detail,
    charge: chargeOf(row)
  };
}

/** The page size: `limit` clamped to 1..HISTORY_PAGE_MAX. A value that is not a number gives 1. */
function pageLimitOf(limit: number): number {
  if (Number.isNaN(limit)) return 1;
  return Math.min(Math.max(Math.floor(limit), 1), HISTORY_PAGE_MAX);
}

function zeroCounts(): OutcomeCounts {
  return { succeeded: 0, reverted: 0, expired: 0 };
}

function pendingRowOf(row: Record<string, unknown>): PendingRow {
  return {
    id: hexOf(row.id),
    evmAddress: hexOf(row.evm_address),
    relayer: hexOf(row.relayer),
    nonce: integerOf(row.nonce),
    createdAt: integerOf(row.created_at),
    raw: hexOf(row.raw_tx),
    maxFee: amountOf(row.max_fee),
    maxPriorityFee: amountOf(row.max_priority_fee),
    deadline: integerOf(row.deadline),
    attempts: integerOf(row.attempts),
    nonceUsed: integerOf(row.nonce_used) !== 0,
    revertSeen: integerOf(row.revert_seen) !== 0,
    signedAt: integerOf(row.signed_at),
    hashes: hashesOf(row.sent_hashes),
    cancelHashes: hashesOf(row.cancel_hashes),
    bridge: isBridgeRecord(detailRecordOf(row.note_detail))
  };
}

type AuthorizationList = NonNullable<TransactionSerializableEIP7702['authorizationList']>;

/** The fields of a transaction that a fee replacement signs again. `value` is 0 for every row but a gas bridge. */
interface Call {
  to: Hex;
  data: Hex;
  value: bigint;
  gas: bigint;
  authorizationList: AuthorizationList | null;
}

function transactionOf(
  chainId: number,
  { to, data, value, gas, authorizationList }: Call,
  nonce: number,
  fees: Fees
): RelayTransaction {
  const fields = { chainId, nonce, to, data, value, gas, ...fees };
  if (authorizationList === null) return { ...fields, type: 'eip1559' };
  return { ...fields, type: 'eip7702', authorizationList };
}

/**
 * The call of a pending row, decoded from its signed bytes. Only the fields that a fee replacement signs again are
 * copied, never the parsed object: its `r`, `s`, `v` and `yParity` would serialize as the old signature. The value
 * comes from the bytes, so a replacement keeps it. Bytes with a value on a row whose note is not a gas bridge are
 * corrupt: a relay never carries value.
 */
function callOf(row: PendingRow): Call {
  const parsed = parseTransaction(row.raw);
  if (parsed.type !== 'eip1559' && parsed.type !== 'eip7702') throw corrupt();
  const { to, gas, chainId, nonce } = parsed;
  // A transaction with no calldata (the transfer of a gas bridge) decodes with no `data`.
  const data = parsed.data ?? '0x';
  const value = parsed.value ?? 0n;
  if (to === undefined || to === null || gas === undefined || chainId === undefined) throw corrupt();
  if (nonce !== row.nonce || (value !== 0n && !row.bridge)) throw corrupt();
  if (parsed.type === 'eip1559') return { to, data, value, gas, authorizationList: null };
  if (parsed.authorizationList === undefined || parsed.authorizationList.length === 0) throw corrupt();
  return { to, data, value, gas, authorizationList: parsed.authorizationList };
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

/** The mined hash of the row and its receipt, or null when no hash of the row has a receipt. */
function minedOf(row: PendingRow, mined: ReadonlyMap<Hex, MinedReceipt>): { hash: Hex; receipt: MinedReceipt } | null {
  for (const hash of row.hashes) {
    const receipt = mined.get(hash);
    if (receipt !== undefined) return { hash, receipt };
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
  }

  /** The stored relay, or null. */
  get(id: Hex): RelayJob | null {
    const [row] = this.deps.sql.run('SELECT id, state, tx_hash FROM inflight WHERE id = ?', id);
    if (row === undefined) return null;
    return { id: hexOf(row.id), state: stateOf(row.state), txHash: hexOf(row.tx_hash) };
  }

  /**
   * One page of the history, newest first. The first page (`before` null) also has every pending row. The read asks
   * for one row more than the page, so it knows whether an older row exists.
   */
  history(query: HistoryQuery): HistoryPage {
    if (query.before !== null && !Number.isSafeInteger(query.before))
      throw new RangeError('The history cursor is not an integer.');
    const limit = pageLimitOf(query.limit);
    const stored = this.deps.sql.run(
      `SELECT h.*, ${CHARGE_COLUMNS} FROM history h LEFT JOIN history_charges c ON c.seq = h.seq
        WHERE h.seq < ? ORDER BY h.seq DESC LIMIT ?`,
      query.before ?? Number.MAX_SAFE_INTEGER,
      limit + 1
    );
    const page = stored.slice(0, limit);
    const last = page.at(-1);
    return {
      pending: query.before === null ? this.pendingHistory() : [],
      rows: page.map(historyRowOf),
      nextBefore: stored.length > limit && last !== undefined ? integerOf(last.seq) : null
    };
  }

  /**
   * The counts and the costs. The outcome counts and `gasSpentWei` are lifetime values. `relaysLast24h` and
   * `recentRelayCostWei` come from `history`, so they see only the rows that the cleanup keeps.
   */
  stats(): SenderStats {
    const relays = zeroCounts();
    const rebalances = zeroCounts();
    for (const row of this.deps.sql.run('SELECT kind, state, count FROM outcome_counts')) {
      const counts = kindOf(row.kind) === 'relay' ? relays : rebalances;
      counts[finalOf(row.state)] += integerOf(row.count);
    }
    const [pending] = this.deps.sql.run("SELECT COUNT(*) AS count FROM inflight WHERE state = 'pending'");
    const [lastDay] = this.deps.sql.run(
      "SELECT COUNT(*) AS count FROM history WHERE kind = 'relay' AND finished_at > ?",
      this.deps.now() - DAY_MS
    );
    return {
      pending: integerOf(pending?.count),
      relays,
      rebalances,
      relaysLast24h: integerOf(lastDay?.count),
      gasSpentWei: this.gasSpent().toString(),
      recentRelayCostWei: this.recentRelayCost(),
      charges: {
        relays: Number(this.metaAmount('charged_relays')),
        estimatedCostWei: this.metaAmount('charged_estimated_wei').toString(),
        usedCostWei: this.metaAmount('charged_used_wei').toString(),
        taken: this.deps.sql
          .run('SELECT token, amount FROM charge_taken ORDER BY token')
          .map(row => ({ token: hexOf(row.token), amount: decimalOf(row.amount) }))
      }
    };
  }

  /** The run-time controls of the chain. A Sender that no operator changed has the defaults: not paused, no list. */
  control(): ChainControl {
    return {
      paused: pausedOf(this.meta(PAUSED_KEY)),
      pausedChange: nullableOf(this.meta(PAUSED_CHANGE_KEY), changeOf),
      targets: nullableOf(this.meta(TARGETS_KEY), targetsOf),
      targetsChange: nullableOf(this.meta(TARGETS_CHANGE_KEY), changeOf)
    };
  }

  /**
   * Pause or resume the chain, and record the operator and the time. The same value again is a change too. The write
   * runs in the exclusive section, so it waits for a submit that is in the section: when it returns, no relay that
   * started before it can still store a row on a paused chain.
   */
  async setPaused(paused: boolean, operator: string): Promise<ChainControl> {
    return (await this.pausedWrite(paused, operator)).after;
  }

  /** `setPaused`, with the controls before the change for the change log. */
  pausedWrite(paused: boolean, operator: string): Promise<ControlWrite> {
    return this.exclusive(() =>
      Promise.resolve(
        this.writeControl(() => {
          this.setMeta(PAUSED_KEY, paused ? '1' : '0');
          this.setMeta(PAUSED_CHANGE_KEY, changeText(operator, this.deps.now()));
        })
      )
    );
  }

  /** Set the operator's target list, or remove it with null, and record the operator and the time. */
  async setTargets(targets: readonly TargetEntry[] | null, operator: string): Promise<ChainControl> {
    return (await this.targetsWrite(targets, operator)).after;
  }

  /** `setTargets`, with the controls before the change for the change log. */
  targetsWrite(targets: readonly TargetEntry[] | null, operator: string): Promise<ControlWrite> {
    return this.exclusive(() =>
      Promise.resolve(
        this.writeControl(() => {
          if (targets === null) this.deps.sql.run('DELETE FROM meta WHERE key = ?', TARGETS_KEY);
          else this.setMeta(TARGETS_KEY, targetsText(targets));
          this.setMeta(TARGETS_CHANGE_KEY, changeText(operator, this.deps.now()));
        })
      )
    );
  }

  /** Run the writes of a control in one storage transaction, and return the controls before and after them. */
  private writeControl(write: () => void): ControlWrite {
    return this.deps.sql.transaction(() => {
      const before = this.control();
      write();
      return { before, after: this.control() };
    });
  }

  /**
   * Poll receipts on-demand for a single pending relay, throttled per job. A receipt finishes the row as a tick does,
   * with its history row and its cost. Never re-broadcasts and never resets the 30s alarm.
   */
  async refresh(id: Hex): Promise<RelayJob | null> {
    const stored = this.get(id);
    if (stored === null) return null;
    const row = this.pendingRow(id);
    if (row === null) {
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

    let mined: Map<Hex, MinedReceipt>;
    try {
      mined = await this.minedReceipts(chainId, row.hashes);
    } catch {
      return stored;
    }
    if (mined.size === 0) return stored;

    return this.exclusive(async () => {
      // Read the row again: a tick can have finished it since the receipt read.
      const current = this.pendingRow(id);
      if (current !== null) this.settle(current, mined);
      this.lastRefreshAt.delete(id);
      return this.get(id);
    });
  }

  /**
   * Store and send a relay. The same id again returns the stored relay. The broadcast runs after the exclusive
   * section, and its failure does not fail the submit: the row keeps the signed bytes for a later attempt.
   */
  async submit(job: SubmitJob): Promise<SubmitOutcome> {
    // Refuse a value on a job that is not a gas bridge before the job enters the queue.
    jobValueOf(job);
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
    // A paused chain takes no new relay. An operator job (it has a note) still runs, so a rebalance or a gas bridge is
    // not blocked.
    if (job.note === undefined && pausedOf(this.meta(PAUSED_KEY))) throw new ChainPausedError();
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
    const call: Call = {
      to: job.evmAddress,
      data: job.data,
      value: jobValueOf(job),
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
      // The note commits with its row, so a pending operator job always shows its kind.
      if (job.note !== undefined)
        this.deps.sql.run(
          'INSERT INTO job_notes (id, kind, operator, detail) VALUES (?, ?, ?, ?)',
          job.id,
          storedKindOf(job.note),
          job.note.operator,
          detailText(job.note)
        );
      if (job.charge !== undefined)
        this.deps.sql.run(
          `INSERT INTO pending_charges (id, token, amount, quoted_gas, estimated_gas, estimated_cost_wei)
            VALUES (?, ?, ?, ?, ?, ?)`,
          job.id,
          job.charge.token,
          job.charge.amount,
          job.charge.quotedGas,
          job.charge.estimatedGas,
          job.charge.estimatedCostWei
        );
      this.setMeta('next_nonce', String(nonce + 1));
    });
    return { outcome: { status: 'job', job: { id: job.id, state: 'pending', txHash } }, raw };
  }

  /**
   * The seconds until a new recovery relay of the address can be under both limits, or null when it is under them now.
   * Each stored relay counts, whatever its state is, because the relayer paid for it. Runs inside `exclusive`.
   */
  private recoveryRetryAfter(address: Hex): number | null {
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
    const mined = await this.minedReceipts(
      chainId,
      rows.flatMap(row => row.hashes)
    );
    const relayer = this.currentRelayer();
    const due = rows.filter(row => minedOf(row, mined) === null && this.actionOf(row, relayer) !== 'resend');
    const quote = due.length > 0 ? await this.quote(chainId) : null;
    const simulations =
      quote === null ? new Map<Hex, RetrySimulation>() : await this.simulateRetries(chainId, due, relayer);
    const outgoing = await this.exclusive(() => this.apply(chainId, mined, quote, simulations));
    for (const { id, raw } of outgoing) await this.send(chainId, id, raw);
  }

  /** The receipts of the mined hashes, from one batch. A hash with no receipt has no entry. */
  private async minedReceipts(chainId: number, hashes: readonly Hex[]): Promise<Map<Hex, MinedReceipt>> {
    const receipts = await this.deps.receipts(chainId, hashes);
    if (receipts.length !== hashes.length) throw new Error('The receipt read has the wrong length.');
    const mined = new Map<Hex, MinedReceipt>();
    hashes.forEach((hash, index) => {
      const receipt = receipts[index];
      if (receipt !== null && receipt !== undefined) mined.set(hash, receipt);
    });
    return mined;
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
    mined: ReadonlyMap<Hex, MinedReceipt>,
    quote: FeeQuote | null,
    simulations: ReadonlyMap<Hex, RetrySimulation>
  ): Promise<Outgoing[]> {
    const outgoing: Outgoing[] = [];
    // Re-read the relayer inside `exclusive` in case the key changed while awaiting fees or simulations.
    const relayer = this.currentRelayer();
    // Read the rows again: a submit can have stored one since the receipt read. It has no receipt in `mined`.
    for (const row of this.pendingRows()) {
      if (this.settle(row, mined)) continue;
      const raw = await this.nextBytes(chainId, row, quote, simulations.get(row.id) ?? 'unknown', relayer);
      outgoing.push({ id: row.id, raw });
    }
    return outgoing;
  }

  /** Finish the row when one of its hashes has a receipt. Return false when none has. Runs inside `exclusive`. */
  private settle(row: PendingRow, mined: ReadonlyMap<Hex, MinedReceipt>): boolean {
    const found = minedOf(row, mined);
    if (found === null) return false;
    // A mined cancel took the nonce: the batch was not executed. Its status does not matter.
    const state = row.cancelHashes.includes(found.hash) ? 'expired' : finalStateOf(found.receipt.status);
    this.finish(row, found.hash, found.receipt, state);
    return true;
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
   * Record the receipt and the final state. Drop the signed bytes, which hold the user's signature. In the same
   * transaction, add the history row, count the outcome and its cost, and delete the note: a row becomes final once,
   * so it is counted once.
   */
  private finish(row: PendingRow, hash: Hex, receipt: MinedReceipt, state: FinalState): void {
    const now = this.deps.now();
    this.deps.sql.transaction(() => {
      const [current] = this.deps.sql.run(
        `SELECT n.kind, n.operator, n.detail FROM inflight i LEFT JOIN job_notes n ON n.id = i.id
          WHERE i.id = ? AND i.state = 'pending'`,
        row.id
      );
      if (current === undefined) return;
      const kind = nullableOf(current.kind, kindOf) ?? 'relay';
      this.deps.sql.run(
        `UPDATE inflight SET state = ?, tx_hash = ?, raw_tx = NULL, updated_at = ?
          WHERE id = ? AND state = 'pending'`,
        state,
        hash,
        now,
        row.id
      );
      this.deps.sql.run(
        `INSERT INTO history (id, kind, state, evm_address, tx_hash, nonce, attempts, created_at, finished_at,
          gas_used, fee_wei, operator, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        kind,
        state,
        row.evmAddress,
        hash,
        row.nonce,
        row.attempts,
        row.createdAt,
        now,
        receipt.gasUsed?.toString() ?? null,
        receipt.feeWei?.toString() ?? null,
        nullableOf(current.operator, textOf),
        nullableOf(current.detail, textOf)
      );
      this.deps.sql.run(
        `INSERT INTO outcome_counts (kind, state, count) VALUES (?, ?, 1)
          ON CONFLICT (kind, state) DO UPDATE SET count = count + 1`,
        kind,
        state
      );
      if (receipt.feeWei !== null) this.addMeta('gas_spent_wei', receipt.feeWei);
      this.deps.sql.run('DELETE FROM job_notes WHERE id = ?', row.id);
      this.finishCharge(row.id, state, receipt.feeWei);
    });
  }

  /**
   * Move the charge of a row that became final to its history row, which the caller inserted last, and add it to the
   * totals. Only a succeeded batch ran its fee call, so only it adds to `charge_taken`. Runs inside the transaction of
   * `finish`.
   */
  private finishCharge(id: Hex, state: FinalState, feeWei: bigint | null): void {
    const [charge] = this.deps.sql.run(
      'SELECT token, amount, estimated_cost_wei FROM pending_charges WHERE id = ?',
      id
    );
    if (charge === undefined) return;
    this.deps.sql.run(
      `INSERT INTO history_charges (seq, token, amount, quoted_gas, estimated_gas, estimated_cost_wei)
        SELECT (SELECT MAX(seq) FROM history), token, amount, quoted_gas, estimated_gas, estimated_cost_wei
        FROM pending_charges WHERE id = ?`,
      id
    );
    this.deps.sql.run('DELETE FROM pending_charges WHERE id = ?', id);
    this.addMeta('charged_relays', 1n);
    this.addMeta('charged_estimated_wei', amountOf(charge.estimated_cost_wei));
    if (feeWei !== null) this.addMeta('charged_used_wei', feeWei);
    if (state !== 'succeeded') return;
    const token = hexOf(charge.token);
    const [taken] = this.deps.sql.run('SELECT amount FROM charge_taken WHERE token = ?', token);
    const total = (taken === undefined ? 0n : amountOf(taken.amount)) + amountOf(charge.amount);
    this.deps.sql.run(
      'INSERT INTO charge_taken (token, amount) VALUES (?, ?) ON CONFLICT (token) DO UPDATE SET amount = excluded.amount',
      token,
      total.toString()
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

  /** The pending row of the id, or null when it is final or unknown. */
  private pendingRow(id: Hex): PendingRow | null {
    return this.pendingRows().find(row => row.id === id) ?? null;
  }

  /** Every pending row, lowest nonce first, with the detail of its note (null for a relay). */
  private pendingRows(): PendingRow[] {
    return this.deps.sql
      .run(
        `SELECT i.*, n.detail AS note_detail FROM inflight i LEFT JOIN job_notes n ON n.id = i.id
          WHERE i.state = 'pending' ORDER BY i.nonce`
      )
      .map(pendingRowOf);
  }

  private hasPending(): boolean {
    return this.deps.sql.run("SELECT 1 AS one FROM inflight WHERE state = 'pending' LIMIT 1").length > 0;
  }

  /** Every pending row as a history row, newest first. A row without a note is a relay. */
  private pendingHistory(): HistoryRow[] {
    return this.deps.sql
      .run(
        `SELECT i.id, COALESCE(n.kind, 'relay') AS kind, i.state, i.evm_address, i.tx_hash, i.nonce, i.attempts,
          i.created_at, NULL AS finished_at, NULL AS gas_used, NULL AS fee_wei, n.operator, n.detail, ${CHARGE_COLUMNS}
          FROM inflight i LEFT JOIN job_notes n ON n.id = i.id LEFT JOIN pending_charges c ON c.id = i.id
          WHERE i.state = 'pending' ORDER BY i.created_at DESC, i.nonce DESC`
      )
      .map(historyRowOf);
  }

  /** The sum of the known costs of every final transaction since the Sender started to count, in wei. */
  private gasSpent(): bigint {
    return this.metaAmount('gas_spent_wei');
  }

  /** A `meta` value that is a decimal amount, or 0 when the key is not set. */
  private metaAmount(key: string): bigint {
    const value = this.meta(key);
    return value === null ? 0n : amountOf(value);
  }

  /** Add to a `meta` amount. The sum is decimal text, because a sum of wei can exceed 64 bits. */
  private addMeta(key: string, value: bigint): void {
    this.setMeta(key, (this.metaAmount(key) + value).toString());
  }

  /**
   * The mean cost of the latest RECENT_RELAYS_WINDOW succeeded relays that have a cost, rounded up, so the dashboard
   * never counts too many relays left. Null when no such relay is stored.
   */
  private recentRelayCost(): string | null {
    const fees = this.deps.sql
      .run(
        `SELECT fee_wei FROM history WHERE kind = 'relay' AND state = 'succeeded' AND fee_wei IS NOT NULL
          ORDER BY seq DESC LIMIT ?`,
        RECENT_RELAYS_WINDOW
      )
      .map(row => amountOf(row.fee_wei));
    if (fees.length === 0) return null;
    const count = BigInt(fees.length);
    const total = fees.reduce((sum, fee) => sum + fee, 0n);
    return ((total + count - 1n) / count).toString();
  }

  /**
   * Delete the final rows older than FINAL_ROW_TTL_MS. A pending row stays whatever its age. Keep only the newest
   * HISTORY_MAX_ROWS history rows: `seq` has no gaps, so the newest ones are the last HISTORY_MAX_ROWS values, and the
   * read of the largest `seq` uses the primary key only. The charges of the deleted history rows go with them. Delete
   * a note or a pending charge whose row is not pending: `finish` deletes them already, so this only guards against
   * a value that nothing reads.
   */
  private cleanup(): void {
    this.deps.sql.run(
      "DELETE FROM inflight WHERE state <> 'pending' AND updated_at < ?",
      this.deps.now() - FINAL_ROW_TTL_MS
    );
    this.deps.sql.run('DELETE FROM history_charges WHERE seq <= (SELECT MAX(seq) FROM history) - ?', HISTORY_MAX_ROWS);
    this.deps.sql.run('DELETE FROM history WHERE seq <= (SELECT MAX(seq) FROM history) - ?', HISTORY_MAX_ROWS);
    this.deps.sql.run("DELETE FROM job_notes WHERE id NOT IN (SELECT id FROM inflight WHERE state = 'pending')");
    this.deps.sql.run("DELETE FROM pending_charges WHERE id NOT IN (SELECT id FROM inflight WHERE state = 'pending')");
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
      submit: async job => {
        const reply = await stub.submit(job);
        if (reply.status === 'paused') throw new ChainPausedError();
        return reply;
      },
      history: query => stub.history(query),
      stats: () => stub.stats(),
      control: () => stub.control(),
      setPaused: (paused, operator) => stub.pausedWrite(paused, operator),
      setTargets: (targets, operator) => stub.targetsWrite(targets, operator)
    };
  };
}
