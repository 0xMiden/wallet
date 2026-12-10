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

test('Chrome CommandShell Red Packets full create/share/unwrap/claim lifecycle, Pre-Onboarding Sealed Envelope, and zero Discord', async ({
  extensionContext,
  extensionId,
  extensionPath
}) => {
  test.setTimeout(240_000);

  // Sanity check that compiled claim_packet MASM asset is bundled cleanly inside the unpacked extension
  const bundledNotes = JSON.parse(readFileSync(join(extensionPath, 'bread-links/note-scripts.json'), 'utf8'));
  expect(bundledNotes.claimPacket?.root).toMatch(/^0x[0-9a-f]{64}$/);

  const sampleClaimPayload = {
    mode: 'group' as const,
    network: 'testnet' as const,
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
  };
  const preOnboardingClaimHash = new URL(encodeClaimLinkUrl(sampleClaimPayload)).hash;

  // 1. Pre-Onboarding Sealed Envelope renders before wallet creation/unlock and can be dismissed cleanly
  const preOnboardingPage = await extensionContext.newPage();
  await preOnboardingPage.setViewportSize({ width: 1280, height: 720 });
  await preOnboardingPage.goto(`chrome-extension://${extensionId}/fullpage.html${preOnboardingClaimHash}`, {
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

  // Fulfill Telegram / WhatsApp share tab navigations deterministically in E2E
  await extensionContext.route('https://t.me/**', route =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' })
  );
  await extensionContext.route('https://wa.me/**', route =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' })
  );
  await extensionContext.route('https://api.whatsapp.com/**', route =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' })
  );

  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(
    ({ syncFixture, sidebarKey, sidebarValue }) => {
      (window as unknown as { __copiedTexts?: string[]; __sharedPayloads?: unknown[] }).__copiedTexts = [];
      (window as unknown as { __sharedPayloads?: unknown[] }).__sharedPayloads = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text);
          }
        }
      });
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data: unknown) => {
          (window as unknown as { __sharedPayloads: unknown[] }).__sharedPayloads.push(data);
        }
      });

      (window as unknown as { __seededSyncFixture?: unknown }).__seededSyncFixture = syncFixture;
      const storage = chrome.storage.local;
      const originalGet = storage.get.bind(storage);
      const mergeSeeded = (keys: unknown, base: Record<string, unknown>) => {
        const activeFixture =
          (window as unknown as { __seededSyncFixture?: unknown }).__seededSyncFixture ?? syncFixture;
        const hasKey = (target: string) =>
          keys === target ||
          (Array.isArray(keys) && keys.includes(target)) ||
          (typeof keys === 'object' && keys !== null && !Array.isArray(keys) && target in keys);
        return {
          ...base,
          ...(keys == null || hasKey('miden_sync_data') ? { miden_sync_data: activeFixture } : {}),
          ...(keys == null || hasKey(sidebarKey) ? { [sidebarKey]: sidebarValue } : {})
        };
      };
      storage.get = ((keys?: unknown, callback?: (items: Record<string, unknown>) => void) => {
        if (typeof callback === 'function') {
          (originalGet as (k: unknown, cb: (res: Record<string, unknown>) => void) => void)(keys, res => {
            callback(mergeSeeded(keys, res ?? {}));
          });
          return undefined as unknown as Promise<Record<string, unknown>>;
        }
        return (originalGet as (k?: unknown) => Promise<Record<string, unknown>>)(keys).then(res =>
          mergeSeeded(keys, res ?? {})
        );
      }) as typeof storage.get;
    },
    { syncFixture: fixture, sidebarKey: SIDEBAR_SYNC_VAULT_KEY, sidebarValue: sidebarVaultProof(fixture) }
  );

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
    const nativeUsdcxValue = await page
      .getByTestId('red-packet-token-select')
      .locator('option', { hasText: /USDCX/i })
      .first()
      .getAttribute('value');
    expect(nativeUsdcxValue).toBeTruthy();

    const updatedFixture: SyncData = {
      ...fixture,
      vaultAssets: [
        ...seededVault,
        {
          faucetId: nativeUsdcxValue!,
          amountBaseUnits: '50000000',
          metadata: { symbol: 'USDCX', name: 'USDCX', decimals: 6 }
        }
      ]
    };
    await page.evaluate(
      ({ nextFixture, sidebarKey, sidebarValue }) => {
        (window as unknown as { __seededSyncFixture: unknown }).__seededSyncFixture = nextFixture;
        return chrome.storage.local.set({ miden_sync_data: nextFixture, [sidebarKey]: sidebarValue });
      },
      {
        nextFixture: updatedFixture,
        sidebarKey: SIDEBAR_SYNC_VAULT_KEY,
        sidebarValue: sidebarVaultProof(updatedFixture)
      }
    );
    await page.goto(`chrome-extension://${extensionId}/fullpage.html#/red-packets/create`, {
      waitUntil: 'domcontentloaded'
    });
    await expect(
      page.getByTestId('red-packet-token-select').locator('option', { hasText: /USDCX/i }).first()
    ).toContainText('50');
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
    const copiedClaimUrl = copiedAfterCopy.find(text => text.includes('#v=1&p='));
    expect(copiedClaimUrl).toBeDefined();

    const telegramTabPromise = extensionContext.waitForEvent('page');
    await page.getByTestId('share-channel-telegram').click();
    const telegramTab = await telegramTabPromise;
    await expect(telegramTab).toHaveURL(/^https:\/\/t\.me\/share\/url/, { timeout: 15_000 });
    const telegramUrl = telegramTab.url();
    await telegramTab.close();

    const whatsappTabPromise = extensionContext.waitForEvent('page');
    await page.getByTestId('share-channel-whatsapp').click();
    const whatsappTab = await whatsappTabPromise;
    await expect(whatsappTab).toHaveURL(/^https:\/\/(?:wa\.me|api\.whatsapp\.com\/send)/, { timeout: 15_000 });
    const whatsappUrl = whatsappTab.url();
    await whatsappTab.close();

    await page.getByTestId('share-channel-signal').click();
    await expect(page.getByTestId('share-feedback')).toBeVisible();

    for (const sharedUrl of [telegramUrl, whatsappUrl]) {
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

    // 5. Verify Sent Packet card & reclaim countdown lock badge on /red-packets
    await page.goto(`chrome-extension://${extensionId}/fullpage.html#/red-packets`, {
      waitUntil: 'domcontentloaded'
    });
    await expect(page.getByTestId(`packet-card-${createdPacket.packId}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`reclaim-locked-${createdPacket.packId}`)).toBeVisible();
    expect(createdPacket.reclaimHeight).toBeGreaterThan(createdPacket.createdAtBlock);

    // 6. Unlocked incoming real claim URL from Step 4 auto-routes to /red-packets/claim, supports unwrap & submits locally
    const realClaimHash = new URL(copiedClaimUrl!).hash;
    const claimPage = await extensionContext.newPage();
    await claimPage.setViewportSize({ width: 1280, height: 720 });
    try {
      await claimPage.goto(`chrome-extension://${extensionId}/fullpage.html${realClaimHash}`, {
        waitUntil: 'domcontentloaded'
      });
      await expect(claimPage.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 20_000 });
      const preview = claimPage.getByTestId('claim-envelope-preview');
      await expect(preview).toBeVisible();
      await expect(preview).toHaveAttribute('data-unwrapped', 'false');
      await expect(preview).toContainText('3 MIDEN');
      await expect(preview).toContainText('Lunar New Year Gift');

      await claimPage.getByTestId('claim-envelope-unwrap').click();
      await expect(preview).toHaveAttribute('data-unwrapped', 'true');

      await claimPage.getByTestId('claim-red-packet-submit').click();
      await expect(claimPage.getByTestId('claim-red-packet-success')).toBeVisible({ timeout: 30_000 });
      expect(await claimPage.getByText(/discord/i).count()).toBe(0);

      // Inspect IndexedDB to verify secretless ConsumeTransaction (local prove, zero persisted secrets)
      const claimTxs = await claimPage.evaluate(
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
      await claimPage.close();
    }
  } finally {
    await page.close();
  }
});
