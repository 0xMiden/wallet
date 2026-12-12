import { expect, type BrowserContext, type Page } from '@playwright/test';

import { openImportTypeScreen } from './onboarding-entry';
import { passImportConfirmation } from './onboarding-confirmation';
import { dismissTelemetryConsent } from './telemetry-consent';

export const IMPORTED_WALLET_PASSWORD = 'Password123!';
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(' ');

/** Drive onboarding from a fullpage onto the create-password screen of a seed-phrase import. */
export async function openCreatePasswordForImport(page: Page, seed = SEED): Promise<void> {
  await openImportTypeScreen(page, 30_000, 15_000);
  await page.getByTestId('import-type-seed-phrase').click();
  await page.getByTestId('import-seed-phrase').waitFor({ timeout: 15_000 });
  const firstWord = page.locator('#seed-phrase-input-0');
  await firstWord.waitFor({ state: 'visible', timeout: 15_000 });
  for (const [slot, word] of seed.entries()) {
    await page.locator(`#seed-phrase-input-${slot}`).fill(word);
  }
  // Fill logs its argument on failure. Keep the recovery phrase inside the paste event.
  await firstWord.evaluate((input, phrase) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', phrase);
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, seed.join(' '));
  await page.getByRole('button', { name: /continue/i }).click();
  await expect(page).toHaveURL(/create-password/);
}

/**
 * Import a public wallet through fullpage onboarding and close the temporary page on every outcome.
 * Budget: welcome 30s + notice 30s + select-type 15s + seed-phrase 15s + create-password 10s +
 * recovery-method 15s + confirmation 30s + telemetry-consent 40s + open-wallet 30s = 215s.
 */
export async function importWallet(extensionContext: BrowserContext, extensionId: string, seed = SEED): Promise<void> {
  const page = await extensionContext.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });
    await openCreatePasswordForImport(page, seed);
    await page.locator('input[placeholder="Enter password"]').first().fill(IMPORTED_WALLET_PASSWORD);
    await page.locator('input[placeholder="Enter password again"]').first().fill(IMPORTED_WALLET_PASSWORD);
    await page.getByRole('button', { name: /continue/i }).click();
    await page.getByTestId('import-recovery-method').waitFor({ timeout: 15_000 });
    await page.getByText(/import public account/i).click();
    // A public import creates an account when none exists, so it waits for the reused-phrase acknowledgement.
    await page.getByTestId('reused-phrase-acknowledge').click();
    await page.getByRole('button', { name: /continue/i }).click();
    await passImportConfirmation(page, 30_000);
    // Onboarding gained a consent screen between the confirmation and the handoff, so this
    // driver has to clear it before waiting for a post-onboarding surface.
    await dismissTelemetryConsent(page, { timeoutMs: 30_000 });
    // The wallet is Ready once the side-panel handoff offers to open it; callers open their own page.
    await expect(page.getByRole('button', { name: /open wallet/i })).toBeVisible({ timeout: 30_000 });
  } catch (error) {
    await page.close().catch(() => undefined);
    throw error;
  }
  await page.close();
}
