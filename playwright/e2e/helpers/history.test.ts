/**
 * @jest-environment node
 */
import type { Page } from '@playwright/test';
import 'fake-indexeddb/auto';
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  describeTransactionRow,
  isOwnTransactionRow,
  readTransactionRowsInPage,
  TxStatus,
  txStatusName,
  waitForSendRow
} from './history';

it('names the Unconfirmed status instead of printing its number', () => {
  expect(TxStatus.Unconfirmed).toBe(4);
  expect(describeTransactionRow({ id: 'r1', status: 4 })).toContain(' Unconfirmed ');
});

it('is the only status-name lookup', () => {
  expect([0, 1, 2, 3, 4, 9].map(txStatusName)).toEqual([
    'Queued',
    'GeneratingTransaction',
    'Completed',
    'Failed',
    'Unconfirmed',
    undefined
  ]);
  expect(describeTransactionRow({ id: 'r1', status: 9 })).toContain('status=9');
  expect(describeTransactionRow({ id: 'r1' })).toContain('no-status');
  for (const file of ['multi-device', 'multi-device-backup', 'multi-device-claims', 'multi-device-swap']) {
    expect(readFileSync(join(__dirname, `${file}.ts`), 'utf8')).not.toMatch(/return 'Queued'|0: 'Queued'/);
  }
});

it('marks restoredFromBackup and recovered rows in describeTransactionRow', () => {
  expect(describeTransactionRow({ id: 'r1', status: TxStatus.Completed })).not.toMatch(/restored|recovered/);
  expect(describeTransactionRow({ id: 'r2', status: TxStatus.Completed, restoredFromBackup: true })).toContain(
    ' restored'
  );
  expect(describeTransactionRow({ id: 'r3', status: TxStatus.Completed, recovered: true })).toContain(' recovered');
  const both = describeTransactionRow({
    id: 'r4',
    status: TxStatus.Completed,
    restoredFromBackup: true,
    recovered: true
  });
  expect(both).toContain(' restored');
  expect(both).toContain(' recovered');
});

it.each([
  [{}, true],
  [{ restoredFromBackup: false, recovered: false }, true],
  [{ restoredFromBackup: true }, false],
  [{ recovered: true }, false],
  [{ restoredFromBackup: true, recovered: true }, false]
])('isOwnTransactionRow(%o) === %s', (row, expected) => {
  expect(isOwnTransactionRow(row)).toBe(expected);
});

