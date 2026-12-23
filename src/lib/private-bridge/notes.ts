/**
 * Makes and checks the three notes of a private bridge-out: the private note, and the public burn note and fee
 * sponsorship that the passthrough account makes from it. `services/private-bridge/contracts` has the reference tool.
 *
 * The functions use standalone SDK objects only, never the client, so they need no `withWasmClientLock`. They catch
 * nothing, so a WASM trap leaves as itself.
 */
import {
  AccountId,
  Felt,
  FeltArray,
  FungibleAsset,
  NetworkAccountTarget,
  Note,
  NoteAssets,
  NoteMetadata,
  NoteRecipient,
  NoteScript,
  NoteStorage,
  NoteTag,
  NoteType,
  Poseidon2,
  Word
} from '@miden-sdk/miden-sdk/lazy';
import { type Address, hexToBytes, padHex } from 'viem';

import { bytesToHex } from 'lib/shared/helpers';
import { USDCX_BURN_TAG, USDCX_BURN_WITHDRAWAL_ATTACHMENT_SCHEME } from 'lib/usdcx/protocol';
import { encodeBurnWithdrawal } from 'lib/usdcx/withdrawal';

import { PrivateBridgeError } from './errors';
import { BRIDGE_NOTE_SCRIPT_ROOT, bridgeNoteScript } from './note-script';
import type { ReleaseAttachment, ReleaseBody } from './release';

const FIELD_MODULUS = 0xffffffff00000001n;
/** `NoteType::Public as u8` in miden-protocol. */
const PUBLIC_NOTE = 1n;
/** The scheme of the first burn attachment, `NetworkAccountTarget`. */
const NETWORK_TARGET_SCHEME = 2n;

/** What the notes must do. The account IDs are canonical hex, and the amounts are USDCx base units. */
export interface BridgeNotePlan {
  /** The user account. Only this account can take the money back. */
  senderId: string;
  passthroughId: string;
  faucetId: string;
  /** The amount of the burn. */
  amount: bigint;
  /** The fee of the passthrough transaction. */
  fee: bigint;
  /** What the burn pays to the faucet. */
  sponsorship: bigint;
  destinationAddress: Address;
  /** The Circle domain of the destination chain. */
  destinationDomain: number;
}

/** The parts of the notes that are different each time. */
export interface BridgeNoteSecrets {
  burn: Note;
  tag: number;
  serial: BigUint64Array;
}

export interface BridgeNotes {
  body: Omit<ReleaseBody, 'releaseAt'>;
  noteId: string;
  burnNoteId: string;
}

const noteFromHex = (hex: string): Note => Note.deserialize(hexToBytes(`0x${hex}`));
const values = (felts: Felt[]): bigint[] => felts.map(felt => felt.asInt());
const noteIdOf = (note: Note): string => note.id().toString().toLowerCase();

function requireThat(condition: boolean, what: string): asserts condition {
  if (!condition) throw new PrivateBridgeError('verification_failed', what);
}

