import type { BrowserContext, Page } from '@playwright/test';

import { startFakeHyperliquidServer, type FakeHyperliquidServer } from '../e2e/helpers/fake-hyperliquid';
import { eligibilityFixtureUrl, forgetFixtureConfig } from '../e2e/helpers/feature-eligibility';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { dismissTelemetryConsent } from '../e2e/helpers/telemetry-consent';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 20_000, extensionHeadless: true });

const BUILDER_ADDRESS = '0x1111111111111111111111111111111111111111';
const REWARDS_KV_KEYS = [
  'rewards_state:v1:mainnet',
  'rewards_prefs:v1',
  'rewards_archives:v1:mainnet',
  'rewards_cursors:v1:mainnet'
] as const;

interface MainnetConfigState {
  version: number;
  maxBuilderFeeBps: number;
}

interface CapturedExchangeRequest {
  type: string;
  builder?: { b?: string; f?: number };
  maxFeeRate?: string;
  builderArg?: string;
  reduceOnly?: boolean;
}

let fakeHl: FakeHyperliquidServer;
const mainnetState: MainnetConfigState = {
  version: 500,
  maxBuilderFeeBps: 0
};

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcWeekKey(ms: number): string {
  const src = new Date(ms);
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function buildMainnetDocument(hl: FakeHyperliquidServer, state: MainnetConfigState) {
  const now = Date.now();
  return {
    network: 'mainnet',
    version: state.version,
    'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
    supportedEvmChains: {},
    features: {
      earn: false,
      nearIntents: false,
      perps: true,
      predictions: true
    },
    mainnetCountdown: { enabled: false },
    perps: {
      apiUrl: hl.apiUrl,
      wsBaseUrl: hl.wsUrl,
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: state.maxBuilderFeeBps,
      ...(state.maxBuilderFeeBps > 0 ? { builderAddress: BUILDER_ADDRESS } : {}),
      maxLeverage: 40,
      termsVersion: '1'
    },
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: hl.apiUrl,
      wsBaseUrl: hl.wsUrl,
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      termsVersion: '1',
      minOrderNotionalUsd: 5
    },
    rewards: {
      enabled: true,
      season: {
        id: 'season-1',
        number: 1,
        startsAt: now - 30 * 86_400_000,
        endsAt: now + 60 * 86_400_000
      }
    }
  };
}

async function installMainnetRoutes(extensionContext: BrowserContext, hl: FakeHyperliquidServer): Promise<void> {
  const eligibilityOrigin = eligibilityFixtureUrl();
  await extensionContext.route(
    url => url.origin === eligibilityOrigin && url.pathname === '/mainnet.json',
    async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
        json: buildMainnetDocument(hl, mainnetState)
      });
    }
  );
  await extensionContext.route(
    url =>
      url.origin === eligibilityOrigin &&
      url.pathname === '/v1/eligibility' &&
      url.searchParams.get('network') === 'mainnet',
    async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
        json: {
          network: 'mainnet',
          version: mainnetState.version,
          allowed: { wallet: true, earn: false, swap: false, perps: true, predictions: true }
        }
      });
    }
  );
}

async function postHlControl(path: string, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${fakeHl.origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    throw new Error(`Fake Hyperliquid ${path} failed with HTTP ${response.status}`);
  }
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth + 1);
}

async function openFullpage(
  extensionContext: BrowserContext,
  extensionId: string,
  route = '/',
  viewport = { width: 1280, height: 800 },
  existing?: Page
): Promise<Page> {
  const page = existing ?? (await extensionContext.newPage());
  await page.setViewportSize(viewport);
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const url = `chrome-extension://${extensionId}/fullpage.html#${normalizedRoute}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const unlock = page.locator('#unlock-password');
  const ready = page
    .getByTestId('command-portfolio-surface')
    .or(page.getByTestId('command-workbench'))
    .or(page.getByTestId('rewards-page'))
    .or(page.getByRole('navigation'))
    .or(unlock);
  await ready.first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

async function openPopup(extensionContext: BrowserContext, extensionId: string, route = '/'): Promise<Page> {
  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 360, height: 600 });
  await page.addInitScript(() => {
    const getViews = chrome.extension.getViews.bind(chrome.extension);
    chrome.extension.getViews = (properties?: chrome.extension.FetchProperties) =>
      properties?.type === 'popup' ? [window] : getViews(properties);
  });
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  await page.goto(`chrome-extension://${extensionId}/popup.html#${normalizedRoute}`, { waitUntil: 'domcontentloaded' });
  const ready = page.getByTestId('rewards-page').or(page.getByRole('navigation')).or(page.locator('#unlock-password'));
  await ready.first().waitFor({ timeout: 30_000 });
  return page;
}

