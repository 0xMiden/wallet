import { Suspense } from 'react';

import { Address, MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { act, renderHook, waitFor } from '@testing-library/react';
import Dexie, { DBCore, DBCoreCursor, DBCoreMutateResponse, DBCoreTable, Middleware } from 'dexie';
import { IDBDatabase, IDBObjectStore } from 'fake-indexeddb';

import { deriveSwapReceipt } from 'app/templates/history/swapReceipt';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';
import { ExtensionStorage } from 'lib/platform/storage-adapter';
import { u8ToB64 } from 'lib/shared/helpers';
import { onStorageCleared } from 'lib/storage-cleared';
import {
  annotateCrash,
  snapshotCrashDiagnostics,
  StorageOperation,
  StorageOwner
} from 'lib/telemetry/crash-diagnostics';
import * as storageRecoveryDiagnostics from 'lib/telemetry/storage-recovery-diagnostics';

import { badgesFromHistory } from '../badges/backfill';
import { BADGE_EVIDENCE_TYPES } from '../badges/evidence';
import * as rewardsStore from '../rewards/store';
import { REWARDS_ARCHIVES_STORAGE_KEY, REWARDS_STATE_STORAGE_KEY } from '../rewards/types';
import { compareAccountIds } from './activity/utils';
import { BridgedSendTransaction, ISwapExtraInputs, ITransaction, ITransactionStatus } from './db/types';
import { withWalletRecoveryLifetime } from './guardian/history-storage';
import {
  BADGE_EVIDENCE_ROW_TYPES,
  checkRecoveryStoreCompatibility,
  CLAIM_PACKETS_V4_STORE,
  createSchemaFor,
  db,
  deserializeRecoveryTransfers,
  exportDb,
  hasActiveNoteDelivery,
  hasSentToRecipient,
  importDb,
  needsRetainedRequestBytes,
  prepareRecipientHistory,
  readRewardsEvidence,
  readWalletStoreGeneration,
  replaceTransactionHistory,
  restoreRecoveryTransfers,
  serializeRecoveryTransfer,
  spendingLimits,
  transactions,
  Table,
  TRANSACTIONS_V17_STORE,
  TRANSACTIONS_V2_STORE,
  TRANSACTIONS_V3_2_STORE,
  SPENDING_LIMITS_V17_STORE,
  SPENDING_LIMITS_V19_STORE,
  writeWalletStoreGeneration
} from './repo';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  onWalletStorageChanged,
  WalletStorageUnavailableError
} from './storage-health';
import { isOpenRecoveredOrder, isRecoveredReturnOrder, recoveredSwapOrderRef } from './swap/recovered-order';
import { PROOF_FRESHNESS_UNKNOWN_ERROR, STALE_PROOF_ERROR } from './transaction/constants';
import { getCompletedTransactionsPage } from './transaction/get';
import { setTransactionStage } from './transaction/helper';
import { isRequeueableTransaction } from './transaction/retry';
import { NoteTypeEnum } from './types';

jest.mock('lib/telemetry/storage-recovery-diagnostics', () => {
  const actual = jest.requireActual('lib/telemetry/storage-recovery-diagnostics');
  return {
    ...actual,
    reportWalletStorageUnavailable: jest.fn(actual.reportWalletStorageUnavailable)
  };
});

it('rereads Rewards evidence after a peer recreates the database with the same revision', async () => {
  await db.delete();
  await db.open();
  const row: ITransaction = {
    id: 'before-recreate',
    accountId: 'account',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: 1_720_000_000,
    displayIcon: 'SEND'
  };
  const read = () => transactions.toCollection().primaryKeys();
  await transactions.put(row);
  const before = await readRewardsEvidence(Table.Transactions, undefined, read);
  expect(before.value).toEqual([row.id]);

  const peer = createSchemaFor(db.name);
  try {
    await peer.delete();
    await peer.open();
    await peer.table(Table.Transactions).put({ ...row, id: 'after-recreate' });

    const after = await readRewardsEvidence(Table.Transactions, before, read);
    expect(after.revision).toBe(before.revision);
    expect(after.value).toEqual(['after-recreate']);
  } finally {
    peer.close();
    if (!db.isOpen()) await db.open();
  }
});

it('keeps the Rewards evidence snapshot across transaction stage stamps', async () => {
  const id = 'rewards-stage-stamps';
  await transactions.add({
    id,
    accountId: 'account',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: 1_720_000_000,
    displayIcon: 'SEND',
    badgeNetwork: 'mainnet',
    amount: 1n
  });

  const read = jest.fn(async () => (await transactions.get(id))?.amount);
  const before = await readRewardsEvidence(Table.Transactions, undefined, read);
  expect(before.value).toBe(1n);

  await setTransactionStage(id, 'proving');
  await setTransactionStage(id, 'submitting', { timingOnly: true });
  expect(await transactions.get(id)).toMatchObject({
    stage: 'proving',
    stageTimestamps: { proving: expect.any(Number), submitting: expect.any(Number) }
  });

  const afterStamps = await readRewardsEvidence(Table.Transactions, before, read);
  expect(afterStamps.revision).toBe(before.revision);
  expect(afterStamps === before).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);

  await transactions.update(id, { stage: 'confirming', amount: 2n });
  const afterEvidenceChange = await readRewardsEvidence(Table.Transactions, afterStamps, read);
  expect(afterEvidenceChange.revision).not.toBe(afterStamps.revision);
  expect(afterEvidenceChange.value).toBe(2n);
  expect(read).toHaveBeenCalledTimes(2);

  const updateAmount = () => ({ amount: 3n });
  transactions.hook('updating', updateAmount);
  try {
    await setTransactionStage(id, 'executing');
    const afterHook = await readRewardsEvidence(Table.Transactions, afterEvidenceChange, read);
    expect(afterHook.revision).not.toBe(afterEvidenceChange.revision);
    expect(afterHook.value).toBe(3n);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    transactions.hook.updating.unsubscribe(updateAmount);
  }
});

