// The cheap checks of a release body. They need no WebAssembly. The Releaser then checks the notes.
import { parseEpochOrder } from './epoch-order';
import { invalidRequest } from './errors';
import { isRecord } from './http';
import type { Attachment, ReleaseBody } from './types';

const RELEASE_ID = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})+$/;
const WORD = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;
const FIELD_MODULUS = 0xffffffff00000001n;

/** The limits in hex characters. The real private notes have about 5400, and the public notes at most 730. */
const MAX_NOTE_HEX = 32 * 1024;
const MAX_PUBLIC_NOTE_HEX = 8 * 1024;
/** The attachments of the burn note, and of the collateral note. The largest one has 12 felts. */
const CIRCLE_ATTACHMENTS = 2;
const EPOCH_ATTACHMENTS = 1;
const MAX_FELTS = 64;

const CIRCLE_FIELDS: ReadonlySet<string> = new Set(['note', 'burn', 'sponsorship', 'attachments', 'releaseAt']);
const EPOCH_FIELDS: ReadonlySet<string> = new Set(['route', 'note', 'collateral', 'attachments', 'order', 'releaseAt']);
const ATTACHMENT_FIELDS: ReadonlySet<string> = new Set(['commitment', 'felts']);

export function isReleaseId(value: string): boolean {
  return RELEASE_ID.test(value);
}

function onlyFields(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every(key => allowed.has(key));
}

function parseHex(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max || !HEX.test(value)) {
    throw invalidRequest(`${name} must be lowercase hex with no 0x.`);
  }
  return value;
}

function isFelt(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value) && BigInt(value) < FIELD_MODULUS;
}

function parseAttachment(value: unknown): Attachment {
  if (!isRecord(value) || !onlyFields(value, ATTACHMENT_FIELDS)) throw invalidRequest('An attachment is not valid.');
  const { commitment, felts } = value;
  if (typeof commitment !== 'string' || !WORD.test(commitment)) {
    throw invalidRequest('An attachment commitment must be 0x and 64 lowercase hex characters.');
  }
  // An attachment is a list of words, and a word has four felts.
  if (!Array.isArray(felts) || felts.length === 0 || felts.length > MAX_FELTS || felts.length % 4 !== 0) {
    throw invalidRequest('The felts of an attachment must be a list of whole words.');
  }
  if (!felts.every(isFelt)) throw invalidRequest('A felt must be a decimal string below the field modulus.');
  return { commitment, felts };
}

function parseAttachments(value: unknown, count: number): Attachment[] {
  if (!Array.isArray(value) || value.length !== count) {
    throw invalidRequest(`The number of attachments must be ${count}.`);
  }
  return value.map(parseAttachment);
}

function parseReleaseAt(releaseAt: unknown, latest: number): number {
  if (typeof releaseAt !== 'number' || !Number.isSafeInteger(releaseAt) || releaseAt < 0) {
    throw invalidRequest('releaseAt must be a time in milliseconds.');
  }
  if (releaseAt > latest) throw invalidRequest('releaseAt must be at most 72 hours from now.');
  return releaseAt;
}

/** `latest` is the latest `releaseAt` that is permitted. */
export function parseReleaseBody(value: Record<string, unknown>, latest: number): ReleaseBody {
  const isEpoch = value.route === 'epoch';
  if (!onlyFields(value, isEpoch ? EPOCH_FIELDS : CIRCLE_FIELDS)) {
    throw invalidRequest('The request body has an unknown field.');
  }
  const releaseAt = parseReleaseAt(value.releaseAt, latest);
  const note = parseHex(value.note, 'note', MAX_NOTE_HEX);
  if (isEpoch) {
    return {
      route: 'epoch',
      note,
      collateral: parseHex(value.collateral, 'collateral', MAX_PUBLIC_NOTE_HEX),
      attachments: parseAttachments(value.attachments, EPOCH_ATTACHMENTS),
      order: parseEpochOrder(value.order),
      releaseAt
    };
  }
  return {
    note,
    burn: parseHex(value.burn, 'burn', MAX_PUBLIC_NOTE_HEX),
    sponsorship: parseHex(value.sponsorship, 'sponsorship', MAX_PUBLIC_NOTE_HEX),
    attachments: parseAttachments(value.attachments, CIRCLE_ATTACHMENTS),
    releaseAt
  };
}

/**
 * One text for each body: the order of the fields and the spaces in the request have no effect. Stored releases have the
 * digest of this text, so do not change it.
 */
export function canonicalBody(body: ReleaseBody): string {
  const { note, releaseAt } = body;
  const attachments = body.attachments.map(({ commitment, felts }) => ({ commitment, felts }));
  switch (body.route) {
    case undefined: {
      const { burn, sponsorship } = body;
      return JSON.stringify({ note, burn, sponsorship, attachments, releaseAt });
    }
    case 'epoch': {
      const { route, collateral, order } = body;
      return JSON.stringify({ route, note, collateral, attachments, order, releaseAt });
    }
  }
}
