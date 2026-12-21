import { deadlineIn } from '../../helpers/dapp-cells';
import { createAccount, currentAccount, selectAccount } from '../../helpers/dapp-mobile-wallet';
import { expect, test } from '../fixtures/two-emulators';

test.describe('Multi-Account Balance Isolation (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('creates a second account, mints independent balance, and verifies account isolation', async ({
    walletA,
    midenCli,
    steps,
    timeline
  }) => {
    let address1: string;
    let address2: string;
    let faucetId: string;

    await steps.step('create_primary_wallet', async () => {
      const a = await walletA.createNewWallet();
      address1 = a.address;
    });

    await steps.step('fund_account_1', async () => {
      await midenCli.init();
      faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, address1!, 100_000_000_000, 'public');
      await midenCli.sync();
      await walletA.claimAllNotes(180_000, [faucetId]);
      const balance1 = await walletA.waitForBalanceAbove(999, 120_000, timeline, 'TST', address1!);
      expect(balance1).toBeGreaterThanOrEqual(1000);
    });

    await steps.step('create_and_fund_account_2', async () => {
      address2 = await createAccount(walletA, 'off-chain');
      expect(address2).toMatch(/^m(tst|dev|lcl)/);
      expect(address2).not.toBe(address1!);

      await midenCli.mint(faucetId!, address2, 200_000_000_000, 'public');
      await midenCli.fundAccountForFees(address2);
      await midenCli.sync();

      await selectAccount(walletA, address2, deadlineIn(60_000, 'select account 2'));
      expect(await currentAccount(walletA)).toBe(address2);
      await walletA.claimAllNotes(180_000, [faucetId!]);
      const balance2 = await walletA.waitForBalanceAbove(1999, 180_000, timeline, 'TST', address2);
      expect(balance2).toBeGreaterThanOrEqual(2000);
    });

    await steps.step(
      'switch_back_and_verify_account_isolation',
      async () => {
        await selectAccount(walletA, address1!, deadlineIn(60_000, 'select account 1'));
        expect(await currentAccount(walletA)).toBe(address1!);
        const balance1After = await walletA.waitForBalanceAbove(999, 60_000, timeline, 'TST', address1!);
        expect(balance1After).toBeGreaterThanOrEqual(1000);
        expect(balance1After).toBeLessThan(1500);
        expect(await walletA.getBalance('TST', address2!)).toBeGreaterThanOrEqual(2000);
      },
      {
        captureStateFrom: [{ target: walletA, label: 'A' }],
        screenshotWallets: [{ target: walletA, label: 'A' }]
      }
    );
  });
});
