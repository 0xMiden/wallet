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

type JournalAccessOperation =
  | { mode: 'read' }
  | { mode: 'write'; snapshot: RecoverySnapshotData; expectedHead?: number };

/**
 * Access `miden_recovery_v1_<network>` under the same Web Lock as StorageJournal,
 * deriving and caching the AES-GCM vault CryptoKey once per page.
 */
async function accessRecoveryJournal(
  page: Page,
  network: string,
  password: string,
  operation: JournalAccessOperation
): Promise<StoredJournalReadResult | StoredJournalWriteResult> {
  return page.evaluate(
    async ({ networkName, pw, op }) => {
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
      const getVaultKey = async (encryptedVaultKey: string): Promise<CryptoKey> => {
        const cacheKey = '__midenE2eRecoveryVaultKeyCache';
        const globalRecord = globalThis as unknown as Record<string, unknown>;
        const existingCache =
          globalRecord[cacheKey] instanceof Map
            ? (globalRecord[cacheKey] as Map<string, CryptoKey>)
            : new Map<string, CryptoKey>();
        globalRecord[cacheKey] = existingCache;

        const keyFingerprint = `${encryptedVaultKey}:${pw}`;
        const cached = existingCache.get(keyFingerprint);
        if (cached) return cached;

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
        const vaultKey = await crypto.subtle.importKey('raw', rawVaultKey, { name: 'AES-GCM' }, false, [
          'encrypt',
          'decrypt'
        ]);
        existingCache.set(keyFingerprint, vaultKey);
        return vaultKey;
      };

      const headKey = `miden_recovery_v1_${networkName}_head`;
      // Pre-derive (or reuse) the vault CryptoKey before acquiring miden_recovery_v1 so PBKDF2 never runs under lock.
      const keyStorage = await chrome.storage.local.get(['vault_key_password']);
      const encryptedVaultKey = keyStorage.vault_key_password;
      if (typeof encryptedVaultKey !== 'string') {
        throw new Error('Missing vault_key_password in chrome.storage.local');
      }
      const vaultKey = await getVaultKey(encryptedVaultKey);

      const run = async (): Promise<StoredJournalReadResult | StoredJournalWriteResult> => {
        if (op.mode === 'read') {
          const head = (await chrome.storage.local.get([headKey]))[headKey];
          if (typeof head !== 'number' || !Number.isSafeInteger(head) || head < 1) {
            throw new Error(`Expected positive integer recovery head for ${headKey}, got ${String(head)}`);
          }
          const slotKey = `miden_recovery_v1_${networkName}_slot${head % 2}`;
          const slotData = (await chrome.storage.local.get([slotKey]))[slotKey] as
            | { dt?: string; iv?: string }
            | undefined;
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
          if (snapshot.generation !== head || snapshot.network !== networkName) {
            throw new Error(
              `Recovery snapshot mismatch: expected generation=${head} network=${networkName}, ` +
                `got generation=${String(snapshot.generation)} network=${String(snapshot.network)}`
            );
          }
          return { head, snapshot, byteLength: plainBytes.byteLength };
        }

        if (op.expectedHead !== undefined) {
          const currentHead = (await chrome.storage.local.get([headKey]))[headKey];
          if (currentHead !== op.expectedHead) {
            throw new Error(
              `Recovery journal head changed before write for ${headKey}: ` +
                `expected ${op.expectedHead}, got ${String(currentHead)}`
            );
          }
        }

        const encoded = new TextEncoder().encode(JSON.stringify(op.snapshot));
        const iv = crypto.getRandomValues(new Uint8Array(16));
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vaultKey, encoded);
        const slotKey = `miden_recovery_v1_${networkName}_slot${op.snapshot.generation % 2}`;
        await chrome.storage.local.set({
          [slotKey]: { dt: u8ToB64(new Uint8Array(encrypted)), iv: u8ToB64(iv) }
        });
        await chrome.storage.local.set({ [headKey]: op.snapshot.generation });
        return { head: op.snapshot.generation, byteLength: encoded.byteLength };
      };

      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        const result = await navigator.locks.request('miden_recovery_v1', run);
        if (result === undefined) {
          throw new Error('Recovery journal lock returned no result');
        }
        return result;
      }
      return run();
    },
    { networkName: network, pw: password, op: operation }
  );
}

/**
 * Read only `miden_recovery_v1_<network>_head` without acquiring `miden_recovery_v1`
 * or transferring multi-MiB encrypted slots over CDP.
 */
export async function readRecoveryJournalHead(page: Page, network: string): Promise<number> {
  return page.evaluate(async networkName => {
    const headKey = `miden_recovery_v1_${networkName}_head`;
    const head = (await chrome.storage.local.get([headKey]))[headKey];
    return typeof head === 'number' && Number.isSafeInteger(head) && head >= 1 ? head : 0;
  }, network);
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
  return (await accessRecoveryJournal(page, network, password, { mode: 'read' })) as StoredJournalReadResult;
}

/**
 * Encrypt and commit a recovery snapshot using the cached vault CryptoKey.
 * Call `readRecoveryJournal` once first in the same test so PBKDF2 is not repeated.
 */
export async function writeRecoveryJournal(
  page: Page,
  network: string,
  password: string,
  snapshot: RecoverySnapshotData,
  options?: { expectedHead?: number }
): Promise<StoredJournalWriteResult> {
  return (await accessRecoveryJournal(page, network, password, {
    mode: 'write',
    snapshot,
    expectedHead: options?.expectedHead
  })) as StoredJournalWriteResult;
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
  const build = (padLength: number): { snapshot: RecoverySnapshotData; byteLength: number } => {
    const snapshot: RecoverySnapshotData = {
      ...base,
      transfers: { ...base.transfers, [paddedRowId]: JSON.stringify(makeRow(padLength)) }
    };
    return { snapshot, byteLength: utf8JsonByteLength(snapshot) };
  };
  let pad = 0;
  let current = build(pad);
  const diff = targetBytes - current.byteLength;
  if (diff < 0) {
    throw new Error(`Base snapshot (${current.byteLength} B) already exceeds targetBytes (${targetBytes} B)`);
  }
  pad = diff;
  current = build(pad);
  // Adjust for any digit-length or JSON escaping delta in the padding step.
  for (let attempt = 0; attempt < 8 && current.byteLength !== targetBytes; attempt++) {
    pad += targetBytes - current.byteLength;
    if (pad < 0) throw new Error(`Unable to hit exact targetBytes (${targetBytes} B)`);
    current = build(pad);
  }
  if (current.byteLength !== targetBytes) {
    throw new Error(`snapshotWithPaddedRow failed to converge: targetBytes=${targetBytes}, got=${current.byteLength}`);
  }
  return current;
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
