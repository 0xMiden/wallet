import { Account, getWasmOrThrow, NoteFile, type InputNoteRecord, type MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount, WalletStorageRecoveryResult } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { midenClientProxy, reloadOffscreenEndpointOverrides } from './miden-client-proxy';
import { withUnlocked, store } from './store';
import type { Vault } from './vault';
import { ITransactionStatus, type ITransaction, type SubmitEvidenceFields } from '../db/types';
import { inStorageTurn } from '../front/storage';
import { resolveGuardianEndpoint } from '../guardian/account';
import { registerGuardianOrigin } from '../guardian/native-http';
import { readAccountChainStates, type AccountChainState } from '../guardian/recovery-verification';
import { WalletSigner } from '../guardian/signer';
import { getQuarantinedNoteCommitments, getQuarantinedNoteIds } from '../note-quarantine';
import * as Repo from '../repo';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, getMidenClient, resetMidenClient, withWasmClientLock } from '../sdk/miden-client';
import { chooseSdkRecoveryStore } from '../sdk/store-name';
import { isWasmTrap, readWasmHandle } from '../sdk/wasm-handle';
import { MAX_WINDOW_SECONDS } from '../spending-limits/policy';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable,
  WalletStorageUnavailableError
} from '../storage-health';
import { orderFromSavedRequest, swapOpensOrderFromRead } from '../transaction/pinned-replay-check';
import { judgeSubmitEvidence } from '../transaction/reconcile-judge';
import { createNodeReads, observedCadenceMs, RPC_READ_TIMEOUT_MS } from '../transaction/reconcile-reads';
import { upsertEvidenceEntry } from '../transaction/verdict-rules';

type SdkTextHandle = string | { toHex(): string; free(): void };
type RecoveryNote = InputNoteRecord & {
  detailsCommitment(): SdkTextHandle;
  recoveryNoteFile(): NoteFile | undefined;
};
type RecoveryNotes = MidenClient['notes'] & {
  listPage?: (query: { after?: string; limit: number }) => Promise<RecoveryNote[]>;
};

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

const ID_ONLY_NOTE_TYPE = 'NoteId';
const PROOF_NOTE_TYPE = 'NoteWithProof';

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
    return {
      identity: commitment ?? parsed.noteId()?.toString(),
      idOnly: false,
      proof: noteType === PROOF_NOTE_TYPE
    };
  });
}

function recoveryNoteIdentity(bytes: string): string | undefined {
  return parseRecoveryNote(bytes).identity;
}

