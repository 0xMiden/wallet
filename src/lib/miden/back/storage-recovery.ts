import { Account, getWasmOrThrow, NoteFile } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount, WalletStorageRecoveryResult } from 'lib/shared/types';
import { safeOwnDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { markSubmitGateRecordFailure } from 'lib/telemetry/offscreen-guardian-diagnostics';
import {
  reportWalletStorageRecoveryFailed,
  type WalletStorageRecoveryCause,
  type WalletStorageRecoveryJournalStep,
  type WalletStorageRecoveryStage
} from 'lib/telemetry/storage-recovery-diagnostics';
import { WalletType } from 'screens/onboarding/types';

import { midenClientProxy, reloadOffscreenEndpointOverrides, runsWasmInThisRealm } from './miden-client-proxy';
import { errorNameOf } from './offscreen-codec';
import {
  getStorageJournalMaxBytes,
  recoverySnapshotByteLength,
  type RecoveryAccount,
  type RecoveryData
} from './storage-journal';
import { withUnlocked, store } from './store';
import type { Vault } from './vault';
import { ITransactionStatus, type ITransaction } from '../db/types';
import { inStorageTurn } from '../front/storage';
import { resolveGuardianEndpoint } from '../guardian/account';
import { registerGuardianOrigin } from '../guardian/native-http';
import { readAccountChainStates, type AccountChainState } from '../guardian/recovery-verification';
import { isGuardianRequestTimeout } from '../guardian/serialize';
import { WalletSigner } from '../guardian/signer';
import { getQuarantinedNoteCommitments, getQuarantinedNoteIds } from '../note-quarantine';
import * as Repo from '../repo';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, resetMidenClient, withWasmClientLock } from '../sdk/miden-client';
import { normalizedCommitment } from '../sdk/note-details-commitment';
import { ID_ONLY_NOTE_TYPE, isPublicAccountUnavailableError } from '../sdk/storage-recovery-ops';
import { chooseSdkRecoveryStore } from '../sdk/store-name';
import { isWasmTrap, readWasmHandle } from '../sdk/wasm-handle';
import { MAX_WINDOW_SECONDS } from '../spending-limits/policy';
import type { PersistedSpendingLimit } from '../spending-limits/types';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable,
  observeWalletStorageError,
  WalletStorageUnavailableError
} from '../storage-health';
import { isPrivateSwapOrder } from '../swap/order-note-type';
import { orderFromSavedRequest, swapOpensOrderFromRead } from '../transaction/pinned-replay-check';
import { judgeSubmitEvidence } from '../transaction/reconcile-judge';
import { createNodeReads, observedCadenceMs, RPC_READ_TIMEOUT_MS } from '../transaction/reconcile-reads';

const PROOF_NOTE_TYPE = 'NoteWithProof';

async function withInlineWasmLock<T>(run: (assertHold: (where: string) => void) => Promise<T>): Promise<T> {
  if (!runsWasmInThisRealm()) return run(() => {});
  return withWasmClientLock(hold => run(where => assertWasmHoldCurrent(hold, where)));
}

type ParsedRecoveryNote = {
  identity: string | undefined;
  idOnly: boolean;
  proof: boolean;
};

function parseRecoveryNote(bytes: string): ParsedRecoveryNote {
  const file = NoteFile.deserialize(b64ToU8(bytes)) as NoteFile & { detailsCommitment?(): string | undefined };
  return readWasmHandle(file, parsed => {
    const noteType = parsed.noteType();
    if (noteType === ID_ONLY_NOTE_TYPE) return { identity: undefined, idOnly: true, proof: false };
    const commitment = parsed.detailsCommitment?.();
    const rawIdentity = commitment ?? parsed.noteId()?.toString();
    return {
      identity: rawIdentity === undefined ? undefined : normalizedCommitment(rawIdentity),
      idOnly: false,
      proof: noteType === PROOF_NOTE_TYPE
    };
  });
}

function recoveryNoteIdentity(bytes: string): string | undefined {
  return parseRecoveryNote(bytes).identity;
}

async function readExistingNoteFiles(
  retained: ReadonlySet<string | undefined>,
  quarantinedIds: ReadonlySet<string>,
  quarantinedCommitments: ReadonlySet<string>,
  assertCurrent: () => void,
  setCause?: (cause: WalletStorageRecoveryCause) => void
): Promise<{ files: string[]; consumed: Map<string, string> }> {
  const files: string[] = [];
  const consumed = new Map<string, string>();
  const retainedIdentities = [...retained].filter((id): id is string => id !== undefined);
  const quarantinedIdList = [...quarantinedIds];
  const quarantinedCommitmentList = [...quarantinedCommitments];
  let after: string | undefined;
  for (;;) {
    assertCurrent();
    const page = await midenClientProxy.listRecoveryNoteFilesPage(
      {
        after: after ?? null,
        retainedIdentities,
        quarantinedIds: quarantinedIdList,
        quarantinedCommitments: quarantinedCommitmentList
      },
      assertCurrent
    );
    assertCurrent();
    files.push(...page.files);
    for (const [key, nullifier] of page.consumed) consumed.set(key, nullifier);
    if (page.nextCursor === null) return { files, consumed };
    if (after !== undefined && page.nextCursor <= after) {
      setCause?.('storage_error');
      throw new WalletStorageUnavailableError();
    }
    after = page.nextCursor;
  }
}

