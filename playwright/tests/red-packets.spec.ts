import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { encodeClaimLinkUrl } from '../../src/lib/miden/claim-links/payload';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 20_000, extensionHeadless: true });

const SAMPLE_CLAIM_URL = encodeClaimLinkUrl({
  mode: 'group',
  network: 'testnet',
  slotCount: 3,
  slotIndex: 0,
  createdAtBlock: 100,
  reclaimHeight: 200,
  senderAccountIdHex: '0x112233445566778899001122334455',
  faucetIdHex: '0x998877665544332211009988776655',
  feeDustFaucetIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  feeDustPerSlot: 500n,
  amounts: [5_000_000n, 5_000_000n, 5_000_000n],
  keyBytes: Uint8Array.from({ length: 16 }, (_, idx) => idx + 1),
  previewSymbol: 'USDCx',
  previewDecimals: 6,
  memo: 'Lunar New Year Gift'
});

test('Chrome CommandShell Red Packets flow, Pre-Onboarding Sealed Envelope, and zero Discord', async ({
  extensionContext,
  extensionId,
  extensionPath
}) => {
  test.setTimeout(180_000);

  // Sanity check that compiled claim_packet MASM asset is bundled cleanly inside the unpacked extension
  const bundledNotes = JSON.parse(readFileSync(join(extensionPath, 'bread-links/note-scripts.json'), 'utf8'));
  expect(bundledNotes.claimPacket?.root).toMatch(/^0x[0-9a-f]{64}$/);

  const claimHash = new URL(SAMPLE_CLAIM_URL).hash;

  // 1. Pre-Onboarding Sealed Envelope renders before wallet creation/unlock and can be dismissed cleanly
  const preOnboardingPage = await extensionContext.newPage();
  await preOnboardingPage.setViewportSize({ width: 1280, height: 720 });
  await preOnboardingPage.goto(`chrome-extension://${extensionId}/fullpage.html${claimHash}`, {
    waitUntil: 'domcontentloaded'
  });
  const sealedBanner = preOnboardingPage.getByTestId('sealed-envelope-banner');
  await expect(sealedBanner).toBeVisible({ timeout: 30_000 });
  await expect(sealedBanner).toContainText('15 USDCx');
  await expect(sealedBanner).toContainText('Lunar New Year Gift');
  await preOnboardingPage.getByTestId('sealed-envelope-dismiss').click();
  await expect(sealedBanner).toBeHidden();
  await preOnboardingPage.close();

  // 2. Import wallet and enter Chrome CommandShell
  await importWallet(extensionContext, extensionId);
  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/`, { waitUntil: 'domcontentloaded' });

  const unlock = page.locator('#unlock-password');
  const portfolio = page.getByTestId('command-portfolio-surface');
  await portfolio.or(unlock).first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible().catch(() => false)) {
    await unlock.fill(IMPORTED_WALLET_PASSWORD);
    await unlock.press('Enter');
  }
  await expect(portfolio).toBeVisible({ timeout: 30_000 });

  // 3. Open Red Packets from CommandHome Strip
  const homeStrip = page.getByTestId('red-packets-home-strip');
  await expect(homeStrip).toBeVisible({ timeout: 15_000 });
  await homeStrip.click();
  await expect(page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('red-packets-empty')).toBeVisible();

  await page.getByTestId('red-packets-tab-received').click();
  await expect(page.getByTestId('red-packets-empty')).toBeVisible();
  await page.getByTestId('red-packets-tab-sent').click();

  // Zero Discord mentions anywhere in Red Packets
  expect(await page.getByText(/discord/i).count()).toBe(0);

  // 4. Exercise /red-packets/create controls (Group/Individual, Equal/Random, Expiry presets, Memo)
  await page.getByTestId('create-red-packet-btn').click();
  await expect(page.getByTestId('create-red-packet-screen')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('red-packet-mode-individual').click();
  await page.getByTestId('red-packet-split-random').click();
  await page.getByTestId('red-packet-mode-group').click();
  await page.getByTestId('red-packet-split-equal').click();
  await page.getByTestId('red-packet-expiry-72h').click();
  await page.getByTestId('red-packet-expiry-24h').click();
  await page.getByTestId('red-packet-memo-input').fill('Lunar New Year Gift');
  await page.getByTestId('red-packet-slots-input').fill('3');
  expect(await page.getByText(/discord/i).count()).toBe(0);

  // 5. Navigate to /red-packets/claim and preview a sealed claim envelope + reject invalid input
  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/red-packets/claim`, {
    waitUntil: 'domcontentloaded'
  });
  await expect(page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 15_000 });

  const linkInput = page.getByTestId('claim-link-input');
  await linkInput.fill('https://evil.example/claim#v=1&p=bad');
  await expect(page.getByTestId('claim-link-invalid')).toBeVisible();

  await linkInput.fill(SAMPLE_CLAIM_URL);
  const preview = page.getByTestId('claim-envelope-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('15 USDCx');
  await expect(preview).toContainText('Lunar New Year Gift');
  expect(await page.getByText(/discord/i).count()).toBe(0);

  await page.close();
});
