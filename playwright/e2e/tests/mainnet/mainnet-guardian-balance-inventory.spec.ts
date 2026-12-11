import { writeFileSync } from 'node:fs';

import { expect, test } from '../../fixtures/two-wallets';
import { vaultBalanceByFaucetId, walletDiscoveredNativeFaucetId } from '../../helpers/balance-truth';
import { restoreMainnetLoopGuardian } from '../../helpers/mainnet-loop-wallet';

test.use({ injectFeeFaucet: false });
test('read the existing mainnet Guardian vault without submitting a transaction', async ({ walletA }) => {
  const keyPair = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR;
  const snapshotFile = process.env.GUARDIAN_BALANCE_SNAPSHOT_FILE;
  if (process.env.E2E_NETWORK !== 'mainnet' || !keyPair || !snapshotFile) {
    throw new Error('A read-only mainnet Guardian snapshot must be configured');
  }
  await restoreMainnetLoopGuardian(walletA, keyPair);
  await expect.poll(() => walletDiscoveredNativeFaucetId(walletA.page), { timeout: 60_000 }).not.toBeNull();
  const faucet = await walletDiscoveredNativeFaucetId(walletA.page);
  if (!faucet) throw new Error('Native fee asset was not discovered');
  const balance = await vaultBalanceByFaucetId(walletA.page, faucet);
  const account = await walletA.getAccountAddress();
  writeFileSync(snapshotFile, JSON.stringify({ at: new Date().toISOString(), account, faucet, amount: String(balance) }), {
    mode: 0o600
  });
});
