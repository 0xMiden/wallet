import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import {
  markSubmitGateRecordFailure,
  type OffscreenGuardianSubmitGateFailureReason
} from 'lib/telemetry/offscreen-guardian-diagnostics';
import type { WalletStorageRecoveryJournalStep } from 'lib/telemetry/storage-recovery-contract';

import { inStorageTurn } from '../front/storage';
import { decryptBytes, encryptBytes, type EncryptedPayload } from '../passworder';
import type { PersistedSpendingLimit } from '../spending-limits/types';
import { markWalletStorageUnavailable, WalletStorageUnavailableError } from '../storage-health';

const TURN = 'miden_recovery_v1';
export const DEFAULT_JOURNAL_MAX_BYTES = 1536 * 1024;
export const EXTENSION_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;

export function getStorageJournalMaxBytes(): number {
  return isExtension() ? EXTENSION_JOURNAL_MAX_BYTES : DEFAULT_JOURNAL_MAX_BYTES;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function serializedSnapshotByteLength(snapshot: Snapshot): number {
  return textEncoder.encode(JSON.stringify(snapshot)).byteLength;
}

export function recoverySnapshotByteLength(data: RecoveryData, network: string): number {
  return serializedSnapshotByteLength({
    ...data,
    version: 1,
    network,
    generation: Number.MAX_SAFE_INTEGER
  });
}

function jsonStringUpperBound(value: string): number {
  return value.length * 6 + 2;
}

export function recoverySnapshotByteLengthUpperBound(data: RecoveryData, network: string): number {
  let total = 128 + jsonStringUpperBound(network);
  if (data.walletStoreGeneration !== undefined) {
    total += 28 + jsonStringUpperBound(data.walletStoreGeneration);
  }
  for (const account of data.accounts) {
    total += 24 + jsonStringUpperBound(account.id) + jsonStringUpperBound(account.state);
  }
  for (const note of data.notes) {
    total += jsonStringUpperBound(note) + 1;
  }
  for (const [id, raw] of Object.entries(data.transfers)) {
    total += jsonStringUpperBound(id) + jsonStringUpperBound(raw) + 2;
  }
  if (data.limits.length > 0) {
    total += textEncoder.encode(JSON.stringify(data.limits)).byteLength + 1;
  }
  return total;
}

type StorageJournalRetainReason = Extract<
  OffscreenGuardianSubmitGateFailureReason,
  | 'retain_journal_lock'
  | 'retain_journal_read'
  | 'retain_network_changed'
  | 'retain_journal_capacity'
  | 'retain_journal_validate'
  | 'retain_journal_encrypt'
  | 'retain_storage_write'
  | 'retain_readback_mismatch'
>;

const RETAIN_STEP_TO_RECOVERY_STEP: Readonly<Record<StorageJournalRetainReason, WalletStorageRecoveryJournalStep>> = {
  retain_journal_lock: 'journal_lock',
  retain_journal_read: 'journal_read',
  retain_network_changed: 'network_changed',
  retain_journal_capacity: 'journal_capacity',
  retain_journal_validate: 'journal_validate',
  retain_journal_encrypt: 'journal_encrypt',
  retain_storage_write: 'storage_write',
  retain_readback_mismatch: 'readback_mismatch'
};

export interface RecoveryAccount {
  id: string;
  state: string;
}

export interface RecoveryData {
  accounts: RecoveryAccount[];
  notes: string[];
  transfers: Record<string, string>;
  limits: PersistedSpendingLimit[];
  walletStoreGeneration?: string;
}

interface Snapshot extends RecoveryData {
  version: 1;
  generation: number;
  network: string;
}

function sameRecoveryData(previous: RecoveryData, next: RecoveryData): boolean {
  if (previous.walletStoreGeneration !== next.walletStoreGeneration) return false;
  if (previous.accounts.length !== next.accounts.length) return false;
  if (
    previous.accounts.some(
      (account, index) => account.id !== next.accounts[index]!.id || account.state !== next.accounts[index]!.state
    )
  ) {
    return false;
  }
  if (previous.notes.length !== next.notes.length) return false;
  if (previous.notes.some((note, index) => note !== next.notes[index])) return false;
  const prevKeys = Object.keys(previous.transfers);
  const nextKeys = Object.keys(next.transfers);
  if (prevKeys.length !== nextKeys.length) return false;
  if (
    prevKeys.some(
      key =>
        !Object.prototype.hasOwnProperty.call(next.transfers, key) || previous.transfers[key] !== next.transfers[key]
    )
  ) {
    return false;
  }
  return JSON.stringify(previous.limits) === JSON.stringify(next.limits);
}

class JournalCapacityError extends WalletStorageUnavailableError {}

function validateSchema(snapshot: Snapshot): Snapshot {
  if (
    snapshot?.version !== 1 ||
    !Number.isSafeInteger(snapshot.generation) ||
    snapshot.generation < 1 ||
    typeof snapshot.network !== 'string' ||
    !Array.isArray(snapshot.accounts) ||
    snapshot.accounts.some(account => typeof account?.id !== 'string' || typeof account?.state !== 'string') ||
    !Array.isArray(snapshot.notes) ||
    snapshot.notes.some(note => typeof note !== 'string') ||
    typeof snapshot.transfers !== 'object' ||
    snapshot.transfers === null ||
    Object.values(snapshot.transfers).some(row => typeof row !== 'string') ||
    !Array.isArray(snapshot.limits) ||
    (snapshot.walletStoreGeneration !== undefined && typeof snapshot.walletStoreGeneration !== 'string')
  ) {
    throw new WalletStorageUnavailableError();
  }
  return snapshot;
}

export class StorageJournal {
  constructor(private readonly key: CryptoKey) {}

  private async current(network: string, head: string, slots: string[]): Promise<Snapshot | undefined> {
    const storage = getStorageProvider();
    const generation = (await storage.get([head]))[head];
    if (generation === 0) return;
    if (generation === undefined) {
      const slotValues = await storage.get(slots);
      if (slots.every(slot => slotValues[slot] === undefined)) return;
      throw new WalletStorageUnavailableError();
    }
    if (!Number.isSafeInteger(generation) || generation < 1) throw new WalletStorageUnavailableError();
    const slot = slots[generation % slots.length]!;
    const value: EncryptedPayload | undefined = (await storage.get([slot]))[slot];
    if (!value) throw new WalletStorageUnavailableError();
    const decrypted = await decryptBytes(value, this.key);
    if (decrypted.byteLength > getStorageJournalMaxBytes()) throw new WalletStorageUnavailableError();
    let parsed: Snapshot;
    try {
      parsed = JSON.parse(textDecoder.decode(decrypted));
    } catch (err) {
      console.error('Failed to parse decrypted JSON:', err);
      throw new Error('Decryption succeeded but JSON parsing failed.');
    }
    const snapshot = validateSchema(parsed);
    if (snapshot.network !== network || snapshot.generation !== generation) throw new WalletStorageUnavailableError();
    return snapshot;
  }

  async read(): Promise<RecoveryData | undefined> {
    const network = getEffectiveNetworkName();
    try {
      return await inStorageTurn(TURN, () => this.current(network, headFor(network), slotsFor(network)));
    } catch (error) {
      await markWalletStorageUnavailable('journal_read_failed', error);
      throw error;
    }
  }

  async retain(
    change: (old: RecoveryData) => RecoveryData | Promise<RecoveryData>,
    assertCurrent: () => void,
    onFailureStep?: (step: WalletStorageRecoveryJournalStep) => void
  ): Promise<void> {
    let failureReason: 'journal_read_failed' | 'journal_write_failed' | null = 'journal_read_failed';
    let stepFailureReason: StorageJournalRetainReason | null = 'retain_journal_lock';
    try {
      await inStorageTurn(TURN, async () => {
        stepFailureReason = 'retain_journal_read';
        const network = getEffectiveNetworkName();
        const assertSession = () => {
          let currentNetwork: string;
          try {
            assertCurrent();
            currentNetwork = getEffectiveNetworkName();
          } catch (error) {
            failureReason = null;
            stepFailureReason = null;
            throw error;
          }
          if (currentNetwork !== network) {
            failureReason = null;
            stepFailureReason = 'retain_network_changed';
            throw new WalletStorageUnavailableError();
          }
        };
        assertSession();
        const head = headFor(network);
        const slots = slotsFor(network);
        const previous = await this.current(network, head, slots);
        const empty: RecoveryData = { accounts: [], notes: [], transfers: {}, limits: [] };
        failureReason = null;
        stepFailureReason = null;
        const data = await change(previous ?? empty);
        assertSession();
        failureReason = 'journal_write_failed';
        stepFailureReason = 'retain_journal_validate';
        const snapshot = validateSchema({
          ...data,
          version: 1,
          network,
          generation: (previous?.generation ?? 0) + 1
        });
        if (previous && sameRecoveryData(previous, snapshot)) return;
        const encoded = textEncoder.encode(JSON.stringify(snapshot));
        if (encoded.byteLength > getStorageJournalMaxBytes()) {
          failureReason = null;
          stepFailureReason = 'retain_journal_capacity';
          throw new JournalCapacityError();
        }

        const slot = slots[snapshot.generation % slots.length]!;
        stepFailureReason = 'retain_journal_encrypt';
        const value = await encryptBytes(encoded, this.key);
        stepFailureReason = 'retain_storage_write';
        const storage = getStorageProvider();
        assertSession();
        if (!previous) await storage.set({ [head]: 0 });
        await storage.set({ [slot]: value });
        const written = (await storage.get([slot]))[slot];
        if (written?.dt !== value.dt || written?.iv !== value.iv) {
          stepFailureReason = 'retain_readback_mismatch';
          throw new WalletStorageUnavailableError();
        }
        assertSession();
        await storage.set({ [head]: snapshot.generation });
        if ((await storage.get([head]))[head] !== snapshot.generation) {
          stepFailureReason = 'retain_readback_mismatch';
          throw new WalletStorageUnavailableError();
        }
        assertSession();
      });
    } catch (error) {
      if (stepFailureReason) {
        markSubmitGateRecordFailure(error, stepFailureReason);
        try {
          onFailureStep?.(RETAIN_STEP_TO_RECOVERY_STEP[stepFailureReason]);
        } catch {}
      }
      if (failureReason) await markWalletStorageUnavailable(failureReason, error);
      throw error;
    }
  }
}

function slotsFor(network: string) {
  return [`${TURN}_${network}_slot0`, `${TURN}_${network}_slot1`];
}

function headFor(network: string) {
  return `${TURN}_${network}_head`;
}
