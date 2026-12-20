import type { BrowserContext, Locator, Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

import { startFakePredictionsServer, type FakePredictionsServer } from '../e2e/helpers/fake-predictions';
import {
  eligibilityFixtureUrl,
  forgetFixtureConfig,
  setEligibilityFixtureConfig,
  setEligibilityFixtureState
} from '../e2e/helpers/feature-eligibility';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 20_000, extensionHeadless: true });

const VISUAL_DIR = 'test-results/predictions-visual';

let fakePred: FakePredictionsServer;
let originalTestnetConfig: TestnetConfigDoc | null = null;

interface TestnetConfigDoc {
  network: string;
  version: number;
  features?: Record<string, boolean>;
  [key: string]: unknown;
}

async function flushPaint(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
}

async function snap(page: Page, name: string): Promise<void> {
  mkdirSync(VISUAL_DIR, { recursive: true });
  await flushPaint(page);
  await page.screenshot({ path: join(VISUAL_DIR, name), fullPage: false });
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth + 1);
}

function activeLayer(page: Page, pathname: string): Locator {
  return page.locator(`[data-page-layer="${pathname}"]:not([aria-hidden="true"])`).last();
}

async function waitForMobileLayer(page: Page, pathname: string): Promise<Locator> {
  const layer = activeLayer(page, pathname);
  await expect(layer).toBeVisible({ timeout: 15_000 });
  await page.waitForFunction(path => {
    const nodes = document.querySelectorAll(`[data-page-layer="${path}"]:not([aria-hidden="true"])`);
    const el = nodes.item(nodes.length - 1);
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return Math.abs(rect.x) <= 2 && rect.width > 0;
  }, pathname);
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(anim => anim instanceof CSSTransition)
        .map(anim => anim.finished.catch(() => undefined))
    )
  );
  return layer;
}

async function waitForChartCanvas(page: Page, pathname: string): Promise<void> {
  const layer = activeLayer(page, pathname);
  const chart = layer.getByTestId('predictions-candlestick-chart');
  await expect(chart).toBeVisible({ timeout: 15_000 });
  const canvas = chart.locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForFunction(path => {
    const nodes = document.querySelectorAll(`[data-page-layer="${path}"]:not([aria-hidden="true"])`);
    const layerEl = nodes.item(nodes.length - 1);
    const el = layerEl?.querySelector('[data-testid="predictions-candlestick-chart"] canvas');
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 100 && rect.height >= 100;
  }, pathname);
}

async function waitForDarkSurface(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    if (!document.documentElement.classList.contains('dark')) return false;
    const surface =
      document.querySelector('[data-testid="predictions-root"]') ??
      document.querySelector('[data-tab-layout]') ??
      document.body;
    for (let node: Element | null = surface; node; node = node.parentElement) {
      const bg = getComputedStyle(node).backgroundColor;
      const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!match) continue;
      const alpha = match[4] !== undefined ? Number(match[4]) : 1;
      if (alpha <= 0.1) continue;
      return Number(match[1]) + Number(match[2]) + Number(match[3]) < 240;
    }
    return false;
  });
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(anim => anim instanceof CSSTransition)
        .map(anim => anim.finished.catch(() => undefined))
    )
  );
  await flushPaint(page);
}

async function buildPredictionsTestnetConfig(server: FakePredictionsServer): Promise<TestnetConfigDoc> {
  const res = await fetch(`${eligibilityFixtureUrl()}/testnet.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch base testnet config: ${res.status}`);
  }
  const base = (await res.json()) as TestnetConfigDoc;
  originalTestnetConfig = base;
  return {
    ...base,
    version: base.version + 200,
    features: {
      ...(base.features ?? {}),
      perps: true,
      predictions: true
    },
    perps: {
      apiUrl: server.apiUrl,
      wsBaseUrl: server.wsUrl,
      isTestnet: true,
      platforms: {
        ios: true,
        android: true,
        extension: true,
        desktop: true
      },
      maxBuilderFeeBps: 0,
      maxLeverage: 20,
      termsVersion: '1'
    },
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: server.apiUrl,
      wsBaseUrl: server.wsUrl,
      isTestnet: true,
      platforms: {
        ios: true,
        android: true,
        extension: true,
        desktop: true
      },
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 1,
      termsVersion: '1'
    }
  };
}

