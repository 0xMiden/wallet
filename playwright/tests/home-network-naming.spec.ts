import type { BrowserContext, Page } from '@playwright/test';

import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';
import {
  NATIVE_ASSET_ID_CACHE,
  NATIVE_ASSET_META_CACHE,
  NATIVE_ASSET_SYNCED_ID_CACHE
} from '../../src/lib/miden-chain/native-asset-cache-keys';
import { TEST_TOKEN_IETH } from '../../src/lib/miden/swap/testing/registry';
import { SIDEBAR_SYNC_VAULT_KEY, sidebarVaultProof } from '../../src/lib/extension/sidebar-home-cache';
import type { SyncData } from '../../src/lib/shared/types';

/**
 * Home names no network any more: the pill above its balance card (which used to be a ribbon across
 * the tab bar's corner, and before that a banner above every page) gave way to the mainnet countdown
 * banner, which the remote config switches on. The network pill and its explanation sheet (#875)
 * now draw only on the screens that commit value (`NetworkModeBanner`); their unit suites cover the
 * sheet. This checks the popup's Home at 360x600: the balance card is the first thing, with no pill
 * or network banner above it.
 *
 * Home needs a wallet: import one through fullpage onboarding, then open popup.html in a tab at the
 * popup's size, reporting the tab as the popup view so the app keeps it and lays out as the popup.
 */

async function openPopup(
  extensionContext: BrowserContext,
  extensionId: string,
  locale: string,
  snapshot?: SyncData,
  surface: 'popup' | 'sidepanel' = 'popup'
): Promise<Page> {
  const page = await extensionContext.newPage();
  // The extension fixture launches with no viewport (Playwright's 1280x720), and test.use({ viewport })
  // does not reach it.
  await page.setViewportSize({ width: 360, height: 600 });
  // src/popup.tsx closes any popup.html that is not an action-popup view (and opens the full page
  // instead), and a tab never is one. Report this tab as the popup so the popup's own entry renders.
  await page.addInitScript(() => {
    const getViews = chrome.extension.getViews.bind(chrome.extension);
    chrome.extension.getViews = (properties?: chrome.extension.FetchProperties) =>
      properties?.type === 'popup' ? [window] : getViews(properties);
  });
  if (locale !== 'en') {
    // src/i18n.ts reads the saved 'locale' before the language detector.
    await page.addInitScript(value => localStorage.setItem('locale', value), locale);
  }
  if (snapshot) {
    await page.addInitScript(syncData => {
      const storage = chrome.storage.local;
      storage.get = new Proxy(storage.get, {
        apply: (target, receiver, args) => {
          if (args[0] !== 'miden_sync_data' || typeof args[1] !== 'function') {
            return Reflect.apply(target, receiver, args);
          }
          // Keep the persisted vault steady while a separate service-worker refresh could replace it.
          setTimeout(() => args[1]({ miden_sync_data: syncData }), 250);
          return undefined;
        }
      });
      requestAnimationFrame(function sample() {
        const label = document.querySelector('[data-testid="balance-card-label"]');
        if (label?.getBoundingClientRect().height) {
          const amount = document.querySelector('[data-testid="balance-card-currency"]')?.previousElementSibling;
          document.documentElement.dataset.firstBalance = amount?.textContent ?? '(skeleton)';
        } else {
          requestAnimationFrame(sample);
        }
      });
    }, snapshot);
  }
  await page.goto(`chrome-extension://${extensionId}/${surface}.html`, { waitUntil: 'domcontentloaded' });
  const card = page.getByTestId('balance-card-label').filter({ visible: true });
  const unlock = page.getByTestId('unlock-password');
  await card.or(unlock).first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await page.locator('#unlock-password').fill(IMPORTED_WALLET_PASSWORD);
    await page.locator('#unlock-password').press('Enter');
  }
  await card.waitFor({ timeout: 30_000 });
  return page;
}

