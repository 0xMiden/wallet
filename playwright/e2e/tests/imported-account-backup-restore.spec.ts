import { AuthSecretKey, Signature, Word } from '@miden-sdk/miden-sdk';

import { expect, test } from '../fixtures/two-wallets';

const WALLET_PASSWORD = 'Test1234!Wallet';
const FILE_PASSWORD = 'Backup1234!File';
const RESTORED_PASSWORD = 'Restored1234!';
const IMPORTED_ACCOUNT_NAME = 'Restored signer';
const CHALLENGE_WORD = `0x${Array.from({ length: 32 }, (_, index) =>
  ((index * 17 + 3) & 0xff).toString(16).padStart(2, '0')
).join('')}`;

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('an encrypted wallet file restores an imported Falcon account that can sign', async ({ walletA, walletB }) => {
  const privateKeySeed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const key = AuthSecretKey.rpoFalconWithRNG(privateKeySeed);
  const privateKey = Buffer.from(key.serialize()).toString('hex');

  try {
    // A plain off-chain wallet on purpose: nothing here is guardian-specific, and
    // this suite is Tier-1 and deliberately brings up no guardian, so a guardian
    // wallet can never finish onboarding here (the endpoint card stays Offline).
    await walletA.createNewWallet(WALLET_PASSWORD);
    const sourceAccountId = await walletA.importPrivateKey(privateKey, IMPORTED_ACCOUNT_NAME);

    expect(await walletA.signAccountWord(sourceAccountId, CHALLENGE_WORD)).toMatch(/^0x[0-9a-f]+$/i);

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
    const signature = Signature.deserialize(Buffer.from(signed.replace(/^0x/, ''), 'hex'));
    expect(key.publicKey().verify(Word.fromHex(CHALLENGE_WORD), signature)).toBe(true);
  } finally {
    privateKeySeed.fill(0);
  }
});
