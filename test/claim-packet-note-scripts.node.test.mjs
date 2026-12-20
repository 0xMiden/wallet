import * as sdk from '@miden-sdk/miden-sdk';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = process.cwd();
const ASSET_PATH = path.join(REPO_ROOT, 'public/bread-links/note-scripts.json');
const ROOTS_PATH = path.join(REPO_ROOT, 'src/lib/miden/claim-links/note-script-roots.ts');
const MASM_PATH = path.join(REPO_ROOT, 'src/lib/miden/claim-links/masm/claim_packet.masm');

function readPinnedRootsSource() {
  const source = fs.readFileSync(ROOTS_PATH, 'utf8');
  const rootMatch = /export const CLAIM_PACKET_SCRIPT_ROOT_HEX\s*=\s*'([^']+)'/.exec(source);
  const lengthMatch = /export const CLAIM_PACKET_SCRIPT_BYTE_LENGTH\s*=\s*(\d+)/.exec(source);
  assert.ok(rootMatch?.[1], 'CLAIM_PACKET_SCRIPT_ROOT_HEX must be defined in note-script-roots.ts');
  assert.ok(lengthMatch?.[1], 'CLAIM_PACKET_SCRIPT_BYTE_LENGTH must be defined in note-script-roots.ts');
  return {
    rootHex: rootMatch[1].toLowerCase(),
    byteLength: Number(lengthMatch[1])
  };
}

function assertClaimPacketAsset(asset, pinned) {
  const entry = asset?.claimPacket;
  assert.ok(entry && typeof entry.serializedBase64 === 'string', 'claimPacket.serializedBase64 must exist');
  assert.equal(entry.root.toLowerCase(), pinned.rootHex, 'asset root must match pinned script root');

  const bytes = Uint8Array.from(Buffer.from(entry.serializedBase64, 'base64'));
  assert.equal(bytes.length, pinned.byteLength, 'decoded script length must match pinned byte length');
  assert.equal(Buffer.from(bytes.subarray(0, 4)).toString('ascii'), 'MAST', 'decoded bytes must carry MAST header');

  const script = sdk.NoteScript.deserialize(bytes);
  try {
    const actualRoot = script.root().toHex().toLowerCase();
    assert.equal(actualRoot, pinned.rootHex, 'deserialized MAST root must match CLAIM_PACKET_SCRIPT_ROOT_HEX');
  } finally {
    if (typeof script.free === 'function') {
      script.free();
    }
  }
}

test('vendored claimPacket script deserializes with real Miden SDK and matches MASM source', async () => {
  const asset = JSON.parse(fs.readFileSync(ASSET_PATH, 'utf8'));
  const pinned = readPinnedRootsSource();
  assertClaimPacketAsset(asset, pinned);

  const client = await sdk.MidenClient.createMock();
  try {
    const compiled = await client.compile.noteScript({ code: fs.readFileSync(MASM_PATH, 'utf8') });
    assert.equal(compiled.root().toHex().toLowerCase(), pinned.rootHex);
    assert.equal(compiled.serialize().length, pinned.byteLength);
  } finally {
    await client.terminate();
  }
});

test('corrupting claimPacket payload while preserving length and MAST magic fails real SDK verification', () => {
  const asset = JSON.parse(fs.readFileSync(ASSET_PATH, 'utf8'));
  const pinned = readPinnedRootsSource();
  const bytes = Buffer.from(asset.claimPacket.serializedBase64, 'base64');
  bytes[bytes.length - 1] ^= 0xff;
  const tampered = {
    ...asset,
    claimPacket: {
      ...asset.claimPacket,
      serializedBase64: bytes.toString('base64')
    }
  };
  assert.throws(() => assertClaimPacketAsset(tampered, pinned));
});

