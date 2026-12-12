import { chromium, expect, test, type Page } from '@playwright/test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { TEST_CONSUME_AUTHORIZATION_KEY } from '../../../../src/lib/miden/sdk/test-consume-authorization';
import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { loadMainnetDocument } from '../../helpers/mainnet-bridge-read';
import { blockMainnetConsumeAuthorization } from '../../helpers/mainnet-consume-authorization';
import { importWallet } from '../../helpers/import-wallet';
import { fillPublishedMarketsQuote } from '../../helpers/mainnet-markets-quote';

test.describe.configure({ mode: 'serial', retries: 0, timeout: 240_000 });
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const frameRate = 24;
const nightlyExtensionId = 'dfkbipcpggpmndndboecmjgjdgcncbhl';
const verifyOnly = process.env.MARKETS_WALKTHROUGH_VERIFY_ONLY === '1';
const hold = (ms: number) => new Promise<void>(wait => setTimeout(wait, verifyOnly ? 0 : ms));

async function selectLens(page: Page, lens: string, content: string) {
  await page.getByTestId(`markets-lens-${lens}`).click();
  await expect(page.getByTestId(content)).toBeVisible();
}

async function returnToMarkets(page: Page) {
  const workbench = page.getByTestId('command-workbench');
  const toolbar = (await workbench.isVisible()) ? workbench : page;
  await toolbar.getByRole('button', { name: 'Back', exact: true }).first().click();
}

async function publishedMarketsFunding() {
  const published = parseBridgeConfig(await loadMainnetDocument(), 'mainnet');
  const perps = published?.perps;
  const predictions = published?.predictions;
  const perpsFunding = perps?.funding.nearIntents;
  const predictionsFunding = predictions?.funding.nearIntents;
  if (!published?.features.perps || !perps?.platforms.extension || !perpsFunding?.serviceUrl) {
    throw new Error('Perps funding is unavailable under the published mainnet policy');
  }
  if (!published.features.predictions || !predictions?.platforms.extension || !predictionsFunding?.serviceUrl) {
    throw new Error('Predictions funding is unavailable under the published mainnet policy');
  }
  return { perps: perpsFunding, predictions: predictionsFunding };
}

async function requireNightlyQuoteAdmission(serviceUrl: string) {
  const origin = `chrome-extension://${nightlyExtensionId}`;
  const response = await fetch(`${serviceUrl.replace(/\/$/, '')}/v0/quote`, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    },
    signal: AbortSignal.timeout(12_000)
  });
  expect(response.status, '1Click nightly quote admission').toBe(204);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
}