async function confirmConsumedNotes(candidates: ReadonlyMap<string, string>): Promise<Set<string>> {
  if (!candidates.size) return new Set();
  const node = await createNodeReads();
  const entries = [...candidates];
  const confirmed = new Set<string>();
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(
      entries.slice(i, i + 8).map(async ([identity, nullifier]) => {
        const spentAt = await node.nullifierHeight(nullifier, 0, RPC_READ_TIMEOUT_MS);
        return typeof spentAt === 'number' ? identity : undefined;
      })
    );
    for (const id of batch) {
      if (id !== undefined) confirmed.add(normalizedCommitment(id));
    }
  }
  return confirmed;
}

function hasSerializedOrderNoteBytes(row: Record<string, unknown>): boolean {
  const extraInputs = row.extraInputs;
  if (!extraInputs || typeof extraInputs !== 'object') return false;
  const bytes: unknown = Reflect.get(extraInputs, 'orderNoteBytes');
  if (bytes instanceof Uint8Array) return bytes.byteLength > 0;
  if (typeof bytes === 'string') return bytes.length > 0;
  return Array.isArray(bytes) && bytes.length > 0;
}

function sameRecoveryIdentity(current: ITransaction, retained: ITransaction): boolean {
  return (
    current.accountId === retained.accountId &&
    current.type === retained.type &&
    current.initiatedAt === retained.initiatedAt &&
    current.amount === retained.amount &&
    current.spentUsd === retained.spentUsd
  );
}

const textEncoder = new TextEncoder();

