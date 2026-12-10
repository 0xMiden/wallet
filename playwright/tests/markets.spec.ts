import type { BrowserContext, Locator, Page } from '@playwright/test';

import { startFakeHyperliquidServer, type FakeHyperliquidServer } from '../e2e/helpers/fake-hyperliquid';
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

interface TestnetConfigDoc {
  network: string;
  version: number;
  features?: Record<string, boolean>;
  [key: string]: unknown;
}

let fakeHl: FakeHyperliquidServer;
let fakePred: FakePredictionsServer;
let originalTestnetConfig: TestnetConfigDoc | null = null;

async function buildUnifiedTestnetConfig(
  hl: FakeHyperliquidServer,
  pred: FakePredictionsServer
): Promise<TestnetConfigDoc> {
  const res = await fetch(`${eligibilityFixtureUrl()}/testnet.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch base testnet config: ${res.status}`);
  }
  const base = (await res.json()) as TestnetConfigDoc;
  originalTestnetConfig = base;
  return {
    ...base,
    version: base.version + 300,
    features: {
      ...(base.features ?? {}),
      perps: true,
      predictions: true
    },
    perps: {
      apiUrl: hl.apiUrl,
      wsBaseUrl: hl.wsUrl,
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: '1'
    },
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: pred.apiUrl,
      wsBaseUrl: pred.wsUrl,
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 1,
      termsVersion: '1'
    }
  };
}

