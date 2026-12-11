import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BrowserContext } from '@playwright/test';

import { SIDEBAR_SYNC_VAULT_KEY, sidebarVaultProof } from '../../src/lib/extension/sidebar-home-cache';
import { encodeClaimLinkUrl, parseClaimLinkUrl } from '../../src/lib/miden/claim-links/payload';
import type { IClaimPacketRecord } from '../../src/lib/miden/claim-links/types';
import { ITransactionStatus, type ITransaction } from '../../src/lib/miden/db/types';
import { TEST_SWAP_PAIRS_RESPONSE, TEST_TOKEN_IMIDEN } from '../../src/lib/miden/swap/testing/registry';
import type { SyncData } from '../../src/lib/shared/types';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 20_000, extensionHeadless: true });

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`Chrome CommandShell creates, shares and claims a Red Packet (motion: ${reducedMotion})`, async ({
    extensionContext,
    extensionId,
    extensionPath
  }) => {
    await exerciseRedPacket({ extensionContext, extensionId, extensionPath }, reducedMotion);
  });
}

async function exerciseRedPacket(
  {
    extensionContext,
    extensionId,
    extensionPath
  }: { extensionContext: BrowserContext; extensionId: string; extensionPath: string },
  reducedMotion: 'no-preference' | 'reduce'
): Promise<void> {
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

  // Native scale comes from a separate chain lookup, so use the registered test faucet in the mock snapshot.
  await extensionContext.route('https://raw.githubusercontent.com/0xMiden/token-list/main/*.json', route =>
    route.abort()
  );
  await importWallet(extensionContext, extensionId);
  const worker = extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker'));
  const readSnapshot = () =>
    worker.evaluate(async () => (await chrome.storage.local.get('miden_sync_data')).miden_sync_data as SyncData);
  await expect.poll(async () => (await readSnapshot())?.balanceSnapshot?.accountNonce).toBeDefined();
  const snapshot = await readSnapshot();
  expect(snapshot.accountPublicKey).toBeTruthy();
  expect(snapshot.balanceSnapshot?.rpcUrl).toBeTruthy();
  const network = snapshot.balanceSnapshot?.effectiveNetwork;
  expect(network).toBe('testnet');

  const { faucetId, symbol, decimals } = TEST_TOKEN_IMIDEN;
  const hexFaucetId = TEST_SWAP_PAIRS_RESPONSE.tokens.find(token => token.ticker === symbol)?.faucetId;
  if (!hexFaucetId) throw new Error('The fixture faucet has no canonical hex ID');
  const slotBaseUnits = 10n ** BigInt(decimals);
  const metadata = { symbol, name: 'Test MIDEN', decimals };
  const fixture: SyncData = {
    ...snapshot,
    vaultAssets: [{ faucetId, amountBaseUnits: (50n * slotBaseUnits).toString(), metadata }]
  };
  await worker.evaluate(values => chrome.storage.local.set(values), {
    miden_sync_data: fixture,
    [SIDEBAR_SYNC_VAULT_KEY]: sidebarVaultProof(fixture),
    [`token_list_cache_v2:${network}`]: {
      fetchedAt: Date.now(),
      body: { tokens: [{ network, faucetId, ...metadata }] }
    }
  });

  let messengerRequests = 0;
  await extensionContext.route(/^https?:\/\/(?:t\.me|(?:[a-z]+\.)?whatsapp\.com|wa\.me)\//, route => {
    messengerRequests++;
    return route.abort();
  });

  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(syncFixture => {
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

    const storage = chrome.storage.local;
    storage.get = new Proxy(storage.get, {
      apply: (target, receiver, args) => {
        if (args[0] !== 'miden_sync_data' || typeof args[1] !== 'function') {
          return Reflect.apply(target, receiver, args);
        }
        args[1]({ miden_sync_data: syncFixture });
      }
    });
  }, fixture);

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

    // 4. Queue a Group Red Packet and open its share sheet
    await page.getByTestId('create-red-packet-btn').click();
    await expect(page.getByTestId('create-red-packet-screen')).toBeVisible({ timeout: 15_000 });
    const tokenSelect = page.getByTestId('red-packet-token-select');
    const fundedOption = tokenSelect.getByRole('option', { name: `${symbol} (50)`, exact: true });
    await expect(fundedOption).toHaveAttribute('value', faucetId);
    await tokenSelect.selectOption(faucetId);
    await expect(tokenSelect).toHaveValue(faucetId);
    const feeDust = page.getByTestId('red-packet-fee-dust-toggle').getByRole('checkbox');
    await expect(feeDust).toBeChecked();
    await feeDust.uncheck();
    await page.getByTestId('red-packet-mode-individual').click();
    await page.getByTestId('red-packet-split-random').click();
    await page.getByTestId('red-packet-mode-group').click();
    await page.getByTestId('red-packet-split-equal').click();
    await page.getByTestId('red-packet-expiry-72h').click();
    await page.getByTestId('red-packet-amount-input').fill('3');
    await page.getByTestId('red-packet-slots-input').fill('3');
    await page.getByTestId('red-packet-memo-input').fill('Lunar New Year Gift https://phish.test');
    expect(await page.getByText(/discord/i).count()).toBe(0);

    // The mock vault balance above is a UI fixture. Simulate settlement for the exact created send row
    // before returning it to the page, while leaving the real create request and claim admission in place.
    await page.evaluate(completedStatus => {
      type WalletTestRequest = (
        message: { type: string },
        options?: unknown
      ) => Promise<{
        type: string;
        result?: { txId: string; packetRecord: { packId: string } };
      }>;
      const { __TEST_INTERCOM__: intercom } = window as unknown as {
        __TEST_INTERCOM__: { request: WalletTestRequest };
      };
      const request = intercom.request.bind(intercom);
      intercom.request = async (message, options) => {
        const response = await request(message, options);
        const result = response.result;
        if (response.type !== 'QUEUE_CLAIM_PACKET_CREATE_RESPONSE' || !result) return response;

        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('TridentMain');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('transactions', 'readwrite');
            const store = tx.objectStore('transactions');
            const get = store.get(result.txId);
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onabort = () => {
              db.close();
              reject(tx.error ?? new Error('The mock packet funding row is missing'));
            };
            get.onsuccess = () => {
              const row: ITransaction | undefined = get.result;
              if (row?.type !== 'send' || row.extraInputs?.claimPacket?.packId !== result.packetRecord.packId) {
                tx.abort();
                return;
              }
              store.put({ ...row, status: completedStatus });
            };
          };
        });

        return response;
      };
    }, ITransactionStatus.Completed);

    await page.getByTestId('create-red-packet-submit').click();

    // The funded packet opens with its sanitized memo and actual desktop sharing choices.
    const copyBtn = page.getByTestId('share-channel-copy');
    await expect(copyBtn).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('"Lunar New Year Gift"')).toBeVisible();
    expect(await page.getByText(/phish\.test/i).count()).toBe(0);
    expect(await page.getByText(/discord/i).count()).toBe(0);

    await page.getByTestId('share-channel-qr').click();
    const qrPanel = page.getByTestId('share-qr-panel');
    await expect(qrPanel).toBeVisible();
    await expect(qrPanel.locator('[data-qr-payload]')).toHaveCount(0);

    await copyBtn.click();
    await expect(page.getByTestId('share-feedback')).toBeVisible();
    const copiedAfterCopy = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);
    const copiedClaimUrl = copiedAfterCopy.find(text => text.includes('#v=1&p='));
    if (!copiedClaimUrl) throw new Error('No claim link was copied');
    const payload = parseClaimLinkUrl(copiedClaimUrl);
    if (!payload) throw new Error('The copied claim link was invalid');
    expect(payload.faucetIdHex).toBe(hexFaucetId);
    expect(payload.previewSymbol).toBe(symbol);
    expect(payload.previewDecimals).toBe(decimals);
    expect(payload.amounts).toEqual([slotBaseUnits, slotBaseUnits, slotBaseUnits]);

    const tabCount = extensionContext.pages().length;
    for (const channel of ['telegram', 'whatsapp', 'signal']) {
      await expect(page.getByTestId(`share-channel-${channel}`)).toHaveCount(0);
    }

    const before = await page.evaluate(
      () => (window as unknown as { __sharedPayloads: ShareData[] }).__sharedPayloads.length
    );
    await page.getByTestId('share-channel-system').click();
    await expect
      .poll(() =>
        page.evaluate(
          ({ url, count }) => {
            const shares = (window as unknown as { __sharedPayloads: ShareData[] }).__sharedPayloads;
            return (
              shares.length === count + 1 &&
              shares[count]?.url === url &&
              shares[count]?.text?.includes('Lunar New Year Gift') === true
            );
          },
          { url: copiedClaimUrl, count: before }
        )
      )
      .toBe(true);
    expect(messengerRequests).toBe(0);
    expect(extensionContext.pages().length).toBe(tabCount);

    // Close drawer cleanly and inspect TridentMain IndexedDB for secretless sent record + SendTransaction
    await page.keyboard.press('Escape');
    const createdDbState = await page.evaluate(
      () =>
        new Promise<{
          packets: IClaimPacketRecord[];
          txs: ITransaction[];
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
    const [createdPacket] = createdDbState.packets;
    if (!createdPacket) throw new Error('The mock send did not persist a Red Packet');
    expect(createdPacket).toMatchObject({
      role: 'sent',
      faucetId: payload.faucetIdHex,
      totalAmount: (3n * slotBaseUnits).toString(),
      memo: 'Lunar New Year Gift'
    });
    expect('slotKeysHex' in createdPacket).toBe(false);
    expect(createdDbState.txs.filter(t => t.id === createdPacket.txId && t.type === 'send')).toMatchObject([
      { extraInputs: { claimPacket: { packId: createdPacket.packId, faucetId: createdPacket.faucetId } } }
    ]);

    // 5. Verify Sent Packet card & reclaim countdown lock badge on /red-packets
    await page.goto(`chrome-extension://${extensionId}/fullpage.html#/red-packets`, {
      waitUntil: 'domcontentloaded'
    });
    await expect(page.getByTestId(`packet-card-${createdPacket.packId}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`reclaim-locked-${createdPacket.packId}`)).toBeVisible();
    expect(createdPacket.reclaimHeight).toBeGreaterThan(createdPacket.createdAtBlock);

    // 6. The copied link auto-routes to the claim screen and queues the matching note
    const realClaimHash = new URL(copiedClaimUrl).hash;
    const claimPage = await extensionContext.newPage();
    await claimPage.setViewportSize({ width: 360, height: 680 });
    await claimPage.emulateMedia({ reducedMotion });
    try {
      await claimPage.goto(`chrome-extension://${extensionId}/fullpage.html${realClaimHash}`, {
        waitUntil: 'domcontentloaded'
      });
      await expect(claimPage.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 20_000 });
      const preview = claimPage.getByTestId('claim-envelope-preview');
      await expect(preview).toBeVisible();
      await expect(preview).toHaveAttribute('data-unwrapped', 'false');
      await expect(preview).toContainText('Packet total');
      await expect(preview).toContainText(`3 ${symbol}`);
      await expect(preview).toContainText('Lunar New Year Gift');
      const envelope = claimPage.getByTestId('red-packet-opening');
      await expect(envelope).toHaveAttribute('data-open', 'false');

      const details = claimPage.getByTestId('claim-gift-details');
      await details.click();
      await expect(details).toHaveAttribute('aria-expanded', 'true');
      await expect(envelope).toHaveAttribute('data-open', 'false');

      await envelope.evaluate(element => {
        const observer = new MutationObserver(() => {
          if (element.getAttribute('data-open') !== 'true') return;
          element.setAttribute('data-e2e-starting-animations', String(element.getAnimations({ subtree: true }).length));
          observer.disconnect();
        });
        observer.observe(element, { attributes: true, attributeFilter: ['data-open'] });
      });

      await claimPage.getByTestId('claim-red-packet-submit').click();
      const queued = claimPage.getByTestId('claim-red-packet-success');
      await expect(queued).toBeVisible({ timeout: 30_000 });
      await expect(queued).toContainText('Claim queued locally');
      await expect(envelope).toHaveAttribute('data-open', 'true');
      await expect(envelope).toHaveAttribute(
        'data-e2e-starting-animations',
        reducedMotion === 'reduce' ? '0' : /^[1-9]\d*$/
      );
      await expect(envelope).toBeInViewport({ ratio: 0.85 });

      await claimPage.emulateMedia({ reducedMotion: 'reduce' });
      await expect.poll(() => envelope.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
      await expect(claimPage.getByRole('button', { name: 'View claim status' })).toBeVisible();
      expect(await claimPage.getByText(/discord/i).count()).toBe(0);

      // Inspect the matching queued consume for local proving and absence of persisted secrets
      const claimTxs = await claimPage.evaluate(
        () =>
          new Promise<ITransaction[]>((resolve, reject) => {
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
      const matchingClaims = claimTxs.filter(
        t => t.type === 'consume' && t.extraInputs?.claimPacketClaim?.packId === createdPacket.packId
      );
      expect(matchingClaims).toHaveLength(1);
      const [queuedClaim] = matchingClaims;
      const claimLink = queuedClaim?.extraInputs?.claimPacketClaim;
      if (!queuedClaim || !claimLink) throw new Error('The mock recipient did not queue the matching Red Packet claim');
      expect(claimLink).toMatchObject({
        faucetId: createdPacket.faucetId,
        amount: slotBaseUnits.toString()
      });
      expect(createdPacket.slots.map(slot => slot.noteId)).toContain(claimLink.noteId);
      expect(queuedClaim.delegateTransaction).toBe(false);
      expect(queuedClaim.requestBytes === undefined).toBe(true);
      const serialized = JSON.stringify(queuedClaim, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(serialized.includes('secretWord')).toBe(false);
      expect(serialized.includes('keyBytes')).toBe(false);
    } finally {
      await claimPage.close();
    }
  } finally {
    await page.close();
  }
}
