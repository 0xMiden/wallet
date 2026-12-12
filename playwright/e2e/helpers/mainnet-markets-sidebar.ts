import { expect, type Page } from '@playwright/test';

import { readSettledCurrentAccountSyncMs, walletDiscoveredNativeFaucetId } from './balance-truth';
import { importWallet } from './import-wallet';

export async function openMainnetMarketsSidebar(page: Page, extensionId: string): Promise<void> {
  const seed = process.env.E2E_MAINNET_PLAIN_SEED?.trim();
  if (process.env.E2E_NETWORK !== 'mainnet' || !seed) throw new Error('The mainnet Markets account is required');
  await importWallet(page.context(), extensionId, seed.split(/\s+/));
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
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
        timeout: 90_000,
        message: 'The restored account must sync, settle pending USDCx, and discover its native faucet'
      }
    )
    .toBe(true);
  return nativeFaucetId;
}
