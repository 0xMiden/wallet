/** Why the wallet did not build, send or take back a private bridge-out. */
export type PrivateBridgeFailure =
  /** The document does not have the private bridge switched on. */
  | 'not_configured'
  /** The network or the document changed during the node reads. The caller can try again. */
  | 'configuration_changed'
  /** The state of the sender account is public, so its balance change shows the bridge. */
  | 'public_account'
  | 'release_time_invalid'
  /** The price of the burn went up after the user saw the costs. */
  | 'cost_changed'
  /** The wallet uses a different Miden network than the notes. */
  | 'wrong_network'
  /** The row has no record that this build can read. */
  | 'record_unreadable'
  /** The service has the release, but it does not wait for its release time. */
  | 'release_not_scheduled'
  /** The user cancelled the row while the wallet stored the release. */
  | 'send_cancelled'
  | 'script_root_changed'
  /** The built notes are not the notes that the caller asked for. This is a defect. */
  | 'verification_failed'
  /** The node does not have the private note. */
  | 'note_not_found'
  /** The note does not have the pinned script, or a different account sent it. */
  | 'note_not_ours';

export class PrivateBridgeError extends Error {
  constructor(
    readonly reason: PrivateBridgeFailure,
    detail?: string
  ) {
    super(detail === undefined ? `private bridge: ${reason}` : `private bridge: ${reason} (${detail})`);
    this.name = 'PrivateBridgeError';
  }
}

/** The error codes of the release service (`services/private-bridge`). */
export const RELEASE_ERROR_CODES = [
  'invalid_request',
  'origin_not_allowed',
  'not_found',
  'method_not_allowed',
  'conflict',
  'not_cancellable',
  'payload_too_large',
  'rate_limited',
  'internal_error',
  'service_unavailable'
] as const;

/** `unknown_error` replaces a code that this build does not know. */
export type ReleaseErrorCode = (typeof RELEASE_ERROR_CODES)[number] | 'unknown_error';

/** An error answer of the release service. */
export class ReleaseApiError extends Error {
  constructor(
    readonly code: ReleaseErrorCode,
    readonly status: number,
    /** The seconds to wait before the next request, when the service gives them. */
    readonly retryAfter?: number
  ) {
    super(`private bridge service: ${status} ${code}`);
    this.name = 'ReleaseApiError';
  }
}

export type ReleaseUnavailableReason = 'not_configured' | 'network' | 'timeout' | 'bad_response';

/** The release service gave no usable answer. After a PUT or a DELETE, the service can have done the request. */
export class ReleaseUnavailableError extends Error {
  constructor(readonly reason: ReleaseUnavailableReason) {
    super(`private bridge service: ${reason}`);
    this.name = 'ReleaseUnavailableError';
  }
}

/** True when the same request can succeed later. A PUT with the same ID and body is safe to repeat. */
export function canRetryRelease(error: Error): boolean {
  if (error instanceof ReleaseUnavailableError) return error.reason !== 'not_configured';
  return error instanceof ReleaseApiError && (error.status === 429 || error.status >= 500);
}
