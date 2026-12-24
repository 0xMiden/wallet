// The border between the release state machine and the Epoch client. This file has no I/O.

/**
 * An Epoch order without the values that exist only at the release: the nonce, the expiry and the note ID.
 * It has no signature, because Epoch takes a Miden order without one. The collateral note binds it: the attachment of
 * that note is the hash of `mandate`.
 */
export interface EpochOrder {
  /** The EVM address that names the order at Epoch. It signs nothing and pays nothing. */
  readonly sponsor: string;
  /** The EIP-712 type string of the mandate. */
  readonly witnessType: string;
  /** The fields of `witnessType`, in that order. `midenNoteId` is the empty string. */
  readonly mandate: Readonly<Record<string, string | boolean>>;
}

/** The values of an order that the notes must agree with. */
export interface OrderTerms {
  readonly sourceAccountId: string;
  readonly faucetId: string;
  readonly amount: bigint;
  readonly reclaimHeight: number;
}

/** What Epoch wants from a collateral note now. */
export interface EpochSettings {
  readonly allocatorId: string;
  /** The reclaim height must be at least this number of blocks above the tip when Epoch reads the note. */
  readonly minReclaimBlocks: number;
}

/** `low`: Epoch answered, but it does not pay the minimum of the order now. `unavailable`: no usable answer. */
export type QuoteResult = 'good' | 'low' | 'unavailable';

/**
 * `accepted`: Epoch has the order. `refused`: Epoch read the order and said no, so it does not have it.
 * `unknown`: an error or no answer, so Epoch can have the order.
 */
export type SubmitOrderResult = 'accepted' | 'refused' | 'unknown';

/**
 * `present`: Epoch has the order with this nonce and this note. `absent`: Epoch answered that it has no order with this
 * nonce. `taken`: this nonce has an order with another note, so our order needs a new nonce.
 */
export type OrderSight = 'present' | 'absent' | 'taken' | 'unavailable';

/** The calls to Epoch. No call throws, and no error text leaves the client. */
export interface EpochClient {
  settings(): Promise<EpochSettings | null>;
  quote(order: EpochOrder): Promise<QuoteResult>;
  /** A new nonce as a decimal string. The caller stores it before the first submit. */
  nonce(order: EpochOrder): Promise<string | null>;
  /** `noteId` is the ID of the collateral note, 0x and 64 hex characters. Each call sets a new expiry. */
  submit(order: EpochOrder, noteId: string, nonce: string): Promise<SubmitOrderResult>;
  look(order: EpochOrder, noteId: string, nonce: string): Promise<OrderSight>;
}