function sameValues(left: readonly bigint[], right: readonly bigint[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** The ID word and the value word of a USDCx asset. */
function assetValues(faucetId: string, amount: bigint): bigint[] {
  const asset = new FungibleAsset(AccountId.fromHex(faucetId), amount);
  return [...values(asset.vaultKey().toFelts()), ...values(asset.intoWord().toFelts())];
}

/** A tag with the shape of a normal private send: 14 random bits, then 18 zero bits. */
export function randomBridgeTag(): number {
  const [random = 0] = crypto.getRandomValues(new Uint16Array(1));
  return ((random & 0x3fff) << 18) >>> 0;
}

/** Four uniform field elements. A value above the field is drawn again, because a modulo gives a bias. */
export function randomBridgeSerial(): BigUint64Array {
  const serial = crypto.getRandomValues(new BigUint64Array(4));
  while (serial.some(value => value >= FIELD_MODULUS)) crypto.getRandomValues(serial);
  return serial;
}

/** The burn note that the passthrough account must make, with a random serial number of the SDK. */
export function createBridgeBurnNote(plan: BridgeNotePlan): Note {
  return Note.createXReserveBurnNote(
    AccountId.fromHex(plan.passthroughId),
    AccountId.fromHex(plan.faucetId),
    plan.amount,
    plan.destinationDomain,
    hexToBytes(padHex(plan.destinationAddress, { size: 32 }))
  );
}

function attachmentsOf(burn: Note): ReleaseAttachment[] {
  return burn.attachments().map(attachment => {
    const felts = attachment.toWords().flatMap(word => values(word.toFelts()));
    const commitment = Poseidon2.hashElements(new FeltArray(felts.map(value => new Felt(value))));
    return { commitment: commitment.toHex(), felts: felts.map(String) };
  });
}

/** The 40 items of the storage of the private note, in the order of `note.masm`. */
function storageValues(
  plan: BridgeNotePlan,
  burn: Note,
  sponsorship: Note,
  attachments: readonly ReleaseAttachment[]
): bigint[] {
  const passthrough = AccountId.fromHex(plan.passthroughId);
  return [
    ...values(burn.recipient().digest().toFelts()),
    ...assetValues(plan.faucetId, plan.fee),
    ...attachments.flatMap(({ commitment }) => values(Word.fromHex(commitment).toFelts())),
    passthrough.suffix().asInt(),
    passthrough.prefix().asInt(),
    BigInt(burn.metadata().tag().asU32()),
    PUBLIC_NOTE,
    NETWORK_TARGET_SCHEME,
    BigInt(USDCX_BURN_WITHDRAWAL_ATTACHMENT_SCHEME),
    BigInt(sponsorship.metadata().tag().asU32()),
    0n,
    ...values(sponsorship.recipient().digest().toFelts()),
    ...assetValues(plan.faucetId, plan.sponsorship)
  ];
}

/** True when `note` has exactly one asset: `amount` of the USDCx of the plan. */
function holdsOnly(note: Note, plan: BridgeNotePlan, amount: bigint): boolean {
  const [asset, ...others] = note.assets().assets();
  if (asset === undefined || others.length > 0) return false;
  const found = [...values(asset.vaultKey().toFelts()), ...values(asset.intoWord().toFelts())];
  return sameValues(found, assetValues(plan.faucetId, amount));
}

function verifyBurn(plan: BridgeNotePlan, burn: Note, attachments: readonly ReleaseAttachment[]): void {
  const metadata = burn.metadata();
  requireThat(metadata.noteType() === NoteType.Public, 'burn type');
  requireThat(metadata.sender().toString() === plan.passthroughId, 'burn sender');
  requireThat(metadata.tag().asU32() === USDCX_BURN_TAG, 'burn tag');
  requireThat(burn.script().root().toHex() === NoteScript.burn().root().toHex(), 'burn script');
  requireThat(holdsOnly(burn, plan, plan.amount), 'burn amount');
  const storage = values(burn.recipient().storage().items());
  requireThat(sameValues(storage, assetValues(plan.faucetId, plan.amount)), 'burn storage');
  const [target] = burn.attachments();
  const [, withdrawal] = attachments;
  requireThat(target !== undefined && withdrawal !== undefined && attachments.length === 2, 'burn attachments');
  requireThat(NetworkAccountTarget.fromAttachment(target).targetId().toString() === plan.faucetId, 'burn target');
  // The SDK wrote the destination. This is the encoder of the public burn, so the two must agree.
  const expected = encodeBurnWithdrawal(plan.destinationAddress, plan.destinationDomain);
  requireThat(sameValues(withdrawal.felts.map(BigInt), expected), 'destination');
}

/** The SDK gives a sponsorship a random serial number, so its ID cannot be predicted. This checks all the other parts. */
function verifySponsorship(plan: BridgeNotePlan, burnNoteId: string, sponsorship: Note): void {
  const metadata = sponsorship.metadata();
  const passthrough = AccountId.fromHex(plan.passthroughId);
  requireThat(metadata.noteType() === NoteType.Public, 'sponsorship type');
  requireThat(metadata.sender().toString() === plan.passthroughId, 'sponsorship sender');
  const tag = NoteTag.withAccountTarget(AccountId.fromHex(plan.faucetId)).asU32();
  requireThat(metadata.tag().asU32() === tag, 'sponsorship target');
  const script = NoteScript.feeSponsorship().root().toHex();
  requireThat(sponsorship.script().root().toHex() === script, 'sponsorship script');
  requireThat(sponsorship.attachments().length === 0, 'sponsorship attachments');
  requireThat(holdsOnly(sponsorship, plan, plan.sponsorship), 'sponsorship amount');
  // The burn note that it pays for, then the account that can reclaim it, then no reclaim height.
  const expected = [
    ...values(Word.fromHex(burnNoteId).toFelts()),
    passthrough.suffix().asInt(),
    passthrough.prefix().asInt(),
    0n
  ];
  requireThat(sameValues(values(sponsorship.recipient().storage().items()), expected), 'sponsorship storage');
}

/**
 * Checks the serialized notes against the plan, with nothing from the build but the bytes. It throws
 * `verification_failed` when an address, an amount, an account or the storage of the private note is different.
 */
export function verifyBridgeNotes(plan: BridgeNotePlan, { body, noteId, burnNoteId }: BridgeNotes): void {
  const note = noteFromHex(body.note);
  const burn = noteFromHex(body.burn);
  const sponsorship = noteFromHex(body.sponsorship);
  const attachments = attachmentsOf(burn);
  requireThat(noteIdOf(note) === noteId && noteIdOf(burn) === burnNoteId, 'note IDs');
  requireThat(JSON.stringify(attachments) === JSON.stringify(body.attachments), 'attachments');
  verifyBurn(plan, burn, attachments);

  verifySponsorship(plan, burnNoteId, sponsorship);

  const metadata = note.metadata();
  requireThat(metadata.noteType() === NoteType.Private, 'note type');
  requireThat(metadata.sender().toString() === plan.senderId, 'note sender');
  requireThat(metadata.tag().asU32() % 2 ** 18 === 0, 'note tag');
  requireThat(note.attachments().length === 0, 'note attachments');
  requireThat(note.script().root().toHex() === BRIDGE_NOTE_SCRIPT_ROOT, 'note script');
  requireThat(holdsOnly(note, plan, plan.amount + plan.fee + plan.sponsorship), 'note amount');
  const storage = values(note.recipient().storage().items());
  requireThat(sameValues(storage, storageValues(plan, burn, sponsorship, attachments)), 'note storage');
}

/** Makes the notes and checks them. Only a test gives `secrets`. */
export function createBridgeNotes(plan: BridgeNotePlan, secrets?: BridgeNoteSecrets): BridgeNotes {
  const { burn, tag, serial }: BridgeNoteSecrets = secrets ?? {
    burn: createBridgeBurnNote(plan),
    tag: randomBridgeTag(),
    serial: randomBridgeSerial()
  };
  const usdcx = (amount: bigint) => new FungibleAsset(AccountId.fromHex(plan.faucetId), amount);
  const sponsorship = Note.createFeeSponsorshipNote(
    AccountId.fromHex(plan.passthroughId),
    AccountId.fromHex(plan.faucetId),
    burn.id(),
    usdcx(plan.sponsorship)
  );
  const attachments = attachmentsOf(burn);
  const storage = storageValues(plan, burn, sponsorship, attachments).map(value => new Felt(value));
  const note = new Note(
    new NoteAssets([usdcx(plan.amount + plan.fee + plan.sponsorship)]),
    new NoteMetadata(AccountId.fromHex(plan.senderId), NoteType.Private, new NoteTag(tag)),
    new NoteRecipient(
      Word.newFromFelts(Array.from(serial, value => new Felt(value))),
      bridgeNoteScript(),
      new NoteStorage(new FeltArray(storage))
    )
  );
  const notes: BridgeNotes = {
    body: {
      note: bytesToHex(note.serialize()),
      burn: bytesToHex(burn.serialize()),
      sponsorship: bytesToHex(sponsorship.serialize()),
      attachments
    },
    noteId: noteIdOf(note),
    burnNoteId: noteIdOf(burn)
  };
  verifyBridgeNotes(plan, notes);
  return notes;
}
