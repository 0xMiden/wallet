import type { CDPSession, Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';

import { setEligibilityFixtureState } from '../e2e/helpers/feature-eligibility';
import { IMPORTED_WALLET_PASSWORD, importWallet } from '../e2e/helpers/import-wallet';
import {
  DEFAULT_JOURNAL_MAX_BYTES,
  EXTENSION_JOURNAL_MAX_BYTES,
  readIndexedDbTransaction,
  readRecoveryJournal,
  snapshotWithPaddedRow,
  writeRecoveryJournal
} from '../e2e/helpers/storage-journal';
import { expect, test } from '../fixtures/extension';

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

async function syncWallet(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const port = chrome.runtime.connect({ name: 'INTERCOM' });
        const timer = setTimeout(() => {
          port.disconnect();
          reject(new Error('Disposable wallet sync request timed out'));
        }, 30_000);
        port.onMessage.addListener((message: unknown) => {
          if (!message || typeof message !== 'object' || Reflect.get(message, 'reqId') !== 1) return;
          const type: unknown = Reflect.get(message, 'type');
          if (type !== 'INTERCOM_RESPONSE' && type !== 'INTERCOM_ERROR') return;
          clearTimeout(timer);
          port.disconnect();
          const data: unknown = Reflect.get(message, 'data');
          if (
            type === 'INTERCOM_RESPONSE' &&
            data &&
            typeof data === 'object' &&
            Reflect.get(data, 'type') === 'SYNC_RESPONSE'
          )
            resolve();
          else reject(new Error('Disposable wallet sync request failed'));
        });
        port.postMessage({ type: 'INTERCOM_REQUEST', reqId: 1, data: { type: 'SYNC_REQUEST', force: true } });
      })
  );
}

async function rowCount(protocol: CDPSession, securityOrigin: string, databaseName: string, objectStoreName: string) {
  const { databaseNames } = await protocol.send('IndexedDB.requestDatabaseNames', { securityOrigin });
  if (!databaseNames.includes(databaseName)) return 0;
  const { entriesCount } = await protocol.send('IndexedDB.getMetadata', {
    securityOrigin,
    databaseName,
    objectStoreName
  });
  return entriesCount;
}

function recoveryDataPresent(page: Page) {
  return page.evaluate(async () => {
    const keys = ['vault_key_password', 'miden_recovery_v1_testnet_slot0', 'miden_recovery_v1_testnet_slot1'];
    const data = await chrome.storage.local.get(keys);
    return (
      typeof data.vault_key_password === 'string' &&
      Boolean(data.miden_recovery_v1_testnet_slot0 || data.miden_recovery_v1_testnet_slot1)
    );
  });
}

