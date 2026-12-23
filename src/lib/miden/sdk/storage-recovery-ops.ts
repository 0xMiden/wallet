import {
  Account,
  Endpoint,
  NoteFile,
  RpcClient,
  type InputNoteRecord,
  type MidenClient
} from '@miden-sdk/miden-sdk/lazy';

import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';

import { walletAccountIdToSdk } from './helpers';
import { normalizedCommitment } from './note-details-commitment';
import { isAlreadyConsumedError } from './sdk-error-code';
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
export const RECOVERY_NOTE_PAGE_LIMIT = 64;

export interface RecoveryNoteFilesPageQuery {
  after?: string | null;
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

function freeHandles(handles: ReadonlyArray<{ free?: () => void } | null | undefined>, primaryError: unknown): void {
  if (isWasmTrap(primaryError)) return;
  let firstCleanupError: unknown;
  for (const handle of handles) {
    if (!handle?.free) continue;
    try {
      handle.free();
    } catch (cleanupError) {
      if (isWasmTrap(cleanupError)) throw cleanupError;
      if (firstCleanupError === undefined) firstCleanupError = cleanupError;
    }
  }
  if (primaryError === undefined && firstCleanupError !== undefined) throw firstCleanupError;
}

function readOptionalHandle<T, R>(value: T, read: (v: T) => R): R {
  if (
    typeof value === 'object' &&
    value !== null &&
    'free' in value &&
    typeof (value as { free?: unknown }).free === 'function'
  ) {
    return readWasmHandle(value as T & { free(): void }, read);
  }
  return read(value);
}

function readDetailsCommitment(record: { detailsCommitment(): SdkTextHandle }): string {
  const value = record.detailsCommitment();
  return typeof value === 'string' ? value : readWasmHandle(value, word => word.toHex());
}

function readOptionalId(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  return readOptionalHandle(value, id => String(id));
}

function readRecordNoteId(record: InputNoteRecord): string | undefined {
  return readOptionalId(record.id());
}

export async function readRecoveryNoteFilesPage(
  client: MidenClient,
  query: RecoveryNoteFilesPageQuery,
  assertLive: () => void
): Promise<RecoveryNoteFilesPage> {
  const notes: RecoveryNotes = client.notes;
  if (!notes.listPage) throw new WalletStorageUnavailableError();
  const after = query.after ?? undefined;
  const retained = new Set(query.retainedIdentities.map(normalizedCommitment));
  const quarantinedIds = new Set(query.quarantinedIds.map(normalizedCommitment));
  const quarantinedCommitments = new Set(query.quarantinedCommitments.map(normalizedCommitment));
  const files: string[] = [];
  const consumed: Array<[string, string]> = [];
  assertLive();
  const records = await notes.listPage({ after, limit: RECOVERY_NOTE_PAGE_LIMIT });
  let primaryError: unknown;
  try {
    for (const record of records) {
      assertLive();
      const key = readDetailsCommitment(record);
      const normalizedKey = normalizedCommitment(key);
      if (record.isConsumed()) {
        const nullifier = retained.has(normalizedKey) ? record.nullifier() : undefined;
        if (nullifier) consumed.push([normalizedKey, nullifier]);
        continue;
      }
      const recordId = readRecordNoteId(record);
      if (
        quarantinedCommitments.has(normalizedKey) ||
        (recordId !== undefined && quarantinedIds.has(normalizedCommitment(recordId)))
      ) {
        continue;
      }
      const file = record.recoveryNoteFile();
      if (!file) continue;
      let fileError: unknown;
      try {
        files.push(u8ToB64(file.serialize()));
      } catch (error) {
        fileError = error;
        throw error;
      } finally {
        freeHandles([file], fileError);
      }
    }
    if (records.length < RECOVERY_NOTE_PAGE_LIMIT) return { files, consumed, nextCursor: null };
    const next = readDetailsCommitment(records.at(-1)!);
    if (after !== undefined && next <= after) throw new WalletStorageUnavailableError();
    return { files, consumed, nextCursor: next };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    freeHandles(records, primaryError);
  }
}

const publicAccountUnavailableErrors = new WeakSet<object>();

function markPublicAccountUnavailable(error: WalletStorageUnavailableError): WalletStorageUnavailableError {
  publicAccountUnavailableErrors.add(error);
  return error;
}

export function isPublicAccountUnavailableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && publicAccountUnavailableErrors.has(error);
}

