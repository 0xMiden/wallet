// The operations with the Miden SDK. This file has only type imports, so a Node test can load it with the Node build of
// the SDK.
//
// No SDK error text leaves this file, because it can contain note IDs.
import type { Operations } from './releaser';
import type { CheckResult, NoteSight, ReleasePayload, ReleaseResult, SubmitPermit } from './types';
import type { VendoredSdk as Sdk } from '../vendor/sdk.mjs';

type Note = ReturnType<Sdk['Note']['deserialize']>;
type RpcClient = InstanceType<Sdk['RpcClient']>;
type InclusionProof = Awaited<ReturnType<RpcClient['getNotesById']>>[number]['inclusionProof'];

/** The fields of `contracts/passthrough.testnet.json`. */
export interface Artifact {
  readonly network: string;
  readonly rpcUrl: string;
  readonly proverUrl: string;
  readonly usdcxFaucetId: string;
  readonly passthroughId: string;
  readonly noteScriptRoot: string;
  readonly passthroughAccount: string;
}

/** The storage layout of `contracts/note.masm`: the position of the first felt of each item. */
const STORAGE = {
  burnRecipient: 0,
  fee: 4,
  attachments: [12, 16],
  target: 20,
  burnTag: 22,
  noteType: 23,
  schemes: 24,
  sponsorshipTag: 26,
  empty: 27,
  sponsorshipRecipient: 28,
  sponsorshipAsset: 32,
  length: 40
};

const NOTE_TYPE_PUBLIC = 1n;
/** The schemes of the network account target and of the xReserve burn data. */
const ATTACHMENT_SCHEMES: readonly bigint[] = [2n, 5n];
/** The action word of the note script: 0 makes the burn, 1 gives the money back to the user. */
const ACTION_RELEASE = [0n, 0n, 0n, 0n];

const PROVER_TIMEOUT_MS = 90_000n;

