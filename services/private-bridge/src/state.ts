// The state machine of one release. This file has no I/O and no Workers import, so the tests run it on Node.
//
// The two invariants:
// 1. The row holds the expiration block of a transaction before the submit of that transaction (`permitSubmit`).
// 2. While the status is `scheduled`, no transaction of this release can still commit. Thus a cancel in this status is
//    final, and no payment can follow `gave_up`, `note_not_found` or `transaction_rejected`.
//
// A look for the note at the funding deadline keeps both: it runs in `scheduled`, and it only reads. The same is true
// for the questions to Epoch before a try.
//
// The Epoch route has the status `ordering` after the commit of the collateral note, and one more invariant:
// 3. The row holds the nonce of the order before the first submit with it. The nonce changes only when Epoch has the order
//    of another note with it (`dropNonce`), so ours is not there. Thus Epoch can have the order only one time.
import type {
  CheckResult,
  CollateralResult,
  Failure,
  NoteSight,
  ReleaseBody,
  ReleaseResult,
  ReleaseView,
  Status
} from './types';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The latest `releaseAt`, counted from the request. */
export const MAX_DELAY_MS = 72 * HOUR;
/**
 * The private note must be on the network this long after the request. Only a release with a later `releaseAt` has this
 * check: an earlier one finds the missing note in its first tries.
 */
export const FUNDING_DEADLINE_MS = HOUR;
/** The time between two looks is this part of the deadline: 5 minutes. */
export const LOOKS_PER_DEADLINE = 12;
/** Two looks must miss the note before the release fails, because one node can be behind. */
export const MISSES_TO_FAIL = 2;
/** The most looks. Each one tells the RPC node that the note has a release. After them, `releaseAt` decides. */
export const MAX_LOOKS = 4;
/** The time that a try has to start its submit. It includes the wait in the queue of the Releaser. */
export const SUBMIT_WINDOW_MS = 4 * MINUTE;
/**
 * The alarm after this time continues a try whose handler is gone. It can be shorter than a try, because the runtime
 * does not run two alarm handlers of one object at the same time.
 */
export const WATCHDOG_MS = MINUTE;
/** Extra blocks before a transaction counts as expired, because two nodes can show different heights. */
export const EXPIRY_MARGIN_BLOCKS = 2;
/** The wait before the first check after a submit, and between the checks. A block takes about 3 seconds. */
export const CHECK_INTERVAL_MS = 5 * SECOND;
/** The wait between checks while the network gives no answer. */
export const CHECK_RETRY_MS = 15 * SECOND;
/** Two checks with at least this time between them must show the spent note before the release fails. */
export const SPENT_CONFIRM_MS = 10 * SECOND;
/** The backoff of the tries: 15 s, 30 s, 1 min, 2 min, 4 min, 8 min, then 15 min. */
export const RETRY_BASE_MS = 15 * SECOND;
export const RETRY_MAX_MS = 15 * MINUTE;
/** The backoff while the private note is not on the network: 5 s, 10 s, 20 s, 40 s, then 1 min. */
export const MISSING_BASE_MS = 5 * SECOND;
export const MISSING_MAX_MS = MINUTE;
/** The release fails with `note_not_found` after this time, if the note was missing for MISSING_CONFIRM_MS. */
export const MISSING_LIMIT_MS = 30 * MINUTE;
export const MISSING_CONFIRM_MS = 5 * MINUTE;
/** The number of tries that the VM or the node refused before `transaction_rejected`. */
export const MAX_REJECTIONS = 8;
/** The release fails with `gave_up` after this time, when nothing can still commit. */
export const GIVE_UP_MS = 6 * HOUR;
/** The absolute end. After it the release gives up also if the network never told the result of a submit. */
export const HARD_LIMIT_MS = 24 * HOUR;
/** The time of one block. It is an estimate. */
export const BLOCK_MS = 3 * SECOND;
/**
 * Epoch accepts a collateral note only while the reclaim height is far enough above the tip. No try submits in the last
 * blocks of this window (30 minutes), so that the order has time for its tries.
 */
export const ORDER_MARGIN_BLOCKS = 600;
/** The wait from the commit of the collateral note to the first order. The Epoch SDK has the same wait. */
export const ORDER_DELAY_MS = 12 * SECOND;
/** The backoff of the order: 15 s, 30 s, 1 min, 2 min, 4 min, then 5 min. */
export const ORDER_RETRY_MAX_MS = 5 * MINUTE;
/**
 * The order stops at the reclaim height, when a refund is possible, but not later than this. The body must not live
 * longer than a key rotation waits.
 */