export async function fetchPublicAccountStateB64(
  expectedRpcUrl: string,
  accountId: string,
  assertLive: () => void
): Promise<string> {
  if (!expectedRpcUrl || getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
  assertLive();
  const rpc = new RpcClient(new Endpoint(expectedRpcUrl));
  let request: ReturnType<RpcClient['getAccountDetails']> | undefined;
  let requestSettled = false;
  let fetched: Awaited<ReturnType<RpcClient['getAccountDetails']>> | undefined;
  let account: Account | undefined;
  let primaryError: unknown;
  let wasmTrapped = false;
  try {
    fetched = await withRpcTimeout(
      () => {
        try {
          request = rpc.getAccountDetails(walletAccountIdToSdk(accountId));
        } catch (error) {
          if (isWasmTrap(error)) wasmTrapped = true;
          throw error;
        }
        return request;
      },
      'recoveryPublicAccount',
      { retries: 0 }
    );
    requestSettled = true;
    if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
    assertLive();
    if (!fetched.isPublic()) throw markPublicAccountUnavailable(new WalletStorageUnavailableError());
    account = fetched.account();
    if (!account) throw markPublicAccountUnavailable(new WalletStorageUnavailableError());
    return u8ToB64(account.serialize());
  } catch (error) {
    primaryError = error;
    if (isWasmTrap(error)) wasmTrapped = true;
    throw error;
  } finally {
    if (request && !requestSettled) {
      freeHandles([account, fetched], primaryError);
      void request.then(
        lateResult => {
          if (wasmTrapped) return;
          try {
            freeHandles([lateResult !== fetched ? lateResult : undefined, rpc], primaryError);
          } catch {
            // Ignore cleanup errors on late-settling WASM handles.
          }
        },
        lateError => {
          if (wasmTrapped || isWasmTrap(lateError)) return;
          try {
            freeHandles([rpc], primaryError);
          } catch {
            // Ignore cleanup errors on late-settling WASM handles.
          }
        }
      );
    } else {
      freeHandles([account, fetched, rpc], primaryError);
    }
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
    let insertError: unknown;
    try {
      await client.accounts.insert({ account: state, overwrite: true });
    } catch (error) {
      insertError = error;
      throw error;
    } finally {
      freeHandles([state], insertError);
    }
  }
  let verifiedNotes = 0;
  for (const bytes of input.noteFilesB64) {
    assertLive();
    const file = NoteFile.deserialize(b64ToU8(bytes));
    let imported: string;
    let noteId: string | undefined;
    let noteError: unknown;
    try {
      if (file.noteType() === ID_ONLY_NOTE_TYPE) continue;
      noteId = readOptionalId(file.noteId());
      imported = await client.notes.import(file);
    } catch (error) {
      if (isAlreadyConsumedError(error)) continue;
      noteError = error;
      throw error;
    } finally {
      freeHandles([file], noteError);
    }
    assertLive();
    const query = noteId ? { ids: [noteId] } : { detailsCommitments: [imported] };
    const records = await client.notes.list(query as Parameters<MidenClient['notes']['list']>[0]);
    freeHandles(records, undefined);
    if (!records.length) throw new WalletStorageUnavailableError();
    verifiedNotes++;
  }
  assertLive();
  for (const bytes of input.accountStatesB64) {
    assertLive();
    const desired = Account.deserialize(b64ToU8(bytes));
    let desiredId: ReturnType<Account['id']> | undefined;
    let actual: Account | null = null;
    let verifyError: unknown;
    try {
      desiredId = desired.id();
      actual = await client.accounts.get(desiredId);
      if (
        !actual ||
        !sameCommitment(
          readOptionalHandle(actual.to_commitment(), word => word.toHex()),
          readOptionalHandle(desired.to_commitment(), word => word.toHex())
        )
      ) {
        throw new WalletStorageUnavailableError();
      }
    } catch (error) {
      verifyError = error;
      throw error;
    } finally {
      freeHandles([desiredId, actual, desired], verifyError);
    }
  }
  return { verifiedAccounts: input.accountStatesB64.length, verifiedNotes };
}
