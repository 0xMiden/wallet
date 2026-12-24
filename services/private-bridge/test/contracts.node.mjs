// The permitted flows of the passthrough account and the attacks against it, on the mock chain of the Miden SDK. It uses
// no network, submits nothing and makes no proof. Run it with `node --test`.
import * as sdk from '@miden-sdk/miden-sdk';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { AUTH_ERROR, NOTE_ERROR, vmErrorReason } from '../checks/lib/vm-error.mjs';
import { loadArtifact, makeBridgeOut, PASSTHROUGH_FEE } from '../contracts/bridge-out.mjs';
import { authSourceWith, buildPassthrough, emitLibrary, stepsLibrary } from '../contracts/contracts.mjs';
import { makeEpochBridgeOut, makeRefundNote, readRefundTerms, REFUND_FEE } from '../contracts/epoch-bridge-out.mjs';
import { epochReleaseRequest, refundRequest, releaseRequest, takeBackRequest } from '../contracts/release-request.mjs';

const RECLAIM_HEIGHT = 3;
const AMOUNT = 6_000_000n;
const SPONSORSHIP = 119n;
const BINDING_FELTS = [11n, 22n, 33n, 44n, 55n];

const client = await sdk.MidenClient.createMock();
after(() => client.terminate?.());

const newFaucet = async symbol =>
  (
    await client.accounts.create({
      type: sdk.FaucetType.FungibleFaucet,
      name: symbol,
      symbol,
      decimals: 6,
      maxSupply: 1_000_000_000_000n
    })
  ).id();
const newWallet = async () => (await client.accounts.create({ storage: sdk.StorageMode.Private })).id();

// The mock chain does not have the USDCx faucet, and USDCx has a callback. This faucet has none.
const usdcFaucet = await newFaucet('USDC');
const ethFaucet = await newFaucet('ETH');
const artifact = { ...loadArtifact(), usdcxFaucetId: usdcFaucet.toString() };
const passthrough = sdk.Account.deserialize(new Uint8Array(Buffer.from(artifact.passthroughAccount, 'hex')));
const passthroughId = passthrough.id();
await client.accounts.insert({ account: passthrough });

const userId = await newWallet();
const strangerId = await newWallet();
const allocatorId = await newWallet();

const usdc = amount => new sdk.FungibleAsset(usdcFaucet, amount);
const eth = amount => new sdk.FungibleAsset(ethFaucet, amount);

const makeEpoch = overrides =>
  makeEpochBridgeOut({
    client,
    sdk,
    userId,
    asset: usdc(AMOUNT),
    allocatorId,
    bindingFelts: BINDING_FELTS,
    reclaimHeight: RECLAIM_HEIGHT,
    artifact,
    ...overrides
  });
const circle = await makeBridgeOut({
  client,
  sdk,
  userId,
  amount: AMOUNT,
  evmAddress: `0x${'11'.repeat(20)}`,
  domain: 6,
  sponsorshipAmount: SPONSORSHIP,
  artifact
});
const epoch = await makeEpoch();
const epochEth = await makeEpoch({ asset: eth(AMOUNT) });

/** The kernel lets a note through that is not on the network. */
const input = note => sdk.InputNote.unauthenticated(note);
const circleRelease = (body = circle.body) => releaseRequest({ sdk, body, inputNote: input(circle.note) });
const epochRelease = (made = epoch, body = made.body, builder = undefined) =>
  epochReleaseRequest({ sdk, body, inputNote: input(made.note), builder });
const takeBack = note => takeBackRequest({ sdk, inputNote: input(note) });
const refund = (made = epoch, refundNote = made.refundNote) =>
  refundRequest({ sdk, collateral: input(made.collateral), refundNote: input(refundNote) });
const consume = (...notes) =>
  notes.reduce((builder, note) => builder.withExplicitInputNote(input(note)), new sdk.TransactionRequestBuilder());

const execute = async (accountId, builder, using = client) =>
  (await using.transactions.executeRequest(accountId, builder.build())).result.executedTransaction();

/** The transaction must fail, and with this reason. */
async function refuses(accountId, builder, reason) {
  let outcome = 'the transaction executed';
  try {
    await execute(accountId, builder);
  } catch (error) {
    outcome = vmErrorReason(error);
  }
  assert.ok(outcome.includes(reason), `expected "${reason}", got "${outcome.slice(0, 500)}"`);
}

const idOf = note => note.id().toString();
const hex = object => Buffer.from(object.serialize()).toString('hex');
const amounts = assets => assets.fungibleAssets().map(asset => [asset.faucetId().toString(), asset.amount()]);

