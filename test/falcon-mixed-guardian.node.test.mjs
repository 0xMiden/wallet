import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as sdk from '@miden-sdk/miden-sdk';
import {
  AccountInspector,
  buildUpdateGuardianTransactionRequest,
  buildUpdateSignersTransactionRequest,
  createMultisigAccount,
  executeForSummaryAtTip
} from '@openzeppelin/miden-multisig-client';

const commitment = key => key.publicKey().toCommitment().toHex();
const procedureThresholds = [
  { procedure: 'update_guardian', threshold: 2 },
  { procedure: 'update_procedure_threshold', threshold: 2 }
];

test('standard ECDSA and Falcon accounts have different addresses with the same creation seed', async () => {
  const client = await sdk.MidenClient.createMock();
  try {
    const seed = new Uint8Array(32).fill(27);
    const ecdsa = await client.accounts.create({ storage: 'private', seed, auth: 'ecdsa' });
    const falcon = await client.accounts.create({ storage: 'private', seed, auth: 'falcon' });
    assert.notEqual(ecdsa.id().toString(), falcon.id().toString());
    assert.notEqual(
      ecdsa.getPublicKeyCommitments()[0].toHex(),
      falcon.getPublicKeyCommitments()[0].toHex()
    );
  } finally {
    await client.terminate();
  }
});

test('a private Bread-style account adopts Falcon approvers at the same ID with an ECDSA Guardian', async () => {
  const client = await sdk.MidenClient.createMock();
  try {
    const oldHot = sdk.AuthSecretKey.ecdsaWithRNG();
    const oldCold = sdk.AuthSecretKey.ecdsaWithRNG();
    const guardian = sdk.AuthSecretKey.ecdsaWithRNG();
    const hot = sdk.AuthSecretKey.rpoFalconWithRNG();
    const cold = sdk.AuthSecretKey.rpoFalconWithRNG();
    const guardianCommitment = commitment(guardian);
    const { account } = await createMultisigAccount(client, {
      threshold: 1,
      signerCommitments: [commitment(oldHot), commitment(oldCold)],
      guardianCommitment,
      signatureScheme: 'ecdsa',
      procedureThresholds,
      storageMode: 'private'
    });
    const accountId = account.id().toString();

    const faucet = await client.accounts.create({
      type: sdk.FaucetType.FungibleFaucet,
      storage: 'public',
      symbol: 'TEST',
      decimals: 6,
      maxSupply: 1_000_000n
    });
    await client.transactions.mint({
      account: faucet,
      to: accountId,
      amount: 10_000n,
      type: sdk.NoteVisibility.Public
    });
    await client.proveBlock();
    await client.sync();

    async function authorize(request, keys) {
      const summary = await executeForSummaryAtTip(client, accountId, request);
      const message = summary.toCommitment();
      const advice = new sdk.AdviceMap();
      for (const key of keys) {
        const publicCommitment = key.publicKey().toCommitment();
        const adviceKey = sdk.Poseidon2.hashElements(
          new sdk.FeltArray([...publicCommitment.toFelts(), ...message.toFelts()])
        );
        advice.insert(adviceKey, new sdk.FeltArray(key.sign(message).toPreparedSignature(message)));
      }
      return request.extendAdviceMap(advice);
    }

    async function commit(request, keys) {
      const signed = await authorize(request, keys);
      const executed = await client.transactions.executeRequest(accountId, signed);
      await (await (await executed.prove()).submit()).apply();
      await client.proveBlock();
      await client.sync();
    }

    async function readPolicy(expected, expectedGuardian = guardianCommitment) {
      const current = await client.accounts.get(accountId);
      assert.equal(current.id().toString(), accountId);
      const policy = AccountInspector.fromAccount(current);
      assert.deepEqual(policy.signers, expected);
      assert.equal(policy.threshold, 1);
      assert.equal(policy.guardianScheme, 'ecdsa');
      assert.equal(policy.guardianCommitment, expectedGuardian);
      for (const { procedure, threshold } of procedureThresholds) {
        assert.equal(policy.procedureThresholds.get(procedure), threshold);
      }
    }

    const recipient = await client.accounts.create({ storage: 'public' });
    async function prepareSend() {
      const note = sdk.Note.createP2IDNote(
        sdk.AccountId.fromHex(accountId),
        recipient.id(),
        new sdk.NoteAssets([new sdk.FungibleAsset(faucet.id(), 1000n)]),
        sdk.NoteType.Public,
        new sdk.NoteAttachment()
      );
      const request = (await client.feeAwareTransactionRequestBuilder(accountId))
        .withOwnOutputNotes(new sdk.NoteArray([note]))
        .build();
      return { request, noteId: note.id().toString() };
    }

    const update = async signers =>
      (await buildUpdateSignersTransactionRequest(client, 1, signers, { accountId, signatureScheme: 'ecdsa' })).request;
    const available = await client.notes.listAvailable({ account: accountId });
    assert.equal(available.length, 1);
    const funding = (await client.feeAwareTransactionRequestBuilder(accountId))
      .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(available[0].toNote())]))
      .build();
    await commit(funding, [oldHot, guardian]);

    const withEcdsaRecovery = [
      { commitment: commitment(hot), scheme: 'falcon' },
      { commitment: commitment(oldCold), scheme: 'ecdsa' }
    ];
    await commit(await update(withEcdsaRecovery), [oldCold, guardian]);
    await readPolicy(withEcdsaRecovery);

    const ecdsaSend = await prepareSend();
    await commit(ecdsaSend.request, [oldCold, guardian]);

    const walletKeysFalcon = [
      { commitment: commitment(hot), scheme: 'falcon' },
      { commitment: commitment(cold), scheme: 'falcon' }
    ];
    const up = await update(walletKeysFalcon);
    await assert.rejects(
      client.transactions.executeRequest(accountId, await authorize(up, [oldHot, guardian])),
      /unauthorized|signature|approver/i
    );
    await commit(await update(walletKeysFalcon), [oldCold, guardian]);
    await readPolicy(walletKeysFalcon);

    await assert.rejects(
      client.transactions.executeRequest(accountId, await authorize(await update(walletKeysFalcon), [oldCold, guardian])),
      /unauthorized|signature|approver/i
    );
    const falconSend = await prepareSend();
    await assert.rejects(
      client.transactions.executeRequest(accountId, await authorize(falconSend.request, [guardian])),
      /unauthorized|signature|approver/i
    );
    await assert.rejects(
      client.transactions.executeRequest(accountId, await authorize(falconSend.request, [hot])),
      /unauthorized|signature|approver|acknowledg/i
    );
    await commit(falconSend.request, [hot, guardian]);
    const delivered = await client.notes.listAvailable({ account: recipient.id() });
    assert.deepEqual(
      delivered.map(entry => entry.toNote().id().toString()).sort(),
      [ecdsaSend.noteId, falconSend.noteId].sort()
    );
    await readPolicy(walletKeysFalcon);

    const successor = commitment(sdk.AuthSecretKey.ecdsaWithRNG());
    const recovery = (await buildUpdateGuardianTransactionRequest(client, successor, {
      accountId,
      signatureScheme: 'ecdsa'
    })).request;
    await assert.rejects(
      client.transactions.executeRequest(accountId, await authorize(recovery, [cold])),
      /unauthorized|signature|approver/i
    );
    await commit(recovery, [hot, cold]);
    await readPolicy(walletKeysFalcon, successor);
  } finally {
    await client.terminate();
  }
});
