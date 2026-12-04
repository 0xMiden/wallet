import type { Page } from '@playwright/test';

import { BridgedReceiveTransaction, type ITransaction } from '../../src/lib/miden/db/types';
import { TEST_TOKEN_IMIDEN } from '../../src/lib/miden/swap/testing/registry';
import { loadMidenSdk } from '../e2e/helpers/dapp-confirm';
import { importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';

const rowId = 'mock-bridge-wallet-reply';
const legacyError = 'opaque RPC payload fixture';
const guidance = 'The connected wallet did not return a result. Check your wallet activity before trying again.';

async function seedUnconfirmedReceive(page: Page, accountId: string) {
  const { AccountId } = await loadMidenSdk();
  const faucetId = AccountId.fromBech32(TEST_TOKEN_IMIDEN.faucetId).toString();
  const bridge = new BridgedReceiveTransaction(accountId, 1900000n, faucetId, 'epoch', '', '2', 'USDC', '1.9', 'USDC');
  const row: ITransaction = {
    ...bridge,
    id: rowId,
    error: legacyError,
    rawError: legacyError,
    extraInputs: {
      ...bridge.extraInputs,
      phase: 'failed',
      error: legacyError,
      errorId: 'bridgeWalletReplyUnconfirmed'
    }
  };

  await page.evaluate(
    saved =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('TridentMain');
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(new Error('Could not open the mock transaction store'));
        open.onsuccess = () => {
          const db = open.result;
          try {
            const transaction = db.transaction('transactions', 'readwrite');
            transaction.oncomplete = () => {
              db.close();
              resolve();
            };
            transaction.onabort = () => {
              db.close();
              reject(new Error('Could not commit the mock bridge receipt'));
            };
            transaction.objectStore('transactions').add(saved);
          } catch (error) {
            db.close();
            reject(error);
          }
        };
      }),
    row
  );
}

test.use({ extensionHeadless: true, trace: 'off', screenshot: 'off', video: 'off' });

test('cold Activity shows an unconfirmed Epoch wallet reply in both themes', async ({
  extensionContext,
  extensionId
}, info) => {
  test.setTimeout(300_000);
  await extensionContext.route(/^https?:\/\//, route => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost', '[::1]'].includes(hostname) ? route.continue() : route.abort();
  });
  await extensionContext.routeWebSocket(/^wss?:\/\//, route => route.close());
  await importWallet(extensionContext, extensionId);

  const fullpage = `chrome-extension://${extensionId}/fullpage.html`;
  const seedPage = await extensionContext.newPage();
  await seedPage.goto(`${fullpage}#/receive`, { waitUntil: 'domcontentloaded' });
  const address = seedPage.getByTestId('receive-address-full');
  await expect(address).toBeVisible({ timeout: 30_000 });
  const accountId = (await address.textContent())?.trim();
  if (!accountId) throw new Error('Mock wallet receive address is missing');
  await seedUnconfirmedReceive(seedPage, accountId);

  for (const theme of ['light', 'dark'] as const) {
    await seedPage.evaluate(value => localStorage.setItem('theme_setting', value), theme);
    const cold = await extensionContext.newPage();
    await cold.setViewportSize({ width: 390, height: 844 });
    await cold.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme === 'dark' ? 'light' : 'dark' });
    await cold.goto(`${fullpage}#/history-details/${rowId}`, { waitUntil: 'domcontentloaded' });
    await expect(cold.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
    const receipt = cold.getByTestId('command-workbench');
    await expect(receipt).toHaveCSS('background-color', theme === 'dark' ? 'rgb(25, 25, 25)' : 'rgb(255, 255, 255)');
    await expect(receipt.getByTestId('history-status-pill')).toHaveText('Not confirmed', { timeout: 30_000 });
    const message = receipt.getByText(guidance, { exact: true });
    await expect(message).toBeVisible();
    await expect(receipt.getByText(legacyError, { exact: true })).toHaveCount(0);
    await message.scrollIntoViewIfNeeded();
    await cold.evaluate(() => document.fonts.ready);
    await cold.screenshot({ path: info.outputPath(`command-bridge-unconfirmed-${theme}.png`), scale: 'css' });
    await cold.close();
  }
});
