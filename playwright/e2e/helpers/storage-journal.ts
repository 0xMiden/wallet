import type { Page } from '@playwright/test';

export const DEFAULT_JOURNAL_MAX_BYTES = 1536 * 1024;
export const EXTENSION_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;

export interface RecoverySnapshotData {
  version: 1;
  generation: number;
  network: string;
  accounts: Array<{ id: string; state: string }>;
  notes: string[];
  transfers: Record<string, string>;
  limits: unknown[];
  walletStoreGeneration?: string;
}

export interface StoredJournalReadResult {
  head: number;
  snapshot: RecoverySnapshotData;
  byteLength: number;
}

export interface StoredJournalWriteResult {
  head: number;
  byteLength: number;
}

export interface StoredTransactionRow {
  id: string;
  spentUsd?: bigint;
  extraInputs?: {
    orderNoteBytes?: Uint8Array;
  };
  [key: string]: unknown;
}

/**
 * Derive the AES-GCM vault CryptoKey from `vault_key_password` once per page and
 * cache it on `globalThis`, avoiding repeating PBKDF2's 10,310,000 iterations.
 */
export async function readRecoveryJournal(
  page: Page,
  network: string,
  password: string
): Promise<StoredJournalReadResult> {
  return page.evaluate(
    async ({ networkName, pw }) => {
      const b64ToU8 = (value: string): Uint8Array<ArrayBuffer> => {
        const binary = atob(value);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
      };
      const cacheKey = '__midenE2eRecoveryVaultKeyCache';
      const globalRecord = globalThis as unknown as Record<string, unknown>;
      const existingCache =
        globalRecord[cacheKey] instanceof Map
          ? (globalRecord[cacheKey] as Map<string, CryptoKey>)
          : new Map<string, CryptoKey>();
      globalRecord[cacheKey] = existingCache;

      const headKey = `miden_recovery_v1_${networkName}_head`;
      const storage = await chrome.storage.local.get(['vault_key_password', headKey]);
      const encryptedVaultKey = storage.vault_key_password;
      if (typeof encryptedVaultKey !== 'string') {
        throw new Error('Missing vault_key_password in chrome.storage.local');
      }
      const head = storage[headKey];
      if (typeof head !== 'number' || !Number.isSafeInteger(head) || head < 1) {
        throw new Error(`Expected positive integer recovery head for ${headKey}, got ${String(head)}`);
      }

      const keyFingerprint = `${encryptedVaultKey}:${pw}`;
      let vaultKey = existingCache.get(keyFingerprint);
      if (!vaultKey) {
        const combined = b64ToU8(encryptedVaultKey);
        const salt = combined.slice(0, 32);
        const iv = combined.slice(32, 48);
        const ciphertext = combined.slice(48);
        const pwHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pw));
        const passKey = await crypto.subtle.importKey('raw', pwHash, 'PBKDF2', false, ['deriveKey']);
        const derivedKey = await crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt, iterations: 10_310_000, hash: 'SHA-256' },
          passKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
        const rawVaultKey = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, derivedKey, ciphertext);
        vaultKey = await crypto.subtle.importKey('raw', rawVaultKey, { name: 'AES-GCM' }, false, [
          'encrypt',
          'decrypt'
        ]);
        existingCache.set(keyFingerprint, vaultKey);
      }

      const slotKey = `miden_recovery_v1_${networkName}_slot${head % 2}`;
      const slotData = (await chrome.storage.local.get([slotKey]))[slotKey] as { dt?: string; iv?: string } | undefined;
      if (!slotData || typeof slotData.dt !== 'string' || typeof slotData.iv !== 'string') {
        throw new Error(`Missing encrypted recovery payload at ${slotKey}`);
      }
      const plainBuffer = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToU8(slotData.iv) },
        vaultKey,
        b64ToU8(slotData.dt)
      );
      const plainBytes = new Uint8Array(plainBuffer);
      const snapshot = JSON.parse(new TextDecoder().decode(plainBytes)) as RecoverySnapshotData;
      return { head, snapshot, byteLength: plainBytes.byteLength };
    },
    { networkName: network, pw: password }
  );
}

/**
 * Encrypt and commit a recovery snapshot using the cached vault CryptoKey.
 * Call `readRecoveryJournal` once first in the same test so PBKDF2 is not repeated.
 */