async function readExistingNoteFiles(
  client: MidenClient,
  retained: ReadonlySet<string | undefined>,
  quarantinedIds: ReadonlySet<string>,
  quarantinedCommitments: ReadonlySet<string>,
  assertCurrent: () => void
): Promise<{ files: string[]; consumed: Map<string, string> }> {
  const notes: RecoveryNotes = client.notes;
  const files: string[] = [];
  const consumed = new Map<string, string>();
  if (!notes.listPage) return { files, consumed };
  let after: string | undefined;
  for (;;) {
    assertCurrent();
    const records = await notes.listPage({ after, limit: 64 });
    try {
      for (const record of records) {
        assertCurrent();
        const key = readDetailsCommitment(record);
        if (record.isConsumed()) {
          const nullifier = retained.has(key) ? record.nullifier() : undefined;
          if (nullifier) consumed.set(key, nullifier);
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
      if (records.length < 64) return { files, consumed };
      const next = readDetailsCommitment(records.at(-1)!);
      if (after !== undefined && next <= after) throw new WalletStorageUnavailableError();
      after = next;
    } finally {
      records.forEach(record => record.free());
    }
  }
}

async function confirmConsumedNotes(candidates: ReadonlyMap<string, string>): Promise<Set<string>> {
  if (!candidates.size) return new Set();
  const node = await createNodeReads();
  const confirmed = await Promise.all(
    [...candidates].slice(0, 8).map(async ([identity, nullifier]) => {
      const spentAt = await node.nullifierHeight(nullifier, 0, RPC_READ_TIMEOUT_MS);
      return typeof spentAt === 'number' ? identity : undefined;
    })
  );
  return new Set(confirmed.filter((id): id is string => id !== undefined));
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
    await vault.storageJournal.retain(
      data => ({ ...data, notes: [...new Set([...data.notes, ...durableNotes])] }),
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

export async function retainWalletTransfer(
  id: string,
  recoveryOnly?: { attemptId: string; evidence?: SubmitEvidenceFields }
): Promise<void> {
  return withUnlocked(async ({ vault }) => {
    const rpc = getEffectiveRpcUrl();
    const assertCurrent = () => {
      if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
    };
    await vault.storageJournal.retain(async data => {
      const [row, limits] = await Promise.all([Repo.transactions.get(id), Repo.spendingLimits.toArray()]);
      if (!row || (recoveryOnly && row.attemptId !== recoveryOnly.attemptId)) throw new WalletStorageUnavailableError();
      const prior = journaledTransfer(data.transfers[id]);
      const retained = recoveryOnly
        ? {
            ...row,
            mayHaveSubmitted: true,
            submitEvidence: upsertEvidenceEntry(
              prior?.submitEvidence ?? row.submitEvidence,
              recoveryOnly.attemptId,
              { source: 'stage', evidence: recoveryOnly.evidence },
              Math.floor(Date.now() / 1000)
            )
          }
        : row;
      if (retained.mayHaveSubmitted !== true) throw new WalletStorageUnavailableError();
      return { ...data, limits, transfers: { ...data.transfers, [id]: Repo.serializeRecoveryTransfer(retained) } };
    }, assertCurrent);
  });
}

export async function retainSpendingLimits(): Promise<void> {
  await withUnlocked(async ({ vault }) => {
    const rpc = getEffectiveRpcUrl();
    await vault.storageJournal.retain(
      async data => ({ ...data, limits: await Repo.spendingLimits.toArray() }),
      () => {
        if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
      }
    );
  });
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
    await markWalletStorageUnavailable();
    return;
  }
  const states = await withWasmClientLock(async hold => {
    const entries = [];
    for (const account of accounts) {
      assertCurrent();
      const state = await midenClientProxy.getAccount(account.publicKey);
      assertWasmHoldCurrent(hold, 'reading account recovery data');
      if (!state) return undefined;
      try {
        entries.push({ id: canonicalWalletAccountId(account.publicKey), state: u8ToB64(state.serialize()) });
      } finally {
        state.free();
      }
    }
    const { client } = await getMidenClient();
    const [rawQuarantinedIds, quarantinedCommitments] = await Promise.all([
      getQuarantinedNoteIds(),
      getQuarantinedNoteCommitments()
    ]);
    const quarantinedIds = new Set([...rawQuarantinedIds].map(id => id.toLowerCase()));
    const retainedNotes = new Set(retained?.notes.map(recoveryNoteIdentity));
    const notes = await readExistingNoteFiles(client, retainedNotes, quarantinedIds, quarantinedCommitments, () => {
      assertCurrent();
      assertWasmHoldCurrent(hold, 'reading note recovery data');
    });
    return { accounts: entries, notes };
  });
  assertCurrent();
  if (!states) {
    await markWalletStorageUnavailable();
    return;
  }
  const confirmedConsumed = await confirmConsumedNotes(states.notes.consumed);
  assertCurrent();
  const walletStoreGeneration = storedGeneration ?? crypto.randomUUID();
  await Repo.writeWalletStoreGeneration(walletStoreGeneration);
  const accountIds = new Set(states.accounts.map(entry => entry.id));
  const spentSince = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
  await vault.storageJournal.retain(async previous => {
    const [recent, spending, limits] = await Promise.all([
      Repo.transactions.orderBy('initiatedAt').reverse().limit(64).toArray(),
      Repo.transactions
        .where('initiatedAt')
        .aboveOrEqual(spentSince)
        .filter(row => row.spentUsd !== undefined && accountIds.has(canonicalWalletAccountId(row.accountId)))
        .toArray(),
      Repo.spendingLimits.toArray()
    ]);
    const recentById = Object.fromEntries(
      [...recent, ...spending]
        .filter(row => accountIds.has(canonicalWalletAccountId(row.accountId)))
        .map(row => [row.id, serializeCapturedTransfer(previous.transfers[row.id], row)])
    );
    const unresolved = Object.entries(previous.transfers).filter(([, value]) => {
      const transaction = JSON.parse(value);
      return (
        accountIds.has(canonicalWalletAccountId(transaction.accountId)) &&
        transaction.mayHaveSubmitted === true &&
        transaction.status !== ITransactionStatus.Completed
      );
    });
    const notes = new Map<string, { bytes: string; proof: boolean }>();
    for (const bytes of [...previous.notes, ...states.notes.files]) {
      const parsed = parseRecoveryNote(bytes);
      if (parsed.idOnly) continue;
      if (parsed.identity && confirmedConsumed.has(parsed.identity)) continue;
      const key = parsed.identity ?? bytes;
      const current = notes.get(key);
      if (current?.proof && !parsed.proof) continue;
      notes.set(key, { bytes, proof: parsed.proof });
    }
    return {
      ...previous,
      walletStoreGeneration,
      limits,
      accounts: states.accounts,
      notes: [...notes.values()].map(note => note.bytes),
      transfers: { ...Object.fromEntries(unresolved), ...recentById }
    };
  }, assertCurrent);
}

function matchesChain(state: Account, accountId: string, chain: AccountChainState | undefined, locallySaved: boolean) {
  if (state.id().toString() !== accountId) return false;
  if (chain?.kind === 'deployed') return sameCommitment(chain.commitment, state.to_commitment().toHex());
  return locallySaved && chain?.kind === 'absent' && state.isNew();
}

async function fetchCurrentAccountState(account: WalletAccount, vault: Vault, assertCurrent: () => void) {
  if (account.type === WalletType.OnChain && account.isPublic) {
    return withWasmClientLock(async hold => {
      const { client } = await getMidenClient();
      assertCurrent();
      assertWasmHoldCurrent(hold, 'reading public account recovery data');
      const state = await client.accounts.import(canonicalWalletAccountId(account.publicKey));
      try {
        assertCurrent();
        assertWasmHoldCurrent(hold, 'reading public account recovery data');
        return u8ToB64(state.serialize());
      } finally {
        state.free();
      }
    });
  }
  const key = account.coldPublicKey ?? account.hotPublicKey;
  if (!key) throw new WalletStorageUnavailableError();
  const endpoint = resolveGuardianEndpoint(account);
  registerGuardianOrigin(endpoint);
  const guardian = new GuardianHttpClient(endpoint);
  const commitment = await commitmentFromPublicKeyHex(key);
  guardian.setSigner(
    new WalletSigner(key, commitment, (pubkey, word) => {
      assertCurrent();
      return vault.signWord(pubkey, word);
    })
  );
  const response = await guardian.getState(canonicalWalletAccountId(account.publicKey));
  assertCurrent();
  return response.stateJson.data;
}

async function verifyRetainedTransfers(
  rows: ITransaction[],
  assertCurrent: () => void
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
    let savedOrder = landed && swapOpensOrderFromRead(row) ? await orderFromSavedRequest(row.requestBytes) : undefined;
    if (landed && savedOrder) {
      const entry = verdict.judgedEntries.find(entry => entry.attemptId === landed.attemptId);
      const noteIds = [...(entry?.outputNoteIds ?? [])];
      if (landed.proof.kind === 'note') noteIds.push(landed.proof.noteId);
      const noteId = savedOrder.orderNoteId;
      if (noteIds.length && (!noteId || !noteIds.some(id => sameCommitment(id, noteId)))) savedOrder = undefined;
    }
    assertCurrent();
    for (const entry of verdict.judgedEntries) {
      if (entry.preSubmitEnd === true || entry.refBlock === undefined) continue;
      if ((await node.blockCommitment(entry.refBlock)) !== entry.refBlockCommitment) {
        throw new WalletStorageUnavailableError();
      }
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
  return inStorageTurn('miden-wallet-storage-rebuild', () =>
    withUnlocked(async ({ vault, accounts }) => {
      const rpc = getEffectiveRpcUrl();
      const assertCurrent = () => {
        if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
      };
      const failure = await getWalletStorageFailure();
      assertCurrent();
      if (!failure) throw new WalletStorageUnavailableError();
      const observedGeneration = await Repo.readWalletStoreGeneration();
      const retained = await vault.storageJournal.read();
      if (!retained) throw new WalletStorageUnavailableError();
      const generation = retained.walletStoreGeneration ?? observedGeneration ?? crypto.randomUUID();
      const expected = accounts.map(account => canonicalWalletAccountId(account.publicKey));
      const canRestore = (id: string) => expected.includes(canonicalWalletAccountId(id));
      const targetGeneration = {
        observed: observedGeneration,
        verified: generation,
        spendingSince: Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS
      };
      const transfers = Repo.deserializeRecoveryTransfers(retained.transfers, canRestore);
      await Repo.checkRecoveryStoreCompatibility(
        transfers,
        retained.limits,
        canRestore,
        assertCurrent,
        targetGeneration
      );
      // A warm realm can still remember an erased store name and genesis commitment.
      const usesCedarStore = await chooseSdkRecoveryStore(rpc);
      const recoveryStore = { rpcUrl: rpc, usesCedarStore };
      assertCurrent();
      await resetMidenClient(recoveryStore);
      assertCurrent();
      await reloadOffscreenEndpointOverrides(recoveryStore);
      assertCurrent();
      const chain = await readAccountChainStates(expected);
      const states: string[] = [];
      for (const [index, account] of accounts.entries()) {
        assertCurrent();
        const id = expected[index]!;
        const saved = retained.accounts.find(entry => entry.id === id);
        const floor = chain.get(id);
        if (floor === undefined || floor.kind === 'unknown') throw new WalletStorageUnavailableError();
        let data = saved?.state;
        if (data) {
          const decoded = Account.deserialize(b64ToU8(data));
          try {
            if (!matchesChain(decoded, id, floor, true)) data = undefined;
          } finally {
            decoded.free();
          }
        }
        states.push(data ?? (await fetchCurrentAccountState(account, vault, assertCurrent)));
        const decoded = Account.deserialize(b64ToU8(states[index]!));
        try {
          if (!matchesChain(decoded, id, floor, data !== undefined)) throw new WalletStorageUnavailableError();
        } finally {
          decoded.free();
        }
      }

      const verifiedTransfers = await verifyRetainedTransfers(transfers, assertCurrent);
      let verifiedNotes = 0;
      await withWasmClientLock(async hold => {
        const { client } = await getMidenClient();
        for (const bytes of states) {
          assertCurrent();
          assertWasmHoldCurrent(hold, 'restoring verified account data');
          const state = Account.deserialize(b64ToU8(bytes));
          await client.accounts.insert({ account: state, overwrite: true });
        }
        for (const bytes of retained.notes) {
          assertCurrent();
          assertWasmHoldCurrent(hold, 'restoring retained note data');
          const file = NoteFile.deserialize(b64ToU8(bytes));
          let imported: string;
          let noteId: string | undefined;
          try {
            if (file.noteType() === ID_ONLY_NOTE_TYPE) continue;
            noteId = file.noteId()?.toString();
            imported = await client.notes.import(file);
          } catch (error) {
            if (isWasmTrap(error)) throw error;
            throw error;
          } finally {
            try {
              file.free();
            } catch (cleanupError) {
              if (isWasmTrap(cleanupError)) throw cleanupError;
            }
          }
          const query = noteId ? { ids: [noteId] } : { detailsCommitments: [imported] };
          const records = await client.notes.list(query as Parameters<MidenClient['notes']['list']>[0]);
          records.forEach(record => record.free());
          if (!records.length) throw new WalletStorageUnavailableError();
          verifiedNotes++;
        }
        assertCurrent();
        for (const bytes of states) {
          assertWasmHoldCurrent(hold, 'verifying restored account data');
          const desired = Account.deserialize(b64ToU8(bytes));
          const actual = await client.accounts.get(desired.id());
          try {
            if (!actual || !sameCommitment(actual.to_commitment().toHex(), desired.to_commitment().toHex())) {
              throw new WalletStorageUnavailableError();
            }
          } finally {
            desired.free();
            actual?.free();
          }
        }
      });
      assertCurrent();
      const restored = await Repo.restoreRecoveryTransfers(transfers, retained.limits, canRestore, assertCurrent, {
        ...targetGeneration,
        verifiedTransfers
      });
      await vault.storageJournal.retain(
        data => ({
          ...data,
          walletStoreGeneration: generation,
          limits: restored.limits,
          transfers: Object.fromEntries(restored.transfers.map(row => [row.id, Repo.serializeRecoveryTransfer(row)]))
        }),
        assertCurrent
      );
      assertCurrent();
      await clearVerifiedStorageFailure(failure);
      return {
        verifiedAccounts: states.length,
        expectedAccounts: accounts.length,
        verifiedNotes,
        expectedNotes: verifiedNotes
      };
    })
  );
}
