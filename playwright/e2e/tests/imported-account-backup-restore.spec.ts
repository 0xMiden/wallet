import { randomBytes } from 'node:crypto';

import { AuthSecretKey, Signature, Word } from '@miden-sdk/miden-sdk';

import { expect, test } from '../fixtures/two-wallets';
import { waitForPendingNoteTotal, waitForVaultBalance, waitForVaultDebit } from '../helpers/balance-truth';

const WALLET_PASSWORD = 'Test1234!Wallet';
const FILE_PASSWORD = 'Backup1234!File';
const RESTORED_PASSWORD = 'Restored1234!';
const IMPORTED_ACCOUNT_NAME = 'Restored signer';
const CHALLENGE_WORD = `0x${Array.from({ length: 32 }, (_, index) =>
  ((index * 17 + 3) & 0xff).toString(16).padStart(2, '0')
).join('')}`;

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('an encrypted wallet file restores an imported Falcon account that can spend', async ({ walletA, walletB, midenCli }) => {
  test.setTimeout(660_000);
  const privateKeySeed = randomBytes(32);
  const balanceWait = { decimals: 8, timeoutMs: 120_000 };
  const funding = 100_000_000_000n;
  const amount = 1_000_000_000n;
  const key = AuthSecretKey.rpoFalconWithRNG(privateKeySeed);
  const privateKey = Buffer.from(key.serialize()).toString('hex');

  try {
    // A plain off-chain wallet on purpose: nothing here is guardian-specific, and
    // this suite is Tier-1 and deliberately brings up no guardian, so a guardian
    // wallet can never finish onboarding here (the endpoint card stays Offline).
    const { address: recipient } = await walletA.createNewWallet(WALLET_PASSWORD);
    const sourceAccountId = await walletA.importPrivateKey(privateKey, IMPORTED_ACCOUNT_NAME);

    await midenCli.init();
    const faucet = await midenCli.createFaucet();
    await midenCli.mint(faucet, sourceAccountId, funding, 'public');
    await waitForPendingNoteTotal(walletA.page, 'TST', funding, balanceWait);
    await walletA.claimAllNotes(120_000);
    await waitForVaultBalance(walletA.page, 'TST', funding, balanceWait);

    const backupPath = await walletA.exportEncryptedWalletFile({
      walletPassword: WALLET_PASSWORD,
      filePassword: FILE_PASSWORD,
      fileName: 'imported-account-restore'
    });

    await walletB.restoreEncryptedWalletFile({
      backupPath,
      filePassword: FILE_PASSWORD,
      newWalletPassword: RESTORED_PASSWORD
    });

    const restoredAccountId = await walletB.findAccountByName(IMPORTED_ACCOUNT_NAME);
    expect(restoredAccountId).toBe(sourceAccountId);

    await walletB.selectAccount(restoredAccountId);
    expect(await walletB.getAccountAddress()).toBe(sourceAccountId);
    const signed = await walletB.signAccountWord(restoredAccountId, CHALLENGE_WORD);
    const message = Word.fromHex(CHALLENGE_WORD);
    const schemeTag = key.sign(message).serialize()[0]!;
    const signature = Signature.deserialize(Buffer.concat([Buffer.of(schemeTag), Buffer.from(signed.slice(2), 'hex')]));
    expect(key.publicKey().verify(message, signature)).toBe(true);
    await waitForVaultBalance(walletB.page, 'TST', funding, balanceWait);
    await walletB.sendTokens({ recipientAddress: recipient, tokenSymbol: 'TST', amount: '10', isPrivate: false });
    await waitForVaultDebit(walletB.page, 'TST', funding, amount, balanceWait);
    await walletA.selectAccount(recipient);
    await waitForPendingNoteTotal(walletA.page, 'TST', amount, balanceWait);
  } finally {
    privateKeySeed.fill(0);
  }
});
