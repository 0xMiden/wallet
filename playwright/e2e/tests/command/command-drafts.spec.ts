import type { Locator } from '@playwright/test';

import { IS_LOCALNET } from '../../config/environments';
import { expect, test } from '../../fixtures/two-wallets';

/** 0 when the open panel hangs 8px off the control and keeps the 16px page margin. */
async function attachmentError(control: Locator): Promise<number> {
  const viewportWidth = control.page().viewportSize()?.width ?? null;
  return control.evaluate((element, widthFromViewport) => {
    const panel = document.querySelector('[data-command-popover]');
    if (!element.isConnected || !(panel instanceof HTMLElement) || !panel.isConnected) return 1_000;
    const controlRect = element.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const belowGap = panelRect.top - controlRect.bottom;
    const aboveGap = controlRect.top - panelRect.bottom;
    const verticalError = Math.min(Math.abs(belowGap - 8), Math.abs(aboveGap - 8));
    const width = widthFromViewport ?? window.innerWidth;
    const margin = 16;
    const fitsAtLeft = controlRect.left >= margin && controlRect.left + panelRect.width <= width - margin;
    if (fitsAtLeft) return Math.max(verticalError, Math.abs(panelRect.left - controlRect.left));
    const center = controlRect.left + controlRect.width / 2;
    const centerInside = center >= panelRect.left - 1 && center <= panelRect.right + 1;
    const insideMargin = panelRect.left >= margin - 1 && panelRect.right <= width - margin + 1;
    return centerInside && insideMargin ? verticalError : 1_000;
  }, viewportWidth);
}

test.describe('Command Send drafts and pickers in the existing localnet E2E job', () => {
  test.skip(!IS_LOCALNET, 'isolated localnet account only; do not add faucet grants to public-network jobs');

  test('two fullpage tabs isolate unsigned Send amounts and a reload clears the first tab', async ({ walletA }) => {
    test.setTimeout(180_000);
    const { address } = await walletA.createNewWallet();
    await walletA.navigateTo('/send');
    const first = walletA.page.getByTestId('command-shell').getByTestId('command-workbench');
    const firstComposer = first.getByTestId('command-send-composer');
    await expect(firstComposer).toBeVisible();
    await firstComposer.getByTestId('send-recipient-input').fill(address);
    await firstComposer.getByTestId('send-amount-input').fill('1.234500');

    const secondTab = await walletA.page.context().newPage();
    try {
      await secondTab.goto(`chrome-extension://${walletA.extensionId}/fullpage.html#/send`);
      const secondComposer = secondTab
        .getByTestId('command-shell')
        .getByTestId('command-workbench')
        .getByTestId('command-send-composer');
      await expect(secondComposer).toBeVisible({ timeout: 30_000 });
      await expect(secondComposer.getByTestId('send-recipient-input')).toHaveValue('');
      await expect(secondComposer.getByTestId('send-amount-input')).toHaveValue('');
      await expect(firstComposer.getByTestId('send-recipient-input')).toHaveValue(address);
      await expect(firstComposer.getByTestId('send-amount-input')).toHaveValue('1.234500');
      await walletA.page.reload();
      await expect(first.getByTestId('command-send-composer')).toBeVisible({ timeout: 30_000 });
      await expect(first.getByTestId('send-amount-input')).toHaveValue('');
      await expect(first.getByTestId('command-footer').getByTestId('command-send-review')).toBeDisabled();
    } finally {
      await secondTab.close();
    }
  });

  test('Command pickers open as dropdowns under their control, never as bottom sheets', async ({ walletA }) => {
    test.setTimeout(180_000);
    await walletA.createNewWallet();
    const page = walletA.page;
    const sheet = page.locator('[data-slot="drawer-content"]');
    const dropdown = page.locator('[data-command-popover]');

    await walletA.navigateTo('/send');
    const composer = page.getByTestId('command-shell').getByTestId('command-send-composer');
    await expect(composer).toBeVisible({ timeout: 30_000 });
    const addressBook = composer.getByTestId('send-address-book');
    await addressBook.click();
    await expect.poll(() => attachmentError(addressBook)).toBeLessThanOrEqual(1);
    await expect(dropdown).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dropdown).toHaveCount(0);

    await walletA.navigateTo('/receive');
    const picker = page.getByTestId('command-shell').getByTestId('receive-asset-picker');
    await expect(picker).toBeVisible({ timeout: 30_000 });
    await picker.click();
    await expect.poll(() => attachmentError(picker)).toBeLessThanOrEqual(1);
    await expect(dropdown).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dropdown).toHaveCount(0);
    await expect(picker).toBeFocused();
  });
});
