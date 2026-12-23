// The artifact and the body check, with the Node build of the Miden SDK. Jest cannot run this file, because it replaces
// the SDK with a mock. Run it with `node --test`. It makes its notes itself, and it uses no network.
import * as sdk from '@miden-sdk/miden-sdk';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadArtifact, makeBridgeOut } from '../contracts/bridge-out.mjs';
import { buildContracts } from '../contracts/contracts.mjs';
import { isAccountMissing, isRefusal, makeOperations } from '../src/passthrough.ts';

const SPONSORSHIP = 119n;
const TOTAL = 6_010_119n;

const client = await sdk.MidenClient.createMock();
after(() => client.terminate?.());

const artifact = loadArtifact();
const { body: payload, total } = await makeBridgeOut({
  client,
  sdk,
  // Each account ID can be the user here.
  userId: sdk.AccountId.fromHex(artifact.usdcxFaucetId),
  amount: 6_000_000n,
  evmAddress: `0x${'11'.repeat(20)}`,
  domain: 6,
  sponsorshipAmount: SPONSORSHIP
});
const operations = makeOperations(artifact, artifact.proverUrl);
const valid = (changes = {}, against = operations) => against.validate(sdk, { ...payload, ...changes });

const bytes = hex => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = object => Buffer.from(object.serialize()).toString('hex');
const read = value => sdk.Note.deserialize(bytes(value));
const usdcx = amount => new sdk.FungibleAsset(sdk.AccountId.fromHex(artifact.usdcxFaucetId), amount);

/** The same private note with other assets or other storage. */
function privateNote({ amount = TOTAL, storage = items => items }) {
  const note = read(payload.note);
  const items = note.recipient().storage().items();
  const recipient = new sdk.NoteRecipient(
    note.recipient().serialNum(),
    note.script(),
    new sdk.NoteStorage(storage(items))
  );
  return hex(new sdk.Note(new sdk.NoteAssets([usdcx(amount)]), note.metadata(), recipient));
}

test('the artifact is the build of the contracts', async () => {
  const { script, passthrough } = await buildContracts({ client, sdk });
  assert.equal(script.root().toHex(), artifact.noteScriptRoot);
  assert.equal(passthrough.id().toString(), artifact.passthroughId);
  assert.equal(hex(passthrough), artifact.passthroughAccount);
});

test('accepts notes that match', () => {
  assert.equal(total, TOTAL);
  assert.equal(valid(), true);
  assert.equal(valid({ note: privateNote({}) }), true);
});

test('refuses notes of another passthrough account or script', () => {
  const other = { ...artifact, passthroughId: artifact.usdcxFaucetId };
  assert.equal(valid({}, makeOperations(other, '')), false);
  assert.equal(valid({}, makeOperations({ ...artifact, noteScriptRoot: `0x${'11'.repeat(32)}` }, '')), false);
});

test('refuses amounts that do not add up', () => {
  assert.equal(valid({ note: privateNote({ amount: TOTAL - 1n }) }), false);
  assert.equal(valid({ note: privateNote({ amount: TOTAL + 1n }) }), false);
});

test('refuses a change of each storage item', () => {
  for (let index = 0; index < 40; index += 1) {
    const storage = items =>
      items.map((item, position) => (position === index ? new sdk.Felt(item.asInt() ^ 1n) : item));
    assert.equal(valid({ note: privateNote({ storage }) }), false, `item ${index}`);
  }
});

test('refuses another burn note, sponsorship or attachment', () => {
  const pass = sdk.AccountId.fromHex(artifact.passthroughId);
  const faucet = sdk.AccountId.fromHex(artifact.usdcxFaucetId);
  const burn = sdk.Note.createXReserveBurnNote(pass, faucet, 6_000_000n, 6, new Uint8Array(32).fill(1));
  assert.equal(valid({ burn: hex(burn) }), false);
  assert.equal(
    valid({ sponsorship: hex(sdk.Note.createFeeSponsorshipNote(pass, faucet, burn.id(), usdcx(SPONSORSHIP))) }),
    false
  );
  const [first, second] = payload.attachments;
  assert.equal(valid({ attachments: [second, first] }), false);
  assert.equal(valid({ attachments: [first, { ...second, felts: ['7', ...second.felts.slice(1)] }] }), false);
  assert.equal(valid({ attachments: [{ ...first, commitment: second.commitment }, second] }), false);
});

test('refuses bytes that are not a note, and bytes after a note', () => {
  assert.equal(valid({ note: '00'.repeat(300) }), false);
  assert.equal(valid({ note: `${payload.note}00` }), false);
  assert.equal(valid({ burn: payload.note }), false);
});

test('reads the answers of the node', () => {
  const invalid = text =>
    `failed to submit: invalid request parameters (${text}): code: 'Client specified an invalid argument'`;
  assert.equal(isRefusal(invalid('proof is not valid')), true);
  // The account was deployed between the import and the submit. A new try with a new import corrects it.
  const mismatch = 'initial account commitment 0x00 does not match the current commitment';
  assert.equal(isRefusal(invalid(mismatch)), false);
  assert.equal(isRefusal(invalid('nullifiers already exist')), false);
  assert.equal(isRefusal('failed to submit: transport error'), false);
  assert.equal(isAccountMissing('failed to import public account: account with id 0x1 not found on the network'), true);
  assert.equal(isAccountMissing('failed to import public account: transport error: dns not found'), false);
});
