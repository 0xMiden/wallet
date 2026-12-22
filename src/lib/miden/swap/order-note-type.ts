import { isPrivateNoteType } from '../helpers';
import type { NoteType } from '../types';

/**
 * True when the ORDER note of a swap row is private. Absent means public: every order before private orders was
 * public. A value that is not a note type reads as public here, because this answer only selects readers; the
 * request builder reads the type with `isPrivateNoteType` itself and refuses such a value before the submit.
 */
export const isPrivateSwapOrder = (row: { noteType?: NoteType | string }): boolean => {
  try {
    return isPrivateNoteType(row.noteType);
  } catch {
    return false;
  }
};

/** True when `bytes` holds non-empty serialized order note bytes. */
export const hasNonEmptyOrderNoteBytes = (bytes: unknown): bytes is Uint8Array =>
  bytes instanceof Uint8Array && bytes.byteLength > 0;

/**
 * True for a non-Guardian private swap row restored from the encrypted backup that retains non-empty order note bytes.
 * Shared by automatic search selection, writes, receipt display, and manual Retry so all four agree on eligibility.
 */
export const hasRecoverableOrderNote = (tx: {
  restoredFromBackup?: boolean;
  recovered?: boolean;
  extraInputs?: { orderNoteBytes?: unknown };
}): boolean =>
  tx.restoredFromBackup === true && tx.recovered !== true && hasNonEmptyOrderNoteBytes(tx.extraInputs?.orderNoteBytes);

/**
 * True for a private swap row of this install that retains non-empty order note bytes and that settlement stamped no
 * outcome on (`settledAt`, `reclaimedAt`, `expiryTriggeredAt`). The SDK may not track such an order: its local apply
 * failed after the submit, so its transaction observer did not record the order. The search also waits for the expiry
 * (`recoverablePrivateOrderOf`); the write, the receipt and Retry use this rule as {@link hasRecoverableOrderNote}.
 */
export const hasUntrackedOrderNote = (tx: {
  restoredFromBackup?: boolean;
  recovered?: boolean;
  extraInputs?: { orderNoteBytes?: unknown; settledAt?: unknown; reclaimedAt?: unknown; expiryTriggeredAt?: unknown };
}): boolean =>
  tx.restoredFromBackup !== true &&
  tx.recovered !== true &&
  hasNonEmptyOrderNoteBytes(tx.extraInputs?.orderNoteBytes) &&
  tx.extraInputs?.settledAt == null &&
  tx.extraInputs?.reclaimedAt == null &&
  tx.extraInputs?.expiryTriggeredAt == null;

/** The largest order note the solver's Wallet Orders API takes, in bytes. */
export const SOLVER_ORDER_MAX_BYTES = 4096;

/**
 * The refusal of a private order that can never be posted. It has its own type because it recurs on every build of
 * the same order: a delegated attempt must not fall back to a local prover for it.
 */
export class UnpostablePrivateOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnpostablePrivateOrderError';
  }
}

/**
 * The error that refuses a private order before its submit, or undefined when the order may go on. The solver gets a
 * private order only from its note bytes, so an order with no bytes, or with more bytes than the API takes, can never
 * be posted and its funds would stay locked. A public order needs no bytes and is never refused here.
 */
export const unpostablePrivateOrderError = (
  privateOrder: boolean,
  orderNoteBytes: Uint8Array | undefined
): UnpostablePrivateOrderError | undefined => {
  if (!privateOrder) return undefined;
  if (orderNoteBytes === undefined) {
    return new UnpostablePrivateOrderError('The private swap order note could not be read. The swap was not sent.');
  }
  if (orderNoteBytes.byteLength > SOLVER_ORDER_MAX_BYTES) {
    return new UnpostablePrivateOrderError(
      'The private swap order note is too large for the solver. The swap was not sent.'
    );
  }
  return undefined;
};