async function openSidepanel(extensionContext: BrowserContext, extensionId: string, route = '/'): Promise<Page> {
  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html#${normalizedRoute}`, {
    waitUntil: 'domcontentloaded'
  });
  const ready = page.getByTestId('rewards-page').or(page.getByRole('navigation')).or(page.locator('#unlock-password'));
  await ready.first().waitFor({ timeout: 30_000 });
  return page;
}

async function switchToMainnet(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await chrome.storage.local.set({
      endpoint_overrides: {
        rpcUrl: '',
        proverUrl: '',
        noteTransportUrl: '',
        faucetUrl: '',
        faucetApiUrl: '',
        explorerUrl: '',
        guardianUrl: '',
        allowNoGuardian: false,
        networkName: 'mainnet',
        presetName: 'mainnet'
      }
    });
    await chrome.storage.local.remove([
      'bridge_config_v1:mainnet',
      'bridge_config_derived_v2:mainnet',
      'rewards_state:v1:mainnet',
      'rewards_prefs:v1',
      'rewards_archives:v1:mainnet',
      'rewards_cursors:v1:mainnet'
    ]);
    await new Promise<void>(resolve => {
      try {
        const port = chrome.runtime.connect({ name: 'INTERCOM' });
        const timer = setTimeout(() => {
          try {
            port.disconnect();
          } catch {}
          resolve();
        }, 4000);
        port.onMessage.addListener((msg: { reqId?: number }) => {
          if (msg?.reqId === 9001) {
            clearTimeout(timer);
            try {
              port.disconnect();
            } catch {}
            resolve();
          }
        });
        port.postMessage({
          type: 'INTERCOM_REQUEST',
          data: { type: 'RELOAD_ENDPOINT_OVERRIDES_REQUEST' },
          reqId: 9001
        });
      } catch {
        resolve();
      }
    });
  });
}

async function seedVerifiedMainnetReceipts(page: Page): Promise<void> {
  const now = Date.now();
  const week2Ago = now - 14 * 86_400_000;
  const week1Ago = now - 7 * 86_400_000;
  const currentWeek = now - 3_600_000;

  const receipts = [
    {
      id: 'perps-fill:e2e-week-2',
      seasonId: 'season-1',
      accountId: 'miden-e2e-account',
      vertical: 'perps',
      notionalUsd: 15_000,
      rawPoints: 1500,
      creditedPoints: 1500,
      settledAt: week2Ago,
      utcDay: utcDayKey(week2Ago),
      utcWeek: utcWeekKey(week2Ago),
      meta: {
        coin: 'BTC',
        oid: 1001,
        burnerLower: '0x2222222222222222222222222222222222222222',
        side: 'B',
        dir: 'Open Long',
        feeUsd: 5.0
      }
    },
    {
      id: 'perps-fill:e2e-week-1',
      seasonId: 'season-1',
      accountId: 'miden-e2e-account',
      vertical: 'perps',
      notionalUsd: 15_000,
      rawPoints: 1500,
      creditedPoints: 1500,
      settledAt: week1Ago,
      utcDay: utcDayKey(week1Ago),
      utcWeek: utcWeekKey(week1Ago),
      meta: {
        coin: 'ETH',
        oid: 1002,
        burnerLower: '0x2222222222222222222222222222222222222222',
        side: 'B',
        dir: 'Open Long',
        feeUsd: 5.0
      }
    },
    {
      id: 'pred-fill:e2e-week-0',
      seasonId: 'season-1',
      accountId: 'miden-e2e-account',
      vertical: 'predictions',
      notionalUsd: 2_500,
      rawPoints: 1000,
      creditedPoints: 1000,
      settledAt: currentWeek,
      utcDay: utcDayKey(currentWeek),
      utcWeek: utcWeekKey(currentWeek),
      meta: {
        outcomeId: 1010,
        oid: 1003,
        burnerLower: '0x2222222222222222222222222222222222222222',
        outcomeSide: 0,
        action: 'buy'
      }
    },
    {
      id: 'pred-win:e2e-week-0',
      seasonId: 'season-1',
      accountId: 'miden-e2e-account',
      vertical: 'pred-win',
      notionalUsd: 200,
      rawPoints: 250,
      creditedPoints: 250,
      settledAt: currentWeek + 60_000,
      utcDay: utcDayKey(currentWeek + 60_000),
      utcWeek: utcWeekKey(currentWeek + 60_000),
      meta: {
        outcomeId: 1010,
        totalCostUsd: 80,
        netProfitUsd: 120
      }
    }
  ];

  await page.evaluate(async rows => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('TridentMain');
      req.onerror = () => reject(req.error ?? new Error('Failed to open TridentMain DB'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['rewardsReceipts'], 'readwrite');
        const store = tx.objectStore('rewardsReceipts');
        for (const r of rows) {
          store.put(r);
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Failed to seed rewardsReceipts'));
        };
      };
    });
  }, receipts);
}

