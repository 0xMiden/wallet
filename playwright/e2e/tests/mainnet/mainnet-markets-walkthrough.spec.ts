import { chromium, expect, test, type Locator, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ChromeWalletPage } from '../../helpers/wallet-page';

test.describe.configure({ mode: 'serial', retries: 0, timeout: 240_000 });
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

const frameRate = 12;
const hold = (ms: number) => new Promise<void>(wait => setTimeout(wait, ms));

async function selectLens(page: Page, lens: string, content: string) {
  await page.getByTestId(`markets-lens-${lens}`).click();
  await expect(page.getByTestId(content)).toBeVisible();
}

async function returnToMarkets(page: Page) {
  const commandBack = page.getByTestId('command-workbench').getByRole('button', { name: 'Back', exact: true });
  await commandBack.first().click();
}

async function chooseMarket(rows: Locator, testId: string) {
  const preferred = rows.filter({ hasText: 'BTC' }).first();
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  await (await preferred.count() ? preferred : rows.first()).click();
  await expect(rows.page().getByTestId(testId)).toBeVisible();
}

test('walks through Markets on a nightly wallet using actual mainnet market data', async () => {
  if (process.env.E2E_NETWORK !== 'mainnet') throw new Error('The walkthrough requires a mainnet build');
  const secret = process.env.E2E_MAINNET_PLAIN_SEED;
  const frames = process.env.MARKETS_WALKTHROUGH_FRAMES;
  if (!secret || !frames) throw new Error('The mainnet walkthrough inputs are missing');
  delete process.env.E2E_MAINNET_PLAIN_SEED;

  const profile = await mkdtemp(join(tmpdir(), 'bread-markets-walkthrough-'));
  const extension = resolve('dist/chrome_unpacked');
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });

  try {
    const serviceWorker =
      context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }));
    const extensionId = new URL(serviceWorker.url()).host;
    const walletHome = `chrome-extension://${extensionId}/fullpage.html`;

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
    await page.goto(`${walletHome}#/markets`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
    await expect(page.getByTestId('markets-root')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
    await setup.close();

    await mkdir(frames, { recursive: true });
    const capture = await context.newCDPSession(page);
    let latest: Buffer | undefined;
    let written = 0;
    let writing: Promise<void> | undefined;
    let captureError: unknown;
    capture.on('Page.screencastFrame', ({ data, sessionId }) => {
      latest = Buffer.from(data, 'base64');
      void capture.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await capture.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 85,
      maxWidth: 1440,
      maxHeight: 900
    });
    const timer = setInterval(() => {
      if (!latest || writing || captureError) return;
      const number = String(++written).padStart(5, '0');
      writing = writeFile(join(frames, `${number}.jpg`), latest)
        .catch(error => { captureError = error; })
        .finally(() => { writing = undefined; });
    }, 1000 / frameRate);

    try {
      await hold(3500);

      await page.getByTestId('markets-search-input').fill('ETH');
      const search = page.getByTestId('markets-search-overlay');
      await expect(search).toBeVisible();
      await expect(search).toContainText('ETH', { timeout: 30_000 });
      await hold(3300);
      await page.keyboard.press('Escape');
      await expect(search).not.toBeVisible();

      await selectLens(page, 'spot', 'markets-spot-view');
      const spot = page.getByTestId('markets-spot-view');
      const spotRow = spot.getByTestId(/^markets-spot-row-/).first();
      await expect(spotRow).toBeVisible({ timeout: 30_000 });
      await hold(3200);
      const star = spotRow.getByTestId(/^markets-spot-star-/);
      await star.click();
      await expect(star).toHaveAttribute('aria-pressed', 'true');
      await hold(2200);
      await spotRow.click();
      await expect(page.getByTestId('token-detail-hero')).toBeVisible();
      await hold(3500);
      await returnToMarkets(page);

      await selectLens(page, 'perps', 'perps-root');
      const perpsRows = page.getByTestId(/^perps-market-row-/);
      await expect(perpsRows.first()).toBeVisible({ timeout: 30_000 });
      await hold(3200);
      await chooseMarket(perpsRows, 'perps-market');
      await hold(3300);
      const perpsPro = page.getByTestId('perps-market-pro-toggle');
      await perpsPro.click();
      await hold(3300);
      await page.getByTestId('perps-open-long-cta').click();
      const perpsOnboarding = page.getByTestId('perps-onboarding-drawer');
      if (await perpsOnboarding.isVisible()) {
        await hold(2500);
        await perpsOnboarding.getByTestId('perps-onboarding-consent').click();
        await perpsOnboarding.getByTestId('perps-onboarding-continue').click();
      }
      await expect(page.getByTestId('perps-trade')).toBeVisible();
      await page.getByTestId('perps-size-input').fill('25');
      await expect(page.getByTestId('perps-risk-ribbon')).toBeVisible();
      await hold(3800);
      await page.getByTestId('perps-trade').getByRole('radio', { name: 'Limit', exact: true }).click();
      await expect(page.getByTestId('perps-limit-price-input')).toBeVisible();
      await hold(3200);
      await returnToMarkets(page);
      await returnToMarkets(page);
      const perpsDeposit = page.getByTestId('perps-action-deposit');
      if (await perpsDeposit.isVisible()) {
        await perpsDeposit.click();
        await expect(page.getByTestId('perps-deposit')).toBeVisible();
        await hold(3000);
        await returnToMarkets(page);
      }
      const perpsWithdraw = page.getByTestId('perps-action-withdraw');
      if (await perpsWithdraw.isVisible()) {
        await perpsWithdraw.click();
        await expect(page.getByTestId('perps-withdraw')).toBeVisible();
        await hold(3000);
        await returnToMarkets(page);
      }

      await selectLens(page, 'predictions', 'predictions-root');
      const eventRows = page.getByTestId(/^predictions-(market|group)-card-/);
      await expect(eventRows.first()).toBeVisible({ timeout: 30_000 });
      await hold(3300);
      await chooseMarket(eventRows, 'predictions-event-detail');
      await hold(3800);
      await page.getByTestId('predictions-detail-buy-yes').click();
      const predictionOnboarding = page.getByTestId('predictions-onboarding');
      if (await predictionOnboarding.isVisible()) {
        await hold(2500);
        await predictionOnboarding.getByTestId('predictions-onboarding-consent').click();
        await predictionOnboarding.getByTestId('predictions-onboarding-continue').click();
      }
      const predictionForm = page.getByTestId('predictions-order-entry');
      await expect(predictionForm).toBeVisible();
      await page.getByTestId('predictions-shares-input').fill('40');
      await hold(3200);
      await predictionForm.getByTestId('predictions-side-no').click();
      await hold(3200);
      await predictionForm.getByRole('radio', { name: 'Limit', exact: true }).click();
      await expect(page.getByTestId('predictions-limit-price-input')).toBeVisible();
      await hold(3200);
      await returnToMarkets(page);
      await returnToMarkets(page);
      const predictionDeposit = page.getByTestId('predictions-deposit-btn');
      if (await predictionDeposit.isVisible()) {
        await predictionDeposit.click();
        await expect(page.getByTestId('predictions-deposit')).toBeVisible();
        await hold(3000);
        await returnToMarkets(page);
      }
      const predictionWithdraw = page.getByTestId('predictions-withdraw-btn');
      if (await predictionWithdraw.isVisible()) {
        await predictionWithdraw.click();
        await expect(page.getByTestId('predictions-withdraw')).toBeVisible();
        await hold(3000);
        await returnToMarkets(page);
      }

      await selectLens(page, 'pulse', 'markets-pulse-view');
      await hold(3600);
    } finally {
      clearInterval(timer);
      await writing;
      await capture.send('Page.stopScreencast');
      await capture.detach();
    }
    if (captureError) throw captureError;
    expect(written).toBeGreaterThan(200);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
