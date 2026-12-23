/**
 * What the wallet keeps of one private bridge-out. The private note exists only in this record: the network has its
 * commitment, not its details. Without the record, nobody can take the money back.
 *
 * Store it in the transaction row (`extraInputs`) in the same write that queues the row, thus before the note leaves
 * the wallet and before the PUT. The result bytes of a row are deleted after some minutes, so they do not replace it.
 * Also store it in the encrypted backup, because the loss of the device must not be a loss of the money. The record
 * contains the link between the user and the burn: do not log it, and do not store it outside the wallet unencrypted.
 */
import { isRecord } from 'lib/update/guards';

import {
  hasOnlyKeys,
  isDecimal,
  isReleaseId,
  isTime,
  isWordHex,
  type JsonValue,
  parseReleaseBody,
  RELEASE_FAILURES,
  RELEASE_STATUSES,
  type ReleaseBody,
  type ReleaseFailure,
  type ReleaseStatus
} from './release';

export const PRIVATE_BRIDGE_RECORD_VERSION = 1;

/** `prepared`: the service did not confirm the release yet. `taken_back`: the user has the money again. */
export type PrivateBridgeStatus = 'prepared' | ReleaseStatus | 'taken_back';
export const PRIVATE_BRIDGE_STATUSES: readonly PrivateBridgeStatus[] = ['prepared', ...RELEASE_STATUSES, 'taken_back'];

/** The release time is `body.releaseAt`. The amounts are USDCx base units as decimal strings. */
export interface PrivateBridgeRecord {
  version: typeof PRIVATE_BRIDGE_RECORD_VERSION;
  /** The Miden network of the notes. */
  network: string;
  /** The release service that gets the body. */
  serviceUrl: string;
  releaseId: string;
  body: ReleaseBody;
  noteId: string;
  burnNoteId: string;
  /** The amount of the burn: what Circle pays, before its own fee. */
  amount: string;
  /** The fee of the passthrough transaction. */
  fee: string;
  /** What the burn pays to the USDCx faucet. */
  sponsorship: string;
  /** The EVM address in lowercase. */
  destinationAddress: string;
  destinationChainId: number;
  status: PrivateBridgeStatus;
  /** Only for the status `failed`. */
  failure?: ReleaseFailure;
}

const FIELDS: readonly string[] = [
  'version',
  'network',
  'serviceUrl',
  'releaseId',
  'body',
  'noteId',
  'burnNoteId',
  'amount',
  'fee',
  'sponsorship',
  'destinationAddress',
  'destinationChainId',
  'status'
];
const ADDRESS = /^0x[0-9a-f]{40}$/;

const isText = (value: JsonValue | undefined): value is string => typeof value === 'string' && value !== '';

/** What leaves the user account: the amount of the private note, without the fee of the transaction that sends it. */
export const privateBridgeTotal = (record: Pick<PrivateBridgeRecord, 'amount' | 'fee' | 'sponsorship'>): bigint =>
  BigInt(record.amount) + BigInt(record.fee) + BigInt(record.sponsorship);

export const serializePrivateBridgeRecord = (record: PrivateBridgeRecord): string => JSON.stringify(record);

/**
 * The record in `text`, or null when a field is missing, unknown or not valid, or for a different version. Null can
 * mean money that the wallet cannot find: keep the text and tell the user. Do not delete it.
 */
export function parsePrivateBridgeRecord(text: string): PrivateBridgeRecord | null {
  let value: JsonValue;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== PRIVATE_BRIDGE_RECORD_VERSION) return null;
  if (!hasOnlyKeys(value, FIELDS, ['failure'])) return null;
  const { network, serviceUrl, releaseId, noteId, burnNoteId, amount, fee, sponsorship } = value;
  const { destinationAddress, destinationChainId } = value;
  const body = parseReleaseBody(value.body);
  const status = PRIVATE_BRIDGE_STATUSES.find(known => known === value.status);
  const failure = RELEASE_FAILURES.find(known => known === value.failure);
  if (body === null || status === undefined) return null;
  if ((status === 'failed') !== (failure !== undefined) || 'failure' in value !== (failure !== undefined)) return null;
  if (!isText(network) || !isText(serviceUrl) || !isReleaseId(releaseId)) return null;
  if (!isWordHex(noteId) || !isWordHex(burnNoteId)) return null;
  if (!isDecimal(amount) || !isDecimal(fee) || !isDecimal(sponsorship) || amount === '0') return null;
  if (!isText(destinationAddress) || !ADDRESS.test(destinationAddress)) return null;
  if (!isTime(destinationChainId) || destinationChainId === 0) return null;
  return {
    version: PRIVATE_BRIDGE_RECORD_VERSION,
    network,
    serviceUrl,
    releaseId,
    body,
    noteId,
    burnNoteId,
    amount,
    fee,
    sponsorship,
    destinationAddress,
    destinationChainId,
    status,
    ...(failure === undefined ? {} : { failure })
  };
}
