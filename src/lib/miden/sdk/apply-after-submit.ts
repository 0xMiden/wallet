// The local store update for a transaction the node already accepted (#1233), shared by every
// staged submit so the Guardian pipelines and the plain writes cannot drift apart.
//
// The store's apply is four writes (the transaction record, the account, notes, tags), and a
// failed one is often transient: an IndexedDB abort, a database closed under a version change.
// The SDK's own recovery for this error is to apply the same update again, and that has a
// deadline: the first sync covering the inclusion block locks the account and every later apply
// is refused. So retry here, in the hold that submitted, and only while the store still holds the
// account the transaction started from. Once the account write landed, a second apply archives
// the post-transaction values as the "replaced" history and corrupts what an undo restores.

import { NoteScript, type Note, type OutputNote } from '@miden-sdk/miden-sdk/lazy';

import {
  ApplyAfterSubmitError,
  causeChain,
  landedOrderFacts,
  type LandedTransaction,
  rethrowTrapOrKill
} from './sdk-error-code';
import { splitExecutedOutputNotes } from '../activity/fee-notes';
import type { ISubmitEvidence } from '../db/types';
import { toNoteTypeString } from '../helpers';
import { NoteTypeEnum } from '../types';

/** The waits before the second and the third attempt. */
export const APPLY_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

/**
 * The parts of the submitted transaction's result the helper reads: a retry reads the account id and
 * its initial header, and the error carries `id()`, the private output note count and the final
 * header's commitment.
 */
export interface SubmittedResult<Id> {
  executedTransaction(): {
    id(): { toHex(): string };
    accountId(): Id;
    initialAccountHeader(): { to_commitment(): { toHex(): string } };
    finalAccountHeader?(): { to_commitment(): { toHex(): string } };
    outputNotes(): { notes(): OutputNote[] };
  };
}

export interface ApplyAfterSubmitRetry<Id> {
  /** One store update for the submitted transaction. The SDK borrows the result, so every call applies the same one. */
  apply: () => Promise<unknown>;
  result: SubmittedResult<Id>;
  /** The transaction's account as the local store holds it, read on the client that submitted. */
  readLocalAccount: (accountId: Id) => Promise<{ to_commitment(): { toHex(): string } } | null | undefined>;
  /** False once the hold that submitted no longer owns the WASM mutex. */
  holdIsCurrent: () => boolean;
  /**
   * Retire the submitting hold's client for a trap. The landed verdict stays `ApplyAfterSubmitError`. A throw here is
   * logged and costs only the retire.
   */
  retireTrap: (cause: WebAssembly.RuntimeError) => void;
  /** Hears each failed attempt. A throw here is ignored. */
  onApplyFailed?: (error: unknown) => void;
  /**
   * The order a swap's request names, read before its submit (`requestOrderOf`). The landed facts carry it, as a pair,
   * whenever they name no order of their own, a trap or an eviction included: it is a plain value, not a read.
   */
  requestOrder?: RequestOrder;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Apply a transaction the node already accepted, retrying a failed apply while that is safe. A
 * failure that outlasts the retries rejects as `ApplyAfterSubmitError`, so the row takes its type's
 * landed verdict and is never requeued into a second submit. A trap in the apply or in the initial
 * account read retires the submitting hold and reads no facts; a trap in a landed-fact reader
 * retires it and keeps the facts already read. A swap's request order stands in for an order the
 * facts do not name.
 */
export async function applyAfterSubmit<Id>(options: ApplyAfterSubmitRetry<Id>): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  const { requestOrder } = options;
  const withRequestOrder = (landed: LandedTransaction): LandedTransaction =>
    landed.orderId !== undefined || requestOrder === undefined ? landed : { ...landed, ...requestOrder };
  // The rejection itself, not a wrapped cause: a trap on this client is not retried and is not read.
  const noteApplyFailure = (error: unknown): void => {
    report(options, error);
    if (error instanceof WebAssembly.RuntimeError) {
      retire(options, error);
      throw new ApplyAfterSubmitError(error, withRequestOrder({}));
    }
    lastError = error;
  };
  try {
    await options.apply();
    return;
  } catch (error) {
    noteApplyFailure(error);
  }
  for (const delayMs of APPLY_RETRY_DELAYS_MS) {
    // Wait first: a transient that broke the apply can break an immediate read too, and the compare
    // belongs right before the write it guards.
    await sleep(delayMs);
    try {
      if (!(await storeHoldsInitialAccount(options))) break;
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) throw new ApplyAfterSubmitError(error, withRequestOrder({}));
      throw error;
    }
    try {
      await options.apply();
      return;
    } catch (error) {
      noteApplyFailure(error);
    }
  }
  throw new ApplyAfterSubmitError(lastError, withRequestOrder(readLanded(options)));
}

