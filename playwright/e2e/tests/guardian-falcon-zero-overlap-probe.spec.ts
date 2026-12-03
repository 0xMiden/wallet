import type { Account, MidenClient as MidenClientType } from '@miden-sdk/miden-sdk';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { expect, test } from '../fixtures/two-wallets';
import { waitForPublicNoteCommitment } from '../helpers/public-note-commitment';

const timeout = 90_000;

test('Guardian 0.19.1 promotes a Falcon rotation under ECDSA-only policy and refuses re-registration after metadata loss', async ({
  envConfig,
  midenCli
}) => {
  test.setTimeout(360_000);
  expect(envConfig.name).toBe('localhost');
  expect(envConfig.rpcUrl).toBe('http://localhost:57291');
  expect(envConfig.guardianUrl).toBe('http://localhost:3000');
  const {
    Account: SdkAccount,
    AccountId,
    AuthSecretKey,
    Endpoint,
    MidenClient,
    RpcClient
  } = await import('@miden-sdk/miden-sdk');
  const {
    AccountInspector,
    EcdsaSigner,
    FalconSigner,
    MultisigClient,
    buildUpdateSignersTransactionRequest,
    executeForSummaryAtTip,
    requestBoundBlockNum
  } = await import('@openzeppelin/miden-multisig-client');
  const { GuardianHttpClient } = await import('@openzeppelin/guardian-client');

  await midenCli.init();
  const feeFaucetId = await midenCli.ensureNativeFaucetId();
  if (!feeFaucetId || !/^0x[0-9a-f]+$/i.test(feeFaucetId)) throw new Error('Genesis fee faucet unavailable');
  const clientOptions = {
    rpcUrl: envConfig.rpcUrl,
    feeFaucetId,
    autoSync: false
  };
  const guardianOptions = {
    guardianEndpoint: envConfig.guardianUrl,
    midenRpcEndpoint: envConfig.rpcUrl,
    prover: { url: envConfig.provingUrl }
  };
  const rpc = new RpcClient(new Endpoint(envConfig.rpcUrl));
  const client = await MidenClient.create(clientOptions);
  let recoveryClient: MidenClientType | undefined;
  try {
    await client.syncChain();
    const oldHot = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
    const oldCold = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
    const hot = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
    const cold = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
    const targets = [
      { commitment: hot.commitment, scheme: 'falcon' as const },
      { commitment: cold.commitment, scheme: 'falcon' as const }
    ];
    const guardianSdk = new MultisigClient(client, guardianOptions);
    const guardianKey = await guardianSdk.guardianClient.getPubkey('ecdsa');
    const old = await guardianSdk.create(
      {
        threshold: 1,
        signerCommitments: [oldHot.commitment, oldCold.commitment],
        guardianCommitment: guardianKey.commitment,
        guardianPublicKey: guardianKey.pubkey,
        signatureScheme: 'ecdsa',
        storageMode: 'private',
        procedureThresholds: [
          { procedure: 'update_guardian', threshold: 2 },
          { procedure: 'update_procedure_threshold', threshold: 2 }
        ]
      },
      oldCold
    );
    const id = old.accountId;
    const accountId = AccountId.fromHex(id);
    const retiredHot = new GuardianHttpClient(envConfig.guardianUrl);
    retiredHot.setSigner(oldHot);
    const retiredCold = new GuardianHttpClient(envConfig.guardianUrl);
    retiredCold.setSigner(oldCold);

    async function currentAccount(owner: MidenClientType = client): Promise<Account> {
      const account = await owner.accounts.get(id);
      if (!account) throw new Error('Local SDK account missing');
      return account;
    }

    async function waitForNodeCommitment(account: Account) {
      const commitment = account.to_commitment().toHex();
      await expect
        .poll(
          async () => {
            try {
              const chain = await rpc.getAccountDetails(accountId);
              return chain?.isPrivate() ? chain.commitment().toHex() : null;
            } catch (error) {
              if (/not found|account.*does not exist/i.test(String(error))) return null;
              throw error;
            }
          },
          { timeout, intervals: [1000, 2000, 3000], message: 'private account commitment must match the live node' }
        )
        .toBe(commitment);
    }

    await test.step('register two ECDSA keys and deploy through a real Guardian-approved claim', async () => {
      await old.registerOnGuardian();
      expect(await retiredHot.getState(id)).toBeDefined();
      expect(await retiredCold.getState(id)).toBeDefined();
      const funding = await midenCli.transferNativeFromFunder(id, 20_000_000n);
      await expect
        .poll(
          async () => {
            await client.sync();
            return Boolean(await client.notes.get(funding.noteId));
          },
          { timeout, intervals: [1000, 2000, 3000] }
        )
        .toBe(true);
      const deposit = await old.createConsumeNotesProposal([funding.noteId]);
      await old.signProposal(deposit.id);
      await old.executeProposal(deposit.id);
      const account = await currentAccount();
      expect(account.nonce().asInt()).toBe(1n);
      await waitForNodeCommitment(account);
    });

    const previous = await currentAccount();
    const previousNonce = previous.nonce().asInt();
    const before = AccountInspector.fromAccount(previous);
    expect(before.signers).toEqual([
      { commitment: oldHot.commitment, scheme: 'ecdsa' },
      { commitment: oldCold.commitment, scheme: 'ecdsa' }
    ]);

    await test.step('send one Guardian-approved update with no surviving ECDSA approver', async () => {
      const built = await buildUpdateSignersTransactionRequest(client, 1, targets, {
        accountId: id,
        signatureScheme: 'ecdsa'
      });
      const boundBlockNum = requestBoundBlockNum(built.request);
      if (boundBlockNum === undefined) throw new Error('Wallet-style request has no bound block');
      const summary = await executeForSummaryAtTip(client, id, built.request);
      const transactionCommitment = summary.toCommitment().toHex();
      const proposal = await old.createProposal(
        Number(previousNonce + 1n),
        Buffer.from(summary.serialize()).toString('base64'),
        {
          proposalType: 'add_signer',
          targetThreshold: 1,
          targetSignerCommitments: targets.map(signer => signer.commitment),
          targetSignerSchemes: targets.map(signer => signer.scheme),
          saltHex: built.salt.toHex(),
          boundBlockNum,
          requiredSignatures: 1,
          description: 'Rotate both Wallet keys to Falcon'
        }
      );
      expect(proposal.id).toBe(transactionCommitment);
      await old.signProposal(proposal.id);
      await old.executeProposal(proposal.id);
    });

    const rotated = await currentAccount();
    const rotatedCommitment = rotated.to_commitment().toHex();
    expect(rotated.id().toString()).toBe(id);
    expect(rotated.nonce().asInt()).toBe(previousNonce + 1n);
    expect(AccountInspector.fromAccount(rotated)).toMatchObject({
      signers: targets,
      threshold: before.threshold,
      guardianCommitment: before.guardianCommitment,
      guardianScheme: 'ecdsa',
      procedureThresholds: before.procedureThresholds
    });
    await waitForNodeCommitment(rotated);

    await test.step('recover the new Falcon state on a fresh SDK before any re-registration', async () => {
      recoveryClient = await MidenClient.create(clientOptions);
      await recoveryClient.syncChain();
      expect(await recoveryClient.accounts.get(id)).toBeFalsy();
      const recovery = new MultisigClient(recoveryClient, guardianOptions);
      await expect
        .poll(
          async () => {
            try {
              const found = (await recovery.recoverByKey(cold)).find(account => account.accountId === id);
              if (!found) return null;
              const state = SdkAccount.deserialize(Uint8Array.from(Buffer.from(found.state.stateJson.data, 'base64')));
              return state.to_commitment().toHex();
            } catch (error) {
              if ([401, 403, 404, 409].includes((error as { status?: number }).status ?? 0)) return null;
              throw error;
            }
          },
          {
            timeout,
            intervals: [1000, 2000, 3000],
            message: 'new cold Falcon key must recover the canonical private state'
          }
        )
        .toBe(rotatedCommitment);

      for (const retired of [retiredHot, retiredCold]) {
        const status = await retired.getState(id).then(
          () => 200,
          (error: { status?: number }) => error.status
        );
        expect([401, 403], 'retired keys must be denied by the same Guardian endpoint').toContain(status);
      }

      const loaded = await recovery.load(id, cold);
      expect(loaded.accountId).toBe(id);
      expect((await currentAccount(recoveryClient)).to_commitment().toHex()).toBe(rotatedCommitment);
      await loaded.registerOnGuardian();
    });

    await test.step('new Falcon hot approval makes a proved and confirmed public send', async () => {
      const recipient = await client.accounts.create({ storage: 'public', auth: 'ecdsa' });
      const wallet = await new MultisigClient(client, guardianOptions).load(id, hot);
      const spend = await wallet.createP2idProposal(recipient.id().toString(), feeFaucetId, 1_000_000n);
      const output = await wallet.getP2idNoteId(spend);
      await wallet.signProposal(spend.id);
      await wallet.executeProposal(spend.id);
      const sent = await currentAccount();
      expect(sent.nonce().asInt()).toBe(previousNonce + 2n);
      await waitForNodeCommitment(sent);
      await waitForPublicNoteCommitment(envConfig.rpcUrl, output, timeout);
    });

    await test.step('the ECDSA-only policy refuses re-registration without prior local metadata', async () => {
      const recovery = new MultisigClient(client, guardianOptions);
      const expectedCommitment = (await currentAccount()).to_commitment().toHex();
      await expect
        .poll(
          async () => {
            const match = (await recovery.recoverByKey(cold)).find(found => found.accountId === id);
            return match?.state.commitment;
          },
          { timeout }
        )
        .toBe(expectedCommitment);
      const loaded = await recovery.load(id, cold);

      expect(id).toMatch(/^0x[0-9a-f]{30}$/);
      const deleteMetadata = "DELETE FROM account_metadata WHERE account_id = '" + id + "' RETURNING account_id";
      const removed = await promisify(execFile)(
        'docker',
        [
          'compose',
          '--env-file',
          'versions.env',
          '-f',
          'docker-compose.local.yml',
          '--profile',
          'guardian',
          'exec',
          '-T',
          'guardian-postgres',
          'psql',
          '-Atq',
          '-U',
          'guardian',
          '-d',
          'guardian',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          deleteMetadata
        ],
        { cwd: 'playwright/e2e/local-stack', timeout: 15_000 }
      );
      expect(removed.stdout.trim()).toBe(id);
      expect(await recovery.recoverByKey(cold)).toEqual([]);
      await expect(loaded.registerOnGuardian()).rejects.toMatchObject({
        status: 403,
        code: 'signature_scheme_not_allowed'
      });
    });
  } finally {
    await recoveryClient?.terminate();
    await client.terminate();
  }
});