test('claim_packet MASM proves 2-asset secret claim, secret rejection, early reclaim rejection, attacker reclaim rejection, sender reclaim, and reclaimHeight=0', async () => {
  const asset = JSON.parse(fs.readFileSync(ASSET_PATH, 'utf8'));
  const scriptBytes = Uint8Array.from(Buffer.from(asset.claimPacket.serializedBase64, 'base64'));
  const loadScript = () => sdk.NoteScript.deserialize(scriptBytes);

  const client = await sdk.MidenClient.createMock();
  try {
    const sender = await client.accounts.create({ storage: 'private' });
    const claimer = await client.accounts.create({ storage: 'private' });
    const attacker = await client.accounts.create({ storage: 'private' });

    const faucet = await client.accounts.create({
      type: sdk.FaucetType.FungibleFaucet,
      storage: 'public',
      symbol: 'TST',
      decimals: 6,
      maxSupply: 1_000_000n
    });
    const midenFaucet = await client.accounts.create({
      type: sdk.FaucetType.FungibleFaucet,
      storage: 'public',
      symbol: 'MIDEN',
      decimals: 6,
      maxSupply: 1_000_000n
    });

    await client.transactions.mint({ account: faucet, to: sender, amount: 50_000n, type: sdk.NoteVisibility.Public });
    await client.transactions.mint({
      account: midenFaucet,
      to: sender,
      amount: 50_000n,
      type: sdk.NoteVisibility.Public
    });
    await client.proveBlock();
    await client.sync();
    const avail = await client.notes.listAvailable({ account: sender });
    await client.transactions.consume({ account: sender, notes: avail });
    await client.proveBlock();
    await client.sync();

    const makePacketNote = (serialArr, secretWord, reclaimHeight, assetsArr, tagVal) => {
      const digest = sdk.Poseidon2.hashElements(new sdk.FeltArray(secretWord.toFelts()));
      const storage = new sdk.NoteStorage(new sdk.FeltArray([...digest.toFelts(), new sdk.Felt(BigInt(reclaimHeight))]));
      const serial = new sdk.Word(BigUint64Array.from(serialArr));
      return new sdk.Note(
        new sdk.NoteAssets(assetsArr),
        new sdk.NoteMetadata(sender.id(), sdk.NoteType.Private, new sdk.NoteTag(tagVal)),
        new sdk.NoteRecipient(serial, loadScript(), storage)
      );
    };

    const secret1 = new sdk.Word(BigUint64Array.from([11n, 22n, 33n, 44n]));
    const secret2 = new sdk.Word(BigUint64Array.from([55n, 66n, 77n, 88n]));
    const wrongSecret = new sdk.Word(BigUint64Array.from([99n, 99n, 99n, 99n]));
    const zeroWord = new sdk.Word(BigUint64Array.from([0n, 0n, 0n, 0n]));

    const head = await client.getSyncHeight();
    const reclaimH = head + 5;

    const note1 = makePacketNote(
      [1n, 2n, 3n, 4n],
      secret1,
      reclaimH,
      [new sdk.FungibleAsset(faucet.id(), 1000n), new sdk.FungibleAsset(midenFaucet.id(), 300n)],
      101
    );
    const note2 = makePacketNote([5n, 6n, 7n, 8n], secret2, reclaimH, [new sdk.FungibleAsset(faucet.id(), 2000n)], 102);
    const note3 = makePacketNote([9n, 10n, 11n, 12n], secret1, 0, [new sdk.FungibleAsset(faucet.id(), 500n)], 103);

    const sendReq = (await client.feeAwareTransactionRequestBuilder(sender.id()))
      .withOwnOutputNotes(new sdk.NoteArray([note1, note2, note3]))
      .build();
    await client.transactions.submit(sender.id(), sendReq);
    await client.proveBlock();
    await client.sync();

    for (const [n, tagVal] of [
      [note1, 101],
      [note2, 102],
      [note3, 103]
    ]) {
      await client.notes.import(
        sdk.NoteFile.fromExpectedNote(new sdk.NoteDetails(n.assets(), n.recipient()), new sdk.NoteTag(tagVal), 0)
      );
    }
    await client.sync();

    // Wrong secret rejected
    await assert.rejects(
      client.transactions.executeRequest(
        claimer.id(),
        new sdk.TransactionRequestBuilder()
          .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note1, wrongSecret)]))
          .build()
      )
    );

    // Early reclaim before reclaimHeight rejected
    await assert.rejects(
      client.transactions.executeRequest(
        sender.id(),
        new sdk.TransactionRequestBuilder()
          .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note2, zeroWord)]))
          .build()
      )
    );

    // Valid 2-asset secret claim (including fee dust) succeeds
    await client.transactions.submit(
      claimer.id(),
      new sdk.TransactionRequestBuilder()
        .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note1, secret1)]))
        .build()
    );
    await client.proveBlock();
    await client.sync();

    const claimerVault = (await client.accounts.get(claimer.id())).vault().fungibleAssets();
    const claimerBalances = Object.fromEntries(
      claimerVault.map(a => [a.faucetId().toString(), a.amount()])
    );
    assert.equal(claimerBalances[faucet.id().toString()], 1000n);
    assert.equal(claimerBalances[midenFaucet.id().toString()], 300n);

    // Advance past reclaimHeight
    for (let i = 0; i < 6; i++) await client.proveBlock();
    await client.sync();

    // Non-sender cannot reclaim with ZERO_WORD even after reclaimHeight
    await assert.rejects(
      client.transactions.executeRequest(
        attacker.id(),
        new sdk.TransactionRequestBuilder()
          .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note2, zeroWord)]))
          .build()
      )
    );

    // Sender reclaims expired note2 with ZERO_WORD (never needing secret2)
    await client.transactions.submit(
      sender.id(),
      new sdk.TransactionRequestBuilder()
        .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note2, zeroWord)]))
        .build()
    );
    await client.proveBlock();
    await client.sync();

    const senderVault = (await client.accounts.get(sender.id())).vault().fungibleAssets();
    const senderBalances = Object.fromEntries(
      senderVault.map(a => [a.faucetId().toString(), a.amount()])
    );
    assert.equal(senderBalances[faucet.id().toString()], 48_500n);

    // reclaimHeight=0 cannot be reclaimed by sender without secret, but secret holder can claim
    await assert.rejects(
      client.transactions.executeRequest(
        sender.id(),
        new sdk.TransactionRequestBuilder()
          .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note3, zeroWord)]))
          .build()
      )
    );
    await client.transactions.submit(
      claimer.id(),
      new sdk.TransactionRequestBuilder()
        .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note3, secret1)]))
        .build()
    );
    await client.proveBlock();
    await client.sync();

    const claimerVaultAfter = (await client.accounts.get(claimer.id())).vault().fungibleAssets();
    const claimerBalancesAfter = Object.fromEntries(
      claimerVaultAfter.map(a => [a.faucetId().toString(), a.amount()])
    );
    assert.equal(claimerBalancesAfter[faucet.id().toString()], 1500n);
  } finally {
    await client.terminate();
  }
});
