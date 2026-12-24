// The artifact and the body check, with the Node build of the Miden SDK. Jest cannot run this file, because it replaces
// the SDK with a mock. Run it with `node --test`. It makes its notes itself, and it uses no network.
import * as sdk from '@miden-sdk/miden-sdk';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

import { loadArtifact, makeBridgeOut } from '../contracts/bridge-out.mjs';
import { buildContracts } from '../contracts/contracts.mjs';
import { makeEpochBridgeOut } from '../contracts/epoch-bridge-out.mjs';

// The Worker sources import each other without the extension. Node needs it.
registerHooks({
  resolve: (specifier, context, next) => {
    const inWorker = specifier.startsWith('./') && /\/private-bridge\/src\/[^/]+\.ts$/.test(context.parentURL ?? '');
    return next(inWorker ? `${specifier}.ts` : specifier, context);
  }
});
const { isAccountMissing, isRefusal, makeOperations } = await import('../src/passthrough.ts');
const { bindingFelts, parseEpochOrder } = await import('../src/epoch-order.ts');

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

const AMOUNT = 6_000_000n;
const FEE = 10_000n;
const RECLAIM_HEIGHT = 5_000;
const userId = sdk.AccountId.fromHex(artifact.usdcxFaucetId);
const allocatorId = (await client.accounts.create({ storage: sdk.StorageMode.Private })).id();
const ethFaucet = (
  await client.accounts.create({
    type: sdk.FaucetType.FungibleFaucet,
    name: 'ETH',
    symbol: 'ETH',
    decimals: 8,
    maxSupply: 1_000_000_000_000n
  })
).id();
const eth = amount => new sdk.FungibleAsset(ethFaucet, amount);

const WITNESS_TYPE =
  'address tokenIn,uint256 tokenInAmount,address tokenOut,uint256 minTokenOut,uint256 destinationChainId,' +
  'bytes4 taskType,bytes32 protocolHashIdentifier,address recipient,uint256 midenReclaimHeight,' +
  'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId';
const orderOf = (changes = {}) =>
  parseEpochOrder({
    sponsor: `0x${'1a'.repeat(20)}`,
    witnessType: WITNESS_TYPE,
    mandate: {
      tokenIn: `0x${'0'.repeat(40)}`,
      tokenInAmount: String(AMOUNT),
      tokenOut: `0x${'2b'.repeat(20)}`,
      minTokenOut: '5700000',
      destinationChainId: '11155111',
      taskType: '0xb492b7f5',
      protocolHashIdentifier: `0x${'0'.repeat(64)}`,
      recipient: `0x${'3c'.repeat(20)}`,
      midenReclaimHeight: String(RECLAIM_HEIGHT),
      midenSourceAccount: artifact.passthroughId,
      midenFaucetId: artifact.usdcxFaucetId,
      midenNoteType: 'P2IDE',
      midenNoteId: '',
      ...changes
    }
  });

/** The notes of an order. `overrides` makes notes that do not agree with it. */
async function makeEpoch(order, asset, overrides = {}) {
  const made = await makeEpochBridgeOut({
    client,
    sdk,
    userId,
    asset,
    allocatorId,
    bindingFelts: bindingFelts(order),
    reclaimHeight: RECLAIM_HEIGHT,
    fee: FEE,
    refundFee: FEE,
    ...overrides
  });
  return { ...made, payload: { route: 'epoch', ...made.body, order } };
}

const epoch = await makeEpoch(orderOf(), usdcx(AMOUNT));
const epochEth = await makeEpoch(orderOf({ midenFaucetId: ethFaucet.toString() }), eth(AMOUNT));
const validEpoch = (changes = {}, made = epoch, allocator = allocatorId.toString(), using = operations) =>
  using.validate(sdk, { ...made.payload, ...changes }, allocator);

