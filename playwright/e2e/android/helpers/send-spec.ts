import type { AndroidWalletPage } from './android-wallet-page';
import type { TestStepRunner } from '../../harness/test-step';
import type { TimelineRecorder } from '../../harness/timeline-recorder';
import { toBaseUnits } from '../../helpers/balance-truth';
import { readRows, waitForMobileSendOutput } from '../../helpers/dapp-mobile-wallet';
import type { MidenCli } from '../../helpers/miden-cli';
import { expect } from '../fixtures/two-emulators';

export interface AndroidSendSpecFixtures {
  walletA: AndroidWalletPage;
  walletB: AndroidWalletPage;
  midenCli: MidenCli;
  steps: TestStepRunner;
  timeline: TimelineRecorder;
}

export interface AndroidSendSpecOptions {
  sendStepName: string;
  amount: string;
  visibility: 'private' | 'public';
}

/** Run the shared seven-step Android token send flow for the given visibility and amount. */
export async function runAndroidSendSpec(
  { walletA, walletB, midenCli, steps, timeline }: AndroidSendSpecFixtures,
  { sendStepName, amount, visibility }: AndroidSendSpecOptions
): Promise<void> {
  const expectedAmount = Number(amount);
  if (!Number.isFinite(expectedAmount) || expectedAmount <= 1) {
    throw new Error(`runAndroidSendSpec: expected amount > 1, got ${amount}`);
  }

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
    sendStepName,
    async () => {
      const previousIds = new Set((await readRows(walletA, undefined, { type: 'send' })).map(row => row.id));
      await walletA.sendTokens({
        recipientAddress: addressB!,
        amount,
        tokenSymbol: 'TST',
        isPrivate: visibility === 'private'
      });
      await waitForMobileSendOutput(walletA, {
        sender: addressA!,
        recipient: addressB!,
        amount: toBaseUnits(amount, 8),
        visibility,
        previousIds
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
      const balance = await walletB.waitForBalanceAbove(expectedAmount - 1, 180_000, timeline, 'TST');
      expect(balance).toBeGreaterThanOrEqual(expectedAmount);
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
}
