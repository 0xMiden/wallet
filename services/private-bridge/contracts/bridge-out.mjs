// Makes the private note of a bridge-out and the release body of the README.
import crypto from 'node:crypto';
import fs from 'node:fs';

import { compileNoteScript } from './contracts.mjs';
import { RPC_URL } from './network.mjs';

/** The fee of the passthrough transaction, in USDCx base units. See the check of the fee margin. */
export const PASSTHROUGH_FEE = 10_000n;

/**
 * The burn note pays this many times the burn price of now, because the price can go up while the note waits. The
 * faucet keeps the extra money.
 */
const BURN_PRICE_MARGIN = 10n;

const FEE_SCHEDULE_SLOT = 'miden::standards::fees::policies::basic_constant_fee::fee_schedule';
const FIELD_MODULUS = 0xffffffff00000001n;

const NOTE_TYPE_PUBLIC = 1n;
// The schemes of the two burn attachments, in the order of `burn.attachments()`.
const NETWORK_TARGET_SCHEME = 2n;
const XRESERVE_BURN_SCHEME = 5n;

const artifactUrl = new URL('./passthrough.testnet.json', import.meta.url);

/** The generated artifact. */
export const loadArtifact = () => JSON.parse(fs.readFileSync(artifactUrl, 'utf8'));

const toHex = object => Buffer.from(object.serialize()).toString('hex');
const field = (object, name) => (typeof object[name] === 'function' ? object[name]() : object[name]);

/**
 * @typedef {object} ReleaseBody
 * @property {string} note
 * @property {string} burn
 * @property {string} sponsorship
 * @property {{ commitment: string, felts: string[] }[]} attachments
 * @property {number} releaseAt
 */

/**
 * Makes a private bridge-out. It sends nothing. Store `body` before the call of `send`: without the note details,
 * the money is lost.
 *
 * @param {object} args
 * @param {object} args.client a MidenClient that holds the user account
 * @param {object} args.sdk the module `@miden-sdk/miden-sdk`
 * @param {object} args.userId the AccountId of the user. Only this account can take the note back
 * @param {bigint} args.amount the burn amount in USDCx base units (6 decimals)
 * @param {string} args.evmAddress the destination address, `0x` and 40 hex digits
 * @param {number} args.domain the Circle domain of the destination, for example 6 for Base Sepolia
 * @param {number} [args.releaseAt] a time in milliseconds. The default is now
 * @param {bigint} [args.fee] the fee of the passthrough transaction in USDCx base units
 * @param {bigint} [args.sponsorshipAmount] what the burn note pays to the faucet. The default is the burn price with
 *   the margin. A test gives a value, so it needs no network
 * @param {ReturnType<typeof loadArtifact>} [args.artifact]
 * @returns {Promise<{
 *   body: ReleaseBody,
 *   note: object, burn: object, sponsorship: object,
 *   total: bigint,
 *   send: (options?: { timeout?: number }) => Promise<{ txId: string }>
 * }>} `note`, `burn` and `sponsorship` are Notes. `total` is the amount that leaves the user account.
 *   `send` submits the private note and waits for its commit
 */
