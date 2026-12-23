// Makes the transaction requests that consume the private note of a release body.

const ACTION_RELEASE = 0n;
const ACTION_TAKE_BACK = 1n;

const note = (sdk, hex) => sdk.Note.deserialize(new Uint8Array(Buffer.from(hex, 'hex')));
const field = (object, name) => (typeof object[name] === 'function' ? object[name]() : object[name]);

/** Reads the three notes of a release body. */
export const readNotes = ({ sdk, body }) => ({
  note: note(sdk, body.note),
  burn: note(sdk, body.burn),
  sponsorship: note(sdk, body.sponsorship)
});

/**
 * Reads the inclusion proof from the network.
 * @returns {Promise<object | null>} an InputNote, or null if the network did not commit the note
 */
export async function committedInputNote({ sdk, rpcUrl, body }) {
  const rpc = new sdk.RpcClient(new sdk.Endpoint(rpcUrl));
  const { note: privateNote } = readNotes({ sdk, body });
  const [fetched] = await rpc.getNotesById([privateNote.id()]);
  return fetched ? sdk.InputNote.authenticated(privateNote, field(fetched, 'inclusionProof')) : null;
}

/**
 * The request builder of the passthrough account. The account refuses a transaction script, so do not use
 * `withExpirationDelta` or `withCustomScript`: each of them adds a script.
 *
 * @param {{ sdk: object, body: import('./bridge-out.mjs').ReleaseBody, inputNote: object, builder?: object }} args
 */
export function releaseRequest({ sdk, body, inputNote, builder = new sdk.TransactionRequestBuilder() }) {
  const { burn, sponsorship } = readNotes({ sdk, body });
  const advice = new sdk.AdviceMap();
  for (const { commitment, felts } of body.attachments) {
    advice.insert(
      sdk.Word.fromHex(commitment),
      felts.map(value => new sdk.Felt(BigInt(value)))
    );
  }
  return builder
    .withExplicitInputNote(inputNote, new sdk.Word([ACTION_RELEASE, 0n, 0n, 0n]))
    .extendAdviceMap(advice)
    .withExpectedOutputRecipients([burn.recipient(), sponsorship.recipient()]);
}

/** The request builder of the user account: it takes the money back. */
export const takeBackRequest = ({ sdk, inputNote }) =>
  new sdk.TransactionRequestBuilder().withExplicitInputNote(inputNote, new sdk.Word([ACTION_TAKE_BACK, 0n, 0n, 0n]));