export const ORDER_LIMIT_MS = 12 * HOUR;
/** The time that the row of a final release stays. */
export const FINAL_ROW_TTL_MS = 24 * HOUR;

/** The order of an Epoch release after the commit of its collateral note. */
export interface OrderProgress {
  readonly noteId: string;
  /** The time of the last try. */
  readonly until: number;
  readonly nonce: string | null;
  /** The nonces that Epoch has for the orders of other notes. */
  readonly taken: readonly string[];
}

export interface Release {
  /** A hash of the release body. It finds a different body for the same ID. */
  readonly digest: string;
  readonly releaseAt: number;
  /** The later of `releaseAt` and the time of the request. All limits count from here. */
  readonly dueAt: number;
  readonly status: Status;
  readonly failure: Failure | null;
  /** The time of the next alarm. */
  readonly wakeAt: number;
  /** The number of the last try. A result of an older try is ignored. */
  readonly attempt: number;
  /** The number of waits since the last change of the reason. It gives the backoff. */
  readonly waits: number;
  readonly rejections: number;
  /** The looks at the funding deadline that started, and those that missed the note. */
  readonly looks: number;
  readonly misses: number;
  readonly missingSince: number | null;
  readonly spentSince: number | null;
  /** The last block that can contain the transaction of the last try. Null when that try submitted nothing. */
  readonly expirationBlock: number | null;
  /** True when the node refused the submit of the last try because of the transaction itself. */
  readonly refused: boolean;
  /** A Circle release has no route. */
  readonly route?: 'epoch';
  readonly order?: OrderProgress;
}

export type Step = 'sleep' | 'look' | 'quote' | 'release' | 'check' | 'order' | 'purge';

export function isFinal(status: Status): boolean {
  switch (status) {
    case 'released':
    case 'failed':
    case 'cancelled':
      return true;
    case 'scheduled':
    case 'releasing':
    case 'ordering':
      return false;
  }
}

export function viewOf(row: Release): ReleaseView {
  const { status, releaseAt, failure } = row;
  const nonce = row.order?.nonce ?? null;
  return {
    status,
    releaseAt,
    ...(failure === null ? {} : { failure }),
    ...(nonce === null ? {} : { orderNonce: nonce })
  };
}

export function schedule(digest: string, body: ReleaseBody, now: number, fundingDeadlineMs: number): Release {
  const { route, releaseAt } = body;
  const dueAt = Math.max(releaseAt, now);
  return {
    digest,
    releaseAt,
    dueAt,
    status: 'scheduled',
    failure: null,
    wakeAt: Math.min(dueAt, now + fundingDeadlineMs),
    attempt: 0,
    waits: 0,
    rejections: 0,
    looks: 0,
    misses: 0,
    missingSince: null,
    spentSince: null,
    expirationBlock: null,
    refused: false,
    ...(route === undefined ? {} : { route })
  };
}

/** The work of an alarm. An alarm can run early, late or two times, so only the row decides. */
export function nextStep(row: Release, now: number): Step {
  switch (row.status) {
    case 'released':
    case 'failed':
    case 'cancelled':
      return now < row.wakeAt ? 'sleep' : 'purge';
    case 'scheduled':
      if (now < row.wakeAt) return 'sleep';
      if (now < row.dueAt) return 'look';
      return row.route === 'epoch' ? 'quote' : 'release';
    case 'releasing':
      // The handler of the try is gone, or the last check asked for one more. A check has no side effect.
      return 'check';
    case 'ordering':
      return now < row.wakeAt ? 'sleep' : 'order';
  }
}

function finish(row: Release, status: Status, failure: Failure | null, now: number): Release {
  return { ...row, status, failure, wakeAt: now + FINAL_ROW_TTL_MS, expirationBlock: null };
}

/** Null when the release is not in `scheduled`. */
export function cancel(row: Release, now: number): Release | null {
  return row.status === 'scheduled' ? finish(row, 'cancelled', null, now) : null;
}

