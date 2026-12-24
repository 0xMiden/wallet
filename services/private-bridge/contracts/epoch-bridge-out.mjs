// Makes the private note of an Epoch bridge-out, its release body, and the notes of its refund.
import { loadArtifact } from './bridge-out.mjs';
import { compileEpochScript, compileRefundScript } from './contracts.mjs';
import {
  assetFelts,
  attachmentPreimages,
  attachmentsBody,
  PASSTHROUGH_FEE,
  randomTag,
  randomWord,
  sendNote,
  toHex
} from './note-parts.mjs';

/**
 * What the refund note holds for the fee of the refund, in USDCx base units. If it is too small one day, the user makes
 * a new refund note with `makeRefundNote` and sends it.
 */
export const REFUND_FEE = 10_000n;

/** The number of field elements that hold the hash of an Epoch order. */
const NUM_BINDING_FELTS = 5;
// The scheme of `new NoteAttachment(values)`. The Epoch route of the wallet uses the same constructor.
const PLAIN_ATTACHMENT_SCHEME = 1n;
const NO_TIMELOCK = 0n;
const MAX_BLOCK = 0xffffffff;

/**
 * What the releaser gets. It names the refund note only by its recipient, so the releaser does not learn who gets a
 * refund.
 *
 * @typedef {object} EpochReleaseBody
 * @property {string} note
 * @property {string} collateral
 * @property {{ commitment: string, felts: string[] }[]} attachments
 * @property {number} releaseAt
 */

/**
 * What only the user keeps. Without `refundNote`, nobody can get the money back from Epoch.
 *
 * @typedef {object} EpochRefundRecord
 * @property {string} refundNote the private note that permits the refund and pays its fee
 * @property {string} returnNote the private note that a refund makes for the user
 * @property {number} reclaimHeight the first block of a refund
 */

/**
 * Makes a private Epoch bridge-out. It sends nothing. Store `body` and `refund` before the call of `send`: without the
 * note details, the money is lost.
 *
 * @param {object} args
 * @param {object} args.client a MidenClient that holds the user account
 * @param {object} args.sdk the module `@miden-sdk/miden-sdk`
 * @param {object} args.userId the AccountId of the user. Only this account can take the note back, and it gets a refund
 * @param {object} args.asset the FungibleAsset that Epoch gets, for example USDCx or ETH
 * @param {object} args.allocatorId the AccountId of the Epoch allocator
 * @param {readonly bigint[]} args.bindingFelts the hash of the order, from `encodeMidenMandateBindingToFelts` of the
 *   Epoch SDK. The order must name the passthrough account as `midenSourceAccount`
 * @param {number} args.reclaimHeight the first block of a refund. Epoch wants a minimum number of blocks from the
 *   release to this block, so add the wait before the release
 * @param {number} [args.releaseAt] a time in milliseconds. The default is now
 * @param {bigint} [args.fee] the fee of the release in USDCx base units
 * @param {bigint} [args.refundFee] the fee of the refund in USDCx base units
 * @param {ReturnType<typeof loadArtifact>} [args.artifact]
 * @returns {Promise<{
 *   body: EpochReleaseBody, refund: EpochRefundRecord,
 *   note: object, collateral: object, refundNote: object, returnNote: object,
 *   send: (options?: { timeout?: number }) => Promise<{ txId: string }>
 * }>} The four notes are Notes
 */
