import type { EpochOrder } from './epoch-types';
import type { ReleaseObject } from './release-object';
import type { ReleaserObject } from './releaser-object';

export interface Env {
  readonly RELEASE: DurableObjectNamespace<ReleaseObject>;
  readonly RELEASER: DurableObjectNamespace<ReleaserObject>;
  readonly READ_RATE_LIMIT: RateLimit;
  readonly WRITE_RATE_LIMIT: RateLimit;
  /** A JSON array of the exact origins that can call the API. */
  readonly ALLOWED_ORIGINS?: string;
  /** Secret: the current key of the stored bodies, 64 hex characters. */
  readonly PAYLOAD_KEY?: string;
  /** Secret: the key before the last rotation. It only decrypts. */
  readonly PAYLOAD_KEY_PREVIOUS?: string;
  /** For `wrangler dev` only: a loopback HTTP/2 bridge to the prover. The Worker ignores all other hosts. */
  readonly LOCAL_PROVER_URL?: string;
  /** For `wrangler dev` only: a shorter funding deadline. */
  readonly LOCAL_FUNDING_DEADLINE_MS?: string;
}

export type ErrorCode =
  | 'invalid_request'
  | 'origin_not_allowed'
  | 'not_found'
  | 'method_not_allowed'
  | 'conflict'
  | 'not_cancellable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error'
  | 'service_unavailable';

export interface ErrorBody {
  readonly error: ErrorCode;
  readonly message: string;
}

export interface Attachment {
  readonly commitment: string;
  readonly felts: readonly string[];
}

/** A USDCx burn that Circle pays. Its body has no route field. */
export interface CirclePayload {
  readonly route?: undefined;
  readonly note: string;
  readonly burn: string;
  readonly sponsorship: string;
  readonly attachments: readonly Attachment[];
}

/** A collateral note and the order that Epoch pays for it. */
export interface EpochPayload {
  readonly route: 'epoch';
  readonly note: string;
  readonly collateral: string;
  readonly attachments: readonly Attachment[];
  readonly order: EpochOrder;
}

/** The part of a release body that the Releaser needs. All values passed the structural checks. */
export type ReleasePayload = CirclePayload | EpochPayload;
export type ReleaseBody = ReleasePayload & { readonly releaseAt: number };

export type Status = 'scheduled' | 'releasing' | 'ordering' | 'released' | 'failed' | 'cancelled';
export type Failure =
  | 'note_spent'
  | 'note_not_found'
  | 'transaction_rejected'
  | 'gave_up'
  /** Epoch only. The money is still in the private note. `no_quote`: the price is too low, or no solver runs. */
  | 'no_quote'
  | 'order_expired'
  /** Epoch only. The money is in the collateral note. */
  | 'refund_needed'
  /** Epoch only. The network never told the result of a submit, so the money is in one of the two notes. */
  | 'result_unknown';

/** The state that the API shows. */
export interface ReleaseView {
  readonly status: Status;
  readonly releaseAt: number;
  readonly failure?: Failure;
  /** The wallet can ask Epoch for the payout with it. It can change until the status is final. */
  readonly orderNonce?: string;
}

/** `busy`: the Releaser has no time, or the limit of new releases is reached. */
export type ValidateResult = 'valid' | 'invalid' | 'busy';

/** The network committed our collateral note. `blocksLeft`: from the tip to the reclaim height. */
export interface CollateralResult {
  readonly kind: 'collateral';
  readonly noteId: string;
  readonly blocksLeft: number;
}

/** The state of the two notes on the network. `tip` is a block height that was read before the notes. */
export type CheckResult =
  /** The network committed our burn note. */
  | { readonly kind: 'released' }
  | CollateralResult
  /** The network committed the nullifier of the private note, but not our burn note or collateral note. */
  | { readonly kind: 'spent' }
  /** The private note is on the network and is not spent. */
  | { readonly kind: 'pending'; readonly tip: number }
  /** The private note is not on the network. */
  | { readonly kind: 'missing'; readonly tip: number }
  /** The network gave no answer, or the Releaser had no time. */
  | { readonly kind: 'unavailable' };

/** The answer to: is the private note on the network? `unavailable`: no answer. */
export type NoteSight = 'present' | 'missing' | 'unavailable';

/**
 * The permission for one submit. The Release stores the block and answers true. False, or an error, means: do not
 * submit. The transaction cannot commit after this block.
 */
export type SubmitPermit = (expirationBlock: number) => Promise<boolean>;

/** What Epoch wants now from the collateral note of a try. */
export interface CollateralTerms {
  readonly allocatorId: string;
  /** A try does not submit when the tip is above this block. */
  readonly lastBlock: number;
}

/** The result of one try. All kinds but `submitted` and `unknown` mean: this try submitted nothing. */
export type ReleaseResult =
  | { readonly kind: 'released' | 'spent' | 'missing' | 'unavailable' }
  | CollateralResult
  /** The tip is above the last block of the CollateralTerms. */
  | { readonly kind: 'late' }
  /** The Releaser did not start the try. */
  | { readonly kind: 'busy' }
  /** The execution of the transaction failed in the Miden VM. */
  | { readonly kind: 'rejected' }
  /** The node accepted the transaction. */
  | { readonly kind: 'submitted'; readonly expirationBlock: number }
  /** The submit gave an error or no answer, so the node can have the transaction. `refused`: the node said no. */
  | { readonly kind: 'unknown'; readonly expirationBlock: number; readonly refused: boolean };

/** The Releaser as a Release sees it. The tests give a fake. */
export interface ReleaserClient {
  /** An Epoch payload needs `allocatorId`: the collateral note must go to this account. */
  validate(payload: ReleasePayload, allocatorId?: string): Promise<ValidateResult>;
  /** The try calls `permit` before its submit. It does not submit after `submitBefore`. An Epoch try needs `terms`. */
  release(
    payload: ReleasePayload,
    submitBefore: number,
    permit: SubmitPermit,
    terms?: CollateralTerms
  ): Promise<ReleaseResult>;
  check(payload: ReleasePayload): Promise<CheckResult>;
  /** Look only for the private note. This tells the RPC node less than `check`. */
  look(payload: ReleasePayload): Promise<NoteSight>;
}