/** The output notes must be the given notes and one fee note, and the account must stay empty. */
function assertOutputs(transaction, notes, fee) {
  const feeNote = transaction.feeNote();
  const ids = transaction.outputNotes().notes().map(idOf);
  assert.deepEqual(ids.sort(), [...notes.map(idOf), idOf(feeNote)].sort());
  assert.deepEqual(amounts(feeNote.assets()), [[artifact.usdcxFaucetId, fee]]);
  const empty = passthrough.vault().root().toHex();
  assert.equal(transaction.finalAccountHeader().vaultCommitment().toHex(), empty);
}

async function reachReclaimHeight(using = client) {
  await using.sync();
  while ((await using.getSyncHeight()) < RECLAIM_HEIGHT) {
    await using.proveBlock();
    await using.sync();
  }
}

/** A refund note that somebody makes after the release. */
const refundNoteOf = overrides =>
  makeRefundNote({ client, sdk, senderId: userId, userId, refundFee: REFUND_FEE, artifact, ...overrides });

/** A P2IDE note that this account sent and can take back now. */
const collateralOf = accountId =>
  sdk.Note.createP2IDENote(
    accountId,
    allocatorId,
    new sdk.NoteAssets([usdc(AMOUNT)]),
    RECLAIM_HEIGHT,
    null,
    sdk.NoteType.Public,
    new sdk.NoteAttachment()
  );

/** An account with a changed auth component. */
async function insertAccount({ authSource, seed }) {
  const account = await buildPassthrough({ client, sdk, authSource, seed: new Uint8Array(32).fill(seed) });
  await client.accounts.insert({ account });
  return account;
}

/** A note with a script that the account does not accept. */
async function foreignNote({ code, senderId = strangerId, serial = new sdk.Word([1n, 2n, 3n, 4n]), libraries = [] }) {
  const script = await client.compile.noteScript({ code, libraries });
  return new sdk.Note(
    new sdk.NoteAssets([usdc(PASSTHROUGH_FEE)]),
    new sdk.NoteMetadata(senderId, sdk.NoteType.Public, new sdk.NoteTag(0)),
    new sdk.NoteRecipient(serial, script, new sdk.NoteStorage([]))
  );
}

/** Takes the collateral from the vault of the account and gives it to a new note of a thief. */
const THIEF_CODE = `
use miden::protocol::asset
use miden::protocol::input_note
use bread::passthrough::steps
use miden::standards::wallets::basic as wallet
@note_script
pub proc main(args: word)
    dropw
    push.6.6.6.6 push.0 push.0 exec.steps::make_note
    dup exec.steps::move_other_assets
    push.0 push.0 exec.input_note::get_initial_assets drop
    padw push.0.0.0 movup.7 push.0 exec.asset::load
    call.wallet::move_asset_to_note
    dropw dropw dropw dropw
end`;

// The tests before the reclaim height come first, because the mock chain only goes up.

test('a Circle release makes the burn, its sponsorship and the fee note', async () => {
  assertOutputs(await execute(passthroughId, circleRelease()), [circle.burn, circle.sponsorship], PASSTHROUGH_FEE);
});

test('the sender takes back a Circle note, and nobody else can', async () => {
  await execute(userId, takeBack(circle.note));
  await refuses(strangerId, takeBack(circle.note), NOTE_ERROR.WRONG_TARGET);
  await refuses(passthroughId, takeBack(circle.note), NOTE_ERROR.WRONG_TARGET);
  await refuses(strangerId, circleRelease(), NOTE_ERROR.WRONG_TARGET);
});

for (const [name, made] of [
  ['USDC', epoch],
  ['ETH', epochEth]
]) {
  test(`an Epoch release of ${name} makes the collateral, the refund note and the fee note`, async () => {
    const transaction = await execute(passthroughId, epochRelease(made));
    assertOutputs(transaction, [made.collateral, made.refundNote], PASSTHROUGH_FEE);
    const byId = new Map(
      transaction
        .outputNotes()
        .notes()
        .map(output => [idOf(output), output])
    );
    // The full note: assets, metadata, recipient and attachment.
    assert.equal(hex(byId.get(idOf(made.collateral)).intoFull()), hex(made.collateral));
    assert.equal(byId.get(idOf(made.refundNote)).metadata().noteType(), sdk.NoteType.Private);
  });

  test(`the sender takes back an Epoch note of ${name}, and nobody else can`, async () => {
    await execute(userId, takeBack(made.note));
    await refuses(strangerId, takeBack(made.note), NOTE_ERROR.WRONG_TARGET);
    await refuses(passthroughId, takeBack(made.note), NOTE_ERROR.WRONG_TARGET);
    await refuses(strangerId, epochRelease(made), NOTE_ERROR.WRONG_TARGET);
  });
}