describe('readTransactionRowsInPage', () => {
  // Not TridentMain: jest.setup.js reopens that one at the wallet's real schema after every test.
  const query = { dbName: 'HistoryProjectionTest', storeName: 'transactions' };

  const seed = async (rows: Array<Record<string, unknown>>): Promise<void> => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(query.dbName, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(query.storeName, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(query.storeName, 'readwrite');
      for (const row of rows) tx.objectStore(query.storeName).put(row);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  };

  afterEach(
    () =>
      new Promise<void>(resolve => {
        const request = indexedDB.deleteDatabase(query.dbName);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      })
  );

  it('preserves whether a transaction came from another device or Guardian history recovery', async () => {
    await seed([
      { id: 'local', type: 'consume', status: TxStatus.Completed },
      { id: 'restored', type: 'consume', status: TxStatus.Completed, restoredFromBackup: true },
      { id: 'recovered', type: 'swap', status: TxStatus.Completed, recovered: true }
    ]);

    const rows = (await readTransactionRowsInPage(query)) ?? [];

    expect(rows).toMatchObject([
      { id: 'local' },
      { id: 'recovered', recovered: true },
      { id: 'restored', restoredFromBackup: true }
    ]);
    expect(rows[0]).not.toHaveProperty('restoredFromBackup', true);
    expect(rows[0]).not.toHaveProperty('recovered', true);
  });

  it('ignores restoredFromBackup and recovered send rows in waitForSendRow', async () => {
    const shared = {
      type: 'send',
      secondaryAccountId: 'mtst1dest',
      amount: '100',
      status: TxStatus.Completed,
      transactionId: '0xabc'
    };
    await seed([
      { id: 'a-restored-send', ...shared, restoredFromBackup: true },
      { id: 'b-recovered-send', ...shared, recovered: true },
      { id: 'z-fresh-send', ...shared }
    ]);
    const page = {
      evaluate: (fn: (arg: { dbName: string; storeName: string }) => Promise<unknown>, arg: { storeName: string }) =>
        fn({ ...arg, dbName: query.dbName }),
      waitForTimeout: async () => {}
    } as unknown as Page;

    const found = await waitForSendRow(page, {
      recipient: 'mtst1dest',
      amountBaseUnits: 100n,
      status: TxStatus.Completed,
      requireTransactionId: true,
      timeoutMs: 1_000
    });
    expect(found.id).toBe('z-fresh-send');
  });

  it('times out in waitForSendRow when only restored or recovered send rows match', async () => {
    const shared = {
      type: 'send',
      secondaryAccountId: 'mtst1dest',
      amount: '100',
      status: TxStatus.Completed,
      transactionId: '0xabc'
    };
    await seed([
      { id: 'row-a', ...shared, restoredFromBackup: true },
      { id: 'row-b', ...shared, recovered: true }
    ]);
    const page = {
      evaluate: (fn: (arg: { dbName: string; storeName: string }) => Promise<unknown>, arg: { storeName: string }) =>
        fn({ ...arg, dbName: query.dbName }),
      waitForTimeout: async () => {}
    } as unknown as Page;

    await expect(
      waitForSendRow(page, {
        recipient: 'mtst1dest',
        amountBaseUnits: 100n,
        status: TxStatus.Completed,
        requireTransactionId: true,
        timeoutMs: 0
      })
    ).rejects.toThrow(/waitForSendRow timed out[\s\S]* restored[\s\S]* recovered/);
  });

  it('carries extraInputs JSON-safe: bigints as decimal strings and bytes as base64, at any depth', async () => {
    await seed([
      {
        id: 'b1',
        type: 'bridged-send',
        status: 2,
        feeAmount: 133n,
        extraInputs: {
          provider: 'usdcx',
          destinationNetwork: 5042002,
          usdcxBurn: { noteId: '0xab', destinationBalanceBefore: { balance: '0', blockNumber: '66531904' } },
          nested: [1n, new Uint8Array([1, 2, 255]), null, undefined],
          absent: undefined
        }
      }
    ]);

    const [row] = (await readTransactionRowsInPage(query)) ?? [];

    expect(row?.feeAmount).toBe('133');
    expect(row?.extraInputs).toEqual({
      provider: 'usdcx',
      destinationNetwork: 5042002,
      usdcxBurn: { noteId: '0xab', destinationBalanceBefore: { balance: '0', blockNumber: '66531904' } },
      nested: ['1', 'AQL/', null, null]
    });
  });

  it('carries stageTimestamps, submitEvidence and resultReleasedAt', async () => {
    await seed([
      {
        id: 'b1',
        type: 'bridged-send',
        stageTimestamps: { syncing: 1791663048764, 'creating-proposal': 1791663049003, broken: 'x' },
        submitEvidence: [
          { attemptId: 'a1', capturedAt: 1791663051, outputNoteIds: ['0x96', '0x4b'], verdict: undefined }
        ],
        resultReleasedAt: 1791663653
      }
    ]);

    const [row] = (await readTransactionRowsInPage(query)) ?? [];

    expect(row?.stageTimestamps).toEqual({ syncing: 1791663048764, 'creating-proposal': 1791663049003 });
    expect(row?.submitEvidence).toEqual([{ attemptId: 'a1', capturedAt: 1791663051, outputNoteIds: ['0x96', '0x4b'] }]);
    expect(row?.resultReleasedAt).toBe(1791663653);
  });

  it('leaves the byte fields out unless asked, and reads one type when asked', async () => {
    await seed([
      {
        id: 'b1',
        type: 'bridged-send',
        outputNoteIds: ['0x96'],
        requestBytes: new Uint8Array([7, 8]),
        resultBytes: new Uint8Array([0, 1, 2])
      },
      { id: 'c1', type: 'consume' }
    ]);

    const plain = (await readTransactionRowsInPage(query)) ?? [];
    const withBytes = (await readTransactionRowsInPage({ ...query, type: 'bridged-send', withBytes: true })) ?? [];

    expect(plain.map(row => [row.id, row.requestBytes, row.resultBytes, row.outputNoteIds])).toEqual([
      ['b1', undefined, undefined, undefined],
      ['c1', undefined, undefined, undefined]
    ]);
    expect(withBytes.map(row => [row.id, row.requestBytes, row.resultBytes, row.outputNoteIds])).toEqual([
      ['b1', [7, 8], 'AAEC', ['0x96']]
    ]);
  });

  it('encodes a result larger than one call can spread', async () => {
    const resultBytes = new Uint8Array(600_000).map((_, index) => index % 251);
    await seed([{ id: 'b1', type: 'bridged-send', resultBytes }]);

    const [row] = (await readTransactionRowsInPage({ ...query, withBytes: true })) ?? [];

    expect(Buffer.from(row?.resultBytes ?? '', 'base64').equals(Buffer.from(resultBytes))).toBe(true);
  });

  it('is null, not empty, when the database has no transactions store', async () => {
    await expect(readTransactionRowsInPage({ dbName: query.dbName, storeName: 'missing' })).resolves.toBeNull();
  });
});
