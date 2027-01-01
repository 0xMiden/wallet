/**
 * The v1.3/v1.4 upgrades walk the whole transactions table with `.modify()`. Dexie re-puts a deep
 * clone of every row whose callback returns anything but `false`, so a bare return there rewrote
 * every row - `resultBytes` blobs included - inside the `versionchange` transaction on the critical
 * path of `db.open()`. Each upgrade must write only the rows whose stored state it changes.
 */
import Dexie from 'dexie';

const DB_NAME = 'TridentMain';

const bigRow = (id: string, type: string) => ({
  id,
  type,
  status: 2,
  accountId: 'acc',
  initiatedAt: 1,
  completedAt: 1,
  resultBytes: new Uint8Array(1024)
});

describe('transactions upgrades', () => {
  it('writes only the rows the upgrade changes, and writes them correctly', async () => {
    await Dexie.delete(DB_NAME);

    // Seed at v1.2 - before the v1.3 bridge rename and the v1.4 consume backfill. A fixture per
    // ARM: every `??` fallback has both sides, and each declining condition has a row that takes it.
    const legacy = new Dexie(DB_NAME);
    legacy.version(1.2).stores({ transactions: 'id, accountId, transactionId, initiatedAt, completedAt' });
    await legacy.open();
    await legacy.table('transactions').bulkPut([
      // v1.3: fallback side of every ?? (no extraInputs, no faucetId), status 2 -> 'pending'
      bigRow('bridge-bare', 'bridge'),
      // v1.3: populated side, and status != 2 -> 'not-applicable'
      {
        ...bigRow('bridge-full', 'bridge'),
        status: 1,
        faucetId: 'faucet-1',
        extraInputs: { destinationAddress: '0xdead', destinationNetwork: 7 }
      },
      // v1.4: the backfill arm
      { ...bigRow('consume-1', 'consume'), noteId: 'note-1' },
      // v1.4: declines - already has noteIds
      { ...bigRow('consume-done', 'consume'), noteId: 'note-2', noteIds: ['note-2'] },
      // v1.4: declines - consume with no noteId
      bigRow('consume-bare', 'consume'),
      // neither upgrade touches these
      bigRow('send-1', 'send'),
      bigRow('send-2', 'send'),
      { ...bigRow('send-mainnet', 'send'), badgeNetwork: 'mainnet' },
      { ...bigRow('send-testnet', 'send'), badgeNetwork: 'testnet' },
      { ...bigRow('send-restored', 'send'), badgeNetwork: 'mainnet', restoredFromBackup: true }
    ]);
    legacy.close();

    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });

    const upgradeIndexes: string[] = [];
    repo!.db.use({
      stack: 'dbcore',
      name: 'upgrade-query-indexes',
      level: 1,
      create: down => ({
        ...down,
        table: name => {
          const table = down.table(name);
          if (name !== 'transactions') return table;
          return {
            ...table,
            query: request => {
              upgradeIndexes.push(request.query.index.name ?? '');
              return table.query(request);
            },
            openCursor: request => {
              upgradeIndexes.push(request.query.index.name ?? '');
              return table.openCursor(request);
            }
          };
        }
      })
    });

    const written: string[] = [];
    repo!.transactions.hook('updating', (_mods, primKey) => {
      written.push(String(primKey));
    });

    await repo!.db.open();
    expect(upgradeIndexes).toContain('[badgeNetwork+status+type]');
    const rows = await repo!.transactions.toArray();
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    const get = (id: string) => {
      const r = byId[id];
      if (!r) throw new Error(`row ${id} missing after upgrade`);
      return r;
    };

    expect(written).not.toContain('send-1');
    expect(written.sort()).toEqual(['bridge-bare', 'bridge-full', 'consume-1', 'send-mainnet']);

    // ...and WHAT they became. Without these, deleting either upgrade body still passes.
    expect(get('bridge-bare').type).toBe('bridged-send');
    expect(get('bridge-bare').extraInputs).toMatchObject({
      provider: 'agglayer',
      destinationAddress: '',
      destinationNetwork: 0,
      sourceFaucetId: '',
      claimStatus: 'pending'
    });
    // The populated side. `destinationAddress` is read as a PAIR with `claimStatus` by the L1
    // claim prompt, so losing the `prev.` here would silently strand every migrated legacy claim.
    expect(get('bridge-full').extraInputs).toMatchObject({
      provider: 'agglayer',
      destinationAddress: '0xdead',
      destinationNetwork: 7,
      sourceFaucetId: 'faucet-1',
      claimStatus: 'not-applicable'
    });
    expect(get('consume-1').noteIds).toEqual(['note-1']);
    expect(get('consume-done').noteIds).toEqual(['note-2']);
    expect(get('consume-bare').noteIds).toBeUndefined();
    // The blobs the whole PR is about must survive a migration untouched.
    expect(get('send-1').resultBytes).toBeDefined();
    expect(get('send-mainnet').badgeEvidenceRevision).toEqual(expect.any(String));
    for (const row of rows.filter(row => row.id !== 'send-mainnet')) {
      expect(row).not.toHaveProperty('badgeEvidenceRevision');
    }

    repo!.db.close();
    await Dexie.delete(DB_NAME);
  });

  it('indexes the rows stored before v1.7 by type', async () => {
    await Dexie.delete(DB_NAME);

    const legacy = new Dexie(DB_NAME);
    legacy.version(1.6).stores({
      transactions:
        'id, accountId, transactionId, initiatedAt, completedAt, noteId, *noteIds, noteDelivery, extraInputs.destinationAddress, extraInputs.swapOrderTxId'
    });
    await legacy.open();
    await legacy
      .table('transactions')
      .bulkPut([
        bigRow('send-1', 'send'),
        bigRow('receive-1', 'bridged-receive'),
        bigRow('bridge-out-1', 'bridged-send'),
        bigRow('bridge-out-2', 'bridged-send')
      ]);
    legacy.close();

    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });
    await repo!.db.open();

    expect((await repo!.transactions.where('type').equals('bridged-send').primaryKeys()).sort()).toEqual([
      'bridge-out-1',
      'bridge-out-2'
    ]);
    expect(await repo!.transactions.where('type').equals('bridged-receive').primaryKeys()).toEqual(['receive-1']);

    repo!.db.close();
    await Dexie.delete(DB_NAME);
  });

  // The SDK stopped re-sending a failed private note, so the sweep's retries are the only ones. A row
  // that spent the old four-attempt budget inside the new 72-hour window gets the new schedule once.
  it('re-arms the delivery schedule of a recent row that spent the old budget, and no other', async () => {
    await Dexie.delete(DB_NAME);
    const now = Math.floor(Date.now() / 1000);
    const owed = (id: string, ageSeconds: number, fields: Record<string, unknown>) => ({
      ...bigRow(id, 'send'),
      initiatedAt: now - ageSeconds,
      completedAt: now - ageSeconds,
      outputNoteIds: [`0x${id}`],
      ...fields
    });

    const legacy = new Dexie(DB_NAME);
    legacy.version(2).stores({
      transactions:
        'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId,type',
      spendingLimits: 'accountId,revision'
    });
    await legacy.open();
    await legacy.table('transactions').bulkPut([
      owed('pending-spent', 2 * 3600, { noteDelivery: 'pending', relayAttempts: 4, nextRelayAt: now + 1800 }),
      owed('undelivered-old', 80 * 3600, { noteDelivery: 'undelivered', relayAttempts: 4, nextRelayAt: now - 60 }),
      owed('relayed-spent', 2 * 3600, { noteDelivery: 'relayed', relayAttempts: 4, nextRelayAt: now + 1800 }),
      owed('restored-spent', 2 * 3600, {
        noteDelivery: 'undelivered',
        relayAttempts: 4,
        nextRelayAt: now + 1800,
        restoredFromBackup: true
      }),
      owed('undelivered-unspent', 2 * 3600, { noteDelivery: 'undelivered', relayAttempts: 2, nextRelayAt: now + 1800 })
    ]);
    legacy.close();

    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });
    const written: string[] = [];
    repo!.transactions.hook('updating', (_mods, primKey) => {
      written.push(String(primKey));
    });

    await repo!.db.open();
    const byId = Object.fromEntries((await repo!.transactions.toArray()).map(row => [row.id, row]));

    expect(written).toEqual(['pending-spent']);
    expect(byId['pending-spent']).toMatchObject({ relayAttempts: 1, noteDelivery: 'pending' });
    expect(byId['pending-spent']!.nextRelayAt).toBeUndefined();
    expect(byId['pending-spent']!.resultBytes).toBeDefined();
    expect(byId['undelivered-old']).toMatchObject({ relayAttempts: 4, nextRelayAt: now - 60 });
    expect(byId['relayed-spent']).toMatchObject({ relayAttempts: 4, nextRelayAt: now + 1800 });
    expect(byId['restored-spent']).toMatchObject({ relayAttempts: 4, nextRelayAt: now + 1800 });
    expect(byId['undelivered-unspent']).toMatchObject({ relayAttempts: 2, nextRelayAt: now + 1800 });
    for (const row of Object.values(byId)) expect(row).not.toHaveProperty('badgeEvidenceRevision');
    expect(repo!.db.verno).toBe(5.4);
    expect(repo!.db.table('recovery').schema.primKey.keyPath).toBe('id');
    expect(repo!.db.table('shieldBurners').schema.primKey.keyPath).toEqual(['accountPublicKey', 'origin']);
    expect(repo!.db.table('shieldRelayJobs').schema.primKey.keyPath).toBe('jobId');

    repo!.db.close();
    await Dexie.delete(DB_NAME);
  });

  it('upgrades a populated 3.3 database to 3.4 carrying forward all tables and adding status/heldNoteIds indexes without rewriting blobs', async () => {
    await Dexie.delete(DB_NAME);
    const legacy = new Dexie(DB_NAME);
    legacy.version(3.3).stores({
      transactions:
        'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId,type,[badgeNetwork+status+type],[badgeNetwork+status+type+badgeEvidenceRevision],[recoveredBadgeNetwork+status+type+badgeEvidenceRevision]',
      spendingLimits: 'accountId,revision',
      portfolioObservations: '[accountId+network+rpcUrl+currency+bucket],[accountId+network+rpcUrl+currency+capturedAt]'
    });
    await legacy.open();
    await legacy.table('transactions').bulkPut([
      { ...bigRow('send-v33', 'send'), status: 2, completedAt: 1000 },
      { ...bigRow('exec-v33', 'execute'), status: 2, completedAt: 1000, heldNoteIds: ['n-1', 'n-2'] },
      { ...bigRow('queued-v33', 'consume'), status: 0, completedAt: undefined }
    ]);
    await legacy
      .table('spendingLimits')
      .put({ accountId: 'acc', limit: '50', revision: 'rev-1', createdAt: 1, updatedAt: 1 });
    await legacy.table('portfolioObservations').put({
      accountId: 'acc',
      network: 'mainnet',
      rpcUrl: 'https://rpc',
      currency: 'USD',
      bucket: 900_000,
      capturedAt: 900_000,
      value: '12.34',
      coverage: 'complete',
      coverageKey: 'k'
    });
    legacy.close();

    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });
    const written: string[] = [];
    repo!.transactions.hook('updating', (_mods, primKey) => {
      written.push(String(primKey));
    });

    await repo!.db.open();
    expect(repo!.db.verno).toBe(5.4);
    expect(written).toEqual([]);
    expect((await repo!.transactions.get('send-v33'))?.resultBytes).toBeDefined();
    expect(await repo!.spendingLimits.get('acc')).toMatchObject({ limit: '50' });
    expect(await repo!.portfolioObservations.count()).toBe(1);
    expect(await repo!.transactions.where('status').equals(0).primaryKeys()).toEqual(['queued-v33']);
    expect(await repo!.transactions.where('[status+type]').equals([2, 'send']).primaryKeys()).toEqual(['send-v33']);
    expect(await repo!.transactions.where('[status+completedAt]').between([2, 500], [2, 1500]).primaryKeys()).toEqual([
      'exec-v33',
      'send-v33'
    ]);
    expect(await repo!.transactions.where('heldNoteIds').equals('n-2').primaryKeys()).toEqual(['exec-v33']);

    repo!.db.close();
    await Dexie.delete(DB_NAME);
  });

  it('recomputes recipient evidence from v3.6 history before trusting an indexed hit', async () => {
    await Dexie.delete(DB_NAME);
    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });

    const legacy = new Dexie(DB_NAME);
    legacy.version(3.6).stores({ transactions: repo!.TRANSACTIONS_V3_4_STORE });
    const sender = 'mtst1sender';
    const real = '0x0000000000000000000000000000000000000001';
    const forged = '0x0000000000000000000000000000000000000002';
    try {
      await legacy.table('transactions').bulkPut([
        { ...bigRow('legacy-send', 'send'), accountId: `${sender}_route`, secondaryAccountId: real },
        {
          ...bigRow('legacy-restored', 'send'),
          accountId: sender,
          secondaryAccountId: forged,
          restoredFromBackup: true,
          recipientEvidence: [sender, forged]
        }
      ]);
      legacy.close();

      await expect(repo!.hasSentToRecipient(sender, forged)).resolves.toBe(false);
      await expect(repo!.hasSentToRecipient(sender, real)).resolves.toBe(true);
      const restored = await repo!.transactions.get('legacy-restored');
      expect(restored?.recipientEvidence).toBeUndefined();
      expect(restored?.resultBytes).toEqual(new Uint8Array(1024));
    } finally {
      legacy.close();
      repo!.db.close();
      await Dexie.delete(DB_NAME);
    }
  });

  it('resumes the next batch after a cloned compound primary key', async () => {
    await Dexie.delete(DB_NAME);
    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });
    const legacy = new Dexie(DB_NAME);
    legacy.version(3.6).stores({ transactions: repo!.TRANSACTIONS_V3_4_STORE });
    const sender = 'mtst1sender';
    const recipient = '0x0000000000000000000000000000000000000001';
    const table = repo!.transactions;
    const bulkGet = table.bulkGet.bind(table);
    let reads = 0;
    const spy = jest.spyOn(table, 'bulkGet').mockImplementation(keys => {
      if (++reads > 6) throw new Error('recipient history did not advance past the first compound key page');
      return bulkGet(keys);
    });

    try {
      await legacy
        .table('transactions')
        .bulkPut([
          ...Array.from({ length: 16 }, (_, index) => ({ ...bigRow('prior', 'consume'), id: [index] })),
          { ...bigRow('next-batch', 'send'), id: [16], accountId: sender, secondaryAccountId: recipient }
        ]);
      legacy.close();

      await expect(repo!.hasSentToRecipient(sender, recipient)).resolves.toBe(true);
      const progress = await repo!.db.table(repo!.Table.RecipientHistory).get('history');
      expect(progress).toEqual({ id: 'history', complete: true, version: 2 });
    } finally {
      spy.mockRestore();
      legacy.close();
      repo!.db.close();
      await Dexie.delete(DB_NAME);
    }
  });

  it('upgrades a populated 3.9 database to v4 adding rewardsReceipts without rewriting transaction blobs', async () => {
    await Dexie.delete(DB_NAME);
    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });

    const legacy = new Dexie(DB_NAME);
    legacy.version(3.9).stores({
      transactions:
        'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId,type,[badgeNetwork+status+type],[badgeNetwork+status+type+badgeEvidenceRevision],[recoveredBadgeNetwork+status+type+badgeEvidenceRevision],status,[status+type],[status+completedAt],*heldNoteIds,recipientEvidence,recipientEvidencePending',
      spendingLimits: 'accountId,revision',
      portfolioObservations:
        '[accountId+network+rpcUrl+currency+bucket],[accountId+network+rpcUrl+currency+capturedAt]',
      positionEvents: '++seq,&key,txId,[accountId+network+faucetId+seq],[accountId+network+eventAt]',
      recipientHistory: 'id',
      perpsTransfers: repo!.PERPS_TRANSFERS_V3_8_STORE,
      predictionsTransfers: repo!.PREDICTIONS_TRANSFERS_V3_9_STORE
    });
    await legacy.open();
    await legacy.table('transactions').put({ ...bigRow('v39-row', 'send'), status: 2, badgeNetwork: 'mainnet' });
    await legacy.table('predictionsTransfers').put({
      id: 'pred-v39',
      accountId: 'acc',
      burnerIndex: 0,
      status: 'completed',
      createdAt: 100
    });
    legacy.close();

    const written: string[] = [];
    repo!.transactions.hook('updating', (_mods, primKey) => {
      written.push(String(primKey));
    });

    await repo!.db.open();
    expect(repo!.db.verno).toBe(5.4);
    expect(written).toEqual([]);
    expect((await repo!.transactions.get('v39-row'))?.resultBytes).toEqual(new Uint8Array(1024));
    expect(await repo!.predictionsTransfers.get('pred-v39')).toMatchObject({ status: 'completed' });
    await expect(repo!.rewardsReceipts.count()).resolves.toBe(0);

    repo!.db.close();
    await Dexie.delete(DB_NAME);
  });

  it('re-indexes stale recipientEvidence from an unversioned checkpoint on upgrade without rewriting blobs in db.open()', async () => {
    await Dexie.delete(DB_NAME);
    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });

    const refundedDest = '0x0000000000000000000000000000000000000098';
    const legacy = new Dexie(DB_NAME);
    legacy.version(3.9).stores({
      transactions:
        'id,accountId,transactionId,initiatedAt,completedAt,noteId,*noteIds,noteDelivery,extraInputs.destinationAddress,extraInputs.swapOrderTxId,spendingLimitAuthorizationId,type,[badgeNetwork+status+type],[badgeNetwork+status+type+badgeEvidenceRevision],[recoveredBadgeNetwork+status+type+badgeEvidenceRevision],status,[status+type],[status+completedAt],*heldNoteIds,recipientEvidence,recipientEvidencePending',
      spendingLimits: 'accountId,revision',
      portfolioObservations:
        '[accountId+network+rpcUrl+currency+bucket],[accountId+network+rpcUrl+currency+capturedAt]',
      positionEvents: '++seq,&key,txId,[accountId+network+faucetId+seq],[accountId+network+eventAt]',
      recipientHistory: 'id',
      perpsTransfers: repo!.PERPS_TRANSFERS_V3_8_STORE,
      predictionsTransfers: repo!.PREDICTIONS_TRANSFERS_V3_9_STORE
    });
    await legacy.open();
    await legacy.table('recipientHistory').put({ id: 'history', complete: true });
    await legacy.table('transactions').put({
      ...bigRow('stale-v51', 'bridged-send'),
      accountId: 'mtst1sender',
      secondaryAccountId: 'mm1deposit',
      status: 2,
      recipientEvidence: ['mtst1sender', refundedDest],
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
    legacy.close();

    const writtenDuringOpen: string[] = [];
    repo!.transactions.hook('updating', (_mods, primKey) => {
      writtenDuringOpen.push(String(primKey));
    });
    try {
      await repo!.db.open();
      expect(repo!.db.verno).toBe(5.4);
      expect(writtenDuringOpen).toEqual([]);

      await expect(repo!.hasSentToRecipient('mtst1sender', refundedDest)).resolves.toBe(false);
      expect((await repo!.transactions.get('stale-v51'))?.recipientEvidence).toBeUndefined();
      expect(await repo!.db.table(repo!.Table.RecipientHistory).get('history')).toEqual({
        id: 'history',
        complete: true,
        version: 2
      });
    } finally {
      legacy.close();
      repo!.db.close();
      await Dexie.delete(DB_NAME);
    }
  });

  it('upgrades a populated 5.2 database keeping recovery data and creating Burner Shield and Borrow tables', async () => {
    await Dexie.delete(DB_NAME);
    const legacy = new Dexie(DB_NAME);
    legacy.version(5.2).stores({
      recovery: 'id'
    });
    await legacy.open();
    await legacy.table('recovery').put({ id: 'wallet', generation: 'gen-v52' });
    legacy.close();

    let repo: typeof import('./repo');
    jest.isolateModules(() => {
      repo = require('./repo');
    });
    try {
      await repo!.db.open();
      expect(repo!.db.verno).toBe(5.4);
      await expect(repo!.db.table('recovery').get('wallet')).resolves.toEqual({
        id: 'wallet',
        generation: 'gen-v52'
      });
      const shieldBurnerSchema = repo!.db.table(repo!.Table.ShieldBurners).schema;
      expect(shieldBurnerSchema.primKey.keyPath).toEqual(['accountPublicKey', 'origin']);
      expect(shieldBurnerSchema.indexes.map(index => index.name)).toEqual(
        expect.arrayContaining([
          'origin',
          'accountPublicKey',
          '[accountPublicKey+siteIndex]',
          'address',
          'retiredAt',
          'lastActiveAt'
        ])
      );
      const shieldJobSchema = repo!.db.table(repo!.Table.ShieldRelayJobs).schema;
      expect(shieldJobSchema.primKey.keyPath).toBe('jobId');
      expect(shieldJobSchema.indexes.map(index => index.name)).toEqual(
        expect.arrayContaining([
          'chainId',
          'burnerAddress',
          'sentHashes',
          'finalTxHash',
          'batchId',
          'status',
          'updatedAt'
        ])
      );
      const borrowSchema = repo!.db.table(repo!.Table.BorrowLoans).schema;
      expect(borrowSchema.primKey.keyPath).toBe('id');
      expect(borrowSchema.indexes.map(index => index.name)).toEqual(['accountId']);
    } finally {
      legacy.close();
      repo!.db.close();
      await Dexie.delete(DB_NAME);
    }
  });
});
