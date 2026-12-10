import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SIDEBAR_SYNC_VAULT_KEY, sidebarVaultProof } from '../../src/lib/extension/sidebar-home-cache';
import { encodeClaimLinkUrl } from '../../src/lib/miden/claim-links/payload';
import { TEST_TOKEN_IMIDEN } from '../../src/lib/miden/swap/testing/registry';
import type { SyncData } from '../../src/lib/shared/types';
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
  reclaimHeight: 50_000,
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

test('Chrome CommandShell Red Packets full create/share/unwrap/claim lifecycle, Pre-Onboarding Sealed Envelope, and zero Discord', async ({
  extensionContext,
  extensionId,
  extensionPath
}) => {
  test.setTimeout(240_000);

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

  // 2. Import wallet and seed a funded balance snapshot in chrome.storage.local before opening CommandShell
  await importWallet(extensionContext, extensionId);
  const worker = extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker'));
  const readSnapshot = () =>
    worker.evaluate(async () => (await chrome.storage.local.get('miden_sync_data')).miden_sync_data as SyncData);
  await expect.poll(async () => (await readSnapshot())?.balanceSnapshot?.accountNonce).toBeDefined();
  const network = (await readSnapshot()).balanceSnapshot?.effectiveNetwork ?? 'testnet';

  const seededVault = [
    {
      faucetId: TEST_TOKEN_IMIDEN.faucetId,
      amountBaseUnits: '50000000',
      metadata: { symbol: 'MIDEN', name: 'Miden', decimals: 6 }
    }
  ];
  const fixture: SyncData = { ...(await readSnapshot()), vaultAssets: seededVault };
  await worker.evaluate(values => chrome.storage.local.set(values), {
    miden_sync_data: fixture,
    [SIDEBAR_SYNC_VAULT_KEY]: sidebarVaultProof(fixture),
    [`token_list_cache_v2:${network}`]: {
      fetchedAt: Date.now(),
      body: {
        tokens: [{ network, faucetId: TEST_TOKEN_IMIDEN.faucetId, symbol: 'MIDEN', name: 'Miden', decimals: 6 }]
      }
    }
  });

  // Intercept Telegram / WhatsApp web share tabs deterministically and close spawned tabs cleanly
  const openedMessengerUrls: string[] = [];
  await extensionContext.route('https://t.me/**', async route => {
    openedMessengerUrls.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
  });
  await extensionContext.route('https://api.whatsapp.com/**', async route => {
    openedMessengerUrls.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
  });
  const onSpawnedTab = (spawned: import('@playwright/test').Page) => {
    void spawned
      .waitForLoadState('domcontentloaded')
      .catch(() => {})
      .finally(() => spawned.close().catch(() => {}));
  };
  extensionContext.on('page', onSpawnedTab);

  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text);
        }
      }
    });
  });

  try {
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
    expect(await page.getByText(/discord/i).count()).toBe(0);

    // 4. Create a real Group Red Packet (mode/split/expiry/memo sanitization) -> ShareRedPacketSheet
    await page.getByTestId('create-red-packet-btn').click();
    await expect(page.getByTestId('create-red-packet-screen')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('red-packet-mode-individual').click();
    await page.getByTestId('red-packet-split-random').click();
    await page.getByTestId('red-packet-mode-group').click();
    await page.getByTestId('red-packet-split-equal').click();
    await page.getByTestId('red-packet-expiry-72h').click();
    await page.getByTestId('red-packet-amount-input').fill('3');
    await page.getByTestId('red-packet-slots-input').fill('3');
    await page.getByTestId('red-packet-memo-input').fill('Lunar New Year Gift https://phish.test');
    expect(await page.getByText(/discord/i).count()).toBe(0);

    await page.getByTestId('create-red-packet-submit').click();

    // Share sheet opens with sanitized memo + QR + Copy + Telegram/WhatsApp/Signal (zero Discord)
    const copyBtn = page.getByTestId('share-channel-copy');
    await expect(copyBtn).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('"Lunar New Year Gift"')).toBeVisible();
    expect(await page.getByText(/phish\.test/i).count()).toBe(0);
    expect(await page.getByText(/discord/i).count()).toBe(0);

    await page.getByTestId('share-channel-qr').click();
    await expect(page.getByTestId('share-qr-panel')).toBeVisible();

    await copyBtn.click();
    await expect(page.getByTestId('share-feedback')).toBeVisible();
    const copiedAfterCopy = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);
    expect(copiedAfterCopy.some(text => text.includes('#v=1&p=') && !text.includes('?p='))).toBe(true);

    await page.getByTestId('share-channel-telegram').click();
    await expect.poll(() => openedMessengerUrls.some(url => url.startsWith('https://t.me/share/url'))).toBe(true);

    await page.getByTestId('share-channel-whatsapp').click();
    await expect
      .poll(() => openedMessengerUrls.some(url => url.startsWith('https://api.whatsapp.com/send')))
      .toBe(true);

    await page.getByTestId('share-channel-signal').click();
    await expect(page.getByTestId('share-feedback')).toBeVisible();

    for (const sharedUrl of openedMessengerUrls) {
      expect(decodeURIComponent(sharedUrl)).toContain('#v=1&p=');
      expect(sharedUrl).not.toContain('?p=');
    }

    // Close drawer cleanly and inspect TridentMain IndexedDB for secretless sent record + SendTransaction
    await page.keyboard.press('Escape');
    const createdDbState = await page.evaluate(
      () =>
        new Promise<{
          packets: Array<Record<string, unknown>>;
          txs: Array<Record<string, unknown>>;
        }>((resolve, reject) => {
          const open = indexedDB.open('TridentMain');
          open.onerror = () => reject(new Error('Failed to open TridentMain'));
          open.onsuccess = () => {
            const db = open.result;
            const tr = db.transaction(['claimPackets', 'transactions'], 'readonly');
            const pReq = tr.objectStore('claimPackets').getAll();
            const tReq = tr.objectStore('transactions').getAll();
            tr.oncomplete = () => {
              db.close();
              resolve({ packets: pReq.result, txs: tReq.result });
            };
          };
        })
    );
    expect(createdDbState.packets).toHaveLength(1);
    const createdPacket = createdDbState.packets[0] as {
      packId: string;
      memo?: string;
      createdAtBlock: number;
      reclaimHeight: number;
      slotKeysHex?: unknown;
    };
    expect(createdPacket.memo).toBe('Lunar New Year Gift');
    expect(createdPacket.slotKeysHex).toBeUndefined();
    expect(
      createdDbState.txs.some(
        t => t.type === 'send' && Boolean((t.extraInputs as Record<string, unknown> | undefined)?.claimPacket)
      )
    ).toBe(true);

    // 5. Verify Sent Packet card & reclaim countdown lock badge on /red-packets (+ matured reclaim when block >= 1)
    await page.goto(`chrome-extension://${extensionId}/fullpage.html#/red-packets`, {
      waitUntil: 'domcontentloaded'
    });
    await expect(page.getByTestId(`packet-card-${createdPacket.packId}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`reclaim-locked-${createdPacket.packId}`)).toBeVisible();

    if (createdPacket.createdAtBlock >= 1) {
      const maturedPackId = 'e2e-matured-reclaim-pack';
      await page.evaluate(
        ({ packId, sourcePacket }) =>
          new Promise<void>((resolve, reject) => {
            const open = indexedDB.open('TridentMain');
            open.onerror = () => reject(new Error('Failed to open TridentMain for reclaim seed'));
            open.onsuccess = () => {
              const db = open.result;
              const tr = db.transaction('claimPackets', 'readwrite');
              tr.objectStore('claimPackets').put({
                ...sourcePacket,
                packId,
                reclaimHeight: sourcePacket.createdAtBlock,
                slots: (sourcePacket.slots as Array<Record<string, unknown>>).map(slot => ({
                  ...slot,
                  status: 'unclaimed'
                }))
              });
              tr.oncomplete = () => {
                db.close();
                resolve();
              };
            };
          }),
        { packId: maturedPackId, sourcePacket: createdDbState.packets[0]! }
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const reclaimBtn = page.getByTestId(`reclaim-packet-${maturedPackId}`);
      await expect(reclaimBtn).toBeVisible({ timeout: 15_000 });
      await reclaimBtn.click();
      await expect(page.getByTestId('red-packets-status')).toBeVisible({ timeout: 15_000 });
    }

    // 6. Unlocked incoming claim URL auto-routes to /red-packets/claim, supports unwrap & submits via SW Intercom
    await page.goto(`chrome-extension://${extensionId}/fullpage.html${claimHash}`, {
      waitUntil: 'domcontentloaded'
    });
    await expect(page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 20_000 });
    const preview = page.getByTestId('claim-envelope-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute('data-unwrapped', 'false');
    await expect(preview).toContainText('15 USDCx');
    await expect(preview).toContainText('Lunar New Year Gift');

    await page.getByTestId('claim-envelope-unwrap').click();
    await expect(preview).toHaveAttribute('data-unwrapped', 'true');

    await page.getByTestId('claim-red-packet-submit').click();
    await expect(page.getByTestId('claim-red-packet-success')).toBeVisible({ timeout: 30_000 });
    expect(await page.getByText(/discord/i).count()).toBe(0);

    // Inspect IndexedDB to verify secretless ConsumeTransaction (local prove, zero persisted secrets)
    const claimTxs = await page.evaluate(
      () =>
        new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const open = indexedDB.open('TridentMain');
          open.onerror = () => reject(new Error('Failed to read TridentMain consume rows'));
          open.onsuccess = () => {
            const db = open.result;
            const tr = db.transaction('transactions', 'readonly');
            const req = tr.objectStore('transactions').getAll();
            tr.oncomplete = () => {
              db.close();
              resolve(req.result);
            };
          };
        })
    );
    const queuedClaim = claimTxs.find(
      t => t.type === 'consume' && Boolean((t.extraInputs as Record<string, unknown> | undefined)?.claimPacketClaim)
    );
    expect(queuedClaim).toBeDefined();
    expect(queuedClaim?.delegateTransaction).toBe(false);
    expect(queuedClaim?.requestBytes).toBeUndefined();
    const serialized = JSON.stringify(queuedClaim, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(serialized).not.toContain('secretWord');
    expect(serialized).not.toContain('keyBytes');
  } finally {
    extensionContext.off('page', onSpawnedTab);
    await page.close();
  }
});