/**
 * Read only once every attempt failed, and only while this hold still owns the client the result is a
 * borrow of: an evicted holder never becomes current again, so a current hold means no eviction
 * happened. An evicted hold reports no facts and touches nothing. A trap in one reader retires the
 * submitting hold, keeps the facts already read, and skips the readers after it. Any other failure
 * leaves that one fact unread and the later readers still run.
 */
function readLanded<Id>(options: ApplyAfterSubmitRetry<Id>): LandedTransaction {
  if (!options.holdIsCurrent()) return {};
  const landed: LandedTransaction = {};
  const readers = [
    () => {
      const transactionId = readTransactionId(options.result);
      if (transactionId !== undefined) landed.transactionId = transactionId;
    },
    () => {
      const privateOutputNotes = countPrivateOutputNotes(options.result);
      if (privateOutputNotes !== undefined) landed.privateOutputNotes = privateOutputNotes;
    },
    () => {
      const finalAccountCommitment = readFinalAccountCommitment(options.result);
      if (finalAccountCommitment !== undefined) landed.finalAccountCommitment = finalAccountCommitment;
    },
    () => {
      Object.assign(landed, readSwapOrder(options.result));
    }
  ];
  for (const read of readers) {
    try {
      read();
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      retire(options, error);
      return landed;
    }
  }
  return landed;
}

function report<Id>(options: ApplyAfterSubmitRetry<Id>, error: unknown): void {
  try {
    options.onApplyFailed?.(error);
  } catch {
    // A breadcrumb must never cost the landed verdict.
  }
}

// Guarded as `report` is, since every call sits on the landed verdict's path: a retire that threw would replace
// `ApplyAfterSubmitError` and the row would be offered a Retry that submits it again.
function retire<Id>(options: ApplyAfterSubmitRetry<Id>, trap: WebAssembly.RuntimeError): void {
  try {
    options.retireTrap(trap);
  } catch (retireError) {
    console.error('[apply-after-submit] retiring a caught trap failed; the landed verdict stands', {
      trap,
      retireError
    });
  }
}

function readTransactionId<Id>(result: SubmittedResult<Id>): string | undefined {
  try {
    return result.executedTransaction().id().toHex();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return undefined;
  }
}

function readFinalAccountCommitment<Id>(result: SubmittedResult<Id>): string | undefined {
  try {
    return result.executedTransaction().finalAccountHeader?.().to_commitment().toHex();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return undefined;
  }
}

/**
 * The private notes `completeCustomTransaction` would have relayed, counted as it picks them. The fee
 * note is set aside first, though it is always public, and a realm that has not discovered the fee
 * leaves it in, which changes nothing here.
 */
function countPrivateOutputNotes<Id>(result: SubmittedResult<Id>): number | undefined {
  try {
    const { userNotes } = splitExecutedOutputNotes(result.executedTransaction());
    return userNotes.filter(note => toNoteTypeString(note.metadata().noteType()) === NoteTypeEnum.Private).length;
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return undefined;
  }
}

/**
 * The swap order the transaction opened, read for every type since only a swap row stamps it. `orderId` is decimal
 * text, the form the landed facts cross the offscreen reply in, or the read is empty when the notes name no order.
 */
function readSwapOrder<Id>(result: SubmittedResult<Id>): Pick<LandedTransaction, 'orderId' | 'orderNoteId'> {
  try {
    return swapOrderOf(splitExecutedOutputNotes(result.executedTransaction())) ?? {};
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return {};
  }
}

