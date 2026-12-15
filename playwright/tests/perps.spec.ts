import type { BrowserContext, Page } from '@playwright/test';
import http from 'node:http';

import { PERPS_STALE_PRICE_MS } from '../../src/lib/perps/config';
import { startFakeHyperliquidServer, type FakeHyperliquidServer } from '../e2e/helpers/fake-hyperliquid';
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

let fakeHl: FakeHyperliquidServer;
let capturedBurner2Address = '';

interface TestnetConfigDoc {
  network: string;
  version: number;
  features?: Record<string, boolean>;
  [key: string]: unknown;
}

async function buildPerpsTestnetConfig(hl: FakeHyperliquidServer): Promise<TestnetConfigDoc> {
  const res = await fetch(`${eligibilityFixtureUrl()}/testnet.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch base testnet config: ${res.status}`);
  }
  const base = (await res.json()) as TestnetConfigDoc;
  return {
    ...base,
    version: base.version + 100,
    features: {
      ...(base.features ?? {}),
      perps: true
    },
    perps: {
      apiUrl: hl.apiUrl,
      wsBaseUrl: hl.wsUrl,
      isTestnet: true,
      platforms: {
        ios: true,
        android: true,
        extension: true,
        desktop: true
      },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: '1',
      funding: {
        cctp: {
          chainId: 421614,
          usdc: '0x1baAbB04529D43a73232B713C0FE471f7c7334d5',
          tokenMessengerWithFees: '0x0000000000000000000000000000000000000001',
          cctpForwarder: '0x0000000000000000000000000000000000000002',
          bridge2: '0x0000000000000000000000000000000000000003',
          hyperEvmDomain: 19,
          relay: {
            baseUrl: 'https://relay.example.invalid',
            executor: '0x0000000000000000000000000000000000000004',
            calibur: {
              address: '0x0000000000000000000000000000000000000005',
              runtimeHash: `0x${'11'.repeat(32)}`,
              domainName: 'Calibur',
              domainVersion: '1.0.0'
            }
          }
        }
      }
    }
  };
}

