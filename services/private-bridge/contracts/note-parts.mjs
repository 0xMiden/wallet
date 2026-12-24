// The parts that the builders of the two bridge-out notes share.
import crypto from 'node:crypto';

const FIELD_MODULUS = 0xffffffff00000001n;

/** The fee of a passthrough transaction, in USDCx base units. See the check of the fee margin. */
export const PASSTHROUGH_FEE = 10_000n;

export const toHex = object => Buffer.from(object.serialize()).toString('hex');

/** An asset in the layout of the note storage: the ID, then the value. */
export const assetFelts = asset => [...asset.vaultKey().toFelts(), ...asset.intoWord().toFelts()];

/** The preimages of the attachments of a note. The passthrough transaction needs them. */
export const attachmentPreimages = ({ sdk, note }) =>
  note.attachments().map(attachment => {
    const felts = attachment.toWords().flatMap(word => word.toFelts());
    return { commitment: sdk.Poseidon2.hashElements(felts), felts };
  });

/** The preimages in the shape of the release body. */
export const attachmentsBody = attachments =>
  attachments.map(({ commitment, felts }) => ({
    commitment: commitment.toHex(),
    felts: felts.map(value => String(value.asInt()))
  }));

/** A tag with the shape of a normal private send: 14 random bits, then 18 zero bits. */
export const randomTag = () => (crypto.randomInt(0, 16384) << 18) >>> 0;

/** Four uniform field elements. A value that is too large is discarded, because a modulo gives a bias. */
export function randomWord(sdk) {
  const felts = Array.from({ length: 4 }, () => {
    for (;;) {
      const value = crypto.randomBytes(8).readBigUInt64LE();
      if (value < FIELD_MODULUS) return value;
    }
  });
  return new sdk.Word(felts);
}

/** Submits the private note from the user account and waits for its commit. */
export async function sendNote({ client, sdk, userId, note, timeout = 60_000 }) {
  // The USDCx faucet runs a callback, so the execution needs a recent block.
  await client.sync();
  const request = new sdk.TransactionRequestBuilder().withOwnOutputNotes([note]).build();
  const { txId } = await client.transactions.submit(userId, request);
  await client.transactions.waitFor(txId.toHex(), { timeout });
  return { txId: txId.toHex() };
}