export function fitRecoveryDataToBudget(
  data: RecoveryData,
  network: string,
  options?: {
    requiredTransferIds?: ReadonlySet<string>;
    spentSince?: number;
    maxBytes?: number;
    knownByteLength?: number;
  }
): RecoveryData {
  const maxBytes = options?.maxBytes ?? getStorageJournalMaxBytes();
  const initialBytes = options?.knownByteLength ?? recoverySnapshotByteLength(data, network, Number.MAX_SAFE_INTEGER);
  if (initialBytes <= maxBytes) return data;
  if (Object.keys(data.transfers).length === 0) return data;

  const spentSince = options?.spentSince ?? Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
  const required = options?.requiredTransferIds;
  const transfers: Record<string, string> = { ...data.transfers };
  const parsedMap = new Map<string, ITransaction>();

  // Step 1: Re-compact existing transfers in place to heal bloated pre-fix journals.
  for (const [id, raw] of Object.entries(transfers)) {
    let parsedRow: ITransaction | undefined;
    try {
      const parsed = Repo.deserializeRecoveryTransfers({ [id]: raw }, () => true);
      if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object') {
        parsedRow = parsed[0];
        parsedMap.set(id, parsedRow);
      }
    } catch {
      // Keep raw entry untouched if deserialization fails.
    }
    if (parsedRow) {
      try {
        const compacted = Repo.serializeRecoveryTransfer(parsedRow);
        if (typeof compacted === 'string' && compacted.length < raw.length) {
          transfers[id] = compacted;
        }
      } catch {
        // Keep raw entry untouched if compaction fails.
      }
    }
  }
  const afterCompact: RecoveryData = { ...data, transfers };
  const afterCompactBytes = recoverySnapshotByteLength(afterCompact, network, Number.MAX_SAFE_INTEGER);
  if (afterCompactBytes <= maxBytes) return afterCompact;

  // Step 2: Evict droppable terminal history oldest-first, preserving order notes longest.
  const droppable: Array<{ id: string; raw: string; hasOrderNote: boolean; initiatedAt: number }> = [];
  for (const [id, raw] of Object.entries(transfers)) {
    let row: Record<string, unknown> | undefined = parsedMap.get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') row = parsed as Record<string, unknown>;
      } catch {
        row = undefined;
      }
    }
    if (!row || typeof row !== 'object' || required?.has(id) === true) continue;
    const isProtected =
      (row.status !== ITransactionStatus.Completed && row.status !== ITransactionStatus.Failed) ||
      (row.restoredFromBackup !== true &&
        row.mayHaveSubmitted === true &&
        row.status !== ITransactionStatus.Completed &&
        row.neverCommittedAt === undefined) ||
      (row.spentUsd !== undefined &&
        (row.restoredFromBackup !== true || row.retainedRecoverySpend === true) &&
        (typeof row.initiatedAt !== 'number' ||
          !Number.isSafeInteger(row.initiatedAt) ||
          row.initiatedAt >= spentSince));
    if (isProtected) continue;
    droppable.push({
      id,
      raw,
      hasOrderNote: hasSerializedOrderNoteBytes(row),
      initiatedAt: typeof row.initiatedAt === 'number' && Number.isFinite(row.initiatedAt) ? row.initiatedAt : 0
    });
  }
  droppable.sort((a, b) => {
    if (a.hasOrderNote !== b.hasOrderNote) return a.hasOrderNote ? 1 : -1;
    if (a.initiatedAt !== b.initiatedAt) return a.initiatedAt - b.initiatedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let excess = afterCompactBytes - maxBytes;
  let index = 0;
  while (excess > 0 && index < droppable.length) {
    while (excess > 0 && index < droppable.length) {
      const entry = droppable[index++]!;
      delete transfers[entry.id];
      excess -=
        textEncoder.encode(JSON.stringify(entry.id)).byteLength +
        textEncoder.encode(JSON.stringify(entry.raw)).byteLength +
        2;
    }
    if (excess <= 0) {
      excess = recoverySnapshotByteLength({ ...data, transfers }, network, Number.MAX_SAFE_INTEGER) - maxBytes;
    }
  }
  if (excess <= 0) return { ...data, transfers };

  // Step 3: Compact protected terminal resolved rows only if still over budget.
  for (const [id, raw] of Object.entries(transfers)) {
    if (required?.has(id)) continue;
    const row = parsedMap.get(id);
    if (!row) continue;
    const terminalResolved =
      row.status === ITransactionStatus.Completed ||
      (row.status === ITransactionStatus.Failed &&
        (row.neverCommittedAt !== undefined || row.mayHaveSubmitted !== true));
    if (!terminalResolved) continue;
    const gcPurchase: unknown =
      row.type === 'consume' && row.extraInputs && typeof row.extraInputs === 'object'
        ? Reflect.get(row.extraInputs, 'gcPurchase')
        : undefined;
    const compact: ITransaction = {
      id: row.id,
      type: row.type,
      accountId: row.accountId,
      status: row.status,
      initiatedAt: row.initiatedAt,
      displayIcon: row.displayIcon,
      ...(row.completedAt !== undefined && { completedAt: row.completedAt }),
      ...(row.amount !== undefined && { amount: row.amount }),
      ...(row.spentUsd !== undefined && { spentUsd: row.spentUsd }),
      ...(row.restoredFromBackup !== undefined && { restoredFromBackup: row.restoredFromBackup }),
      ...(row.retainedRecoverySpend !== undefined && { retainedRecoverySpend: row.retainedRecoverySpend }),
      ...(row.mayHaveSubmitted !== undefined && { mayHaveSubmitted: row.mayHaveSubmitted }),
      ...(row.neverCommittedAt !== undefined && { neverCommittedAt: row.neverCommittedAt }),
      ...(gcPurchase !== undefined && { extraInputs: { gcPurchase } })
    };
    try {
      const compacted = Repo.serializeRecoveryTransfer(compact);
      if (typeof compacted === 'string' && compacted.length < raw.length) {
        transfers[id] = compacted;
      }
    } catch {
      // Keep existing entry untouched if compaction fails.
    }
  }
  return { ...data, transfers };
}

export async function retainWalletNotes(notes: readonly string[], rpc: string, expectedVault?: Vault): Promise<void> {
  return withUnlocked(async ({ vault }) => {
    const assertCurrent = () => {
      if (
        (expectedVault !== undefined && vault !== expectedVault) ||
        store.getState().vault !== vault ||
        getEffectiveRpcUrl() !== rpc
      ) {
        throw new WalletStorageUnavailableError();
      }
    };
    assertCurrent();
    await getWasmOrThrow();
    assertCurrent();
    const durableNotes = notes.filter(bytes => !parseRecoveryNote(bytes).idOnly);
    if (!durableNotes.length) return;
    const network = getEffectiveNetworkName();
    await vault.storageJournal.retain(
      data => fitRecoveryDataToBudget({ ...data, notes: [...new Set([...data.notes, ...durableNotes])] }, network),
      assertCurrent
    );
  });
}

function journaledTransfer(previous: string | undefined): ITransaction | undefined {
  return previous === undefined ? undefined : (JSON.parse(previous) as ITransaction);
}

function serializeCapturedTransfer(priorRaw: string | undefined, row: ITransaction): string {
  const prior = journaledTransfer(priorRaw);
  const preserveCrossing =
    row.status !== ITransactionStatus.Completed &&
    row.mayHaveSubmitted !== true &&
    prior?.mayHaveSubmitted === true &&
    prior.status !== ITransactionStatus.Completed &&
    prior.accountId === row.accountId;
  return Repo.serializeRecoveryTransfer(
    preserveCrossing ? { ...row, mayHaveSubmitted: true, submitEvidence: prior.submitEvidence } : row
  );
}

export async function retainWalletTransfer(id: string): Promise<void> {
  let entered = false;
  try {
    return await withUnlocked(async ({ vault }) => {
      entered = true;
      const rpc = getEffectiveRpcUrl();
      const network = getEffectiveNetworkName();
      const assertCurrent = () => {
        const currentVault = store.getState().vault;
        if (currentVault === null) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'wallet_locked');
          throw err;
        }
        if (currentVault !== vault) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'storage_unavailable');
          throw err;
        }
        if (getEffectiveNetworkName() !== network) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'retain_network_changed');
          throw err;
        }
        if (getEffectiveRpcUrl() !== rpc) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'storage_unavailable');
          throw err;
        }
      };
      try {
        await vault.storageJournal.retain(async data => {
          let row: ITransaction | undefined;
          let limits: PersistedSpendingLimit[];
          try {
            [row, limits] = await Promise.all([Repo.transactions.get(id), Repo.spendingLimits.toArray()]);
          } catch (err) {
            markSubmitGateRecordFailure(err, 'retain_dexie_read');
            throw err;
          }
          if (!row || row.mayHaveSubmitted !== true) {
            const err = new WalletStorageUnavailableError();
            markSubmitGateRecordFailure(err, 'retain_row_unmarked');
            throw err;
          }
          let serialized: string;
          try {
            serialized = Repo.serializeRecoveryTransfer(row);
          } catch (err) {
            markSubmitGateRecordFailure(err, 'retain_serialize');
            throw err;
          }
          const nextData: RecoveryData = { ...data, limits, transfers: { ...data.transfers, [id]: serialized } };
          const maxBytes = getStorageJournalMaxBytes();
          const nextBytes = recoverySnapshotByteLength(nextData, network, Number.MAX_SAFE_INTEGER);
          if (nextBytes <= maxBytes) {
            return nextData;
          }
          const refreshedTransfers: Record<string, string> = { ...nextData.transfers };
          let refreshedAny = false;
          const candidateIds: string[] = [];
          for (const [otherId, raw] of Object.entries(data.transfers)) {
            if (otherId === id) continue;
            try {
              const parsed: unknown = JSON.parse(raw);
              if (
                parsed &&
                typeof parsed === 'object' &&
                Reflect.get(parsed, 'restoredFromBackup') !== true &&
                Reflect.get(parsed, 'mayHaveSubmitted') === true &&
                Reflect.get(parsed, 'status') !== ITransactionStatus.Completed &&
                Reflect.get(parsed, 'neverCommittedAt') === undefined
              ) {
                candidateIds.push(otherId);
              }
            } catch {
              // Keep unparseable entries untouched so they fail closed.
            }
          }
          if (candidateIds.length > 0) {
            let liveRows: Array<ITransaction | undefined> | undefined;
            try {
              liveRows =
                typeof Repo.transactions.bulkGet === 'function'
                  ? await Repo.transactions.bulkGet(candidateIds)
                  : await Promise.all(candidateIds.map(cid => Repo.transactions.get(cid)));
            } catch {
              liveRows = undefined;
            }
            assertCurrent();
            if (liveRows) {
              for (let i = 0; i < candidateIds.length; i++) {
                const cid = candidateIds[i]!;
                const liveRow = liveRows[i];
                if (!liveRow) continue;
                if (liveRow.status !== ITransactionStatus.Completed && liveRow.neverCommittedAt === undefined) {
                  continue;
                }
                let journalRow: ITransaction | undefined;
                try {
                  const parsed = Repo.deserializeRecoveryTransfers({ [cid]: refreshedTransfers[cid]! }, () => true);
                  journalRow = Array.isArray(parsed) ? parsed[0] : undefined;
                } catch {
                  continue;
                }
                if (!journalRow || !sameRecoveryIdentity(liveRow, journalRow)) continue;
                try {
                  const updated = Repo.serializeRecoveryTransfer(liveRow);
                  if (typeof updated === 'string' && updated !== refreshedTransfers[cid]) {
                    refreshedTransfers[cid] = updated;
                    refreshedAny = true;
                  }
                } catch {
                  // Fail closed by keeping the existing journal entry untouched.
                }
              }
            }
          }
          return fitRecoveryDataToBudget(
            refreshedAny ? { ...nextData, transfers: refreshedTransfers } : nextData,
            network,
            {
              requiredTransferIds: new Set([id]),
              ...(refreshedAny ? {} : { knownByteLength: nextBytes })
            }
          );
        }, assertCurrent);
      } catch (err) {
        markSubmitGateRecordFailure(err, 'retain_failed');
        throw err;
      }
    });
  } catch (err) {
    if (!entered && safeOwnDiagnosticData(err, 'reason') === 'locked') {
      markSubmitGateRecordFailure(err, 'wallet_locked');
    }
    throw err;
  }
}

