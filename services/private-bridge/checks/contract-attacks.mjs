// Runs attacks against the passthrough contract. It executes transactions and submits nothing. It needs no money.
// Usage: node checks/contract-attacks.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { artifact, sdk } from './lib/chain.mjs';
import { BASE_SEPOLIA_DOMAIN } from './lib/test-user.mjs';
import { AUTH_ERROR, NOTE_ERROR, vmErrorReason } from './lib/vm-error.mjs';
import { makeBridgeOut, PASSTHROUGH_FEE } from '../contracts/bridge-out.mjs';
import { authSourceWith, buildContracts, buildPassthrough, emitLibrary } from '../contracts/contracts.mjs';
import { makeEpochBridgeOut, REFUND_FEE } from '../contracts/epoch-bridge-out.mjs';
import { loadPassthrough } from '../contracts/passthrough.mjs';
import {
  epochReleaseRequest,
  readNotes,
  refundRequest,
  releaseRequest,
  takeBackRequest
} from '../contracts/release-request.mjs';

const { FOREIGN_NOTE, NO_INPUT_NOTE, NOT_COLLATERAL, STATE_CHANGED, TX_SCRIPT } = AUTH_ERROR;
const { BAD_PREIMAGE, SEALED, WRONG_TARGET } = NOTE_ERROR;

// The base fee can go up while the note waits.
const MIN_FEE_MARGIN = 10;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'private-bridge-check-'));
const client = await sdk.MidenClient.create({
  rpcUrl: artifact.rpcUrl,
  storeName: path.join(directory, 'check.db'),
  proverUrl: 'local',
  autoSync: false
});
await client.sync();

const { passthrough } = await buildContracts({ client, sdk });
if (Buffer.from(passthrough.serialize()).toString('hex') !== artifact.passthroughAccount) {
  throw new Error('The artifact is old. Run `npm run build:artifact`');
}
// The checks start from the account state on the network. That is the state in real use.
const { passthroughId, deployed } = await loadPassthrough({ client, sdk, artifact });
const nonceOf = header => String(header.nonce().asInt());
console.log(deployed ? 'the account is from the network' : 'the network does not have the account yet');
const userId = (await client.accounts.create({ storage: sdk.StorageMode.Private })).id();
const strangerId = (await client.accounts.create({ storage: sdk.StorageMode.Private })).id();
const weakId = await insertAccountWithoutNewRules();

const make = overrides =>
  makeBridgeOut({
    client,
    sdk,
    userId,
    amount: 6_000_000n,
    evmAddress: `0x${crypto.randomBytes(20).toString('hex')}`,
    domain: BASE_SEPOLIA_DOMAIN,
    ...overrides
  });
const usdcx = value => new sdk.FungibleAsset(sdk.AccountId.fromHex(artifact.usdcxFaucetId), value);

const { body, note } = await make();
// The notes are not on the network. The kernel lets an unauthenticated note through at this point.
const inputNote = sdk.InputNote.unauthenticated(note);
const release = (used = body) => releaseRequest({ sdk, body: used, inputNote });
const foreign = foreignNote =>
  new sdk.TransactionRequestBuilder().withExplicitInputNote(sdk.InputNote.unauthenticated(foreignNote));

let failures = 0;

/** @param {string | null} expected the necessary error text, or null if the transaction must execute */
async function check(name, accountId, builder, expected, verify = () => true) {
  let outcome = 'executed';
  let good = false;
  try {
    const { result } = await client.transactions.executeRequest(accountId, builder.build());
    good = expected === null && verify(result.executedTransaction());
  } catch (error) {
    outcome = vmErrorReason(error);
    good = expected !== null && outcome.includes(expected);
  }
  if (!good) failures += 1;
  console.log(good ? 'ok  ' : 'FAIL', name, '->', outcome.slice(0, 1200));
}

// --- Honest use ---
await check('honest release', passthroughId, release(), null, checkHonestRelease);
await check('the user takes the money back', userId, takeBackRequest({ sdk, inputNote }), null);

