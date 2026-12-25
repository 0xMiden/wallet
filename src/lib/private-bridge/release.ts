/** The data that the wallet and the release service (`services/private-bridge`) exchange, and its strict parsers. */
import { bytesToHex } from 'lib/shared/helpers';
import { isRecord } from 'lib/update/guards';

/** A value from `JSON.parse`. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The preimage of one attachment of the burn note. The felts are decimal strings. */
export interface ReleaseAttachment {
  commitment: string;
  felts: string[];
}

/** The body of a PUT. The notes are serialized notes in lowercase hex with no `0x`. Who has `note` can release it. */
export interface ReleaseBody {
  note: string;
  burn: string;
  sponsorship: string;
  attachments: ReleaseAttachment[];
  /** A time in milliseconds. */
  releaseAt: number;
}

export const RELEASE_STATUSES = ['scheduled', 'releasing', 'released', 'failed', 'cancelled'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const RELEASE_FAILURES = ['note_spent', 'note_not_found', 'transaction_rejected', 'gave_up'] as const;
export type ReleaseFailure = (typeof RELEASE_FAILURES)[number];

/** `failure` is there exactly when the status is `failed`. */
export interface ReleaseState {
  status: ReleaseStatus;
  releaseAt: number;
  failure?: ReleaseFailure;
}

const RELEASE_ID = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})+$/;
const WORD = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;

export const isReleaseId = (value: JsonValue | undefined): value is string =>
  typeof value === 'string' && RELEASE_ID.test(value);
export const isWordHex = (value: JsonValue | undefined): value is string =>
  typeof value === 'string' && WORD.test(value);
export const isDecimal = (value: JsonValue | undefined): value is string =>
  typeof value === 'string' && DECIMAL.test(value);
export const isTime = (value: JsonValue | undefined): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isHex = (value: JsonValue | undefined): value is string => typeof value === 'string' && HEX.test(value);

/** A new secret ID. It is random and not from the note, because the note ID is public. */
export const newReleaseId = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/** True when `value` has all the keys of `required`, and no key that is not in `required` or `optional`. */
export function hasOnlyKeys(
  value: { [key: string]: JsonValue },
  required: readonly string[],
  optional: readonly string[] = []
): boolean {
  const keys = Object.keys(value);
  return (
    required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key))
  );
}

function parseAttachment(value: JsonValue): ReleaseAttachment | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['commitment', 'felts'])) return null;
  const { commitment, felts } = value;
  if (!isWordHex(commitment) || !Array.isArray(felts) || felts.length === 0 || !felts.every(isDecimal)) return null;
  return { commitment, felts };
}

/** The release body in `value`, or null when a field is missing, unknown or not valid. */
export function parseReleaseBody(value: JsonValue | undefined): ReleaseBody | null {
  if (value === undefined || !isRecord(value)) return null;
  if (!hasOnlyKeys(value, ['note', 'burn', 'sponsorship', 'attachments', 'releaseAt'])) return null;
  const { note, burn, sponsorship, releaseAt } = value;
  if (!isHex(note) || !isHex(burn) || !isHex(sponsorship) || !isTime(releaseAt)) return null;
  if (!Array.isArray(value.attachments) || value.attachments.length !== 2) return null;
  const attachments = value.attachments.flatMap(item => parseAttachment(item) ?? []);
  return attachments.length === 2 ? { note, burn, sponsorship, attachments, releaseAt } : null;
}

/** The state in an answer of the service, or null when it is not valid. Unknown fields are ignored. */
export function parseReleaseState(value: JsonValue): ReleaseState | null {
  if (!isRecord(value) || !isTime(value.releaseAt)) return null;
  const { releaseAt } = value;
  const status = RELEASE_STATUSES.find(known => known === value.status);
  const failure = RELEASE_FAILURES.find(known => known === value.failure);
  if (status === undefined || (status === 'failed') !== (failure !== undefined)) return null;
  return failure === undefined ? { status, releaseAt } : { status, releaseAt, failure };
}
