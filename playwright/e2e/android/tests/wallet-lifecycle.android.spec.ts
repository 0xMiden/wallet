import { expect, test } from '../fixtures/two-emulators';

test.describe('Wallet Lifecycle (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('creates two distinct wallets and survives lock/unlock on wallet A', async ({ walletA, walletB, steps }) => {
    let addressA: string;
    let addressB: string;

    await steps.step('create_wallets', async () => {
      const a = await walletA.createNewWallet();
      const b = await walletB.createNewWallet();
      addressA = a.address;
      addressB = b.address;

      expect(addressA).toMatch(/^m(tst|dev|lcl)/);
      expect(addressB).toMatch(/^m(tst|dev|lcl)/);
      expect(addressA).not.toBe(addressB);
    });

    await steps.step(
      'lock_and_unlock_wallet_a',
      async () => {
        await walletA.lockWallet();
        await walletA.unlockWallet();
        await walletA.waitFor('[data-testid="explore-page"]', { timeoutMs: 30_000 });
        expect(await walletA.getAccountAddress()).toBe(addressA!);
      },
      {
        captureStateFrom: [{ target: walletA, label: 'A' }],
        screenshotWallets: [{ target: walletA, label: 'A' }]
      }
    );
  });
});
