import { Account, getWasmOrThrow, NoteFile } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount, WalletStorageRecoveryResult } from 'lib/shared/types';
import {
  reportWalletStorageRecoveryFailed,
  type WalletStorageRecoveryStage
} from 'lib/telemetry/storage-recovery-diagnostics';
import { WalletType } from 'screens/onboarding/types';

import { midenClientProxy, reloadOffscreenEndpointOverrides, runsWasmInThisRealm } from './miden-client-proxy';
import type { RecoveryAccount, RecoveryData } from './storage-journal';
import { withUnlocked, store } from './store';
import type { Vault } from './vault';
import { ITransactionStatus, type ITransaction } from '../db/types';
import { inStorageTurn } from '../front/storage';
import { resolveGuardianEndpoint } from '../guardian/account';
import { registerGuardianOrigin } from '../guardian/native-http';
import { readAccountChainStates, type AccountChainState } from '../guardian/recovery-verification';
import { WalletSigner } from '../guardian/signer';
import { getQuarantinedNoteCommitments, getQuarantinedNoteIds } from '../note-quarantine';
import * as Repo from '../repo';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, resetMidenClient, withWasmClientLock } from '../sdk/miden-client';
import { ID_ONLY_NOTE_TYPE } from '../sdk/storage-recovery-ops';
import { chooseSdkRecoveryStore } from '../sdk/store-name';
import { readWasmHandle } from '../sdk/wasm-handle';
import { MAX_WINDOW_SECONDS } from '../spending-limits/policy';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable,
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
  retained: ReadonlySet<string | undefined>,
  quarantinedIds: ReadonlySet<string>,
  quarantinedCommitments: ReadonlySet<string>,
  assertCurrent: () => void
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
        limit: 64,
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
    if (after !== undefined && page.nextCursor <= after) throw new WalletStorageUnavailableError();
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
      if (id !== undefined) confirmed.add(id);
    }
  }
  return confirmed;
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