/**
 * The PSWAP order `userNotes` open. The order note is the unique user note whose recipient script root is
 * `NoteScript.pswap().root()`. A result note is read through `intoFull()?.recipient().script()` and a saved-request
 * note through `recipient().script()`. Only a public note is opened, so a private note's serial is not read, unless
 * the caller sets `includePrivate`: only a reader of a swap row whose own order is private sets it. Returns felt 1 of
 * that note's serial as decimal text and the note id from `id().toString()`, or undefined when no opened user note,
 * or more than one, has that root, or when felt 1 is missing. The id text is the raw id. This is exact whether or not
 * the fee note was set aside.
 */
export function swapOrderOf(
  split: {
    feeNote: OutputNote | undefined;
    userNotes: readonly (OutputNote | Note)[];
  },
  { includePrivate = false }: SwapOrderReadOptions = {}
): { orderId: string; orderNoteId: string } | undefined {
  const root = NoteScript.pswap().root().toHex();
  const matches = split.userNotes.filter(
    note =>
      (includePrivate || toNoteTypeString(note.metadata().noteType()) === NoteTypeEnum.Public) &&
      orderRecipient(note)?.script().root().toHex() === root
  );
  const note = matches.length === 1 ? matches[0] : undefined;
  if (note === undefined) return undefined;
  const orderId = orderRecipient(note)?.serialNum().toFelts()[1]?.asInt();
  return orderId === undefined ? undefined : { orderId: orderId.toString(), orderNoteId: note.id().toString() };
}

/** A result note's recipient lives behind `intoFull`; a saved-request note carries `recipient` itself. */
function orderRecipient(note: OutputNote | Note) {
  return 'intoFull' in note ? note.intoFull()?.recipient() : note.recipient();
}

export interface SwapOrderReadOptions {
  /** Also open a private order note. Set only for a swap row whose order note is private. */
  includePrivate?: boolean;
}

/** A swap order fixed when its request was built, in the landed facts' shape. */
export interface RequestOrder {
  orderId: string;
  orderNoteId: string;
}

/** Both facts, or none: an order and a note read from different sources must never open as one. */
function wholeOrder(facts: Pick<LandedTransaction, 'orderId' | 'orderNoteId'>): RequestOrder | undefined {
  return facts.orderId !== undefined && facts.orderNoteId !== undefined
    ? { orderId: facts.orderId, orderNoteId: facts.orderNoteId }
    : undefined;
}

/**
 * The order a swap request names, read off the request before its submit, so a landed write that cannot read the
 * result still has it. It is the reader a later decode of the saved bytes uses (`swapOrderOf`, fee not set aside), and
 * only a well-formed pair is kept. `readNotes` runs inside the catch: a trap or a kill leaves as itself, for the hold's
 * lock to retire, and any other failure records no order, so the landed writers decode or go without as before.
 */
export function requestOrderOf(
  readNotes: () => readonly Note[],
  options: SwapOrderReadOptions = {}
): RequestOrder | undefined {
  try {
    const order = swapOrderOf({ feeNote: undefined, userNotes: readNotes() }, options);
    return order && wholeOrder(landedOrderFacts(order.orderId, order.orderNoteId));
  } catch (error) {
    rethrowTrapOrKill(error);
    console.warn('[swap] could not read the order the request names', error);
    return undefined;
  }
}

/** The part of a request's own output `Note` that {@link orderNoteBytesOf} reads. */
export interface OrderNoteCandidate {
  recipient(): { script(): { root(): { toHex(): string } } };
  serialize(): Uint8Array;
}

/**
 * The standard serialization of the one PSWAP order note a swap request names, of either note type, read off the
 * request before its submit. The wallet keeps it on the row (`extraInputs.orderNoteBytes`): the solver gets a private
 * order only from these bytes, and a cancel can rebuild the note from them. Undefined when the request names no
 * PSWAP note, or more than one. A trap or a kill leaves as itself; any other failure records no bytes.
 */
export function orderNoteBytesOf(readNotes: () => readonly OrderNoteCandidate[]): Uint8Array | undefined {
  try {
    const root = NoteScript.pswap().root().toHex();
    const matches = readNotes().filter(note => note.recipient().script().root().toHex() === root);
    const [note] = matches;
    return matches.length === 1 && note !== undefined ? note.serialize() : undefined;
  } catch (error) {
    rethrowTrapOrKill(error);
    console.warn('[swap] could not read the order note the request names', error);
    return undefined;
  }
}

