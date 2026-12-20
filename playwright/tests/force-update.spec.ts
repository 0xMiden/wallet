import type { BrowserContext } from '@playwright/test';

import type { BridgeConfigDocument } from '../e2e/helpers/fake-bridge-config';
import { setEligibilityFixtureConfig } from '../e2e/helpers/feature-eligibility';
import {
  BRIDGE_CONFIG_STORAGE_KEYS,
  FORCE_UPDATE_CURRENT_VERSION,
  forceUpdateDocument
} from '../e2e/helpers/force-update-config';
import { expect, test } from '../fixtures/extension';

async function routeBridgeConfig(context: BrowserContext, doc: BridgeConfigDocument): Promise<void> {
  await setEligibilityFixtureConfig(doc);
  await context.route(
    url =>
      /\/(testnet|mainnet|devnet|localnet)\.json$/.test(url.pathname) &&
      (url.origin === 'https://raw.githubusercontent.com' ||
        url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost'),
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(doc)
      })
  );
}

async function clearBridgeConfigStorage(context: BrowserContext): Promise<void> {
  const serviceWorker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await serviceWorker.evaluate(
    async keys => {
      await chrome.storage.local.remove(keys);
    },
    [...BRIDGE_CONFIG_STORAGE_KEYS]
  );
}

test('blocks sideloaded Chrome extension behind manual instructions across fullpage and confirm', async ({
  extensionContext,
  extensionId
}) => {
  await routeBridgeConfig(extensionContext, forceUpdateDocument(9999, ['99.0.0']));
  await clearBridgeConfigStorage(extensionContext);

  const fullpage = await extensionContext.newPage();
  await fullpage.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

  const gate = fullpage.getByTestId('force-update-gate');
  await expect(gate).toBeVisible({ timeout: 30_000 });
  await expect(gate).toHaveAttribute('role', 'alertdialog');
  await expect(gate).toHaveAttribute('aria-modal', 'true');
  await expect(gate).toHaveAttribute('data-required-version', '99.0.0');
  await expect(gate).toContainText('Update required');
  await expect(gate).toContainText('Install version 99.0.0 or newer to continue using your wallet.');
  await expect(fullpage.getByTestId('force-update-action')).toHaveCount(0);
  await expect(fullpage.getByTestId('update-notification-card')).toHaveCount(0);
  await expect(fullpage.getByRole('button', { name: /dismiss/i })).toHaveCount(0);
  await expect(fullpage.getByTestId('onboarding-welcome')).toHaveCount(0);

  await fullpage.keyboard.press('Escape');
  await expect(gate).toBeVisible();

  const confirmPage = await extensionContext.newPage();
  await confirmPage.goto(`chrome-extension://${extensionId}/confirm.html`, { waitUntil: 'domcontentloaded' });
  const confirmGate = confirmPage.getByTestId('force-update-gate');
  await expect(confirmGate).toBeVisible({ timeout: 30_000 });
  await expect(confirmGate).toHaveAttribute('data-required-version', '99.0.0');
  await expect(confirmPage.getByTestId('force-update-action')).toHaveCount(0);
});

test('shows Chrome restart CTA for staged updates and suppresses the soft update banner', async ({
  extensionContext,
  extensionId
}) => {
  await routeBridgeConfig(extensionContext, forceUpdateDocument(9999, ['99.0.0']));
  await clearBridgeConfigStorage(extensionContext);

  const page = await extensionContext.newPage();
  await page.addInitScript(() => {
    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'chrome',
      currentVersion: '1.16.0',
      availableVersion: '99.0.0',
      summary: 'Critical security fix.',
      urgency: 'critical'
    };
    (
      window as unknown as { __FORCE_UPDATE_ACTIONS__: Array<{ platform: string; forced?: boolean }> }
    ).__FORCE_UPDATE_ACTIONS__ = [];
    window.addEventListener('miden:e2e-update-action', event => {
      const detail = (event as CustomEvent<{ platform: string; forced?: boolean }>).detail;
      (
        window as unknown as { __FORCE_UPDATE_ACTIONS__: Array<{ platform: string; forced?: boolean }> }
      ).__FORCE_UPDATE_ACTIONS__.push(detail);
    });
  });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

  const gate = page.getByTestId('force-update-gate');
  await expect(gate).toBeVisible({ timeout: 30_000 });
  await expect(gate).toContainText('Update to version 99.0.0 or newer to continue using your wallet.');
  await expect(page.getByTestId('update-notification-card')).toHaveCount(0);

  const actionButton = page.getByTestId('force-update-action');
  await expect(actionButton).toContainText('Restart to update');
  await actionButton.click();

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __FORCE_UPDATE_ACTIONS__: Array<{ platform: string; forced?: boolean }> })
            .__FORCE_UPDATE_ACTIONS__
      )
    )
    .toEqual([{ platform: 'chrome', forced: true }]);
});

test('allows onboarding when currentVersion meets every hard breakpoint', async ({ extensionContext, extensionId }) => {
  await routeBridgeConfig(extensionContext, forceUpdateDocument(10000, [FORCE_UPDATE_CURRENT_VERSION]));
  await clearBridgeConfigStorage(extensionContext);

  const page = await extensionContext.newPage();
  await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

  const serviceWorker = extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker'));
  await expect
    .poll(async () => {
      return serviceWorker.evaluate(async () => {
        const items = await chrome.storage.local.get(['bridge_config_v1:testnet', 'bridge_config_derived_v2:testnet']);
        const cache = items['bridge_config_v1:testnet'] as { body?: { version?: unknown } } | undefined;
        const derived = items['bridge_config_derived_v2:testnet'] as { version?: unknown } | undefined;
        return cache?.body?.version === 10000 && derived?.version === 10000;
      });
    })
    .toBe(true);

  await expect(page.getByTestId('onboarding-welcome')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('force-update-gate')).toHaveCount(0);
});