test.describe('Home network naming', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Extension UI only runs in Chromium');

  test('reopens Home with the last synced balance in the first card frame', async ({
    extensionContext,
    extensionId
  }) => {
    test.setTimeout(330_000);
    await importWallet(extensionContext, extensionId);
    const worker = extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker'));
    const readSnapshot = () =>
      worker.evaluate(async () => (await chrome.storage.local.get('miden_sync_data')).miden_sync_data as SyncData);
    await expect
      .poll(async () => (await readSnapshot())?.balanceSnapshot?.accountNonce, { timeout: 30_000 })
      .toBeDefined();
    const snapshot = await readSnapshot();
    const scope = `${snapshot.balanceSnapshot?.rpcUrl}|${snapshot.balanceSnapshot?.effectiveNetwork}`;
    const syncedKey = `${NATIVE_ASSET_SYNCED_ID_CACHE}:${scope}`;
    // The mock chain uses its own native faucet. Declare its cached display metadata as USDCx
    // so the real fixed-quote path is exercised without relying on a live token list or feed.
    await expect
      .poll(() => worker.evaluate(async key => (await chrome.storage.local.get(key))[key], syncedKey))
      .toEqual(expect.any(String));
    const faucetId: string = await worker.evaluate(async key => (await chrome.storage.local.get(key))[key], syncedKey);
    const metadata = { symbol: 'USDCX', name: 'USDCx', decimals: 6 };
    await worker.evaluate(values => chrome.storage.local.set(values), {
      [`${NATIVE_ASSET_ID_CACHE}:${scope}`]: faucetId,
      [`${NATIVE_ASSET_META_CACHE}:${scope}`]: { ...metadata, faucetId }
    });
    const page = await openPopup(extensionContext, extensionId, 'en', {
      ...snapshot,
      vaultAssets: [{ faucetId, amountBaseUnits: '7250000', metadata }]
    });
    await expect(page.getByTestId('balance-card-currency')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-first-balance', '7.25');
  });

  test('renders the same cached market balance in Sidebar and Command without a price feed', async ({
    extensionContext,
    extensionId
  }) => {
    test.setTimeout(330_000);
    await extensionContext.route('https://raw.githubusercontent.com/0xMiden/token-list/main/*.json', route =>
      route.abort()
    );
    await extensionContext.route(/https:\/\/(data-api\.binance\.vision|api\.kraken\.com)\//, route => route.abort());
    await importWallet(extensionContext, extensionId);
    const worker = extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker'));
    const readSnapshot = () =>
      worker.evaluate(async () => (await chrome.storage.local.get('miden_sync_data')).miden_sync_data as SyncData);
    await expect.poll(async () => (await readSnapshot())?.balanceSnapshot?.accountNonce).toBeDefined();
    const snapshot = await readSnapshot();
    // Use a non-native faucet: native metadata is independently refreshed by the SDK.
    const { faucetId, symbol, decimals } = TEST_TOKEN_IETH;
    const metadata = { symbol, name: 'Ether', decimals };
    const network = snapshot.balanceSnapshot?.effectiveNetwork;
    expect(network).toBe('testnet');
    const fixture = { ...snapshot, vaultAssets: [{ faucetId, amountBaseUnits: '725000000', metadata }] };
    await worker.evaluate(values => chrome.storage.local.set(values), {
      miden_sync_data: fixture,
      [SIDEBAR_SYNC_VAULT_KEY]: sidebarVaultProof(fixture),
      [`token_list_cache_v2:${network}`]: {
        fetchedAt: Date.now(),
        body: {
          tokens: [{ network, faucetId, symbol: metadata.symbol, decimals: metadata.decimals, binanceAsset: 'ETH' }]
        }
      },
      usd_price_cache: { ETH: { priceMicro: '2000000', fetchedAt: Math.floor(Date.now() / 1000) } }
    });
    const marketCacheEvidence = () =>
      worker.evaluate(async network => {
        const key = `display_feed_v1:${network}`;
        const stored = await chrome.storage.local.get([key, 'usd_price_cache']);
        return {
          displayPrice: stored[key]?.quotes?.ETH?.price ?? null,
          legacyPriceMicro: stored.usd_price_cache?.ETH?.priceMicro ?? null
        };
      }, network);
    console.log('fixture market cache before sidebar', await marketCacheEvidence());
    const sidebar = await openPopup(extensionContext, extensionId, 'en', fixture, 'sidepanel');
    await expect(sidebar.locator('html'))
      .toHaveAttribute('data-first-balance', /^14\.5(?:0)?$/)
      .catch(async error => {
        const amount = sidebar.getByTestId('balance-card-currency').filter({ visible: true });
        const current = await amount.evaluate(node => node.previousElementSibling?.textContent).catch(() => null);
        const assetVisible = await sidebar.getByText(metadata.name, { exact: true }).first().isVisible();
        console.log('fixture market cache on mismatch', await marketCacheEvidence());
        throw new Error(
          `Sidebar cached balance: current=${current ?? 'missing'}, fixture asset visible=${assetVisible}`,
          {
            cause: error
          }
        );
      });
    await sidebar.close();
    const command = await extensionContext.newPage();
    await command.addInitScript(syncData => {
      const storage = chrome.storage.local;
      storage.get = new Proxy(storage.get, {
        apply: (target, receiver, args) => {
          if (args[0] !== 'miden_sync_data' || typeof args[1] !== 'function')
            return Reflect.apply(target, receiver, args);
          args[1]({ miden_sync_data: syncData });
        }
      });
      requestAnimationFrame(function sample() {
        const label = Array.from(document.querySelectorAll('section[aria-label="Portfolio"] p')).find(
          node => node.textContent === 'Wallet balance'
        );
        const amount = label?.nextElementSibling;
        if (amount?.getBoundingClientRect().height) {
          document.documentElement.dataset.firstBalance = amount.textContent ?? '';
        } else {
          requestAnimationFrame(sample);
        }
      });
    }, fixture);
    await command.goto(`chrome-extension://${extensionId}/fullpage.html#/`);
    await expect(command.locator('html')).toHaveAttribute('data-first-balance', /^14\.5(?:0)? USD$/);
    await command.close();
  });

  for (const locale of ['en', 'de'] as const) {
    test(`shows no network pill or banner above the balance card in a 360x600 popup (${locale})`, async ({
      extensionContext,
      extensionId
    }) => {
      // Itemised so a stuck step reports its own diagnostic instead of a bare "Test timeout"
      // (reveal-seed-phrase.spec.ts does the same): fresh_install loop 5s; importWallet's welcome
      // 30s + notice 30s (wait, then click) + select-type 15s + seed-phrase 15s + create-password
      // 10s + recovery-method 15s + confirmation 30s + telemetry-consent 40s (wait, decline,
      // detach) + open-wallet 30s = 215s; openPopup's two 30s waits = 60s; no-banner 10s +
      // no-pill 10s + card-on-screen 10s = 30s; total 310s.
      test.setTimeout(330_000);

      // Start as a returning user: the one-time "Pin Bread" tooltip (fixed, z-9999, top-right) can
      // cover the popup at this width. The product marks it seen by removing `fresh_install`; wait
      // for the service worker to write the flag on install, then remove it, so neither ordering can
      // race.
      const [worker] = extensionContext.serviceWorkers();
      await (worker ?? (await extensionContext.waitForEvent('serviceworker'))).evaluate(async () => {
        for (let i = 0; i < 50; i += 1) {
          if ((await chrome.storage.local.get('fresh_install')).fresh_install) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        await chrome.storage.local.remove('fresh_install');
      });

      await importWallet(extensionContext, extensionId);
      const page = await openPopup(extensionContext, extensionId, locale);

      // Neither the retired full-width banner nor the pill tops Home.
      await expect(page.getByTestId('network-mode-banner')).toHaveCount(0);
      await expect(page.getByTestId('network-mode-pill')).toHaveCount(0);

      // The balance card is on screen at the popup's size, in the viewport.
      const cardLabelBox = (await page.getByTestId('balance-card-label').boundingBox())!;
      const innerHeight = await page.evaluate(() => window.innerHeight);
      expect(cardLabelBox.y).toBeGreaterThanOrEqual(0);
      expect(cardLabelBox.y + cardLabelBox.height).toBeLessThanOrEqual(innerHeight);
    });
  }
});