/** Start a look. Store the result before the call of the Releaser, so a handler that dies does not add looks. */
export function beginLook(row: Release, now: number, fundingDeadlineMs: number): Release {
  const looks = row.looks + 1;
  const next = now + fundingDeadlineMs / LOOKS_PER_DEADLINE;
  return { ...row, looks, wakeAt: looks < MAX_LOOKS ? Math.min(next, row.dueAt) : row.dueAt };
}

/** Apply the result of the look that `beginLook` started. A spent note counts as present: the first try reports it. */
export function applyLook(row: Release, sight: NoteSight, now: number): Release {
  switch (sight) {
    case 'present':
      return { ...row, wakeAt: row.dueAt };
    case 'missing': {
      const misses = row.misses + 1;
      return misses < MISSES_TO_FAIL ? { ...row, misses } : finish(row, 'failed', 'note_not_found', now);
    }
    case 'unavailable':
      return row;
  }
}

/** Start the questions to Epoch, or a try of the order. If the handler dies, the alarm starts the same step again. */
export function beginEpochStep(row: Release, now: number): Release {
  return { ...row, wakeAt: now + WATCHDOG_MS };
}

/** Start a try. Store the result before the call of the Releaser. */
export function beginAttempt(row: Release, now: number): Release {
  return {
    ...row,
    status: 'releasing',
    attempt: row.attempt + 1,
    expirationBlock: null,
    refused: false,
    wakeAt: now + WATCHDOG_MS
  };
}

/** The row with the block that a submit needs. Null when the try is not the current one: then it must not submit. */
export function permitSubmit(row: Release, attempt: number, expirationBlock: number, now: number): Release | null {
  if (row.status !== 'releasing' || row.attempt !== attempt) return null;
  return { ...row, expirationBlock, wakeAt: now + CHECK_RETRY_MS };
}

function backoff(base: number, max: number, waits: number, random: number): number {
  // The random part keeps the releases that failed together from a try at the same time.
  return Math.min(base * 2 ** Math.min(waits, 20), max) * (1 + random * 0.2);
}

/**
 * Go back to `scheduled`, or stop. Call it only when no transaction of this release can still commit. `reason` is the
 * failure at the end of the time.
 */
function wait(row: Release, now: number, random: number, reason: Failure = 'gave_up'): Release {
  const idle: Release = {
    ...row,
    status: 'scheduled',
    expirationBlock: null,
    refused: false,
    spentSince: null
  };
  if (row.rejections >= MAX_REJECTIONS) return finish(idle, 'failed', 'transaction_rejected', now);
  const { missingSince } = row;
  if (missingSince !== null) {
    if (now >= row.dueAt + MISSING_LIMIT_MS && now >= missingSince + MISSING_CONFIRM_MS) {
      return finish(idle, 'failed', 'note_not_found', now);
    }
    const delay = backoff(MISSING_BASE_MS, MISSING_MAX_MS, row.waits, random);
    return { ...idle, waits: row.waits + 1, wakeAt: now + delay };
  }
  if (now >= row.dueAt + GIVE_UP_MS) return finish(idle, 'failed', reason, now);
  const delay = backoff(RETRY_BASE_MS, RETRY_MAX_MS, row.waits, random);
  return { ...idle, waits: row.waits + 1, wakeAt: now + delay };
}

/** Record if the private note is on the network. A change starts the backoff again. */
function noteSeen(row: Release, seen: boolean, now: number): Release {
  if (seen) return row.missingSince === null ? row : { ...row, missingSince: null, waits: 0 };
  return row.missingSince === null ? { ...row, missingSince: now, waits: 0 } : row;
}

function spent(row: Release, now: number): Release {
  const { spentSince } = row;
  if (spentSince !== null && now >= spentSince + SPENT_CONFIRM_MS) return finish(row, 'failed', 'note_spent', now);
  return { ...row, status: 'releasing', spentSince: spentSince ?? now, wakeAt: now + SPENT_CONFIRM_MS };
}

/** Epoch does not take the order now. Nobody looked for the note, so it does not count as missing. */
export function applyQuote(row: Release, quote: 'low' | 'unavailable', now: number, random: number): Release {
  const reason: Failure = quote === 'low' ? 'no_quote' : 'gave_up';
  return wait(noteSeen(row, true, now), now, random, reason);
}

/** The money is in the collateral note. From here only Epoch or a refund can move it. */
function beginOrder(row: Release, { noteId, blocksLeft }: CollateralResult, now: number): Release {
  const until = now + Math.min(Math.max(blocksLeft, 0) * BLOCK_MS, ORDER_LIMIT_MS);
  return {
    ...row,
    status: 'ordering',
    expirationBlock: null,
    waits: 0,
    wakeAt: now + ORDER_DELAY_MS,
    order: { noteId, until, nonce: null, taken: [] }
  };
}