export async function retainSpendingLimits(): Promise<void> {
  await withUnlocked(async ({ vault }) => {
    const rpc = getEffectiveRpcUrl();
    const network = getEffectiveNetworkName();
    await vault.storageJournal.retain(
      async data => fitRecoveryDataToBudget({ ...data, limits: await Repo.spendingLimits.toArray() }, network),
      () => {
        if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
      }
    );
  });
}

function mergeRecoveredNotes(
  previousNotes: readonly string[],
  liveNotes: readonly string[],
  confirmedConsumed: ReadonlySet<string>
): string[] {
  const notes = new Map<string, { bytes: string; proof: boolean }>();
  for (const bytes of [...previousNotes, ...liveNotes]) {
    const parsed = parseRecoveryNote(bytes);
    if (parsed.idOnly) continue;
    if (parsed.identity && confirmedConsumed.has(parsed.identity)) continue;
    const key = parsed.identity ?? bytes;
    const current = notes.get(key);
    if (current?.proof && !parsed.proof) continue;
    notes.set(key, { bytes, proof: parsed.proof });
  }
  return [...notes.values()].map(note => note.bytes);
}

async function retainCapturedSnapshot(
  vault: Vault,
  walletStoreGeneration: string,
  capturedAccounts: RecoveryAccount[],
  capturedNotes: readonly string[],
  confirmedConsumed: ReadonlySet<string>,
  assertCurrent: () => void,
  setCause?: (cause: WalletStorageRecoveryCause) => void,
  setJournalStep?: (step: WalletStorageRecoveryJournalStep) => void
): Promise<number> {
  const accountIds = new Set(capturedAccounts.map(entry => entry.id));
  const spentSince = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
  const network = getEffectiveNetworkName();
  let savedNoteCount = 0;
  await vault.storageJournal.retain(
    async (previous: RecoveryData) => {
      if (previous.walletStoreGeneration && previous.walletStoreGeneration !== walletStoreGeneration) {
        await markWalletStorageUnavailable('generation_mismatch', undefined, {
          site: 'retain_generation_check',
          generationMismatchKind: 'journal_changed_during_retain'
        });
        setCause?.('storage_error');
        setJournalStep?.('generation_mismatch');
        throw new WalletStorageUnavailableError();
      }
      setJournalStep?.('dexie_read');
      const [recent, spending, limits] = await Promise.all([
        Repo.transactions.orderBy('initiatedAt').reverse().limit(64).toArray(),
        Repo.transactions
          .where('initiatedAt')
          .aboveOrEqual(spentSince)
          .filter(row => row.spentUsd !== undefined && accountIds.has(canonicalWalletAccountId(row.accountId)))
          .toArray(),
        Repo.spendingLimits.toArray()
      ]);
      setJournalStep?.('serialize');
      const recentById = Object.fromEntries(
        [...recent, ...spending]
          .filter(row => accountIds.has(canonicalWalletAccountId(row.accountId)))
          .map(row => [row.id, serializeCapturedTransfer(previous.transfers[row.id], row)])
      );
      const unresolved = Object.entries(previous.transfers).filter(([, value]) => {
        const transaction = JSON.parse(value);
        return (
          accountIds.has(canonicalWalletAccountId(transaction.accountId)) &&
          transaction.restoredFromBackup !== true &&
          transaction.mayHaveSubmitted === true &&
          transaction.status !== ITransactionStatus.Completed &&
          transaction.neverCommittedAt === undefined
        );
      });
      setJournalStep?.('note_parse');
      const notes = mergeRecoveredNotes(previous.notes, capturedNotes, confirmedConsumed);
      const fitted = fitRecoveryDataToBudget(
        {
          ...previous,
          walletStoreGeneration,
          limits,
          accounts: capturedAccounts,
          notes,
          transfers: { ...Object.fromEntries(unresolved), ...recentById }
        },
        network,
        { spentSince }
      );
      setJournalStep?.('unknown');
      savedNoteCount = notes.length;
      return fitted;
    },
    assertCurrent,
    setJournalStep
  );
  return savedNoteCount;
}

