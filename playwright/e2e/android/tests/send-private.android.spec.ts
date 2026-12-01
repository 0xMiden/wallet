import { expect, test } from '../fixtures/two-emulators';

test.describe('Private Note Send (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('wallet A sends tokens privately to wallet B', async ({ walletA, walletB, midenCli, steps, timeline }) => {
    let addressA: string;
    let addressB: string;
    let faucetId: string;

    await steps.step('create_wallets', async () => {
      const a = await walletA.createNewWallet();
      const b = await walletB.createNewWallet();
      addressA = a.address;
      addressB = b.address;
    });

    await steps.step('deploy_and_fund', async () => {
      await midenCli.init();
      faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, addressA!, 100_000_000_000, 'public');
      await midenCli.sync();
    });

    await steps.step('claim_notes_wallet_a', async () => {
      await walletA.claimAllNotes(180_000, [faucetId!]);
    });

    await steps.step(
      'verify_balance_wallet_a',
      async () => {
        const balance = await walletA.waitForBalanceAbove(999, 120_000, timeline, 'TST');
        expect(balance).toBeGreaterThanOrEqual(1000);
      },
      {
        captureStateFrom: [{ target: walletA, label: 'A' }]
      }
    );

    await steps.step(
      'send_private_note_a_to_b',
      async () => {
        await walletA.sendTokens({
          recipientAddress: addressB!,
          amount: '250',
          tokenSymbol: 'TST',
          isPrivate: true
        });
      },
      {
        screenshotWallets: [{ target: walletA, label: 'A' }]
      }
    );

    await steps.step('claim_notes_wallet_b', async () => {
      // Wallet B has only received the test asset so far; fund it for native claim fees first.
      await midenCli.fundAccountForFees(addressB!);
      await midenCli.sync();
      await walletB.claimAllNotes(180_000, [faucetId!]);
    });

    await steps.step(
      'verify_receipt_wallet_b',
      async () => {
        const balance = await walletB.waitForBalanceAbove(249, 180_000, timeline, 'TST');
        expect(balance).toBeGreaterThanOrEqual(250);
      },
      {
        captureStateFrom: [
          { target: walletA, label: 'A' },
          { target: walletB, label: 'B' }
        ],
        screenshotWallets: [
          { target: walletA, label: 'A' },
          { target: walletB, label: 'B' }
        ]
      }
    );
  });
});
