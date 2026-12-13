import { expect, type Page } from '@playwright/test';

import { readSettledCurrentAccountSyncMs, walletDiscoveredNativeFaucetId } from './balance-truth';
import { PASSWORD, type ChromeWalletPageApi } from './wallet-page';

export const MARKETS_WALLET_PASSWORD = PASSWORD;

export async function openMainnetMarketsSidebar(
  wallet: Pick<ChromeWalletPageApi, 'page' | 'extensionId' | 'recoverGuardianFromHotKey'>
): Promise<void> {
  const keyPair = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR?.trim();
  if (process.env.E2E_NETWORK !== 'mainnet' || !keyPair) {
    throw new Error('The mainnet Guardian Markets account is required');
  }
  await wallet.recoverGuardianFromHotKey(keyPair);
  await wallet.page.goto(`chrome-extension://${wallet.extensionId}/sidepanel.html#/`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(wallet.page.locator('html')).toHaveAttribute('data-network', 'mainnet');
}

export async function waitForMarketsFundingAccount(page: Page, restoredAfter: number): Promise<string> {
  let nativeFaucetId = '';
  await expect
    .poll(
      async () => {
        const faucetId = await walletDiscoveredNativeFaucetId(page);
        if (!faucetId) return false;
        const syncedAtMs = await readSettledCurrentAccountSyncMs(page, faucetId);
        if (syncedAtMs === null || syncedAtMs <= restoredAfter) return false;
        nativeFaucetId = faucetId;
        return true;
      },
      {
        timeout: 240_000,
        message: 'The restored account must sync, settle pending USDCx, and discover its native faucet'
      }
    )
    .toBe(true);
  return nativeFaucetId;
}
