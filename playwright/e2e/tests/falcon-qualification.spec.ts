import { randomBytes } from 'node:crypto';

import { AuthSecretKey, Signature, Word } from '@miden-sdk/miden-sdk';

import { expect, test } from '../fixtures/two-wallets';
import { readRealmMarkers } from '../harness/prove-telemetry-probe';
import { waitForPendingNoteTotal, waitForVaultBalance, waitForVaultDebit } from '../helpers/balance-truth';

const token = 'TST';
const decimals = 8;
const funding = 100_000_000_000n;
const amount = 1_000_000_000n;
const balanceWait = { decimals, timeoutMs: 120_000 };

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

for (const path of ['delegate', 'local'] as const) {
  test(`imported Falcon account claims and sends via ${path} proving`, async ({ walletA, walletB, midenCli }) => {
    test.setTimeout(660_000);
    const seed = randomBytes(32);
    const key = AuthSecretKey.rpoFalconWithRNG(seed);
    const serialized = Buffer.from(key.serialize()).toString('hex');
    const messageHex = `0x${'01'.repeat(32)}`;
    const message = Word.fromHex(messageHex);
    const { address: receiver } = await walletB.createNewWallet();
    await walletA.createNewWallet();
    const sender = await walletA.importPrivateKey(serialized, 'Falcon test');

    const signed = await walletA.signAccountWord(sender, messageHex);
    const schemeTag = key.sign(message).serialize()[0]!;
    const signature = Signature.deserialize(Buffer.concat([Buffer.of(schemeTag), Buffer.from(signed.slice(2), 'hex')]));
    expect(key.publicKey().verify(message, signature)).toBe(true);
    expect(key.publicKey().verify(Word.fromHex(`0x${'02'.repeat(32)}`), signature)).toBe(false);

    await midenCli.init();
    const faucet = await midenCli.createFaucet();
    await midenCli.mint(faucet, sender, funding, 'public');
    await midenCli.fundAccountForFees(receiver);
    await waitForPendingNoteTotal(walletA.page, token, funding, balanceWait);
    await walletA.claimAllNotes(120_000);
    await waitForVaultBalance(walletA.page, token, funding, balanceWait);

    await walletA.setDelegateProofEnabled(path === 'delegate');
    const armedAt = await walletA.page.evaluate(() => Date.now());
    await walletA.sendTokens({
      recipientAddress: receiver,
      tokenSymbol: token,
      amount: '10',
      isPrivate: path === 'delegate'
    });

    const proof = async () =>
      (await readRealmMarkers(walletA.page, 'offscreen'))
        .find(marker => marker.ts >= armedAt && marker.line.includes('path='))?.line;
    await expect.poll(proof, { timeout: 30_000 }).toBeDefined();
    expect(await proof()).toMatch(new RegExp(`path=${path} duration_ms=[\\d.]+`));
    await waitForPendingNoteTotal(walletB.page, token, amount, balanceWait);
    await waitForVaultDebit(walletA.page, token, funding, amount, balanceWait);
    await walletB.claimAllNotes(120_000);
    await waitForVaultBalance(walletB.page, token, amount, balanceWait);
  });
}