async function postControl(path: string, body: Record<string, unknown>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      `${fakeHl.apiUrl}${path}`,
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
  await page.setViewportSize({ width: 900, height: 760 });
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const url = `chrome-extension://${extensionId}/fullpage.html#${normalizedRoute}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const unlock = page.locator('#unlock-password');
  const navOrPage = page
    .getByTestId('command-portfolio-surface')
    .or(page.getByRole('navigation'))
    .or(page.getByTestId('advanced-settings'))
    .or(unlock);
  await navOrPage.first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

async function swipeOrderConfirm(page: Page): Promise<void> {
  const submit = page.getByTestId('perps-order-swipe');
  await expect(submit).toBeEnabled({ timeout: 10_000 });
  await submit.click();
}

test.beforeAll(async () => {
  fakeHl = await startFakeHyperliquidServer('testnet');
  const config = await buildPerpsTestnetConfig(fakeHl);
  await setEligibilityFixtureConfig(config);
  await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: true });
});

test.afterAll(async () => {
  await setEligibilityFixtureState('allowed');
  if (fakeHl) await fakeHl.stop();
});

test('perps full lifecycle: eligibility, onboarding, burners, trading, PnL, withdraw, Close-Only, stale feed', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(360_000);

  // 1. Geolock hidden when perps=false & $0 exposure (Markets collapses to Spot-only), then revealed when perps=true
  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: false,
    predictions: false
  });
  await importWallet(extensionContext, extensionId);

  const page = await openExtensionPage(extensionContext, extensionId, '/');
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 20_000 });
  const marketsDockButton = page.getByRole('navigation').getByRole('button', { name: 'Markets', exact: true });
  await expect(marketsDockButton).toBeVisible({ timeout: 20_000 });
  await marketsDockButton.click();
  await expect(page.getByTestId('markets-spot-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('markets-lens-rail')).toHaveCount(0);
  await expect(page.getByTestId('markets-lens-perps')).toHaveCount(0);

  const sidepanel = await extensionContext.newPage();
  await sidepanel.setViewportSize({ width: 390, height: 844 });
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
  const sideNav = sidepanel.getByRole('navigation');
  await expect(sideNav).toBeVisible({ timeout: 20_000 });
  await expect(sideNav.getByRole('button', { name: 'Perps' })).toHaveCount(0);
  await sideNav.getByRole('button', { name: 'Markets' }).click();
  await expect(sidepanel.getByTestId('markets-spot-view')).toBeVisible({ timeout: 15_000 });
  await expect(sidepanel.getByTestId('markets-lens-perps')).toHaveCount(0);

  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: false
  });
  await forgetFixtureConfig(page, 'testnet');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(marketsDockButton).toBeVisible({ timeout: 20_000 });

  await sidepanel.reload({ waitUntil: 'domcontentloaded' });
  await expect(sidepanel.getByTestId('markets-lens-perps')).toBeVisible({ timeout: 20_000 });
  await sidepanel.close();

  await marketsDockButton.click();
  await expect(page.getByTestId('markets-lens-perps')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('markets-lens-perps').click();
  await expect(page.getByTestId('perps-root')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('perps-market-row-BTC')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('perps-enable-banner')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-enable-trigger').click();
  await expect(page.getByTestId('perps-onboarding-drawer')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-onboarding-consent').click();
  await page.getByTestId('perps-onboarding-continue').click();
  await expect(page.getByTestId('perps-burner-switcher-trigger')).toBeVisible({ timeout: 15_000 });

  // 2. Multi-burner switcher: rename Burner #0, cancel then confirm $1.00 create modal, switch back to #0
  const perpsRoot = page.getByTestId('perps-root');
  const switcherTrigger = page.getByTestId('perps-burner-switcher-trigger');
  await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burner0Address = (await perpsRoot.getAttribute('data-address'))!;

  await switcherTrigger.click();
  await expect(page.getByTestId('perps-burner-row-0')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('perps-rename-burner-0').click();
  await page.getByTestId('perps-rename-input-0').fill('Alpha Vault');
  await page.getByTestId('perps-rename-save-0').click();
  await expect(page.getByTestId('perps-burner-row-0')).toContainText('Alpha Vault');

  await page.getByTestId('perps-create-burner-button').click();
  await expect(page.getByTestId('perps-create-burner-cancel')).toBeVisible({ timeout: 5_000 });
  await page.getByTestId('perps-create-burner-cancel').click();
  await expect(page.getByTestId('perps-burner-row-1')).toHaveCount(0);

  await page.getByTestId('perps-create-burner-button').click();
  await page.getByTestId('perps-create-burner-confirm').click();
  await expect(switcherTrigger).toContainText('Trading 2', { timeout: 10_000 });

  await switcherTrigger.click();
  await page.getByTestId('perps-burner-row-0').click();
  await expect(switcherTrigger).toContainText('Alpha Vault', { timeout: 10_000 });

  // 3. Fund Spot USDC ($500 - $1 activation fee = $499 Spot), Spot -> Perp transfer, Pro chart + OrderBook, open Long
  await postControl('/_control/credit', { address: burner0Address, amount: '500', target: 'spot' });
  await page.getByTestId('perps-action-withdraw').click();
  await expect(page.getByTestId('perps-withdraw')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-transfer-spot-to-perp')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-transfer-spot-to-perp').click();
  await expect(page.getByTestId('perps-transfer-spot-to-perp')).toHaveCount(0, { timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-equity-value')).toContainText('$499.00', { timeout: 15_000 });

  await page.getByTestId('perps-market-row-BTC').click();
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-simple-chart')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('perps-market-pro-toggle').click();
  await expect(page.getByTestId('perps-pro-split')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-order-book')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('perps-open-long-cta').click();
  await expect(page.getByTestId('perps-trade')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-size-input').fill('0.01');
  await swipeOrderConfirm(page);

  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-root')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('perps-position-row-BTC')).toBeVisible({ timeout: 15_000 });

  // Verify sidebar (<560px) renders PerpsHomeStrip on Home and Pro tabs (Chart / Book) on Market Detail
  const sidebarCheck = await extensionContext.newPage();
  await sidebarCheck.setViewportSize({ width: 390, height: 844 });
  await sidebarCheck.goto(`chrome-extension://${extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(sidebarCheck.getByTestId('perps-home-strip')).toBeVisible({ timeout: 20_000 });
  await sidebarCheck.goto(`chrome-extension://${extensionId}/sidepanel.html#/perps/market/BTC`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(sidebarCheck.getByTestId('perps-pro-tabs')).toBeVisible({ timeout: 15_000 });
  await sidebarCheck.close();

  // 4. Mark price move -> PositionDetail -> PnLShareCard -> Close Position -> History & Withdraw3
  await postControl('/_control/price', { coin: 'BTC', price: '96500' });
  await page.getByTestId('perps-position-row-BTC').click();
  await expect(page.getByTestId('perps-position')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-position')).toContainText('+$15.00', { timeout: 10_000 });

  await page.getByTestId('perps-position-share-btn').click();
  await expect(page.getByTestId('perps-pnl-canvas')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-pnl-show-dollar-toggle').click();
  await page.keyboard.press('Escape');

  await page.getByTestId('perps-position-close-btn').click();
  await page.getByTestId('perps-close-drawer-submit').click();
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-position-row-BTC')).toHaveCount(0, { timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const text = await page.getByTestId('perps-equity-value').innerText();
        return Number(text.replace(/[^0-9.-]/g, ''));
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThan(510);

  await page.getByTestId('perps-action-history').click();
  await expect(page.getByTestId('perps-history')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-history')).toContainText('BTC', { timeout: 10_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('perps-action-withdraw').click();
  await expect(page.getByTestId('perps-withdraw')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-withdraw-amount').fill('25');
  await expect(page.getByTestId('perps-withdraw-submit')).toBeEnabled({ timeout: 10_000 });
  await page.getByTestId('perps-withdraw-submit').click();
  await expect(page.getByTestId('perps-withdraw-password')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-withdraw-password').fill(IMPORTED_WALLET_PASSWORD);
  await page.getByTestId('perps-withdraw-auth-confirm').click();
  await expect(page.getByTestId('perps-root')).toBeVisible({ timeout: 15_000 });
  expect(fakeHl.exchange.withdrawals).toHaveLength(1);
  expect(fakeHl.exchange.withdrawals[0]!.grossAmount).toBe('25');

  // 5. Open small position, verify stale-feed warning, then Close-Only Safe Mode surviving reload, then close back to $0
  await page.getByTestId('perps-market-row-BTC').click();
  await page.getByTestId('perps-open-long-cta').click();
  await page.getByTestId('perps-size-input').fill('0.01');
  await swipeOrderConfirm(page);
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-position-row-BTC')).toBeVisible({ timeout: 15_000 });

  await postControl('/_control/fault', { staleMode: true });
  await expect(page.getByTestId('perps-stale-feed-banner')).toBeVisible({ timeout: PERPS_STALE_PRICE_MS + 5_000 });
  await postControl('/_control/fault', { staleMode: false });

  await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: false });
  await forgetFixtureConfig(page, 'testnet');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-close-only-banner')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('perps-action-deposit')).toBeDisabled();
  await expect(page.getByTestId('perps-action-withdraw')).toBeEnabled();

  await page.getByTestId('perps-position-row-BTC').click();
  await page.getByTestId('perps-position-close-btn').click();
  await page.getByTestId('perps-close-drawer-submit').click();
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-position-row-BTC')).toHaveCount(0, { timeout: 15_000 });

  // Capture deterministic Burner #2 address for the fresh-restore recovery test below
  await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: true });
  await forgetFixtureConfig(page, 'testnet');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-burner-switcher-trigger')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-burner-switcher-trigger').click();
  await page.getByTestId('perps-create-burner-button').click();
  await page.getByTestId('perps-create-burner-confirm').click();
  await expect(page.getByTestId('perps-burner-switcher-trigger')).toContainText('Trading 3', { timeout: 10_000 });
  await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 10_000 });
  capturedBurner2Address = (await perpsRoot.getAttribute('data-address'))!;
  expect(capturedBurner2Address).not.toBe(burner0Address);

  await page.close();
});