async function readQuarantinedNoteSets(): Promise<{
  quarantinedIds: Set<string>;
  quarantinedCommitments: ReadonlySet<string>;
}> {
  const [rawQuarantinedIds, quarantinedCommitments] = await Promise.all([
    getQuarantinedNoteIds(),
    getQuarantinedNoteCommitments()
  ]);
  return {
    quarantinedIds: new Set([...rawQuarantinedIds].map(id => id.toLowerCase())),
    quarantinedCommitments
  };
}

export async function captureWalletAccounts(
  vault: Vault,
  accounts: readonly WalletAccount[],
  assertCurrent: () => void
): Promise<void> {
  assertCurrent();
  const retained = await vault.storageJournal.read();
  const storedGeneration = await Repo.readWalletStoreGeneration();
  assertCurrent();
  if (retained?.walletStoreGeneration && retained.walletStoreGeneration !== storedGeneration) {
    await markWalletStorageUnavailable('generation_mismatch', undefined, {
      site: 'capture_generation_check',
      generationMismatchKind:
        storedGeneration === undefined || storedGeneration === '' ? 'stored_missing' : 'stored_diverged'
    });
    return;
  }
  await getWasmOrThrow();
  assertCurrent();
  const states = await withInlineWasmLock(async assertHold => {
    try {
      const entries: RecoveryAccount[] = [];
      for (const account of accounts) {
        assertCurrent();
        const state = await midenClientProxy.getAccount(account.publicKey);
        assertHold('reading account recovery data');
        if (!state) return undefined;
        entries.push({
          id: canonicalWalletAccountId(account.publicKey),
          state: readWasmHandle(state, accountState => u8ToB64(accountState.serialize()))
        });
      }
      const { quarantinedIds, quarantinedCommitments } = await readQuarantinedNoteSets();
      const retainedNotes = new Set(retained?.notes.map(recoveryNoteIdentity));
      const notes = await readExistingNoteFiles(retainedNotes, quarantinedIds, quarantinedCommitments, () => {
        assertCurrent();
        assertHold('reading note recovery data');
      });
      return { accounts: entries, notes };
    } catch (error) {
      observeWalletStorageError(error, 'sdk_indexeddb_failure', { site: 'recovery_capture' });
      throw error;
    }
  });
  assertCurrent();
  if (!states) {
    await markWalletStorageUnavailable('account_missing_in_store');
    return;
  }
  const confirmedConsumed = await confirmConsumedNotes(states.notes.consumed);
  assertCurrent();
  const walletStoreGeneration = storedGeneration ?? crypto.randomUUID();
  await Repo.writeWalletStoreGeneration(walletStoreGeneration);
  await retainCapturedSnapshot(
    vault,
    walletStoreGeneration,
    states.accounts,
    states.notes.files,
    confirmedConsumed,
    assertCurrent
  );
}

function matchesChain(state: Account, accountId: string, chain: AccountChainState | undefined, locallySaved: boolean) {
  if (state.id().toString() !== accountId) return false;
  if (chain?.kind === 'deployed') return sameCommitment(chain.commitment, state.to_commitment().toHex());
  return locallySaved && chain?.kind === 'absent' && state.isNew();
}

function normalizeKeyHex(key: string): string {
  return key.replace(/^0x/i, '').toLowerCase();
}

function guardianCandidateKeys(account: WalletAccount, seedStored: boolean): string[] {
  const raw = seedStored ? [account.coldPublicKey, account.hotPublicKey] : [account.hotPublicKey];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const key of raw) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (!trimmed) continue;
    const normalized = normalizeKeyHex(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
  }
  return candidates;
}

function guardianHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || errorNameOf(error) !== 'GuardianHttpError') return undefined;
  if (!('status' in error)) return undefined;
  return typeof error.status === 'number' && Number.isFinite(error.status) ? error.status : undefined;
}

function classifyRpcFetchError(error: unknown): WalletStorageRecoveryCause {
  if (isWasmTrap(error)) return 'wasm_error';
  if (isPublicAccountUnavailableError(error)) return 'public_account_unavailable';
  if (error instanceof WalletStorageUnavailableError) return 'storage_error';
  if (errorNameOf(error) === 'RpcTimeoutError') return 'rpc_timeout';
  return 'rpc_error';
}