export async function makeBridgeOut({
  client,
  sdk,
  userId,
  amount,
  evmAddress,
  domain,
  releaseAt = Date.now(),
  fee = PASSTHROUGH_FEE,
  sponsorshipAmount,
  artifact = loadArtifact()
}) {
  const recipient = evmRecipient(evmAddress);
  if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('amount must be a positive bigint');

  const script = await compileNoteScript({ client });
  if (script.root().toHex() !== artifact.noteScriptRoot) throw new Error('The artifact has a different note script');

  const faucetId = sdk.AccountId.fromHex(artifact.usdcxFaucetId);
  const passthroughId = sdk.AccountId.fromHex(artifact.passthroughId);
  const usdcx = value => new sdk.FungibleAsset(faucetId, value);

  const paid = sponsorshipAmount ?? (await readBurnPrice({ sdk, faucetId })) * BURN_PRICE_MARGIN;
  const burn = sdk.Note.createXReserveBurnNote(passthroughId, faucetId, amount, domain, recipient);
  const sponsorship = sdk.Note.createFeeSponsorshipNote(passthroughId, faucetId, burn.id(), usdcx(paid));
  const attachments = burn.attachments().map(attachment => {
    const felts = attachment.toWords().flatMap(word => word.toFelts());
    return { commitment: sdk.Poseidon2.hashElements(felts), felts };
  });
  if (attachments.length !== 2) throw new Error('The burn note must have two attachments');

  const felt = value => new sdk.Felt(BigInt(value));
  const assetFelts = asset => [...asset.vaultKey().toFelts(), ...asset.intoWord().toFelts()];
  // The order is the storage layout of note.masm.
  const storage = [
    ...burn.recipient().digest().toFelts(),
    ...assetFelts(usdcx(fee)),
    ...attachments[0].commitment.toFelts(),
    ...attachments[1].commitment.toFelts(),
    passthroughId.suffix(),
    passthroughId.prefix(),
    felt(burn.metadata().tag().asU32()),
    felt(NOTE_TYPE_PUBLIC),
    felt(NETWORK_TARGET_SCHEME),
    felt(XRESERVE_BURN_SCHEME),
    felt(sponsorship.metadata().tag().asU32()),
    felt(0),
    ...sponsorship.recipient().digest().toFelts(),
    ...assetFelts(usdcx(paid))
  ];

  const total = amount + fee + paid;
  const note = new sdk.Note(
    new sdk.NoteAssets([usdcx(total)]),
    new sdk.NoteMetadata(userId, sdk.NoteType.Private, new sdk.NoteTag(randomTag())),
    new sdk.NoteRecipient(randomSerial(sdk), script, new sdk.NoteStorage(storage))
  );

  const body = {
    note: toHex(note),
    burn: toHex(burn),
    sponsorship: toHex(sponsorship),
    attachments: attachments.map(({ commitment, felts }) => ({
      commitment: commitment.toHex(),
      felts: felts.map(value => String(value.asInt()))
    })),
    releaseAt
  };

  const send = async ({ timeout = 60_000 } = {}) => {
    // The USDCx faucet runs a callback, so the execution needs a recent block.
    await client.sync();
    const request = new sdk.TransactionRequestBuilder().withOwnOutputNotes([note]).build();
    const { txId } = await client.transactions.submit(userId, request);
    await client.transactions.waitFor(txId.toHex(), { timeout });
    return { txId: txId.toHex() };
  };

  return {
    body,
    note,
    burn,
    sponsorship,
    total,
    send
  };
}

/** Reads the price that the USDCx faucet takes for one burn note. */
async function readBurnPrice({ sdk, faucetId }) {
  const rpc = new sdk.RpcClient(new sdk.Endpoint(RPC_URL));
  const root = sdk.NoteScript.burn().root();
  const requirement = new sdk.SlotAndKeys(FEE_SCHEDULE_SLOT, [root]);
  const proof = await rpc.getAccountProof(faucetId, sdk.AccountStorageRequirements.fromSlotAndKeysArray([requirement]));
  const word = value => (typeof value === 'string' ? sdk.Word.fromHex(value) : value);
  const entry = (proof.getStorageMapEntries(FEE_SCHEDULE_SLOT) ?? []).find(
    candidate => word(field(candidate, 'key')).toHex() === root.toHex()
  );
  if (!entry) throw new Error('The fee schedule of the faucet has no price for a burn note');
  const price = word(field(entry, 'value')).toFelts()[0].asInt();
  if (price <= 0n) throw new Error('The burn price of the faucet is zero');
  return price;
}

/** Circle uses a 32-byte recipient. An EVM address is in the last 20 bytes. */
function evmRecipient(evmAddress) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) throw new Error('evmAddress must be 0x and 40 hex digits');
  const recipient = new Uint8Array(32);
  recipient.set(Buffer.from(evmAddress.slice(2), 'hex'), 12);
  return recipient;
}

/** A tag with the shape of a normal private send: 14 random bits, then 18 zero bits. */
const randomTag = () => (crypto.randomInt(0, 16384) << 18) >>> 0;

/** Four uniform field elements. A value that is too large is discarded, because a modulo gives a bias. */
function randomSerial(sdk) {
  const felts = Array.from({ length: 4 }, () => {
    for (;;) {
      const value = crypto.randomBytes(8).readBigUInt64LE();
      if (value < FIELD_MODULUS) return value;
    }
  });
  return new sdk.Word(felts);
}
