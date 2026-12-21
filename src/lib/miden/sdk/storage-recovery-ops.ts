import { Account, NoteFile, type InputNoteRecord, type MidenClient } from '@miden-sdk/miden-sdk/lazy';

import { sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';

import { isWasmTrap, readWasmHandle } from './wasm-handle';
import { WalletStorageUnavailableError } from '../storage-health';

type SdkTextHandle = string | { toHex(): string; free(): void };
type RecoveryNote = InputNoteRecord & {
  detailsCommitment(): SdkTextHandle;
  recoveryNoteFile(): NoteFile | undefined;
};
type RecoveryNotes = MidenClient['notes'] & {
  listPage?: (query: { after?: string; limit: number }) => Promise<RecoveryNote[]>;
};

export const ID_ONLY_NOTE_TYPE = 'NoteId';

export interface RecoveryNoteFilesPageQuery {
  after?: string | null;
  limit?: number;
  retainedIdentities: readonly string[];
  quarantinedIds: readonly string[];
  quarantinedCommitments: readonly string[];
}

export interface RecoveryNoteFilesPage {
  files: string[];
  consumed: Array<[string, string]>;
  nextCursor: string | null;
}

export interface RestoreVerifiedRecoveryStoreInput {
  accountStatesB64: readonly string[];
  noteFilesB64: readonly string[];
}

export interface RestoreVerifiedRecoveryStoreResult {
  verifiedAccounts: number;
  verifiedNotes: number;
}

function readDetailsCommitment(record: { detailsCommitment(): SdkTextHandle }): string {
  const value = record.detailsCommitment();
  return typeof value === 'string' ? value : readWasmHandle(value, word => word.toHex());
}

function readRecordNoteId(record: InputNoteRecord): string | undefined {
  const value: unknown = record.id();
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'free' in value && typeof (value as { free?: unknown }).free === 'function') {
    return readWasmHandle(value as { toString(): string; free(): void }, id => id.toString());
  }
  return String(value);
}

export async function readRecoveryNoteFilesPage(
  client: MidenClient,
  query: RecoveryNoteFilesPageQuery,
  assertLive: () => void
): Promise<RecoveryNoteFilesPage> {
  const notes: RecoveryNotes = client.notes;
  if (!notes.listPage) throw new WalletStorageUnavailableError();
  const after = query.after ?? undefined;
  const limit = query.limit ?? 64;
  if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new WalletStorageUnavailableError();
  const retained = new Set(query.retainedIdentities);
  const quarantinedIds = new Set(query.quarantinedIds.map(id => id.toLowerCase()));
  const quarantinedCommitments = new Set(query.quarantinedCommitments.map(commitment => commitment.toLowerCase()));
  const files: string[] = [];
  const consumed: Array<[string, string]> = [];
  assertLive();
  const records = await notes.listPage({ after, limit });
  try {
    for (const record of records) {
      assertLive();
      const key = readDetailsCommitment(record);
      if (record.isConsumed()) {
        const nullifier = retained.has(key) ? record.nullifier() : undefined;
        if (nullifier) consumed.push([key, nullifier]);
        continue;
      }
      const recordId = readRecordNoteId(record);
      if (
        quarantinedCommitments.has(key.toLowerCase()) ||
        (recordId !== undefined && quarantinedIds.has(recordId.toLowerCase()))
      ) {
        continue;
      }
      const file = record.recoveryNoteFile();
      if (!file) continue;
      try {
        files.push(u8ToB64(file.serialize()));
      } finally {
        file.free();
      }
    }
    if (records.length < limit) return { files, consumed, nextCursor: null };
    const next = readDetailsCommitment(records.at(-1)!);
    if (after !== undefined && next <= after) throw new WalletStorageUnavailableError();
    return { files, consumed, nextCursor: next };
  } finally {
    records.forEach(record => record.free());
  }
}

export async function importPublicAccountStateB64(
  client: MidenClient,
  accountId: string,
  assertLive: () => void
): Promise<string> {
  assertLive();
  const state = await client.accounts.import(accountId);
  try {
    assertLive();
    return u8ToB64(state.serialize());
  } finally {
    state.free();
  }
}

export async function restoreVerifiedRecoveryStoreInClient(
  client: MidenClient,
  input: RestoreVerifiedRecoveryStoreInput,
  assertLive: () => void
): Promise<RestoreVerifiedRecoveryStoreResult> {
  for (const bytes of input.accountStatesB64) {
    assertLive();
    const state = Account.deserialize(b64ToU8(bytes));
    await client.accounts.insert({ account: state, overwrite: true });
  }
  let verifiedNotes = 0;
  for (const bytes of input.noteFilesB64) {
    assertLive();
    const file = NoteFile.deserialize(b64ToU8(bytes));
    let imported: string;
    let noteId: string | undefined;
    try {
      if (file.noteType() === ID_ONLY_NOTE_TYPE) continue;
      noteId = file.noteId()?.toString();
      imported = await client.notes.import(file);
    } finally {
      try {
        file.free();
      } catch (cleanupError) {
        if (isWasmTrap(cleanupError)) throw cleanupError;
      }
    }
    assertLive();
    const query = noteId ? { ids: [noteId] } : { detailsCommitments: [imported] };
    const records = await client.notes.list(query as Parameters<MidenClient['notes']['list']>[0]);
    records.forEach(record => record.free());
    if (!records.length) throw new WalletStorageUnavailableError();
    verifiedNotes++;
  }
  assertLive();
  for (const bytes of input.accountStatesB64) {
    assertLive();
    const desired = Account.deserialize(b64ToU8(bytes));
    let actual: Account | null = null;
    try {
      actual = await client.accounts.get(desired.id());
      if (!actual || !sameCommitment(actual.to_commitment().toHex(), desired.to_commitment().toHex())) {
        throw new WalletStorageUnavailableError();
      }
    } finally {
      desired.free();
      actual?.free();
    }
  }
  return { verifiedAccounts: input.accountStatesB64.length, verifiedNotes };
}
