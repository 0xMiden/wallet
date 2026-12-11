import { expect, type Page } from '@playwright/test';

import { pendingNoteTotal, vaultReadingOfCurrentAccount, walletDiscoveredNativeFaucetId } from './balance-truth';
import { syncedSince } from './dapp-gates';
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
        const reading = await vaultReadingOfCurrentAccount(page, []);
        if (!syncedSince(reading, restoredAfter) || (await pendingNoteTotal(page, 'USDCX')) !== 0n) return false;
        nativeFaucetId = (await walletDiscoveredNativeFaucetId(page)) ?? '';
        return Boolean(nativeFaucetId);
      },
      {
        timeout: 90_000,
        message: 'The restored account must sync, settle pending USDCx, and discover its native faucet'
      }
    )
    .toBe(true);
  return nativeFaucetId;
}
