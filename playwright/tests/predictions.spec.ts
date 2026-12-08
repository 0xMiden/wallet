import type { BrowserContext, Page } from '@playwright/test';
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

async function confirmSwipe(page: Page, testId: string): Promise<void> {
  const track = page.getByTestId(testId);
  await expect(track).toBeEnabled({ timeout: 15_000 });
  await track.focus();
  await track.press('Enter');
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

test('predictions full lifecycle: Home discovery, Explore search, browse-first onboarding, buy/sell, receipt, Close-Only, recovery', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(360_000);

  await importWallet(extensionContext, extensionId);

  // 1. Command shell Home shows unexposed compact discovery strip below Assets + widened 7-item Dock
  const page = await openExtensionPage(extensionContext, extensionId, '/');
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('predictions-discovery-strip')).toBeVisible({ timeout: 15_000 });

  const dockNav = page.getByRole('navigation', { name: /actions/i });
  await expect(dockNav.getByRole('button', { name: 'Predict' })).toBeVisible({ timeout: 15_000 });
  await expect(dockNav).toHaveClass(/max-w-\[44rem\]/);
  await snap(page, '01-home-discovery-desktop.png');

  // Sidepanel keeps strictly 5 bottom navigation tabs while showing Predictions in Explore
  const sidepanel = await extensionContext.newPage();
  await sidepanel.setViewportSize({ width: 390, height: 844 });
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/browser`, { waitUntil: 'domcontentloaded' });
  await expect(sidepanel.getByTestId('predictions-explore-card')).toBeVisible({ timeout: 20_000 });
  const navButtons = sidepanel.getByRole('navigation').getByRole('button');
  expect(await navButtons.count()).toBe(5);
  await snap(sidepanel, '02-explore-card-mobile.png');

  // Explore search suppresses empty state and navigates on Enter
  await sidepanel.getByTestId('explore-search-toggle').click();
  const exploreInput = sidepanel.getByTestId('dapp-hero-search');
  await exploreInput.fill('predictions');
  await expect(sidepanel.getByTestId('predictions-explore-card')).toBeVisible();
  await expect(sidepanel.getByTestId('explore-empty')).toHaveCount(0);
  await exploreInput.press('Enter');
  await expect(sidepanel.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await sidepanel.close();

  // 2. Browse-first: inspect binary + scalar event details without onboarding gate blocking
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible({ timeout: 15_000 });

  const burnerChip = page.getByTestId('predictions-burner-address');
  await expect(burnerChip).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burnerAddress = (await burnerChip.getAttribute('data-address'))!;
  await snap(page, '03-markets-root-desktop-light.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await snap(page, '04-markets-root-mobile-light.png');
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await snap(page, '05-markets-root-mobile-dark.png');
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  // Inspect scalar event implied value & chart/book cleanly
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/event/103`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-scalar-implied-card')).toContainText('$98,400', { timeout: 15_000 });
  await expect(page.getByTestId('predictions-order-book')).toBeVisible({ timeout: 15_000 });
  await snap(page, '07-event-detail-scalar-mobile.png');

  // Switch back to binary BTC outcome 101, credit Spot USDC, and complete browse-first onboarding on Buy Yes
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/event/101`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-detail-buy-yes')).toBeVisible({ timeout: 15_000 });
  await snap(page, '06-event-detail-binary-mobile.png');

  // 3. First Buy click opens Onboarding; credit Spot USDC -> accept terms -> place Max/shares Buy order
  await postControl('/_control/credit', { address: burnerAddress, amount: '100' });
  await page.getByTestId('predictions-detail-buy-yes').click();
  await expect(page.getByTestId('predictions-onboarding')).toBeVisible({ timeout: 10_000 });
  await snap(page, '08-onboarding-drawer-mobile.png');
  await page.getByTestId('predictions-onboarding-consent').click();
  await page.getByTestId('predictions-onboarding-continue').click();

  await expect(page.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('predictions-shares-input').fill('50');
  await snap(page, '09-order-entry-buy-mobile.png');
  await confirmSwipe(page, 'predictions-order-submit');

  // Position appears on Portfolio, Position Detail, and Home Strip (with no $0.00 flash)
  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  const positionRow = page.getByTestId('predictions-position-row-1010');
  await expect(positionRow).toBeVisible({ timeout: 15_000 });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('predictions-home-strip')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('predictions-discovery-strip')).toHaveCount(0);
  await snap(page, '10-home-active-portfolio-desktop.png');

  // 4. Position detail -> Sell partial shares -> confirm fill in History
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/position/1010`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-position-detail')).toBeVisible({ timeout: 15_000 });
  await snap(page, '11-position-detail-live-mobile.png');
  await page.getByTestId('predictions-position-sell-btn').click();
  await expect(page.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('predictions-shares-input').fill('20');
  await confirmSwipe(page, 'predictions-order-submit');

  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/history`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-history')).toContainText('BTC', { timeout: 15_000 });

  // 5. SettledPositionReceipt deep-link fallback on settled outcome 104
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/position/1040`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-settled-receipt')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('predictions-settled-receipt')).toContainText('$1.00');
  await snap(page, '12-settled-receipt-mobile.png');

  // 6. Close-Only Safe Mode: flip eligibility off -> deposit/buy redirect while sell & withdraw work
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: false
  });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions`, { waitUntil: 'domcontentloaded' });
  await forgetFixtureConfig(page, 'testnet');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('predictions-close-only-banner')).toBeVisible({ timeout: 20_000 });
  await snap(page, '13-close-only-mobile.png');

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/deposit`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/trade/101`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/trade/101?side=0&action=sell`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-order-entry')).toBeVisible({ timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/withdraw`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-withdraw')).toBeVisible({ timeout: 15_000 });

  // 7. Recovery scanner finds funded burner
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/predictions/recovery`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('predictions-recovery')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('predictions-recovery-scan').click();
  await expect(page.getByTestId('predictions-recovered-burner-0')).toBeVisible({ timeout: 15_000 });
  await snap(page, '14-recovery-mobile.png');
  await page.setViewportSize({ width: 1280, height: 800 });
});