describe('miden repo export/import', () => {
  beforeEach(async () => {
    await transactions.clear();
  });

  it('exports transactions with serializable fields and imports them back', async () => {
    await transactions.bulkAdd([
      {
        id: '1',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        transactionId: 'tx1',
        initiatedAt: Math.floor(Date.now() / 1000),
        completedAt: Math.floor(Date.now() / 1000),
        amount: BigInt(42),
        requestBytes: new Uint8Array([1, 2, 3]),
        displayIcon: 'SEND'
      }
    ]);

    const dump = await exportDb();
    const parsed = JSON.parse(dump);
    expect(parsed[Table.Transactions][0].amount).toBe('42');
    expect(parsed[Table.Transactions][0].requestBytes).toEqual([1, 2, 3]);

    await importDb(dump);

    const imported = await transactions.toArray();
    expect(imported).toHaveLength(1);
    expect(imported[0]!.amount).toBe(BigInt(42));
    expect(imported[0]!.requestBytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('round-trips extraInputs.orderNoteBytes as a Uint8Array across exportDb and importDb', async () => {
    await transactions.bulkPut([
      {
        id: 'swap-priv',
        type: 'swap',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: Math.floor(Date.now() / 1000),
        displayIcon: 'SWAP',
        extraInputs: { orderNoteBytes: new Uint8Array([10, 20, 30]) }
      }
    ]);

    const dump = await exportDb();
    await importDb(dump);

    const imported = await transactions.get('swap-priv');
    expect(imported?.extraInputs?.orderNoteBytes).toBeInstanceOf(Uint8Array);
    expect(imported?.extraInputs?.orderNoteBytes).toEqual(new Uint8Array([10, 20, 30]));
  });

  // Field-by-field assertions only prove the fields somebody thought to name.
  // The walker's job is to preserve the WHOLE row, so this asserts identity —
  // it fails if any future change drops or reshapes a field nobody listed here.
  it('restores a maximal row identical to the one exported', async () => {
    const original = {
      id: 'max-1',
      type: 'swap' as const,
      status: ITransactionStatus.Completed,
      accountId: 'acc1',
      secondaryAccountId: 'acc2',
      transactionId: 'tx-max',
      initiatedAt: 11,
      completedAt: 22,
      amount: BigInt('123456789012345678901234567890'),
      faucetId: 'faucet-a',
      noteId: 'note-1',
      noteIds: ['note-1', 'note-2'],
      outputNoteIds: ['out-1'],
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SWAP' as const,
      displayMessage: 'a message',
      errorMessage: '',
      requestBytes: new Uint8Array([0, 255, 7]),
      assetTotals: [{ faucetId: 'faucet-b', amount: BigInt(0) }],
      extraInputs: {
        requestedFaucetId: 'faucet-c',
        requestedAmount: BigInt(-5),
        orderId: BigInt(99),
        nested: { deep: [BigInt(1), 'two', 3, true, null] }
      }
    };
    await transactions.bulkAdd([original]);

    await importDb(await exportDb());

    const [restored] = await transactions.toArray();
    // Import drops local badge provenance. This swap names no mainnet network, so it stores no revision.
    expect(restored).toEqual({ ...original, restoredFromBackup: true });
  });

  // A row carries BigInt in more places than the top-level `amount`: `assetTotals`
  // on a batch claim, `extraInputs.requestedAmount` on a swap. Hand-listing the
  // fields to convert meant any of those threw "Do not know how to serialize a
  // BigInt" out of `exportDb`, which the export screen reports as success while
  // writing no file — so the round trip is asserted over the nested ones too.
  it('round-trips BigInt nested in assetTotals and extraInputs', async () => {
    await transactions.bulkAdd([
      {
        id: 'consume-1',
        type: 'consume',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 1,
        amount: BigInt(20),
        faucetId: 'faucet-a',
        assetTotals: [
          { faucetId: 'faucet-a', amount: BigInt(20) },
          { faucetId: 'faucet-b', amount: BigInt(10) }
        ],
        displayIcon: 'RECEIVE'
      },
      {
        id: 'swap-1',
        type: 'swap',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 2,
        amount: BigInt(5),
        extraInputs: { requestedFaucetId: 'faucet-b', requestedAmount: BigInt(7), orderId: BigInt(9) },
        displayIcon: 'SEND'
      }
    ]);

    const dump = await exportDb();
    await importDb(dump);

    const imported = await transactions.toArray();
    const consume = imported.find(tx => tx.id === 'consume-1');
    expect(consume?.assetTotals).toEqual([
      { faucetId: 'faucet-a', amount: BigInt(20) },
      { faucetId: 'faucet-b', amount: BigInt(10) }
    ]);
    expect(consume?.amount).toBe(BigInt(20));

    const swap = imported.find(tx => tx.id === 'swap-1');
    expect(swap?.type === 'swap' && swap.extraInputs?.requestedAmount).toBe(BigInt(7));
    expect(swap?.type === 'swap' && swap.extraInputs?.orderId).toBe(BigInt(9));
  });

  it('round-trips resultBytes, which the previous format could not', async () => {
    await transactions.bulkAdd([
      {
        id: 'result-1',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 4,
        resultBytes: new Uint8Array([9, 8, 7]),
        displayIcon: 'SEND'
      }
    ]);

    await importDb(await exportDb());

    const imported = await transactions.toArray();
    expect(imported[0]!.resultBytes).toEqual(new Uint8Array([9, 8, 7]));
  });

  // `amount` is written as a plain string (readable by builds that predate the
  // BigInt tag) and byte fields as untagged number arrays; both import by name.
  it('imports a dump whose amount and byte fields are untagged', async () => {
    await importDb(
      JSON.stringify({
        [Table.Transactions]: [
          {
            id: 'untagged-1',
            type: 'send',
            status: ITransactionStatus.Completed,
            accountId: 'acc1',
            initiatedAt: 3,
            amount: '42',
            requestBytes: [1, 2, 3],
            resultBytes: [9, 8, 7],
            displayIcon: 'SEND'
          }
        ]
      })
    );

    const imported = await transactions.toArray();
    expect(imported[0]!.amount).toBe(BigInt(42));
    expect(imported[0]!.requestBytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(imported[0]!.resultBytes).toEqual(new Uint8Array([9, 8, 7]));
  });

  // A byte field holds a cryptographic blob. `new Uint8Array(...)` accepts every
  // one of these inputs and quietly stores something else — 999 as 231, -1 as
  // 255, a string as 0 — which is a different blob, and nothing downstream can
  // tell. `importDb` is atomic, so failing here costs the user nothing.
  describe('a byte field that is not bytes', () => {
    const dumpWith = (fields: Record<string, unknown>) =>
      JSON.stringify({
        [Table.Transactions]: [
          {
            id: 'bad-bytes',
            type: 'send',
            status: ITransactionStatus.Completed,
            accountId: 'acc1',
            initiatedAt: 3,
            displayIcon: 'SEND',
            ...fields
          }
        ]
      });

    it.each([
      ['a value above 255', { requestBytes: [1, 999, 3] }],
      ['a negative value', { requestBytes: [1, -1, 3] }],
      ['a fractional value', { requestBytes: [1, 1.5, 3] }],
      ['a non-number', { requestBytes: [1, 'two', 3] }]
    ])('is rejected rather than truncated: %s', async (_label, fields) => {
      await expect(importDb(dumpWith(fields))).rejects.toThrow(/is not a byte/);
    });

    it.each([
      ['an index-keyed resultBytes', { resultBytes: { '0': 9, '1': 8 } }],
      ['an empty object', { resultBytes: {} }],
      ['an index-keyed requestBytes', { requestBytes: { '0': 1 } }]
    ])('is rejected rather than stored as a plain object: %s', async (_label, fields) => {
      await expect(importDb(dumpWith(fields))).rejects.toThrow(/is not a byte array/);
    });
  });

  // `$bigint` is a reserved word in a namespace the wallet does not own:
  // `extraInputs` carries objects a dApp had a hand in. Without escaping, such an
  // object came back from a round-trip as a number instead of itself — and when
  // its string was not numeric, `BigInt()` threw and took the whole import down.
  describe('data that looks like the BigInt tag', () => {
    const roundTrip = async (extraInputs: unknown) => {
      await transactions.clear();
      await transactions.bulkAdd([
        {
          id: 'collide',
          type: 'send',
          status: ITransactionStatus.Completed,
          accountId: 'acc1',
          initiatedAt: 3,
          displayIcon: 'SEND',
          extraInputs
        } as unknown as ITransaction
      ]);
      const dump = await exportDb();
      await importDb(dump);
      return (await transactions.toArray())[0]!.extraInputs;
    };

    it.each([
      ['a non-numeric string', { $bigint: 'not a number' }],
      ['a numeric string, indistinguishable from a real tag', { $bigint: '123' }],
      ['an already-escaped-looking key', { $bigint$: 'x' }],
      ['nested inside another object', { note: { $bigint: '7' } }]
    ])('survives a round-trip unchanged: %s', async (_label, extraInputs) => {
      expect(await roundTrip(extraInputs)).toEqual(extraInputs);
    });

    it('still restores a real BigInt written by the exporter', async () => {
      expect(await roundTrip({ requestedAmount: 5n })).toEqual({ requestedAmount: 5n });
    });

    // A tag whose payload is not a canonical integer was never written by this
    // code, so it is foreign data — and feeding it to `BigInt()` threw.
    it('leaves a foreign tag alone rather than throwing on import', async () => {
      await importDb(
        JSON.stringify({
          [Table.Transactions]: [
            {
              id: 'foreign-tag',
              type: 'send',
              status: ITransactionStatus.Completed,
              accountId: 'acc1',
              initiatedAt: 3,
              displayIcon: 'SEND',
              extraInputs: { $bigint: 'not a number' }
            }
          ]
        })
      );

      expect((await transactions.toArray())[0]!.extraInputs).toEqual({ $bigint: 'not a number' });
    });
  });

  it('keeps the wallet recovery lifetime turn until the replacement transaction settles', async () => {
    const order: string[] = [];
    let nextTurn: Promise<void> | undefined;
    const replace = jest.spyOn(db, 'transaction').mockImplementationOnce(() =>
      Dexie.Promise.resolve().then(async () => {
        nextTurn = withWalletRecoveryLifetime(async () => {
          order.push('next turn');
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        order.push('replacement settled');
      })
    );

    try {
      await importDb(JSON.stringify({ [Table.Transactions]: [] }));
      await nextTurn;

      expect(order).toEqual(['replacement settled', 'next turn']);
    } finally {
      replace.mockRestore();
    }
  });

  // A malformed dump must fail in the pure mapping step, which runs before the
  // existing database is dropped — not later, inside `bulkAdd`.
  it('rejects a dump nested past the walk limit before touching the database', async () => {
    await transactions.bulkAdd([
      {
        id: 'survivor',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 5,
        displayIcon: 'SEND'
      }
    ]);

    let nested: unknown = 'deep';
    for (let i = 0; i < 200; i++) nested = [nested];

    await expect(
      importDb(JSON.stringify({ [Table.Transactions]: [{ id: 'bad', extraInputs: nested }] }))
    ).rejects.toThrow(/nested too deeply/);

    const survivors = await transactions.toArray();
    expect(survivors.map(tx => tx.id)).toEqual(['survivor']);
  });

  // The depth guard above only covers dumps that fail during the WALK. A dump can
  // also parse and map cleanly and still be rejected by the write itself -- two
  // rows sharing a primary key is enough. Importing used to `db.delete()` before
  // writing anything, so that rejection destroyed the user's history and left
  // nothing to restore from; the replacement has to be atomic.
  it('keeps existing history when the import write itself fails', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    const previous = { id: 'history', complete: false, lastId: 'survivor' };
    await checkpoints.put(previous);
    await transactions.bulkAdd([
      {
        id: 'survivor',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 5,
        amount: BigInt(1),
        displayIcon: 'SEND'
      }
    ]);

    const duplicateIdDump = JSON.stringify({
      [Table.Transactions]: [
        { id: 'dup', type: 'send', status: ITransactionStatus.Completed, accountId: 'a', initiatedAt: 1 },
        { id: 'dup', type: 'send', status: ITransactionStatus.Completed, accountId: 'a', initiatedAt: 2 }
      ]
    });

    try {
      await expect(importDb(duplicateIdDump)).rejects.toThrow();
      const survivors = await transactions.toArray();
      expect(survivors.map(tx => tx.id)).toEqual(['survivor']);
      expect(survivors[0]!.amount).toBe(BigInt(1));
      await expect(checkpoints.get('history')).resolves.toEqual(previous);
    } finally {
      await checkpoints.delete('history');
    }
  });

  // `safeGenerateTransactionsLoop` drives EVERY queued row through the signer
  // without asking where it came from, so a queued row in a dump is not history
  // -- it is an instruction to sign. A tampered backup must not be able to
  // spend, and an honest one's stale queued row must not fire either.
  it.each([
    ['Queued', ITransactionStatus.Queued],
    ['GeneratingTransaction', ITransactionStatus.GeneratingTransaction]
  ])('lands an imported %s row in a terminal state', async (_label, status) => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'injected',
          type: 'send',
          status,
          accountId: 'victim',
          secondaryAccountId: 'attacker',
          initiatedAt: 1,
          amount: '999999',
          displayIcon: 'SEND'
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.status).toBe(ITransactionStatus.Failed);
    // Failed alone is not inert: `isRequeueableTransaction` offers a one-tap
    // Retry on a failed send, which re-signs it. The flag is what blocks that.
    expect(restored!.restoredFromBackup).toBe(true);
    expect(isRequeueableTransaction(restored!)).toBe(false);
    // Failing a row moves it onto the completed-history path, which reads
    // `completedAt` as the timestamp and builds a Date from it with no fallback.
    expect(restored!.completedAt).toBe(1);
    // The row survives as a record -- only its ability to execute is removed.
    expect(restored!.id).toBe('injected');
    expect(restored!.amount).toBe(BigInt(999999));
  });

  // Asserted on the DUMP, not on a re-import: import re-stamps the flag, so a
  // round-trip check passes even when the export drops it. Re-exporting a
  // restored wallet must keep the provenance rather than laundering it.
  it('carries restoredFromBackup through export', async () => {
    await transactions.bulkAdd([
      {
        id: 'imported',
        type: 'send',
        status: ITransactionStatus.Failed,
        accountId: 'acc1',
        initiatedAt: 5,
        restoredFromBackup: true,
        displayIcon: 'SEND'
      }
    ]);

    const dumped = JSON.parse(await exportDb());
    expect(dumped[Table.Transactions][0].restoredFromBackup).toBe(true);
  });

  // The flag is stamped by a literal AFTER the spread. Reversing those two
  // clauses hands the attacker control of the gate, and every other test here
  // passes either way because none of their dumps mention the field.
  it('ignores a restoredFromBackup the dump tries to supply', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'liar',
          type: 'send',
          status: ITransactionStatus.Failed,
          restoredFromBackup: false,
          accountId: 'victim',
          initiatedAt: 1
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.restoredFromBackup).toBe(true);
    expect(isRequeueableTransaction(restored!)).toBe(false);
  });

  it('omits local original Epoch collateral facts while retaining actual execution bytes and history', async () => {
    const row = new BridgedSendTransaction(
      'acc1',
      1n,
      '0x1111111111111111111111111111111111111111',
      11155111,
      'epoch',
      'faucet',
      new Uint8Array([91, 92])
    );
    row.extraInputs.epochCollateralRequestBytes = new Uint8Array([81, 82]);
    row.extraInputs.intentNonce = 'original-nonce';
    await transactions.add(row);
    const [dumped] = JSON.parse(await exportDb())[Table.Transactions];
    expect(dumped.extraInputs).not.toHaveProperty('epochCollateralRequestBytes');
    expect(dumped.requestBytes).toEqual([91, 92]);
    expect(dumped.extraInputs.intentNonce).toBe('original-nonce');
    expect((await transactions.get(row.id))?.extraInputs.epochCollateralRequestBytes).toEqual(new Uint8Array([81, 82]));
  });

  // A backup must not record which dApps the user used, and a restored row is never waitable by one (#1416). Asserted
  // on the dump itself: import drops the field too, so a round trip passes even when the export keeps it.
  it('leaves local dApp origins out of the dump', async () => {
    await transactions.bulkAdd([
      {
        id: 'dapp-row',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc1',
        initiatedAt: 5,
        completedAt: 6,
        displayIcon: 'SEND',
        dappOrigins: ['https://dapp.example'],
        initiatingDappOrigin: 'https://dapp.example'
      }
    ]);

    const [dumped] = JSON.parse(await exportDb())[Table.Transactions];
    expect(dumped.id).toBe('dapp-row');
    expect(dumped).not.toHaveProperty('dappOrigins');
    expect(dumped).not.toHaveProperty('initiatingDappOrigin');
  });

  it('drops dApp origins the dump supplies', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'planted',
          type: 'send',
          status: ITransactionStatus.Completed,
          accountId: 'acc1',
          initiatedAt: 1,
          completedAt: 2,
          displayIcon: 'SEND',
          dappOrigins: ['https://dapp.example'],
          initiatingDappOrigin: 'https://dapp.example'
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.restoredFromBackup).toBe(true);
    expect(restored).not.toHaveProperty('dappOrigins');
    expect(restored).not.toHaveProperty('initiatingDappOrigin');
  });

  it('keeps local badge provenance out of exports and ignores provenance supplied by a dump', async () => {
    await transactions.add({
      id: 'local-recovery',
      type: 'send',
      status: ITransactionStatus.Completed,
      accountId: 'victim',
      secondaryAccountId: 'recipient',
      initiatedAt: 1,
      completedAt: 2,
      amount: 10n,
      displayIcon: 'SEND',
      recovered: true,
      restoredFromBackup: true,
      recoveredBadgeNetwork: 'mainnet',
      badgeEvidenceRevision: 'local-token',
      recovery: {
        version: 5,
        network: 'mainnet',
        operators: ['guardian'],
        nonce: 1,
        inputNotes: [],
        outputNotes: [],
        completeness: 'decoded',
        reclaimed: false
      }
    });

    const [dumped] = JSON.parse(await exportDb())[Table.Transactions];
    expect(dumped).not.toHaveProperty('recoveredBadgeNetwork');
    expect(dumped).not.toHaveProperty('badgeEvidenceRevision');

    await importDb(
      JSON.stringify({
        [Table.Transactions]: [
          {
            ...dumped,
            recoveredBadgeNetwork: 'mainnet',
            badgeEvidenceRevision: 'backup-token'
          }
        ]
      })
    );

    const [restored] = await transactions.toArray();
    expect(restored).not.toHaveProperty('recoveredBadgeNetwork');
    expect(restored).not.toHaveProperty('badgeEvidenceRevision');
    expect(badgesFromHistory([restored!], ['victim'], ['first-send'])).toEqual([]);
  });

  // On a Guardian-recovered order the Cancel stamp is the permission settlement acts on to return the order, and only
  // this wallet's own Cancel may give it (#1487). A restored row's stamp is read nowhere else.
  it("drops a dump's swap Cancel stamp and keeps the rest of the order", async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'local-order',
          type: 'swap',
          status: ITransactionStatus.Completed,
          accountId: 'acc1',
          initiatedAt: 1,
          completedAt: 2,
          displayIcon: 'DEFAULT',
          extraInputs: { orderId: '42', autoConsume: true, expiresAt: 150, expiryTriggeredAt: 150 }
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs).toEqual({ orderId: '42', autoConsume: true, expiresAt: 150 });
  });

  const recoveredOrderRow = (extraInputs: Partial<ISwapExtraInputs>): ITransaction => ({
    id: 'recovered-order',
    type: 'swap',
    status: ITransactionStatus.Completed,
    accountId: 'acc1',
    initiatedAt: 1,
    completedAt: 2,
    displayIcon: 'DEFAULT',
    amount: 70n,
    outputNoteIds: ['order-note'],
    restoredFromBackup: true,
    recovered: true,
    recovery: {
      version: 5,
      network: 'testnet',
      operators: [],
      nonce: 2,
      inputNotes: [],
      outputNotes: [
        {
          id: 'order-note',
          assets: [],
          visibility: 'public',
          swap: { orderId: '42', requestedAsset: { faucetId: 'requested', amount: '30' } }
        }
      ],
      completeness: 'decoded',
      reclaimed: false
    },
    extraInputs: {
      orderId: '42',
      requestedFaucetId: 'requested',
      requestedAmount: 30n,
      autoConsume: false,
      ...extraInputs
    }
  });

  // A backup cut between a recovered order's Cancel and its reclaim carries the stamp and the expiry that Cancel
  // moved to the press (recovery writes none). Dropping only the stamp left the expiry lapsed, so the importing device
  // showed the return as pending, offered no Cancel and never acted on it. The import returns the order to open.
  it('imports a cancelled recovered order open again, with Cancel on offer', async () => {
    const recoveredOrder = recoveredOrderRow({
      expiresAt: 150,
      expiryTriggeredAt: 150,
      recoveredTip: { noteId: 'remainder-note', depth: 1, remainingOffered: 20n }
    });
    await transactions.bulkAdd([recoveredOrder]);
    const backup = await exportDb();
    await transactions.clear();

    await importDb(backup);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs).toEqual({
      orderId: '42',
      requestedFaucetId: 'requested',
      requestedAmount: 30n,
      autoConsume: false
    });
    expect(isOpenRecoveredOrder(restored!)).toBe(true);
    expect(isRecoveredReturnOrder(restored!)).toBe(false);
    const receipt = deriveSwapReceipt({
      requestedAmount: 30n,
      tracking: { orderId: '42', state: 'active', currentDepth: 0, remainingOffered: 70n, remainingRequested: 30n },
      settlement: null,
      autoConsume: false,
      recovered: true,
      expiresAt: restored!.extraInputs.expiresAt ?? null
    });
    expect(receipt.offerCancel).toBe(true);
  });

  it('imports a recovered order without its recorded lineage checkpoint', async () => {
    await transactions.bulkAdd([
      recoveredOrderRow({ recoveredCheckpoint: { noteId: 'spent-remainder-16', depth: 16 } })
    ]);
    const backup = await exportDb();
    await transactions.clear();

    await importDb(backup);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs?.recoveredCheckpoint).toBeUndefined();
    expect(recoveredSwapOrderRef(restored!)).toEqual(expect.objectContaining({ tipNoteId: 'order-note', tipDepth: 0 }));
  });

  // `lineageClosedAt` is what makes a recovered order's closure final, so a backup carrying it closed an order its node
  // may still hold open, with no read of the node (#1487).
  it('imports a recovered order without its lineage close record, tracked until its next read', async () => {
    await transactions.bulkAdd([recoveredOrderRow({ settledAt: 160, lineageClosedAt: 160 })]);
    const backup = await exportDb();
    await transactions.clear();

    await importDb(backup);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs).toEqual({
      orderId: '42',
      requestedFaucetId: 'requested',
      requestedAmount: 30n,
      autoConsume: false,
      settledAt: 160
    });
    expect(recoveredSwapOrderRef(restored!)).toEqual(
      expect.objectContaining({ txId: 'recovered-order', provisionalClosure: true })
    );
  });

  // A spent order note closes a recovered order as finally as `lineageClosedAt` does, so it is dropped with it (#1487).
  it('imports a recovered order without its spent-note close, tracked until its next read', async () => {
    await transactions.bulkAdd([recoveredOrderRow({ orderNoteSpentAt: 160, lineageClosedAt: 160 })]);
    const backup = await exportDb();
    await transactions.clear();

    await importDb(backup);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs).toEqual({
      orderId: '42',
      requestedFaucetId: 'requested',
      requestedAmount: 30n,
      autoConsume: false
    });
    expect(recoveredSwapOrderRef(restored!)).toEqual(expect.objectContaining({ txId: 'recovered-order' }));
  });

  it('keeps the expiry of a restored swap that recovery did not rebuild', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'file-order',
          type: 'swap',
          status: ITransactionStatus.Completed,
          accountId: 'acc1',
          initiatedAt: 1,
          completedAt: 2,
          displayIcon: 'DEFAULT',
          extraInputs: {
            orderId: '42',
            expiresAt: 150,
            settledAt: 160,
            lineageClosedAt: 160,
            recoveredTip: { noteId: 'kept', depth: 1 }
          }
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.extraInputs).toEqual({
      orderId: '42',
      expiresAt: 150,
      settledAt: 160,
      lineageClosedAt: 160,
      recoveredTip: { noteId: 'kept', depth: 1 }
    });
  });

  // The status test is an allow-list of the terminal values, so a dump is free
  // to carry a status no consumer recognises. Such a row is invisible in every
  // history view (all of them compare with `===`) while still holding its id.
  it.each([
    ['out of range', 99],
    ['a string', '0'],
    ['absent', undefined]
  ])('treats a status that is %s as unfinished', async (_label, status) => {
    const dump = JSON.stringify({
      [Table.Transactions]: [{ id: 'odd', type: 'send', status, accountId: 'a', initiatedAt: 7 }]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.status).toBe(ITransactionStatus.Failed);
    expect(restored!.completedAt).toBe(7);
    expect(restored!.restoredFromBackup).toBe(true);
  });

  const importOne = async (tx: Record<string, unknown>) => {
    await importDb(
      JSON.stringify({
        [Table.Transactions]: [{ id: 'x', status: ITransactionStatus.Completed, accountId: 'a', initiatedAt: 1, ...tx }]
      })
    );
    const [restored] = await transactions.toArray();
    return restored!;
  };

  // Import must NOT rewrite the lifecycle markers in `extraInputs`. An earlier
  // revision settled them to stop a restored row being resumed; those same
  // strings are what the bridge/earn status pills render, so it rewrote journeys
  // the user had genuinely completed as "Failed" — on rows whose `status` is
  // Completed, which is exactly where the failure card withholds the reason. The
  // resumers are gated on `restoredFromBackup` instead; display stays truthful.
  it.each([
    ['a completed Epoch bridge', 'bridged-send', { provider: 'epoch', epochStatus: 'confirmed' }],
    ['an in-flight Epoch bridge', 'bridged-send', { provider: 'epoch', epochStatus: 'pending' }],
    ['a claimed AggLayer bridge', 'bridged-send', { provider: 'agglayer', claimStatus: 'claimed' }],
    ['a claimable AggLayer bridge', 'bridged-send', { provider: 'agglayer', claimStatus: 'ready' }],
    ['a delivered bridge receive', 'bridged-receive', { phase: 'received' }],
    ['an in-flight bridge receive', 'bridged-receive', { phase: 'delivering' }],
    ['a settled earn deposit', 'earn-deposit', { epochStatus: 'confirmed' }],
    ['an in-flight earn withdrawal', 'earn-withdraw', { phase: 'redeeming' }]
  ])('restores %s exactly as the backup recorded it', async (_label, type, extraInputs) => {
    const restored = await importOne({ type, extraInputs });

    expect(restored.extraInputs).toEqual(extraInputs);
    // Provenance is still recorded — that is what the resumers read.
    expect(restored.restoredFromBackup).toBe(true);
  });

  // A Completed row skips the neutralization branch entirely, so it was the one
  // path that could still reach history without a timestamp. History reads
  // `completedAt` straight off the row with no fallback and builds a Date from
  // it — a missing one throws while grouping by day and takes down the list.
  it('stamps a timestamp on a terminal row that arrives without one', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        { id: 'no-ts', type: 'send', status: ITransactionStatus.Completed, accountId: 'a', initiatedAt: 42 }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.status).toBe(ITransactionStatus.Completed);
    expect(restored!.completedAt).toBe(42);
  });

  it('keeps a terminal row own completedAt when it has one', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        {
          id: 'has-ts',
          type: 'send',
          status: ITransactionStatus.Completed,
          accountId: 'a',
          initiatedAt: 42,
          completedAt: 99
        }
      ]
    });

    await importDb(dump);

    const [restored] = await transactions.toArray();
    expect(restored!.completedAt).toBe(99);
  });

  it('leaves terminal rows untouched on import', async () => {
    const dump = JSON.stringify({
      [Table.Transactions]: [
        { id: 'done', type: 'send', status: ITransactionStatus.Completed, accountId: 'a', initiatedAt: 1 },
        { id: 'bad', type: 'send', status: ITransactionStatus.Failed, accountId: 'a', initiatedAt: 2 }
      ]
    });

    await importDb(dump);

    // Keyed by id, not position: `toArray` returns index order, not insertion order.
    const restored = new Map((await transactions.toArray()).map(tx => [tx.id, tx]));
    expect(restored.get('done')!.status).toBe(ITransactionStatus.Completed);
    expect(restored.get('bad')!.status).toBe(ITransactionStatus.Failed);
    // Terminal rows keep their status, but every imported row is still marked --
    // an imported "completed" row is unverified local data, not a chain fact,
    // and a genuinely failed one must not become retryable just by being in a dump.
    expect(restored.get('done')!.restoredFromBackup).toBe(true);
    expect(isRequeueableTransaction(restored.get('bad')!)).toBe(false);
  });

  // A dump is free to carry anything under `initiatedAt`, and the insert check
  // accepts only a non-negative safe integer (the spending-limit policy's rule),
  // so anything else falls back to the row's completedAt, else the current time.
  it.each([
    ['missing', undefined, 1_700_000_100, 1_700_000_100],
    ['NaN (null after JSON)', Number.NaN, 1_700_000_100, 1_700_000_100],
    ['negative', -5, 1_700_000_100, 1_700_000_100],
    ['fractional', 1_700_000_000.5, 1_700_000_100, 1_700_000_100]
  ])(
    'gives an imported row with a %s initiatedAt its completedAt instead',
    async (_label, initiatedAt, completedAt, expected) => {
      const row: Record<string, unknown> = { id: 'imported-1', status: 2, completedAt };
      if (initiatedAt !== undefined) row.initiatedAt = initiatedAt;
      await importDb(JSON.stringify({ [Table.Transactions]: [row] }));

      await expect(transactions.get('imported-1')).resolves.toMatchObject({ initiatedAt: expected });
    }
  );

  it('gives an imported row with neither timestamp usable the current time', async () => {
    const before = Math.floor(Date.now() / 1000);
    await importDb(JSON.stringify({ [Table.Transactions]: [{ id: 'imported-2', status: 2 }] }));

    const after = Math.floor(Date.now() / 1000);

    const row = await transactions.get('imported-2');
    expect(Number.isSafeInteger(row?.initiatedAt)).toBe(true);
    expect(row!.initiatedAt).toBeGreaterThanOrEqual(before);
    expect(row!.initiatedAt).toBeLessThanOrEqual(after);
  });

  it('keeps a usable imported initiatedAt as it is', async () => {
    await importDb(
      JSON.stringify({
        [Table.Transactions]: [{ id: 'imported-3', status: 2, initiatedAt: 1_600_000_000, completedAt: 1_700_000_100 }]
      })
    );

    await expect(transactions.get('imported-3')).resolves.toMatchObject({ initiatedAt: 1_600_000_000 });
  });

  it('omits empty perpsTransfers from exportDb and neutralizes imported rows atomically', async () => {
    const emptyDump = JSON.parse(await exportDb()) as Record<string, unknown>;
    expect(emptyDump[Table.PerpsTransfers]).toBeUndefined();

    const perpsRow = {
      id: 'perps-1',
      accountId: 'acc-1',
      burnerIndex: 0,
      burnerAddress: '0x1111111111111111111111111111111111111111',
      direction: 'deposit' as const,
      rail: 'near-intents' as const,
      status: 'pending' as const,
      amountUsd: '50',
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000
    };
    const perpsUnknown = {
      ...perpsRow,
      id: 'perps-unknown',
      status: 'bogus-status'
    };
    const perpsDone = {
      ...perpsRow,
      id: 'perps-2',
      status: 'completed' as const
    };
    await importDb(
      JSON.stringify({ [Table.Transactions]: [], [Table.PerpsTransfers]: [perpsRow, perpsUnknown, perpsDone] })
    );

    const rows = await db.table(Table.PerpsTransfers).toArray();
    expect(rows).toHaveLength(3);
    expect(rows.find(r => r.id === 'perps-1')).toMatchObject({ status: 'restored', restoredFromBackup: true });
    expect(rows.find(r => r.id === 'perps-unknown')).toMatchObject({ status: 'restored', restoredFromBackup: true });
    expect(rows.find(r => r.id === 'perps-2')).toMatchObject({ status: 'completed', restoredFromBackup: true });

    const populatedDump = JSON.parse(await exportDb()) as Record<string, unknown>;
    expect(Array.isArray(populatedDump[Table.PerpsTransfers])).toBe(true);

    // Importing a backup without Table.PerpsTransfers (such as emptyDump) must clear pre-existing perpsTransfers rows.
    await importDb(JSON.stringify(emptyDump));
    await expect(db.table(Table.PerpsTransfers).toArray()).resolves.toEqual([]);
  });

  it('omits predictionsTransfers from exportDb, clears on importDb, and applies strict terminal allowlist neutralization', async () => {
    const predActive = {
      id: 'pred-1',
      accountId: 'acc-1',
      burnerIndex: 0,
      burnerAddress: '0x1111111111111111111111111111111111111111',
      direction: 'deposit' as const,
      rail: 'usdcx-cctp' as const,
      status: 'settling' as const,
      substage: 'awaiting-hypercore-sweep' as const,
      sweepPendingSince: 1_700_000_000,
      amountUsd: '50',
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000
    };
    const predUnknown = { ...predActive, id: 'pred-2', status: 'bogus-status' };
    const predDone = { ...predActive, id: 'pred-3', status: 'completed' as const };

    await db.table(Table.PredictionsTransfers).put(predActive);
    const dumpWithoutEmptyImport = JSON.parse(await exportDb()) as Record<string, unknown>;
    expect(dumpWithoutEmptyImport[Table.PredictionsTransfers]).toBeUndefined();

    await importDb(
      JSON.stringify({
        [Table.Transactions]: [],
        [Table.PredictionsTransfers]: [predActive, predUnknown, predDone]
      })
    );
    const rows = await db.table(Table.PredictionsTransfers).toArray();
    expect(rows).toHaveLength(3);
    expect(rows.find(r => r.id === 'pred-1')).toMatchObject({ status: 'restored', restoredFromBackup: true });
    expect(rows.find(r => r.id === 'pred-1')).not.toHaveProperty('substage');
    expect(rows.find(r => r.id === 'pred-1')).not.toHaveProperty('sweepPendingSince');
    expect(rows.find(r => r.id === 'pred-2')).toMatchObject({ status: 'restored', restoredFromBackup: true });
    expect(rows.find(r => r.id === 'pred-3')).toMatchObject({ status: 'completed', restoredFromBackup: true });
    expect(rows.find(r => r.id === 'pred-3')).not.toHaveProperty('substage');
    expect(rows.find(r => r.id === 'pred-3')).not.toHaveProperty('sweepPendingSince');

    await importDb(JSON.stringify({ [Table.Transactions]: [] }));
    await expect(db.table(Table.PredictionsTransfers).toArray()).resolves.toEqual([]);
  });

  it('omits rewardsReceipts from exportDb and clears both rewardsReceipts and rewards KV keys on any importDb', async () => {
    const receipt = {
      id: 'swap:tx-1',
      seasonId: 'season-1',
      accountId: 'acc-1',
      vertical: 'swap' as const,
      settledAt: 1_700_000_000_000,
      utcDay: '2023-11-14',
      utcWeek: '2023-W46',
      notionalUsd: 100,
      rawPoints: 25,
      creditedPoints: 25
    };
    await db.table(Table.RewardsReceipts).put(receipt);
    const { getStorageProvider } = await import('lib/platform/storage-adapter');
    const storageProvider = getStorageProvider();
    await storageProvider.set({
      'rewards_state:v1:mainnet': { totalPoints: 999 },
      'rewards_archives:v1:mainnet': [{ seasonId: 'season-1' }]
    });

    const exported = JSON.parse(await exportDb()) as Record<string, unknown>;
    expect(exported[Table.RewardsReceipts]).toBeUndefined();

    // Tampered dump containing rewardsReceipts + empty transactions must still wipe receipts and KV.
    await importDb(
      JSON.stringify({
        [Table.RewardsReceipts]: [{ ...receipt, id: 'tampered', creditedPoints: 99_999 }]
      })
    );
    await expect(db.table(Table.RewardsReceipts).toArray()).resolves.toEqual([]);
    const afterImport = await storageProvider.get(['rewards_state:v1:mainnet', 'rewards_archives:v1:mainnet']);
    expect(afterImport['rewards_state:v1:mainnet']).toBeUndefined();
    expect(afterImport['rewards_archives:v1:mainnet']).toBeUndefined();

    // Even a completely empty dump `{}` clears existing rewardsReceipts.
    await db.table(Table.RewardsReceipts).put(receipt);
    await importDb('{}');
    await expect(db.table(Table.RewardsReceipts).toArray()).resolves.toEqual([]);

    // In-flight receipt write racing right after the Dexie rw tx clear is wiped inside inStorageTurn purge.
    await db.table(Table.RewardsReceipts).put(receipt);
    const rewardsTable = db.table(Table.RewardsReceipts);
    const origClear = rewardsTable.clear.bind(rewardsTable);
    const getGen = (rewardsStore as { getRewardsLifecycleGeneration?: () => number }).getRewardsLifecycleGeneration;
    expect(typeof getGen).toBe('function');
    const clearGens: number[] = [];
    let injectedStaleWrite = false;
    const clearSpy = jest.spyOn(rewardsTable, 'clear').mockImplementation(() => {
      clearGens.push(getGen!());
      return origClear().then(async () => {
        if (!injectedStaleWrite) {
          injectedStaleWrite = true;
          await rewardsTable.put({ ...receipt, id: 'stale-in-flight-receipt' });
        }
      });
    });
    try {
      const genBefore = getGen!();
      await importDb('{}');
      expect(clearGens.length).toBeGreaterThanOrEqual(2);
      expect(clearGens[0]!).toBeGreaterThan(genBefore);
      expect(clearGens[1]!).toBeGreaterThan(clearGens[0]!);
      expect(getGen!()).toBeGreaterThanOrEqual(clearGens[1]!);
      expect(await db.table(Table.RewardsReceipts).toArray()).toEqual([]);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('reconciles mounted Rewards readers after a partial backup purge and reports the original error', async () => {
    const extensionId = jest.replaceProperty(chrome.runtime, 'id', '');
    const { getStorageProvider } = await import('lib/platform/storage-adapter');
    const { useStorage } = await import('./front/storage');
    const storage = getStorageProvider();
    const remove = storage.remove.bind(storage);
    const purgeError = new Error('Rewards archive removal failed');
    const state = { seasonId: 'season-1', totalPoints: 999 };
    const archives = [{ seasonId: 'prior-season' }];
    await storage.set({ [REWARDS_STATE_STORAGE_KEY]: state, [REWARDS_ARCHIVES_STORAGE_KEY]: archives });
    const removeSpy = jest.spyOn(storage, 'remove').mockImplementation(async () => {
      await remove([REWARDS_STATE_STORAGE_KEY]);
      throw purgeError;
    });
    const onClear = jest.fn();
    const unsubscribe = onStorageCleared(onClear);

    try {
      const { result } = renderHook(() => useStorage<typeof state | null>(REWARDS_STATE_STORAGE_KEY, null)[0], {
        wrapper: Suspense
      });
      await waitFor(() => expect(result.current).toEqual(state));

      await act(async () => {
        await expect(importDb('{}')).rejects.toBe(purgeError);
      });

      await expect(storage.get([REWARDS_STATE_STORAGE_KEY, REWARDS_ARCHIVES_STORAGE_KEY])).resolves.toEqual({
        [REWARDS_ARCHIVES_STORAGE_KEY]: archives
      });
      expect({ displayed: result.current, clearEvents: onClear.mock.calls.length }).toEqual({
        displayed: null,
        clearEvents: 1
      });
    } finally {
      unsubscribe();
      removeSpy.mockRestore();
      await remove([REWARDS_STATE_STORAGE_KEY, REWARDS_ARCHIVES_STORAGE_KEY]);
      extensionId.restore();
    }
  });
});

describe('Rewards receipt migration', () => {
  it('adds Rewards evidence revisions to a populated main version 5 database', async () => {
    const name = `rewards-main-v5-${crypto.randomUUID()}`;
    const seed = new Dexie(name);
    seed.version(4).stores({
      [Table.RewardsReceipts]: 'id,seasonId,accountId,vertical,settledAt,[seasonId+vertical],[seasonId+utcDay]',
      [Table.ClaimPackets]: CLAIM_PACKETS_V4_STORE
    });
    seed.version(5).stores({});
    const receipt = { id: 'existing-receipt', seasonId: 'season-1', creditedPoints: 10 };
    const packet = { packId: 'existing-packet', role: 'sent', reclaimHeight: 100 };
    await seed.table(Table.RewardsReceipts).put(receipt);
    await seed.table(Table.ClaimPackets).put(packet);
    seed.close();

    const upgraded = createSchemaFor(name);
    try {
      await upgraded.open();
      await expect(upgraded.table(Table.RewardsReceipts).get(receipt.id)).resolves.toEqual(receipt);
      await expect(upgraded.table(Table.ClaimPackets).get(packet.packId)).resolves.toEqual(packet);
      expect(upgraded.tables.map(table => table.name)).toEqual(
        expect.arrayContaining([
          'rewardsTransactionRevision',
          'rewardsPerpsTransferRevision',
          'rewardsPredictionTransferRevision'
        ])
      );
    } finally {
      upgraded.close();
      await upgraded.delete();
    }
  });

  it('preserves populated Rewards receipts from a Rewards-only version 4 database', async () => {
    const name = `rewards-only-v4-${crypto.randomUUID()}`;
    const seed = new Dexie(name);
    seed.version(4).stores({
      [Table.RewardsReceipts]: 'id,seasonId,accountId,vertical,settledAt,[seasonId+vertical],[seasonId+utcDay]'
    });
    const receipt = {
      id: 'existing-receipt',
      seasonId: 'season-1',
      accountId: 'account-1',
      vertical: 'swap',
      settledAt: Date.UTC(2026, 11, 1),
      utcDay: '2026-12-01',
      utcWeek: '2026-11-30',
      notionalUsd: 100,
      rawPoints: 10,
      creditedPoints: 10
    };
    await seed.table(Table.RewardsReceipts).put(receipt);
    seed.close();

    const upgraded = createSchemaFor(name);
    try {
      await upgraded.open();
      await expect(upgraded.table(Table.RewardsReceipts).get(receipt.id)).resolves.toEqual(receipt);
      await expect(upgraded.table(Table.ClaimPackets).count()).resolves.toBe(0);
    } finally {
      upgraded.close();
      await upgraded.delete();
    }
  });

  it('adds Rewards receipts without losing Red Packets from version 4', async () => {
    const name = `rewards-v4-${crypto.randomUUID()}`;
    const seed = new Dexie(name);
    seed.version(4).stores({ [Table.ClaimPackets]: CLAIM_PACKETS_V4_STORE });
    const packet = { packId: 'existing-packet', role: 'sent', reclaimHeight: 100 };
    await seed.table(Table.ClaimPackets).put(packet);
    seed.close();

    const upgraded = createSchemaFor(name);
    try {
      await upgraded.open();
      await expect(upgraded.table(Table.ClaimPackets).get(packet.packId)).resolves.toEqual(packet);
      await expect(upgraded.table(Table.RewardsReceipts).count()).resolves.toBe(0);
    } finally {
      upgraded.close();
      await upgraded.delete();
    }
  });
});

describe('portfolio observation migration', () => {
  it('upgrades a populated 3.2 database without rewriting its transaction or spending-limit rows', async () => {
    const name = `portfolio-v32-${crypto.randomUUID()}`;
    const seed = new Dexie(name);
    seed.version(3.2).stores({
      [Table.Transactions]: TRANSACTIONS_V3_2_STORE,
      [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
    });
    await seed.open();
    await seed.table(Table.Transactions).put({ id: 'existing-tx', accountId: 'a', initiatedAt: 1 });
    await seed
      .table(Table.SpendingLimits)
      .put({ accountId: 'a', limit: '10', revision: 'r', createdAt: 1, updatedAt: 1 });
    seed.close();
    const upgraded = createSchemaFor(name);
    try {
      await upgraded.open();
      expect(upgraded.verno).toBe(5.3);
      expect(upgraded.table(Table.Recovery).schema.primKey.keyPath).toBe('id');
      const shieldBurnerSchema = upgraded.table(Table.ShieldBurners).schema;
      expect(shieldBurnerSchema.primKey.keyPath).toEqual(['accountPublicKey', 'origin']);
      const shieldJobSchema = upgraded.table(Table.ShieldRelayJobs).schema;
      expect(shieldJobSchema.primKey.keyPath).toBe('jobId');
      const rewardsSchema = upgraded.table(Table.RewardsReceipts).schema;
      expect(rewardsSchema.primKey.keyPath).toBe('id');
      expect(rewardsSchema.indexes.map(index => index.name)).toEqual(
        expect.arrayContaining([
          'seasonId',
          'accountId',
          'vertical',
          'settledAt',
          '[seasonId+vertical]',
          '[seasonId+utcDay]'
        ])
      );
      const perpsTransfers = upgraded.table(Table.PerpsTransfers).schema;
      expect(perpsTransfers.primKey.keyPath).toBe('id');
      expect(perpsTransfers.indexes.map(index => index.name)).toEqual(
        expect.arrayContaining(['accountId', '[accountId+burnerIndex]', 'status', 'createdAt'])
      );
      const predTransfers = upgraded.table(Table.PredictionsTransfers).schema;
      expect(predTransfers.primKey.keyPath).toBe('id');
      expect(predTransfers.indexes.map(index => index.name)).toEqual(
        expect.arrayContaining(['accountId', '[accountId+burnerIndex]', 'status', 'createdAt'])
      );
      await expect(upgraded.table(Table.Transactions).get('existing-tx')).resolves.toMatchObject({ accountId: 'a' });
      await expect(upgraded.table(Table.SpendingLimits).get('a')).resolves.toMatchObject({ limit: '10' });
      expect(upgraded.table(Table.PortfolioObservations).schema.primKey.keyPath).toEqual([
        'accountId',
        'network',
        'rpcUrl',
        'currency',
        'bucket'
      ]);
      expect(upgraded.table(Table.PortfolioObservations).schema.indexes.map(index => index.name)).toEqual([
        '[accountId+network+rpcUrl+currency+capturedAt]'
      ]);
      const positionEvents = upgraded.table(Table.PositionEvents).schema;
      expect(positionEvents.primKey).toMatchObject({ keyPath: 'seq', auto: true });
      expect(positionEvents.indexes.map(index => [index.name, index.unique])).toEqual([
        ['key', true],
        ['txId', false],
        ['[accountId+network+faucetId+seq]', false],
        ['[accountId+network+eventAt]', false]
      ]);
      await expect(upgraded.table(Table.PositionEvents).count()).resolves.toBe(0);
    } finally {
      upgraded.close();
      await upgraded.delete();
    }
  });
});

describe('spending limits schema', () => {
  beforeEach(async () => {
    await spendingLimits.clear();
    await transactions.clear();
  });

  it('keeps spending limits keyed by account alone after the recovery migration', () => {
    const schema = spendingLimits.schema;

    expect(db.verno).toBe(5.3);
    expect(schema.primKey.keyPath).toBe('accountId');
    expect(schema.indexes.map(index => index.name)).toEqual(expect.arrayContaining(['revision']));
  });

  it('keeps local-only Shield tables out of exports, scopes burners by [accountPublicKey+origin], and clears them on import', async () => {
    await db.table(Table.ShieldBurners).put({
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'acc-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: '0x1111111111111111111111111111111111111111',
      mode: 'sticky',
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: 1,
      lastActiveAt: 1
    });
    await db.table(Table.ShieldBurners).put({
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'acc-2',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: '0x2222222222222222222222222222222222222222',
      mode: 'oneshot',
      chainId: 42161,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: 2,
      lastActiveAt: 2
    });
    await expect(db.table(Table.ShieldBurners).count()).resolves.toBe(2);
    await db.table(Table.ShieldRelayJobs).put({
      jobId: `0x${'ab'.repeat(32)}`,
      chainId: 8453,
      burnerAddress: '0x1111111111111111111111111111111111111111',
      origin: 'https://app.uniswap.org',
      sentHashes: [`0x${'cd'.repeat(32)}`],
      deadline: 9999999999,
      status: 'pending',
      updatedAt: 1
    });
    const dump = JSON.parse(await exportDb());
    expect(dump[Table.ShieldBurners]).toBeUndefined();
    expect(dump[Table.ShieldRelayJobs]).toBeUndefined();

    await importDb(JSON.stringify({ [Table.Transactions]: [] }));
    await expect(db.table(Table.ShieldBurners).count()).resolves.toBe(0);
    await expect(db.table(Table.ShieldRelayJobs).count()).resolves.toBe(0);
  });

  it('keeps one spending-limit record per account', async () => {
    await spendingLimits.put({
      accountId: 'account-a',
      limit: '10',
      revision: 'revision-1',
      createdAt: 1,
      updatedAt: 1
    });
    await spendingLimits.put({
      accountId: 'account-a',
      limit: '20',
      revision: 'revision-2',
      createdAt: 1,
      updatedAt: 2
    });
    await spendingLimits.put({
      accountId: 'account-b',
      limit: '30',
      revision: 'revision-3',
      createdAt: 3,
      updatedAt: 3
    });

    expect(await spendingLimits.count()).toBe(2);
    expect(await spendingLimits.get('account-a')).toEqual(
      expect.objectContaining({ limit: '20', revision: 'revision-2' })
    );
  });

  it('keys spending limits by account alone', async () => {
    await spendingLimits.put({
      accountId: 'acct-1',
      limit: '50000000',
      revision: 'rev-1',
      createdAt: 1,
      updatedAt: 1
    });

    await expect(spendingLimits.get('acct-1')).resolves.toMatchObject({ limit: '50000000' });
  });

  it('indexes the exact spending-limit authorization attached to a transaction', async () => {
    expect(transactions.schema.indexes.map(index => index.name)).toContain('spendingLimitAuthorizationId');

    await transactions.add({
      id: 'transaction-1',
      type: 'send',
      accountId: 'account-a',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      displayIcon: 'SEND',
      spendingLimitAuthorizationId: 'authorization-1'
    });

    await expect(
      transactions.where('spendingLimitAuthorizationId').equals('authorization-1').primaryKeys()
    ).resolves.toEqual(['transaction-1']);
  });

  it('stores a stamped dollar value on a transaction row', async () => {
    await transactions.add({
      id: 'tx-usd',
      type: 'send',
      accountId: 'account-a',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      displayIcon: 'SEND',
      spentUsd: 1_500_000n
    });

    await expect(transactions.get('tx-usd')).resolves.toMatchObject({ spentUsd: 1_500_000n });
  });
});

// Every other test in this file opens `db` already declared through 1.9, so nothing above proves
// Dexie actually accepts the primary-key change on a database that has real 1.7 rows in it, or
// even that the two-version drop-then-recreate shape repo.ts uses is necessary rather than an
// unnecessary complication. Reproduced on isolated, uniquely-named databases so neither test here
// can collide with the shared `db` singleton every other test in this file mutates.
//
// The migration-proving test below reopens through `createSchemaFor`, `repo.ts`'s own exported
// schema builder - NOT a hand-typed duplicate of the version chain. That distinction is load-
// bearing: an earlier version of this test built its own parallel 1.7/1.8/1.9 chain, which meant
// it kept passing even after `repo.ts`'s real 1.8/1.9 were collapsed back into a single version
// (the defect this test exists to catch) - the private chain never saw the mutation. Routing the
// reopen through the real `defineSchema` (via `createSchemaFor`) means a future collapse changes
// what THIS test replays too, so it fails instead of passing green next to a broken migration.
describe('schema migration (1.7 -> 2, 1.9 -> 2)', () => {
  // A second, independent oracle for the two constants `seedV17` and the real chain
  // (`createSchemaFor`, via `defineSchema`) both read below. Version 1.7 has already shipped on
  // origin/main, so its shape is immutable in every existing user's IndexedDB - coupling this
  // test's seed to repo.ts's own exports (rather than a hand-typed duplicate) closed one hole, but
  // opened another: a future edit to what repo.ts DECLARES for 1.7 would have seed and reopen
  // silently agree on the new, wrong shape, and every test below would keep passing next to a
  // migration that no real user's database can actually run. These literals are that record.
  it('pins the shipped 1.7 store definitions to literals independent of repo.ts', () => {
    expect(TRANSACTIONS_V17_STORE).toBe(
      'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId'
    );
    expect(SPENDING_LIMITS_V17_STORE).toBe('[accountId+faucetId],accountId,faucetId,revision');
  });

  const TEN_TRANSACTIONS_V17_INDEXES = [
    'accountId',
    'transactionId',
    'initiatedAt',
    'completedAt',
    'noteId',
    'noteIds',
    'noteDelivery',
    'extraInputs.destinationAddress',
    'extraInputs.swapOrderTxId',
    'spendingLimitAuthorizationId'
  ];

  const seedV17 = async (name: string): Promise<void> => {
    const seed = new Dexie(name);
    seed.version(1.7).stores({
      [Table.Transactions]: TRANSACTIONS_V17_STORE,
      [Table.SpendingLimits]: SPENDING_LIMITS_V17_STORE
    });
    await seed.open();
    // Rows shaped the way a real pre-upgrade installation would have them: two per-asset limits
    // for the same account, which is exactly what the old compound key allowed and the new one does
    // not; and an ordinary transaction row, so the migration's effect on the SIBLING table - which
    // 1.8/1.9 never touch - is asserted too, not just assumed.
    await seed.table(Table.SpendingLimits).bulkAdd([
      { accountId: 'account-a', faucetId: 'faucet-1', revision: 'rev-1', limit: '10', createdAt: 1, updatedAt: 1 },
      { accountId: 'account-a', faucetId: 'faucet-2', revision: 'rev-2', limit: '20', createdAt: 1, updatedAt: 1 }
    ]);
    await seed.table(Table.Transactions).add({
      id: 'tx-1',
      type: 'send',
      status: ITransactionStatus.Completed,
      accountId: 'account-a',
      initiatedAt: 1,
      displayIcon: 'SEND'
    });
    await expect(seed.table(Table.SpendingLimits).count()).resolves.toBe(2);
    await expect(seed.table(Table.Transactions).count()).resolves.toBe(1);
    seed.close();
  };

  // Documents WHY repo.ts spends two version numbers on this migration instead of one: Dexie
  // itself refuses to change a table's primary key within a single version step, even against an
  // empty table, rather than this being merely untested. Collapsing 1.8/1.9 back into one version
  // is therefore not a safe simplification. Deliberately hand-built (not `createSchemaFor`) since
  // its whole point is to construct the WRONG, collapsed shape.
  it('rejects an in-place primary-key change on a single version, even with no data', async () => {
    const name = `spending-limits-migration-rejected-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const seed = new Dexie(name);
    seed.version(1.7).stores({ [Table.SpendingLimits]: SPENDING_LIMITS_V17_STORE });
    await seed.open();
    seed.close();

    const invalid = new Dexie(name);
    invalid.version(1.7).stores({ [Table.SpendingLimits]: SPENDING_LIMITS_V17_STORE });
    invalid.version(1.8).stores({ [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE });

    await expect(invalid.open()).rejects.toThrow(/changing primary key/);
    await Dexie.delete(name);
  });

  it('accepts the drop-then-recreate migration on a populated 1.7 database and clears the table', async () => {
    const name = `spending-limits-migration-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await seedV17(name);

    // Reopen under the same name through the REAL chain repo.ts declares (see the describe-level
    // comment for why this must not be a hand-rolled duplicate): 1.8 drops the old compound-keyed
    // table, 1.9 recreates it keyed by account alone, and 2 adds the `type` index.
    const upgraded = createSchemaFor(name);

    await expect(upgraded.open()).resolves.toBeDefined();
    expect(upgraded.verno).toBe(5.3);
    expect(upgraded.table(Table.SpendingLimits).schema.primKey.keyPath).toBe('accountId');
    expect(upgraded.table(Table.Transactions).schema.indexes.map(index => index.name)).toContain('type');
    await expect(upgraded.table(Table.SpendingLimits).count()).resolves.toBe(0);

    // Usable afterward, not merely empty: the new shape accepts a write keyed by account alone.
    await upgraded
      .table(Table.SpendingLimits)
      .put({ accountId: 'account-a', revision: 'rev-3', limit: '30', createdAt: 2, updatedAt: 2 });
    await expect(upgraded.table(Table.SpendingLimits).get('account-a')).resolves.toMatchObject({ limit: '30' });

    // The sibling `transactions` table keeps its row and its ten 1.7 indexes through the spending-limit
    // steps and through v2, which redeclares it with `type` added - asserted here rather than left
    // for a reader to trust.
    expect(upgraded.table(Table.Transactions).schema.indexes.map(index => index.name)).toEqual(
      expect.arrayContaining(TEN_TRANSACTIONS_V17_INDEXES)
    );
    await expect(upgraded.table(Table.Transactions).get('tx-1')).resolves.toMatchObject({
      accountId: 'account-a',
      status: ITransactionStatus.Completed
    });

    upgraded.close();
    await Dexie.delete(name);
  });

  // Every 1.16.2 install takes this step. The shipped 1.9 shape is pinned to literals for the same
  // reason as 1.7 above: it can never change in users' IndexedDB. The 1.7 case cannot see a later
  // step that clears `spendingLimits`, because it expects that table empty.
  it('upgrades a populated 1.9 database through 2, keeping its spending limit and indexing type', async () => {
    const name = `schema-migration-v19-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const seed = new Dexie(name);
    seed.version(1.9).stores({
      [Table.Transactions]:
        'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId',
      [Table.SpendingLimits]: 'accountId,revision'
    });
    await seed.open();
    await seed
      .table(Table.SpendingLimits)
      .add({ accountId: 'account-a', revision: 'rev-1', limit: '100', createdAt: 1, updatedAt: 1 });
    const row = { status: ITransactionStatus.Completed, accountId: 'account-a', initiatedAt: 1, displayIcon: 'SEND' };
    await seed.table(Table.Transactions).bulkAdd([
      { ...row, id: 'tx-send', type: 'bridged-send' },
      { ...row, id: 'tx-receive', type: 'bridged-receive' },
      { ...row, id: 'tx-other', type: 'send' }
    ]);
    seed.close();

    const upgraded = createSchemaFor(name);
    await upgraded.open();
    expect(upgraded.verno).toBe(5.3);
    await expect(upgraded.table(Table.SpendingLimits).get('account-a')).resolves.toMatchObject({
      revision: 'rev-1',
      limit: '100'
    });
    const bridged = await upgraded
      .table(Table.Transactions)
      .where('type')
      .anyOf('bridged-send', 'bridged-receive')
      .primaryKeys();
    expect([...bridged].sort()).toEqual(['tx-receive', 'tx-send']);

    upgraded.close();
    await Dexie.delete(name);
  });
});

describe('writing a transaction row', () => {
  it('locks badge evidence row types to the badge reader union', () => {
    const union = [...new Set(Object.values(BADGE_EVIDENCE_TYPES).flat())].sort();
    expect([...BADGE_EVIDENCE_ROW_TYPES].sort()).toEqual(union);
  });

  it('upgrades a populated v3 store without losing transaction blobs or spending limits', async () => {
    const name = `badge-index-upgrade-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const seed = new Dexie(name);
    seed
      .version(3)
      .stores({ [Table.Transactions]: TRANSACTIONS_V2_STORE, [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE });
    await seed.open();
    const legacy: ITransaction = {
      id: 'legacy-badge-upgrade',
      accountId: 'account-a',
      type: 'send',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SEND',
      resultBytes: new Uint8Array([1, 2, 3])
    };
    await seed.table(Table.Transactions).add(legacy);
    await seed
      .table(Table.SpendingLimits)
      .add({ accountId: 'account-a', limit: '20', revision: 'old', createdAt: 1, updatedAt: 1 });
    seed.close();
    const upgraded = createSchemaFor(name);
    try {
      await upgraded.open();
      expect(upgraded.verno).toBe(5.3);
      const upgradedLegacy = await upgraded.table(Table.Transactions).get(legacy.id);
      expect(upgradedLegacy).toMatchObject(legacy);
      expect(upgradedLegacy).not.toHaveProperty('badgeEvidenceRevision');
      expect(
        await upgraded
          .table(Table.Transactions)
          .where('[badgeNetwork+status+type]')
          .equals(['mainnet', ITransactionStatus.Completed, 'send'])
          .count()
      ).toBe(0);
      expect(await upgraded.table(Table.SpendingLimits).get('account-a')).toMatchObject({
        limit: '20',
        revision: 'old'
      });
    } finally {
      upgraded.close();
      await Dexie.delete(name);
    }
  });
  it('indexes only explicitly stamped badge evidence and leaves legacy history intact', async () => {
    await transactions.clear();
    const old: ITransaction = {
      id: 'badge-legacy',
      type: 'send',
      accountId: 'account-a',
      initiatedAt: 1,
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    };
    await transactions.bulkAdd([
      old,
      { ...old, id: 'badge-testnet', badgeNetwork: 'testnet' },
      { ...old, id: 'badge-mainnet', badgeNetwork: 'mainnet' },
      { ...old, id: 'badge-recovered', recovered: true, restoredFromBackup: true, recoveredBadgeNetwork: 'mainnet' }
    ]);
    expect(
      await transactions
        .where('[badgeNetwork+status+type]')
        .equals(['mainnet', ITransactionStatus.Completed, 'send'])
        .primaryKeys()
    ).toEqual(['badge-mainnet']);
    expect(
      await transactions
        .where('[badgeNetwork+status+type+badgeEvidenceRevision]')
        .between(
          ['mainnet', ITransactionStatus.Completed, 'send', Dexie.minKey],
          ['mainnet', ITransactionStatus.Completed, 'send', Dexie.maxKey]
        )
        .primaryKeys()
    ).toEqual(['badge-mainnet']);
    expect(
      await transactions
        .where('[recoveredBadgeNetwork+status+type+badgeEvidenceRevision]')
        .between(
          ['mainnet', ITransactionStatus.Completed, 'send', Dexie.minKey],
          ['mainnet', ITransactionStatus.Completed, 'send', Dexie.maxKey]
        )
        .primaryKeys()
    ).toEqual(['badge-recovered']);
    expect(await transactions.get('badge-legacy')).toEqual(old);
    expect(await transactions.get('badge-testnet')).not.toHaveProperty('badgeEvidenceRevision');
    expect((await transactions.get('badge-mainnet'))?.badgeEvidenceRevision).toEqual(expect.any(String));
    expect((await transactions.get('badge-recovered'))?.badgeEvidenceRevision).toEqual(expect.any(String));
  });

  it('refreshes row revisions on add, update, and put while retaining the issuer index', async () => {
    const input: ITransaction = {
      id: 'badge-revision',
      type: 'send',
      accountId: 'account-a',
      initiatedAt: 1,
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND',
      badgeNetwork: 'mainnet',
      badgeEvidenceRevision: 'untrusted-input'
    };
    await transactions.add(input);
    const added = (await transactions.get(input.id))!;
    expect(added.badgeEvidenceRevision).toEqual(expect.any(String));
    expect(added.badgeEvidenceRevision).not.toBe('untrusted-input');

    await transactions.update(input.id, { extraInputs: { phase: 'ready' } });
    const updated = (await transactions.get(input.id))!;
    expect(updated.badgeEvidenceRevision).not.toBe(added.badgeEvidenceRevision);
    await expect(
      transactions
        .where('[badgeNetwork+status+type+badgeEvidenceRevision]')
        .equals(['mainnet', ITransactionStatus.Completed, 'send', added.badgeEvidenceRevision!])
        .count()
    ).resolves.toBe(0);

    await transactions.bulkUpdate([{ key: input.id, changes: { extraInputs: { phase: 'received' } } }]);
    const bulkUpdated = (await transactions.get(input.id))!;
    expect(bulkUpdated.badgeEvidenceRevision).not.toBe(updated.badgeEvidenceRevision);

    await transactions.put({ ...bulkUpdated, badgeEvidenceRevision: 'backup-revision' });
    const replaced = (await transactions.get(input.id))!;
    expect(replaced.badgeEvidenceRevision).not.toBe(bulkUpdated.badgeEvidenceRevision);
    expect(replaced.badgeEvidenceRevision).not.toBe('backup-revision');
    await expect(
      transactions
        .where('[badgeNetwork+status+type]')
        .equals(['mainnet', ITransactionStatus.Completed, 'send'])
        .primaryKeys()
    ).resolves.toEqual([input.id]);
  });
  it.each([
    ['missing', undefined],
    ['NaN', Number.NaN],
    ['negative', -1],
    ['fractional', 1_700_000_000.5]
  ])('refuses a row with a %s initiatedAt, and writes nothing', async (_label, value) => {
    const row: Record<string, unknown> = { id: 'hook-1', accountId: 'a', status: 0 };
    if (value !== undefined) row.initiatedAt = value;

    await expect(transactions.add(row as never)).rejects.toThrow(/initiatedAt/);
    await expect(transactions.get('hook-1')).resolves.toBeUndefined();
  });

  it('refuses a bulkAdd that carries one unplaceable row, and writes none of them', async () => {
    await expect(
      transactions.bulkAdd([
        { id: 'hook-2', accountId: 'a', status: 0, initiatedAt: 1_700_000_000 },
        { id: 'hook-3', accountId: 'a', status: 0 }
      ] as never)
    ).rejects.toThrow();
    await expect(transactions.get('hook-3')).resolves.toBeUndefined();
    await expect(transactions.get('hook-2')).resolves.toBeUndefined();
  });

  it('writes a row with a non-negative safe-integer initiatedAt', async () => {
    await transactions.add({ id: 'hook-4', accountId: 'a', status: 0, initiatedAt: 1_700_000_000 } as never);
    await expect(transactions.get('hook-4')).resolves.toMatchObject({ initiatedAt: 1_700_000_000 });
  });

  it('refuses the same row in a database built by createSchemaFor', async () => {
    const name = `insert-check-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const isolated = createSchemaFor(name);

    await expect(isolated.table(Table.Transactions).add({ id: 'hook-5', accountId: 'a', status: 0 })).rejects.toThrow(
      /initiatedAt/
    );
    isolated.close();
    await Dexie.delete(name);
  });

  it('issues one getMany for the row a modify replaces, and none for the insert check', async () => {
    await transactions.add({ id: 'hook-6', accountId: 'a', status: 0, initiatedAt: 1_700_000_000 } as never);
    let reads = 0;
    // Level 1 sits below Dexie's hooks middleware (level 2), which issues a hook's read of the rows a
    // put replaces, and above the transaction cache (level -1) that would answer that read.
    const counter: Middleware<DBCore> = {
      stack: 'dbcore',
      name: 'get-many-counter',
      level: 1,
      create: down => ({
        ...down,
        table: name => {
          const table = down.table(name);
          if (name !== Table.Transactions) return table;
          return {
            ...table,
            getMany: req => {
              reads += 1;
              return table.getMany(req);
            }
          };
        }
      })
    };
    db.close();
    db.use(counter);
    await db.open();
    try {
      await transactions.where({ id: 'hook-6' }).modify({ status: ITransactionStatus.Completed });
      expect(reads).toBe(1);
    } finally {
      db.unuse({ stack: 'dbcore', name: 'get-many-counter' });
      db.close();
      await db.open();
    }
    await expect(transactions.get('hook-6')).resolves.toMatchObject({ status: ITransactionStatus.Completed });
  });
});

describe('wallet storage rejection boundaries', () => {
  type BoundaryMethod = 'get' | 'getMany' | 'query' | 'count' | 'openCursor' | 'mutate';
  type BoundaryMode = 'success' | 'throw' | 'reject' | 'primitive';
  const owners: { table: Table; owner: StorageOwner }[] = [
    { table: Table.Transactions, owner: 'wallet_transactions' },
    { table: Table.SpendingLimits, owner: 'wallet_limits' }
  ];
  const methods: { method: BoundaryMethod; operation: StorageOperation }[] = [
    { method: 'get', operation: 'get' },
    { method: 'getMany', operation: 'get' },
    { method: 'query', operation: 'query' },
    { method: 'count', operation: 'count' },
    { method: 'openCursor', operation: 'cursor_open' },
    { method: 'mutate', operation: 'mutate' }
  ];
  const modes: BoundaryMode[] = ['throw', 'reject', 'primitive'];
  const cases = owners.flatMap(owner =>
    methods.flatMap(method => modes.map(mode => ({ ...owner, ...method, requestedMode: mode })))
  );
  let sequence = 0;

  // The control has the same primary keys and indexes without wallet middleware.
  // Its partial writes and transaction lifetime provide the reference behavior.
  function database(instrumented = true): Dexie {
    const name = `storage-boundary-${Date.now()}-${sequence++}`;
    if (instrumented) return createSchemaFor(name);
    const control = new Dexie(name, { modifyChunkSize: 25 });
    control.version(3.1).stores({
      [Table.Transactions]: TRANSACTIONS_V2_STORE,
      [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE
    });
    return control;
  }

  async function dispose(target: Dexie): Promise<void> {
    target.close();
    await Dexie.delete(target.name);
  }

  async function rejection(invoke: () => unknown): Promise<unknown> {
    try {
      await invoke();
    } catch (error) {
      return error;
    }
    throw new Error('Expected the operation to reject');
  }

  function pair(owner: StorageOwner, operation: StorageOperation) {
    return { storageOwner: owner, storageOperation: operation };
  }

  function row(key: string): Record<string, unknown> {
    return { id: key, accountId: key, initiatedAt: 1, revision: 'original', status: 0 };
  }

  async function seed(target: Dexie, table: Table): Promise<void> {
    await target.table<Record<string, unknown>, string>(table).bulkAdd([row('a'), row('b'), row('c')]);
  }

  async function withRecoveryJournal(run: (changed: jest.Mock) => Promise<void>): Promise<void> {
    const key = 'miden_recovery_v1_testnet_slot1';
    const untouched = { iv: 'retained-iv', dt: 'retained-ciphertext' };
    const stored = new Map<string, unknown>([[key, untouched]]);
    const get = jest
      .spyOn(ExtensionStorage.prototype, 'get')
      .mockImplementation(async keys => Object.fromEntries(keys.map(name => [name, stored.get(name)])));
    const set = jest.spyOn(ExtensionStorage.prototype, 'set').mockImplementation(async values => {
      for (const [name, value] of Object.entries(values)) stored.set(name, value);
    });
    const changed = jest.fn();
    const unsubscribe = onWalletStorageChanged(changed);
    try {
      await run(changed);
      expect(stored.get(key)).toBe(untouched);
    } finally {
      unsubscribe();
      const failure = await getWalletStorageFailure();
      if (failure) await clearVerifiedStorageFailure(failure);
      get.mockRestore();
      set.mockRestore();
    }
  }

  // Real hooks and observability consult Dexie's active transaction zone.
  // A bare IDB transaction would bypass that public-operation invariant.
  function cursorRequest(target: Dexie, tableName: Table) {
    const current = Dexie.currentTransaction;
    if (current === null) throw new Error('Cursor requires a Dexie transaction');
    const table = target.core.table(tableName);
    return {
      trans: current.idbtrans,
      values: true,
      query: { index: table.schema.primaryKey, range: { type: 3, lower: undefined, upper: undefined } }
    };
  }

  // The lower middleware controls settlement without replacing the production construction path.
  // Separate parameter rows prove both throw and rejection paths on the unimplemented source.
  // Frozen failures also prevent an observer from relying on writable Error properties.
  it.each(cases)(
    'labels $table $method $requestedMode without changing settlement or arguments',
    async ({ table, owner, method, operation, requestedMode }) => {
      const target = database();
      let mode: BoundaryMode = 'success';
      let failure = new Error('boundary failure');
      let calls = 0;
      let observedRequest: unknown;
      let observedReceiver: unknown;
      let expectedReceiver: DBCoreTable | undefined;
      let expectedRequest: unknown;
      const objectResponse = { untouched: true };
      const arrayResponse = [objectResponse];
      const queryResponse = { result: arrayResponse };
      const mutationResponse: DBCoreMutateResponse = { numFailures: 0, failures: {}, results: ['a'], lastResult: 'a' };
      function settle<T>(receiver: DBCoreTable, request: unknown, value: T): Promise<T> {
        calls++;
        observedReceiver = receiver;
        observedRequest = request;
        if (mode === 'throw') throw failure;
        if (mode === 'reject') return Dexie.Promise.reject(failure);
        if (mode === 'primitive') return Dexie.Promise.reject('primitive rejection');
        return Dexie.Promise.resolve(value);
      }
      target.use({
        stack: 'dbcore',
        name: 'boundary-settlement-control',
        level: 10.5,
        create: down => ({
          ...down,
          table: name => {
            const original = down.table(name);
            if (name !== table) return original;
            const wrapped: DBCoreTable = {
              ...original,
              get(request) {
                return settle(this, request, objectResponse);
              },
              getMany(request) {
                return settle(this, request, arrayResponse);
              },
              query(request) {
                return settle(this, request, queryResponse);
              },
              count(request) {
                return settle(this, request, 17);
              },
              openCursor(request) {
                return settle(this, request, null);
              },
              mutate(request) {
                return settle(this, request, mutationResponse);
              }
            };
            expectedReceiver = wrapped;
            return wrapped;
          }
        })
      });
      try {
        await target.open();
        const coreTable = target.core.table(table);
        function invoke(): Promise<unknown> {
          const trans = target.core.transaction([table], 'readwrite');
          const query = { index: coreTable.schema.primaryKey, range: { type: 3, lower: undefined, upper: undefined } };
          switch (method) {
            case 'get': {
              const request = { trans, key: 'a' };
              expectedRequest = request;
              return coreTable.get(request);
            }
            case 'getMany': {
              const request = { trans, keys: ['a'] };
              expectedRequest = request;
              return coreTable.getMany(request);
            }
            case 'query': {
              const request = { trans, query, values: true };
              expectedRequest = request;
              return coreTable.query(request);
            }
            case 'count': {
              const request = { trans, query };
              expectedRequest = request;
              return coreTable.count(request);
            }
            case 'openCursor': {
              const request = { trans, query, values: true };
              expectedRequest = request;
              return coreTable.openCursor(request);
            }
            case 'mutate': {
              const request: Parameters<DBCoreTable['mutate']>[0] = { type: 'add', trans, values: [row('a')] };
              expectedRequest = request;
              return coreTable.mutate(request);
            }
          }
        }
        const responses: Record<BoundaryMethod, unknown> = {
          get: objectResponse,
          getMany: arrayResponse,
          query: queryResponse,
          count: 17,
          openCursor: null,
          mutate: mutationResponse
        };
        expect(await invoke()).toBe(responses[method]);
        expect(observedReceiver).toBe(expectedReceiver);
        expect(observedRequest).toBe(expectedRequest);
        expect(calls).toBe(1);
        mode = requestedMode;
        failure = Object.freeze(new Error(`${method} ${mode}`));
        const caught = await rejection(invoke);
        expect(caught).toBe(mode === 'primitive' ? 'primitive rejection' : failure);
        expect(observedReceiver).toBe(expectedReceiver);
        expect(observedRequest).toBe(expectedRequest);
        expect(calls).toBe(2);
        expect(snapshotCrashDiagnostics(caught)).toEqual(mode === 'primitive' ? {} : pair(owner, operation));
      } finally {
        await dispose(target);
      }
    }
  );

  // A schema can still contain a historical store during an upgrade. Its name must
  // never become telemetry merely because it passed through the wallet middleware.
  it('does not guess an owner for a historical or unknown table', async () => {
    const target = database();
    target.version(3.4).stores({ transactionRequests: 'id', unrelated: 'id' });
    const failures = new Map<string, Error>();
    target.use({
      stack: 'dbcore',
      name: 'historical-table-failure',
      level: 10.5,
      create: down => ({
        ...down,
        table: name => {
          const table = down.table(name);
          if (name !== 'transactionRequests' && name !== 'unrelated') return table;
          const failure = new Error(name);
          failures.set(name, failure);
          return { ...table, get: () => Dexie.Promise.reject(failure) };
        }
      })
    });
    try {
      await target.open();
      for (const name of ['transactionRequests', 'unrelated']) {
        const caught = await rejection(() => target.table(name).get('a'));
        expect(caught).toBe(failures.get(name));
        expect(snapshotCrashDiagnostics(caught)).toEqual({});
      }
    } finally {
      await dispose(target);
    }
  });

  // Patching this real cursor's iterator makes fake-indexeddb emit a genuine continuation request error.
  // The successful first request distinguishes iteration observation from an open-only catch.
  // Dexie reconstructs UnknownError, so the public error and its native inner are pinned separately.
  it.each(owners)('labels a request error after a real $table cursor has opened', async ({ table, owner }) => {
    const target = database();
    const failure = new Error('iteration request failure');
    failure.name = 'UnknownError';
    let openSucceeded = false;
    let requestErrorSeen = false;
    const original = IDBObjectStore.prototype.openCursor;
    const spy = jest.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (
      this: IDBObjectStore,
      range,
      direction
    ) {
      const request = original.call(this, range, direction);
      if (this.transaction.db.name === target.name && this.name === table) {
        request.addEventListener(
          'success',
          () => {
            const cursor: unknown = request.result;
            if (cursor === null || typeof cursor !== 'object') return;
            openSucceeded = true;
            Object.defineProperty(cursor, '_iterate', {
              configurable: true,
              value: () => {
                throw failure;
              }
            });
          },
          { once: true }
        );
        request.addEventListener('error', () => {
          requestErrorSeen = request.error === failure;
        });
      }
      return request;
    });
    try {
      await seed(target, table);
      const caught = await rejection(() =>
        target
          .table(table)
          .filter(() => true)
          .toArray()
      );
      expect(openSucceeded).toBe(true);
      expect(requestErrorSeen).toBe(true);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({ name: 'UnknownError', inner: failure });
      expect(snapshotCrashDiagnostics(caught)).toMatchObject(pair(owner, 'cursor_iteration'));
    } finally {
      spy.mockRestore();
      await dispose(target);
    }
  });

  // next() dynamically reuses start(), while exhaustion installs a different start().
  // Restoring the observed method after either transition changes the cursor protocol.
  it.each(owners)('preserves $table cursor identity, next, early stop and exhaustion', async ({ table }) => {
    for (const instrumented of [false, true]) {
      const target = database(instrumented);
      let originalCursor: DBCoreCursor | null = null;
      let startReceiver: unknown;
      let startCallback: unknown;
      let unchangedMethods: unknown[] = [];
      target.use({
        stack: 'dbcore',
        name: 'cursor-identity-observer',
        level: 10.5,
        create: down => ({
          ...down,
          table: name => {
            const original = down.table(name);
            if (name !== table) return original;
            return {
              ...original,
              openCursor: request =>
                original.openCursor(request).then(cursor => {
                  originalCursor = cursor;
                  if (cursor !== null) {
                    unchangedMethods = [
                      cursor.next,
                      cursor.stop,
                      cursor.fail,
                      cursor.continue,
                      cursor.continuePrimaryKey,
                      cursor.advance
                    ];
                    const start = cursor.start;
                    cursor.start = function (callback) {
                      startReceiver = this;
                      startCallback = callback;
                      return start.call(this, callback);
                    };
                  }
                  return cursor;
                })
            };
          }
        })
      });
      try {
        await seed(target, table);
        await target.transaction('r', table, async () => {
          const cursor = await target.core.table(table).openCursor(cursorRequest(target, table));
          expect(cursor).toBe(originalCursor);
          if (cursor === null) throw new Error('Seeded cursor was empty');
          expect([
            cursor.next,
            cursor.stop,
            cursor.fail,
            cursor.continue,
            cursor.continuePrimaryKey,
            cursor.advance
          ]).toEqual(unchangedMethods);
          expect(cursor.key).toBe('a');
          expect(await cursor.next()).toBe(cursor);
          expect(cursor.key).toBe('b');
          const stopValue = { stopped: true };
          const visitor = () => cursor.stop(stopValue);
          expect(await cursor.start(visitor)).toBe(stopValue);
          expect(startReceiver).toBe(cursor);
          expect(startCallback).toBe(visitor);
          expect(() => cursor.continue()).toThrow('Cursor not stopped');

          const full = await target.core.table(table).openCursor(cursorRequest(target, table));
          if (full === null) throw new Error('Seeded cursor was empty');
          const keys: unknown[] = [];
          await full.start(() => {
            keys.push(full.key);
            full.continue();
          });
          expect(keys).toEqual(['a', 'b', 'c']);
          expect(full.done).toBe(true);
          const exhaustedStart = full.start;
          expect(() => full.start(() => undefined)).toThrow('Cursor behind last entry');
          expect(full.start).toBe(exhaustedStart);
          expect(() => full.next()).toThrow('Cursor behind last entry');
        });
        await target.table(table).clear();
        await target.transaction('r', table, async () => {
          expect(await target.core.table(table).openCursor(cursorRequest(target, table))).toBeNull();
        });
      } finally {
        await dispose(target);
      }
    }
  });

  // Each failure is caught before the transaction finishes, so no detached observer
  // may replace its identity or leave an abandoned rejection behind.
  it.each(
    owners.flatMap(owner => ['visitor', 'continuation', 'fail', 'start', 'rejection'].map(kind => ({ ...owner, kind })))
  )('preserves and labels $table cursor $kind errors', async ({ table, owner, kind }) => {
    const target = database();
    const failure = Object.freeze(new Error(`cursor ${kind}`));
    let observedCursor: DBCoreCursor | null = null;
    let dataReads = 0;
    target.use({
      stack: 'dbcore',
      name: 'cursor-error-control',
      level: 10.5,
      create: down => ({
        ...down,
        table: name => {
          const original = down.table(name);
          if (name !== table) return original;
          return {
            ...original,
            openCursor: request =>
              original.openCursor(request).then(cursor => {
                observedCursor = cursor;
                if (cursor !== null && (kind === 'start' || kind === 'rejection')) {
                  // These hostile accessors catch a wrapper that spreads or examines storage data.
                  const unread = () => {
                    dataReads++;
                    throw failure;
                  };
                  for (const property of ['key', 'primaryKey', 'value']) {
                    Object.defineProperty(cursor, property, {
                      configurable: true,
                      get: unread
                    });
                  }
                  cursor.start = () => {
                    if (kind === 'start') throw failure;
                    return Dexie.Promise.reject(failure);
                  };
                }
                return cursor;
              })
          };
        }
      })
    });
    try {
      await seed(target, table);
      await target.transaction('r', table, async () => {
        const cursor = await target.core.table(table).openCursor(cursorRequest(target, table));
        expect(cursor).toBe(observedCursor);
        if (cursor === null) throw new Error('Seeded cursor was empty');
        const caught = await rejection(() =>
          cursor.start(() => {
            if (kind === 'visitor') throw failure;
            if (kind === 'continuation')
              cursor.continue = () => {
                throw failure;
              };
            if (kind === 'fail') cursor.fail(failure);
            else cursor.continue();
          })
        );
        expect(caught).toBe(failure);
        expect(dataReads).toBe(0);
        expect(snapshotCrashDiagnostics(caught)).toEqual(pair(owner, 'cursor_iteration'));
      });
    } finally {
      await dispose(target);
    }
  });

  // DBCore resolves partial failures; rejecting its response would suppress Dexie's
  // own aggregation and change which otherwise successful rows are committed.
  it.each(owners)(
    'annotates resolved $table mutation failures and returns the identical response',
    async ({ table, owner }) => {
      const target = database();
      let originalResponse: DBCoreMutateResponse | undefined;
      let originalResults: unknown;
      let originalFailureMap: unknown;
      let originalFailures: Error[] = [];
      target.use({
        stack: 'dbcore',
        name: 'mutation-response-observer',
        level: 10.5,
        create: down => ({
          ...down,
          table: name => {
            const original = down.table(name);
            if (name !== table) return original;
            return {
              ...original,
              mutate: request =>
                original.mutate(request).then(response => {
                  originalResponse = response;
                  originalResults = response.results;
                  originalFailureMap = response.failures;
                  originalFailures = Object.values(response.failures);
                  return response;
                })
            };
          }
        })
      });
      try {
        await seed(target, table);
        const response = await target.transaction('rw', table, tx =>
          target.core.table(table).mutate({ type: 'add', trans: tx.idbtrans, values: [row('a'), row('d'), row('b')] })
        );
        expect(response).toBe(originalResponse);
        expect(response.results).toBe(originalResults);
        expect(response.failures).toBe(originalFailureMap);
        Object.values(response.failures).forEach((failure, index) => expect(failure).toBe(originalFailures[index]));
        expect(response.numFailures).toBe(2);
        expect(Object.keys(response.failures)).toEqual(['0', '2']);
        expect(response.results).toEqual([undefined, 'd', undefined]);
        expect(await target.table(table).count()).toBe(4);
        for (const failure of Object.values(response.failures)) {
          expect(failure.name).toBe('ConstraintError');
          expect(snapshotCrashDiagnostics(failure)).toEqual(pair(owner, 'mutate'));
        }
      } finally {
        await dispose(target);
      }
    }
  );

  it('observes at most one storage error per bulk partial mutation while annotating every failure', async () => {
    const target = database();
    const table = Table.Transactions;
    const constraint = new DOMException('Constraint violated', 'ConstraintError');
    const quota1 = new DOMException('Quota exceeded 1', 'QuotaExceededError');
    const quota2 = new DOMException('Quota exceeded 2', 'QuotaExceededError');
    target.use({
      stack: 'dbcore',
      name: 'multi-quota-response',
      level: 10.5,
      create: down => ({
        ...down,
        table: name => {
          const original = down.table(name);
          if (name !== table) return original;
          return {
            ...original,
            mutate: request =>
              original.mutate(request).then(response => {
                if (request.type === 'add' && request.values.some(value => (value as { id?: string }).id === 'd')) {
                  response.failures[0] = constraint;
                  response.failures[1] = quota1;
                  response.failures[2] = quota2;
                  response.numFailures = 3;
                }
                return response;
              })
          };
        }
      })
    });
    try {
      await seed(target, table);
      await withRecoveryJournal(async changed => {
        const reportSpy = jest.mocked(storageRecoveryDiagnostics.reportWalletStorageUnavailable);
        reportSpy.mockClear();
        reportSpy.mockImplementation(() => {});
        try {
          await target.transaction('rw', table, tx =>
            target.core.table(table).mutate({ type: 'add', trans: tx.idbtrans, values: [row('d'), row('e'), row('f')] })
          );
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(snapshotCrashDiagnostics(constraint)).toEqual(pair('wallet_transactions', 'mutate'));
          expect(snapshotCrashDiagnostics(quota1)).toEqual(pair('wallet_transactions', 'mutate'));
          expect(snapshotCrashDiagnostics(quota2)).toEqual(pair('wallet_transactions', 'mutate'));
          expect(reportSpy).toHaveBeenCalledTimes(1);
          expect(reportSpy).toHaveBeenCalledWith('dexie_storage_error', {
            site: 'dexie_middleware',
            storageOwner: 'wallet_transactions',
            storageOperation: 'mutate',
            kind: 'quota'
          });
          expect(changed).toHaveBeenCalledTimes(1);
        } finally {
          const actual = jest.requireActual<typeof import('lib/telemetry/storage-recovery-diagnostics')>(
            'lib/telemetry/storage-recovery-diagnostics'
          );
          reportSpy.mockImplementation(actual.reportWalletStorageUnavailable);
          reportSpy.mockClear();
        }
      });
    } finally {
      await dispose(target);
    }
  });

  it('reports a quota failure in a resolved partial mutation without rolling back successful writes', async () => {
    const target = database();
    const table = Table.Transactions;
    const quota = new DOMException('The IndexedDB write could not fit', 'QuotaExceededError');
    let originalResponse: DBCoreMutateResponse | undefined;
    target.use({
      stack: 'dbcore',
      name: 'partial-quota-response',
      level: 10.5,
      create: down => ({
        ...down,
        table: name => {
          const original = down.table(name);
          if (name !== table) return original;
          return {
            ...original,
            mutate: request =>
              original.mutate(request).then(response => {
                if (response.numFailures) {
                  response.failures[0] = quota;
                  originalResponse = response;
                }
                return response;
              })
          };
        }
      })
    });
    try {
      await seed(target, table);
      await withRecoveryJournal(async changed => {
        const reportSpy = jest.mocked(storageRecoveryDiagnostics.reportWalletStorageUnavailable);
        reportSpy.mockClear();
        reportSpy.mockImplementation(() => {});
        try {
          const response = await target.transaction('rw', table, tx =>
            target.core.table(table).mutate({ type: 'add', trans: tx.idbtrans, values: [row('a'), row('d'), row('b')] })
          );
          expect(response).toBe(originalResponse);
          expect(response.failures[0]).toBe(quota);
          expect(response.failures[2]?.name).toBe('ConstraintError');
          expect(response.numFailures).toBe(2);
          expect(await target.table(table).get('d')).toMatchObject(row('d'));
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(snapshotCrashDiagnostics(quota)).toEqual(pair('wallet_transactions', 'mutate'));
          expect(reportSpy).toHaveBeenCalledWith('dexie_storage_error', {
            site: 'dexie_middleware',
            storageOwner: 'wallet_transactions',
            storageOperation: 'mutate',
            kind: 'quota'
          });
          expect(changed).toHaveBeenCalledTimes(1);
        } finally {
          const actual = jest.requireActual<typeof import('lib/telemetry/storage-recovery-diagnostics')>(
            'lib/telemetry/storage-recovery-diagnostics'
          );
          reportSpy.mockImplementation(actual.reportWalletStorageUnavailable);
          reportSpy.mockClear();
        }
      });
    } finally {
      await dispose(target);
    }
  });

  // The uninstrumented control pins Dexie's public reconstruction, including primary
  // key-changing modify failures, partial bulk commits and explicitly consumed errors.
  it.each(owners)(
    'preserves $table scalar, BulkError and ModifyError public semantics and rollback',
    async ({ table, owner }) => {
      const outcomes: unknown[] = [];
      const ownedFailures: unknown[] = [];
      for (const instrumented of [false, true]) {
        const target = database(instrumented);
        try {
          await seed(target, table);
          const scalar = await rejection(() => target.table(table).add(row('a')));
          const bulk = await rejection(() => target.table(table).bulkAdd([row('a'), row('d'), row('b')]));
          const keyPath = table === Table.Transactions ? 'id' : 'accountId';
          const modify = await rejection(() =>
            target
              .table(table)
              .where(keyPath)
              .anyOf('a', 'c')
              .modify({ [keyPath]: 'b' })
          );
          expect(scalar).toBeInstanceOf(Dexie.ConstraintError);
          expect(bulk).toBeInstanceOf(Dexie.BulkError);
          expect(modify).toBeInstanceOf(Dexie.ModifyError);
          if (
            !(scalar instanceof Dexie.ConstraintError) ||
            !(bulk instanceof Dexie.BulkError) ||
            !(modify instanceof Dexie.ModifyError)
          ) {
            throw new Error('Unexpected public mutation error');
          }
          expect(scalar.inner).toMatchObject({ name: 'ConstraintError' });
          expect(bulk.failures.map(error => error.name)).toEqual(['ConstraintError', 'ConstraintError']);
          expect(bulk.failuresByPos[0]).toBe(bulk.failures[0]);
          expect(bulk.failuresByPos[2]).toBe(bulk.failures[1]);
          expect(modify.successCount).toBe(1);
          expect(modify.failedKeys).toEqual([]);
          const rollback = await rejection(() =>
            target.transaction('rw', table, async () => {
              await target.table(table).add(row('rolled-back'));
              await target.table(table).bulkAdd([row('a'), row('also-rolled-back')]);
            })
          );
          expect(rollback).toBeInstanceOf(Dexie.BulkError);
          expect(await target.table(table).get('rolled-back')).toBeUndefined();
          expect(await target.table(table).get('also-rolled-back')).toBeUndefined();
          let consumed = false;
          await target.transaction('rw', table, async () => {
            await target.table(table).add(row('consumed-success'));
            await target
              .table(table)
              .add(row('a'))
              .catch(() => {
                consumed = true;
              });
          });
          expect(consumed).toBe(true);
          const consumedRow = await target.table(table).get('consumed-success');
          expect(consumedRow).toMatchObject(row('consumed-success'));
          expect(consumedRow).not.toHaveProperty('badgeEvidenceRevision');
          const rows = await target.table(table).toArray();
          outcomes.push({
            scalar: scalar.name,
            inner: scalar.inner.name,
            bulk: bulk.name,
            failures: bulk.failures.map(error => error.name),
            modify: modify.name,
            modifyFailures: modify.failures.map((error: unknown) => (error instanceof Error ? error.name : error)),
            successCount: modify.successCount,
            failedKeys: modify.failedKeys,
            rows
          });
          if (instrumented) {
            for (const error of [scalar, bulk, modify, rollback]) {
              ownedFailures.push(error);
            }
          }
        } finally {
          await dispose(target);
        }
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      for (const error of ownedFailures) expect(snapshotCrashDiagnostics(error)).toEqual(pair(owner, 'mutate'));
    }
  );

  // Failure entries are the only storage-bearing mutation response fields needed.
  // Hostile request/result accessors fail before a diagnostic assertion can hide a leak.
  it.each(owners)(
    'does not read $table mutation keys, rows or successful results for diagnostics',
    async ({ table, owner }) => {
      const target = database();
      const failure = Object.freeze(new Error('mutation entry'));
      let forbiddenReads = 0;
      function forbidden(): never {
        forbiddenReads++;
        throw new Error('Storage contents were inspected');
      }
      const response: DBCoreMutateResponse = {
        numFailures: 1,
        failures: { 0: failure },
        get lastResult() {
          return forbidden();
        },
        get results() {
          return forbidden();
        }
      };
      target.use({
        stack: 'dbcore',
        name: 'mutation-content-trap',
        level: 10.5,
        create: down => ({
          ...down,
          table: name => {
            const original = down.table(name);
            return name === table ? { ...original, mutate: () => Dexie.Promise.resolve(response) } : original;
          }
        })
      });
      try {
        await target.open();
        const request: Parameters<DBCoreTable['mutate']>[0] = {
          type: 'put',
          trans: target.core.transaction([table], 'readwrite'),
          get keys() {
            return forbidden();
          },
          get values() {
            return forbidden();
          }
        };
        expect(await target.core.table(table).mutate(request)).toBe(response);
        expect(forbiddenReads).toBe(0);
        expect(snapshotCrashDiagnostics(failure)).toEqual(pair(owner, 'mutate'));
      } finally {
        await dispose(target);
      }
    }
  );

  // Validation throws before the backend insert. An observer placed below that check
  // would miss it; using a creating hook would instead add replacement reads.
  it('labels insertion validation without adding storage reads or writing a partial batch', async () => {
    const target = database();
    const reads: string[] = [];
    target.use({
      stack: 'dbcore',
      name: 'insertion-read-observer',
      level: 1,
      create: down => ({
        ...down,
        table: name => {
          const original = down.table(name);
          return {
            ...original,
            get: request => {
              reads.push('get');
              return original.get(request);
            },
            getMany: request => {
              reads.push('getMany');
              return original.getMany(request);
            },
            query: request => {
              reads.push('query');
              return original.query(request);
            },
            count: request => {
              reads.push('count');
              return original.count(request);
            },
            openCursor: request => {
              reads.push('cursor');
              return original.openCursor(request);
            }
          };
        }
      })
    });
    try {
      await target.open();
      const table = target.table<Record<string, unknown>, string>(Table.Transactions);
      const invalid = { id: 'unplaceable', accountId: 'a', status: 0 };
      const failure = await rejection(() => table.add(invalid));
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: 'transaction unplaceable has an unplaceable initiatedAt' });
      expect(reads).toEqual([]);
      const bulk = await rejection(() => table.bulkAdd([row('valid'), invalid]));
      expect(reads).toEqual([]);
      await table.add(row('inserted'));
      await table.bulkAdd([row('second'), row('third')]);
      expect(reads).toEqual([]);
      expect(await table.get('unplaceable')).toBeUndefined();
      expect(await table.get('valid')).toBeUndefined();
      for (const error of [failure, bulk]) {
        expect(snapshotCrashDiagnostics(error)).toEqual(pair('wallet_transactions', 'mutate'));
      }
    } finally {
      await dispose(target);
    }
  });

  // Store lists belong to transaction creation, before an individual table request
  // exists. Ambiguous lists must stay database-owned rather than pick the first store.
  it.each([
    { stores: [Table.Transactions], owner: 'wallet_transactions' },
    { stores: [Table.SpendingLimits], owner: 'wallet_limits' },
    { stores: [Table.Transactions, Table.SpendingLimits], owner: 'wallet_database' },
    { stores: [], owner: 'wallet_database' },
    { stores: ['unknown'], owner: 'wallet_database' }
  ])(
    'labels transaction creation for $stores after open and preserves backend arguments',
    async ({ stores, owner }) => {
      const target = database();
      const originalTransaction = IDBDatabase.prototype.transaction;
      const failure = Object.freeze(new Error('backend transaction creation'));
      let failCreation = false;
      let backendTransaction: IDBTransaction | undefined;
      let backendReceiver: unknown;
      let backendArguments: unknown[] = [];
      // DBCore binds this method during open, so the observer is installed before opening.
      const transactionSpy = jest.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
        this: IDBDatabase,
        names,
        mode,
        config
      ) {
        if (this.name === target.name) {
          backendReceiver = this;
          backendArguments = [names, mode, config];
          if (failCreation) throw failure;
        }
        const result = originalTransaction.call(this, names, mode, config);
        if (this.name === target.name) backendTransaction = result;
        return result;
      });
      try {
        await target.open();
        const backend = target.backendDB();
        const options: NonNullable<Parameters<DBCore['transaction']>[2]> = { durability: 'relaxed' };
        const successful = target.core.transaction([Table.Transactions], 'readonly');
        expect(successful).toBe(backendTransaction);
        failCreation = true;
        const caught = await rejection(() => target.core.transaction(stores, 'readwrite', options));
        expect(caught).toBe(failure);
        expect(backendReceiver).toBe(backend);
        const backendStores = stores.includes(Table.Transactions)
          ? [...stores, Table.RewardsTransactionRevision]
          : stores;
        expect(backendArguments).toEqual([backendStores, 'readwrite', options]);
        expect(snapshotCrashDiagnostics(caught)).toEqual({ storageOwner: owner, storageOperation: 'transaction' });
      } finally {
        transactionSpy.mockRestore();
        await dispose(target);
      }
    }
  );

  // An implicit open is reconstructed again as DatabaseClosedError by Dexie.
  // Observing only the caller's table request would overwrite the open provenance.
  it.each(['explicit', 'implicit'])(
    'labels an %s open failure without affecting another instance or globals',
    async mode => {
      const target = database();
      const control = database(false);
      const factory = Dexie.dependencies.indexedDB;
      if (factory === undefined) throw new Error('fake-indexeddb is unavailable');
      const originalOpen = factory.open;
      const prototypeOpen = Dexie.prototype.open;
      const prototypeTransaction = Dexie.prototype.transaction;
      const rejectionMapper: unknown = Reflect.get(Dexie.Promise, 'rejectionMapper');
      const failure = new Error('backend open failure');
      failure.name = 'UnknownError';
      const spy = jest.spyOn(factory, 'open').mockImplementation(function (this: IDBFactory, name, version) {
        if (name === target.name) throw failure;
        return originalOpen.call(this, name, version);
      });
      try {
        const caught = await rejection(() =>
          mode === 'explicit' ? target.open() : target.table(Table.Transactions).get('a')
        );
        const expectedClass = mode === 'explicit' ? Dexie.UnknownError : Dexie.DatabaseClosedError;
        const expectedInner = mode === 'explicit' ? failure : { name: 'UnknownError', inner: failure };
        expect(caught).toBeInstanceOf(expectedClass);
        expect(caught).toMatchObject({ inner: expectedInner });
        expect(await control.open()).toBe(control);
        expect(Dexie.prototype.open).toBe(prototypeOpen);
        expect(Dexie.prototype.transaction).toBe(prototypeTransaction);
        expect(Reflect.get(Dexie.Promise, 'rejectionMapper')).toBe(rejectionMapper);
        expect(snapshotCrashDiagnostics(caught)).toEqual(pair('wallet_database', 'open'));
        expect(snapshotCrashDiagnostics(new Error('unrelated'))).toEqual({});
      } finally {
        spy.mockRestore();
        await dispose(target);
        await dispose(control);
      }
    }
  );

  it('reports a quota failure when Dexie cannot open the wallet database', async () => {
    const target = database();
    const factory = Dexie.dependencies.indexedDB;
    if (factory === undefined) throw new Error('fake-indexeddb is unavailable');
    const original = factory.open;
    const quota = new DOMException('The IndexedDB open could not fit', 'QuotaExceededError');
    const spy = jest.spyOn(factory, 'open').mockImplementation(function (this: IDBFactory, name, version) {
      if (name === target.name) throw quota;
      return original.call(this, name, version);
    });
    try {
      await withRecoveryJournal(async changed => {
        const reportSpy = jest.mocked(storageRecoveryDiagnostics.reportWalletStorageUnavailable);
        reportSpy.mockClear();
        reportSpy.mockImplementation(() => {});
        try {
          const caught = await rejection(() => target.open());
          expect(caught).toBeInstanceOf(Dexie.QuotaExceededError);
          expect(caught).toMatchObject({ inner: quota });
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(snapshotCrashDiagnostics(caught)).toEqual(pair('wallet_database', 'open'));
          expect(reportSpy).toHaveBeenCalledWith('dexie_storage_error', {
            site: 'dexie_open',
            storageOwner: 'wallet_database',
            storageOperation: 'open',
            kind: 'quota'
          });
          expect(changed).toHaveBeenCalledTimes(1);
        } finally {
          const actual = jest.requireActual<typeof import('lib/telemetry/storage-recovery-diagnostics')>(
            'lib/telemetry/storage-recovery-diagnostics'
          );
          reportSpy.mockImplementation(actual.reportWalletStorageUnavailable);
          reportSpy.mockClear();
        }
      });
    } finally {
      spy.mockRestore();
      await dispose(target);
    }
  });

  it('classifies standalone Table.Recovery transaction throws and aborts as dexie_generation', async () => {
    const target = database();
    const syncQuota = new DOMException('Quota exceeded creating recovery transaction', 'QuotaExceededError');
    const abortQuota = new DOMException('Quota exceeded committing recovery transaction', 'QuotaExceededError');
    let mode: 'sync' | 'abort' = 'sync';
    target.use({
      stack: 'dbcore',
      name: 'recovery-tx-failure',
      level: 10.5,
      create: down => ({
        ...down,
        transaction(stores, txMode, options) {
          if (stores.length === 1 && stores[0] === Table.Recovery) {
            if (mode === 'sync') throw syncQuota;
            const tx = down.transaction(stores, txMode, options);
            Object.defineProperty(tx, 'error', { configurable: true, get: () => abortQuota });
            return tx;
          }
          return down.transaction(stores, txMode, options);
        }
      })
    });
    try {
      await target.open();
      await withRecoveryJournal(async changed => {
        const reportSpy = jest.mocked(storageRecoveryDiagnostics.reportWalletStorageUnavailable);
        reportSpy.mockClear();
        reportSpy.mockImplementation(() => {});
        try {
          await expect(
            target.transaction('rw', Table.Recovery, async () => {
              await target.table(Table.Recovery).get('wallet');
            })
          ).rejects.toMatchObject({ inner: syncQuota });
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(reportSpy).toHaveBeenLastCalledWith('dexie_storage_error', {
            site: 'dexie_generation',
            storageOwner: 'wallet_database',
            storageOperation: 'transaction',
            kind: 'quota'
          });
          expect(changed).toHaveBeenCalledTimes(1);

          reportSpy.mockClear();
          mode = 'abort';
          await expect(
            target.transaction('rw', Table.Recovery, async tx => {
              tx.abort();
            })
          ).rejects.toThrow();
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(reportSpy).toHaveBeenLastCalledWith('dexie_storage_error', {
            site: 'dexie_generation',
            storageOwner: 'wallet_database',
            storageOperation: 'transaction',
            kind: 'quota'
          });
          expect(changed).toHaveBeenCalledTimes(2);
        } finally {
          const actual = jest.requireActual<typeof import('lib/telemetry/storage-recovery-diagnostics')>(
            'lib/telemetry/storage-recovery-diagnostics'
          );
          reportSpy.mockImplementation(actual.reportWalletStorageUnavailable);
          reportSpy.mockClear();
        }
      });
    } finally {
      await dispose(target);
    }
  });

  // Closing explicitly disables auto-open. Diagnostics must not manufacture an
  // observed open failure when Dexie refuses the call without trying to open.
  it('preserves explicit, concurrent, implicit, reopen and upgrade behavior', async () => {
    for (const instrumented of [false, true]) {
      const target = database(instrumented);
      try {
        const [first, second] = await Promise.all([target.open(), target.open()]);
        expect(first).toBe(target);
        expect(second).toBe(target);
        target.close();
        expect(await target.open()).toBe(target);
        target.close();
        await expect(target.table(Table.Transactions).get('missing')).rejects.toBeInstanceOf(Dexie.DatabaseClosedError);
        const closed = await rejection(() => target.table(Table.Transactions).get('missing'));
        expect(snapshotCrashDiagnostics(closed)).toEqual({});
        await target.open();
        await target.table(Table.Transactions).add(row('kept'));
        target.close();
        let upgrades = 0;
        target
          .version(target.verno + 1)
          .stores({ [Table.Transactions]: TRANSACTIONS_V2_STORE })
          .upgrade(async tx => {
            upgrades++;
            await tx.table(Table.Transactions).add(row('upgraded'));
          });
        expect(await target.open()).toBe(target);
        expect(upgrades).toBe(1);
        expect(await target.table(Table.Transactions).count()).toBe(2);
      } finally {
        await dispose(target);
      }
    }
    const implicit = database();
    try {
      expect(await implicit.table(Table.Transactions).get('missing')).toBeUndefined();
      expect(implicit.isOpen()).toBe(true);
    } finally {
      await dispose(implicit);
    }
  });

  // This pre-annotation is a preservation fixture, not the positive open-boundary
  // proof: an upgrade's known failing table is more precise than its enclosing open.
  it('retains a table-owned rejection escaping a failed upgrade', async () => {
    const target = database();
    const failure = Object.freeze(new Error('upgrade mutation'));
    annotateCrash(failure, pair('wallet_limits', 'mutate'));
    try {
      await target.open();
      target.close();
      target
        .version(target.verno + 1)
        .stores({ [Table.SpendingLimits]: SPENDING_LIMITS_V19_STORE })
        .upgrade(() => {
          throw failure;
        });
      const caught = await rejection(() => target.open());
      expect(caught).toBe(failure);
      expect(snapshotCrashDiagnostics(caught)).toEqual(pair('wallet_limits', 'mutate'));
    } finally {
      await dispose(target);
    }
  });
});

describe('bounded transaction history', () => {
  const historyRow = (id: string, overrides: Partial<ITransaction> = {}): ITransaction => ({
    id,
    type: 'send',
    accountId: 'acc-1',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    displayIcon: 'SEND',
    faucetId: 'f1',
    ...overrides
  });

  // The legacy full read sorts by `(completedAt || initiatedAt)` and keeps primary-key order on ties.
  const legacyHistoryOrder = (rows: readonly ITransaction[], includeFailed: boolean): ITransaction[] =>
    rows
      .filter(tx => {
        const statusMatches =
          tx.status === ITransactionStatus.Completed ||
          (includeFailed && (tx.status === ITransactionStatus.Failed || tx.status === ITransactionStatus.Unconfirmed));
        if (!statusMatches || !compareAccountIds(tx.accountId, 'acc-1')) return false;
        return (
          tx.faucetId === 'f1' ||
          (tx.type === 'swap' && tx.extraInputs?.requestedFaucetId === 'f1') ||
          tx.assetTotals?.some(total => total.faucetId === 'f1') === true
        );
      })
      .sort(
        (a, b) =>
          (a.completedAt || a.initiatedAt) - (b.completedAt || b.initiatedAt) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );

  it('merges the completedAt and initiatedAt indexes in the legacy order', async () => {
    const name = `history-index-page-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const isolated = createSchemaFor(name);
    const rows = [
      historyRow('neg', { completedAt: -5, initiatedAt: 100 }),
      historyRow('miss', { initiatedAt: 10 }),
      historyRow('zero-a', {
        type: 'consume',
        faucetId: 'other',
        initiatedAt: 10,
        completedAt: 0,
        assetTotals: [{ faucetId: 'f1', amount: 1n }]
      }),
      historyRow('zero-b', {
        type: 'swap',
        faucetId: 'f2',
        initiatedAt: 10,
        completedAt: 0,
        extraInputs: { requestedFaucetId: 'f1' }
      }),
      historyRow('fail', { status: ITransactionStatus.Failed, initiatedAt: 1, completedAt: 15 }),
      historyRow('fall-20', { initiatedAt: 20, completedAt: 0 }),
      historyRow('prim', { initiatedAt: 1, completedAt: 20 }),
      historyRow('tie-a', { initiatedAt: 3, completedAt: 20 }),
      historyRow('tie-b', { initiatedAt: 50, completedAt: 20 }),
      historyRow('unconf', {
        status: ITransactionStatus.Unconfirmed,
        accountId: 'acc-1_tag',
        initiatedAt: 30,
        completedAt: 30
      }),
      historyRow('other-acct', { accountId: 'acc-2', initiatedAt: 1, completedAt: 1 }),
      historyRow('other-tok', { faucetId: 'f2', initiatedAt: 12, completedAt: 12 }),
      historyRow('queued', { status: ITransactionStatus.Queued, initiatedAt: 16, completedAt: 16 }),
      historyRow('newer-wrong', { faucetId: 'f2', initiatedAt: 90, completedAt: 90 }),
      historyRow('newer-other', { accountId: 'acc-2', initiatedAt: 100, completedAt: 100 })
    ];
    try {
      await isolated.open();
      const table = isolated.table<ITransaction, string>(Table.Transactions);
      expect(table.schema.idxByName.completedAt).toBeDefined();
      expect(table.schema.idxByName.initiatedAt).toBeDefined();
      await table.bulkAdd(rows);
      const legacy = legacyHistoryOrder(rows, true).map(tx => tx.id);
      expect(legacy).toEqual([
        'neg',
        'miss',
        'zero-a',
        'zero-b',
        'fail',
        'fall-20',
        'prim',
        'tie-a',
        'tie-b',
        'unconf'
      ]);

      const openCursor = jest.spyOn(table.core, 'openCursor');
      const request = { accountId: 'acc-1', tokenId: 'f1', includeFailed: true };
      const newest = await getCompletedTransactionsPage({ ...request, fromEnd: true, limit: 3 }, table);
      const older = await getCompletedTransactionsPage({ ...request, limit: 3, cursor: newest.nextCursor }, table);
      const rest = await getCompletedTransactionsPage({ ...request, limit: 10, cursor: older.nextCursor }, table);
      const seen = [...newest.transactions, ...older.transactions, ...rest.transactions].map(tx => tx.id);

      expect(newest.transactions.map(tx => tx.id)).toEqual(['unconf', 'tie-b', 'tie-a']);
      expect(newest.rawCount).toBe(3);
      expect(newest.hasMore).toBe(true);
      expect(newest.nextCursor).toEqual({
        effectiveTimestamp: 20,
        transactionId: 'tie-a',
        status: ITransactionStatus.Completed,
        initiatedAt: 3
      });
      expect(older.transactions.map(tx => tx.id)).toEqual(['prim', 'fall-20', 'fail']);
      expect(older.nextCursor).toEqual({
        effectiveTimestamp: 15,
        transactionId: 'fail',
        status: ITransactionStatus.Failed,
        initiatedAt: 1
      });
      expect(rest.hasMore).toBe(false);
      expect(rest.rawCount).toBe(4);
      expect([...seen].reverse()).toEqual(legacy);

      const completedOnly = await getCompletedTransactionsPage(
        { accountId: 'acc-1', tokenId: 'f1', includeFailed: false, fromEnd: true, limit: 20 },
        table
      );
      expect(completedOnly.transactions.map(tx => tx.id)).toEqual(
        legacyHistoryOrder(rows, false)
          .map(tx => tx.id)
          .reverse()
      );
      expect(completedOnly.hasMore).toBe(false);

      const names = openCursor.mock.calls
        .map(call => call[0].query.index.name)
        .filter((name): name is string => typeof name === 'string');
      expect(names).toContain('completedAt');
      expect(names).toContain('initiatedAt');
      expect(names.every(name => name === 'completedAt' || name === 'initiatedAt')).toBe(true);
    } finally {
      isolated.close();
      await Dexie.delete(name);
    }
  });
});

describe('verified wallet storage generation', () => {
  const accountId = 'recovery-account';
  const sameAccount = (id: string) => id === accountId;
  const assertCurrent = () => {};
  const row: ITransaction = {
    id: 'retained-transfer',
    accountId,
    type: 'send',
    status: ITransactionStatus.Completed,
    initiatedAt: 10,
    displayIcon: 'SEND',
    spentUsd: 20n
  };
  const config = (limit: string) => ({ accountId, limit, revision: `limit-${limit}`, createdAt: 10, updatedAt: 10 });
  const currentGeneration = 'active-generation';
  const savedGeneration = 'saved-generation';
  const sent = {
    attemptId: 'submitted-attempt',
    transactionId: 'submitted-transaction',
    source: 'stage',
    capturedAt: 10
  } as const;
  const landing = {
    attemptId: sent.attemptId,
    boundTransactionId: sent.transactionId,
    proof: { kind: 'commitment' }
  } as const;

  beforeEach(async () => {
    await db.table(Table.Recovery).clear();
    await transactions.clear();
    await spendingLimits.clear();
    await writeWalletStoreGeneration(currentGeneration);
  });

  afterEach(async () => {
    await db.table(Table.Recovery).clear();
    await transactions.clear();
    await spendingLimits.clear();
  });

  it.each([
    ['25', '75'],
    ['75', '25']
  ])('recovers the verified generation while keeping the lower of caps %s and %s', async (live, saved) => {
    await spendingLimits.add(config(live));
    await expect(writeWalletStoreGeneration(savedGeneration)).rejects.toThrow('Wallet storage generation changed');

    await expect(
      restoreRecoveryTransfers([row], [config(saved)], sameAccount, assertCurrent, {
        observed: currentGeneration,
        verified: savedGeneration,
        spendingSince: 0
      })
    ).resolves.toEqual({ limits: [config('25')], transfers: [row] });
    await expect(readWalletStoreGeneration()).resolves.toBe(savedGeneration);
    await expect(transactions.get(row.id)).resolves.toMatchObject({
      status: ITransactionStatus.Completed,
      spentUsd: 20n,
      restoredFromBackup: true,
      retainedRecoverySpend: true
    });
    await expect(spendingLimits.get(accountId)).resolves.toEqual(config('25'));
  });

  it('refuses recovery when its observed generation is no longer active', async () => {
    await expect(
      restoreRecoveryTransfers([row], [config('25')], sameAccount, assertCurrent, {
        observed: undefined,
        verified: savedGeneration,
        spendingSince: 0
      })
    ).rejects.toThrow(WalletStorageUnavailableError);

    await expect(transactions.get(row.id)).resolves.toBeUndefined();
    await expect(spendingLimits.get(accountId)).resolves.toBeUndefined();
    await expect(readWalletStoreGeneration()).resolves.toBe(currentGeneration);
  });

  it.each([ITransactionStatus.Completed, ITransactionStatus.Failed])(
    'applies freshly verified transfer status %s when its live attempt survived in the same generation',
    async status => {
      const live = { ...row, status: ITransactionStatus.Unconfirmed, attemptId: 'submitted-attempt' };
      const covered = {
        ...live,
        status,
        completedAt: 20,
        mayHaveSubmitted: true,
        submitEvidence: [sent],
        ...(status === ITransactionStatus.Completed ? { transactionId: sent.transactionId } : { neverCommittedAt: 20 })
      };
      const unverified = { ...covered, id: 'snapshot-only-history' };
      const generation = {
        observed: currentGeneration,
        verified: currentGeneration,
        spendingSince: 0,
        verifiedTransfers: new Map([[row.id, status === ITransactionStatus.Completed ? landing : undefined]])
      };
      await transactions.bulkAdd([live, { ...live, id: unverified.id }]);

      await restoreRecoveryTransfers([covered, unverified], [], sameAccount, assertCurrent, generation);

      await expect(transactions.get(row.id)).resolves.toMatchObject(covered);
      await expect(transactions.get(unverified.id)).resolves.toMatchObject({ status: ITransactionStatus.Unconfirmed });
    }
  );

  it.each([{ attemptId: 'later-attempt' }, { submitEvidence: [{ ...sent, transactionId: 'different-transaction' }] }])(
    'refuses a rebuilt outcome if the live attempt or submit evidence has diverged',
    async changed => {
      const live = { ...row, status: ITransactionStatus.Unconfirmed, attemptId: 'submitted-attempt', ...changed };
      const verified = {
        ...row,
        attemptId: 'submitted-attempt',
        mayHaveSubmitted: true,
        submitEvidence: [sent]
      };
      const generation = {
        observed: currentGeneration,
        verified: currentGeneration,
        spendingSince: 0,
        verifiedTransfers: new Map([[row.id, landing]])
      };
      await transactions.add(live);

      await expect(restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation)).rejects.toThrow(
        WalletStorageUnavailableError
      );
      await expect(transactions.get(row.id)).resolves.toMatchObject(live);
    }
  );

  it.each([undefined, 'relayed'] as const)(
    'restores a proven private note delivery target without erasing a recorded %s outcome',
    async noteDelivery => {
      const noteId = '0x1234';
      const live: ITransaction = {
        ...row,
        status: ITransactionStatus.Unconfirmed,
        attemptId: sent.attemptId,
        noteType: NoteTypeEnum.Private,
        noteDelivery,
        ...(noteDelivery ? { outputNoteIds: [noteId] } : {})
      };
      const verified = {
        ...live,
        status: ITransactionStatus.Completed,
        transactionId: sent.transactionId,
        mayHaveSubmitted: true,
        submitEvidence: [{ ...sent, outputNoteIds: [noteId] }]
      };
      const generation = {
        observed: currentGeneration,
        verified: currentGeneration,
        spendingSince: 0,
        verifiedTransfers: new Map([[row.id, landing]])
      };
      await transactions.add(live);

      const retained = await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation);

      await expect(transactions.get(row.id)).resolves.toMatchObject({
        status: ITransactionStatus.Completed,
        stage: 'complete',
        noteDelivery: noteDelivery ?? 'undelivered',
        outputNoteIds: [noteId]
      });
      expect(retained.transfers).toEqual([await transactions.get(row.id)]);
    }
  );

  it('keeps newer block observations for unchanged submit proof inputs', async () => {
    const observedEvidence = { ...sent, initialSeenAtBlock: 4, landingSeenAtBlock: 8, landingSeenBy: 1 } as const;
    const live = {
      ...row,
      status: ITransactionStatus.Unconfirmed,
      attemptId: sent.attemptId,
      mayHaveSubmitted: true,
      submitEvidence: [observedEvidence]
    };
    const verified = { ...live, status: ITransactionStatus.Completed, submitEvidence: [sent] };
    const generation = {
      observed: currentGeneration,
      verified: currentGeneration,
      spendingSince: 0,
      verifiedTransfers: new Map([[row.id, landing]])
    };
    await transactions.add(live);

    await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation);

    await expect(transactions.get(row.id)).resolves.toMatchObject({
      status: ITransactionStatus.Completed,
      submitEvidence: [observedEvidence]
    });
  });

  it('opens the saved order when recovery proves a swap landed', async () => {
    const noteId = `0x${'a'.repeat(64)}`;
    const live: ITransaction = {
      ...row,
      type: 'swap',
      status: ITransactionStatus.Unconfirmed,
      attemptId: sent.attemptId,
      extraInputs: {
        requestedFaucetId: 'requested-faucet',
        requestedAmount: 5n,
        landedOrder: { orderId: '42', expiresAt: 50, noteId }
      }
    };
    const verified = { ...live, status: ITransactionStatus.Completed, submitEvidence: [sent] };
    const generation = {
      observed: currentGeneration,
      verified: currentGeneration,
      spendingSince: 0,
      verifiedTransfers: new Map([[row.id, landing]])
    };
    await transactions.add(live);

    await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation);

    await expect(transactions.get(row.id)).resolves.toMatchObject({
      status: ITransactionStatus.Completed,
      extraInputs: { orderId: 42n, expiresAt: 50 },
      outputNoteIds: [noteId]
    });
  });

  it.each([true, false])('uses a decoded swap order only with unchanged saved request bytes (%s)', async unchanged => {
    const noteId = `0x${'b'.repeat(64)}`;
    const requestBytes = Uint8Array.of(7, 7);
    const extraInputs = { requestedFaucetId: 'requested-faucet', requestedAmount: 5n, expirySeconds: 10 };
    const live: ITransaction = {
      ...row,
      type: 'swap',
      status: ITransactionStatus.Unconfirmed,
      attemptId: sent.attemptId,
      extraInputs,
      requestBytes: unchanged ? Uint8Array.of(7, 7) : Uint8Array.of(7, 8)
    };
    const verified = {
      ...live,
      status: ITransactionStatus.Completed,
      completedAt: 20,
      requestBytes,
      submitEvidence: [sent]
    };
    const generation = {
      observed: currentGeneration,
      verified: currentGeneration,
      spendingSince: 0,
      verifiedTransfers: new Map([[row.id, { ...landing, savedOrder: { orderId: '42', orderNoteId: noteId } }]])
    };
    await transactions.add(live);

    await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation);

    const restored = await transactions.get(row.id);
    expect(restored?.extraInputs.orderId?.toString()).toBe(unchanged ? '42' : undefined);
    expect(restored?.extraInputs.expiresAt).toBe(unchanged ? 30 : undefined);
    expect(restored?.outputNoteIds).toEqual(unchanged ? [noteId] : undefined);
  });

  it('journals the compatible completed row when retrying a failed recovery snapshot write', async () => {
    const live = {
      ...row,
      status: ITransactionStatus.Unconfirmed,
      attemptId: sent.attemptId,
      noteType: NoteTypeEnum.Private
    };
    const verified = {
      ...live,
      status: ITransactionStatus.Completed,
      mayHaveSubmitted: true,
      submitEvidence: [{ ...sent, outputNoteIds: ['0x1234'] }]
    };
    const generation = {
      observed: currentGeneration,
      verified: currentGeneration,
      spendingSince: 0,
      verifiedTransfers: new Map([[row.id, landing]])
    };
    await transactions.add(live);
    const writeSnapshot = jest
      .fn<Promise<void>, [string[]]>()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new DOMException('No space left', 'QuotaExceededError'));
    const rebuild = async () => {
      const restored = await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation);
      await writeSnapshot(restored.transfers.map(serializeRecoveryTransfer));
    };

    await expect(rebuild()).rejects.toThrow('No space left');
    const committed = await transactions.get(row.id);
    expect(committed).toMatchObject({ status: ITransactionStatus.Completed, outputNoteIds: ['0x1234'] });

    await rebuild();

    expect(writeSnapshot).toHaveBeenLastCalledWith([serializeRecoveryTransfer(committed!)]);
  });

  it('reports dexie_generation details with closed kind and no raw error text on generation read and write errors', async () => {
    const reportSpy = jest.mocked(storageRecoveryDiagnostics.reportWalletStorageUnavailable);
    reportSpy.mockClear();
    reportSpy.mockImplementation(() => {});
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const rawDigest = '0x' + 'cc'.repeat(32);
    const readError = new DOMException(
      `backing store I/O error reading ${rawAccount} ${rawDigest} amount 777 /var/db`,
      'UnknownError'
    );
    const writeReadError = new DOMException('Quota exceeded inside write transaction', 'QuotaExceededError');
    const recoveryTable = db.table(Table.Recovery);
    const getSpy = jest
      .spyOn(recoveryTable, 'get')
      .mockRejectedValueOnce(readError)
      .mockRejectedValueOnce(writeReadError);
    try {
      await expect(readWalletStoreGeneration()).rejects.toBe(readError);
      await expect(writeWalletStoreGeneration('next-generation')).rejects.toMatchObject({
        name: 'QuotaExceededError',
        inner: writeReadError
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(reportSpy).toHaveBeenCalledWith('dexie_storage_error', {
        site: 'dexie_generation',
        kind: 'io'
      });
      expect(reportSpy).toHaveBeenCalledWith('dexie_storage_error', {
        site: 'dexie_generation',
        storageOwner: 'wallet_database',
        storageOperation: 'transaction',
        kind: 'quota'
      });
      const reportedText = JSON.stringify(reportSpy.mock.calls);
      expect(reportedText).not.toContain(rawAccount);
      expect(reportedText).not.toContain(rawDigest);
      expect(reportedText).not.toContain('777');
      expect(reportedText).not.toContain('/var/db');
    } finally {
      getSpy.mockRestore();
      const failure = await getWalletStorageFailure().catch(() => undefined);
      if (failure) await clearVerifiedStorageFailure(failure).catch(() => {});
      const actual = jest.requireActual<typeof import('lib/telemetry/storage-recovery-diagnostics')>(
        'lib/telemetry/storage-recovery-diagnostics'
      );
      reportSpy.mockImplementation(actual.reportWalletStorageUnavailable);
      reportSpy.mockClear();
    }
  });

  it('refuses to journal a completed live row from a different transaction attempt', async () => {
    const live = { ...row, attemptId: 'different-attempt', transactionId: 'different-transaction' };
    const verified = { ...row, attemptId: sent.attemptId, transactionId: sent.transactionId, submitEvidence: [sent] };
    const generation = {
      observed: currentGeneration,
      verified: currentGeneration,
      spendingSince: 0,
      verifiedTransfers: new Map([[row.id, landing]])
    };
    await transactions.add(live);

    const refused = await restoreRecoveryTransfers([verified], [], sameAccount, assertCurrent, generation).then(
      () => false,
      (error: unknown) => error instanceof WalletStorageUnavailableError
    );
    expect(refused).toBe(true);
    await expect(transactions.get(row.id)).resolves.toEqual(live);
  });

  it('keeps the prior generation and policy if a live spending row conflicts with the journal', async () => {
    await transactions.add({ ...row, spentUsd: 30n });
    await spendingLimits.add(config('25'));

    await expect(
      restoreRecoveryTransfers([row], [config('15')], sameAccount, assertCurrent, {
        observed: currentGeneration,
        verified: savedGeneration,
        spendingSince: 0
      })
    ).rejects.toThrow(WalletStorageUnavailableError);
    await expect(readWalletStoreGeneration()).resolves.toBe(currentGeneration);
    await expect(transactions.get(row.id)).resolves.toMatchObject({ spentUsd: 30n });
    await expect(spendingLimits.get(accountId)).resolves.toEqual(config('25'));
  });
  it('keeps the previous generation when the live database contains unmatched trusted spend', async () => {
    const unrecorded = { ...row, id: 'unrecorded-live-spend' };
    const generation = { observed: currentGeneration, verified: savedGeneration, spendingSince: row.initiatedAt };
    await transactions.add(unrecorded);

    await expect(checkRecoveryStoreCompatibility([row], [], sameAccount, assertCurrent, generation)).rejects.toThrow(
      WalletStorageUnavailableError
    );
    await expect(restoreRecoveryTransfers([row], [], sameAccount, assertCurrent, generation)).rejects.toThrow(
      WalletStorageUnavailableError
    );
    await expect(readWalletStoreGeneration()).resolves.toBe(currentGeneration);
    await expect(transactions.get(row.id)).resolves.toBeUndefined();
    await expect(transactions.get(unrecorded.id)).resolves.toMatchObject({ spentUsd: row.spentUsd });
  });
});

