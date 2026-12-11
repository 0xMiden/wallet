import { chromium, expect, test, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { eligibilityFixtureUrl, setEligibilityFixtureConfig, setEligibilityFixtureState } from '../../helpers/feature-eligibility';
import { ChromeWalletPage } from '../../helpers/wallet-page';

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

async function configureMarketsWalkthrough() {
  const response = await fetch(eligibilityFixtureUrl() + '/mainnet.json');
  if (!response.ok) throw new Error('The nightly mainnet policy fixture is unavailable');
  const policy = (await response.json()) as {
    network: string;
    version: number;
    features: Record<string, boolean>;
    perps?: {
      apiUrl: string;
      wsBaseUrl: string;
      isTestnet: boolean;
      platforms: Record<string, boolean>;
      termsVersion: string;
      funding: { nearIntents?: { serviceUrl: string } };
    };
    predictions?: unknown;
  };
  const venue = policy.perps;
  if (
    policy.network !== 'mainnet' ||
    policy.features.perps !== true ||
    venue?.isTestnet !== false ||
    !venue.funding.nearIntents
  ) {
    throw new Error('The mainnet Markets venue and funding configuration are unavailable');
  }
  await setEligibilityFixtureConfig({
    ...policy,
    features: { ...policy.features, predictions: true },
    predictions: policy.predictions ?? {
      venue: 'hyperliquid-hip4',
      apiUrl: venue.apiUrl,
      wsBaseUrl: venue.wsBaseUrl,
      isTestnet: false,
      platforms: venue.platforms,
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 10,
      termsVersion: venue.termsVersion,
      funding: { nearIntents: venue.funding.nearIntents }
    }
  });
  await setEligibilityFixtureState('allowed', { wallet: true, perps: true, predictions: true });
  return venue.funding.nearIntents.serviceUrl;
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
    await configureMarketsWalkthrough();
    return;
  }
  const secret = process.env.E2E_MAINNET_PLAIN_SEED;
  const frames = process.env.MARKETS_WALKTHROUGH_FRAMES;
  const progress = process.env.MARKETS_WALKTHROUGH_PROGRESS;
  if (!secret || !frames || !progress) throw new Error('The mainnet walkthrough inputs are missing');
  const stage = (name: string) => writeFile(progress, name + '\n');
  await stage('1Click quote admission');
  delete process.env.E2E_MAINNET_PLAIN_SEED;
  await requireNightlyQuoteAdmission(await configureMarketsWalkthrough());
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

    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ auto_consume_setting: false, command_hide_balances: true });
      const settings = await chrome.storage.local.get(['auto_consume_setting', 'command_hide_balances']);
      if (settings.auto_consume_setting !== false || settings.command_hide_balances !== true) {
        throw new Error('Isolated recording preferences were not applied');
      }
    });

    const setup = await context.newPage();
    await setup.addInitScript(() => {
      localStorage.setItem('auto_consume_setting', JSON.stringify(false));
    });
    const wallet = new ChromeWalletPage(setup, extensionId);
    await wallet.importOnChainWallet(secret.trim().split(/\s+/), randomBytes(24).toString('base64url'));

    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('auto_consume_setting', JSON.stringify(false));
    });
    await stage('mainnet Markets entry');
    await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });
    const portfolio = page.getByTestId('command-portfolio-surface');
    await expect(portfolio).toBeVisible({ timeout: 30_000 });
    const hideBalances = page.getByRole('button', { name: 'Hide balances', exact: true });
    if (await hideBalances.isVisible()) await hideBalances.click();
    await expect(portfolio).toContainText('Hidden');
    await page.setViewportSize({ width: 400, height: 900 });
    await page.goto(`${walletHome}#/markets`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
    await expect(page).toHaveURL(/\/sidepanel\.html#\/markets/);
    await expect(page.getByTestId('command-workbench')).toHaveCount(0);
    await expect(page.getByTestId('markets-root')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
    await setup.close();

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
        if (await trigger.isVisible()) {
          await trigger.click();
        } else {
          await page.goto(`${walletHome}#/${venue}/${action}`, { waitUntil: 'domcontentloaded' });
        }
        const screen = page.getByTestId(`${venue}-${action}`);
        await expect(screen).toBeVisible();
        await expect(screen.getByRole('alert')).toHaveCount(0);
        if (action !== 'history') {
          const amount = screen.getByTestId(`${venue}-${action}-amount`);
          await expect(amount).toHaveValue('');
          if (action === 'deposit' || venue === 'perps') {
            const nightlyPerpsDeposit = venue === 'perps' && action === 'deposit';
            await amount.fill(nightlyPerpsDeposit ? '7' : action === 'deposit' ? '15' : '25');
            const estimate = screen.getByTestId(`${venue}-${action}-quote`);
            const retry = screen.getByRole('button', { name: 'Retry', exact: true });
            await expect(estimate.or(retry).first()).toBeVisible({ timeout: 18_000 });
            if (await retry.isVisible()) {
              if (!verifyOnly) throw new Error('Restart the recording after verifying quote recovery');
              await retry.click();
            }
            await expect(estimate).toBeVisible({ timeout: 18_000 });
            if (nightlyPerpsDeposit) {
              await expect(screen.getByTestId('perps-deposit-submit')).toBeEnabled({ timeout: 25_000 });
            }
            await expect(screen.getByRole('alert')).toHaveCount(0);
            await estimate.scrollIntoViewIfNeeded();
          }
        }
        await hold(3000);
        if (await page.getByRole('button', { name: 'Back', exact: true }).first().isVisible()) {
          await returnToMarkets(page);
        }
        const root = page.getByTestId(`${venue}-root`);
        if (!(await root.isVisible())) {
          await page.goto(`${walletHome}#/${venue}`, { waitUntil: 'domcontentloaded' });
        }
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
      await stage('Perps funding and history');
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
    if (!verifyOnly) expect(written).toBeGreaterThanOrEqual(frameRate * 60);
    await stage('recording complete');
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