export async function writeRecoveryJournal(
  page: Page,
  network: string,
  password: string,
  snapshot: RecoverySnapshotData
): Promise<StoredJournalWriteResult> {
  return page.evaluate(
    async ({ networkName, pw, nextSnapshot }) => {
      const b64ToU8 = (value: string): Uint8Array<ArrayBuffer> => {
        const binary = atob(value);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
      };
      const u8ToB64 = (bytes: Uint8Array): string => {
        const chunks: string[] = [];
        for (let i = 0; i < bytes.length; i += 0x8000) {
          chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
        }
        return btoa(chunks.join(''));
      };
      const cacheKey = '__midenE2eRecoveryVaultKeyCache';
      const globalRecord = globalThis as unknown as Record<string, unknown>;
      const existingCache =
        globalRecord[cacheKey] instanceof Map
          ? (globalRecord[cacheKey] as Map<string, CryptoKey>)
          : new Map<string, CryptoKey>();
      globalRecord[cacheKey] = existingCache;

      const storage = await chrome.storage.local.get(['vault_key_password']);
      const encryptedVaultKey = storage.vault_key_password;
      if (typeof encryptedVaultKey !== 'string') {
        throw new Error('Missing vault_key_password in chrome.storage.local');
      }
      const keyFingerprint = `${encryptedVaultKey}:${pw}`;
      let vaultKey = existingCache.get(keyFingerprint);
      if (!vaultKey) {
        const combined = b64ToU8(encryptedVaultKey);
        const salt = combined.slice(0, 32);
        const iv = combined.slice(32, 48);
        const ciphertext = combined.slice(48);
        const pwHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pw));
        const passKey = await crypto.subtle.importKey('raw', pwHash, 'PBKDF2', false, ['deriveKey']);
        const derivedKey = await crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt, iterations: 10_310_000, hash: 'SHA-256' },
          passKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
        const rawVaultKey = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, derivedKey, ciphertext);
        vaultKey = await crypto.subtle.importKey('raw', rawVaultKey, { name: 'AES-GCM' }, false, [
          'encrypt',
          'decrypt'
        ]);
        existingCache.set(keyFingerprint, vaultKey);
      }

      const encoded = new TextEncoder().encode(JSON.stringify(nextSnapshot));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vaultKey, encoded);
      const slotKey = `miden_recovery_v1_${networkName}_slot${nextSnapshot.generation % 2}`;
      const headKey = `miden_recovery_v1_${networkName}_head`;
      await chrome.storage.local.set({
        [slotKey]: { dt: u8ToB64(new Uint8Array(encrypted)), iv: u8ToB64(iv) }
      });
      await chrome.storage.local.set({ [headKey]: nextSnapshot.generation });
      return { head: nextSnapshot.generation, byteLength: encoded.byteLength };
    },
    { networkName: network, pw: password, nextSnapshot: snapshot }
  );
}

export function utf8JsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function snapshotWithPaddedRow(
  base: RecoverySnapshotData,
  paddedRowId: string,
  makeRow: (padLength: number) => Record<string, unknown>,
  targetBytes: number
): { snapshot: RecoverySnapshotData; byteLength: number } {
  let pad = 0;
  let candidate: RecoverySnapshotData = {
    ...base,
    transfers: { ...base.transfers, [paddedRowId]: JSON.stringify(makeRow(pad)) }
  };
  let byteLength = utf8JsonByteLength(candidate);
  const diff = targetBytes - byteLength;
  if (diff < 0) {
    throw new Error(`Base snapshot (${byteLength} B) already exceeds targetBytes (${targetBytes} B)`);
  }
  pad = diff;
  candidate = {
    ...base,
    transfers: { ...base.transfers, [paddedRowId]: JSON.stringify(makeRow(pad)) }
  };
  byteLength = utf8JsonByteLength(candidate);
  // Adjust for any digit-length or JSON escaping delta in the padding step.
  while (byteLength !== targetBytes && pad >= 0) {
    const delta = targetBytes - byteLength;
    pad += delta;
    if (pad < 0) throw new Error(`Unable to hit exact targetBytes (${targetBytes} B)`);
    candidate = {
      ...base,
      transfers: { ...base.transfers, [paddedRowId]: JSON.stringify(makeRow(pad)) }
    };
    byteLength = utf8JsonByteLength(candidate);
  }
  return { snapshot: candidate, byteLength };
}

export async function readIndexedDbTransaction(
  page: Page,
  id: string
): Promise<{
  found: boolean;
  spentUsdString?: string;
  spentUsdType?: string;
  orderNoteBytes?: number[];
  orderNoteIsUint8Array?: boolean;
}> {
  return page.evaluate(
    txId =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('TridentMain');
        req.onerror = () => reject(req.error ?? new Error('Failed to open TridentMain'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('transactions', 'readonly');
          const getReq = tx.objectStore('transactions').get(txId);
          getReq.onerror = () => {
            db.close();
            reject(getReq.error ?? new Error(`Failed to read transaction ${txId}`));
          };
          getReq.onsuccess = () => {
            const row = getReq.result as Record<string, unknown> | undefined;
            db.close();
            if (!row) {
              resolve({ found: false });
              return;
            }
            const spentUsd = row.spentUsd;
            const extraInputs = row.extraInputs as Record<string, unknown> | undefined;
            const rawOrderBytes = extraInputs?.orderNoteBytes;
            resolve({
              found: true,
              ...(spentUsd !== undefined ? { spentUsdString: String(spentUsd), spentUsdType: typeof spentUsd } : {}),
              ...(rawOrderBytes instanceof Uint8Array
                ? { orderNoteIsUint8Array: true, orderNoteBytes: Array.from(rawOrderBytes) }
                : { orderNoteIsUint8Array: false })
            });
          };
        };
      }),
    id
  );
}