/** The row with the nonce that a submit needs. Null when the row has a nonce, or when this nonce is taken. */
export function keepNonce(row: Release, nonce: string): Release | null {
  const { status, order } = row;
  if (status !== 'ordering' || order === undefined || order.nonce !== null || order.taken.includes(nonce)) return null;
  return { ...row, order: { ...order, nonce } };
}

/** The row without a nonce that is taken. Null when the row does not have this nonce now. */
export function dropNonce(row: Release, nonce: string): Release | null {
  const { status, order } = row;
  if (status !== 'ordering' || order === undefined || order.nonce !== nonce) return null;
  return { ...row, order: { ...order, nonce: null, taken: [...order.taken, nonce] } };
}

/** Apply the result of a try of the order. `placed`: Epoch has the order. */
export function applyOrder(row: Release, placed: boolean, now: number, random: number): Release {
  if (placed) return finish(row, 'released', null, now);
  if (row.order === undefined || now >= row.order.until) return finish(row, 'failed', 'refund_needed', now);
  const delay = backoff(RETRY_BASE_MS, ORDER_RETRY_MAX_MS, row.waits, random);
  // The last try is at the end of the time, not after it.
  return { ...row, waits: row.waits + 1, wakeAt: Math.min(now + delay, row.order.until) };
}

/** Apply the result of the try that `beginAttempt` started. */
export function applyRelease(row: Release, result: ReleaseResult, now: number, random: number): Release {
  switch (result.kind) {
    case 'released':
      return finish(row, 'released', null, now);
    case 'collateral':
      return beginOrder(row, result, now);
    case 'late':
      return finish(row, 'failed', 'order_expired', now);
    case 'spent':
      return spent({ ...row, expirationBlock: null }, now);
    case 'missing':
      return wait(noteSeen(row, false, now), now, random);
    case 'rejected':
      return wait({ ...noteSeen(row, true, now), rejections: row.rejections + 1 }, now, random);
    case 'busy':
    case 'unavailable':
      return wait(row, now, random);
    case 'submitted':
    case 'unknown':
      return {
        ...noteSeen(row, true, now),
        expirationBlock: result.expirationBlock,
        refused: result.kind === 'unknown' && result.refused,
        wakeAt: now + CHECK_INTERVAL_MS
      };
  }
}

/**
 * The call of the Releaser failed, so the result of the try is not known. If the row has no block, the try did not
 * submit, and it cannot submit later: the return to `scheduled` removes its permission.
 */
export function loseAttempt(row: Release, now: number, random: number): Release {
  return row.expirationBlock === null ? wait(row, now, random) : { ...row, wakeAt: now + CHECK_INTERVAL_MS };
}

/** The network does not show a result. Wait until the transaction of the last try is expired, then try again. */
function settle(row: Release, tip: number, now: number, random: number): Release {
  const { expirationBlock } = row;
  if (expirationBlock === null) return wait(row, now, random);
  if (tip <= expirationBlock + EXPIRY_MARGIN_BLOCKS) return { ...row, wakeAt: now + CHECK_INTERVAL_MS };
  return wait(row.refused ? { ...row, rejections: row.rejections + 1 } : row, now, random);
}

/** Apply the result of a check in the status `releasing`. */
export function applyCheck(row: Release, result: CheckResult, now: number, random: number): Release {
  switch (result.kind) {
    case 'released':
      return finish(row, 'released', null, now);
    case 'collateral':
      return beginOrder(row, result, now);
    case 'spent':
      return spent(row, now);
    case 'pending':
      return settle({ ...noteSeen(row, true, now), spentSince: null }, result.tip, now, random);
    case 'missing':
      return settle({ ...noteSeen(row, false, now), spentSince: null }, result.tip, now, random);
    case 'unavailable':
      if (row.expirationBlock === null && row.spentSince === null) return wait(row, now, random);
      if (now >= row.dueAt + HARD_LIMIT_MS) {
        return finish(row, 'failed', row.route === 'epoch' ? 'result_unknown' : 'gave_up', now);
      }
      return { ...row, wakeAt: now + CHECK_RETRY_MS };
  }
}