describe('recipient history evidence', () => {
  const sender = 'mtst1sender';
  const first = '0x0000000000000000000000000000000000000001';
  const second = '0x0000000000000000000000000000000000000002';
  const forged = '0x0000000000000000000000000000000000000003';

  it('promotes new writes behind the migration checkpoint and invalidates partial changes', async () => {
    await transactions.add({
      id: 'last-row',
      accountId: sender,
      type: 'consume',
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      status: ITransactionStatus.Completed
    });
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(false);

    await transactions.add({
      id: 'earlier-row',
      accountId: sender,
      type: 'bridged-send',
      displayIcon: 'SEND',
      initiatedAt: 2,
      status: ITransactionStatus.Queued,
      extraInputs: { destinationAddress: first, destinationNetwork: 1 },
      recipientEvidence: [sender, forged]
    });
    await expect(hasSentToRecipient(sender, forged)).resolves.toBe(false);
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(true);

    await transactions.bulkUpdate([{ key: 'earlier-row', changes: { 'extraInputs.destinationAddress': second } }]);
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(false);
    await expect(hasSentToRecipient(sender, second)).resolves.toBe(true);

    await transactions.bulkUpdate([{ key: 'earlier-row', changes: { status: ITransactionStatus.Failed } }]);
    await expect(hasSentToRecipient(sender, second)).resolves.toBe(false);

    await transactions.update('earlier-row', { status: ITransactionStatus.Completed });
    await expect(hasSentToRecipient(sender, second)).resolves.toBe(true);
    await transactions.delete('earlier-row');
    await expect(hasSentToRecipient(sender, second)).resolves.toBe(false);
  });

  it('invalidates indexed recipient evidence when a NEAR Intents delivery enters refunded or failed phase', async () => {
    const dest = '0x0000000000000000000000000000000000000099';
    await transactions.add({
      id: 'near-intents-send',
      accountId: sender,
      type: 'bridged-send',
      displayIcon: 'SEND',
      secondaryAccountId: 'mm1deposit',
      initiatedAt: 2,
      completedAt: 3,
      status: ITransactionStatus.Completed,
      extraInputs: {
        provider: 'near-intents',
        destinationAddress: dest,
        destinationNetwork: 1,
        oneClick: {
          direction: 'miden-to-evm',
          phase: 'processing',
          providerStatus: 'PROCESSING',
          request: { recipient: dest }
        }
      }
    });
    await expect(hasSentToRecipient(sender, dest)).resolves.toBe(true);

    await transactions
      .where('id')
      .equals('near-intents-send')
      .modify(row => {
        row.extraInputs = {
          ...row.extraInputs,
          oneClick: { ...row.extraInputs.oneClick, phase: 'refunded', providerStatus: 'REFUNDED' }
        };
      });
    const refundedRow = await transactions.get('near-intents-send');
    expect(refundedRow?.recipientEvidence).toBeUndefined();
    expect(refundedRow?.recipientEvidencePending).toBeUndefined();
    await expect(hasSentToRecipient(sender, dest)).resolves.toBe(false);

    await transactions.add({
      id: 'near-intents-legacy-failed',
      accountId: sender,
      type: 'send',
      displayIcon: 'SEND',
      secondaryAccountId: 'mm1deposit',
      initiatedAt: 4,
      completedAt: 5,
      status: ITransactionStatus.Completed,
      extraInputs: {
        oneClick: {
          direction: 'miden-to-evm',
          phase: 'failed',
          providerStatus: 'FAILED',
          request: { recipient: dest }
        }
      }
    });
    await expect(hasSentToRecipient(sender, dest)).resolves.toBe(false);
  });

  it('leaves sends without a recipient unindexed until a partial write supplies one', async () => {
    await transactions.add({
      id: 'draft-send',
      accountId: sender,
      type: 'send',
      displayIcon: 'SEND',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      secondaryAccountId: '   '
    });
    expect((await transactions.get('draft-send'))?.recipientEvidencePending).toBeUndefined();

    await transactions.bulkUpdate([{ key: 'draft-send', changes: { secondaryAccountId: first } }]);
    expect((await transactions.get('draft-send'))?.recipientEvidencePending).toBe(1);
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(true);
  });

  it('does not publish stale evidence after another realm changes or deletes selected rows', async () => {
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(false);
    const writer = createSchemaFor(db.name);
    await writer.open();
    const writerTransactions = writer.table<ITransaction, string>(Table.Transactions);
    const write = {
      accountId: sender,
      type: 'send',
      displayIcon: 'SEND',
      secondaryAccountId: first,
      initiatedAt: 1,
      status: ITransactionStatus.Queued
    } satisfies Omit<ITransaction, 'id'>;
    await transactions.bulkAdd([
      { ...write, id: 'change' },
      { ...write, id: 'delete' }
    ]);
    let concurrent: Promise<void> | undefined;
    const read = transactions.bulkGet.bind(transactions);
    const spy = jest.spyOn(transactions, 'bulkGet').mockImplementation(keys =>
      read(keys).then(rows => {
        if (!concurrent && keys.includes('change')) {
          concurrent = Dexie.ignoreTransaction(() =>
            writer.transaction('rw', writerTransactions, async () => {
              await writerTransactions.update('change', { secondaryAccountId: second });
              await writerTransactions.delete('delete');
            })
          );
        }
        return rows;
      })
    );
    try {
      await expect(hasSentToRecipient(sender, first)).resolves.toBe(false);
      expect(concurrent).toBeDefined();
      await concurrent;
      await expect(hasSentToRecipient(sender, second)).resolves.toBe(true);
      await expect(transactions.get('delete')).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
      writer.close();
    }
  });

  it('neither exports recipient evidence nor accepts it from backups', async () => {
    await transactions.add({
      id: 'send',
      accountId: sender,
      type: 'send',
      displayIcon: 'SEND',
      secondaryAccountId: first,
      initiatedAt: 1,
      completedAt: 2,
      status: ITransactionStatus.Completed
    });
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(true);
    const [row] = JSON.parse(await exportDb())[Table.Transactions];
    expect(row).not.toHaveProperty('recipientEvidence');
    expect(row).not.toHaveProperty('recipientEvidencePending');

    await importDb(
      JSON.stringify({
        [Table.Transactions]: [{ ...row, recipientEvidence: [sender, forged], recipientEvidencePending: 1 }]
      })
    );
    const restored = await transactions.get('send');
    expect(restored).toMatchObject({ restoredFromBackup: true });
    expect(restored).not.toHaveProperty('recipientEvidence');
    expect(restored).not.toHaveProperty('recipientEvidencePending');
    await expect(hasSentToRecipient(sender, first)).resolves.toBe(false);
    await expect(hasSentToRecipient(sender, forged)).resolves.toBe(false);
  });

  it('drops the prior checkpoint key when history is replaced', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    await checkpoints.put({ id: 'history', complete: false, lastId: 'previous-history-row' });

    await importDb(
      JSON.stringify({
        [Table.Transactions]: [
          {
            id: 'restored-row',
            accountId: 'synthetic-account',
            type: 'send',
            displayIcon: 'SEND',
            initiatedAt: 1,
            completedAt: 2,
            status: ITransactionStatus.Completed
          }
        ]
      })
    );

    await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });
  });

  it('cleans a finished checkpoint without reading an empty page', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    await checkpoints.put({ id: 'history', complete: true, version: 2, lastId: 'previous-history-row' });
    const bulkGet = jest.spyOn(transactions, 'bulkGet');
    try {
      await prepareRecipientHistory();
      await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });
      expect(bulkGet).not.toHaveBeenCalled();
    } finally {
      bulkGet.mockRestore();
      await checkpoints.delete('history');
    }
  });

  it('re-scans pre-upgrade rows when an unversioned complete checkpoint lacks the current version', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    const refundedDest = '0x0000000000000000000000000000000000000098';
    await transactions.clear();
    await db.open();
    await checkpoints.put({ id: 'history', complete: true });

    const putRawRow = (row: Record<string, unknown>) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.backendDB().transaction(Table.Transactions, 'readwrite');
        tx.objectStore(Table.Transactions).put(row);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

    try {
      await putRawRow({
        id: 'stale-refunded-1click',
        accountId: sender,
        type: 'bridged-send',
        displayIcon: 'SEND',
        secondaryAccountId: 'mm1deposit',
        initiatedAt: 1,
        completedAt: 2,
        status: ITransactionStatus.Completed,
        recipientEvidence: [sender, refundedDest],
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: refundedDest,
          destinationNetwork: 1,
          oneClick: {
            direction: 'miden-to-evm',
            phase: 'refunded',
            providerStatus: 'REFUNDED',
            request: { recipient: refundedDest }
          }
        }
      });
      await putRawRow({
        id: 'stale-uppercase-miden',
        accountId: 'MTST1UPPERCASE',
        type: 'send',
        displayIcon: 'SEND',
        secondaryAccountId: 'MTST1UPPERRECIP',
        initiatedAt: 3,
        completedAt: 4,
        status: ITransactionStatus.Completed,
        recipientEvidence: ['MTST1UPPERCASE', 'MTST1UPPERRECIP']
      });

      await expect(hasSentToRecipient(sender, refundedDest)).resolves.toBe(false);
      await expect(hasSentToRecipient('mtst1uppercase', 'mtst1upperrecip')).resolves.toBe(true);
      expect((await transactions.get('stale-refunded-1click'))?.recipientEvidence).toBeUndefined();
      expect((await transactions.get('stale-uppercase-miden'))?.recipientEvidence).toEqual([
        'mtst1uppercase',
        'mtst1upperrecip'
      ]);
      await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });
    } finally {
      await checkpoints.delete('history');
      await transactions.clear();
    }
  });

  it('ignores an older-version lastId, upgrades empty unversioned history, and preserves concurrent replacement during rescan', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    await transactions.clear();
    await db.open();

    try {
      // Empty unversioned complete checkpoint still advances to version 2.
      await checkpoints.put({ id: 'history', complete: true });
      await prepareRecipientHistory();
      await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });

      // Partial unversioned checkpoint ignores prior lastId so earlier rows are scanned.
      await transactions.add({
        id: '0-early-row',
        accountId: sender,
        type: 'send',
        displayIcon: 'SEND',
        secondaryAccountId: '0x0000000000000000000000000000000000000007',
        initiatedAt: 1,
        status: ITransactionStatus.Completed
      });
      await checkpoints.put({ id: 'history', complete: false, lastId: 'z-later-id' });
      await expect(hasSentToRecipient(sender, '0x0000000000000000000000000000000000000007')).resolves.toBe(true);

      // Concurrent replaceTransactionHistory during an unversioned rescan (complete stays true, version changes) wins.
      await transactions.clear();
      await transactions.bulkAdd(
        Array.from(
          { length: 16 },
          (_, i): ITransaction => ({
            id: `rescan-row-${i}`,
            accountId: sender,
            type: 'consume',
            displayIcon: 'RECEIVE',
            initiatedAt: i + 2,
            status: ITransactionStatus.Completed
          })
        )
      );
      await checkpoints.put({ id: 'history', complete: true });
      const put = jest.spyOn(checkpoints, 'put');
      const origTx = db.transaction.bind(db);
      let replaced = false;
      const spy = jest.spyOn(db, 'transaction').mockImplementation((mode, ...args) => {
        if (mode !== 'rw' || replaced) return Reflect.apply(origTx, db, [mode, ...args]);
        replaced = true;
        return Dexie.Promise.resolve(replaceTransactionHistory()).then(() =>
          Reflect.apply(origTx, db, [mode, ...args])
        );
      });
      try {
        await prepareRecipientHistory();
        expect(replaced).toBe(true);
        await expect(transactions.count()).resolves.toBe(0);
        await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });
        expect(put.mock.calls.map(([row]) => row)).toEqual([{ id: 'history', complete: true, version: 2 }]);
      } finally {
        spy.mockRestore();
        put.mockRestore();
      }
    } finally {
      await checkpoints.delete('history');
      await transactions.clear();
    }
  });

  it('awaits SDK WASM readiness in hasSentToRecipient before canonicalizing sender and recipient', async () => {
    const senderBech32 = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const recipBech32 = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph';
    const senderHex = '0x000000000000000000000000000001';
    const recipHex = '0x000000000000000000000000000002';

    let wasmReady = true;
    const fromBech32Spy = jest.spyOn(Address, 'fromBech32').mockImplementation(((address: string) => {
      if (!wasmReady) throw new Error('WASM not ready');
      if (address === senderBech32) return { accountId: () => ({ toString: () => senderHex }) } as any;
      if (address === recipBech32) return { accountId: () => ({ toString: () => recipHex }) } as any;
      throw new Error(`unexpected bech32: ${address}`);
    }) as typeof Address.fromBech32);

    const readySpy = jest.spyOn(MidenClient, 'ready').mockImplementation(async () => {
      wasmReady = true;
    });

    try {
      await transactions.add({
        id: 'wasm-ready-evidence',
        accountId: `${senderBech32}_qr7qqq9wr6w`,
        type: 'send',
        displayIcon: 'SEND',
        secondaryAccountId: recipBech32,
        initiatedAt: 1,
        status: ITransactionStatus.Completed
      });
      await prepareRecipientHistory();

      wasmReady = false;
      _resetCanonicalWalletAccountIdsForTest();

      await expect(hasSentToRecipient(`${senderBech32}_qr7qqq9wr6w`, recipBech32)).resolves.toBe(true);
      expect(readySpy).toHaveBeenCalled();
    } finally {
      fromBech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('keeps the replacement checkpoint when an earlier history read finishes', async () => {
    const checkpoints = db.table(Table.RecipientHistory);
    await transactions.clear();
    await checkpoints.put({ id: 'history', complete: false });
    await transactions.bulkAdd(
      Array.from(
        { length: 16 },
        (_, i): ITransaction => ({
          id: `previous-row-${i}`,
          accountId: sender,
          type: 'consume',
          displayIcon: 'RECEIVE',
          initiatedAt: i,
          status: ITransactionStatus.Completed
        })
      )
    );
    const put = jest.spyOn(checkpoints, 'put');
    const transaction = db.transaction.bind(db);
    let replaced = false;
    const spy = jest.spyOn(db, 'transaction').mockImplementation((mode, ...args) => {
      if (mode !== 'rw' || replaced) return Reflect.apply(transaction, db, [mode, ...args]);
      replaced = true;
      return Dexie.Promise.resolve(replaceTransactionHistory()).then(() =>
        Reflect.apply(transaction, db, [mode, ...args])
      );
    });
    try {
      await prepareRecipientHistory();
      expect(replaced).toBe(true);
      await expect(checkpoints.get('history')).resolves.toEqual({ id: 'history', complete: true, version: 2 });
      await expect(transactions.count()).resolves.toBe(0);
      expect(put.mock.calls.map(([row]) => row)).toEqual([{ id: 'history', complete: true, version: 2 }]);
    } finally {
      spy.mockRestore();
      put.mockRestore();
      await checkpoints.delete('history');
      await transactions.clear();
    }
  });

  it('evicts recipientEvidence when a completed bridged-send transitions to a terminal bridge failure', async () => {
    const evm = '0xAbCdEf0000000000000000000000000000000001';
    await transactions.clear();
    await prepareRecipientHistory();
    await transactions.add({
      id: 'bridge-evict-1',
      accountId: sender,
      type: 'bridged-send',
      displayIcon: 'SEND',
      secondaryAccountId: 'mtst1allocator',
      initiatedAt: 1,
      completedAt: 2,
      status: ITransactionStatus.Completed,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: evm,
        destinationNetwork: 11155111,
        sourceFaucetId: '0xfaucet',
        claimStatus: 'not-applicable',
        usdcxBurn: {
          noteId: 'burn-1',
          destinationDomain: 0,
          phase: 'pending'
        }
      }
    });
    await expect(hasSentToRecipient(sender, evm)).resolves.toBe(true);

    await transactions.where({ id: 'bridge-evict-1' }).modify(row => {
      if (row.type === 'bridged-send' && row.extraInputs.usdcxBurn) {
        row.extraInputs = {
          ...row.extraInputs,
          usdcxBurn: { ...row.extraInputs.usdcxBurn, phase: 'confirmed', withdrawal: { status: 'failed' } }
        };
      }
    });
    const stored = await transactions.get('bridge-evict-1');
    expect(stored).not.toHaveProperty('recipientEvidence');
    await expect(hasSentToRecipient(sender, evm)).resolves.toBe(false);
    await transactions.clear();
  });

  it('exports and imports allowlisted non-secret ClaimPackets rows and normalizes pending slots', async () => {
    const packetsTable = db.table(Table.ClaimPackets);
    await packetsTable.clear();
    await packetsTable.put({
      packId: 'pack-export-1',
      role: 'sent',
      mode: 'group',
      network: 'testnet',
      senderAccountId: '0xsender',
      faucetId: '0xfaucet',
      feeDustFaucetId: '0xdust',
      feeDustPerSlot: '500',
      totalAmount: '1000',
      slotCount: 1,
      createdAtBlock: 10,
      reclaimHeight: 200,
      createdAt: 1000,
      updatedAt: 1000,
      memo: 'Gift',
      displaySymbol: 'USDCx',
      displayDecimals: 6,
      txId: 'tx-1',
      slots: [
        {
          index: 0,
          noteId: '0xnote0',
          nullifier: '0xnull0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '1000',
          feeDustAmount: '500',
          status: 'pending'
        }
      ],
      unexpectedSecretField: 'must-strip'
    });

    const dump = await exportDb();
    const parsedDump = JSON.parse(dump);
    expect(parsedDump[Table.ClaimPackets]).toHaveLength(1);
    expect(parsedDump[Table.ClaimPackets][0].unexpectedSecretField).toBeUndefined();

    await packetsTable.clear();
    await importDb(
      JSON.stringify({
        [Table.ClaimPackets]: [...parsedDump[Table.ClaimPackets], { packId: 'invalid-row' }]
      })
    );

    const restored = await packetsTable.get('pack-export-1');
    expect(restored?.memo).toBe('Gift');
    expect(restored?.slots[0]?.status).toBe('unclaimed');
    expect(await packetsTable.get('invalid-row')).toBeUndefined();

    // ClaimPackets must be read inside the same Dexie read transaction as Transactions (atomic snapshot).
    let inReadTransaction = false;
    const origToArray = packetsTable.toArray.bind(packetsTable);
    const toArraySpy = jest.spyOn(packetsTable, 'toArray').mockImplementation(() => {
      inReadTransaction = Dexie.currentTransaction !== null;
      return origToArray();
    });
    try {
      await exportDb();
    } finally {
      toArraySpy.mockRestore();
    }
    expect(inReadTransaction).toBe(true);
    await packetsTable.clear();
  });
});

