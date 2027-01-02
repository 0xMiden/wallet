/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the jest.mock() factory must be registered before the module under test is imported. */
/** The notes on the real SDK: what the build makes, and what the check refuses. */
jest.mock('@miden-sdk/miden-sdk/lazy', () => jest.requireActual('./testing/node-sdk').nodeSdk());

import { AccountId, FungibleAsset, Note, NoteAssets, NoteType } from '@miden-sdk/miden-sdk/lazy';
import { hexToBytes } from 'viem';

import { bytesToHex } from 'lib/shared/helpers';

import { PrivateBridgeError } from './errors';
import { bridgeNoteScript } from './note-script';
import {
  type BridgeNotePlan,
  type BridgeNotes,
  createBridgeNotes,
  randomBridgeSerial,
  randomBridgeTag,
  verifyBridgeNotes
} from './notes';

const FIELD_MODULUS = 0xffffffff00000001n;
const PLAN: BridgeNotePlan = {
  senderId: '0xa95e28ec96b9ae0132266aa4d4ddb9',
  passthroughId: '0xbd89649957b1359162fe01cbec20b5',
  faucetId: '0x4cbdcaffe75f0a317482224dae6436',
  amount: 1_283_470_000n,
  fee: 10_000n,
  sponsorship: 1_000_000n,
  destinationAddress: '0x3b53B7D794090379650819A972DA1670B19DDe07',
  destinationDomain: 6
};
const read = (hex: string) => Note.deserialize(hexToBytes(`0x${hex}`));
const total = PLAN.amount + PLAN.fee + PLAN.sponsorship;

function reasonOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof PrivateBridgeError && error.reason === 'verification_failed') return error.message;
    throw error;
  }
  return 'accepted';
}

describe('createBridgeNotes', () => {
  const notes = createBridgeNotes(PLAN);

  it('makes a private note of the sender with the total amount and the pinned script', () => {
    const note = read(notes.body.note);
    expect(note.id().toString()).toBe(notes.noteId);
    expect(note.metadata().noteType()).toBe(NoteType.Private);
    expect(note.metadata().sender().toString()).toBe(PLAN.senderId);
    expect(note.metadata().tag().asU32() % 2 ** 18).toBe(0);
    expect(note.script().root().toHex()).toBe(bridgeNoteScript().root().toHex());
    expect(
      note
        .assets()
        .fungibleAssets()
        .map(asset => [asset.faucetId().toString(), asset.amount()])
    ).toEqual([[PLAN.faucetId, total]]);
    expect(note.recipient().storage().items()).toHaveLength(40);
  });

  it('makes a public burn note of the passthrough account', () => {
    const burn = read(notes.body.burn);
    expect(burn.id().toString()).toBe(notes.burnNoteId);
    expect(burn.metadata().sender().toString()).toBe(PLAN.passthroughId);
    expect(burn.assets().fungibleAssets()[0]?.amount()).toBe(PLAN.amount);
    // The burn note does not name the user account.
    expect(notes.body.burn).not.toContain(PLAN.senderId.slice(2));
    expect(notes.body.sponsorship).not.toContain(PLAN.senderId.slice(2));
  });

  it('makes different notes for the same plan', () => {
    const other = createBridgeNotes(PLAN);
    expect(other.noteId).not.toBe(notes.noteId);
    expect(other.burnNoteId).not.toBe(notes.burnNoteId);
  });
});

describe('verifyBridgeNotes', () => {
  const notes = createBridgeNotes(PLAN);
  const withBody = (body: Partial<BridgeNotes['body']>): BridgeNotes => ({
    ...notes,
    body: { ...notes.body, ...body }
  });

  it('accepts the notes of the plan', () => {
    expect(reasonOf(() => verifyBridgeNotes(PLAN, notes))).toBe('accepted');
  });

  it.each<[string, Partial<BridgeNotePlan>, string]>([
    ['destination address', { destinationAddress: '0x1111111111111111111111111111111111111111' }, 'destination'],
    ['destination chain', { destinationDomain: 0 }, 'destination'],
    ['amount', { amount: PLAN.amount + 1n }, 'burn amount'],
    ['fee', { fee: PLAN.fee + 1n }, 'note amount'],
    ['price of the burn', { sponsorship: PLAN.sponsorship + 1n }, 'sponsorship amount'],
    ['fee and price with the same total', { fee: 9_999n, sponsorship: 1_000_001n }, 'sponsorship amount'],
    ['sender', { senderId: PLAN.passthroughId }, 'note sender'],
    ['passthrough account', { passthroughId: PLAN.senderId }, 'burn sender'],
    ['faucet', { faucetId: '0x36bb3163d7ef0ad102f35bf507c61e' }, 'burn amount']
  ])('refuses notes with a different %s', (_name, change, reason) => {
    expect(reasonOf(() => verifyBridgeNotes({ ...PLAN, ...change }, notes))).toContain(`(${reason})`);
  });

  it('refuses parts of a different bridge-out', () => {
    const other = createBridgeNotes({ ...PLAN, destinationAddress: '0x1111111111111111111111111111111111111111' });
    const swapped = { ...withBody({ note: other.body.note }), noteId: other.noteId };
    // The private note commits to its burn note, so the storage shows the difference.
    expect(reasonOf(() => verifyBridgeNotes(PLAN, swapped))).toContain('(note storage)');
    expect(reasonOf(() => verifyBridgeNotes(PLAN, withBody({ burn: other.body.burn })))).toContain('(note IDs)');
    expect(reasonOf(() => verifyBridgeNotes(PLAN, withBody({ sponsorship: other.body.sponsorship })))).toContain(
      '(sponsorship storage)'
    );
    expect(reasonOf(() => verifyBridgeNotes(PLAN, withBody({ attachments: other.body.attachments })))).toContain(
      '(attachments)'
    );
  });

  it('refuses a private note with a second asset', () => {
    const note = read(notes.body.note);
    const asset = (faucet: string, amount: bigint) => new FungibleAsset(AccountId.fromHex(faucet), amount);
    const changed = new Note(
      new NoteAssets([asset(PLAN.faucetId, total), asset('0x36bb3163d7ef0ad102f35bf507c61e', 1n)]),
      note.metadata(),
      note.recipient()
    );
    const body = withBody({ note: bytesToHex(changed.serialize()) });
    expect(reasonOf(() => verifyBridgeNotes(PLAN, { ...body, noteId: changed.id().toString() }))).toContain(
      '(note amount)'
    );
  });
});

describe('the random parts', () => {
  const real = crypto.getRandomValues.bind(crypto);
  afterEach(() => jest.restoreAllMocks());

  it('makes a tag of 14 random bits and 18 zero bits', () => {
    const tags = Array.from({ length: 200 }, randomBridgeTag);
    expect(tags.every(tag => tag >= 0 && tag < 2 ** 32 && tag % 2 ** 18 === 0)).toBe(true);
    expect(new Set(tags).size).toBeGreaterThan(150);
    expect(tags.some(tag => tag >= 2 ** 31)).toBe(true);
  });

  it('draws a serial again when a value is not in the field', () => {
    let draws = 0;
    jest.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
      real(array);
      draws += 1;
      if (array instanceof BigUint64Array) array.fill(draws === 1 ? FIELD_MODULUS : FIELD_MODULUS - 1n);
      return array;
    });
    expect([...randomBridgeSerial()]).toEqual(Array(4).fill(FIELD_MODULUS - 1n));
    expect(draws).toBe(2);
  });
});
