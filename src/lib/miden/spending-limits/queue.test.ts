import { DBCore, DBCoreIndex, Middleware } from 'dexie';

import { ITransaction, SendTransaction, Transaction } from '../db/types';
import { db, spendingLimits, transactions } from '../repo';
import { NoteTypeEnum } from '../types';
import {
  assessOutgoingSpendingLimitDetails,
  hasSpendingLimits,
  QueueableOutgoingTransaction,
  queueOutgoingTransaction,
  queueUnattributableCustomTransaction,
  spendsOf,
  UnattributableCustomSpendError
} from './queue';
import {
  PersistedSpendingLimit,
  SpendingLimitAuthorization,
  SpendingLimitAuthorizationRequiredError,
  SpendingLimitPriceUnavailableError,
  spendsDigest
} from './types';
import { resolveSpendsUsd } from './valuation';

jest.mock('./valuation', () => ({ resolveSpendsUsd: jest.fn() }));

const mockedResolve = jest.mocked(resolveSpendsUsd);

const NOW = 2_000_000;
const ACCOUNT = 'account-a';

const config = (overrides: Partial<PersistedSpendingLimit> = {}): PersistedSpendingLimit => ({
  accountId: ACCOUNT,
  limit: '50000000',
  revision: 'revision-1',
  createdAt: 1,
  updatedAt: 1,
  ...overrides
});

const saveConfig = (overrides: Partial<PersistedSpendingLimit> = {}) => spendingLimits.put(config(overrides));

const sendRow = (amount = 1n, id = 'tx-1'): SendTransaction => {
  const transaction = new SendTransaction(ACCOUNT, amount, 'account-b', 'eth', NoteTypeEnum.Public);
  transaction.id = id;
  transaction.initiatedAt = NOW;
  return transaction;
};

const executeRow = (id = 'tx-1'): Transaction => {
  const transaction = new Transaction(ACCOUNT, new Uint8Array([1]));
  transaction.id = id;
  transaction.initiatedAt = NOW;
  return transaction;
};

// What `spendsOf(sendRow())` states by default - the spends most tests below actually queue.
const DEFAULT_AUTHORIZED_SPENDS = [{ faucetId: 'eth', amount: 1n }];

// A row inside the window, stamped the way the existing over-limit history tests stamp one
// (`{ ...sendRow(...), spentUsd: 40_000_000n }`), so a stored row counts toward the cap exactly
// as a real one does.
const historyRow = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  ...sendRow(90n, overrides.id ?? 'existing'),
  spentUsd: 40_000_000n,
  ...overrides
});

const proposalFor = (transaction: QueueableOutgoingTransaction) => ({
  accountId: transaction.accountId,
  spends: spendsOf(transaction),
  now: NOW
});