test('walks through Markets on a nightly wallet using actual mainnet market data', async () => {
  if (process.env.E2E_NETWORK !== 'mainnet') throw new Error('The walkthrough requires a mainnet build');
  if (process.env.MARKETS_WALKTHROUGH_CONFIG_ONLY === '1') {
    await publishedMarketsFunding();
    return;
  }
  const secret = process.env.E2E_MAINNET_PLAIN_SEED;
  const frames = process.env.MARKETS_WALKTHROUGH_FRAMES;
  const progress = process.env.MARKETS_WALKTHROUGH_PROGRESS;
  if (!secret || !frames || !progress) throw new Error('The mainnet walkthrough inputs are missing');
  const stage = (name: string) => writeFile(progress, name + '\n');
  await stage('1Click quote admission');
  delete process.env.E2E_MAINNET_PLAIN_SEED;
  const funding = await publishedMarketsFunding();
  for (const url of new Set(Object.values(funding).map(route => route.serviceUrl))) await requireNightlyQuoteAdmission(url);
  await stage('wallet setup');

  const profile = await mkdtemp(join(tmpdir(), 'bread-markets-walkthrough-'));
  const extension = resolve('dist/chrome_unpacked');
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });

  try {
    const serviceWorker =
      context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }));
    const extensionId = new URL(serviceWorker.url()).host;
    expect(extensionId).toBe(nightlyExtensionId);
    const walletHome = `chrome-extension://${extensionId}/sidepanel.html`;

    await blockMainnetConsumeAuthorization(serviceWorker);
    await serviceWorker.evaluate(() => chrome.storage.local.set({ auto_consume_setting: false }));
    await context.addInitScript(() => {
      localStorage.setItem('auto_consume_setting', JSON.stringify(false));
    });
    await importWallet(context, extensionId, secret.trim().split(/\s+/));
    const writeGuardRetained = await serviceWorker.evaluate(async key => {
      const required = `${key}_required`;
      const settings = await chrome.storage.local.get([key, required, 'auto_consume_setting']);
      const marker = settings[required];
      return (
        settings[key] === undefined &&
        marker !== null &&
        typeof marker === 'object' &&
        !Array.isArray(marker) &&
        Object.keys(marker).length === 1 &&
        marker.status === 'blocked' &&
        settings.auto_consume_setting === false
      );
    }, TEST_CONSUME_AUTHORIZATION_KEY);
    expect(writeGuardRetained, 'Recovered mainnet recorder must remain quote only').toBe(true);

    // Recovery wipes the privacy preference. Reapply it before opening any recorded screen.
    const balancesHidden = await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ command_hide_balances: true });
      return (await chrome.storage.local.get('command_hide_balances')).command_hide_balances === true;
    });
    expect(balancesHidden, 'Recording must start with balances hidden').toBe(true);

    const page = await context.newPage();
    await stage('mainnet Markets entry');
    await page.setViewportSize({ width: 400, height: 900 });
    await page.goto(`${walletHome}#/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
    await page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Markets', exact: true }).click();
    await expect(page).toHaveURL(/\/sidepanel\.html#\/markets/);
    await expect(page.getByTestId('command-workbench')).toHaveCount(0);
    await expect(page.getByTestId('markets-root')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('markets-pulse-view')).toBeVisible();

    await page.evaluate(() => {
      const sawFundingError = () => {
        const failure = /could not fetch a funding quote|withdrawal failed/i;
        if (![...document.querySelectorAll('[role="alert"]')].some(alert => failure.test(alert.textContent ?? ''))) return;
        document.documentElement.dataset.marketsWalkthroughFundingError = 'true';
        observer.disconnect();
      };
      const observer = new MutationObserver(sawFundingError);
      observer.observe(document.body, { childList: true, characterData: true, subtree: true });
      sawFundingError();
    });

    await mkdir(frames, { recursive: true });
    const capture = verifyOnly ? null : await context.newCDPSession(page);
    let latest: Buffer | undefined;
    let written = 0;
    let writing: Promise<void> | undefined;
    let captureError: unknown;
    capture?.on('Page.screencastFrame', ({ data, sessionId }) => {
      latest = Buffer.from(data, 'base64');
      void capture?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await capture?.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 85,
      maxWidth: 400,
      maxHeight: 900
    });
    const timer = setInterval(() => {
      if (!latest || writing || captureError) return;
      const number = String(++written).padStart(5, '0');
      writing = writeFile(join(frames, `${number}.jpg`), latest)
        .catch(error => { captureError = error; })
        .finally(() => { writing = undefined; });
    }, 1000 / frameRate);

    async function previewFunding(venue: 'perps' | 'predictions') {
      for (const action of ['deposit', 'withdraw', 'history'] as const) {
        const trigger = page.getByTestId(
          venue === 'perps' ? `perps-action-${action}` : `predictions-${action}-btn`
        );
        await trigger.click();
        const screen = page.getByTestId(`${venue}-${action}`);
        await expect(screen).toBeVisible();
        await expect(screen.getByRole('alert')).toHaveCount(0);
        if (action !== 'history') {
          const amount = screen.getByTestId(`${venue}-${action}-amount`);
          await expect(amount).toHaveValue('');
          if (action === 'deposit') {
            const route = funding[venue];
            const endpoint = `${route.serviceUrl.replace(/\/$/, '')}/v0/quote`;
            await fillPublishedMarketsQuote(page, amount, '15', endpoint, { funding: route, direction: 'deposit', venue });
            const estimate = screen.getByTestId(`${venue}-${action}-quote`);
            await expect(estimate).toBeVisible({ timeout: 18_000 });
            await expect(screen.getByRole('alert')).toHaveCount(0);
            await estimate.scrollIntoViewIfNeeded();
          }
        }
        await hold(3000);
        if (action === 'history') {
          const tabs = venue === 'perps' ? ['Funding', 'Orders', 'Transfers'] : ['Transfers'];
          for (const tab of tabs) {
            const button = screen.getByRole('radio', { name: tab, exact: true });
            await button.click();
            await expect(button).toHaveAttribute('aria-checked', 'true');
            await hold(1500);
          }
        }
        if (await page.getByRole('button', { name: 'Back', exact: true }).first().isVisible()) {
          await returnToMarkets(page);
        }
        const root = page.getByTestId(`${venue}-root`);
        await expect(root).toBeVisible();
      }
    }

    try {
      await stage('Pulse and search');
      await hold(3500);

      const searchInput = page.getByTestId('markets-search-input');
      if (!(await searchInput.isVisible())) await page.getByTestId('markets-search-toggle').click();
      await searchInput.fill('ETH');
      const search = page.getByTestId('markets-search-overlay');
      await expect(search).toBeVisible();
      await expect(search).toContainText('ETH', { timeout: 30_000 });
      await hold(3300);
      await page.keyboard.press('Escape');
      await expect(searchInput).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(search).not.toBeVisible();

      await stage('Spot and watchlist');
      await selectLens(page, 'spot', 'markets-spot-view');
      const spot = page.getByTestId('markets-spot-view');
      const spotRow = spot.getByTestId('markets-spot-row-ETH').first();
      await expect(spotRow).toBeVisible({ timeout: 30_000 });
      await hold(3200);
      const star = spot.getByTestId('markets-spot-star-ETH').first();
      await star.click();
      await expect(star).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('markets-spot-filter-watchlist').click();
      await expect(spotRow).toBeVisible();
      await hold(2700);
      await spotRow.click();
      await expect(page.getByTestId('token-detail-hero')).toBeVisible();
      await page.getByTestId('token-detail-price').scrollIntoViewIfNeeded();
      await hold(3500);
      await returnToMarkets(page);

      await stage('Perps markets and pro chart');
      await selectLens(page, 'perps', 'perps-root');
      const btc = page.getByTestId('perps-market-row-BTC');
      await expect(btc).toBeVisible({ timeout: 30_000 });
      await hold(3200);
      await btc.click();
      const perpsDetail = page.getByTestId('perps-market');
      await expect(perpsDetail.getByTestId('perps-simple-chart')).toBeVisible();
      await hold(3300);
      await perpsDetail.getByRole('radio', { name: '4h', exact: true }).click();
      await hold(2800);
      const perpsPro = page.getByTestId('perps-market-pro-toggle');
      await perpsPro.click();
      await expect(page.getByTestId('perps-candlestick-chart').locator('canvas').first()).toBeVisible({ timeout: 15_000 });
      await hold(7500);
      const perpsBook = page.getByTestId('perps-order-book');
      if (!(await perpsBook.isVisible())) {
        await page.getByTestId('perps-pro-tabs').getByRole('radio', { name: 'Order Book', exact: true }).click();
      }
      await perpsBook.scrollIntoViewIfNeeded();
      await hold(3300);
      await stage('Perps order form');
      await page.getByTestId('perps-open-long-cta').click();
      const perpsOnboarding = page.getByTestId('perps-onboarding');
      const perpsForm = page.getByTestId('perps-trade');
      const perpsSize = page.getByTestId('perps-size-input');
      await expect(perpsOnboarding.or(perpsSize).first()).toBeVisible();
      if (await perpsOnboarding.isVisible()) {
        await hold(2500);
        await perpsOnboarding.getByTestId('perps-onboarding-consent').click();
        await perpsOnboarding.getByTestId('perps-onboarding-continue').click();
      }
      await expect(perpsForm).toBeVisible();
      await expect(perpsSize).toHaveValue('');
      await expect(perpsForm.getByRole('alert')).toHaveCount(0);
      await expect(page.getByTestId('perps-risk-ribbon')).toBeVisible();
      await hold(3800);
      await perpsForm.getByRole('radio', { name: 'Short', exact: true }).click();
      await perpsForm.getByRole('radio', { name: 'Limit', exact: true }).click();
      await page.getByTestId('perps-limit-price-input').fill('80000');
      await hold(3200);
      await returnToMarkets(page);
      await expect(perpsDetail).toBeVisible();
      await returnToMarkets(page);
      await expect(page.getByTestId('perps-root')).toBeVisible();
      await expect(page.getByTestId('perps-equity-value')).toHaveText('••••••', { timeout: 20_000 });
      await stage('Perps positions, funding, and history');
      const perpsPosition = page.getByTestId(/^perps-position-row-/).first();
      if (await perpsPosition.isVisible()) {
        await perpsPosition.click();
        await expect(page.getByTestId('perps-position')).toBeVisible();
        await hold(2400);
        await returnToMarkets(page);
        await expect(page.getByTestId('perps-root')).toBeVisible();
      }
      await previewFunding('perps');

      await stage('Prediction markets and event detail');
      await selectLens(page, 'predictions', 'predictions-root');
      const eventRows = page.getByTestId(/^predictions-(market|group)-card-/);
      await expect(eventRows.first()).toBeVisible({ timeout: 30_000 });
      await hold(3300);
      const btcEvents = eventRows.filter({ hasText: /bitcoin|btc/i });
      const datedBtcEvents = page
        .getByTestId(/^predictions-market-card-/)
        .filter({ hasText: /bitcoin|btc/i })
        .filter({ hasText: /\bUTC\b/i });
      const hasDatedMarket = (await datedBtcEvents.count()) > 0;
      const event = hasDatedMarket ? datedBtcEvents.first() : (await btcEvents.count()) ? btcEvents.first() : eventRows.first();
      await event.locator('button').first().click();
      const predictionDetail = page.getByTestId('predictions-event-detail');
      await expect(predictionDetail).toBeVisible();
      if (hasDatedMarket) {
        await expect(predictionDetail.getByRole('heading', { level: 1, name: /\bUTC\b/i }).first()).toBeVisible();
      }
      await hold(3500);
      await predictionDetail.getByRole('radio', { name: '4H', exact: true }).click();
      await hold(2800);
      const noChart = predictionDetail.getByRole('button', { name: 'No', exact: true, pressed: false });
      if ((await noChart.count()) === 1) {
        await noChart.click();
        await expect(predictionDetail.getByRole('button', { name: 'No', exact: true, pressed: true })).toBeVisible();
        await hold(1800);
      }
      const predictionsBook = page.getByTestId('predictions-order-book');
      await predictionsBook.scrollIntoViewIfNeeded();
      await hold(2800);
      await predictionDetail.getByRole('radio', { name: 'Rules', exact: true }).click();
      await hold(2800);
      await stage('Predictions order form');
      await page.getByTestId('predictions-detail-buy-yes').click();
      const predictionOnboarding = page.getByTestId('predictions-onboarding');
      const shares = page.getByTestId('predictions-shares-input');
      await expect(predictionOnboarding.or(shares).first()).toBeVisible();
      if (await predictionOnboarding.isVisible()) {
        await hold(2500);
        await predictionOnboarding.getByTestId('predictions-onboarding-consent').click();
        await predictionOnboarding.getByTestId('predictions-onboarding-continue').click();
      }
      const predictionForm = page.getByTestId('predictions-order-entry');
      await expect(predictionForm).toBeVisible();
      await expect(shares).toHaveValue('');
      await expect(predictionForm.getByRole('alert')).toHaveCount(0);
      await hold(3200);
      await predictionForm.getByTestId('predictions-side-no').click();
      await hold(3200);
      await predictionForm.getByRole('radio', { name: 'Limit', exact: true }).click();
      await page.getByTestId('predictions-limit-price-input').fill('45');
      await hold(3200);
      await predictionForm.getByRole('radio', { name: 'Sell', exact: true }).click();
      await expect(predictionForm.getByRole('alert')).toHaveCount(0);
      await hold(3200);
      await returnToMarkets(page);
      await expect(predictionDetail).toBeVisible();
      await returnToMarkets(page);
      await expect(page.getByTestId('predictions-root')).toBeVisible();
      await expect(page.getByTestId('predictions-portfolio-equity')).toHaveText('••••••', { timeout: 20_000 });
      await stage('Predictions positions, funding, and history');
      const position = page.getByTestId(/^predictions-position-row-/).first();
      if (await position.isVisible()) {
        await position.click();
        await expect(page.getByTestId('predictions-position-detail')).toBeVisible();
        await hold(3000);
        await returnToMarkets(page);
      }
      await previewFunding('predictions');

      await stage('return to Pulse');
      await selectLens(page, 'pulse', 'markets-pulse-view');
      await hold(3600);
    } finally {
      clearInterval(timer);
      await writing;
      await capture?.send('Page.stopScreencast');
      await capture?.detach();
    }
    if (captureError) throw captureError;
    expect(await page.locator('html').getAttribute('data-markets-walkthrough-funding-error')).toBeNull();
    if (!verifyOnly) expect(written).toBeGreaterThanOrEqual(frameRate * 60);
    await stage('recording complete');
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