async function openExtensionPage(
  extensionContext: BrowserContext,
  extensionId: string,
  entry: 'fullpage.html' | 'sidepanel.html',
  route = '/',
  viewport = { width: 1440, height: 900 }
): Promise<Page> {
  const page = await extensionContext.newPage();
  await page.setViewportSize(viewport);
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const url = `chrome-extension://${extensionId}/${entry}#${normalizedRoute}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const unlock = page.locator('#unlock-password');
  const readySurface = page
    .getByTestId('command-portfolio-surface')
    .or(page.getByRole('navigation'))
    .or(page.getByTestId('markets-root'))
    .or(unlock);
  await readySurface.first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflowPx = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  expect(overflowPx).toBeLessThanOrEqual(1);
}

async function waitForMobileLayer(page: Page, pathname: string): Promise<Locator> {
  const layer = page.locator(`[data-page-layer="${pathname}"]:not([aria-hidden="true"])`).last();
  await expect(layer).toBeVisible({ timeout: 15_000 });
  return layer;
}

type MarketsCleanupStep = () => Promise<unknown>;

async function releaseMarketsMock(steps: readonly MarketsCleanupStep[]): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Markets mock release failed');
}

test('attempts every Markets cleanup step when restoring config fails', async () => {
  const called: string[] = [];
  const configError = new Error('config failed');
  const track =
    (step: string): MarketsCleanupStep =>
    async () => {
      called.push(step);
    };
  const failure = await releaseMarketsMock([
    async () => {
      called.push('config');
      throw configError;
    },
    track('state'),
    track('pred'),
    track('hl')
  ]).catch(error => error);

  expect(called).toEqual(['config', 'state', 'pred', 'hl']);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([configError]);
});

test.describe('markets mock', () => {
  test.beforeAll(async () => {
    fakeHl = await startFakeHyperliquidServer('testnet');
    fakePred = await startFakePredictionsServer('testnet');
    const config = await buildUnifiedTestnetConfig(fakeHl, fakePred);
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
    await releaseMarketsMock([
      async () => {
        if (originalTestnetConfig) await setEligibilityFixtureConfig(originalTestnetConfig);
      },
      () => setEligibilityFixtureState('allowed'),
      async () => {
        if (fakePred) await fakePred.stop();
      },
      async () => {
        if (fakeHl) await fakeHl.stop();
      }
    ]);
  });

  test(
    'unified Markets hub: desktop Command + Cmd+K + search + watchlist persistence + mobile drilldown + geo collapse',
    exerciseMarkets
  );
});

async function exerciseMarkets({
  extensionContext,
  extensionId
}: {
  extensionContext: BrowserContext;
  extensionId: string;
}) {
  test.setTimeout(300_000);
  await importWallet(extensionContext, extensionId);

  // 1. Desktop Command (1440x900)
  const command = await openExtensionPage(extensionContext, extensionId, 'fullpage.html', '/', {
    width: 1440,
    height: 900
  });
  await expect(command.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 20_000 });

  const dock = command.getByRole('navigation', { name: 'Wallet actions' });
  await expect(dock.getByRole('button')).toHaveCount(6);
  const marketsDockBtn = dock.getByRole('button', { name: 'Markets', exact: true });
  await expect(marketsDockBtn).toBeVisible();

  // Cmd+K Palette cross-venue search
  await command.keyboard.press('Control+k');
  const paletteInput = command.getByRole('combobox', { name: 'Search wallet actions' });
  await expect(paletteInput).toBeFocused({ timeout: 10_000 });
  await paletteInput.fill('btc');
  const listbox = command.getByRole('listbox', { name: 'Wallet actions' });
  await expect(listbox).toContainText('BTC-PERP', { timeout: 15_000 });
  await command.keyboard.press('Escape');
  await expect(paletteInput).toHaveCount(0);

  // Open Markets Command Workbench
  await marketsDockBtn.click();
  await expect(command.getByTestId('markets-command-workbench')).toBeVisible({ timeout: 15_000 });
  await expect(command.getByTestId('markets-lens-rail')).toBeVisible();
  await expect(command.getByTestId('markets-pulse-view')).toBeVisible();

  // Traverse all 4 lenses: Pulse -> Spot -> Perps -> Predict
  await command.getByTestId('markets-lens-spot').click();
  await expect(command.getByTestId('markets-lens-spot')).toHaveAttribute('aria-checked', 'true');
  await expect(command.getByTestId('markets-spot-view')).toBeVisible({ timeout: 15_000 });
  await command.getByTestId('markets-spot-sort-price').click();

  await command.getByTestId('markets-lens-perps').click();
  await expect(command.getByTestId('markets-lens-perps')).toHaveAttribute('aria-checked', 'true');
  await expect(command.getByTestId('perps-root')).toBeVisible({ timeout: 15_000 });
  await command.getByTestId('perps-sort-funding').click();

  // Star BTC-PERP while on Perps lens for watchlist persistence check
  const btcPerpStar = command.getByTestId('perps-market-row-BTC').locator('..').getByTestId('watchlist-star-perps-BTC');
  await btcPerpStar.click();
  await expect(btcPerpStar).toHaveAttribute('aria-pressed', 'true');

  await command.getByTestId('markets-lens-predictions').click();
  await expect(command.getByTestId('markets-lens-predictions')).toHaveAttribute('aria-checked', 'true');
  await expect(command.getByTestId('predictions-root')).toBeVisible({ timeout: 15_000 });

  await command.getByTestId('markets-lens-pulse').click();
  await expect(command.getByTestId('markets-pulse-view')).toBeVisible({ timeout: 15_000 });
  await expect(command.getByTestId('pulse-watchlist-row-perps:BTC')).toBeVisible({ timeout: 10_000 });

  // Unified Search in Command Workbench + 2-step Escape
  const searchInput = command.getByTestId('markets-search-input');
  await searchInput.fill('btc');
  const overlay = command.getByTestId('markets-search-overlay');
  await expect(overlay).toBeVisible({ timeout: 10_000 });
  await expect(overlay.getByTestId('search-result-perps-BTC')).toBeVisible({ timeout: 15_000 });
  await expect(overlay.getByTestId('search-result-predictions-101')).toBeVisible({ timeout: 15_000 });
  await command.keyboard.press('Escape');
  await expect(overlay).toBeVisible();
  await expect(searchInput).toHaveValue('');
  await command.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);

  // Minimize to Dashboard -> verify HomeWatchlistStrip persisted BTC-PERP across chrome.storage.local reload
  await command.getByTestId('command-workbench').getByRole('button', { name: 'Minimize' }).click();
  await expect(command.getByTestId('home-watchlist-strip')).toContainText('BTC-PERP', { timeout: 15_000 });
  await command.reload({ waitUntil: 'domcontentloaded' });
  await expect(command.getByTestId('home-watchlist-strip')).toContainText('BTC-PERP', { timeout: 20_000 });

  // Fail-closed ToS gate on direct /perps/deposit deep-link before onboarding acceptance
  const depositGate = await openExtensionPage(extensionContext, extensionId, 'fullpage.html', '/perps/deposit', {
    width: 1440,
    height: 900
  });
  await expect(depositGate.getByTestId('perps-onboarding')).toBeVisible({ timeout: 15_000 });
  await expect(depositGate.getByTestId('perps-deposit-submit')).toHaveCount(0);
  await depositGate.close();

  // Privacy toggle redacts portfolio ("Hidden") + Markets Perps equity ("••••••") and safely renders Spot
  await command.getByRole('button', { name: 'Hide balances' }).click();
  await expect(command.getByTestId('command-portfolio-surface')).toContainText('Hidden');
  await dock.getByRole('button', { name: 'Markets', exact: true }).click();
  await command.getByTestId('markets-lens-spot').click();
  await expect(command.getByTestId('markets-spot-view')).toBeVisible({ timeout: 15_000 });
  await expect(command.getByTestId('markets-spot-row-MIDEN')).toContainText('MIDEN');
  await command.getByTestId('markets-lens-perps').click();
  await command.getByTestId('perps-enable-trigger').click();
  await expect(command.getByTestId('perps-onboarding-drawer')).toBeVisible({ timeout: 15_000 });
  await command.getByTestId('perps-onboarding-consent').click();
  await command.getByTestId('perps-onboarding-continue').click();
  await expect(command.getByTestId('perps-equity-value')).toHaveText('••••••', { timeout: 20_000 });
  await command.getByTestId('command-workbench').getByRole('button', { name: 'Minimize' }).click();
  await command.getByRole('button', { name: 'Show balances' }).click();
  await expect(command.getByTestId('command-portfolio-surface')).not.toContainText('Hidden');
  await dock.getByRole('button', { name: 'Markets', exact: true }).click();
  await command.getByTestId('markets-lens-perps').click();
  await expect(command.getByTestId('perps-equity-value')).not.toHaveText('••••••', { timeout: 15_000 });
  await command.close();

  // 2. Mobile Sidepanel (390x844): 4 BottomNav tabs + cross-venue detail drilldown
  const sidepanel = await openExtensionPage(extensionContext, extensionId, 'sidepanel.html', '/', {
    width: 390,
    height: 844
  });
  expect(await sidepanel.locator('[data-tabbar-footer="true"] nav button').count()).toBe(4);
  await assertNoHorizontalOverflow(sidepanel);

  await sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Markets' }).click();
  const mobileMarkets = await waitForMobileLayer(sidepanel, '/markets');
  await expect(mobileMarkets.getByTestId('markets-lens-rail')).toBeVisible({ timeout: 15_000 });
  await assertNoHorizontalOverflow(sidepanel);

  // Switch lenses on Mobile and jump into Spot -> Perps -> Related Prediction
  for (const lens of ['spot', 'perps', 'predictions', 'perps'] as const) {
    await mobileMarkets.getByTestId(`markets-lens-${lens}`).click();
    await expect(mobileMarkets.getByTestId(`markets-lens-${lens}`)).toHaveAttribute('aria-checked', 'true');
  }

  await sidepanel.getByTestId('perps-market-row-BTC').click();
  const perpsDetailLayer = await waitForMobileLayer(sidepanel, '/perps/market/BTC');
  await expect(perpsDetailLayer.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await expect(perpsDetailLayer.getByTestId('related-markets-section')).toBeVisible({ timeout: 15_000 });
  await perpsDetailLayer.getByTestId('related-market-predictions:101').click();
  const predDetailLayer = await waitForMobileLayer(sidepanel, '/predictions/event/101');
  await expect(predDetailLayer.getByTestId('predictions-event-detail')).toBeVisible({ timeout: 15_000 });

  // 3. Geo Spot-Only Collapse hides LensRail and opens Spot directly
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: false,
    predictions: false
  });
  await forgetFixtureConfig(sidepanel, 'testnet');
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/markets`, { waitUntil: 'domcontentloaded' });
  await sidepanel.reload({ waitUntil: 'domcontentloaded' });
  await expect(sidepanel.getByTestId('markets-spot-view')).toBeVisible({ timeout: 20_000 });
  await expect(sidepanel.getByTestId('markets-lens-rail')).toHaveCount(0);
  await assertNoHorizontalOverflow(sidepanel);
  await sidepanel.close();
}