// --- The Epoch route. Only this check runs it with the callback of USDCx, which the mock chain does not have ---
const epoch = await makeEpochBridgeOut({
  client,
  sdk,
  userId,
  asset: usdcx(6_000_000n),
  // Each account ID can be the allocator here.
  allocatorId: strangerId,
  bindingFelts: [1n, 2n, 3n, 4n, 5n],
  // A block in the past, so the refund is possible now.
  reclaimHeight: 1
});
const epochInput = sdk.InputNote.unauthenticated(epoch.note);
await check(
  'Epoch release',
  passthroughId,
  epochReleaseRequest({ sdk, body: epoch.body, inputNote: epochInput }),
  null,
  transaction => hasOutputs(transaction, [epoch.collateral, epoch.refundNote], PASSTHROUGH_FEE)
);
await check('the user takes the Epoch money back', userId, takeBackRequest({ sdk, inputNote: epochInput }), null);
await check(
  'Epoch refund',
  passthroughId,
  refundRequest({
    sdk,
    collateral: sdk.InputNote.unauthenticated(epoch.collateral),
    refundNote: sdk.InputNote.unauthenticated(epoch.refundNote)
  }),
  null,
  transaction => hasOutputs(transaction, [epoch.returnNote], REFUND_FEE)
);

// --- Our note, used in a wrong way ---
await check('a stranger releases to their account', strangerId, release(), WRONG_TARGET);
await check('a stranger takes the money back', strangerId, takeBackRequest({ sdk, inputNote }), WRONG_TARGET);
await check('the passthrough takes the money back', passthroughId, takeBackRequest({ sdk, inputNote }), WRONG_TARGET);

const changed = structuredClone(body);
changed.attachments[1].felts[9] = String(BigInt(changed.attachments[1].felts[9]) ^ 1n);
await check('the relay changes the Ethereum address', passthroughId, release(changed), BAD_PREIMAGE);

const ownNote = (await make({ userId: passthroughId })).note;
await check(
  'the passthrough takes back a bridge-out note that names it as the sender',
  passthroughId,
  takeBackRequest({ sdk, inputNote: sdk.InputNote.unauthenticated(ownNote) }),
  STATE_CHANGED
);

// --- Other notes ---
const p2id = sdk.Note.createP2IDNote(
  strangerId,
  passthroughId,
  new sdk.NoteAssets([usdcx(1_000_000n)]),
  sdk.NoteType.Public,
  new sdk.NoteAttachment()
);
const b2agg = sdk.Note.createB2AggNote(
  passthroughId,
  sdk.AccountId.fromHex(artifact.usdcxFaucetId),
  new sdk.NoteAssets([usdcx(1_000_000n)]),
  0,
  sdk.EthAddress.fromHex(`0x${'11'.repeat(20)}`)
);
const forwarding = await makeForwardingNote();
await check('a P2ID note', passthroughId, foreign(p2id), FOREIGN_NOTE);
await check('a B2AGG note that names the passthrough as the sender', passthroughId, foreign(b2agg), FOREIGN_NOTE);
await check('a note that makes an output note', passthroughId, foreign(forwarding), FOREIGN_NOTE);
await check('  the same note without the new rules', weakId, foreign(forwarding), null);

const second = sdk.InputNote.unauthenticated(forwarding);
await check('our note, then a foreign note', passthroughId, release().withExplicitInputNote(second), NOT_COLLATERAL);
await check(
  'a foreign note, then our note',
  passthroughId,
  releaseRequest({ sdk, body, inputNote, builder: foreign(forwarding) }),
  NOT_COLLATERAL
);

