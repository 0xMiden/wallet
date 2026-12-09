import type { BrowserContext, Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  encodingVariantsOf,
  startFakeAlertsPushServer,
  type FakeAlertsPushServer
} from '../e2e/helpers/fake-alerts-push';
import { startFakeHyperliquidServer, type FakeHyperliquidServer } from '../e2e/helpers/fake-hyperliquid';
import { startFakePredictionsServer, type FakePredictionsServer } from '../e2e/helpers/fake-predictions';
import {
  eligibilityFixtureUrl,
  setEligibilityFixtureConfig,
  setEligibilityFixtureState
} from '../e2e/helpers/feature-eligibility';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 20_000, extensionHeadless: true });

const SCREENSHOT_DIR = 'test-results/alerts-notifications';

let fakeAlerts: FakeAlertsPushServer;
let fakeHl: FakeHyperliquidServer;
let fakePred: FakePredictionsServer;
let originalTestnetConfig: Record<string, unknown> & { network: string; version: number } | null = null;

async function snap(page: Page, name: string): Promise<void> {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
  await page.screenshot({ path: join(SCREENSHOT_DIR, name), fullPage: false });
}

async function openExtensionPage(
  extensionContext: BrowserContext,
  extensionId: string,
  route = '/',
  surface: 'fullpage' | 'sidepanel' = 'fullpage',
  existing?: Page
): Promise<Page> {
  const page = existing ?? (await extensionContext.newPage());
  await page.setViewportSize(surface === 'fullpage' ? { width: 1280, height: 800 } : { width: 390, height: 844 });
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  const html = surface === 'fullpage' ? 'fullpage.html' : 'sidepanel.html';
  const url = `chrome-extension://${extensionId}/${html}#${normalizedRoute}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  const unlock = page.locator('#unlock-password');
  const readyMarker = page
    .getByTestId('command-portfolio-surface')
    .or(page.getByRole('navigation'))
    .or(page.getByTestId('alerts-hub'))
    .or(page.getByTestId('perps-market'))
    .or(page.getByTestId('predictions-event-detail'))
    .or(unlock);
  await readyMarker.first().waitFor({ timeout: 30_000 });

  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

async function waitForAlertsSyncTick(page: Page): Promise<void> {
  await expect(page.getByTestId('alerts-remote-optin-toggle')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('alerts-category-toggle-perps')).toBeVisible({ timeout: 20_000 });
}

test.beforeAll(async () => {
  fakeAlerts = await startFakeAlertsPushServer();
  fakeHl = await startFakeHyperliquidServer('testnet');
  fakePred = await startFakePredictionsServer('testnet');

  const res = await fetch(`${eligibilityFixtureUrl()}/testnet.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch base testnet config: ${res.status}`);
  }
  const base = (await res.json()) as Record<string, unknown> & {
    network: string;
    version: number;
    features?: Record<string, boolean>;
  };
  originalTestnetConfig = base;

  await setEligibilityFixtureConfig({
    ...base,
    version: base.version + 300,
    features: {
      ...(base.features ?? {}),
      perps: true,
      predictions: true,
      alertsPush: true
    },
    perps: {
      apiUrl: fakeHl.apiUrl,
      wsBaseUrl: fakeHl.wsUrl,
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 20,
      termsVersion: '1'
    },
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: fakePred.apiUrl,
      wsBaseUrl: fakePred.wsUrl,
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 1,
      termsVersion: '1'
    },
    alerts: {
      serviceUrl: fakeAlerts.url,
      platforms: { ios: true, android: true, extension: true, desktop: true }
    }
  });

  await setEligibilityFixtureState('allowed', {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: true
  });
});

test.afterAll(async () => {
  if (originalTestnetConfig) {
    await setEligibilityFixtureConfig(originalTestnetConfig);
  }
  await setEligibilityFixtureState('allowed');
  await Promise.all([fakeAlerts?.stop(), fakeHl?.stop(), fakePred?.stop()]);
});

test('actionable alerts full E2E: zero-egress default, chart target line, E2EE remote push, zero-leak APNs/FCM wire check, inbox decrypt, snooze, and 1-tap deep-link', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(240_000);

  await importWallet(extensionContext, extensionId);

  // 1. Default zero-egress and Private lockscreen privacy check
  const page = await openExtensionPage(extensionContext, extensionId, '/alerts?tab=settings', 'fullpage');
  await waitForAlertsSyncTick(page);

  await expect(page.getByTestId('alerts-privacy-mode-private')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('alerts-privacy-mode-rich')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('alerts-remote-optin-toggle')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('alerts-preview-title')).toContainText('Bread Wallet Alert');
  await snap(page, '01-settings-private-default.png');

  // Verify zero network traffic hit the push backend while opted out
  expect(fakeAlerts.getRequests().length).toBe(0);
  expect(await fakeAlerts.getProfileCount()).toBe(0);

  // 2. Create Perps BTC price alert on mobile sidepanel & verify Recharts ReferenceLine on chart
  const sidepanel = await openExtensionPage(extensionContext, extensionId, '/', 'sidepanel');
  await expect(
    sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Perps' })
  ).toBeVisible({ timeout: 20_000 });
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/perps/market/BTC`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(sidepanel.getByTestId('perps-simple-chart')).toBeVisible({ timeout: 20_000 });
  await expect(sidepanel.getByTestId('perps-market-alert-bell')).toBeVisible({ timeout: 15_000 });

  await sidepanel.getByTestId('perps-market-alert-bell').click();
  await expect(sidepanel.getByTestId('quick-alert-drawer')).toBeVisible({ timeout: 10_000 });

  const btcTargetInput = sidepanel.getByTestId('quick-alert-target-input');
  await btcTargetInput.fill('106432');
  await expect(sidepanel.getByTestId('quick-alert-repeat-toggle')).toHaveAttribute('aria-checked', 'false');
  // Enable Repeat so we can later also test Snooze 24h on an active rule
  await sidepanel.getByTestId('quick-alert-repeat-toggle').click();
  await snap(sidepanel, '02-quick-alert-drawer-perps.png');
  await sidepanel.getByTestId('quick-alert-save-btn').click();
  await expect(sidepanel.getByTestId('quick-alert-drawer')).toHaveCount(0);

  // Recharts ReferenceLine target overlay is rendered inside perps-simple-chart
  await expect(sidepanel.locator('[data-testid="perps-simple-chart"] .recharts-reference-line')).toHaveCount(1, {
    timeout: 15_000
  });
  await snap(sidepanel, '03-perps-chart-target-line.png');

  // Still zero backend requests before user opts in to remote push
  expect(fakeAlerts.getRequests().length).toBe(0);

  // 3. Edit the created rule in-place via /alerts?tab=rules and verify zero duplicate creation
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=rules`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('alerts-rules-tab')).toBeVisible({ timeout: 15_000 });
  const editButton = page.locator('[data-testid^="alert-rule-edit-"]').first();
  await expect(editButton).toBeVisible({ timeout: 15_000 });
  const editTestId = await editButton.getAttribute('data-testid');
  const perpsRuleId = (editTestId ?? '').replace('alert-rule-edit-', '');
  expect(perpsRuleId.length).toBeGreaterThanOrEqual(4);

  await editButton.click();
  await expect(page.getByTestId('quick-alert-drawer')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('quick-alert-save-btn')).toContainText('Save Changes');
  await page.getByTestId('quick-alert-target-input').fill('108765');
  await page.getByTestId('quick-alert-save-btn').click();
  await expect(page.getByTestId('quick-alert-drawer')).toHaveCount(0);

  await expect(page.locator('[data-testid^="alert-rule-row-"]')).toHaveCount(1);
  await expect(page.getByTestId(`alert-rule-row-${perpsRuleId}`)).toContainText('108,765');
  await snap(page, '04-rules-tab-edited-in-place.png');

  // 4. Opt in to Remote E2EE Push -> verifies challenge auth, X25519 key upload, and rule sync
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=settings`, {
    waitUntil: 'domcontentloaded'
  });
  await waitForAlertsSyncTick(page);
  await page.getByTestId('alerts-remote-optin-toggle').click();
  await expect(page.getByTestId('alerts-remote-optin-toggle')).toHaveAttribute('aria-checked', 'true');

  await expect.poll(() => fakeAlerts.getProfileCount(), { timeout: 20_000 }).toBe(1);
  await expect.poll(() => fakeAlerts.getDeviceCount(), { timeout: 20_000 }).toBe(1);
  await expect.poll(() => fakeAlerts.getSyncedRuleCount(), { timeout: 20_000 }).toBe(1);

  const recordedPaths = fakeAlerts.getRequests().map(r => `${r.method} ${r.path}`);
  expect(recordedPaths).toContain('POST /v1/auth/nonce');
  expect(recordedPaths).toContain('POST /v1/auth/login');
  expect(recordedPaths).toContain('PUT /v1/devices');
  expect(recordedPaths).toContain('PUT /v1/rules/sync');

  // Seed companion iOS APNs & Android FCM devices (Private mode) on the same profile
  await fakeAlerts.seedMobileDevicesForActiveProfile('private');
  fakeAlerts.clearCapturedPushes();

  // 5. Trigger server-side rule evaluation with a crossing BTC-PERP mark price ($112,345 > $108,765)
  const evalRes = await fakeAlerts.evaluateNow({
    perpsMidsByNetwork: { testnet: { BTC: 112345 } }
  });
  expect(evalRes.triggered).toBe(1);

  // Verify real HTTP deliveries to loopback APNs & FCM sinks with strict zero-leak invariants
  const apnsPushes = fakeAlerts.getCapturedApns();
  const fcmPushes = fakeAlerts.getCapturedFcm();
  expect(apnsPushes.length).toBeGreaterThanOrEqual(1);
  expect(fcmPushes.length).toBeGreaterThanOrEqual(1);

  const wireStrings = [...apnsPushes.map(p => p.rawBody), ...fcmPushes.map(p => p.rawBody)];
  const sensitiveSecrets = ['108765', '112345', 'BTC-PERP', '/perps/market/BTC'];
  for (const wire of wireStrings) {
    for (const secret of sensitiveSecrets) {
      for (const variant of encodingVariantsOf(secret)) {
        expect(wire).not.toContain(variant);
      }
    }
  }

  const parsedApns = JSON.parse(apnsPushes[0]!.rawBody) as {
    aps?: { alert?: { title?: string; body?: string } };
    e2eeEnvelope?: string;
  };
  expect(parsedApns.aps?.alert?.title).toBe('Bread Alert');
  expect(typeof parsedApns.e2eeEnvelope).toBe('string');
  expect((parsedApns.e2eeEnvelope ?? '').length).toBeGreaterThanOrEqual(32);

  // 6. Trigger coordinator inbox poll & verify Vault E2EE decryption, unread bell badge, Privacy preview, Snooze, and 1-tap CTA
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('home-alerts-bell-unread')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId('home-alerts-bell-unread')).toContainText('1');
  await snap(page, '05-home-bell-badge-unread.png');

  await page.getByTestId('home-alerts-bell').click();
  await expect(page.getByTestId('alerts-hub')).toBeVisible({ timeout: 15_000 });
  const inboxCard = page.locator('[data-testid^="alert-inbox-card-"]').first();
  await expect(inboxCard).toBeVisible({ timeout: 15_000 });
  await expect(inboxCard).toContainText('BTC-PERP crossed 108765');
  await expect(inboxCard).toContainText('112345 USD');
  await snap(page, '06-inbox-decrypted-e2ee-card.png');

  // Verify Settings Privacy lockscreen toggle updates live preview and persists
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=settings`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByTestId('alerts-privacy-mode-rich').click();
  await expect(page.getByTestId('alerts-privacy-mode-rich')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('alerts-preview-title')).toContainText('BTC crossed target price');
  await snap(page, '07-settings-rich-preview.png');
  await page.getByTestId('alerts-privacy-mode-private').click();
  await expect(page.getByTestId('alerts-privacy-mode-private')).toHaveAttribute('aria-checked', 'true');

  // Verify Snooze 24h syncs remotely to worker DB
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=rules`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByTestId(`alert-rule-snooze-${perpsRuleId}`).click();
  await expect
    .poll(
      async () => {
        const synced = await fakeAlerts.getSyncedRules();
        return synced.find(r => r.rule_id === perpsRuleId)?.snoozed_until ?? 0;
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThanOrEqual(Date.now());

  // 7. Click 1-tap primary action CTA on decrypted inbox card -> deep-links to Perps BTC Market & marks inbox item read
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=inbox`, {
    waitUntil: 'domcontentloaded'
  });
  const tradeAction = page.locator('[data-testid^="alert-inbox-action-"]').first();
  await expect(tradeAction).toBeVisible({ timeout: 15_000 });
  await tradeAction.click();
  await expect(page).toHaveURL(/\/perps\/trade\/BTC/, { timeout: 20_000 });
  await expect(page.getByRole('radiogroup', { name: /Trade BTC/i })).toBeVisible({ timeout: 20_000 });
  await snap(page, '08-actionable-deep-link-perps.png');

  // Returning to Home shows unread badge cleared
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('home-alerts-bell-unread')).toHaveCount(0);

  await sidepanel.close();
  await page.close();
});