interface Notes {
  readonly note: Note;
  readonly burn: Note;
  readonly sponsorship: Note;
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function equal(left: readonly bigint[], right: readonly bigint[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** A trap leaves the WebAssembly instance in an unknown state. It must reach the Releaser, which drops the instance. */
function rethrowTrap(error: unknown): void {
  if (error instanceof WebAssembly.RuntimeError) throw error;
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readNotes(sdk: Sdk, payload: ReleasePayload): Notes {
  return {
    note: sdk.Note.deserialize(fromHex(payload.note)),
    burn: sdk.Note.deserialize(fromHex(payload.burn)),
    sponsorship: sdk.Note.deserialize(fromHex(payload.sponsorship))
  };
}

function felts(word: { toFelts(): { asInt(): bigint }[] }): bigint[] {
  return word.toFelts().map(felt => felt.asInt());
}

function storageOf(note: Note): bigint[] {
  return note
    .recipient()
    .storage()
    .items()
    .map(item => item.asInt());
}

/** The amount of the only asset of a note. Null when the note has another asset. */
function usdcxAmount(note: Note, faucetId: string): bigint | null {
  const assets = note.assets().assets();
  const [asset] = note.assets().fungibleAssets();
  if (assets.length !== 1 || asset === undefined || asset.faucetId().toString() !== faucetId) return null;
  return asset.amount();
}

function notesMatch(sdk: Sdk, artifact: Artifact, payload: ReleasePayload): boolean {
  const { note, burn, sponsorship } = readNotes(sdk, payload);
  // Refuse bytes after the end of a note.
  if (toHex(note.serialize()) !== payload.note) return false;
  if (toHex(burn.serialize()) !== payload.burn) return false;
  if (toHex(sponsorship.serialize()) !== payload.sponsorship) return false;

  const { usdcxFaucetId, passthroughId } = artifact;
  if (note.script().root().toHex() !== artifact.noteScriptRoot) return false;
  if (burn.script().root().toHex() !== sdk.NoteScript.burn().root().toHex()) return false;
  if (sponsorship.script().root().toHex() !== sdk.NoteScript.feeSponsorship().root().toHex()) return false;
  if (note.metadata().noteType() !== sdk.NoteType.Private) return false;
  for (const output of [burn, sponsorship]) {
    if (output.metadata().noteType() !== sdk.NoteType.Public) return false;
    if (output.metadata().sender().toString() !== passthroughId) return false;
  }

  const storage = storageOf(note);
  if (storage.length !== STORAGE.length) return false;
  const holds = (start: number, values: readonly bigint[]): boolean =>
    equal(storage.slice(start, start + values.length), values);

  const target = sdk.AccountId.fromHex(passthroughId);
  if (!holds(STORAGE.target, [target.suffix().asInt(), target.prefix().asInt()])) return false;
  if (!holds(STORAGE.noteType, [NOTE_TYPE_PUBLIC]) || !holds(STORAGE.empty, [0n])) return false;
  if (!holds(STORAGE.schemes, ATTACHMENT_SCHEMES)) return false;
  if (!holds(STORAGE.burnTag, [BigInt(burn.metadata().tag().asU32())])) return false;
  if (!holds(STORAGE.sponsorshipTag, [BigInt(sponsorship.metadata().tag().asU32())])) return false;
  if (!holds(STORAGE.burnRecipient, felts(burn.recipient().digest()))) return false;
  if (!holds(STORAGE.sponsorshipRecipient, felts(sponsorship.recipient().digest()))) return false;
  if (sponsorship.attachments().length !== 0) return false;
  if (!attachmentsMatch(sdk, burn, payload, holds)) return false;

  // The first word of the sponsorship storage is the ID of the note that it pays for.
  if (!equal(storageOf(sponsorship).slice(0, 4), felts(sdk.Word.fromHex(burn.id().toString())))) return false;

  const faucet = sdk.AccountId.fromHex(usdcxFaucetId);
  const assetFelts = (amount: bigint): bigint[] => {
    const asset = new sdk.FungibleAsset(faucet, amount);
    return [...felts(asset.vaultKey()), ...felts(asset.intoWord())];
  };
  const total = usdcxAmount(note, usdcxFaucetId);
  const burned = usdcxAmount(burn, usdcxFaucetId);
  const sponsored = usdcxAmount(sponsorship, usdcxFaucetId);
  if (total === null || burned === null || sponsored === null) return false;
  // Do not compare the sponsorship with the price of the faucet: the wallet can add a margin.
  const fee = total - burned - sponsored;
  if (burned <= 0n || sponsored <= 0n || fee <= 0n) return false;
  return holds(STORAGE.fee, assetFelts(fee)) && holds(STORAGE.sponsorshipAsset, assetFelts(sponsored));
}

/** The burn note, the note storage and `attachments` must all name the same two attachments. */
function attachmentsMatch(
  sdk: Sdk,
  burn: Note,
  payload: ReleasePayload,
  holds: (start: number, values: readonly bigint[]) => boolean
): boolean {
  const attached = burn.attachments().map(attachment => attachment.toWords().flatMap(felts));
  if (attached.length !== STORAGE.attachments.length) return false;
  return STORAGE.attachments.every((start, index) => {
    const given = payload.attachments[index];
    const values = attached[index];
    if (given === undefined || values === undefined || !equal(given.felts.map(BigInt), values)) return false;
    const commitment = sdk.Poseidon2.hashElements(new sdk.FeltArray(values.map(value => new sdk.Felt(value))));
    return commitment.toHex() === given.commitment && holds(start, felts(commitment));
  });
}

type NoteState =
  | { readonly kind: 'pending'; readonly tip: number; readonly proof: InclusionProof }
  | Exclude<CheckResult, { kind: 'pending' | 'unavailable' }>;

/** Read the notes from the network. An error of the network leaves this function as an exception. */
async function readNoteState(rpc: RpcClient, note: Note, burn: Note): Promise<NoteState> {
  // The proof of a release is the ID of our burn note. A stranger can make notes with the passthrough as the sender.
  const isCommitted = async (): Promise<boolean> => {
    const id = burn.id().toString();
    return (await rpc.getNotesById([burn.id()])).some(found => found.noteId.toString() === id);
  };
  // The tip comes first. If it is above the last block of a transaction, the reads below see that transaction.
  const tip = (await rpc.getBlockHeaderByNumber(null, false)).blockNum();
  if (await isCommitted()) return { kind: 'released' };
  const [found] = await rpc.getNotesById([note.id()]);
  if (found === undefined) return { kind: 'missing', tip };
  const proof = found.inclusionProof;
  const spentAt = await rpc.getNullifierCommitHeight(note.nullifier(), proof.location().blockNum());
  if (spentAt === undefined) return { kind: 'pending', tip, proof };
  // The network can commit our transaction between the reads.
  return (await isCommitted()) ? { kind: 'released' } : { kind: 'spent' };
}

/** The answer of the node when it does not have the account. A network error has a different text. */
const ACCOUNT_NOT_FOUND = /not found on the network/;
/** The VM fails also when the SDK cannot load an account during the execution. That is not a fault of the note. */
const LOAD_ERROR = /before_foreign_load|grpc request failed|rpc error|has been pruned/i;
/** The node read the transaction and refused it. */
const REFUSED = /invalid request parameters|client specified an invalid argument/i;
/** A new try corrects these: another transaction changed the account or spent the note, or the block is too old. */
const REFUSED_BY_STATE = /initial account commitment|does not match the current|nullifiers? already|expire/i;

/** True when the node refused the transaction itself, so a new try gives probably the same answer. */
export function isRefusal(text: string): boolean {
  return REFUSED.test(text) && !REFUSED_BY_STATE.test(text);
}

/** True when the node definitely does not have the account. */
export function isAccountMissing(text: string): boolean {
  return ACCOUNT_NOT_FOUND.test(text);
}

function isExecutionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'TRANSACTION_EXECUTION_FAILED' && !LOAD_ERROR.test(error.message);
}

export function makeOperations(artifact: Artifact, proverUrl: string): Operations<Sdk> {
  const connect = (sdk: Sdk): RpcClient => new sdk.RpcClient(new sdk.Endpoint(artifact.rpcUrl));

  /**
   * Load the passthrough account as the network has it. Its first transaction sets the nonce to 1, and then the node
   * refuses a transaction that starts from the artifact. Use the artifact only if the node does not have the account.
   */
  async function loadAccount(sdk: Sdk, client: Awaited<ReturnType<Sdk['MidenClient']['create']>>): Promise<void> {
    try {
      await client.accounts.import(artifact.passthroughId);
    } catch (error) {
      rethrowTrap(error);
      if (!isAccountMissing(textOf(error))) throw error;
      await client.accounts.insert({ account: sdk.Account.deserialize(fromHex(artifact.passthroughAccount)) });
    }
  }

  function makeRequest(sdk: Sdk, payload: ReleasePayload, { note, burn, sponsorship }: Notes, proof: InclusionProof) {
    const advice = new sdk.AdviceMap();
    for (const { commitment, felts: values } of payload.attachments) {
      advice.insert(sdk.Word.fromHex(commitment), new sdk.FeltArray(values.map(value => new sdk.Felt(BigInt(value)))));
    }
    // The account refuses a transaction script, so do not use `withExpirationDelta`.
    return new sdk.TransactionRequestBuilder()
      .withExplicitInputNote(sdk.InputNote.authenticated(note, proof), new sdk.Word(ACTION_RELEASE))
      .extendAdviceMap(advice)
      .withExpectedOutputRecipients(new sdk.NoteRecipientArray([burn.recipient(), sponsorship.recipient()]))
      .build();
  }

  async function run(sdk: Sdk, payload: ReleasePayload, permit: SubmitPermit): Promise<ReleaseResult> {
    const notes = readNotes(sdk, payload);
    const rpc = connect(sdk);
    const state = await readNoteState(rpc, notes.note, notes.burn);
    if (state.kind !== 'pending') return { kind: state.kind };

    const client = await sdk.MidenClient.create({
      rpcUrl: artifact.rpcUrl,
      storeName: crypto.randomUUID(),
      autoSync: false,
      useWorker: false
    });
    try {
      await client.sync();
      await loadAccount(sdk, client);
      const request = makeRequest(sdk, payload, notes, state.proof);
      // eslint-disable-next-line no-restricted-syntax -- The signing guard of the wallet does not apply: no key signs.
      const executed = await client.transactions
        .executeRequest(artifact.passthroughId, request)
        .catch((error: unknown) => {
          rethrowTrap(error);
          if (isExecutionFailure(error)) return null;
          throw error;
        });
      if (executed === null) return { kind: 'rejected' };
      const proved = await executed.prove({
        prover: sdk.TransactionProver.newRemoteProver(proverUrl, PROVER_TIMEOUT_MS)
      });
      const expirationBlock = proved.proof.expirationBlockNumber();
      // The prover can be slow. The next try then executes again, because a proof has a fixed last block.
      const tip = (await rpc.getBlockHeaderByNumber(null, false)).blockNum();
      if (tip >= expirationBlock || !(await permit(expirationBlock))) return { kind: 'unavailable' };
      try {
        await proved.submit();
        return { kind: 'submitted', expirationBlock };
      } catch (error) {
        rethrowTrap(error);
        return { kind: 'unknown', expirationBlock, refused: isRefusal(textOf(error)) };
      }
    } finally {
      await client[Symbol.asyncDispose]();
    }
  }

  return {
    validate: (sdk, payload) => {
      try {
        return notesMatch(sdk, artifact, payload);
      } catch (error) {
        rethrowTrap(error);
        return false;
      }
    },
    release: (sdk, payload, permit) =>
      run(sdk, payload, permit).catch((error: unknown): ReleaseResult => {
        rethrowTrap(error);
        return { kind: 'unavailable' };
      }),
    check: async (sdk, payload) => {
      try {
        const { note, burn } = readNotes(sdk, payload);
        const state = await readNoteState(connect(sdk), note, burn);
        return state.kind === 'pending' ? { kind: 'pending', tip: state.tip } : state;
      } catch (error) {
        rethrowTrap(error);
        return { kind: 'unavailable' };
      }
    },
    look: async (sdk, payload): Promise<NoteSight> => {
      try {
        const note = sdk.Note.deserialize(fromHex(payload.note));
        const found = await connect(sdk).getNotesById([note.id()]);
        return found.length > 0 ? 'present' : 'missing';
      } catch (error) {
        rethrowTrap(error);
        return 'unavailable';
      }
    }
  };
}