/**
 * The order a swap row's saved request recorded (`requestOrder`), or undefined unless both of its fields are well
 * formed: the store can hold anything (`importDb`).
 */
export function recordedSwapOrder(extraInputs: unknown): RequestOrder | undefined {
  if (extraInputs === null || typeof extraInputs !== 'object' || !('requestOrder' in extraInputs)) return undefined;
  const record: unknown = extraInputs.requestOrder;
  if (record === null || typeof record !== 'object') return undefined;
  return wholeOrder(
    landedOrderFacts('orderId' in record ? record.orderId : undefined, 'noteId' in record ? record.noteId : undefined)
  );
}

/**
 * The order the submit evidence of the `matches` attempts recorded (`orderId`, `orderNoteId`), which a single-key
 * swap's leaf read off its request before the submit. Undefined unless one well-formed pair is named and every matching
 * entry that names an order names that one.
 */
export function submittedSwapOrder(
  entries: readonly ISubmitEvidence[] | undefined,
  matches: (entry: ISubmitEvidence) => boolean
): RequestOrder | undefined {
  let named: RequestOrder | undefined;
  for (const entry of entries ?? []) {
    if (!matches(entry) || (entry.orderId === undefined && entry.orderNoteId === undefined)) continue;
    const order = wholeOrder(landedOrderFacts(entry.orderId, entry.orderNoteId));
    if (order === undefined) return undefined;
    if (named !== undefined && (named.orderId !== order.orderId || named.orderNoteId !== order.orderNoteId)) {
      return undefined;
    }
    named = order;
  }
  return named;
}

/** Fails closed: an evicted hold, a missing or unreadable account, or any other commitment refuses. */
async function storeHoldsInitialAccount<Id>(options: ApplyAfterSubmitRetry<Id>): Promise<boolean> {
  // The wait parked, and an eviction during it hands the client to a successor.
  if (!options.holdIsCurrent()) return false;
  try {
    const executed = options.result.executedTransaction();
    const initial = executed.initialAccountHeader().to_commitment().toHex();
    const account = await options.readLocalAccount(executed.accountId());
    // The read parked, and the account is a borrow of the client this hold owns.
    if (!account || !options.holdIsCurrent()) return false;
    return account.to_commitment().toHex() === initial;
  } catch (error) {
    // A trap retires this hold and leaves, so the caller records no facts. Any other failure
    // refuses the retry, and the landed read still runs.
    if (error instanceof WebAssembly.RuntimeError) {
      retire(options, error);
      throw error;
    }
    return false;
  }
}

/**
 * Whatever left the post-submit tail of a row whose leaf resolved, which is the moment the node accepted the
 * transaction (PR #2183). The catches give the row its type's landed verdict, as for `ApplyAfterSubmitError`, so the
 * row is never offered a Retry that submits it again. Made only after the leaf resolved, so no text classifies it.
 */
export class LandedTailError extends Error {
  /** The executed transaction's id, read after the failure; undefined when the result could not be read. */
  readonly transactionId?: string;
  /** The swap output's lineage id as decimal text, read after the failure; undefined when it could not be read. */
  readonly orderId?: string;
  /** The id of the note `orderId` was read off. */
  readonly orderNoteId?: string;

  constructor(
    cause: unknown,
    { transactionId, orderId, orderNoteId }: { transactionId?: string; orderId?: string; orderNoteId?: string } = {}
  ) {
    super('The network accepted this transaction, but a step after its submit failed', { cause });
    this.name = 'LandedTailError';
    this.transactionId = transactionId;
    this.orderId = orderId;
    this.orderNoteId = orderNoteId;
  }
}

/** The `LandedTailError` at any depth of `err`'s cause chain, so a caller wrapping one does not fail a landed row. */
export function landedTailErrorIn(err: unknown): LandedTailError | undefined {
  for (const link of causeChain(err)) {
    if (link instanceof LandedTailError) return link;
  }
  return undefined;
}

export function isLandedTailError(err: unknown): boolean {
  return landedTailErrorIn(err) !== undefined;
}