test('blocks balances and send review after the disposable wallet loses IndexedDB', async ({
  extensionContext,
  extensionId
}, info) => {
  // Full-page seed import plus two bounded sync requests and the recovery screen.
  test.setTimeout(330_000);
  await setEligibilityFixtureState('allowed');
  await importWallet(extensionContext, extensionId);

  const origin = `chrome-extension://${extensionId}`;
  const fullPage = `${origin}/fullpage.html`;
  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto(fullPage, { waitUntil: 'domcontentloaded' });

  const balance = page.locator('section[aria-label="Portfolio"]');
  const unlock = page.getByTestId('unlock-password');
  await balance.or(unlock).first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible()) {
    const password = unlock.locator('#unlock-password');
    await password.fill(IMPORTED_WALLET_PASSWORD);
    await password.press('Enter');
  }
  await expect(balance).toBeVisible({ timeout: 30_000 });

  const protocol = await extensionContext.newCDPSession(page);
  try {
    await syncWallet(page);
    await expect.poll(() => rowCount(protocol, origin, 'mock_client_db', 'latestAccountHeaders')).toBe(1);
    await expect.poll(() => rowCount(protocol, origin, 'TridentMain', 'recovery')).toBe(1);
    await expect.poll(() => recoveryDataPresent(page)).toBe(true);

    // Clear only IndexedDB for the disposable extension origin. The independent
    // chrome.storage.local vault and retained recovery data stay in place.
    await protocol.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb' });
    await expect.poll(() => rowCount(protocol, origin, 'mock_client_db', 'latestAccountHeaders')).toBe(0);
    await expect.poll(() => rowCount(protocol, origin, 'TridentMain', 'recovery')).toBe(0);
    await expect.poll(() => recoveryDataPresent(page)).toBe(true);
    await syncWallet(page);

    const recovery = page.getByRole('heading', { name: 'Wallet storage unavailable' });
    const rebuild = page.getByRole('button', { name: 'Rebuild from recovery data' });
    await expect(recovery).toBeVisible({ timeout: 30_000 });
    await expect(rebuild).toBeEnabled();
    await expect(balance).toHaveCount(0);

    await page.goto(`${fullPage}#/send/review`);
    await expect(recovery).toBeVisible();
    await expect(rebuild).toBeEnabled();
    await expect(balance).toHaveCount(0);
    await expect(page.getByTestId('send-review-submit')).toHaveCount(0);
    await expect.poll(() => rowCount(protocol, origin, 'mock_client_db', 'latestAccountHeaders')).toBe(0);

    const panel = await extensionContext.newPage();
    await panel.setViewportSize({ width: 360, height: 600 });
    await panel.goto(`${origin}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
    await expect(panel.getByRole('heading', { name: 'Wallet storage unavailable' })).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole('button', { name: 'Rebuild from recovery data' })).toBeInViewport({ ratio: 1 });
    await expect(panel.getByTestId('balance-card-label')).toHaveCount(0);
    const file = info.outputPath('wallet-access-storage-recovery.png');
    const screenshot = await panel.screenshot({ scale: 'css', animations: 'disabled' });
    await writeFile(
      file,
      await sharp(screenshot)
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer()
    );
    await info.attach('Wallet storage recovery', { path: file, contentType: 'image/png' });

    await page.goto(fullPage, { waitUntil: 'domcontentloaded' });
    await expect(recovery).toBeVisible({ timeout: 30_000 });
    await expect(rebuild).toBeEnabled();
    await rebuild.click();

    const recovered = page.getByRole('heading', { name: 'Wallet storage recovered' });
    await expect(recovered).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(balance).toBeVisible({ timeout: 30_000 });
    await expect(unlock).toHaveCount(0);
    await expect(recovery).toHaveCount(0);
    await expect.poll(() => rowCount(protocol, origin, 'mock_client_db', 'latestAccountHeaders')).toBe(1);
    await expect.poll(() => rowCount(protocol, origin, 'TridentMain', 'recovery')).toBe(1);

    await syncWallet(page);
    await expect(balance).toBeVisible({ timeout: 30_000 });
    await expect(unlock).toHaveCount(0);
    await expect(recovery).toHaveCount(0);
  } finally {
    await protocol.detach();
  }
});

async function saveSpendingLimitViaIntercom(
  page: Page,
  accountId: string,
  limit: string,
  observedRevision?: string
): Promise<{ revision: string; limit: string }> {
  return page.evaluate(
    ({ id, lim, rev }) =>
      new Promise<{ revision: string; limit: string }>((resolve, reject) => {
        const port = chrome.runtime.connect({ name: 'INTERCOM' });
        const timer = setTimeout(() => {
          port.disconnect();
          reject(new Error('SAVE_SPENDING_LIMIT_REQUEST timed out'));
        }, 30_000);
        port.onMessage.addListener((message: unknown) => {
          if (!message || typeof message !== 'object' || Reflect.get(message, 'reqId') !== 7) return;
          const type: unknown = Reflect.get(message, 'type');
          if (type !== 'INTERCOM_RESPONSE' && type !== 'INTERCOM_ERROR') return;
          clearTimeout(timer);
          port.disconnect();
          const data: unknown = Reflect.get(message, 'data');
          if (
            type === 'INTERCOM_RESPONSE' &&
            data &&
            typeof data === 'object' &&
            Reflect.get(data, 'type') === 'SAVE_SPENDING_LIMIT_RESPONSE'
          ) {
            const configuration = Reflect.get(data, 'configuration') as
              | { revision?: unknown; limit?: unknown }
              | undefined;
            if (typeof configuration?.revision === 'string' && typeof configuration.limit === 'string') {
              resolve({ revision: configuration.revision, limit: configuration.limit });
              return;
            }
          }
          reject(new Error(`SAVE_SPENDING_LIMIT_REQUEST failed: ${JSON.stringify(data)}`));
        });
        port.postMessage({
          type: 'INTERCOM_REQUEST',
          reqId: 7,
          data: {
            type: 'SAVE_SPENDING_LIMIT_REQUEST',
            draft: { accountId: id, limit: lim },
            ...(rev !== undefined ? { observedRevision: rev } : {}),
            strictlyAuthenticated: true
          }
        });
      }),
    { id: accountId, lim: limit, rev: observedRevision }
  );
}

test('self-heals legacy snapshots to tagged $bytes, enforces 4 MiB Tier-3 eviction, and rebuilds exact Uint8Array and bigint values', async ({
  extensionContext,
  extensionId
}) => {
  test.setTimeout(360_000);
  await setEligibilityFixtureState('allowed');
  await importWallet(extensionContext, extensionId);

  const origin = `chrome-extension://${extensionId}`;
  const fullPage = `${origin}/fullpage.html`;
  const page = await extensionContext.newPage();
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto(fullPage, { waitUntil: 'domcontentloaded' });

  const balance = page.locator('section[aria-label="Portfolio"]');
  const unlock = page.getByTestId('unlock-password');
  await balance.or(unlock).first().waitFor({ timeout: 30_000 });
  if (await unlock.isVisible()) {
    const password = unlock.locator('#unlock-password');
    await password.fill(IMPORTED_WALLET_PASSWORD);
    await password.press('Enter');
  }
  await expect(balance).toBeVisible({ timeout: 30_000 });

  const protocol = await extensionContext.newCDPSession(page);
  const network = 'testnet';
  const now = Math.floor(Date.now() / 1000);
  const orderBytes = Array.from({ length: 64 }, (_, i) => (i * 17 + 9) % 256);
  const orderBytesB64 = Buffer.from(orderBytes).toString('base64');

  const wipeAndRebuild = async () => {
    const recovery = page.getByRole('heading', { name: 'Wallet storage unavailable' });
    const rebuild = page.getByRole('button', { name: 'Rebuild from recovery data' });
    await protocol.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb' });
    await expect.poll(() => rowCount(protocol, origin, 'TridentMain', 'recovery')).toBe(0);
    await syncWallet(page);
    await expect(recovery).toBeVisible({ timeout: 30_000 });
    await expect(rebuild).toBeEnabled();
    await rebuild.click();
    await expect(page.getByRole('heading', { name: 'Wallet storage recovered' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(balance).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => rowCount(protocol, origin, 'TridentMain', 'recovery')).toBe(1);
  };

  const setBackgroundSyncPaused = async (paused: boolean) => {
    await page.evaluate(async shouldPause => {
      (globalThis as unknown as { __TEST_SYNC_PAUSED__?: boolean }).__TEST_SYNC_PAUSED__ = shouldPause;
      if (typeof chrome !== 'undefined' && chrome.alarms) {
        if (shouldPause) {
          await chrome.alarms.clear('miden-sync');
        } else {
          await chrome.alarms.create('miden-sync', { periodInMinutes: 0.5 });
        }
      }
    }, paused);
  };

  try {
    await syncWallet(page);
    await expect.poll(() => recoveryDataPresent(page)).toBe(true);
    await setBackgroundSyncPaused(true);

    // Single PBKDF2(10,310,000) key derivation for the entire test; cached on globalThis.
    const initial = await readRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD);
    const accountId = initial.snapshot.accounts[0]?.id;
    expect(accountId).toEqual(expect.any(String));

    // Phase 1: Legacy ~1.48 MiB snapshot (<= 1.5 MiB / < 4 MiB) with array-encoded bytes self-heals to tagged $bytes.
    const phase1LegacySend = {
      id: 'legacy-send-p1',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 300,
      completedAt: now - 250,
      spentUsd: { $bigint: '555000000' },
      displayIcon: 'SEND',
      requestBytes: new Array<number>(50_000).fill(7)
    };
    const phase1LegacySwap = {
      id: 'legacy-swap-p1',
      type: 'swap',
      accountId,
      status: 2,
      initiatedAt: now - 200_000,
      completedAt: now - 199_900,
      displayIcon: 'SWAP',
      extraInputs: {
        orderId: 'ord-p1',
        orderNoteBytes: orderBytes,
        expiresAt: now + 3600
      }
    };
    const phase1Target = Math.floor(1.48 * 1024 * 1024);
    const phase1Built = snapshotWithPaddedRow(
      {
        ...initial.snapshot,
        generation: initial.head + 1,
        transfers: {
          [phase1LegacySend.id]: JSON.stringify(phase1LegacySend),
          [phase1LegacySwap.id]: JSON.stringify(phase1LegacySwap)
        }
      },
      'legacy-pad-p1',
      pad => ({
        id: 'legacy-pad-p1',
        type: 'send',
        accountId,
        status: 2,
        initiatedAt: now - 300_000,
        completedAt: now - 299_900,
        displayIcon: 'SEND',
        displayMessage: 'a'.repeat(pad)
      }),
      phase1Target
    );
    expect(phase1Built.byteLength).toBe(phase1Target);
    expect(phase1Built.byteLength).toBeLessThanOrEqual(DEFAULT_JOURNAL_MAX_BYTES);
    await writeRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD, phase1Built.snapshot);
    await wipeAndRebuild();

    const afterPhase1 = await readRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD);
    const p1Send = JSON.parse(afterPhase1.snapshot.transfers['legacy-send-p1']!) as Record<string, unknown>;
    const p1Swap = JSON.parse(afterPhase1.snapshot.transfers['legacy-swap-p1']!) as {
      extraInputs?: { orderNoteBytes?: unknown };
    };
    expect(p1Send.requestBytes).toBeUndefined();
    expect(p1Swap.extraInputs?.orderNoteBytes).toEqual({ $bytes: orderBytesB64 });
    expect(afterPhase1.byteLength).toBeLessThan(phase1Target);

    // Phase 2: retainSpendingLimits self-heals a legacy snapshot positioned just under 4 MiB so adding the limit pushes > 4 MiB.
    const phase2LegacySend = {
      id: 'legacy-send-p2',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 250,
      completedAt: now - 200,
      spentUsd: { $bigint: '250000000' },
      displayIcon: 'SEND',
      requestBytes: new Array<number>(20_000).fill(5)
    };
    const phase2LegacySwap = {
      id: 'legacy-swap-p2',
      type: 'swap',
      accountId,
      status: 2,
      initiatedAt: now - 200_000,
      completedAt: now - 199_900,
      displayIcon: 'SWAP',
      extraInputs: {
        orderId: 'ord-p2',
        orderNoteBytes: orderBytes,
        expiresAt: now + 3600
      }
    };
    const nearCapBytes = EXTENSION_JOURNAL_MAX_BYTES - 120;
    const phase2Built = snapshotWithPaddedRow(
      {
        ...afterPhase1.snapshot,
        generation: afterPhase1.head + 1,
        limits: [],
        transfers: {
          [phase2LegacySend.id]: JSON.stringify(phase2LegacySend),
          [phase2LegacySwap.id]: JSON.stringify(phase2LegacySwap)
        }
      },
      'legacy-pad-p2',
      pad => ({
        id: 'legacy-pad-p2',
        type: 'send',
        accountId,
        status: 2,
        initiatedAt: now - 280_000,
        completedAt: now - 279_900,
        displayIcon: 'SEND',
        displayMessage: 'b'.repeat(pad)
      }),
      nearCapBytes
    );
    expect(phase2Built.byteLength).toBe(nearCapBytes);
    await writeRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD, phase2Built.snapshot);

    const firstLimit = await saveSpendingLimitViaIntercom(page, accountId!, '1000000000');
    const afterPhase2 = await readRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD);
    const p2Send = JSON.parse(afterPhase2.snapshot.transfers['legacy-send-p2']!) as Record<string, unknown>;
    const p2Swap = JSON.parse(afterPhase2.snapshot.transfers['legacy-swap-p2']!) as {
      extraInputs?: { orderNoteBytes?: unknown };
    };
    expect(p2Send.requestBytes).toBeUndefined();
    expect(p2Swap.extraInputs?.orderNoteBytes).toEqual({ $bytes: orderBytesB64 });
    expect(afterPhase2.snapshot.limits).toHaveLength(1);
    expect(afterPhase2.byteLength).toBeLessThanOrEqual(EXTENSION_JOURNAL_MAX_BYTES);

    // Phase 3: > 4 MiB pressure (no legacy byte bloat) triggers oldest-first Tier-3 eviction landing > 1.5 MiB && <= 4 MiB.
    const protectedKeep = {
      id: 'protected-keep',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 300,
      completedAt: now - 290,
      spentUsd: { $bigint: '123456789012345' },
      displayIcon: 'SEND',
      displayMessage: 'p'.repeat(900_000)
    };
    const protectedKeep2 = {
      id: 'protected-keep-2',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 240,
      completedAt: now - 230,
      spentUsd: { $bigint: '987654321' },
      displayIcon: 'SEND',
      displayMessage: 'q'.repeat(900_000)
    };
    const orderSwapKeep = {
      id: 'order-swap-keep',
      type: 'swap',
      accountId,
      status: 2,
      initiatedAt: now - 200_000,
      completedAt: now - 199_900,
      displayIcon: 'SWAP',
      $recoveryEncoding: 2,
      extraInputs: {
        orderId: 'ord-e2e',
        orderNoteBytes: { $bytes: orderBytesB64 },
        expiresAt: now + 3600
      }
    };
    const dropOldest = {
      id: 'drop-oldest-0',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 500_000,
      completedAt: now - 499_900,
      displayIcon: 'SEND',
      displayMessage: 'x'.repeat(800_000)
    };
    const dropMid = {
      id: 'drop-mid-1',
      type: 'send',
      accountId,
      status: 2,
      initiatedAt: now - 400_000,
      completedAt: now - 399_900,
      displayIcon: 'SEND',
      displayMessage: 'y'.repeat(800_000)
    };
    const phase3Built = snapshotWithPaddedRow(
      {
        ...afterPhase2.snapshot,
        generation: afterPhase2.head + 1,
        limits: [],
        transfers: {
          [protectedKeep.id]: JSON.stringify(protectedKeep),
          [protectedKeep2.id]: JSON.stringify(protectedKeep2),
          [orderSwapKeep.id]: JSON.stringify(orderSwapKeep),
          [dropOldest.id]: JSON.stringify(dropOldest),
          [dropMid.id]: JSON.stringify(dropMid)
        }
      },
      'keep-newer-2',
      pad => ({
        id: 'keep-newer-2',
        type: 'send',
        accountId,
        status: 2,
        initiatedAt: now - 300_000,
        completedAt: now - 299_900,
        displayIcon: 'SEND',
        displayMessage: 'z'.repeat(pad)
      }),
      nearCapBytes
    );
    expect(phase3Built.byteLength).toBe(nearCapBytes);
    await writeRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD, phase3Built.snapshot);

    await saveSpendingLimitViaIntercom(page, accountId!, '2000000000', firstLimit.revision);
    const afterPhase3 = await readRecoveryJournal(page, network, IMPORTED_WALLET_PASSWORD);
    expect(afterPhase3.head).toBe(phase3Built.snapshot.generation + 1);
    expect(afterPhase3.byteLength).toBeGreaterThan(DEFAULT_JOURNAL_MAX_BYTES);
    expect(afterPhase3.byteLength).toBeLessThanOrEqual(EXTENSION_JOURNAL_MAX_BYTES);
    expect(afterPhase3.snapshot.transfers['drop-oldest-0']).toBeUndefined();
    expect(afterPhase3.snapshot.transfers['drop-mid-1']).toBeDefined();
    expect(afterPhase3.snapshot.transfers['keep-newer-2']).toBeDefined();
    expect(afterPhase3.snapshot.transfers['protected-keep']).toBeDefined();
    expect(afterPhase3.snapshot.transfers['protected-keep-2']).toBeDefined();
    expect(afterPhase3.snapshot.transfers['order-swap-keep']).toBeDefined();

    // Phase 4: IndexedDB wipe -> UI Rebuild restores exact Uint8Array orderNoteBytes and bigint spentUsd.
    await wipeAndRebuild();
    const restoredSwap = await readIndexedDbTransaction(page, 'order-swap-keep');
    expect(restoredSwap.found).toBe(true);
    expect(restoredSwap.orderNoteIsUint8Array).toBe(true);
    expect(restoredSwap.orderNoteBytes).toEqual(orderBytes);

    const restoredSpend = await readIndexedDbTransaction(page, 'protected-keep');
    expect(restoredSpend.found).toBe(true);
    expect(restoredSpend.spentUsdType).toBe('bigint');
    expect(restoredSpend.spentUsdString).toBe('123456789012345');

    const restoredSpend2 = await readIndexedDbTransaction(page, 'protected-keep-2');
    expect(restoredSpend2.found).toBe(true);
    expect(restoredSpend2.spentUsdType).toBe('bigint');
    expect(restoredSpend2.spentUsdString).toBe('987654321');

    const evictedRow = await readIndexedDbTransaction(page, 'drop-oldest-0');
    expect(evictedRow.found).toBe(false);
  } finally {
    await setBackgroundSyncPaused(false).catch(() => {});
    await protocol.detach();
  }
});