async function postControl(path: string, body: Record<string, unknown>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      `${fakePred.apiUrl}${path}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload)
        }
      },
      res => {
        res.resume();
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Control request ${path} failed: ${res.statusCode}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function openExtensionPage(
  extensionContext: BrowserContext,
  extensionId: string,
  route = '/',
  existing?: Page
): Promise<Page> {
  const page = existing ?? (await extensionContext.newPage());
  await page.setViewportSize({ width: 1280, height: 800 });
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const url = `chrome-extension://${extensionId}/fullpage.html#${normalizedRoute}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const unlock = page.locator('#unlock-password');
  const navOrPage = page
    .getByTestId('command-portfolio-surface')
    .or(page.getByRole('navigation'))
    .or(page.getByTestId('predictions-root'))
    .or(page.getByTestId('explore-launcher'))
    .or(unlock);
  await navOrPage.first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

async function confirmSubmit(scope: Page | Locator, testId: string): Promise<void> {
  const submit = scope.getByTestId(testId);
  await expect(submit).toBeEnabled({ timeout: 15_000 });
  await submit.click();
}

test.beforeAll(async () => {
  fakePred = await startFakePredictionsServer('testnet');
  const config = await buildPredictionsTestnetConfig(fakePred);
  await setEligibilityFixtureConfig(config);
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: true
  });
});

test.afterAll(async () => {
  if (originalTestnetConfig) await setEligibilityFixtureConfig(originalTestnetConfig);
  await setEligibilityFixtureState('allowed');
  if (fakePred) await fakePred.stop();
});