test('the collateral is the note that the Epoch route of the wallet makes', () => {
  const direct = sdk.Note.createP2IDENote(
    passthroughId,
    allocatorId,
    new sdk.NoteAssets([usdc(AMOUNT)]),
    RECLAIM_HEIGHT,
    null,
    sdk.NoteType.Public,
    new sdk.NoteAttachment(BINDING_FELTS)
  );
  // Only the serial number is different.
  const recipient = new sdk.NoteRecipient(
    epoch.collateral.recipient().serialNum(),
    direct.script(),
    direct.recipient().storage()
  );
  const same = sdk.Note.withAttachments(direct.assets(), direct.metadata(), recipient, direct.attachments());
  assert.equal(hex(same), hex(epoch.collateral));
});

test('a runner cannot change the collateral: the attachment', async () => {
  const body = structuredClone(epoch.body);
  body.attachments[0].felts[0] = String(BigInt(body.attachments[0].felts[0]) ^ 1n);
  await refuses(passthroughId, epochRelease(epoch, body), NOTE_ERROR.BAD_PREIMAGE);
});

test('a runner cannot change the collateral: each other value is in the storage, which the note ID fixes', () => {
  const items = epoch.note.recipient().storage().items();
  assert.equal(items.length, 33);
  for (let index = 0; index < items.length; index += 1) {
    const changed = items.map((item, at) => (at === index ? new sdk.Felt(item.asInt() ^ 1n) : item));
    const recipient = new sdk.NoteRecipient(
      epoch.note.recipient().serialNum(),
      epoch.note.script(),
      new sdk.NoteStorage(changed)
    );
    const note = new sdk.Note(epoch.note.assets(), epoch.note.metadata(), recipient);
    assert.notEqual(idOf(note), idOf(epoch.note), `item ${index}`);
    assert.notEqual(note.nullifier().toHex(), epoch.note.nullifier().toHex(), `item ${index}`);
  }
});

test('a runner cannot change the collateral: other note arguments', async () => {
  for (const args of [
    [2n, 0n, 0n, 0n],
    [0n, 1n, 0n, 0n],
    [0n, 0n, 0n, 1n]
  ]) {
    const builder = new sdk.TransactionRequestBuilder().withExplicitInputNote(input(epoch.note), new sdk.Word(args));
    await refuses(passthroughId, builder, NOTE_ERROR.ARGS);
  }
});

test('the account refuses a transaction script', async () => {
  const empty = await client.compile.txScript({ code: '@transaction_script\npub proc main\n    nop\nend' });
  const scripted = new sdk.TransactionRequestBuilder().withCustomScript(empty);
  await refuses(passthroughId, scripted, AUTH_ERROR.NO_INPUT_NOTE);
  await refuses(passthroughId, circleRelease().withCustomScript(empty), AUTH_ERROR.TX_SCRIPT);
  await refuses(passthroughId, epochRelease().withCustomScript(empty), AUTH_ERROR.TX_SCRIPT);
  await refuses(passthroughId, epochRelease().withExpirationDelta(100), AUTH_ERROR.TX_SCRIPT);

  // The collateral is sealed, so a script cannot add an attachment to it.
  const attach = await client.compile.txScript({
    libraries: [emitLibrary()],
    code: `
use bread::passthrough::emit
@transaction_script
pub proc main
    repeat.10 push.0 end
    push.0 push.${epoch.body.attachments[0].commitment} push.9
    call.emit::add_note_attachment
    exec.::miden::core::sys::truncate_stack
end`
  });
  await refuses(passthroughId, epochRelease().withCustomScript(attach), NOTE_ERROR.SEALED);
});

test('the account refuses to keep money', async () => {
  // This note names the account as the sender, so the take-back moves the money to the vault.
  const own = await makeEpoch({ userId: passthroughId });
  await refuses(passthroughId, takeBack(own.note), AUTH_ERROR.STATE_CHANGED);
});

test('the account refuses two releases in one transaction', async () => {
  const other = await makeEpoch();
  // Two notes are only permitted as a refund, so the reason is that the first one is not a P2IDE note.
  const recipients = [epoch.collateral, other.collateral, circle.burn, circle.sponsorship].map(note =>
    note.recipient()
  );
  for (const first of [epochRelease(), circleRelease()]) {
    const both = epochRelease(other, other.body, first).withExpectedOutputRecipients(recipients);
    await refuses(passthroughId, both, AUTH_ERROR.NOT_COLLATERAL);
  }
});