async function swipeOrderConfirm(page: Page): Promise<void> {
  const track = page.getByTestId('perps-order-swipe');
  await expect(track).toBeEnabled({ timeout: 10_000 });
  await track.focus();
  await track.press('Enter');
}

async function verifyAllTabsResponsive(scope: Page, surfacePrefix: string): Promise<void> {
  await expect(scope.getByTestId('rewards-page')).toBeVisible({ timeout: 15_000 });
  for (const tab of ['overview', 'quests', 'tiers', 'badges'] as const) {
    await scope.getByTestId(`rewards-tab-${tab}`).click();
    await expect(scope.getByTestId(`rewards-tab-${tab}`)).toHaveAttribute('aria-checked', 'true');
    await assertNoHorizontalOverflow(scope);
  }
  await scope.getByTestId('rewards-tab-overview').click();
  expect(surfacePrefix.length).toBeGreaterThanOrEqual(1);
}

test.beforeAll(async () => {
  fakeHl = await startFakeHyperliquidServer('mainnet');
});

test.afterAll(async () => {
  if (fakeHl) await fakeHl.stop();
});

test('seasonal rewards lifecycle across Desktop, Popup, Mobile, 0-bps silence, 5-bps fee tier, privacy, and reset purge', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(360_000);

  await installMainnetRoutes(extensionContext, fakeHl);
  await importWallet(extensionContext, extensionId);

  // 1. Non-mainnet (default testnet) gating check
  const testnetPage = await openFullpage(extensionContext, extensionId, '/rewards');
  await expect(testnetPage.getByTestId('rewards-page')).toBeVisible({ timeout: 20_000 });
  await expect(testnetPage.getByTestId('rewards-mainnet-notice')).toBeVisible({ timeout: 15_000 });
  await expect(testnetPage.getByTestId('rewards-fees-saved-card')).toHaveCount(0);
  await expect(testnetPage.getByTestId('perps-fee-tier-pill')).toHaveCount(0);

  // 2. Switch to Mainnet with maxBuilderFeeBps = 0 (default fee-free config) and seed verified multi-week activity
  mainnetState.maxBuilderFeeBps = 0;
  mainnetState.version += 1;
  await switchToMainnet(testnetPage);
  await seedVerifiedMainnetReceipts(testnetPage);
  await forgetFixtureConfig(testnetPage, 'mainnet');
  await testnetPage.close();

  const page = await openFullpage(extensionContext, extensionId, '/', { width: 1280, height: 800 });
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByRole('banner')).not.toContainText('Testnet');

  // Wait for CommandHeader rewards pill (displays tier label only, ZERO numeric points in header)
  const headerPill = page.getByTestId('command-rewards-pill');
  await expect(headerPill).toBeVisible({ timeout: 25_000 });
  await expect(headerPill).not.toContainText(/\d{2,}/);

  // Verify /me preview
  await openFullpage(extensionContext, extensionId, '/me', { width: 1280, height: 800 }, page);
  await expect(page.getByTestId('me-rewards-preview')).toBeVisible({ timeout: 20_000 });

  // Return to Desktop Command Home, open CommandPalette, verify Rewards item, then open Rewards via header pill inside CommandShell
  await openFullpage(extensionContext, extensionId, '/', { width: 1280, height: 800 }, page);
  await expect(headerPill).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Search wallet actions' }).click();
  const paletteRewards = page.locator('#command-palette-rewards');
  await expect(paletteRewards).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');

  await headerPill.click();
  await expect(page.getByTestId('rewards-page')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('command-workbench')).toBeVisible();
  await expect(page.getByTestId('rewards-mainnet-notice')).toHaveCount(0);

  // Verify Overview metrics (points >= 1500, 3-week streak, active shield)
  const pointsLocator = page.getByTestId('rewards-total-points');
  await expect(pointsLocator).toBeVisible({ timeout: 15_000 });
  const initialPoints = Number((await pointsLocator.innerText()).replace(/[^0-9]/g, ''));
  expect(initialPoints).toBeGreaterThanOrEqual(1500);
  await expect(page.getByTestId('rewards-streak-stat')).toContainText('3');
  await expect(page.getByTestId('rewards-shields-stat')).toContainText(/[12]/);

  // Strict maxBuilderFeeBps === 0 silence on Rewards Overview, Tiers, and Rules Drawer
  await expect(page.getByTestId('rewards-fees-saved-card')).toHaveCount(0);
  await page.getByTestId('rewards-tab-tiers').click();
  const tiersTab = page.getByTestId('rewards-tiers-tab');
  await expect(tiersTab).toBeVisible();
  await expect(tiersTab).not.toContainText(/%\s*off|bps|fee discount/i);
  await page.getByTestId('rewards-rules-trigger').click();
  const rulesDrawer = page.getByTestId('rewards-rules-drawer');
  await expect(rulesDrawer).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('rewards-rules-fee-section')).toHaveCount(0);

  // Notifications toggle persists across close/reopen and reload
  const notifToggle = page.getByTestId('rewards-notifications-toggle');
  const beforeChecked = (await notifToggle.getAttribute('aria-checked')) === 'true';
  await notifToggle.click();
  const expectedChecked = beforeChecked ? 'false' : 'true';
  await expect(notifToggle).toHaveAttribute('aria-checked', expectedChecked);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const res = await chrome.storage.local.get('rewards_prefs:v1');
          return (res['rewards_prefs:v1'] as { notificationsEnabled?: boolean } | undefined)?.notificationsEnabled;
        }),
      { timeout: 10_000 }
    )
    .toBe(expectedChecked === 'true');
  await page.keyboard.press('Escape');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('rewards-rules-trigger')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('rewards-rules-trigger').click();
  await expect(page.getByTestId('rewards-notifications-toggle')).toHaveAttribute('aria-checked', expectedChecked);
  await page.keyboard.press('Escape');

  // Claim a completed quest & verify celebration portal, floating +pts, live feedback & persistence across reload
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByTestId('rewards-tab-quests').click();
  const claimButtons = page.locator('[data-testid^="rewards-claim-quest-"]');
  const firstClaimBtn = claimButtons.first();
  await expect(firstClaimBtn).toBeVisible({ timeout: 15_000 });
  const claimTestId = (await firstClaimBtn.getAttribute('data-testid'))!;
  const claimedQuestId = claimTestId.replace('rewards-claim-quest-', '');
  await firstClaimBtn.click();
  await expect(page.getByTestId('rewards-celebration-portal')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByTestId(`rewards-float-pts-${claimedQuestId}`)).toBeVisible({ timeout: 5_000 });
  await expect(page.getByTestId('rewards-claim-feedback')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId(`rewards-quest-claimed-${claimedQuestId}`)).toBeVisible({ timeout: 10_000 });
  await assertNoHorizontalOverflow(page);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId(`rewards-quest-claimed-${claimedQuestId}`)).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('rewards-tab-overview').click();
  await expect(page.getByTestId('rewards-total-points')).toBeVisible({ timeout: 20_000 });
  const pointsAfterClaim = Number((await page.getByTestId('rewards-total-points').innerText()).replace(/[^0-9]/g, ''));
  expect(pointsAfterClaim).toBeGreaterThanOrEqual(initialPoints + 50);

  // Open PointsReceiptDrawer
  const firstReceiptRow = page.locator('[data-testid^="rewards-receipt-row-"]').first();
  await expect(firstReceiptRow).toBeVisible({ timeout: 10_000 });
  await firstReceiptRow.click();
  await expect(page.getByTestId('rewards-receipt-drawer')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('rewards-receipt-credited')).toBeVisible();
  await page.keyboard.press('Escape');

  // Open SeasonShareDrawer -> non-empty offline Canvas, copy button & PNG download export work cleanly
  await page.getByTestId('rewards-share-trigger').click();
  await expect(page.getByTestId('rewards-share-drawer')).toBeVisible({ timeout: 10_000 });
  const shareCanvas = page.getByTestId('rewards-share-canvas');
  await expect(shareCanvas).toBeVisible();
  await expect
    .poll(
      () =>
        shareCanvas.evaluate((node: HTMLCanvasElement) => {
          const ctx = node.getContext('2d');
          if (!ctx || node.width === 0 || node.height === 0) return 0;
          const data = ctx.getImageData(0, 0, Math.min(node.width, 200), Math.min(node.height, 200)).data;
          let painted = 0;
          for (let i = 3; i < data.length; i += 4) {
            if (data[i]! > 0) painted += 1;
          }
          return painted;
        }),
      { timeout: 10_000 }
    )
    .toBeGreaterThanOrEqual(100);
  await expect(page.getByTestId('rewards-share-copy-btn')).toBeEnabled();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('rewards-share-download-btn').click()
  ]);
  expect(download.suggestedFilename()).toMatch(/\.png$/i);
  await expect(page.getByTestId('rewards-share-status')).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');

  // Toggle Privacy Mode -> points/stats mask as •••• across Rewards, /me, and ShareCard
  await page.evaluate(async () => {
    await chrome.storage.local.set({ command_hide_balances: true });
  });
  await expect(page.getByTestId('rewards-total-points')).toContainText('••••', { timeout: 10_000 });
  await page.getByTestId('rewards-share-trigger').click();
  await expect(page.getByTestId('rewards-share-privacy-notice')).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await page.evaluate(async () => {
    await chrome.storage.local.set({ command_hide_balances: false });
  });
  await expect(page.getByTestId('rewards-total-points')).not.toContainText('••••', { timeout: 10_000 });

  // Verify Extension Popup (360x600) & Mobile Sidepanel (390x844) Home Strip + /rewards tabs + live burst no-overflow + /me/badges invariance
  const popup = await openPopup(extensionContext, extensionId, '/');
  await popup.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(popup.getByTestId('rewards-home-strip')).toBeVisible({ timeout: 20_000 });
  await popup.getByTestId('rewards-home-strip').click();
  await verifyAllTabsResponsive(popup, 'popup');
  const popupClaimBtn = popup.locator('[data-testid^="rewards-claim-quest-"]').first();
  await expect(popupClaimBtn).toBeVisible({ timeout: 10_000 });
  await popupClaimBtn.click();
  await expect(popup.getByTestId('rewards-celebration-portal')).toBeVisible({ timeout: 5_000 });
  await assertNoHorizontalOverflow(popup);
  await popup.close();

  const mobile = await openSidepanel(extensionContext, extensionId, '/');
  await expect(mobile.getByTestId('rewards-home-strip')).toBeVisible({ timeout: 20_000 });
  await mobile.getByTestId('rewards-home-strip').click();
  await verifyAllTabsResponsive(mobile, 'mobile');
  await mobile.goto(`chrome-extension://${extensionId}/sidepanel.html#/me/badges`, { waitUntil: 'domcontentloaded' });
  await expect(mobile.getByTestId('my-badges-page')).toBeVisible({ timeout: 15_000 });
  await mobile.close();

  // Capture /exchange payloads during BOTH 0 bps (silent) and 5 bps (discounted) Perps orders
  const capturedExchange: CapturedExchangeRequest[] = [];
  await extensionContext.route(`${fakeHl.apiUrl}/exchange`, async route => {
    const raw = route.request().postDataJSON() as Record<string, unknown> | null;
    if (raw && typeof raw.action === 'object' && raw.action !== null) {
      const action = raw.action as Record<string, unknown>;
      const type = String(action.type ?? '');
      const orders = Array.isArray(action.orders) ? (action.orders as Array<Record<string, unknown>>) : [];
      capturedExchange.push({
        type,
        builder: action.builder as { b?: string; f?: number } | undefined,
        maxFeeRate: typeof action.maxFeeRate === 'string' ? action.maxFeeRate : undefined,
        builderArg: typeof action.builder === 'string' ? action.builder : undefined,
        reduceOnly: typeof orders[0]?.r === 'boolean' ? orders[0].r : undefined
      });
    }
    await route.continue();
  });

  // Onboard Perps under maxBuilderFeeBps = 0, verify zero fee pill + omitted builder fields on wire
  await openFullpage(extensionContext, extensionId, '/markets/perps', { width: 1280, height: 800 }, page);
  await page.getByTestId('perps-enable-trigger').click();
  const perpsOnboarding = page.getByTestId('perps-onboarding-drawer');
  await expect(perpsOnboarding).toBeVisible({ timeout: 20_000 });
  const perpsContinue = perpsOnboarding.getByTestId('perps-onboarding-continue');
  await expect(perpsContinue).toBeDisabled();
  await perpsOnboarding.getByTestId('perps-onboarding-consent').click();
  await perpsContinue.click();
  const perpsRoot = page.getByTestId('perps-root');
  await expect(perpsRoot).toBeVisible({ timeout: 20_000 });
  await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burnerAddress = (await perpsRoot.getAttribute('data-address'))!;
  await postHlControl('/_control/credit', { address: burnerAddress, amount: '500', target: 'perp' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-equity-value')).toContainText('$500.00', { timeout: 15_000 });
  await page.getByTestId('perps-settings-trigger').click();
  await expect(page.getByTestId('perps-settings-pro-toggle')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog')).not.toContainText(/0\s*bps|builder fee/i);
  await page.keyboard.press('Escape');

  await page.getByTestId('perps-market-row-BTC').click();
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-open-long-cta').click();
  await expect(page.getByTestId('perps-trade')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-size-input').fill('0.005');
  await expect(page.getByTestId('perps-fee-tier-pill')).toHaveCount(0);
  await swipeOrderConfirm(page);
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  expect(capturedExchange.some(r => r.type === 'order' && r.reduceOnly === false)).toBe(true);
  expect(capturedExchange.some(r => r.type === 'approveBuilderFee')).toBe(false);
  expect(capturedExchange.some(r => r.type === 'order' && r.builder !== undefined)).toBe(false);

  // 3. Switch remote config to maxBuilderFeeBps = 5 and verify Rewards Tiers/Rules + discounted Perps order + reduceOnly omission
  capturedExchange.length = 0;
  mainnetState.maxBuilderFeeBps = 5;
  mainnetState.version += 1;
  await forgetFixtureConfig(page, 'mainnet');

  await openFullpage(extensionContext, extensionId, '/rewards/tiers', { width: 1280, height: 800 }, page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('rewards-tiers-tab')).toContainText(/%\s*off|bps/i, { timeout: 20_000 });
  await page.getByTestId('rewards-rules-trigger').click();
  await expect(page.getByTestId('rewards-rules-fee-section')).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');

  await openFullpage(extensionContext, extensionId, '/markets/perps', { width: 1280, height: 800 }, page);
  await page.getByTestId('perps-market-row-BTC').click();
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-open-long-cta').click();
  await expect(page.getByTestId('perps-trade')).toBeVisible({ timeout: 15_000 });
  const feePill = page.getByTestId('perps-fee-tier-pill');
  await expect(feePill).toBeVisible({ timeout: 20_000 });
  await expect(feePill).toContainText(/-\d+%/);
  await page.getByTestId('perps-size-input').fill('0.005');
  await swipeOrderConfirm(page);
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });

  const approvalReq = capturedExchange.find(r => r.type === 'approveBuilderFee');
  expect(approvalReq).toBeDefined();
  expect(approvalReq?.maxFeeRate).toBe('0.05%');
  expect(approvalReq?.builderArg?.toLowerCase()).toBe(BUILDER_ADDRESS);

  const openOrderReq = capturedExchange.find(r => r.type === 'order' && r.reduceOnly === false);
  expect(openOrderReq?.builder?.b?.toLowerCase()).toBe(BUILDER_ADDRESS);
  expect(openOrderReq?.builder?.f).toBeGreaterThanOrEqual(1);
  expect(openOrderReq?.builder?.f).toBeLessThan(50);

  // Toggle pro mode on market page so reduceOnly toggle renders, then verify pill hides & reduceOnly omits action.builder
  capturedExchange.length = 0;
  await page.getByTestId('perps-market-pro-toggle').click();
  await page.getByTestId('perps-open-long-cta').click();
  await expect(page.getByTestId('perps-trade')).toBeVisible({ timeout: 15_000 });
  await expect(feePill).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-trade').getByRole('radio', { name: /short/i }).click();
  await page.getByTestId('perps-reduce-only-toggle').click();
  await expect(feePill).toHaveCount(0);
  await page.getByTestId('perps-size-input').fill('0.005');
  await swipeOrderConfirm(page);
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  const reduceOrderReq = capturedExchange.find(r => r.type === 'order' && r.reduceOnly === true);
  expect(reduceOrderReq).toBeDefined();
  expect(reduceOrderReq?.builder).toBeUndefined();

  // 4. Wallet Reset / Purge verification: re-importing a distinct seed on /reset-wallet purges rewardsReceipts & KV keys
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/reset-wallet`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 });
  await page.locator('#import-link').click();
  await page.getByTestId('import-seed-phrase').waitFor({ timeout: 15_000 });
  const seedWords = 'legal winner thank year wave sausage worth useful legal winner thank yellow'.split(' ');
  for (let i = 0; i < seedWords.length; i++) {
    await page.locator(`#seed-phrase-input-${i}`).fill(seedWords[i]!);
  }
  await page.getByRole('button', { name: /continue/i }).click();
  await expect(page).toHaveURL(/create-password|reset-wallet/);
  await page.locator('input[placeholder="Enter password"]').first().fill(IMPORTED_WALLET_PASSWORD);
  await page.locator('input[placeholder="Enter password again"]').first().fill(IMPORTED_WALLET_PASSWORD);
  await page.getByRole('button', { name: /continue/i }).click();
  await page.getByTestId('import-recovery-method').waitFor({ timeout: 15_000 });
  await page.getByText(/import public account/i).click();
  await page.getByTestId('reused-phrase-acknowledge').click();
  await page.getByRole('button', { name: /continue/i }).click();
  await page.getByTestId('onboarding-confirmation-submit').click();
  await dismissTelemetryConsent(page, { timeoutMs: 30_000 });
  await expect(page.getByRole('button', { name: /open wallet/i })).toBeVisible({ timeout: 30_000 });

  const postResetCounts = await page.evaluate(async kvKeys => {
    const kv = await chrome.storage.local.get([...kvKeys]);
    const remainingKv = kvKeys.filter(k => kv[k] !== undefined);
    const receiptCount = await new Promise<number>(resolve => {
      const req = indexedDB.open('TridentMain');
      req.onerror = () => resolve(-1);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('rewardsReceipts')) {
          db.close();
          resolve(0);
          return;
        }
        const tx = db.transaction(['rewardsReceipts'], 'readonly');
        const countReq = tx.objectStore('rewardsReceipts').count();
        countReq.onsuccess = () => {
          db.close();
          resolve(countReq.result);
        };
        countReq.onerror = () => {
          db.close();
          resolve(-1);
        };
      };
    });
    return { remainingKv, receiptCount };
  }, REWARDS_KV_KEYS);

  expect(postResetCounts.remainingKv).toEqual([]);
  expect(postResetCounts.receiptCount).toBe(0);

  await page.close();
});