export async function retainWalletTransfer(id: string): Promise<void> {
  return withUnlocked(async ({ vault }) => {
    const rpc = getEffectiveRpcUrl();
    const assertCurrent = () => {
      if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
    };
    await vault.storageJournal.retain(async data => {
      const [row, limits] = await Promise.all([Repo.transactions.get(id), Repo.spendingLimits.toArray()]);
      if (!row || row.mayHaveSubmitted !== true) throw new WalletStorageUnavailableError();
      return { ...data, limits, transfers: { ...data.transfers, [id]: Repo.serializeRecoveryTransfer(row) } };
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
  requireGenerationMatch: boolean
): Promise<number> {
  const accountIds = new Set(capturedAccounts.map(entry => entry.id));
  const spentSince = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
  let savedNoteCount = 0;
  await vault.storageJournal.retain(async (previous: RecoveryData) => {
    if (
      requireGenerationMatch &&
      previous.walletStoreGeneration &&
      previous.walletStoreGeneration !== walletStoreGeneration
    ) {
      throw new WalletStorageUnavailableError();
    }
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
        transaction.restoredFromBackup !== true &&
        transaction.mayHaveSubmitted === true &&
        transaction.status !== ITransactionStatus.Completed &&
        transaction.neverCommittedAt === undefined
      );
    });
    const notes = mergeRecoveredNotes(previous.notes, capturedNotes, confirmedConsumed);
    savedNoteCount = notes.length;
    return {
      ...previous,
      walletStoreGeneration,
      limits,
      accounts: capturedAccounts,
      notes,
      transfers: { ...Object.fromEntries(unresolved), ...recentById }
    };
  }, assertCurrent);
  return savedNoteCount;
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
    await markWalletStorageUnavailable('generation_mismatch');
    return;
  }
  const states = await withInlineWasmLock(async assertHold => {
    const entries: RecoveryAccount[] = [];
    for (const account of accounts) {
      assertCurrent();
      const state = await midenClientProxy.getAccount(account.publicKey);
      assertHold('reading account recovery data');
      if (!state) return undefined;
      try {
        entries.push({ id: canonicalWalletAccountId(account.publicKey), state: u8ToB64(state.serialize()) });
      } finally {
        state.free();
      }
    }
    const [rawQuarantinedIds, quarantinedCommitments] = await Promise.all([
      getQuarantinedNoteIds(),
      getQuarantinedNoteCommitments()
    ]);
    const quarantinedIds = new Set([...rawQuarantinedIds].map(id => id.toLowerCase()));
    const retainedNotes = new Set(retained?.notes.map(recoveryNoteIdentity));
    const notes = await readExistingNoteFiles(retainedNotes, quarantinedIds, quarantinedCommitments, () => {
      assertCurrent();
      assertHold('reading note recovery data');
    });
    return { accounts: entries, notes };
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
  if (states.notes.files.length > 0 || (retained?.notes.length ?? 0) > 0) await getWasmOrThrow();
  await retainCapturedSnapshot(
    vault,
    walletStoreGeneration,
    states.accounts,
    states.notes.files,
    confirmedConsumed,
    assertCurrent,
    true
  );
}

function matchesChain(state: Account, accountId: string, chain: AccountChainState | undefined, locallySaved: boolean) {
  if (state.id().toString() !== accountId) return false;
  if (chain?.kind === 'deployed') return sameCommitment(chain.commitment, state.to_commitment().toHex());
  return locallySaved && chain?.kind === 'absent' && state.isNew();
}

async function fetchCurrentAccountState(account: WalletAccount, vault: Vault, assertCurrent: () => void) {
  if (account.type === WalletType.OnChain && account.isPublic) {
    return withInlineWasmLock(async assertHold => {
      assertCurrent();
      assertHold('reading public account recovery data');
      const stateB64 = await midenClientProxy.importPublicAccountBytes(
        canonicalWalletAccountId(account.publicKey),
        () => {
          assertCurrent();
          assertHold('reading public account recovery data');
        }
      );
      assertCurrent();
      assertHold('reading public account recovery data');
      return stateB64;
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
  return inStorageTurn('miden-wallet-storage-rebuild', async () => {
    let stage: WalletStorageRecoveryStage = 'precheck';
    let hasRetainedJournal = false;
    try {
      return await withUnlocked(async ({ vault, accounts }) => {
        const rpc = getEffectiveRpcUrl();
        const assertCurrent = () => {
          if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) {
            throw new WalletStorageUnavailableError();
          }
        };
        const failure = await getWalletStorageFailure();
        assertCurrent();
        if (!failure) throw new WalletStorageUnavailableError();

        stage = 'journal_read';
        const observedGeneration = await Repo.readWalletStoreGeneration();
        const retained = await vault.storageJournal.read();
        hasRetainedJournal = retained !== undefined;
        assertCurrent();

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
        if (!accounts.length) {
          stage = 'account_verify';
          throw new WalletStorageUnavailableError();
        }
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

        if (!retained) {
          for (const id of expected) {
            const floor = chain.get(id);
            if (floor === undefined || floor.kind === 'unknown') {
              stage = 'account_verify';
              throw new WalletStorageUnavailableError();
            }
          }

          stage = 'live_store_check';
          const liveSnapshot = await withInlineWasmLock(async assertHold => {
            const liveAccounts: RecoveryAccount[] = [];
            for (const [index, account] of accounts.entries()) {
              assertCurrent();
              const id = expected[index]!;
              const floor = chain.get(id);
              const state = await midenClientProxy.getAccount(account.publicKey);
              assertHold('verifying live account recovery data');
              if (!state) return undefined;
              try {
                if (!matchesChain(state, id, floor, true)) return undefined;
                liveAccounts.push({ id, state: u8ToB64(state.serialize()) });
              } finally {
                state.free();
              }
            }
            const [rawQuarantinedIds, quarantinedCommitments] = await Promise.all([
              getQuarantinedNoteIds(),
              getQuarantinedNoteCommitments()
            ]);
            const quarantinedIds = new Set([...rawQuarantinedIds].map(id => id.toLowerCase()));
            const notes = await readExistingNoteFiles(new Set(), quarantinedIds, quarantinedCommitments, () => {
              assertCurrent();
              assertHold('reading live note recovery data');
            });
            return { accounts: liveAccounts, notes: notes.files };
          });
          assertCurrent();

          if (liveSnapshot) {
            stage = 'transfer_restore';
            if ((await Repo.readWalletStoreGeneration()) !== observedGeneration) {
              throw new WalletStorageUnavailableError();
            }
            await Repo.writeWalletStoreGeneration(generation);
            stage = 'journal_write';
            if (liveSnapshot.notes.length > 0) await getWasmOrThrow();
            const savedNoteCount = await retainCapturedSnapshot(
              vault,
              generation,
              liveSnapshot.accounts,
              liveSnapshot.notes,
              new Set(),
              assertCurrent,
              true
            );
            assertCurrent();
            stage = 'clear_failure';
            await clearVerifiedStorageFailure(failure, assertCurrent);
            return {
              verifiedAccounts: liveSnapshot.accounts.length,
              expectedAccounts: accounts.length,
              verifiedNotes: savedNoteCount,
              expectedNotes: savedNoteCount
            };
          }

          const fetchedStates: RecoveryAccount[] = [];
          for (const [index, account] of accounts.entries()) {
            assertCurrent();
            const id = expected[index]!;
            const floor = chain.get(id);
            stage = 'account_fetch';
            const data = await fetchCurrentAccountState(account, vault, assertCurrent);
            stage = 'account_verify';
            const decoded = Account.deserialize(b64ToU8(data));
            try {
              if (!matchesChain(decoded, id, floor, false)) throw new WalletStorageUnavailableError();
            } finally {
              decoded.free();
            }
            fetchedStates.push({ id, state: data });
          }

          stage = 'store_restore';
          await withInlineWasmLock(async assertHold => {
            await midenClientProxy.restoreVerifiedRecoveryStore(
              { accountStatesB64: fetchedStates.map(entry => entry.state), noteFilesB64: [] },
              () => {
                assertCurrent();
                assertHold('restoring verified account data');
              }
            );
          });
          assertCurrent();
          stage = 'transfer_restore';
          if ((await Repo.readWalletStoreGeneration()) !== observedGeneration) {
            throw new WalletStorageUnavailableError();
          }
          await Repo.writeWalletStoreGeneration(generation);
          stage = 'journal_write';
          await retainCapturedSnapshot(vault, generation, fetchedStates, [], new Set(), assertCurrent, true);
          assertCurrent();
          stage = 'clear_failure';
          await clearVerifiedStorageFailure(failure, assertCurrent);
          return {
            verifiedAccounts: fetchedStates.length,
            expectedAccounts: accounts.length,
            verifiedNotes: 0,
            expectedNotes: 0
          };
        }

        const states: string[] = [];
        for (const [index, account] of accounts.entries()) {
          assertCurrent();
          stage = 'account_verify';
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
          if (data === undefined) {
            stage = 'account_fetch';
            data = await fetchCurrentAccountState(account, vault, assertCurrent);
            stage = 'account_verify';
            const decoded = Account.deserialize(b64ToU8(data));
            try {
              if (!matchesChain(decoded, id, floor, false)) throw new WalletStorageUnavailableError();
            } finally {
              decoded.free();
            }
          }
          states.push(data);
        }

        stage = 'transfer_verify';
        const verifiedTransfers = await verifyRetainedTransfers(transfers, assertCurrent);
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
      reportWalletStorageRecoveryFailed(stage, hasRetainedJournal);
      throw error;
    }
  });
}
