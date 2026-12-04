import { getEnvironmentConfig } from '../../config/environments';
import { test } from '../../fixtures/testnet-deposit-address';
import {
  expectDepositForm,
  expectNoDepositModeRow,
  expectRelayOrigin,
  openDepositPage,
  setDepositWithoutWallet
} from '../../helpers/deposit-address-ui';
import { forgetFixtureConfig } from '../../helpers/feature-eligibility';

/**
 * `resolveDepositMode` (`lib/settings/deposit-mode.ts`) as the user sees it on the Deposit page and in Settings >
 * Advanced: the document's `deposit.defaultMode` applies; the "Deposit without connecting a wallet" row shows only
 * while `deposit.userSelectable` is true; the stored choice applies only then; and `deposit-address` falls back to
 * `connect-wallet` when the account has no relay source (here: the document turns the relay off).
 *
 * The specs send no transaction on Sepolia and no Miden transaction past the wallet's creation, so they need no funds
 * and run without `E2E_TESTNET_RELAY_EVM_KEY`.
 */

const GUARDIAN_URL = getEnvironmentConfig().guardianUrl;

test.describe.configure({ mode: 'serial', timeout: 600_000 });

test.describe('the default is deposit-address and the user cannot change it', () => {
  test.use({ depositDocument: { relay: true, deposit: { defaultMode: 'deposit-address', userSelectable: false } } });

  test('the Deposit page shows the deposit-address form and Advanced shows no row', async ({
    walletA,
    depositAddress
  }) => {
    await walletA.createGuardianWallet(GUARDIAN_URL);
    expectRelayOrigin(walletA, depositAddress.origin);
    await expectDepositForm(await openDepositPage(walletA), 'deposit-address');
    await expectNoDepositModeRow(walletA);
  });
});

test.describe('the default is connect-wallet and the user can change it', () => {
  test.use({ depositDocument: { relay: true, deposit: { defaultMode: 'connect-wallet', userSelectable: true } } });

  test('the row moves the Deposit page between the forms, and a non-selectable document ignores the choice', async ({
    walletA,
    depositAddress
  }) => {
    await walletA.createGuardianWallet(GUARDIAN_URL);
    expectRelayOrigin(walletA, depositAddress.origin);
    const page = await openDepositPage(walletA);
    await expectDepositForm(page, 'connect-wallet');

    await setDepositWithoutWallet(walletA, true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectDepositForm(page, 'deposit-address');

    await setDepositWithoutWallet(walletA, false);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectDepositForm(page, 'connect-wallet');

    // The user's choice stays stored, but a document that makes the setting not selectable takes it out of effect.
    await setDepositWithoutWallet(walletA, true);
    depositAddress.serve({ relay: true, deposit: { defaultMode: 'connect-wallet', userSelectable: false } });
    await forgetFixtureConfig(page, 'testnet');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectDepositForm(page, 'connect-wallet');
    await expectNoDepositModeRow(walletA);
  });
});

test.describe('the default is deposit-address but the relay is off', () => {
  test.use({ depositDocument: { relay: false, deposit: { defaultMode: 'deposit-address', userSelectable: false } } });

  test('the account has no relay source, so the Deposit page falls back to connect-wallet', async ({ walletA }) => {
    await walletA.createGuardianWallet(GUARDIAN_URL);
    await expectDepositForm(await openDepositPage(walletA), 'connect-wallet');
  });
});