function classifyGuardianFetchError(
  error: unknown,
  status: number | undefined,
  signingFailed: boolean
): WalletStorageRecoveryCause {
  if (isGuardianRequestTimeout(error)) return 'guardian_timeout';
  if (status === 401 || status === 403) return 'guardian_denied';
  if (status === 404) return 'guardian_not_found';
  if (status === 429) return 'guardian_rate_limited';
  if (status !== undefined) return 'guardian_http';
  return signingFailed ? 'unknown' : 'guardian_network';
}

async function fetchCurrentAccountState(
  account: WalletAccount,
  vault: Vault,
  assertCurrent: () => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
) {
  if (account.type === WalletType.OnChain && account.isPublic) {
    assertCurrent();
    try {
      const stateB64 = await midenClientProxy.importPublicAccountBytes(
        canonicalWalletAccountId(account.publicKey),
        assertCurrent
      );
      assertCurrent();
      return stateB64;
    } catch (error) {
      assertCurrent();
      setCause(classifyRpcFetchError(error));
      throw error;
    }
  }
  const hasColdKey = typeof account.coldPublicKey === 'string' && account.coldPublicKey.trim().length > 0;
  let seedStored = false;
  if (hasColdKey) {
    try {
      seedStored = (await vault.fetchSeedPhraseStatus()) === 'stored';
    } catch (error) {
      assertCurrent();
      setCause(isWasmTrap(error) ? 'wasm_error' : 'storage_error');
      throw error;
    }
    assertCurrent();
  }
  const candidates = guardianCandidateKeys(account, seedStored);
  if (!candidates.length) {
    setCause('no_guardian_key');
    throw new WalletStorageUnavailableError();
  }
  const endpoint = resolveGuardianEndpoint(account);
  registerGuardianOrigin(endpoint);
  const targetId = canonicalWalletAccountId(account.publicKey);
  let firstDenied: { error: unknown } | undefined;
  for (let index = 0; index < candidates.length; index++) {
    const key = candidates[index]!;
    let signingFailed = false;
    assertCurrent();
    try {
      const guardian = new GuardianHttpClient(endpoint);
      let commitment: string;
      try {
        commitment = await commitmentFromPublicKeyHex(key);
      } catch (error) {
        signingFailed = true;
        throw error;
      }
      assertCurrent();
      guardian.setSigner(
        new WalletSigner(key, commitment, async (pubkey, word) => {
          assertCurrent();
          try {
            const signature = await vault.signWord(pubkey, word);
            assertCurrent();
            return signature;
          } catch (error) {
            signingFailed = true;
            throw error;
          }
        })
      );
      const response = await guardian.getState(targetId);
      assertCurrent();
      return response.stateJson.data;
    } catch (error) {
      assertCurrent();
      if (isWasmTrap(error)) {
        setCause('wasm_error');
        throw error;
      }
      if (error instanceof WalletStorageUnavailableError) {
        setCause('storage_error');
        throw error;
      }
      if (firstDenied !== undefined && signingFailed) {
        setCause('guardian_denied');
        throw firstDenied.error;
      }
      const status = guardianHttpStatus(error);
      const canFallback = index < candidates.length - 1 && (signingFailed || status === 401 || status === 403);
      if (canFallback) {
        if (status === 401 || status === 403) firstDenied ??= { error };
        continue;
      }
      setCause(classifyGuardianFetchError(error, status, signingFailed));
      throw error;
    }
  }
  throw new WalletStorageUnavailableError();
}

async function fetchAndVerifyAccount(
  account: WalletAccount,
  id: string,
  floor: AccountChainState,
  vault: Vault,
  assertCurrent: () => void,
  setStage: (stage: WalletStorageRecoveryStage) => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
): Promise<string> {
  // Precedence: matchesChain(..., false) can never accept an absent floor, so short-circuit before remote fetches
  // (taking precedence over no_guardian_key, guardian_*, and rpc_*).
  if (floor.kind === 'absent') {
    setStage('account_verify');
    setCause('account_absent');
    throw new WalletStorageUnavailableError();
  }
  setStage('account_fetch');
  const data = await fetchCurrentAccountState(account, vault, assertCurrent, setCause);
  assertCurrent();
  setStage('account_verify');
  const decoded = Account.deserialize(b64ToU8(data));
  return readWasmHandle(decoded, accountState => {
    if (!matchesChain(accountState, id, floor, false)) {
      setCause('chain_mismatch');
      throw new WalletStorageUnavailableError();
    }
    return data;
  });
}

async function verifyRetainedTransfers(
  rows: ITransaction[],
  assertCurrent: () => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
): Promise<Map<string, Repo.RecoveryLanding | undefined>> {
  const pending = rows.filter(
    row =>
      row.restoredFromBackup !== true &&
      row.mayHaveSubmitted === true &&
      row.status !== ITransactionStatus.Completed &&
      row.neverCommittedAt === undefined
  );
  const verified = new Map<string, Repo.RecoveryLanding | undefined>();
  if (!pending.length) return verified;
  const node = await createNodeReads();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const row of pending) {
    assertCurrent();
    const verdict = await judgeSubmitEvidence(row, { node, accountRows: rows, nowSec, cadenceMs: observedCadenceMs() });
    const { landed } = verdict;
    if (!landed && !verdict.allDead) throw new WalletStorageUnavailableError();
    let savedOrder =
      landed && swapOpensOrderFromRead(row)
        ? await orderFromSavedRequest(row.requestBytes, { includePrivate: isPrivateSwapOrder(row) })
        : undefined;
    if (landed && savedOrder) {
      const entry = verdict.judgedEntries.find(entry => entry.attemptId === landed.attemptId);
      const noteIds = [...(entry?.outputNoteIds ?? [])];
      if (landed.proof.kind === 'note') noteIds.push(landed.proof.noteId);
      const noteId = savedOrder.orderNoteId;
      if (
        !noteId ||
        (noteIds.length ? !noteIds.some(id => sameCommitment(id, noteId)) : landed.attemptId !== row.attemptId)
      ) {
        savedOrder = undefined;
      }
    }
    assertCurrent();
    for (const entry of verdict.judgedEntries) {
      if (entry.preSubmitEnd === true || entry.refBlock === undefined) continue;
      const commitment = await node.blockCommitment(entry.refBlock);
      if (commitment !== entry.refBlockCommitment) {
        setCause(commitment === undefined ? 'rpc_error' : 'chain_mismatch');
        throw new WalletStorageUnavailableError();
      }
      assertCurrent();
    }
    if (landed) {
      row.status = ITransactionStatus.Completed;
      row.completedAt ??= nowSec;
      row.transactionId = landed.boundTransactionId ?? row.transactionId;
    } else {
      row.status = ITransactionStatus.Failed;
      row.completedAt ??= nowSec;
      row.neverCommittedAt = nowSec;
    }
    verified.set(row.id, savedOrder && landed ? { ...landed, savedOrder } : landed);
  }
  return verified;
}