test('no refund before the reclaim height', async () => {
  assert.ok((await client.getSyncHeight()) < RECLAIM_HEIGHT);
  await refuses(passthroughId, refund(), NOTE_ERROR.TOO_EARLY);
  await refuses(passthroughId, refund(epochEth), NOTE_ERROR.TOO_EARLY);
});

for (const [name, made] of [
  ['USDC', epoch],
  ['ETH', epochEth]
]) {
  test(`a refund of ${name} gives all of the collateral to the private note of the user`, async () => {
    await reachReclaimHeight();
    const transaction = await execute(passthroughId, refund(made));
    assertOutputs(transaction, [made.returnNote], REFUND_FEE);
    const [output] = transaction
      .outputNotes()
      .notes()
      .filter(note => idOf(note) === idOf(made.returnNote));
    assert.equal(output.metadata().noteType(), sdk.NoteType.Private);

    await execute(userId, consume(made.returnNote));
    await refuses(strangerId, consume(made.returnNote), NOTE_ERROR.WRONG_TARGET);
  });
}

test('a refund with other terms than the user fixed', async () => {
  await reachReclaimHeight();
  const terms = readRefundTerms(epoch.refundNote);
  assert.equal(terms.length, 9);
  // A thief changes the recipient, the random items or the tag. The thief owns the refund note and pays the fee.
  for (let index = 0; index < terms.length; index += 1) {
    const wrong = terms.map((term, at) => (at === index ? new sdk.Felt(term.asInt() ^ 1n) : term));
    const refundNote = await refundNoteOf({ terms: wrong, userId: strangerId });
    await refuses(passthroughId, refund(epoch, refundNote), NOTE_ERROR.TERMS);
  }
  // The refund note of another bridge-out.
  await refuses(passthroughId, refund(epoch, epochEth.refundNote), NOTE_ERROR.TERMS);
});

test('the fee of a refund never comes from the collateral', async () => {
  await reachReclaimHeight();
  for (const refundFee of [1n, REFUND_FEE * 100n]) {
    // Also a way out when the first refund note has too little money for the fee, or is lost.
    const refundNote = await refundNoteOf({ terms: readRefundTerms(epoch.refundNote), refundFee });
    assertOutputs(await execute(passthroughId, refund(epoch, refundNote)), [epoch.returnNote], refundFee);
  }
});

test('a refund of a note that the account did not send', async () => {
  await reachReclaimHeight();
  const metadata = new sdk.NoteMetadata(strangerId, sdk.NoteType.Public, epoch.collateral.metadata().tag());
  const collateral = new sdk.Note(epoch.collateral.assets(), metadata, epoch.collateral.recipient());
  await refuses(passthroughId, refund({ ...epoch, collateral }), NOTE_ERROR.SENDER);
});

test('only the account can take the collateral back', async () => {
  await reachReclaimHeight();
  await refuses(userId, consume(epoch.collateral), NOTE_ERROR.NOT_RECLAIMER);
  await refuses(strangerId, consume(epoch.collateral, epoch.refundNote), NOTE_ERROR.NOT_RECLAIMER);
});

test('one transaction cannot hold more than one refund, or a refund and a release', async () => {
  await reachReclaimHeight();
  const other = await makeEpoch();
  // The scripts of these notes run without an error, so the account itself must refuse them.
  await refuses(passthroughId, consume(epoch.collateral, other.collateral), AUTH_ERROR.NOT_REFUND);
  await refuses(passthroughId, consume(epoch.collateral, epoch.refundNote, other.collateral), AUTH_ERROR.NUM_NOTES);
  await refuses(passthroughId, epochRelease(other, other.body, consume(epoch.collateral)), AUTH_ERROR.NOT_REFUND);
  await refuses(passthroughId, epochRelease(other, other.body, refund()), AUTH_ERROR.NUM_NOTES);
  // The second refund note looks at the first collateral note.
  await refuses(
    passthroughId,
    consume(epoch.collateral, epoch.refundNote, other.collateral, other.refundNote),
    NOTE_ERROR.TERMS
  );
  // A wrong order: the refund note looks at itself.
  await refuses(passthroughId, consume(epoch.refundNote, epoch.collateral), NOTE_ERROR.TERMS);
});

test('the collateral or the refund note alone', async () => {
  await reachReclaimHeight();
  await refuses(passthroughId, consume(epoch.collateral), AUTH_ERROR.FOREIGN_NOTE);
  await refuses(passthroughId, consume(epoch.refundNote), NOTE_ERROR.TERMS);
});