describe('recovery transfer compact serialization', () => {
  const baseRow = (overrides: Partial<ITransaction> = {}): ITransaction => ({
    id: 'tx-compact',
    accountId: 'account-1',
    type: 'send',
    status: ITransactionStatus.Completed,
    initiatedAt: 1_720_000_000,
    displayIcon: 'SEND',
    ...overrides
  });

  it('strips delegated blobs and unneeded requestBytes while preserving requestBytes on unresolved swaps', () => {
    const requestBytes = new Uint8Array(64).fill(7);
    const delegatedNoteFileBytes = new Uint8Array(64).fill(9);
    const delegatedOutputNotes = ['b64-note-1'];

    for (const row of [
      baseRow({
        type: 'send',
        status: ITransactionStatus.Completed,
        requestBytes,
        delegatedNoteFileBytes,
        delegatedOutputNotes
      }),
      baseRow({
        type: 'send',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        neverCommittedAt: 1_720_000_100,
        requestBytes,
        delegatedNoteFileBytes,
        delegatedOutputNotes
      }),
      baseRow({
        type: 'send',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'consume',
        displayIcon: 'RECEIVE',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'swap',
        displayIcon: 'SWAP',
        status: ITransactionStatus.Completed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'swap',
        displayIcon: 'SWAP',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        neverCommittedAt: 1_720_000_100,
        requestBytes
      }),
      baseRow({
        type: 'swap',
        displayIcon: 'SWAP',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        restoredFromBackup: true,
        requestBytes
      })
    ]) {
      const parsed = JSON.parse(serializeRecoveryTransfer(row));
      expect(parsed.delegatedNoteFileBytes).toBeUndefined();
      expect(parsed.delegatedOutputNotes).toBeUndefined();
      expect(parsed.requestBytes).toBeUndefined();
    }

    for (const status of [ITransactionStatus.Unconfirmed, ITransactionStatus.GeneratingTransaction]) {
      const swapRow = baseRow({
        type: 'swap',
        displayIcon: 'SWAP',
        status,
        mayHaveSubmitted: true,
        requestBytes,
        delegatedNoteFileBytes,
        delegatedOutputNotes
      });
      const raw = serializeRecoveryTransfer(swapRow);
      const parsed = JSON.parse(raw);
      expect(parsed.delegatedNoteFileBytes).toBeUndefined();
      expect(parsed.delegatedOutputNotes).toBeUndefined();
      expect(parsed.requestBytes).toEqual({ $bytes: u8ToB64(requestBytes) });
      const [decoded] = deserializeRecoveryTransfers({ [swapRow.id]: raw }, () => true);
      expect(decoded?.requestBytes).toEqual(requestBytes);
    }
  });

  it('encodes Uint8Array values as tagged $bytes envelopes, escapes literal $bytes keys, and leaves plain strings untouched', () => {
    const requestBytes = Uint8Array.from({ length: 256 }, (_, i) => (i * 37) % 256);
    const orderNoteBytes = Uint8Array.from({ length: 128 }, (_, i) => (i * 13 + 5) % 256);
    const customBytes = Uint8Array.from([9, 8, 7, 6]);
    const swapRow = baseRow({
      type: 'swap',
      displayIcon: 'SWAP',
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      requestBytes,
      extraInputs: {
        orderNoteBytes,
        customBytes,
        literalTag: { $bytes: 'not-base64!' },
        literalEscaped: { $bytes$: 'nested' },
        withSibling: { $bytes: 'AQID', extra: 1 },
        nestedBytesInTag: { $bytes: new Uint8Array([1, 2, 3]) },
        emptyBytes: new Uint8Array(0)
      }
    });

    const compactRaw = serializeRecoveryTransfer(swapRow);
    const compactParsed = JSON.parse(compactRaw);
    expect(compactParsed.requestBytes).toEqual({ $bytes: u8ToB64(requestBytes) });
    expect(compactParsed.extraInputs.orderNoteBytes).toEqual({ $bytes: u8ToB64(orderNoteBytes) });
    expect(compactParsed.extraInputs.customBytes).toEqual({ $bytes: u8ToB64(customBytes) });
    expect(compactParsed.extraInputs.literalTag).toEqual({ $bytes$: 'not-base64!' });
    expect(compactParsed.extraInputs.literalEscaped).toEqual({ $bytes$$: 'nested' });
    expect(compactParsed.extraInputs.withSibling).toEqual({ $bytes: 'AQID', extra: 1 });
    expect(compactParsed.extraInputs.nestedBytesInTag).toEqual({ $bytes$: { $bytes: 'AQID' } });
    expect(compactParsed.extraInputs.emptyBytes).toEqual([]);

    const compactOnlyRow = baseRow({
      type: 'swap',
      displayIcon: 'SWAP',
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      requestBytes,
      extraInputs: { orderNoteBytes }
    });
    const compactOnlyRaw = serializeRecoveryTransfer(compactOnlyRow);
    const compactOnlyParsed = JSON.parse(compactOnlyRaw);
    expect(compactOnlyParsed.$recoveryEncoding).toBe(2);
    const { $recoveryEncoding: _enc, ...legacyBase } = compactOnlyParsed;
    const legacyRaw = JSON.stringify({
      ...legacyBase,
      requestBytes: Array.from(requestBytes),
      extraInputs: { orderNoteBytes: Array.from(orderNoteBytes) }
    });
    expect(compactOnlyRaw.length).toBeLessThan(legacyRaw.length / 2);

    const [fromCompact] = deserializeRecoveryTransfers({ [swapRow.id]: compactRaw }, () => true);
    const [fromLegacy] = deserializeRecoveryTransfers({ [compactOnlyRow.id]: legacyRaw }, () => true);
    expect('$recoveryEncoding' in (fromCompact ?? {})).toBe(false);
    expect(fromCompact?.requestBytes).toEqual(requestBytes);
    expect(fromCompact?.extraInputs.orderNoteBytes).toEqual(orderNoteBytes);
    expect(fromCompact?.extraInputs.customBytes).toEqual(customBytes);
    expect(fromCompact?.extraInputs.literalTag).toEqual({ $bytes: 'not-base64!' });
    expect(fromCompact?.extraInputs.literalEscaped).toEqual({ $bytes$: 'nested' });
    expect(fromCompact?.extraInputs.withSibling).toEqual({ $bytes: 'AQID', extra: 1 });
    expect(fromCompact?.extraInputs.nestedBytesInTag).toEqual({ $bytes: new Uint8Array([1, 2, 3]) });
    expect(fromCompact?.extraInputs.emptyBytes).toEqual([]);
    expect(fromLegacy?.requestBytes).toEqual(requestBytes);
    expect(fromLegacy?.extraInputs.orderNoteBytes).toEqual(orderNoteBytes);

    const emptyRequestRow = baseRow({
      type: 'swap',
      displayIcon: 'SWAP',
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      requestBytes: new Uint8Array(0)
    });
    const [decodedEmpty] = deserializeRecoveryTransfers(
      { [emptyRequestRow.id]: serializeRecoveryTransfer(emptyRequestRow) },
      () => true
    );
    expect(decodedEmpty?.requestBytes).toEqual(new Uint8Array(0));

    // Plain strings under BYTE_FIELDS must neither throw nor promote into Uint8Array.
    for (const plain of ['BAUG', 'not-base64!', 'AB==']) {
      const plainRaw = JSON.stringify({
        ...baseRow({ id: 'tx-plain', type: 'swap', displayIcon: 'SWAP' }),
        requestBytes: plain
      });
      const [decodedPlain] = deserializeRecoveryTransfers({ 'tx-plain': plainRaw }, () => true);
      expect(decodedPlain?.requestBytes).toBe(plain);
    }
  });

  it('rejects invalid and non-canonical tagged $bytes envelopes in deserializeRecoveryTransfers', () => {
    const row = baseRow({ type: 'swap', displayIcon: 'SWAP' });
    const withRequestBytes = (requestBytes: unknown) => JSON.stringify({ ...row, $recoveryEncoding: 2, requestBytes });
    // 'AB==' has non-zero unused padding bits (decodes to [0x00] whose canonical base64 is 'AA==').
    for (const bad of ['not-base64!', 'AAA', 'AB==', 'A=AA']) {
      expect(() => deserializeRecoveryTransfers({ [row.id]: withRequestBytes({ $bytes: bad }) }, () => true)).toThrow(
        /base64/
      );
    }
    expect(() => deserializeRecoveryTransfers({ [row.id]: withRequestBytes({ $bytes: '' }) }, () => true)).toThrow(
      /not a byte array/
    );
    const valid = JSON.stringify({
      ...row,
      $recoveryEncoding: 2,
      extraInputs: { orderNoteBytes: { $bytes: 'AB==' } }
    });
    expect(() => deserializeRecoveryTransfers({ [row.id]: valid }, () => true)).toThrow(/canonical base64/);
  });

  it('preserves literal $bytes and $bytes$ objects on legacy unmarked recovery transfers and rejects non-objects', () => {
    const row = baseRow({ id: 'tx-legacy-literals', type: 'swap', displayIcon: 'SWAP' });
    const unmarked = JSON.stringify({
      ...row,
      extraInputs: {
        canonicalLiteral: { $bytes: 'AQID' },
        invalidLiteral: { $bytes: 'not-base64!' },
        escapedLiteral: { $bytes$: 'nested' }
      }
    });
    const [decoded] = deserializeRecoveryTransfers({ [row.id]: unmarked }, () => true);
    expect(decoded?.extraInputs?.canonicalLiteral).toEqual({ $bytes: 'AQID' });
    expect(decoded?.extraInputs?.invalidLiteral).toEqual({ $bytes: 'not-base64!' });
    expect(decoded?.extraInputs?.escapedLiteral).toEqual({ $bytes$: 'nested' });
    expect(() => deserializeRecoveryTransfers({ [row.id]: '[]' }, () => true)).toThrow(/Invalid retained transfer/);
    expect(() => deserializeRecoveryTransfers({ [row.id]: 'null' }, () => true)).toThrow(/Invalid retained transfer/);

    // Fail closed on unknown or malformed $recoveryEncoding markers.
    for (const badEncoding of [1, 3, '2', null]) {
      const badRaw = JSON.stringify({ ...row, $recoveryEncoding: badEncoding });
      expect(() => deserializeRecoveryTransfers({ [row.id]: badRaw }, () => true)).toThrow(/Invalid retained transfer/);
    }

    // Preserve top-level __proto__ as an own data property without mutating the prototype.
    const protoRaw = '{"id":"tx-proto","accountId":"acc-1","__proto__":{"polluted":true}}';
    const [decodedProto] = deserializeRecoveryTransfers({ 'tx-proto': protoRaw }, () => true);
    expect(Object.getPrototypeOf(decodedProto)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(decodedProto, '__proto__')).toBe(true);
    expect((decodedProto as unknown as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('retains requestBytes for legacy agglayer exit-hash backfill and legacy Sepolia retry rows', () => {
    const requestBytes = new Uint8Array([1, 2, 3, 4]);
    const agglayerBackfill = baseRow({
      id: 'tx-agg-backfill',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      requestBytes,
      extraInputs: { provider: 'agglayer' }
    });
    const agglayerDone = baseRow({
      id: 'tx-agg-done',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      requestBytes,
      extraInputs: { provider: 'agglayer', agglayerExitTxHash: '0xexit' }
    });
    const legacySepolia = baseRow({
      id: 'tx-legacy-sepolia',
      type: 'bridged-send',
      status: ITransactionStatus.Failed,
      firstInitiatedAt: 1_700_000_000,
      requestBytes,
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    });
    const legacySepoliaPreSubmitStop = baseRow({
      id: 'tx-legacy-sepolia-stop',
      type: 'bridged-send',
      status: ITransactionStatus.Failed,
      firstInitiatedAt: 1_700_000_000,
      preSubmitStop: true,
      requestBytes,
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    });
    const [dBackfill, dDone, dSepolia, dSepoliaStop] = deserializeRecoveryTransfers(
      {
        [agglayerBackfill.id]: serializeRecoveryTransfer(agglayerBackfill),
        [agglayerDone.id]: serializeRecoveryTransfer(agglayerDone),
        [legacySepolia.id]: serializeRecoveryTransfer(legacySepolia),
        [legacySepoliaPreSubmitStop.id]: serializeRecoveryTransfer(legacySepoliaPreSubmitStop)
      },
      () => true
    );
    expect(dBackfill?.requestBytes).toEqual(requestBytes);
    expect(dDone?.requestBytes).toBeUndefined();
    expect(dSepolia?.requestBytes).toEqual(requestBytes);
    expect(dSepoliaStop?.requestBytes).toBeUndefined();
  });

  it('enforces all positive and negative boundaries in needsRetainedRequestBytes', () => {
    const requestBytes = new Uint8Array([1, 2, 3, 4]);
    const aggBase = (overrides: Partial<ITransaction> = {}): ITransaction =>
      baseRow({
        id: 'tx-agg-boundary',
        type: 'bridged-send',
        status: ITransactionStatus.Completed,
        requestBytes,
        extraInputs: { provider: 'agglayer' },
        ...overrides
      });
    const sepoliaBase = (overrides: Partial<ITransaction> = {}): ITransaction =>
      baseRow({
        id: 'tx-sepolia-boundary',
        type: 'bridged-send',
        status: ITransactionStatus.Failed,
        firstInitiatedAt: 1_700_000_000,
        requestBytes,
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 },
        ...overrides
      });

    // Agglayer exit backfill positive and negative cases
    expect(needsRetainedRequestBytes(aggBase())).toBe(true);
    expect(needsRetainedRequestBytes(aggBase({ restoredFromBackup: true }))).toBe(false);
    expect(
      needsRetainedRequestBytes(aggBase({ extraInputs: { provider: 'agglayer', agglayerExitTxHash: '0x1' } }))
    ).toBe(false);
    expect(
      needsRetainedRequestBytes(aggBase({ extraInputs: { provider: 'agglayer', agglayerExitTxHashUnavailable: true } }))
    ).toBe(false);
    expect(
      needsRetainedRequestBytes(aggBase({ extraInputs: { provider: 'agglayer', agglayerExitUnfiled: true } }))
    ).toBe(false);
    expect(needsRetainedRequestBytes(aggBase({ neverCommittedAt: 1_700_000_100 }))).toBe(false);
    expect(needsRetainedRequestBytes(aggBase({ preSubmitStop: true }))).toBe(false);
    expect(needsRetainedRequestBytes(aggBase({ preSubmitKill: true }))).toBe(false);
    expect(needsRetainedRequestBytes(aggBase({ requestBytes: new Uint8Array(0) }))).toBe(false);
    expect(needsRetainedRequestBytes(aggBase({ requestBytes: undefined }))).toBe(false);

    // Legacy Sepolia retry positive and negative cases
    expect(needsRetainedRequestBytes(sepoliaBase())).toBe(true);
    expect(
      needsRetainedRequestBytes(
        sepoliaBase({
          extraInputs: {
            provider: 'usdcx',
            destinationNetwork: 11155111,
            usdcxBurn: {
              burnNoteId: '0xb',
              domain: 0,
              mintRecipient: '0x1',
              status: 'pending',
              sourceNetwork: 'testnet'
            }
          }
        })
      )
    ).toBe(true);
    expect(needsRetainedRequestBytes(sepoliaBase({ restoredFromBackup: true }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ status: ITransactionStatus.Completed }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ neverCommittedAt: 1_700_000_100 }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ firstInitiatedAt: undefined }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ requestBytes: new Uint8Array(0) }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ requestBytes: undefined }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ attemptId: 'att-1' }))).toBe(false);
    expect(
      needsRetainedRequestBytes(
        sepoliaBase({ submitEvidence: [{ attemptId: 'att-1', capturedAt: 1_700_000_000, source: 'stage' }] })
      )
    ).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ preSubmitStop: true }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ preSubmitKill: true }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ error: STALE_PROOF_ERROR }))).toBe(false);
    expect(needsRetainedRequestBytes(sepoliaBase({ error: PROOF_FRESHNESS_UNKNOWN_ERROR }))).toBe(false);
    expect(
      needsRetainedRequestBytes(
        sepoliaBase({
          extraInputs: {
            provider: 'usdcx',
            destinationNetwork: 11155111,
            bridgeOperation: {
              version: 1,
              owner: 'wallet',
              operationId: 'op-1',
              revision: 'rev-1',
              sepoliaBurn: { unlockId: 'u1', noteId: '0xb', requestHash: '0xr', expiresAt: 1_700_000_999 },
              review: {} as NonNullable<NonNullable<ITransaction['extraInputs']>['bridgeOperation']>['review']
            }
          }
        })
      )
    ).toBe(false);
    expect(
      needsRetainedRequestBytes(sepoliaBase({ extraInputs: { provider: 'usdcx', destinationNetwork: 8453 } }))
    ).toBe(false);

    // Devnet/localnet exemption vs testnet badgeNetwork / recoveryNetwork overrides
    for (const sourceNetwork of ['devnet', 'localnet'] as const) {
      expect(
        needsRetainedRequestBytes(
          sepoliaBase({
            extraInputs: {
              provider: 'usdcx',
              destinationNetwork: 11155111,
              usdcxBurn: { burnNoteId: '0xb', domain: 0, mintRecipient: '0x1', status: 'pending', sourceNetwork }
            }
          })
        )
      ).toBe(false);
      expect(
        needsRetainedRequestBytes(
          sepoliaBase({
            badgeNetwork: 'testnet',
            extraInputs: {
              provider: 'usdcx',
              destinationNetwork: 11155111,
              usdcxBurn: { burnNoteId: '0xb', domain: 0, mintRecipient: '0x1', status: 'pending', sourceNetwork }
            }
          })
        )
      ).toBe(true);
      expect(
        needsRetainedRequestBytes(
          sepoliaBase({
            extraInputs: {
              provider: 'usdcx',
              destinationNetwork: 11155111,
              usdcxBurn: { burnNoteId: '0xb', domain: 0, mintRecipient: '0x1', status: 'pending', sourceNetwork },
              bridgeOperation: {
                version: 1,
                owner: 'wallet',
                operationId: 'op-rec',
                revision: 'rev-1',
                review: {
                  route: { recovery: { network: 'testnet' } }
                } as unknown as NonNullable<NonNullable<ITransaction['extraInputs']>['bridgeOperation']>['review']
              }
            }
          })
        )
      ).toBe(true);
    }
    // Verify serializeRecoveryTransfer strips requestBytes when needsRetainedRequestBytes is false.
    expect(
      JSON.parse(
        serializeRecoveryTransfer(aggBase({ extraInputs: { provider: 'agglayer', agglayerExitUnfiled: true } }))
      ).requestBytes
    ).toBeUndefined();
    expect(
      JSON.parse(serializeRecoveryTransfer(sepoliaBase({ error: STALE_PROOF_ERROR }))).requestBytes
    ).toBeUndefined();
    expect(
      JSON.parse(serializeRecoveryTransfer(sepoliaBase({ error: PROOF_FRESHNESS_UNKNOWN_ERROR }))).requestBytes
    ).toBeUndefined();
  });

  it('keeps exportDb/importDb using number arrays and does not decode base64 strings or tagged $bytes', async () => {
    await transactions.clear();
    await transactions.add(
      baseRow({
        id: 'tx-export-format',
        requestBytes: new Uint8Array([4, 5, 6]),
        extraInputs: { literalTag: { $bytes: 'BAUG' } }
      })
    );
    const dump = await exportDb();
    const parsed = JSON.parse(dump);
    expect(parsed[Table.Transactions][0].requestBytes).toEqual([4, 5, 6]);
    expect(parsed[Table.Transactions][0].extraInputs.literalTag).toEqual({ $bytes: 'BAUG' });

    parsed[Table.Transactions][0].requestBytes = 'BAUG';
    await importDb(JSON.stringify(parsed));
    const imported = await transactions.get('tx-export-format');
    expect(imported?.requestBytes).toBe('BAUG');
    expect(imported?.extraInputs?.literalTag).toEqual({ $bytes: 'BAUG' });

    parsed[Table.Transactions][0].requestBytes = { $bytes: 'BAUG' };
    await expect(importDb(JSON.stringify(parsed))).rejects.toThrow(/not a byte array/);
  });

  it('retains delegatedNoteFileBytes as tagged $bytes and fallback delegatedOutputNotes only during active delivery', () => {
    const delegatedNoteFileBytes = Uint8Array.from({ length: 32 }, (_, i) => (i * 19 + 3) % 256);
    const activeSend = baseRow({
      id: 'tx-delegated-active',
      type: 'send',
      noteDelivery: 'pending',
      delegatedNoteFileBytes,
      delegatedOutputNotes: ['FALLBACK']
    });
    const activeRaw = serializeRecoveryTransfer(activeSend, 1_720_000_000);
    const activeParsed = JSON.parse(activeRaw);
    expect(activeParsed.delegatedNoteFileBytes).toEqual({ $bytes: u8ToB64(delegatedNoteFileBytes) });
    expect(activeParsed.delegatedOutputNotes).toBeUndefined();
    const [decodedActive] = deserializeRecoveryTransfers({ [activeSend.id]: activeRaw }, () => true);
    expect(decodedActive?.delegatedNoteFileBytes).toEqual(delegatedNoteFileBytes);

    const fallbackSend = baseRow({
      id: 'tx-delegated-fallback',
      type: 'send',
      noteDelivery: 'undelivered',
      delegatedOutputNotes: ['FALLBACK']
    });
    const fallbackParsed = JSON.parse(serializeRecoveryTransfer(fallbackSend, 1_720_000_000));
    expect(fallbackParsed.delegatedOutputNotes).toEqual(['FALLBACK']);

    const multiFallbackSend = baseRow({
      id: 'tx-delegated-multi-fallback',
      type: 'send',
      noteDelivery: 'pending',
      delegatedOutputNotes: ['A', 'B']
    });
    expect(
      JSON.parse(serializeRecoveryTransfer(multiFallbackSend, 1_720_000_000)).delegatedOutputNotes
    ).toBeUndefined();

    for (const settled of [
      baseRow({ type: 'send', noteDelivery: 'confirmed', delegatedNoteFileBytes, delegatedOutputNotes: ['F'] }),
      baseRow({
        type: 'send',
        noteDelivery: 'pending',
        relayRetriesStopped: true,
        delegatedNoteFileBytes,
        delegatedOutputNotes: ['F']
      }),
      baseRow({
        type: 'send',
        noteDelivery: 'pending',
        restoredFromBackup: true,
        delegatedNoteFileBytes,
        delegatedOutputNotes: ['F']
      }),
      baseRow({
        type: 'send',
        noteDelivery: 'relayed',
        outputNoteIds: ['0x1'],
        relayAckedNoteIds: ['0x1'],
        relayVerifyPushes: 2,
        delegatedNoteFileBytes,
        delegatedOutputNotes: ['F']
      })
    ]) {
      const parsed = JSON.parse(serializeRecoveryTransfer(settled));
      expect(parsed.delegatedNoteFileBytes).toBeUndefined();
      expect(parsed.delegatedOutputNotes).toBeUndefined();
    }

    const badDelegated = JSON.stringify({
      ...activeSend,
      $recoveryEncoding: 2,
      delegatedNoteFileBytes: { $bytes: 'AB==' }
    });
    expect(() => deserializeRecoveryTransfers({ [activeSend.id]: badDelegated }, () => true)).toThrow(
      /canonical base64/
    );
  });

  it('expires active note delivery after RETRY_WINDOW_SECONDS', () => {
    const now = 1_750_000_000;
    const retryWindow = 72 * 60 * 60;
    const delegatedNoteFileBytes = Uint8Array.from([1, 2, 3]);
    const atCutoff = baseRow({
      type: 'send',
      noteDelivery: 'relayed',
      outputNoteIds: ['0x1'],
      relayAckedNoteIds: ['0x1'],
      relayVerifyPushes: 0,
      completedAt: now - retryWindow,
      delegatedNoteFileBytes
    });
    const pastCutoff = baseRow({ ...atCutoff, completedAt: now - retryWindow - 1 });
    expect(hasActiveNoteDelivery(atCutoff, now)).toBe(true);
    expect(hasActiveNoteDelivery(pastCutoff, now)).toBe(false);
    expect(JSON.parse(serializeRecoveryTransfer(pastCutoff, now)).delegatedNoteFileBytes).toBeUndefined();
    expect(JSON.parse(serializeRecoveryTransfer(atCutoff, now)).delegatedNoteFileBytes).toEqual({
      $bytes: u8ToB64(delegatedNoteFileBytes)
    });
  });

  it('retains requestBytes on unresolved crossings for requeueable prebuilt-request types only', () => {
    const requestBytes = Uint8Array.from({ length: 24 }, (_, i) => (i * 11 + 1) % 256);
    const unresolvedKeep: ITransaction[] = [
      baseRow({
        type: 'swap',
        displayIcon: 'SWAP',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'execute',
        displayIcon: 'DEFAULT',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'bridged-send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { provider: 'agglayer' }
      }),
      baseRow({
        type: 'bridged-send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { provider: 'usdcx' }
      }),
      baseRow({
        type: 'bridged-send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { claimPacket: { packId: 'pack-1', slotCount: 1 } }
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { recallBlocks: 10 }
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { calendarRecallTarget: '2027-02-01' }
      })
    ];
    for (const row of unresolvedKeep) {
      const raw = serializeRecoveryTransfer(row);
      const parsed = JSON.parse(raw);
      expect(parsed.requestBytes).toEqual({ $bytes: u8ToB64(requestBytes) });
      const [decoded] = deserializeRecoveryTransfers({ [row.id]: raw }, () => true);
      expect(decoded?.requestBytes).toEqual(requestBytes);
    }

    const stripRows: ITransaction[] = [
      baseRow({
        type: 'bridged-send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { provider: 'epoch' }
      }),
      baseRow({
        type: 'bridged-send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { provider: 'near-intents' }
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { recallBlocks: 0 }
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Completed,
        mayHaveSubmitted: true,
        requestBytes,
        extraInputs: { recallBlocks: 10 }
      }),
      baseRow({
        type: 'send',
        displayIcon: 'SEND',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        neverCommittedAt: 1_720_000_100,
        requestBytes,
        extraInputs: { calendarRecallTarget: '2027-02-01' }
      }),
      baseRow({
        type: 'execute',
        displayIcon: 'DEFAULT',
        status: ITransactionStatus.Unconfirmed,
        mayHaveSubmitted: true,
        restoredFromBackup: true,
        requestBytes
      }),
      baseRow({
        type: 'execute',
        displayIcon: 'DEFAULT',
        status: ITransactionStatus.Completed,
        mayHaveSubmitted: true,
        requestBytes
      }),
      baseRow({
        type: 'execute',
        displayIcon: 'DEFAULT',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        neverCommittedAt: 1_720_000_100,
        requestBytes
      })
    ];
    for (const row of stripRows) {
      expect(JSON.parse(serializeRecoveryTransfer(row)).requestBytes).toBeUndefined();
    }
  });
});
