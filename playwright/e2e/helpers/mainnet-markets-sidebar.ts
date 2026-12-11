import { expect, type Page } from '@playwright/test';

import { importWallet } from './import-wallet';

export async function openMainnetMarketsSidebar(page: Page, extensionId: string): Promise<void> {
  const seed = process.env.E2E_MAINNET_PLAIN_SEED?.trim();
  if (process.env.E2E_NETWORK !== 'mainnet' || !seed) throw new Error('The mainnet Markets account is required');
  await importWallet(page.context(), extensionId, seed.split(/\s+/));
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
}