// --- Transaction scripts ---
const emptyScript = await client.compile.txScript({ code: '@transaction_script\npub proc main\n    nop\nend' });
const noteScript = await client.compile.txScript({
  code: `
use miden::standards::wallets::basic as wallet
@transaction_script
pub proc main
    padw padw push.0.0 push.1.2.3.4 push.0 push.0
    call.wallet::create_note
    dropw dropw dropw dropw
end`
});
const attachmentScript = await client.compile.txScript({
  libraries: [emitLibrary()],
  code: `
use bread::passthrough::emit
@transaction_script
pub proc main
    repeat.10 push.0 end
    push.0 push.${body.attachments[1].commitment} push.9
    call.emit::add_note_attachment
    exec.::miden::core::sys::truncate_stack
end`
});
await check(
  'no input note',
  passthroughId,
  new sdk.TransactionRequestBuilder().withCustomScript(emptyScript),
  NO_INPUT_NOTE
);
await check('our note with an empty script', passthroughId, release().withCustomScript(emptyScript), TX_SCRIPT);
await check('our note with an expiration delta', passthroughId, release().withExpirationDelta(100), TX_SCRIPT);
await check(
  'our note with a script that makes a note',
  passthroughId,
  release().withCustomScript(noteScript),
  TX_SCRIPT
);
const weak = await make({ artifact: { ...artifact, passthroughId: weakId.toString() } });
const weakRelease = releaseRequest({ sdk, body: weak.body, inputNote: sdk.InputNote.unauthenticated(weak.note) });
await check('  the same script without the new rules', weakId, weakRelease.withCustomScript(noteScript), null);
await check(
  'our note with a script that adds data',
  passthroughId,
  release().withCustomScript(attachmentScript),
  SEALED
);

await client.terminate?.();
fs.rmSync(directory, { recursive: true, force: true });
console.log(failures === 0 ? 'All checks passed' : `${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);

function checkHonestRelease(transaction) {
  const { burn, sponsorship } = readNotes({ sdk, body });
  return hasOutputs(transaction, [burn, sponsorship], PASSTHROUGH_FEE);
}

/** The transaction must make the given notes and one fee note, and `fee` must have the margin. */
function hasOutputs(transaction, notes, fee) {
  const ids = transaction
    .outputNotes()
    .notes()
    .map(output => output.id().toString());
  // The kernel formula: the base fee times the number of bits of the cycle count.
  const { totalCycles } = transaction.measurements();
  const needed = transaction.blockHeader().verificationBaseFee() * totalCycles.toString(2).length;
  console.log(
    '     nonce',
    nonceOf(transaction.initialAccountHeader()),
    '->',
    nonceOf(transaction.finalAccountHeader())
  );
  console.log('     cycles', totalCycles, '| needed fee', needed, '| paid fee', fee);
  return (
    ids.length === notes.length + 1 &&
    notes.every(expected => ids.includes(expected.id().toString())) &&
    transaction.feeNote()?.assets()?.fungibleAssets()[0]?.amount() === fee &&
    fee >= BigInt(needed * MIN_FEE_MARGIN)
  );
}

/** A note that moves its money to a new note. The new note has the active account as the sender. */
async function makeForwardingNote() {
  const script = await client.compile.noteScript({
    code: `
use miden::protocol::active_note
use miden::protocol::asset
use miden::protocol::output_note
use miden::standards::wallets::basic as wallet
@note_script
pub proc main(args: word)
    dropw
    padw padw push.0.0 push.1.2.3.4 push.0 push.0
    call.wallet::create_note
    movdn.15 dropw dropw dropw drop drop drop
    push.0 exec.active_note::remove_all_assets drop
    push.0 exec.asset::load
    exec.output_note::add_asset
end`
  });
  return new sdk.Note(
    new sdk.NoteAssets([usdcx(1_000_000n)]),
    new sdk.NoteMetadata(strangerId, sdk.NoteType.Public, new sdk.NoteTag(0)),
    new sdk.NoteRecipient(new sdk.Word([1n, 2n, 3n, 4n]), script, new sdk.NoteStorage([]))
  );
}

/** The passthrough without the two new rules. It shows that the attack works without them. */
async function insertAccountWithoutNewRules() {
  const authSource = authSourceWith({})
    .replace('    exec.assert_permitted_notes\n', '')
    .replace(/ {4}exec\.tx::get_tx_script_root .*\n/, '');
  const account = await buildPassthrough({ client, sdk, authSource, seed: new Uint8Array(32).fill(7) });
  await client.accounts.insert({ account });
  return account.id();
}