/** The same private note with other assets or other storage. */
function epochNote(made, { assets, storage = items => items }) {
  const recipient = new sdk.NoteRecipient(
    made.note.recipient().serialNum(),
    made.note.script(),
    new sdk.NoteStorage(storage(made.note.recipient().storage().items()))
  );
  const noteAssets = assets === undefined ? made.note.assets() : new sdk.NoteAssets(assets);
  return hex(new sdk.Note(noteAssets, made.note.metadata(), recipient));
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

test('the attachment of the collateral is the hash of the order and three zeros', () => {
  const [{ felts }] = epoch.body.attachments;
  assert.deepEqual(felts.map(BigInt), [...bindingFelts(orderOf()), 0n, 0n, 0n]);
});

for (const [name, made] of [
  ['USDCx', epoch],
  ['ETH', epochEth]
]) {
  test(`accepts an Epoch release of ${name}`, () => {
    assert.equal(validEpoch({}, made), true);
    assert.equal(validEpoch({ note: epochNote(made, {}) }, made), true);
  });

  test(`refuses a change of each storage item of an Epoch note of ${name}`, () => {
    // The body does not contain the refund note, so nobody can check its recipient and its tag.
    const unknown = [20, 21, 22, 23, 32];
    for (let index = 0; index < 33; index += 1) {
      const storage = items =>
        items.map((item, position) => (position === index ? new sdk.Felt(item.asInt() ^ 1n) : item));
      const note = epochNote(made, { storage });
      assert.equal(validEpoch({ note }, made), unknown.includes(index), `item ${index}`);
    }
    const largeTag = items => [...items.slice(0, 32), new sdk.Felt(2n ** 32n)];
    assert.equal(validEpoch({ note: epochNote(made, { storage: largeTag }) }, made), false);
    const longer = items => [...items, new sdk.Felt(0n)];
    assert.equal(validEpoch({ note: epochNote(made, { storage: longer }) }, made), false);
  });
}

test('refuses Epoch amounts that do not add up', () => {
  const fees = FEE * 2n;
  const wrong = [
    [epoch, [usdcx(AMOUNT + fees - 1n)]],
    [epoch, [usdcx(AMOUNT + fees + 1n)]],
    [epoch, [usdcx(AMOUNT + fees), eth(1n)]],
    [epoch, [eth(AMOUNT + fees)]],
    [epochEth, [eth(AMOUNT)]],
    [epochEth, [eth(AMOUNT - 1n), usdcx(fees)]],
    [epochEth, [eth(AMOUNT + 1n), usdcx(fees)]],
    [epochEth, [eth(AMOUNT), usdcx(fees - 1n)]],
    [epochEth, [eth(AMOUNT), usdcx(fees + 1n)]]
  ];
  for (const [index, [made, assets]] of wrong.entries()) {
    assert.equal(validEpoch({ note: epochNote(made, { assets }) }, made), false, `case ${index}`);
  }
});

test('refuses an order that is not the order of the collateral', () => {
  for (const changes of [
    { tokenInAmount: String(AMOUNT + 1n) },
    { minTokenOut: '1' },
    { recipient: `0x${'4d'.repeat(20)}` },
    { midenReclaimHeight: String(RECLAIM_HEIGHT + 1) },
    { midenSourceAccount: artifact.usdcxFaucetId },
    { midenFaucetId: ethFaucet.toString() }
  ]) {
    assert.equal(validEpoch({ order: orderOf(changes) }), false, JSON.stringify(changes));
  }
});

test('refuses a collateral that has the hash of the order but other terms', async () => {
  const cases = {
    'another amount': [orderOf(), usdcx(AMOUNT + 1n)],
    'another asset': [orderOf(), eth(AMOUNT)],
    'another reclaim height': [orderOf(), usdcx(AMOUNT), { reclaimHeight: RECLAIM_HEIGHT + 1 }],
    'another source account': [orderOf({ midenSourceAccount: ethFaucet.toString() }), usdcx(AMOUNT)],
    'another receiver': [orderOf(), usdcx(AMOUNT), { allocatorId: userId }]
  };
  for (const [name, args] of Object.entries(cases)) {
    assert.equal(validEpoch({}, await makeEpoch(...args)), false, name);
  }
});

test('refuses another form of the collateral', () => {
  const { collateral } = epoch;
  const passthroughId = sdk.AccountId.fromHex(artifact.passthroughId);
  const items = collateral.recipient().storage().items();
  /** The private note agrees with the changed collateral, so only the checks of the collateral can refuse it. */
  const changed = ({ metadata = collateral.metadata(), attachments = collateral.attachments(), storage = items }) => {
    const recipient = new sdk.NoteRecipient(
      collateral.recipient().serialNum(),
      collateral.script(),
      new sdk.NoteStorage(storage)
    );
    const other = sdk.Note.withAttachments(collateral.assets(), metadata, recipient, attachments);
    const tag = new sdk.Felt(BigInt(metadata.tag().asU32()));
    const note = epochNote(epoch, {
      storage: old => [...recipient.digest().toFelts(), ...old.slice(4, 18), tag, ...old.slice(19)]
    });
    return validEpoch({ note, collateral: hex(other) });
  };
  const { Private, Public } = sdk.NoteType;
  const tag = collateral.metadata().tag();
  assert.equal(changed({}), true);
  assert.equal(changed({ metadata: new sdk.NoteMetadata(passthroughId, Private, tag) }), false, 'type');
  assert.equal(changed({ metadata: new sdk.NoteMetadata(userId, Public, tag) }), false, 'sender');
  assert.equal(changed({ metadata: new sdk.NoteMetadata(passthroughId, Public, new sdk.NoteTag(1)) }), false, 'tag');
  assert.equal(changed({ attachments: [] }), false, 'no attachment');
  const words = collateral.attachments()[0].toWords();
  const scheme = sdk.NoteAttachment.fromWords(new sdk.NoteAttachmentScheme(2), words);
  assert.equal(changed({ attachments: [scheme] }), false, 'scheme');
  for (let index = 0; index < items.length; index += 1) {
    const storage = items.map((item, position) => (position === index ? new sdk.Felt(item.asInt() ^ 1n) : item));
    assert.equal(changed({ storage }), false, `item ${index}`);
  }
});

test('refuses the attachments, the account and the scripts of another release', () => {
  const [attachment] = epoch.payload.attachments;
  assert.equal(validEpoch({ attachments: epochEth.payload.attachments }), false);
  assert.equal(validEpoch({ attachments: [{ ...attachment, commitment: `0x${'11'.repeat(32)}` }] }), false);
  assert.equal(validEpoch({ attachments: [{ ...attachment, felts: attachment.felts.slice(0, 4) }] }), false);
  assert.equal(validEpoch({ note: epochEth.payload.note }), false);
  assert.equal(validEpoch({ note: payload.note }), false);
  assert.equal(validEpoch({ note: `${epoch.payload.note}00` }), false);
  assert.equal(validEpoch({ collateral: `${epoch.payload.collateral}00` }), false);
  assert.equal(validEpoch({}, epoch, userId.toString()), false);
  assert.equal(operations.validate(sdk, epoch.payload), false);
  const root = `0x${'11'.repeat(32)}`;
  for (const change of [
    { epochScriptRoot: root },
    { p2ideScriptRoot: root },
    { passthroughId: ethFaucet.toString() }
  ]) {
    const using = makeOperations({ ...artifact, ...change }, '');
    assert.equal(validEpoch({}, epoch, allocatorId.toString(), using), false, JSON.stringify(change));
  }
});

/** The SDK with a network that has these notes. `spent`: the network has the nullifier of the private note. */
function network({ notes, spent = false }) {
  const inclusionProof = { location: () => ({ blockNum: () => 1 }) };
  class RpcClient {
    getBlockHeaderByNumber = async () => ({ blockNum: () => 100 });
    getNotesById = async ids =>
      ids
        .filter(id => notes.some(note => note.id().toString() === id.toString()))
        .map(noteId => ({ noteId, inclusionProof }));
    getNullifierCommitHeight = async () => (spent ? 2 : undefined);
  }
  return { ...sdk, RpcClient };
}

test('reports the collateral and the blocks to the reclaim height', async () => {
  const both = network({ notes: [epoch.note, epoch.collateral], spent: true });
  const found = { kind: 'collateral', noteId: epoch.collateral.id().toString(), blocksLeft: RECLAIM_HEIGHT - 100 };
  assert.match(found.noteId, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(await operations.check(both, epoch.payload), found);
  assert.deepEqual(await operations.release(both, epoch.payload, async () => false), found);

  const only = network({ notes: [epoch.note] });
  assert.equal(await operations.look(only, epoch.payload), 'present');
  assert.deepEqual(await operations.check(only, epoch.payload), { kind: 'pending', tip: 100 });
  const spent = network({ notes: [epoch.note], spent: true });
  assert.deepEqual(await operations.check(spent, epoch.payload), { kind: 'spent' });
  assert.deepEqual(await operations.check(network({ notes: [] }), epoch.payload), { kind: 'missing', tip: 100 });
});

test('reports a Circle release by its burn note', async () => {
  const using = network({ notes: [read(payload.burn)] });
  assert.deepEqual(await operations.check(using, payload), { kind: 'released' });
});

test('starts no Epoch transaction after the last block or for another allocator', async () => {
  const using = network({ notes: [epoch.note] });
  const run = terms => operations.release(using, epoch.payload, async () => false, terms);
  assert.deepEqual(await run({ allocatorId: allocatorId.toString(), lastBlock: 99 }), { kind: 'late' });
  assert.deepEqual(await run({ allocatorId: userId.toString(), lastBlock: 99 }), { kind: 'unavailable' });
  assert.deepEqual(await run(undefined), { kind: 'unavailable' });
});
