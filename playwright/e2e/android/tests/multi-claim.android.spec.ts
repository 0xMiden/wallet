import { expect, test } from '../fixtures/two-emulators';

test.describe('Multi-Note Claim (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('claims three pending public notes via Accept All', async ({ walletA, midenCli, steps, timeline }) => {
    let addressA: string;
    let faucetId: string;

    await steps.step('create_wallet', async () => {
      const a = await walletA.createNewWallet();
      addressA = a.address;
    });

    await steps.step('mint_three_notes', async () => {
      await midenCli.init();
      faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, addressA!, 50_000_000_000, 'public');
      await midenCli.mint(faucetId, addressA!, 30_000_000_000, 'public');
      await midenCli.mint(faucetId, addressA!, 20_000_000_000, 'public');
      await midenCli.sync();
    });

    await steps.step('claim_all_three_notes', async () => {
      await walletA.claimAllNotes(420_000, [faucetId!]);
    });

    await steps.step(
      'verify_combined_balance',
      async () => {
        const balance = await walletA.waitForBalanceAbove(999, 180_000, timeline, 'TST');
        expect(balance).toBeGreaterThanOrEqual(1000);
      },
      {
        captureStateFrom: [{ target: walletA, label: 'A' }],
        screenshotWallets: [{ target: walletA, label: 'A' }]
      }
    );
  });
});