export async function rebuildWalletStorage(): Promise<WalletStorageRecoveryResult> {
  return inStorageTurn('miden-wallet-storage-rebuild', async () => {
    let stage: WalletStorageRecoveryStage = 'precheck';
    let cause: WalletStorageRecoveryCause = 'unknown';
    let journalStep: WalletStorageRecoveryJournalStep = 'unknown';
    const setJournalStep = (step: WalletStorageRecoveryJournalStep) => {
      journalStep = step;
    };
    let hasRetainedJournal = false;
    let reportFailure = false;
    try {
      return await withUnlocked(async ({ vault, accounts }) => {
        const rpc = getEffectiveRpcUrl();
        const assertCurrent = () => {
          if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) {
            reportFailure = false;
            throw new WalletStorageUnavailableError();
          }
        };
        const failure = await getWalletStorageFailure();
        assertCurrent();
        if (!failure) {
          throw new WalletStorageUnavailableError();
        }
        reportFailure = true;

        stage = 'journal_read';
        const observedGeneration = await Repo.readWalletStoreGeneration();
        const retained = await vault.storageJournal.read();
        hasRetainedJournal = retained !== undefined;
        assertCurrent();

        if (!accounts.length) {
          stage = 'account_verify';
          cause = 'storage_error';
          throw new WalletStorageUnavailableError();
        }

        // MV3 service workers run normal ops offscreen, so WASM must be initialized before canonicalizing account IDs
        // or deserializing account state. The closed WALLET_STORAGE_RECOVERY_STAGES enum has no wasm_init stage yet,
        // so early getWasmOrThrow() failures intentionally report account_verify (retained) or live_store_check (no
        // journal) before stage returns to journal_read for generation selection, canonicalWalletAccountId(),
        // canRestore creation, and Repo.deserializeRecoveryTransfers().
        stage = retained ? 'account_verify' : 'live_store_check';
        await getWasmOrThrow();
        assertCurrent();

        stage = 'journal_read';
        const generation = retained?.walletStoreGeneration ?? observedGeneration ?? crypto.randomUUID();
        const expected = accounts.map(account => canonicalWalletAccountId(account.publicKey));
        const canRestore = (id: string) => expected.includes(canonicalWalletAccountId(id));
        const spendingSince = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
        const targetGeneration = {
          observed: observedGeneration,
          verified: generation,
          spendingSince
        };
        const transfers = retained ? Repo.deserializeRecoveryTransfers(retained.transfers, canRestore) : [];

        stage = 'compatibility_check';
        if (retained) {
          await Repo.checkRecoveryStoreCompatibility(
            transfers,
            retained.limits,
            canRestore,
            assertCurrent,
            targetGeneration
          );
        } else if (observedGeneration !== undefined) {
          await Repo.checkRecoveryStoreCompatibility([], [], canRestore, assertCurrent, {
            observed: observedGeneration,
            verified: observedGeneration,
            spendingSince
          });
        }

        // A warm realm can still remember an erased store name and genesis commitment.
        stage = 'store_select';
        const usesCedarStore = await chooseSdkRecoveryStore(rpc);
        const recoveryStore = { rpcUrl: rpc, usesCedarStore };
        assertCurrent();
        stage = 'client_reset';
        await resetMidenClient(recoveryStore);
        assertCurrent();
        stage = 'offscreen_reload';
        await reloadOffscreenEndpointOverrides(recoveryStore);
        assertCurrent();
        stage = 'chain_read';
        const chain = await readAccountChainStates(expected);
        assertCurrent();

        const setStage = (next: WalletStorageRecoveryStage) => {
          stage = next;
          cause = 'unknown';
        };
        const setCause = (next: WalletStorageRecoveryCause) => {
          cause = next;
        };

        const floors = expected.map(id => {
          const floor = chain.get(id);
          if (floor === undefined || floor.kind === 'unknown') {
            stage = 'account_verify';
            cause = 'rpc_error';
            throw new WalletStorageUnavailableError();
          }
          return floor;
        });

        if (!retained) {
          stage = 'live_store_check';
          const liveScan = await withInlineWasmLock(async assertHold => {
            const liveByIndex: Array<RecoveryAccount | undefined> = [];
            for (const [index, account] of accounts.entries()) {
              assertCurrent();
              const id = expected[index]!;
              const state = await midenClientProxy.getAccount(account.publicKey);
              assertHold('verifying live account recovery data');
              if (!state) {
                liveByIndex.push(undefined);
                continue;
              }
              const verified = readWasmHandle(state, liveState =>
                matchesChain(liveState, id, floors[index], true) ? u8ToB64(liveState.serialize()) : undefined
              );
              liveByIndex.push(verified === undefined ? undefined : { id, state: verified });
            }
            const { quarantinedIds, quarantinedCommitments } = await readQuarantinedNoteSets();
            const notes = await readExistingNoteFiles(
              new Set(),
              quarantinedIds,
              quarantinedCommitments,
              () => {
                assertCurrent();
                assertHold('reading live note recovery data');
              },
              setCause
            );
            return { liveByIndex, notes: notes.files };
          });
          assertCurrent();

          const resolvedAccounts: RecoveryAccount[] = [];
          const fetchedOnly: string[] = [];
          for (const [index, account] of accounts.entries()) {
            const live = liveScan.liveByIndex[index];
            if (live) {
              resolvedAccounts.push(live);
              continue;
            }
            const data = await fetchAndVerifyAccount(
              account,
              expected[index]!,
              floors[index]!,
              vault,
              assertCurrent,
              setStage,
              setCause
            );
            fetchedOnly.push(data);
            resolvedAccounts.push({ id: expected[index]!, state: data });
          }

          if (fetchedOnly.length > 0) {
            assertCurrent();
            stage = 'store_restore';
            await withInlineWasmLock(async assertHold => {
              await midenClientProxy.restoreVerifiedRecoveryStore(
                { accountStatesB64: fetchedOnly, noteFilesB64: [] },
                () => {
                  assertCurrent();
                  assertHold('restoring verified account data');
                }
              );
            });
          }
          assertCurrent();
          stage = 'compatibility_check';
          if ((await Repo.readWalletStoreGeneration()) !== observedGeneration) {
            cause = 'storage_error';
            throw new WalletStorageUnavailableError();
          }
          await Repo.writeWalletStoreGeneration(generation);
          stage = 'journal_write';
          journalStep = 'unknown';
          const savedNoteCount = await retainCapturedSnapshot(
            vault,
            generation,
            resolvedAccounts,
            liveScan.notes,
            new Set(),
            assertCurrent,
            setCause,
            setJournalStep
          );
          assertCurrent();
          journalStep = 'unknown';
          stage = 'clear_failure';
          await clearVerifiedStorageFailure(failure, assertCurrent);
          return {
            verifiedAccounts: resolvedAccounts.length,
            expectedAccounts: accounts.length,
            verifiedNotes: savedNoteCount,
            expectedNotes: savedNoteCount
          };
        }

        const states: string[] = [];
        for (const [index, account] of accounts.entries()) {
          assertCurrent();
          stage = 'account_verify';
          const id = expected[index]!;
          const floor = floors[index]!;
          const saved = retained.accounts.find(entry => entry.id === id);
          let data = saved?.state;
          if (data) {
            const decoded = Account.deserialize(b64ToU8(data));
            const matches = readWasmHandle(decoded, accountState => matchesChain(accountState, id, floor, true));
            if (!matches) data = undefined;
          }
          if (data === undefined) {
            data = await fetchAndVerifyAccount(account, id, floor, vault, assertCurrent, setStage, setCause);
          }
          states.push(data);
        }

        stage = 'transfer_verify';
        const verifiedTransfers = await verifyRetainedTransfers(transfers, assertCurrent, setCause);
        assertCurrent();
        stage = 'store_restore';
        const { verifiedNotes } = await withInlineWasmLock(async assertHold => {
          return midenClientProxy.restoreVerifiedRecoveryStore(
            { accountStatesB64: states, noteFilesB64: retained.notes },
            () => {
              assertCurrent();
              assertHold('restoring verified recovery data');
            }
          );
        });
        assertCurrent();
        stage = 'transfer_restore';
        const restored = await Repo.restoreRecoveryTransfers(transfers, retained.limits, canRestore, assertCurrent, {
          ...targetGeneration,
          verifiedTransfers
        });
        stage = 'journal_write';
        journalStep = 'unknown';
        const network = getEffectiveNetworkName();
        await vault.storageJournal.retain(
          data => {
            journalStep = 'serialize';
            const transfers = Object.fromEntries(
              restored.transfers.map(row => [row.id, Repo.serializeRecoveryTransfer(row)])
            );
            const fitted = fitRecoveryDataToBudget(
              {
                ...data,
                walletStoreGeneration: generation,
                limits: restored.limits,
                transfers
              },
              network,
              { spentSince: spendingSince }
            );
            journalStep = 'unknown';
            return fitted;
          },
          assertCurrent,
          setJournalStep
        );
        assertCurrent();
        journalStep = 'unknown';
        stage = 'clear_failure';
        await clearVerifiedStorageFailure(failure, assertCurrent);
        return {
          verifiedAccounts: states.length,
          expectedAccounts: accounts.length,
          verifiedNotes,
          expectedNotes: verifiedNotes
        };
      });
    } catch (error) {
      if (reportFailure) {
        const finalCause: WalletStorageRecoveryCause =
          cause !== 'unknown' ? cause : isWasmTrap(error) ? 'wasm_error' : 'unknown';
        const isJournalWriteStage = (value: WalletStorageRecoveryStage): boolean => value === 'journal_write';
        if (isJournalWriteStage(stage)) {
          reportWalletStorageRecoveryFailed(stage, hasRetainedJournal, finalCause, journalStep);
        } else {
          reportWalletStorageRecoveryFailed(stage, hasRetainedJournal, finalCause);
        }
      }
      throw error;
    }
  });
}
