import { chromium, expect, test, type Page } from '@playwright/test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';

import { encodeClaimLinkUrl } from '../../src/lib/miden/claim-links/payload';
import { IMPORTED_WALLET_PASSWORD } from '../e2e/helpers/import-wallet';
import { openImportTypeScreen } from '../e2e/helpers/onboarding-entry';
import { dismissTelemetryConsent, TELEMETRY_CONSENT_TESTID } from '../e2e/helpers/telemetry-consent';

const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(' ');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

const SAMPLE_CLAIM_URL = encodeClaimLinkUrl({
  mode: 'group',
  network: 'testnet',
  slotCount: 2,
  slotIndex: 0,
  createdAtBlock: 120,
  reclaimHeight: 240,
  senderAccountIdHex: '0x112233445566778899001122334455',
  faucetIdHex: '0x998877665544332211009988776655',
  feeDustFaucetIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  feeDustPerSlot: 500n,
  amounts: [5_000_000n, 5_000_000n],
  keyBytes: Uint8Array.from({ length: 16 }, (_, idx) => idx + 9),
  previewSymbol: 'USDCx',
  previewDecimals: 6,
  memo: 'Desktop Bread Link'
});

async function startDesktopStaticServer(distDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const root = resolve(distDir);
  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    const safeRel = normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const candidate = resolve(root, `.${safeRel.startsWith('/') ? safeRel : `/${safeRel}`}`);
    const fallbackHtml = existsSync(join(root, 'desktop.html')) ? 'desktop.html' : 'index.html';
    const target =
      candidate.startsWith(root) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : join(root, fallbackHtml);
    const ext = extname(target).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      connection: 'close'
    });
    res.end(readFileSync(target));
  });

  await new Promise<void>((resolveReady, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Desktop server failed to bind TCP port');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise(resolveClose => server.close(() => resolveClose()));
    }
  };
}

async function importWalletOnDesktop(page: Page): Promise<void> {
  await openImportTypeScreen(page, 30_000, 15_000);
  await page.getByTestId('import-type-seed-phrase').click();
  await page.getByTestId('import-seed-phrase').waitFor({ timeout: 15_000 });
  for (let i = 0; i < SEED.length; i++) {
    await page.locator(`#seed-phrase-input-${i}`).fill(SEED[i]!);
  }
  await page.getByRole('button', { name: /continue/i }).click();
  await page.locator('input[placeholder="Enter password"]').first().fill(IMPORTED_WALLET_PASSWORD);
  await page.locator('input[placeholder="Enter password again"]').first().fill(IMPORTED_WALLET_PASSWORD);
  await page.getByRole('button', { name: /continue/i }).click();
  await page.getByTestId('import-recovery-method').waitFor({ timeout: 15_000 });
  await page.getByText(/import public account/i).click();
  await page.getByTestId('reused-phrase-acknowledge').click();
  await page.getByRole('button', { name: /continue/i }).click();

  const submit = page.getByTestId('onboarding-confirmation-submit');
  const consent = page.getByTestId(TELEMETRY_CONSENT_TESTID);
  const homeStrip = page.getByTestId('red-packets-home-strip');
  const claimScreen = page.getByTestId('claim-red-packet-screen');
  await submit.or(consent).or(homeStrip).or(claimScreen).first().waitFor({ timeout: 30_000 });
  if (await submit.isVisible()) {
    await submit.click();
  }
  await dismissTelemetryConsent(page, {
    timeoutMs: 30_000,
    nextSurface: '[data-testid="red-packets-home-strip"], [data-testid="claim-red-packet-screen"]'
  });
}

test('Desktop TabLayout Red Packets flow & Pre-Onboarding Sealed Envelope', async () => {
  test.skip(!process.env.DESKTOP_E2E, 'Desktop E2E runs with DESKTOP_E2E=1 against built dist/desktop');
  test.setTimeout(180_000);

  const distDir = process.env.DESKTOP_DIST_DIR ?? 'dist/desktop';
  const server = await startDesktopStaticServer(distDir);
  const videoDir = process.env.E2E_RECORD_VIDEO_DIR;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } } : {})
  });
  await context.addInitScript(() => {
    const win = window as unknown as {
      __TAURI__?: Record<string, unknown>;
      __TAURI_INTERNALS__?: Record<string, unknown>;
    };
    win.__TAURI__ = {};
    win.__TAURI_INTERNALS__ = {
      invoke: async () => false,
      transformCallback: () => 0,
      convertFileSrc: (path: string) => path
    };
  });
  const page = await context.newPage();

  try {
    const hash = new URL(SAMPLE_CLAIM_URL).hash;
    await page.goto(`${server.url}/claim${hash}`, { waitUntil: 'domcontentloaded' });

    // 1. Pre-Onboarding Sealed Envelope banner appears immediately on Welcome
    const sealedBanner = page.getByTestId('sealed-envelope-banner');
    await expect(sealedBanner).toBeVisible({ timeout: 30_000 });
    await expect(sealedBanner).toContainText('10 USDCx');
    await expect(sealedBanner).toContainText('Desktop Bread Link');

    // 2. Import wallet & confirm automatic handoff to /red-packets/claim
    await importWalletOnDesktop(page);
    await expect(page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('claim-envelope-preview')).toContainText('Desktop Bread Link');
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('red-packets-screen')).toBeHidden({ timeout: 15_000 });

    // 3. Navigate via Desktop TabLayout Explore Home Strip -> /red-packets -> /red-packets/create -> /red-packets/claim
    await expect(page.getByTestId('red-packets-home-strip')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('red-packets-home-strip').click();
    await expect(page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
    expect(await page.getByText(/discord/i).count()).toBe(0);

    await page.getByTestId('create-red-packet-btn').click();
    await expect(page.getByTestId('create-red-packet-screen')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('red-packet-mode-individual').click();
    await page.getByTestId('red-packet-split-random').click();
    await page.getByTestId('red-packet-memo-input').fill('Desktop Bread Link');

    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('claim-red-packet-btn').click();
    await expect(page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('claim-link-input').fill(SAMPLE_CLAIM_URL);
    await expect(page.getByTestId('claim-envelope-preview')).toContainText('10 USDCx');
    expect(await page.getByText(/discord/i).count()).toBe(0);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
});
