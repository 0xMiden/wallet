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
let originalTestnetConfig: (Record<string, unknown> & { network: string; version: number }) | null = null;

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

async function expectPrivatePush(
  eventId: string,
  deviceId: string,
  envelope: string,
  plaintext: object,
  secrets: string[]
): Promise<void> {
  expect(envelope).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  const event = await fakeAlerts.d1
    .prepare('SELECT e2ee_envelope FROM inbox_events WHERE event_id = ?')
    .bind(eventId)
    .first<{ e2ee_envelope: string }>();
  expect(event).not.toBeNull();
  expect(JSON.parse(event!.e2ee_envelope)[deviceId]).toBe(envelope);

  const wire = JSON.stringify(plaintext);
  for (const secret of secrets) {
    expect(wire).not.toContain(secret);
    for (const variant of encodingVariantsOf(secret)) {
      expect(wire).not.toContain(variant);
    }
  }
}

async function expectPrivateWire(secrets: string[]): Promise<string> {
  const apnsPushes = fakeAlerts.getCapturedApns();
  const fcmPushes = fakeAlerts.getCapturedFcm();
  expect(apnsPushes).toHaveLength(1);
  expect(fcmPushes).toHaveLength(1);
  const { e2eeEnvelope: apnsEnvelope, ...apns } = JSON.parse(apnsPushes[0]!.rawBody);
  const { message, ...payload } = JSON.parse(fcmPushes[0]!.rawBody);
  const { data, ...messageFields } = message;
  const { e2eeEnvelope: fcmEnvelope, ...fcm } = data;
  expect(fcm.eventId).toBe(apns.eventId);
  await expectPrivatePush(apns.eventId, 'e2e_ios_device', apnsEnvelope, apns, secrets);
  await expectPrivatePush(
    fcm.eventId,
    'e2e_android_device',
    fcmEnvelope,
    { ...payload, message: { ...messageFields, data: fcm } },
    secrets
  );
  return apns.eventId;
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
  const marketsTab = sidepanel.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Markets' });
  await marketsTab.click({ timeout: 20_000 });
  await expect(sidepanel.getByTestId('markets-lens-perps')).toBeVisible({ timeout: 20_000 });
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
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=rules`, {
    waitUntil: 'domcontentloaded'
  });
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
  const registration = fakeAlerts.getRequests().find(req => req.method === 'PUT' && req.path === '/v1/devices');
  expect(registration?.deviceId).toBeTruthy();
  const walletDevice = await fakeAlerts.d1
    .prepare('SELECT profile_id, device_id FROM devices WHERE device_id = ?')
    .bind(registration!.deviceId)
    .first<{ profile_id: string; device_id: string }>();
  expect(walletDevice).not.toBeNull();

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
    perpsPricesByNetwork: { testnet: { BTC: { mid: 108000, mark: 112345 } } }
  });
  expect(evalRes.triggered).toBe(1);

  // Verify real HTTP deliveries to loopback APNs & FCM sinks with strict zero-leak invariants
  const priceAlertId = await expectPrivateWire(['108765', '112345', 'BTC-PERP', '/perps/market/BTC']);
  const parsedApns = JSON.parse(fakeAlerts.getCapturedApns()[0]!.rawBody) as {
    aps?: { alert?: { title?: string; body?: string } };
  };
  expect(parsedApns.aps?.alert?.title).toBe('Bread Alert');

  // 6. Wait for the background inbox poll & verify Vault E2EE decryption, unread bell badge, Privacy preview, Snooze, and 1-tap CTA
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('home-alerts-bell-unread')).toBeVisible({ timeout: 75_000 });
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
  const tradeAction = page.getByTestId(`alert-inbox-action-${priceAlertId}`);
  await expect(tradeAction).toBeVisible({ timeout: 15_000 });
  await tradeAction.click();
  const termsDrawer = page.getByTestId('perps-onboarding-drawer');
  await expect(termsDrawer).toBeVisible({ timeout: 20_000 });
  await termsDrawer.getByTestId('perps-onboarding-consent').click();
  await termsDrawer.getByTestId('perps-onboarding-continue').click();
  await expect(page).toHaveURL(/\/perps\/trade\/BTC/, { timeout: 20_000 });
  await expect(page.getByRole('radiogroup', { name: /Trade BTC/i })).toBeVisible({ timeout: 20_000 });
  await snap(page, '08-actionable-deep-link-perps.png');

  // Returning to Home shows unread badge cleared
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('command-portfolio-surface')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('home-alerts-bell-unread')).toHaveCount(0);

  // 8. Establish a live Perps BTC position + enable burnerWatchOptIn & noteTagWakeupOptIn -> worker receives watch rules
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/markets/perps`, { waitUntil: 'domcontentloaded' });
  const perpsRoot = page.getByTestId('perps-root');
  await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
  await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 15_000 });
  const burner0Address = (await perpsRoot.getAttribute('data-address'))!;

  const creditRes = await fetch(`${fakeHl.apiUrl}/_control/credit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: burner0Address, amount: '500', target: 'spot' })
  });
  expect(creditRes.ok).toBe(true);

  await page.getByTestId('perps-action-withdraw').click();
  await expect(page.getByTestId('perps-withdraw')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('perps-transfer-spot-to-perp')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('perps-transfer-spot-to-perp').click();
  await expect(page.getByTestId('perps-transfer-spot-to-perp')).toHaveCount(0, { timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-equity-value')).toContainText('$499.00', { timeout: 15_000 });
  await page.getByTestId('perps-market-row-BTC').click();
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-open-long-cta').click();
  await expect(page.getByTestId('perps-trade')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('perps-size-input').fill('0.01');
  const swipeTrack = page.getByTestId('perps-order-swipe');
  await expect(swipeTrack).toBeEnabled({ timeout: 10_000 });
  await swipeTrack.focus();
  await swipeTrack.press('Enter');
  await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/perps`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('perps-position-row-BTC')).toBeVisible({ timeout: 15_000 });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=settings`, {
    waitUntil: 'domcontentloaded'
  });
  await waitForAlertsSyncTick(page);
  await page.getByTestId('alerts-burner-watch-toggle').click();
  await expect(page.getByTestId('alerts-burner-watch-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('alerts-notetag-wakeup-toggle').click();
  await expect(page.getByTestId('alerts-notetag-wakeup-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect
    .poll(
      async () => {
        const kinds = (await fakeAlerts.getSyncedRules()).map(r => r.kind);
        return kinds.includes('perps_margin_health') && kinds.includes('miden_notetag_wakeup');
      },
      { timeout: 20_000 }
    )
    .toBe(true);

  // Add a routine ETH price alert to prove Quiet Hours suppresses non-urgent push wires while keeping Inbox intact
  await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html#/perps/market/ETH`, {
    waitUntil: 'domcontentloaded'
  });
  await sidepanel.reload({ waitUntil: 'domcontentloaded' });
  await expect(sidepanel.getByTestId('perps-market-alert-bell')).toBeVisible({ timeout: 15_000 });
  await sidepanel.getByTestId('perps-market-alert-bell').click();
  await expect(sidepanel.getByTestId('quick-alert-drawer')).toBeVisible({ timeout: 10_000 });
  await sidepanel.getByTestId('quick-alert-target-input').fill('4000');
  await sidepanel.getByTestId('quick-alert-save-btn').click();
  await expect(sidepanel.getByTestId('quick-alert-drawer')).toHaveCount(0);
  await expect
    .poll(async () => (await fakeAlerts.getSyncedRules()).filter(r => r.kind === 'perps_price_target').length, {
      timeout: 20_000
    })
    .toBeGreaterThanOrEqual(2);

  // 9. Quiet Hours (00:00 -> 00:00, allowUrgent=true): routine suppressed, urgent Perps liquidation bypasses & auto-opens drawer
  await page.getByTestId('alerts-quiet-hours-toggle').click();
  await expect(page.getByTestId('alerts-quiet-hours-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('alerts-quiet-start-input').fill('00:00');
  await page.getByTestId('alerts-quiet-end-input').fill('00:00');
  await expect(page.getByTestId('alerts-quiet-allow-urgent-toggle')).toHaveAttribute('aria-checked', 'true');
  await snap(page, '08b-settings-quiet-hours.png');

  await page.getByTestId('alerts-send-test-btn').click();
  await expect(page.getByTestId('alerts-test-feedback-sent')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('alerts-test-push-failed')).toBeVisible({ timeout: 10_000 });

  await expect
    .poll(
      async () => {
        const device = await fakeAlerts.d1
          .prepare('SELECT quiet_hours_json FROM devices WHERE profile_id = ? AND device_id = ?')
          .bind(walletDevice!.profile_id, walletDevice!.device_id)
          .first<{ quiet_hours_json: string | null }>();
        return device?.quiet_hours_json ? JSON.parse(device.quiet_hours_json) : null;
      },
      { timeout: 20_000 }
    )
    .toMatchObject({ enabled: true, startMin: 0, endMin: 0, allowUrgent: true });
  await fakeAlerts.setQuietHoursForMobileDevices(walletDevice!.profile_id, {
    enabled: true,
    startMin: 0,
    endMin: 0,
    allowUrgent: true,
    timezone: 'UTC'
  });
  fakeAlerts.clearCapturedPushes();

  const evalRoutine = await fakeAlerts.evaluateNow({
    perpsPricesByNetwork: { testnet: { ETH: { mid: 3900, mark: 4200 } } }
  });
  expect(evalRoutine.triggered).toBe(1);
  expect(fakeAlerts.getCapturedApns().length).toBe(0);
  expect(fakeAlerts.getCapturedFcm().length).toBe(0);

  const evalUrgent = await fakeAlerts.evaluateNow(
    {
      perpsPositionsByNetwork: {
        testnet: { [burner0Address.toLowerCase()]: [{ coin: 'BTC', distancePct: 3.5 }] }
      }
    },
    Date.now() + 500
  );
  expect(evalUrgent.triggered).toBe(1);
  const liquidationAlertId = await expectPrivateWire([burner0Address, '3.5', '/perps/position/BTC']);
  const findInboxScope = (id: string) =>
    fakeAlerts.d1
      .prepare('SELECT origin_network AS network, account_ref FROM inbox_events WHERE event_id = ?')
      .bind(id)
      .first<{ network: string; account_ref: string | null }>();
  const priceScope = await findInboxScope(priceAlertId);
  expect(priceScope?.account_ref).toEqual(expect.any(String));
  expect(await findInboxScope(liquidationAlertId)).toEqual({
    network: 'testnet',
    account_ref: priceScope?.account_ref
  });

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/alerts?tab=inbox`, {
    waitUntil: 'domcontentloaded'
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('alerts-inbox-tab')).toContainText('ETH-PERP crossed 4000', { timeout: 75_000 });
  await expect(page.getByTestId(`alert-inbox-card-${liquidationAlertId}`)).toContainText('BTC liquidation danger', {
    timeout: 20_000
  });
  const addMarginCta = page.getByTestId(`alert-inbox-action-${liquidationAlertId}`);
  await expect(addMarginCta).toContainText(/Add Margin/i);
  await addMarginCta.click();
  await expect(page).toHaveURL(/\/perps\/position\/BTC/, { timeout: 20_000 });
  const marginDrawerOrRescue = page
    .getByTestId('perps-margin-amount-input')
    .or(page.getByTestId('cross-margin-rescue-drawer'));
  await expect(marginDrawerOrRescue.first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => page.url(), { timeout: 10_000 }).not.toContain('action=');
  await snap(page, '09-urgent-liquidation-drawer.png');

  // 10. The locked wallet consumes a pending inbox action after unlock.
  await page.keyboard.press('Escape');
  await page.evaluate(async alertId => {
    const intercom = (globalThis as unknown as { __TEST_INTERCOM__?: { request: (req: unknown) => Promise<unknown> } })
      .__TEST_INTERCOM__;
    if (!intercom) throw new Error('Test wallet intercom is unavailable');
    await intercom.request({ type: 'LOCK_REQUEST' });
    const g = globalThis as unknown as {
      chrome?: { storage?: { local?: { set: (items: Record<string, unknown>, cb: () => void) => void } } };
    };
    await new Promise<void>(resolve => {
      g.chrome?.storage?.local?.set(
        {
          'wallet_alerts_pending_deep_link:v1': {
            route: `/perps/position/BTC?action=add-margin&alertId=${encodeURIComponent(alertId)}`,
            alertId,
            createdAt: Date.now()
          }
        },
        () => resolve()
      );
    });
  }, liquidationAlertId);
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });
  const unlockInput = page.locator('#unlock-password');
  await expect(unlockInput).toBeVisible({ timeout: 15_000 });
  await unlockInput.fill(IMPORTED_WALLET_PASSWORD);
  await unlockInput.press('Enter');

  await expect(page).toHaveURL(/\/perps\/position\/BTC/, { timeout: 25_000 });
  await expect(page.getByTestId('perps-position')).toBeVisible({ timeout: 20_000 });
  await expect(marginDrawerOrRescue.first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => page.url(), { timeout: 10_000 }).not.toContain('action=');
  await snap(page, '10-locked-unlock-deep-link-replay.png');

  await sidepanel.close();
  await page.close();

  const recordingDirectory = process.env.E2E_ALERTS_DEMO_OUTPUT_DIR;
  if (recordingDirectory) {
    const fullpageRecording = page.video();
    const sidepanelRecording = sidepanel.video();
    if (!fullpageRecording || !sidepanelRecording) throw new Error('Alerts demo recordings are unavailable');
    mkdirSync(recordingDirectory, { recursive: true });
    await Promise.all([
      fullpageRecording.saveAs(join(recordingDirectory, 'alerts-fullpage.webm')),
      sidepanelRecording.saveAs(join(recordingDirectory, 'alerts-sidepanel.webm'))
    ]);
  }
});