test('predictions full lifecycle: BottomNav tab, topbar Activity slide-in, browse-first onboarding, buy/sell, receipt, Close-Only, recovery', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(360_000);

  await importWallet(extensionContext, extensionId);

  // 1. Command shell Home shows compact 6-item Dock with unified Markets + CommandHeader Activity button
  const page = await openExtensionPage(extensionContext, extensionId, '/');
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('predictions-discovery-strip')).toHaveCount(0);
  await expect(page.getByTestId('command-activity-button')).toBeVisible({ timeout: 15_000 });

  const dockNav = page.getByRole('navigation', { name: /actions/i });
  await expect(dockNav.getByRole('button', { name: 'Markets', exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(dockNav).toHaveClass(/max-w-\[38rem\]/);
  await snap(page, '01-home-discovery-desktop.png');

  // Sidepanel keeps 4 BottomNav tabs (Home, Activity, Explore, Profile), puts Markets in the topbar,
  // and keeps Explore free of Predictions promos.
  const sidepanel = await extensionContext.newPage();
  await sidepanel.setViewportSize({ width: 390, height: 844 });
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(sidepanel.getByTestId('topbar-markets-button')).toBeVisible({ timeout: 20_000 });
  expect(await sidepanel.locator('[data-tabbar-footer="true"] nav button').count()).toBe(4);
  await assertNoHorizontalOverflow(sidepanel);

  // Open Activity from BottomNav tab, then return to Home
  await sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Activity' }).click();
  const activityLayer = await waitForMobileLayer(sidepanel, '/history');
  await expect(activityLayer.getByTestId('activity-page')).toBeVisible({ timeout: 15_000 });
  await sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Home' }).click();
  await waitForMobileLayer(sidepanel, '/');

  // Explore stays clean with zero Predictions card
  await sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Explore' }).click();
  await expect(sidepanel.getByTestId('predictions-explore-card')).toHaveCount(0);
  await snap(sidepanel, '02-explore-clean-mobile.png');

  // Return Home and tap Markets in topbar to open /markets, then switch to Predict lens
  await sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Home' }).click();
  await waitForMobileLayer(sidepanel, '/');
  await sidepanel.getByTestId('topbar-markets-button').click();
  const mobileRoot = await waitForMobileLayer(sidepanel, '/markets');
  await expect(mobileRoot.getByTestId('markets-lens-predictions')).toBeVisible({ timeout: 15_000 });
  await mobileRoot.getByTestId('markets-lens-predictions').click();
  await expect(mobileRoot.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await expect(mobileRoot.getByTestId('page-back')).toHaveCount(1);
  const activeFooters = await sidepanel
    .locator('[data-tabbar-footer="true"]')
    .evaluateAll(els => els.filter(el => !el.closest('[inert], [aria-hidden="true"]')).length);
  expect(activeFooters).toBe(0);

  // 2. Desktop Command workbench markets root + multi-outcome template verification
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible({ timeout: 15_000 });
  const groupCard = page.getByTestId('predictions-group-card-102');
  await expect(groupCard).toContainText('Cut 25bps', { timeout: 15_000 });
  await expect(groupCard).toContainText('Hold Steady');
  await expect(page.getByTestId('predictions-root')).not.toContainText('fed_decision');
  await expect(page.getByTestId('predictions-root')).not.toContainText('category:macro|');

  const predictionsRoot = page.getByTestId('predictions-root');
  await expect(predictionsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burnerAddress = (await predictionsRoot.getAttribute('data-address'))!;
  await snap(page, '03-markets-root-desktop-light.png');
  await groupCard.scrollIntoViewIfNeeded();
  await snap(page, '03b-markets-root-desktop-groups.png');

  // Mobile markets root light + dark via real sidepanel shell (390x844)
  await expect(mobileRoot.getByTestId('predictions-market-card-101')).toBeVisible({ timeout: 15_000 });
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '04-markets-root-mobile-light.png');
  await sidepanel.evaluate(() => document.documentElement.classList.add('dark'));
  await waitForDarkSurface(sidepanel);
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '05-markets-root-mobile-dark.png');
  await sidepanel.evaluate(() => document.documentElement.classList.remove('dark'));

  // Inspect scalar event implied value & chart/book cleanly on mobile sidepanel
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/event/103`, {
    waitUntil: 'domcontentloaded'
  });
  const scalarLayer = await waitForMobileLayer(sidepanel, '/predictions/event/103');
  await expect(scalarLayer.getByTestId('predictions-detail-probability')).toContainText('$98,400', { timeout: 15_000 });
  await expect(scalarLayer.getByTestId('predictions-scalar-implied-card')).toContainText('$80,000');
  await expect(scalarLayer.getByTestId('predictions-scalar-implied-card')).toContainText('$120,000');
  await expect(scalarLayer.getByTestId('predictions-order-book')).toBeVisible({ timeout: 15_000 });
  await waitForChartCanvas(sidepanel, '/predictions/event/103');
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '07-event-detail-scalar-mobile.png');

  // Switch back to binary BTC outcome 101, credit Spot USDC, and complete browse-first onboarding on Buy Yes
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/event/101`, {
    waitUntil: 'domcontentloaded'
  });
  const binaryLayer = await waitForMobileLayer(sidepanel, '/predictions/event/101');
  await expect(binaryLayer.getByTestId('predictions-detail-buy-yes')).toBeVisible({ timeout: 15_000 });
  await waitForChartCanvas(sidepanel, '/predictions/event/101');
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '06-event-detail-binary-mobile.png');

  // 3. First Buy click opens Onboarding; credit Spot USDC -> accept terms -> place Max/shares Buy order
  await postControl('/_control/credit', { address: burnerAddress, amount: '100' });
  await binaryLayer.getByTestId('predictions-detail-buy-yes').click();
  await expect(sidepanel.getByTestId('predictions-onboarding')).toBeVisible({ timeout: 10_000 });
  const onboardingCta = sidepanel.getByTestId('predictions-onboarding-continue');
  await expect
    .poll(
      async () => {
        const box = await onboardingCta.boundingBox();
        return box ? box.y + box.height : 9999;
      },
      { timeout: 5_000 }
    )
    .toBeLessThanOrEqual(844);
  await sidepanel.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(anim => anim instanceof CSSTransition)
        .map(anim => anim.finished.catch(() => undefined))
    )
  );
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '08-onboarding-drawer-mobile.png');
  await sidepanel.getByTestId('predictions-onboarding-consent').click();
  await onboardingCta.click();

  const buyOrderLayer = await waitForMobileLayer(sidepanel, '/predictions/trade/101');
  await expect(buyOrderLayer.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });
  await buyOrderLayer.getByTestId('predictions-shares-input').fill('50');
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '09-order-entry-buy-mobile.png');
  await confirmSubmit(buyOrderLayer, 'predictions-order-submit');

  // Position appears on Portfolio (behind compact mobile summary toggle), Position Detail, and Desktop Home Strip
  const rootAfterBuy = await waitForMobileLayer(sidepanel, '/predictions');
  await expect(rootAfterBuy.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await rootAfterBuy.getByTestId('predictions-positions-compact-toggle').click();
  const positionRow = rootAfterBuy.getByTestId('predictions-position-row-1010');
  await expect(positionRow).toBeVisible({ timeout: 15_000 });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const homeStrip = page.getByTestId('predictions-home-strip');
  await expect(homeStrip).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('predictions-discovery-strip')).toHaveCount(0);
  await homeStrip.scrollIntoViewIfNeeded();
  await snap(page, '10-home-active-portfolio-desktop.png');

  // 4. Position detail -> Sell partial shares -> confirm fill in History (mobile sidepanel)
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/position/1010`, {
    waitUntil: 'domcontentloaded'
  });
  const posLayer = await waitForMobileLayer(sidepanel, '/predictions/position/1010');
  await expect(posLayer.getByTestId('predictions-position-detail')).toBeVisible({ timeout: 15_000 });
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '11-position-detail-live-mobile.png');
  await posLayer.getByTestId('predictions-position-sell-btn').click();
  const sellOrderLayer = await waitForMobileLayer(sidepanel, '/predictions/trade/101');
  await expect(sellOrderLayer.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });
  await sellOrderLayer.getByTestId('predictions-shares-input').fill('20');
  await confirmSubmit(sellOrderLayer, 'predictions-order-submit');

  await waitForMobileLayer(sidepanel, '/predictions');
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/history`, {
    waitUntil: 'domcontentloaded'
  });
  const historyLayer = await waitForMobileLayer(sidepanel, '/predictions/history');
  await expect(historyLayer.getByTestId('predictions-history')).toContainText('BTC', { timeout: 15_000 });

  // 5. SettledPositionReceipt deep-link fallback on settled outcome 104
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/position/1040`, {
    waitUntil: 'domcontentloaded'
  });
  const settledLayer = await waitForMobileLayer(sidepanel, '/predictions/position/1040');
  await expect(settledLayer.getByTestId('predictions-settled-receipt')).toBeVisible({ timeout: 15_000 });
  await expect(settledLayer.getByTestId('predictions-settled-receipt')).toContainText('$1.00');
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '12-settled-receipt-mobile.png');

  // 6. Close-Only Safe Mode: flip eligibility off -> deposit/buy redirect while sell & withdraw work
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: false
  });
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions`, {
    waitUntil: 'domcontentloaded'
  });
  await forgetFixtureConfig(sidepanel, 'testnet');
  await sidepanel.reload({ waitUntil: 'domcontentloaded' });
  const closeOnlyRootLayer = await waitForMobileLayer(sidepanel, '/predictions');
  await expect(closeOnlyRootLayer.getByTestId('predictions-close-only-banner')).toBeVisible({ timeout: 20_000 });
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '13-close-only-mobile.png');

  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/deposit`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(await waitForMobileLayer(sidepanel, '/predictions')).toBeVisible({ timeout: 15_000 });

  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/trade/101`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(await waitForMobileLayer(sidepanel, '/predictions')).toBeVisible({ timeout: 15_000 });

  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/trade/101?side=0&action=sell`, {
    waitUntil: 'domcontentloaded'
  });
  const closeOnlySellLayer = await waitForMobileLayer(sidepanel, '/predictions/trade/101');
  await expect(closeOnlySellLayer.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });

  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/withdraw`, {
    waitUntil: 'domcontentloaded'
  });
  const withdrawLayer = await waitForMobileLayer(sidepanel, '/predictions/withdraw');
  await expect(withdrawLayer.getByTestId('predictions-withdraw')).toBeVisible({ timeout: 15_000 });

  // 7. Recovery scanner finds funded burner
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/predictions/recovery`, {
    waitUntil: 'domcontentloaded'
  });
  const recoveryLayer = await waitForMobileLayer(sidepanel, '/predictions/recovery');
  await expect(recoveryLayer.getByTestId('predictions-recovery')).toBeVisible({ timeout: 15_000 });
  await recoveryLayer.getByTestId('predictions-recovery-scan').click();
  await expect(recoveryLayer.getByTestId('predictions-recovered-burner-0')).toBeVisible({ timeout: 65_000 });
  await assertNoHorizontalOverflow(sidepanel);
  await snap(sidepanel, '14-recovery-mobile.png');
  await sidepanel.close();
});

test('predictions deposit progress waits on /generating-transaction/:txId until Hyperliquid sweeps to Spot and shows funded balance after Done', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(180_000);

  await postControl('/_control/reset', {});
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: true
  });

  await importWallet(extensionContext, extensionId);
  const page = await openExtensionPage(extensionContext, extensionId, '/predictions');
  const predictionsRoot = page.getByTestId('predictions-root');
  await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
  await expect(predictionsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burnerAddress = (await predictionsRoot.getAttribute('data-address'))!;

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/receive`, { waitUntil: 'domcontentloaded' });
  const accountEl = page.getByTestId('receive-address-full');
  await expect(accountEl).toBeVisible({ timeout: 15_000 });
  const accountId = (await accountEl.textContent())?.trim();
  if (!accountId) throw new Error('Mock wallet account address missing on /receive');

  const txId = 'mock-predictions-deposit-tx-1';
  const transferId = 'pred-ni-dep-e2e-1';
  const nowMs = Date.now();
  await page.evaluate(
    async ({ accountId: acct, burnerAddress: addr, txId: midenId, transferId: trId, now }) => {
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('TridentMain');
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(new Error('Could not open TridentMain IndexedDB'));
        open.onsuccess = () => {
          const db = open.result;
          try {
            const tx = db.transaction(['transactions', 'predictionsTransfers'], 'readwrite');
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onabort = () => {
              db.close();
              reject(new Error('Failed to seed Predictions deposit rows'));
            };
            tx.objectStore('transactions').add({
              id: midenId,
              type: 'bridged-send',
              accountId: acct,
              amount: 25_000_000n,
              status: 2,
              stage: 'complete',
              initiatedAt: Math.floor(now / 1000) - 5,
              completedAt: Math.floor(now / 1000),
              displayIcon: 'SEND',
              extraInputs: {
                provider: 'near-intents',
                destinationAddress: addr,
                destinationNetwork: -1,
                marketDeposit: {
                  venue: 'predictions',
                  transferId: trId,
                  burnerIndex: 0,
                  burnerAddress: addr,
                  rail: 'near-intents',
                  amountUsd: '25',
                  expectedNetUsd: '25',
                  returnPath: '/predictions'
                }
              }
            });
            tx.objectStore('predictionsTransfers').add({
              id: trId,
              accountId: acct,
              burnerIndex: 0,
              burnerAddress: addr,
              direction: 'deposit',
              rail: 'near-intents',
              status: 'settling',
              substage: 'awaiting-hypercore-sweep',
              sweepPendingSince: now,
              amountUsd: '25',
              expectedNetUsd: '25',
              midenTxId: midenId,
              createdAt: now - 5_000,
              updatedAt: now
            });
          } catch (err) {
            db.close();
            reject(err);
          }
        };
      });
    },
    { accountId, burnerAddress, txId, transferId, now: nowMs }
  );

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/generating-transaction/${txId}`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByText('25 USDCx')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Bridging to Hyperliquid').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Crediting Hyperliquid balance').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('market-deposit-success')).toHaveCount(0);

  await postControl('/_control/credit', { address: burnerAddress, amount: '25', target: 'perp' });

  await expect(page.getByTestId('market-deposit-success')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText('Your funds are now available on Hyperliquid.')).toBeVisible();
  await page.getByTestId('market-deposit-done').click();

  await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('predictions-portfolio-equity')).toContainText('$25.00', { timeout: 15_000 });
  await page.close();
});