test('the account refuses a transaction script in a refund', async () => {
  await reachReclaimHeight();
  const empty = await client.compile.txScript({ code: '@transaction_script\npub proc main\n    nop\nend' });
  await refuses(passthroughId, refund().withCustomScript(empty), AUTH_ERROR.TX_SCRIPT);
});

test('a foreign note script cannot take the collateral from the vault', async () => {
  await reachReclaimHeight();
  const thief = await foreignNote({ code: THIEF_CODE, libraries: [stepsLibrary()] });
  const theft = () => consume(epoch.collateral, thief);
  await refuses(passthroughId, theft(), AUTH_ERROR.NOT_REFUND);

  // The same theft works on an account that does not check the notes. Thus the test above tests that check.
  const authSource = authSourceWith({}).replace('    exec.assert_permitted_notes\n', '');
  const weak = await insertAccount({ authSource, seed: 7 });
  const collateral = await collateralOf(weak.id());
  const transaction = await execute(weak.id(), consume(collateral, thief));
  assert.equal(transaction.outputNotes().notes().length, 1);
});

test('a refund note accepts only a P2IDE note as the collateral', async () => {
  await reachReclaimHeight();
  // A P2ID note to the account, from the account, with the terms in its serial number.
  const p2id = sdk.Note.createP2IDNote(
    passthroughId,
    passthroughId,
    epoch.collateral.assets(),
    sdk.NoteType.Public,
    new sdk.NoteAttachment()
  );
  const recipient = new sdk.NoteRecipient(
    epoch.collateral.recipient().serialNum(),
    p2id.script(),
    p2id.recipient().storage()
  );
  const collateral = new sdk.Note(p2id.assets(), p2id.metadata(), recipient);
  await refuses(passthroughId, refund({ ...epoch, collateral }), AUTH_ERROR.NOT_COLLATERAL);
});

test('a refund that leaves money in the vault', async () => {
  await reachReclaimHeight();
  // An account that accepts a refund script which does not move the collateral. The other rules are the same.
  const lazy = await foreignNote({ code: '@note_script\npub proc main(args: word)\n    dropw\nend' });
  const account = await insertAccount({ authSource: authSourceWith({ REFUND: lazy.script() }), seed: 8 });
  const collateral = await collateralOf(account.id());
  await refuses(account.id(), consume(collateral, lazy), AUTH_ERROR.STATE_CHANGED);
});

test('the user takes back the money of the refund note, and nobody else can', async () => {
  await execute(userId, takeBack(epoch.refundNote));
  await refuses(strangerId, takeBack(epoch.refundNote), NOTE_ERROR.WRONG_TARGET);
});

test('the builder refuses a collateral note that nobody can take back', async () => {
  for (const reclaimHeight of [0, -1, 1.5, 2 ** 32, undefined]) {
    await assert.rejects(makeEpoch({ reclaimHeight }), /reclaimHeight must be a block number/);
  }
  const other = { ...artifact, p2ideScriptRoot: artifact.noteScriptRoot };
  await assert.rejects(makeEpoch({ artifact: other }), /different P2IDE script/);
  await assert.rejects(makeEpoch({ bindingFelts: [1n] }), /bindingFelts must have 5 items/);
});

test('the public tags of the private notes are random and do not come from the account of the user', async () => {
  const own = sdk.NoteTag.withAccountTarget(userId).asU32();
  const made = [epoch, epochEth, await makeEpoch()];
  for (const name of ['note', 'refundNote', 'returnNote']) {
    const tags = made.map(each => each[name].metadata().tag().asU32());
    assert.ok(new Set(tags).size > 1, name);
    assert.ok(
      tags.some(tag => tag !== own),
      name
    );
  }
});

test('all flows work after the first transaction of the account', async () => {
  const first = await execute(passthroughId, circleRelease());
  assert.equal(first.finalAccountHeader().nonce().asInt(), 1n);
  const deployed = passthrough.applyPatch(first.accountPatch());
  const second = await sdk.MidenClient.createMock();
  await second.accounts.insert({ account: deployed });
  assertOutputs(
    await execute(passthroughId, circleRelease(), second),
    [circle.burn, circle.sponsorship],
    PASSTHROUGH_FEE
  );
  assertOutputs(
    await execute(passthroughId, epochRelease(), second),
    [epoch.collateral, epoch.refundNote],
    PASSTHROUGH_FEE
  );
  await reachReclaimHeight(second);
  const last = await execute(passthroughId, refund(), second);
  assertOutputs(last, [epoch.returnNote], REFUND_FEE);
  assert.equal(last.finalAccountHeader().nonce().asInt(), 1n);
  await second.terminate?.();
});