test('recovery gap-limit scan discovers deterministic Burner #2 on freshly restored wallet', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(240_000);

  expect(capturedBurner2Address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  await postControl('/_control/reset', {});
  await postControl('/_control/credit', { address: capturedBurner2Address, amount: '75', target: 'perp' });
  await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: true });

  await importWallet(extensionContext, extensionId);
  const page = await openExtensionPage(extensionContext, extensionId, '/settings/advanced-settings');
  await expect(page.getByTestId('advanced-perps-recovery')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('advanced-perps-recovery').click();
  await expect(page.getByTestId('perps-recovery')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('perps-recovery-run-scan').click();
  await expect(page.getByTestId('perps-recovery')).toContainText('#3', { timeout: 65_000 });
  await expect(page.getByTestId('perps-recovery')).toContainText('$75.00', { timeout: 10_000 });
  await expect(page.getByTestId('perps-recovery-scan-next')).toBeVisible();

  await page.close();
});

test('perps deposit progress waits on /generating-transaction/:txId until Hyperliquid credits and shows funded balance after Done', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(180_000);

  await postControl('/_control/reset', {});
  await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: true });

  await importWallet(extensionContext, extensionId);
  const page = await openExtensionPage(extensionContext, extensionId, '/perps');
  await expect(page.getByTestId('perps-enable-trigger')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-enable-trigger').click();
  await expect(page.getByTestId('perps-onboarding-drawer')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-onboarding-consent').click();
  await page.getByTestId('perps-onboarding-continue').click();

  const perpsRoot = page.getByTestId('perps-root');
  await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burner0Address = (await perpsRoot.getAttribute('data-address'))!;

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/receive`, { waitUntil: 'domcontentloaded' });
  const accountEl = page.getByTestId('receive-address-full');
  await expect(accountEl).toBeVisible({ timeout: 15_000 });
  const accountId = (await accountEl.textContent())?.trim();
  if (!accountId) throw new Error('Mock wallet account address missing on /receive');

  const txId = 'mock-perps-deposit-tx-1';
  const transferId = 'perps-cctp-dep-e2e-1';
  const nowMs = Date.now();
  await page.evaluate(
    async ({ accountId: acct, burnerAddress, txId: midenId, transferId: trId, now }) => {
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('TridentMain');
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(new Error('Could not open TridentMain IndexedDB'));
        open.onsuccess = () => {
          const db = open.result;
          try {
            const tx = db.transaction(['transactions', 'perpsTransfers'], 'readwrite');
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onabort = () => {
              db.close();
              reject(new Error('Failed to seed Perps deposit rows'));
            };
            tx.objectStore('transactions').add({
              id: midenId,
              type: 'bridged-send',
              accountId: acct,
              amount: 50_000_000n,
              status: 2,
              stage: 'complete',
              initiatedAt: Math.floor(now / 1000) - 5,
              completedAt: Math.floor(now / 1000),
              displayIcon: 'SEND',
              extraInputs: {
                provider: 'usdcx',
                destinationAddress: burnerAddress,
                destinationNetwork: 421614,
                marketDeposit: {
                  venue: 'perps',
                  transferId: trId,
                  burnerIndex: 0,
                  burnerAddress,
                  rail: 'usdcx-cctp',
                  amountUsd: '50',
                  expectedNetUsd: '50',
                  returnPath: '/perps'
                }
              }
            });
            tx.objectStore('perpsTransfers').add({
              id: trId,
              accountId: acct,
              burnerIndex: 0,
              burnerAddress,
              direction: 'deposit',
              rail: 'usdcx-cctp',
              status: 'settling',
              substage: 'awaiting-hypercore-credit',
              sweepPendingSince: now,
              amountUsd: '50',
              expectedNetUsd: '50',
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
    { accountId, burnerAddress: burner0Address, txId, transferId, now: nowMs }
  );

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/generating-transaction/${txId}`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByText('50 USDCx')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Bridging to Hyperliquid').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Crediting Hyperliquid balance').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('market-deposit-success')).toHaveCount(0);

  await postControl('/_control/credit', { address: burner0Address, amount: '50', target: 'perp' });

  await expect(page.getByTestId('market-deposit-success')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText('Your funds are now available on Hyperliquid.')).toBeVisible();
  await page.getByTestId('market-deposit-done').click();

  await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('perps-equity-value')).toContainText('$50.00', { timeout: 15_000 });
  await page.close();
});