export async function makeEpochBridgeOut({
  client,
  sdk,
  userId,
  asset,
  allocatorId,
  bindingFelts,
  reclaimHeight,
  releaseAt = Date.now(),
  fee = PASSTHROUGH_FEE,
  refundFee = REFUND_FEE,
  artifact = loadArtifact()
}) {
  if (asset.amount() <= 0n) throw new Error('asset must have a positive amount');
  if (bindingFelts.length !== NUM_BINDING_FELTS) throw new Error('bindingFelts must have 5 items');
  // The P2IDE script reads 0 as: no refund.
  if (!Number.isInteger(reclaimHeight) || reclaimHeight <= 0 || reclaimHeight > MAX_BLOCK) {
    throw new Error('reclaimHeight must be a block number');
  }

  const script = await compileEpochScript({ client });
  if (script.root().toHex() !== artifact.epochScriptRoot) throw new Error('The artifact has a different note script');
  const p2ide = sdk.NoteScript.p2ide();
  // The account can take back only this version of the script.
  if (p2ide.root().toHex() !== artifact.p2ideScriptRoot) throw new Error('The artifact has a different P2IDE script');

  const passthroughId = sdk.AccountId.fromHex(artifact.passthroughId);
  const faucetId = sdk.AccountId.fromHex(artifact.usdcxFaucetId);
  const usdcx = value => new sdk.FungibleAsset(faucetId, value);
  const felt = value => new sdk.Felt(BigInt(value));

  const returnNote = makeReturnNote({ sdk, passthroughId, userId, asset });
  const terms = refundTerms({ sdk, returnNote });
  const refundNote = await makeRefundNote({ client, sdk, senderId: passthroughId, userId, terms, refundFee, artifact });

  const collateralStorage = [
    passthroughId.suffix(),
    passthroughId.prefix(),
    allocatorId.suffix(),
    allocatorId.prefix(),
    felt(reclaimHeight),
    felt(NO_TIMELOCK)
  ];
  const collateral = sdk.Note.withAttachments(
    new sdk.NoteAssets([asset]),
    new sdk.NoteMetadata(passthroughId, sdk.NoteType.Public, sdk.NoteTag.withAccountTarget(allocatorId)),
    // The serial number looks random. Only the person who has the terms can show that it is their hash.
    new sdk.NoteRecipient(sdk.Poseidon2.hashElements(terms), p2ide, new sdk.NoteStorage(collateralStorage)),
    [new sdk.NoteAttachment([...bindingFelts])]
  );
  const attachments = attachmentPreimages({ sdk, note: collateral });

  // The order is the storage layout of epoch.masm.
  const storage = [
    ...collateral.recipient().digest().toFelts(),
    ...assetFelts(usdcx(fee)),
    ...attachments[0].commitment.toFelts(),
    passthroughId.suffix(),
    passthroughId.prefix(),
    felt(collateral.metadata().tag().asU32()),
    felt(PLAIN_ATTACHMENT_SCHEME),
    ...refundNote.recipient().digest().toFelts(),
    ...assetFelts(usdcx(refundFee)),
    felt(refundNote.metadata().tag().asU32())
  ];

  const isUsdcx = asset.faucetId().toString() === artifact.usdcxFaucetId;
  const fees = fee + refundFee;
  const assets = isUsdcx ? [usdcx(asset.amount() + fees)] : [asset, usdcx(fees)];
  const note = new sdk.Note(
    new sdk.NoteAssets(assets),
    new sdk.NoteMetadata(userId, sdk.NoteType.Private, new sdk.NoteTag(randomTag())),
    new sdk.NoteRecipient(randomWord(sdk), script, new sdk.NoteStorage(storage))
  );

  return {
    body: {
      note: toHex(note),
      collateral: toHex(collateral),
      attachments: attachmentsBody(attachments),
      releaseAt
    },
    refund: { refundNote: toHex(refundNote), returnNote: toHex(returnNote), reclaimHeight },
    note,
    collateral,
    refundNote,
    returnNote,
    send: options => sendNote({ client, sdk, userId, note, ...options })
  };
}

/**
 * The private note that a refund makes. The SDK puts the start of the account ID in the tag of a P2ID note, and the tag
 * is public, so this note has a random tag.
 */
function makeReturnNote({ sdk, passthroughId, userId, asset }) {
  const assets = new sdk.NoteAssets([asset]);
  const { Private } = sdk.NoteType;
  const p2id = sdk.Note.createP2IDNote(passthroughId, userId, assets, Private, new sdk.NoteAttachment());
  const metadata = new sdk.NoteMetadata(passthroughId, Private, new sdk.NoteTag(randomTag()));
  return new sdk.Note(assets, metadata, p2id.recipient());
}

/** The refund terms in the layout of refund.masm. The random word hides the recipient. */
const refundTerms = ({ sdk, returnNote }) => [
  ...returnNote.recipient().digest().toFelts(),
  ...randomWord(sdk).toFelts(),
  new sdk.Felt(BigInt(returnNote.metadata().tag().asU32()))
];

/** The number of storage items of a refund note that are the terms. */
const NUM_TERMS = 9;

/** Reads the terms from a refund note, to make another refund note for the same collateral. */
export const readRefundTerms = refundNote => refundNote.recipient().storage().items().slice(0, NUM_TERMS);

/**
 * Makes a refund note. The release makes the first one. The user can send a new one from their own account, for example
 * with a larger fee.
 *
 * @param {object} args
 * @param {object} args.senderId the AccountId that makes the note
 * @param {object} args.userId the AccountId of the user. Only this account can take the fee money back
 * @param {object[]} args.terms see `readRefundTerms`
 * @param {bigint} args.refundFee the fee of the refund in USDCx base units
 */
export async function makeRefundNote({ client, sdk, senderId, userId, terms, refundFee, artifact = loadArtifact() }) {
  const script = await compileRefundScript({ client });
  if (script.root().toHex() !== artifact.refundScriptRoot)
    throw new Error('The artifact has a different refund script');
  const passthroughId = sdk.AccountId.fromHex(artifact.passthroughId);
  const storage = [...terms, passthroughId.suffix(), passthroughId.prefix(), userId.suffix(), userId.prefix()];
  return new sdk.Note(
    new sdk.NoteAssets([new sdk.FungibleAsset(sdk.AccountId.fromHex(artifact.usdcxFaucetId), refundFee)]),
    new sdk.NoteMetadata(senderId, sdk.NoteType.Private, new sdk.NoteTag(randomTag())),
    new sdk.NoteRecipient(randomWord(sdk), script, new sdk.NoteStorage(storage))
  );
}