/** Writes a row straight to IndexedDB, below Dexie's hooks, as an older build or a tampered store could have. */
const putStoredRow = async (row: object) => {
  await db.open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.backendDB().transaction('transactions', 'readwrite');
    tx.objectStore('transactions').put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

/** Every count and query that reaches the `transactions` store while `run` executes, sorted. */
const recordHistoryReads = async (run: () => Promise<unknown>): Promise<string[]> => {
  const reads: string[] = [];
  const indexName = (index: DBCoreIndex) => (index.isPrimaryKey ? 'primary key' : index.name);
  const recorder: Middleware<DBCore> = {
    stack: 'dbcore',
    name: 'history-read-recorder',
    create: down => ({
      ...down,
      table: name => {
        const table = down.table(name);
        if (name !== 'transactions') return table;
        return {
          ...table,
          count: req => {
            reads.push(`count ${indexName(req.query.index)}`);
            return table.count(req);
          },
          query: req => {
            reads.push(`query ${indexName(req.query.index)}`);
            return table.query(req);
          }
        };
      }
    })
  };
  // A middleware joins the stack only when the database opens.
  db.close();
  db.use(recorder);
  await db.open();
  try {
    await run();
  } finally {
    db.unuse({ stack: 'dbcore', name: 'history-read-recorder' });
    db.close();
    await db.open();
  }
  return reads.sort();
};

const usdAuthorization = (
  overrides: Partial<{
    accountId: string;
    usdAmount: bigint;
    spends: { faucetId: string; amount: bigint }[];
    revision: string;
    issuedAt: number;
    expiresAt: number;
    id: string;
  }> = {}
): SpendingLimitAuthorization => ({
  kind: 'usd',
  id: overrides.id ?? 'authorization-1',
  accountId: overrides.accountId ?? ACCOUNT,
  usdAmount: overrides.usdAmount ?? 60_000_000n,
  spendsDigest: spendsDigest(overrides.spends ?? DEFAULT_AUTHORIZED_SPENDS),
  revision: overrides.revision ?? 'revision-1',
  issuedAt: overrides.issuedAt ?? NOW - 1,
  expiresAt: overrides.expiresAt ?? NOW + 119
});

const unpricedAuthorization = (
  accountId: string,
  spends: { faucetId: string; amount: bigint }[],
  revision: string,
  overrides: Partial<{ issuedAt: number; expiresAt: number; id: string }> = {}
): SpendingLimitAuthorization => ({
  kind: 'unpriced',
  id: overrides.id ?? 'authorization-1',
  accountId,
  spendsDigest: spendsDigest(spends),
  revision,
  issuedAt: overrides.issuedAt ?? NOW - 1,
  expiresAt: overrides.expiresAt ?? NOW + 119
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('queueOutgoingTransaction', () => {
  it('does not resolve a price for an account with no limit', async () => {
    await queueOutgoingTransaction(sendRow(), [{ faucetId: 'eth', amount: 1n }], undefined, NOW);

    expect(mockedResolve).not.toHaveBeenCalled();
    await expect(transactions.get('tx-1')).resolves.toBeDefined();
  });

  it('queues below the configured limit without an authorization', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(50_000_000n);

    await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW);

    // Assert the row exists BEFORE asserting its shape: `.not.toHaveProperty` on an absent row
    // resolves undefined and passes, which is the same result as the insert never happening. This
    // is also the only test of the exact boundary proposedTotal === limit.
    await expect(transactions.get('tx-1')).resolves.toMatchObject({ spentUsd: 50_000_000n });
    expect(await transactions.get('tx-1')).not.toHaveProperty('spendingLimitAuthorizationId');
  });

  it('rejects an over-limit transaction with a structured breach and no inserted row', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(60_000_000n);

    await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).rejects.toMatchObject({
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: {
        accountId: ACCOUNT,
        usdAmount: 60_000_000n,
        breach: { spent: 0n, proposedTotal: 60_000_000n, limit: 50_000_000n, overBy: 10_000_000n }
      }
    });
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('fails closed when a matching policy record is malformed', async () => {
    await saveConfig({ limit: '01' });
    mockedResolve.mockResolvedValue(1n);

    await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).rejects.toThrow(
      /policy is unavailable/i
    );
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('turns a policy storage read failure into a fail-closed policy error', async () => {
    const read = jest.spyOn(spendingLimits, 'get').mockRejectedValueOnce(new Error('storage offline'));

    try {
      await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).rejects.toThrow(
        /policy is unavailable/i
      );
      await expect(transactions.get('tx-1')).resolves.toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it('reads history through the initiatedAt index rather than the whole table', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    const where = jest.spyOn(transactions, 'where');

    try {
      await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW);
      // The scan runs inside the rw lock on `transactions`, so an unbounded read is backpressure
      // on the write path that grows with total wallet history. Only the widest window matters.
      expect(where).toHaveBeenCalledWith('initiatedAt');
    } finally {
      where.mockRestore();
    }
  });

  it('turns a history read failure into a fail-closed policy error', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    // Targets `where`, not `toArray`: the history read is a bounded range scan over the
    // `initiatedAt` index, so a spy on the table's own toArray no longer intercepts it and this
    // fail-closed contract would pass while testing nothing.
    const read = jest.spyOn(transactions, 'where').mockImplementationOnce(() => {
      throw new Error('history offline');
    });

    try {
      await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).rejects.toThrow(
        /policy is unavailable/i
      );
      await expect(transactions.get('tx-1')).resolves.toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it.each([
    ['missing', undefined],
    ['NaN', Number.NaN],
    ['null', null],
    ['negative', -1]
  ])('refuses as unavailable when a counted row has a %s initiatedAt the index cannot place', async (_label, value) => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    const stored = { ...historyRow({ id: 'stored-1' }) };
    if (value === undefined) delete (stored as { initiatedAt?: number }).initiatedAt;
    else Reflect.set(stored, 'initiatedAt', value);
    await putStoredRow(stored);

    await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).rejects.toThrow(
      /policy is unavailable/i
    );
    await expect(assessOutgoingSpendingLimitDetails(proposalFor(sendRow()))).rejects.toThrow(/policy is unavailable/i);
  });

  it('does not refuse when the unplaceable row is a restored one, which the policy skips', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    const stored = { ...historyRow({ id: 'stored-1' }), restoredFromBackup: true };
    delete (stored as { initiatedAt?: number }).initiatedAt;
    await putStoredRow(stored);

    await expect(queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)).resolves.not.toThrow();
    await expect(transactions.get('tx-1')).resolves.toMatchObject({ spentUsd: 1n });
  });

  it('reads the whole table only when a row cannot be placed by the index', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    await transactions.add(historyRow({ id: 'placed-1' }));
    const wholeTable = jest.spyOn(transactions, 'toArray');

    try {
      await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW);
      expect(wholeTable).not.toHaveBeenCalled();
    } finally {
      wholeTable.mockRestore();
    }
  });

  it('places rows at initiatedAt 0 and -0 by the index, so it reads only the window', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    await transactions.bulkAdd([
      historyRow({ id: 'zero', initiatedAt: 0 }),
      historyRow({ id: 'negative-zero', initiatedAt: -0 })
    ]);
    const wholeTable = jest.spyOn(transactions, 'toArray');

    try {
      await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW);
      await assessOutgoingSpendingLimitDetails(proposalFor(sendRow()));
      expect(wholeTable).not.toHaveBeenCalled();
    } finally {
      wholeTable.mockRestore();
    }
  });

  it.each([
    ['a preflight', () => assessOutgoingSpendingLimitDetails(proposalFor(sendRow()))],
    ['the queue', () => queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW)]
  ])('%s counts the table and the index once, then reads only the window', async (_label, assess) => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    await transactions.add(historyRow({ id: 'placed-1' }));

    await expect(recordHistoryReads(assess)).resolves.toEqual([
      'count initiatedAt',
      'count primary key',
      'query initiatedAt'
    ]);
  });

  it('reads the whole table and not the window when a row cannot be placed', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    const stored = { ...historyRow({ id: 'stored-1' }), restoredFromBackup: true };
    delete (stored as { initiatedAt?: number }).initiatedAt;
    await putStoredRow(stored);

    await expect(
      recordHistoryReads(() => queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW))
    ).resolves.toEqual(['count initiatedAt', 'count primary key', 'query primary key']);
  });

  it.each([
    ['account mismatch', { accountId: 'account-b' }],
    ['spends mismatch', { spends: [{ faucetId: 'eth', amount: 2n }] }],
    ['stale revision', { revision: 'revision-old' }],
    ['expired', { expiresAt: NOW }],
    ['issued in the future', { issuedAt: NOW + 1, expiresAt: NOW + 2 }],
    ['lifetime over two minutes', { issuedAt: NOW - 1, expiresAt: NOW + 120 }],
    ['missing id', { id: '' }]
  ])('rejects an over-limit transaction with %s authorization', async (_label, overrides) => {
    await saveConfig();
    mockedResolve.mockResolvedValue(60_000_000n);

    await expect(
      queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), usdAuthorization(overrides), NOW)
    ).rejects.toBeInstanceOf(SpendingLimitAuthorizationRequiredError);
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('rejects an unpriced-kind authorization offered for a priced breach', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(60_000_000n);
    const spends = [{ faucetId: 'eth', amount: 1n }];

    await expect(
      queueOutgoingTransaction(sendRow(), spends, unpricedAuthorization(ACCOUNT, spends, 'revision-1'), NOW)
    ).rejects.toBeInstanceOf(SpendingLimitAuthorizationRequiredError);
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('consumes one exact authorization on the inserted row', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(60_000_000n);

    await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), usdAuthorization(), NOW);

    await expect(transactions.get('tx-1')).resolves.toMatchObject({ spendingLimitAuthorizationId: 'authorization-1' });
  });

  it('accepts a usd authorization whose dollar figure has drifted since it was minted', async () => {
    // The authorization was minted at 60_000_000n (the pre-check's figure); a price refresh before
    // queue time revalues the SAME spends at 70_000_000n. The user consented to these assets and
    // amounts, not to a frozen dollar figure, so the mismatch must not re-challenge them.
    await saveConfig();
    mockedResolve.mockResolvedValue(70_000_000n);

    await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), usdAuthorization({ usdAmount: 60_000_000n }), NOW);

    await expect(transactions.get('tx-1')).resolves.toMatchObject({
      spentUsd: 70_000_000n,
      spendingLimitAuthorizationId: 'authorization-1'
    });
  });

  it('rejects replay of an authorization already attached to a row', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(60_000_000n);
    await queueOutgoingTransaction(sendRow(1n, 'first'), spendsOf(sendRow(1n, 'first')), usdAuthorization(), NOW);

    await expect(
      queueOutgoingTransaction(sendRow(1n, 'replay'), spendsOf(sendRow(1n, 'replay')), usdAuthorization(), NOW)
    ).rejects.toBeInstanceOf(SpendingLimitAuthorizationRequiredError);
    await expect(transactions.get('replay')).resolves.toBeUndefined();
  });

  it('serializes concurrent insertions so both cannot consume the same remaining allowance', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(30_000_000n);

    const results = await Promise.allSettled([
      queueOutgoingTransaction(sendRow(1n, 'first'), spendsOf(sendRow(1n, 'first')), undefined, NOW),
      queueOutgoingTransaction(sendRow(1n, 'second'), spendsOf(sendRow(1n, 'second')), undefined, NOW)
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(await transactions.count()).toBe(1);
  });

  it('rechecks a previously allowed preflight after a preceding insertion wins the race', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(30_000_000n);
    await queueOutgoingTransaction(sendRow(1n, 'first'), spendsOf(sendRow(1n, 'first')), undefined, NOW);

    await expect(
      queueOutgoingTransaction(sendRow(1n, 'raced'), spendsOf(sendRow(1n, 'raced')), undefined, NOW)
    ).rejects.toMatchObject({
      assessment: { breach: { spent: 30_000_000n, proposedTotal: 60_000_000n, limit: 50_000_000n } }
    });
    await expect(transactions.get('raced')).resolves.toBeUndefined();
  });

  it('sums several assets into one charge and accepts one authorization for the total', async () => {
    mockedResolve.mockResolvedValue(75_000_000n);
    await saveConfig({ limit: '50000000', revision: 'rev-1' });
    const spends = [
      { faucetId: 'eth', amount: 1n },
      { faucetId: 'usdc', amount: 2n }
    ];

    await queueOutgoingTransaction(
      executeRow(),
      spends,
      usdAuthorization({ accountId: ACCOUNT, usdAmount: 75_000_000n, spends, revision: 'rev-1' }),
      NOW
    );

    await expect(transactions.get('tx-1')).resolves.toMatchObject({ spentUsd: 75_000_000n });
  });

  it('refuses a transaction whose price is unavailable when a limit exists', async () => {
    mockedResolve.mockRejectedValue(new SpendingLimitPriceUnavailableError('ETH'));
    await saveConfig({ limit: '50000000', revision: 'rev-1' });

    await expect(
      queueOutgoingTransaction(sendRow(), [{ faucetId: 'eth', amount: 1n }], undefined, NOW)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('lets an unrelated valuation failure propagate unchanged, rather than mapping it to price-unavailable', async () => {
    // Only `SpendingLimitPriceUnavailableError` is a recoverable "no price right now" refusal; any
    // other failure resolving the spend is a genuine bug or storage fault and must surface as
    // itself, not be silently absorbed into the price-unavailable retry story.
    const valuationBug = new TypeError('faucet metadata missing decimals');
    mockedResolve.mockRejectedValue(valuationBug);
    await saveConfig({ limit: '50000000', revision: 'rev-1' });

    await expect(queueOutgoingTransaction(sendRow(), [{ faucetId: 'eth', amount: 1n }], undefined, NOW)).rejects.toBe(
      valuationBug
    );
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
  });

  it('falls through to the no-limit path when the policy is removed between the probe and the lock', async () => {
    // The account had a cap when `queueOutgoingTransaction` made its first (unlocked) policy read,
    // so the pre-check at the top of the function does not take the fast "no limit" path. By the
    // time the write-locked transaction re-reads it, the cap is gone - the same race the top-level
    // probe already guards against, one level deeper.
    await saveConfig();
    mockedResolve.mockResolvedValue(30_000_000n);
    const originalGet = spendingLimits.get.bind(spendingLimits);
    const read = jest.spyOn(spendingLimits, 'get').mockImplementationOnce(originalGet).mockResolvedValueOnce(undefined);

    try {
      await queueOutgoingTransaction(sendRow(), spendsOf(sendRow()), undefined, NOW);

      const inserted = await transactions.get('tx-1');
      expect(inserted).toBeDefined();
      // Not stamped or assessed at all: the row takes the same shape as any other no-limit insert,
      // proving the assessed/breach path never ran even though a price WAS already resolved above.
      expect(inserted).not.toHaveProperty('spentUsd');
      expect(inserted).not.toHaveProperty('spendingLimitAuthorizationId');
    } finally {
      read.mockRestore();
    }
  });

  it('accepts an unpriced-kind authorization bound to exactly these spends', async () => {
    mockedResolve.mockRejectedValue(new SpendingLimitPriceUnavailableError('ETH'));
    await saveConfig({ limit: '50000000', revision: 'rev-1' });
    const spends = [{ faucetId: 'eth', amount: 5n }];

    await queueOutgoingTransaction(sendRow(), spends, unpricedAuthorization(ACCOUNT, spends, 'rev-1'), NOW);

    // Not `toMatchObject({ spentUsd: undefined })`: Jest's toMatchObject requires the key to be
    // PRESENT (even as undefined) to match, and a row this branch inserts never carries the key at
    // all - the wallet never learned a value to stamp. `not.toHaveProperty` is the accurate check.
    const inserted = await transactions.get('tx-1');
    expect(inserted).toBeDefined();
    expect(inserted).not.toHaveProperty('spentUsd');
  });

  it('rejects an unpriced authorization minted for different spends', async () => {
    mockedResolve.mockRejectedValue(new SpendingLimitPriceUnavailableError('ETH'));
    await saveConfig({ limit: '50000000', revision: 'rev-1' });

    await expect(
      queueOutgoingTransaction(
        sendRow(),
        [{ faucetId: 'eth', amount: 5n }],
        unpricedAuthorization(ACCOUNT, [{ faucetId: 'eth', amount: 4n }], 'rev-1'),
        NOW
      )
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });
});

describe('queueUnattributableCustomTransaction', () => {
  it('inserts with the charge unset when no spending limit exists', async () => {
    await queueUnattributableCustomTransaction(executeRow(), undefined);

    const inserted = await transactions.get('tx-1');
    expect(inserted).toBeDefined();
    expect(inserted?.spentAssetTotals).toBeUndefined();
    expect(inserted?.spentUsd).toBeUndefined();
    expect(mockedResolve).not.toHaveBeenCalled();
  });

  it('refuses an unattributable custom request when a spending limit exists at insert', async () => {
    await saveConfig();

    await expect(queueUnattributableCustomTransaction(executeRow(), usdAuthorization())).rejects.toBeInstanceOf(
      UnattributableCustomSpendError
    );
    await expect(transactions.get('tx-1')).resolves.toBeUndefined();
    expect(mockedResolve).not.toHaveBeenCalled();
  });
});

describe('default assessment clock', () => {
  // Every other test injects `now`, so the fallback the PRODUCTION callers actually take was never
  // executed: the initiate paths all reach these functions without a time. Asserting the stamp is
  // the real clock, rather than the fixture's NOW, is what proves the fallback ran. Fake timers
  // are deliberately not used here - they stall the Dexie transaction the queue opens.
  it('assesses against the wall clock when no time is supplied', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(20_000_000n);

    const details = await assessOutgoingSpendingLimitDetails({
      accountId: ACCOUNT,
      spends: [{ faucetId: 'eth', amount: 1n }]
    });

    expect(details?.assessment.assessedAt).toBeGreaterThan(1_700_000_000);
  });

  it('queues against the wall clock when no time is supplied', async () => {
    await saveConfig();
    mockedResolve.mockResolvedValue(1n);
    const candidate = sendRow();

    await queueOutgoingTransaction(candidate, spendsOf(candidate));

    await expect(transactions.get('tx-1')).resolves.toBeDefined();
  });

  it('guards entry, rw lock, beforeInsert, beforeCommit, and post-add rollback with commitGuards across both branches', async () => {
    // 1. Entry signal abort never reads policy or writes row.
    const entryController = new AbortController();
    entryController.abort();
    const readSpy = jest.spyOn(spendingLimits, 'get');
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-entry-abort'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          signal: entryController.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }

    // 2. Entry beforeCommit rejection never reads policy or writes row.
    const entryGuardSpy = jest.spyOn(spendingLimits, 'get');
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-entry-guard'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          beforeCommit: () => {
            throw Object.assign(new Error('drift at entry'), { name: 'AbortError' });
          }
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(entryGuardSpy).not.toHaveBeenCalled();
    } finally {
      entryGuardSpy.mockRestore();
    }

    // 3. No-policy branch: abort during inner readPolicy / lock before beforeInsert skips beforeInsert and add.
    const noPolicyInnerAbort = new AbortController();
    let getCalls = 0;
    const innerReadSpy = jest.spyOn(spendingLimits, 'get').mockImplementation((async () => {
      getCalls += 1;
      if (getCalls === 2) {
        noPolicyInnerAbort.abort();
      }
      return undefined;
    }) as never);
    const skippedBeforeInsert = jest.fn(async () => {});
    try {
      await expect(
        queueOutgoingTransaction(
          sendRow(1n, 'tx-np-inner'),
          DEFAULT_AUTHORIZED_SPENDS,
          undefined,
          NOW,
          skippedBeforeInsert,
          { signal: noPolicyInnerAbort.signal }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(skippedBeforeInsert).not.toHaveBeenCalled();
      await expect(transactions.get('tx-np-inner')).resolves.toBeUndefined();
    } finally {
      innerReadSpy.mockRestore();
    }

    // 4. No-policy branch: abort during beforeInsert rolls back before Repo.transactions.add and skips onRowCommitting.
    const npBeforeInsertAbort = new AbortController();
    const npBeforeInsert = jest.fn(async () => {
      npBeforeInsertAbort.abort();
    });
    const npAddSpy = jest.spyOn(transactions, 'add');
    const npCommitting = jest.fn();
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-np-bi'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, npBeforeInsert, {
          signal: npBeforeInsertAbort.signal,
          onRowCommitting: npCommitting
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(npBeforeInsert).toHaveBeenCalledTimes(1);
      expect(npAddSpy).not.toHaveBeenCalled();
      expect(npCommitting).not.toHaveBeenCalled();
      await expect(transactions.get('tx-np-bi')).resolves.toBeUndefined();
    } finally {
      npAddSpy.mockRestore();
    }

    // 5. No-policy branch: abort during Repo.transactions.add rolls back atomically and skips onRowCommitting.
    const npPostAddAbort = new AbortController();
    const npCommittingRollback = jest.fn();
    const origNpAdd = transactions.add.bind(transactions);
    const npPostAddSpy = jest.spyOn(transactions, 'add').mockImplementation((async (
      row: ITransaction,
      key?: string
    ) => {
      const res = await origNpAdd(row, key as never);
      npPostAddAbort.abort();
      return res;
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-np-add-rb'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          signal: npPostAddAbort.signal,
          onRowCommitting: npCommittingRollback
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(npCommittingRollback).not.toHaveBeenCalled();
      await expect(transactions.get('tx-np-add-rb')).resolves.toBeUndefined();
    } finally {
      npPostAddSpy.mockRestore();
    }

    // 6. No-policy branch: beforeCommit failure right after add also rolls back and skips onRowCommitting.
    let npAddDone = false;
    const npGuardRollbackCommitting = jest.fn();
    const origNpGuardAdd = transactions.add.bind(transactions);
    const npGuardAddSpy = jest.spyOn(transactions, 'add').mockImplementation((async (
      row: ITransaction,
      key?: string
    ) => {
      const res = await origNpGuardAdd(row, key as never);
      npAddDone = true;
      return res;
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-np-bc-rb'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          beforeCommit: () => {
            if (npAddDone) {
              throw Object.assign(new Error('drift during add'), { name: 'AbortError' });
            }
          },
          onRowCommitting: npGuardRollbackCommitting
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(npGuardRollbackCommitting).not.toHaveBeenCalled();
      await expect(transactions.get('tx-np-bc-rb')).resolves.toBeUndefined();
    } finally {
      npGuardAddSpy.mockRestore();
    }

    // 7. No-policy clean insert calls onRowCommitting once and ignores late abort after commit.
    const npCleanAbort = new AbortController();
    const npCleanCommitting = jest.fn(() => {
      npCleanAbort.abort();
    });
    await expect(
      queueOutgoingTransaction(sendRow(1n, 'tx-np-clean'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
        signal: npCleanAbort.signal,
        beforeCommit: jest.fn(),
        onRowCommitting: npCleanCommitting
      })
    ).resolves.toBeUndefined();
    expect(npCleanCommitting).toHaveBeenCalledTimes(1);
    await expect(transactions.get('tx-np-clean')).resolves.toBeDefined();

    // 8. Policy branch guards across outer readPolicy, resolveOutgoingSpendUsd, lock wait, single-call beforeInsert, admitOutgoingTransaction, post-add rollback, error normalization, and clean commit.
    await saveConfig();

    const outerPolicyAbort = new AbortController();
    const origOuterGet = spendingLimits.get.bind(spendingLimits);
    const outerGetSpy = jest.spyOn(spendingLimits, 'get').mockImplementation((async (key: string) => {
      const res = await origOuterGet(key as never);
      outerPolicyAbort.abort();
      return res;
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-p-outer'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          signal: outerPolicyAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockedResolve).not.toHaveBeenCalled();
    } finally {
      outerGetSpy.mockRestore();
    }

    const resolveAbort = new AbortController();
    mockedResolve.mockImplementationOnce(async () => {
      resolveAbort.abort();
      return 1n;
    });
    const skippedPolicyBeforeInsert = jest.fn(async () => {});
    await expect(
      queueOutgoingTransaction(
        sendRow(1n, 'tx-p-resolve'),
        DEFAULT_AUTHORIZED_SPENDS,
        undefined,
        NOW,
        skippedPolicyBeforeInsert,
        { signal: resolveAbort.signal }
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(skippedPolicyBeforeInsert).not.toHaveBeenCalled();

    // Policy 'rw' lock contention: abort arrives while waiting on Dexie 'rw' lock before beforeInsert runs.
    const lockAbort = new AbortController();
    const lockBeforeInsert = jest.fn(async () => {});
    mockedResolve.mockResolvedValueOnce(1n);
    const origTx = db.transaction.bind(db);
    const lockTxSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(((...txArgs: unknown[]) => {
      lockAbort.abort();
      return (origTx as (...args: unknown[]) => Promise<unknown>)(...txArgs);
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(
          sendRow(1n, 'tx-p-lock'),
          DEFAULT_AUTHORIZED_SPENDS,
          undefined,
          NOW,
          lockBeforeInsert,
          { signal: lockAbort.signal }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(lockBeforeInsert).not.toHaveBeenCalled();
    } finally {
      lockTxSpy.mockRestore();
    }

    // Policy beforeInsert abort runs beforeInsert at most once and never hits history query.
    mockedResolve.mockResolvedValueOnce(1n);
    const pBiAbort = new AbortController();
    const pBiSpy = jest.fn(async () => {
      pBiAbort.abort();
    });
    const whereSpy = jest.spyOn(transactions, 'where');
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-p-bi'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, pBiSpy, {
          signal: pBiAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(pBiSpy).toHaveBeenCalledTimes(1);
      expect(whereSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
    }

    // Policy admitOutgoingTransaction abort (on second spendingLimits.get inside 'rw') rolls back before transactions.add.
    mockedResolve.mockResolvedValueOnce(1n);
    const admitAbort = new AbortController();
    let policyGetCalls = 0;
    const origGet = spendingLimits.get.bind(spendingLimits);
    const admitGetSpy = jest.spyOn(spendingLimits, 'get').mockImplementation((async (key: string) => {
      policyGetCalls += 1;
      const res = await origGet(key as never);
      if (policyGetCalls === 2) {
        admitAbort.abort();
      }
      return res;
    }) as never);
    const pAdmitAddSpy = jest.spyOn(transactions, 'add');
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-p-admit'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          signal: admitAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(pAdmitAddSpy).not.toHaveBeenCalled();
      await expect(transactions.get('tx-p-admit')).resolves.toBeUndefined();
    } finally {
      admitGetSpy.mockRestore();
      pAdmitAddSpy.mockRestore();
    }

    // Policy post-add abort rolls back atomically and skips onRowCommitting.
    mockedResolve.mockResolvedValueOnce(1n);
    const pPostAddAbort = new AbortController();
    const pRollbackCommitting = jest.fn();
    const origPAdd = transactions.add.bind(transactions);
    const pPostAddSpy = jest.spyOn(transactions, 'add').mockImplementation((async (row: ITransaction, key?: string) => {
      const res = await origPAdd(row, key as never);
      pPostAddAbort.abort();
      return res;
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-p-add-rb'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          signal: pPostAddAbort.signal,
          onRowCommitting: pRollbackCommitting
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(pRollbackCommitting).not.toHaveBeenCalled();
      await expect(transactions.get('tx-p-add-rb')).resolves.toBeUndefined();
    } finally {
      pPostAddSpy.mockRestore();
    }

    // Policy beforeCommit rollback right after add skips onRowCommitting.
    mockedResolve.mockResolvedValueOnce(1n);
    let pAddDone = false;
    const pBcRollbackCommitting = jest.fn();
    const origPBcAdd = transactions.add.bind(transactions);
    const pBcAddSpy = jest.spyOn(transactions, 'add').mockImplementation((async (row: ITransaction, key?: string) => {
      const res = await origPBcAdd(row, key as never);
      pAddDone = true;
      return res;
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(sendRow(1n, 'tx-p-bc-rb'), DEFAULT_AUTHORIZED_SPENDS, undefined, NOW, undefined, {
          beforeCommit: () => {
            if (pAddDone) {
              throw Object.assign(new Error('drift after policy add'), { name: 'AbortError' });
            }
          },
          onRowCommitting: pBcRollbackCommitting
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(pBcRollbackCommitting).not.toHaveBeenCalled();
      await expect(transactions.get('tx-p-bc-rb')).resolves.toBeUndefined();
    } finally {
      pBcAddSpy.mockRestore();
    }

    // Direct error normalization: when signal aborts inside admitOutgoingTransaction breach path, throw AbortError instead of SpendingLimitAuthorizationRequiredError.
    mockedResolve.mockResolvedValueOnce(60_000_000n);
    const breachAbort = new AbortController();
    const origWhere = transactions.where.bind(transactions);
    const breachWhereSpy = jest.spyOn(transactions, 'where').mockImplementation(((index: string) => {
      breachAbort.abort();
      return origWhere(index as never);
    }) as never);
    try {
      await expect(
        queueOutgoingTransaction(
          sendRow(1n, 'tx-p-breach-abort'),
          DEFAULT_AUTHORIZED_SPENDS,
          undefined,
          NOW,
          undefined,
          {
            signal: breachAbort.signal
          }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      breachWhereSpy.mockRestore();
    }

    // Clean policy insert runs beforeInsert ONCE, onRowCommitting ONCE, and commits row despite post-committing abort.
    mockedResolve.mockResolvedValueOnce(1n);
    const pCleanAbort = new AbortController();
    const pCleanBeforeInsert = jest.fn(async () => {});
    const pCleanCommitting = jest.fn(() => {
      pCleanAbort.abort();
    });
    await expect(
      queueOutgoingTransaction(
        sendRow(1n, 'tx-p-clean'),
        DEFAULT_AUTHORIZED_SPENDS,
        undefined,
        NOW,
        pCleanBeforeInsert,
        {
          signal: pCleanAbort.signal,
          beforeCommit: jest.fn(),
          onRowCommitting: pCleanCommitting
        }
      )
    ).resolves.toBeUndefined();
    expect(pCleanBeforeInsert).toHaveBeenCalledTimes(1);
    expect(pCleanCommitting).toHaveBeenCalledTimes(1);
    await expect(transactions.get('tx-p-clean')).resolves.toBeDefined();
  });
});

describe('assessOutgoingSpendingLimitDetails', () => {
  it('preflights the current policy and history without inserting a row', async () => {
    await saveConfig();
    await transactions.add({ ...sendRow(90n, 'existing'), spentUsd: 40_000_000n });
    mockedResolve.mockResolvedValue(20_000_000n);

    await expect(
      assessOutgoingSpendingLimitDetails({ accountId: ACCOUNT, spends: [{ faucetId: 'eth', amount: 1n }], now: NOW })
    ).resolves.toMatchObject({
      assessment: { usdAmount: 20_000_000n, revision: 'revision-1', breach: { overBy: 10_000_000n } }
    });
    await expect(transactions.count()).resolves.toBe(1);
  });

  it('returns no preflight assessment when no policy is configured', async () => {
    await expect(
      assessOutgoingSpendingLimitDetails({ accountId: ACCOUNT, spends: [{ faucetId: 'eth', amount: 1n }], now: NOW })
    ).resolves.toBeUndefined();
    expect(mockedResolve).not.toHaveBeenCalled();
  });

  it('rethrows a price-unavailable refusal so callers can tell the two apart', async () => {
    await saveConfig();
    mockedResolve.mockRejectedValue(new SpendingLimitPriceUnavailableError('ETH'));

    await expect(
      assessOutgoingSpendingLimitDetails({ accountId: ACCOUNT, spends: [{ faucetId: 'eth', amount: 1n }], now: NOW })
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });
});

describe('hasSpendingLimits', () => {
  it('answers false when the account has no configured limit', async () => {
    await expect(hasSpendingLimits(ACCOUNT)).resolves.toBe(false);
  });

  it('answers true when the account has a configured limit', async () => {
    await saveConfig();

    await expect(hasSpendingLimits(ACCOUNT)).resolves.toBe(true);
  });

  it('matches the account through its canonical identity, not its spelling', async () => {
    await saveConfig();

    // A composite `<address>_<suffix>` and the bare address are the same account; answering false
    // here would silently drop the refusal for a wallet that has a limit set.
    await expect(hasSpendingLimits(`${ACCOUNT}_route`)).resolves.toBe(true);
  });

  it('fails closed when the configuration store cannot be read', async () => {
    const read = jest.spyOn(spendingLimits, 'get').mockRejectedValueOnce(new Error('storage offline'));

    try {
      await expect(hasSpendingLimits(ACCOUNT)).rejects.toThrow(/policy is unavailable/i);
    } finally {
      read.mockRestore();
    }
  });
});
