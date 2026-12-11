import type { RpcClient } from '@miden-sdk/miden-sdk/lazy';

import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { restoreClaimPacketsFromHistoryTransactions, syncClaimPacketStatuses } from './recovery';
import { checkPacketSlotStatuses } from './transport';
import type { IClaimPacketRecord, IClaimPacketSlotRecord } from './types';

const reclaimSettlement = (packId: string, noteId: string) => ({
  claimPacketReclaimSettlement: { packId, noteIds: [noteId] }
});

jest.mock('./transport', () => ({
  checkPacketSlotStatuses: jest.fn(async ({ slots }: { slots: { noteId: string; nullifierHex: string }[] }) => {
    const map = new Map();
    for (const s of slots) {
      map.set(s.noteId.toLowerCase(), {
        noteId: s.noteId.toLowerCase(),
        nullifierHex: s.nullifierHex.toLowerCase(),
        isCommitted: true,
        isSpent: s.noteId.toLowerCase().endsWith('0'),
        spentAtBlock: s.noteId.toLowerCase().endsWith('0') ? 45 : undefined
      });
    }
    return map;
  })
}));

describe('claim-links recovery reconciliation', () => {
  beforeEach(async () => {
    await Repo.db.open();
    await Repo.transactions.clear();
    await Repo.claimPackets.clear();
  });

  const makePacket = (packId: string, overrides: Partial<IClaimPacketRecord> = {}): IClaimPacketRecord => ({
    packId,
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: '0x111111111111111111111111111111',
    faucetId: '0x222222222222222222222222222222',
    totalAmount: '200',
    slotCount: 2,
    createdAtBlock: 10,
    reclaimHeight: 50,
    createdAt: 1000,
    updatedAt: 1000,
    txId: 'tx-send-1',
    slots: [
      {
        index: 0,
        noteId: '0xnote0',
        nullifier: '0xnull0',
        serialHex: '0x'.padEnd(66, '1'),
        digestHex: '0x'.padEnd(66, '2'),
        tag: 1,
        amount: '100',
        status: 'pending'
      },
      {
        index: 1,
        noteId: '0xnote1',
        nullifier: '0xnull1',
        serialHex: '0x'.padEnd(66, '3'),
        digestHex: '0x'.padEnd(66, '4'),
        tag: 2,
        amount: '100',
        status: 'pending'
      }
    ],
    ...overrides
  });

  it('checks active history slots in serial batches of at most 32', async () => {
    const packets = Array.from({ length: 17 }, (_, index) => {
      const packet = makePacket(`batch-${index}`, { txId: undefined, createdAt: index, createdAtBlock: 10 + index });
      packet.slots = packet.slots.map(slot => ({
        ...slot,
        noteId: `${packet.packId}-${slot.index}`,
        status: 'expired'
      }));
      return packet;
    });
    const foreign = makePacket('batch-devnet', { network: 'devnet', txId: undefined, createdAt: 20 });
    foreign.slots = foreign.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
    await Repo.claimPackets.bulkAdd([...packets, foreign]);
    const lookup = jest.mocked(checkPacketSlotStatuses);
    lookup.mockClear();

    let finishFirstLookup = () => {};
    const firstLookupPending = new Promise<void>(resolve => {
      finishFirstLookup = resolve;
    });
    let notifyFirstLookup = () => {};
    const firstLookupStarted = new Promise<void>(resolve => {
      notifyFirstLookup = resolve;
    });
    lookup.mockImplementationOnce(async () => {
      notifyFirstLookup();
      await firstLookupPending;
      return new Map();
    });

    const rpcClient: RpcClient = Object.create(null);
    const options = { network: packets[0]!.network, rpcClient };
    const refresh = syncClaimPacketStatuses(options);
    await firstLookupStarted;
    try {
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      finishFirstLookup();
      await refresh;
    }

    const batches = lookup.mock.calls.map(([{ slots, createdAtBlock }]) => ({ size: slots.length, createdAtBlock }));
    expect(batches).toEqual([
      { size: 32, createdAtBlock: 11 },
      { size: 2, createdAtBlock: 10 }
    ]);
    expect(lookup.mock.calls.flatMap(([{ slots }]) => slots.map(slot => slot.noteId))).not.toContain('0xnote0');
    expect(await Repo.claimPackets.get(foreign.packId)).toEqual(foreign);
  });

  it.each<IClaimPacketRecord['network'] | undefined>(['devnet', undefined])(
    'does not apply chain status or expiry to testnet packets when the refresh network is %s',
    async network => {
      const packet = makePacket('unmatched-network', { txId: undefined });
      packet.slots = packet.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
      await Repo.claimPackets.put(packet);
      const lookup = jest.mocked(checkPacketSlotStatuses);
      lookup.mockClear();

      const rpcClient: RpcClient = Object.create(null);
      const options = { network, rpcClient, currentBlockHeight: 60 };
      const [updated] = await syncClaimPacketStatuses(options);

      expect(updated?.slots.map(slot => slot.status)).toEqual(['unclaimed', 'unclaimed']);
      expect(lookup).not.toHaveBeenCalled();
    }
  );

  it('attributes a partial reclaim only to its recorded executed inputs', async () => {
    const packet = makePacket('partial-reclaim', { txId: undefined });
    packet.slots = packet.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
    await Repo.claimPackets.put(packet);
    const claimPacketReclaimSlots = packet.slots.map(slot => ({
      packId: packet.packId,
      slotIndex: slot.index,
      noteId: slot.noteId,
      faucetId: packet.faucetId,
      amount: slot.amount,
      senderAccountId: packet.senderAccountId,
      serialHex: slot.serialHex,
      digestHex: slot.digestHex,
      tag: slot.tag,
      createdAtBlock: packet.createdAtBlock,
      reclaimHeight: packet.reclaimHeight,
      isReclaim: true
    }));
    const extraInputs = {
      claimPacketReclaimSlots,
      ...reclaimSettlement(packet.packId, '0xnote1')
    };
    const receipt = {
      type: 'consume',
      accountId: packet.senderAccountId,
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      completedAt: 2,
      displayIcon: 'RECEIVE'
    } as const;
    await Repo.transactions.bulkAdd([
      { ...receipt, id: 'tx-partial-reclaim', transactionId: 'chain-partial-reclaim', extraInputs },
      { ...receipt, id: 'tx-other-packet', extraInputs: reclaimSettlement('other-packet', '0xnote0') }
    ]);
    jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(async () => {
      await Repo.claimPackets.update(packet.packId, {
        slots: packet.slots.map(slot => (slot.index === 1 ? { ...slot, status: 'claimed', claimedAt: 1700 } : slot))
      });
      return new Map(
        packet.slots.map(slot => [
          slot.noteId,
          { noteId: slot.noteId, nullifierHex: slot.nullifier, isCommitted: true, isSpent: true }
        ])
      );
    });
    const rpcClient: RpcClient = Object.create(null);

    await syncClaimPacketStatuses({ network: 'testnet', rpcClient, currentBlockHeight: 60 });

    expect((await Repo.claimPackets.get(packet.packId))?.slots).toEqual([
      expect.objectContaining({ status: 'claimed' }),
      expect.objectContaining({ status: 'reclaimed', txId: 'chain-partial-reclaim', claimedAt: 2000 })
    ]);
  });

  it('preserves a settlement written while packet refresh waits for RPC', async () => {
    const packet = makePacket('refresh-race', { txId: undefined });
    packet.slots = packet.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
    await Repo.claimPackets.put(packet);
    let finishLookup = () => {};
    const lookupCanFinish = new Promise<void>(resolve => {
      finishLookup = resolve;
    });
    let startLookup = () => {};
    const lookupStarted = new Promise<void>(resolve => {
      startLookup = resolve;
    });
    jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(async ({ slots }) => {
      startLookup();
      await lookupCanFinish;
      return new Map(
        slots.map(slot => [
          slot.noteId,
          { noteId: slot.noteId, nullifierHex: slot.nullifierHex, isCommitted: true, isSpent: false }
        ])
      );
    });
    const rpcClient: RpcClient = Object.create(null);
    const refresh = syncClaimPacketStatuses({ network: 'testnet', rpcClient, currentBlockHeight: 60 });

    await lookupStarted;
    try {
      await Repo.claimPackets.update(packet.packId, {
        slots: packet.slots.map(slot =>
          slot.index === 0 ? { ...slot, status: 'reclaimed', txId: 'chain-reclaim', claimedAt: 1300 } : slot
        )
      });
    } finally {
      finishLookup();
    }

    const [refreshed] = await refresh;
    const slots = [
      expect.objectContaining({ status: 'reclaimed', txId: 'chain-reclaim', claimedAt: 1300 }),
      expect.objectContaining({ status: 'expired' })
    ];
    expect((await Repo.claimPackets.get(packet.packId))?.slots).toEqual(slots);
    expect(refreshed?.slots).toEqual(slots);
  });

  it.each(['a replacement packet', 'newer settlements'] as const)(
    'keeps %s untouched when an RPC refresh finishes late',
    async newerData => {
      const packet = makePacket('replaced-during-refresh', { txId: undefined });
      packet.slots = packet.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
      await Repo.claimPackets.put(packet);
      const replacement: IClaimPacketRecord =
        newerData === 'a replacement packet'
          ? { ...packet, network: 'devnet' }
          : {
              ...packet,
              slots: packet.slots.map(slot => ({
                ...slot,
                status: 'reclaimed',
                claimedAt: 2200,
                txId: 'newer-reclaim'
              }))
            };
      jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(async () => {
        await Repo.claimPackets.put(replacement);
        return new Map();
      });

      expect(
        await syncClaimPacketStatuses({ network: 'testnet', rpcClient: {} as RpcClient, currentBlockHeight: 60 })
      ).toEqual([replacement]);
      expect(await Repo.claimPackets.get(packet.packId)).toEqual(replacement);
    }
  );

  it('transitions pending sent slots on Completed tx and reconciles RPC nullifiers and expiry', async () => {
    await Repo.transactions.add({
      id: 'tx-send-1',
      type: 'send',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SEND',
      faucetId: '0x222222222222222222222222222222'
    });
    await Repo.claimPackets.put(makePacket('pack-1'));

    const updated = await syncClaimPacketStatuses({
      network: 'testnet',
      rpcClient: {} as RpcClient,
      currentBlockHeight: 55
    });

    expect(updated).toHaveLength(1);
    expect(updated[0]!.slots[0]!.status).toBe('claimed');
    expect(updated[0]!.slots[1]!.status).toBe('expired');

    // Second pass when failed send -> marks pending as expired
    await Repo.claimPackets.clear();
    await Repo.transactions.update('tx-send-1', { status: ITransactionStatus.Failed });
    await Repo.claimPackets.put(makePacket('pack-failed'));
    const failedRes = await syncClaimPacketStatuses({ currentBlockHeight: 20 });
    expect(failedRes[0]!.slots.every(s => s.status === 'expired')).toBe(true);

    // Empty table -> []
    await Repo.claimPackets.clear();
    expect(await syncClaimPacketStatuses()).toEqual([]);

    // Non-RPC height-based expiry fallback + unchanged pass + reclaim tx reconciliation
    await Repo.claimPackets.put(
      makePacket('pack-local-expiry', {
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xnote0',
            nullifier: '0xnull0',
            serialHex: '0x'.padEnd(66, '1'),
            digestHex: '0x'.padEnd(66, '2'),
            tag: 1,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );
    const localExpired = await syncClaimPacketStatuses({ network: 'testnet', currentBlockHeight: 60 });
    expect(localExpired[0]!.slots[0]!.status).toBe('expired');

    // Unchanged pass when already expired & no RPC
    const unchanged = await syncClaimPacketStatuses({ network: 'testnet', currentBlockHeight: 60 });
    expect(unchanged[0]!.slots[0]!.status).toBe('expired');

    // Completed reclaim tx causes RPC-spent slot to transition to 'reclaimed'
    await Repo.transactions.add({
      id: 'tx-reclaim-1',
      type: 'consume',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Completed,
      initiatedAt: 2,
      displayIcon: 'RECEIVE',
      faucetId: '0x222222222222222222222222222222',
      extraInputs: {
        ...reclaimSettlement('pack-local-expiry', '0xnote0'),
        claimPacketClaim: {
          packId: 'pack-local-expiry',
          slotIndex: 0,
          noteId: '0xnote0',
          serialHex: '0x'.padEnd(66, '1'),
          digestHex: '0x'.padEnd(66, '2'),
          tag: 1,
          reclaimHeight: 50,
          senderAccountId: '0x111111111111111111111111111111',
          faucetId: '0x222222222222222222222222222222',
          amount: '100',
          isReclaim: true
        }
      }
    });
    const reclaimed = await syncClaimPacketStatuses({
      network: 'testnet',
      rpcClient: {} as RpcClient,
      currentBlockHeight: 60
    });
    expect(reclaimed[0]!.slots[0]!.status).toBe('reclaimed');

    // Additional recovery branches: default args, claimed role with RPC, unchanged tx status, before reclaimHeight
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.transactions.add({
      id: 'tx-completed-noop',
      type: 'send',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Completed,
      initiatedAt: 3,
      displayIcon: 'SEND',
      faucetId: '0x222222222222222222222222222222'
    });
    await Repo.transactions.add({
      id: 'tx-failed-noop',
      type: 'send',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Failed,
      initiatedAt: 4,
      displayIcon: 'SEND',
      faucetId: '0x222222222222222222222222222222'
    });
    await Repo.claimPackets.put(
      makePacket('pack-noop-completed', {
        txId: 'tx-completed-noop',
        slots: [
          {
            index: 0,
            noteId: '0xnote0',
            nullifier: '0xnull0',
            serialHex: '0x1',
            digestHex: '0x2',
            tag: 1,
            amount: '100',
            status: 'claimed'
          }
        ]
      })
    );
    await Repo.claimPackets.put(
      makePacket('pack-noop-failed', {
        txId: 'tx-failed-noop',
        slots: [
          {
            index: 0,
            noteId: '0xnote1',
            nullifier: '0xnull1',
            serialHex: '0x3',
            digestHex: '0x4',
            tag: 2,
            amount: '100',
            status: 'expired'
          }
        ]
      })
    );
    await Repo.claimPackets.put(
      makePacket('pack-claimed-role', {
        role: 'claimed',
        txId: 'tx-c1',
        reclaimHeight: 500,
        slots: [
          {
            index: 0,
            noteId: '0xnote1',
            nullifier: '0xnull1',
            serialHex: '0x5',
            digestHex: '0x6',
            tag: 3,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );

    const noArgsRes = await syncClaimPacketStatuses();
    expect(noArgsRes).toHaveLength(3);
    const beforeExpiryRpc = await syncClaimPacketStatuses({
      network: 'testnet',
      rpcClient: {} as RpcClient,
      currentBlockHeight: 10
    });
    expect(beforeExpiryRpc.find(p => p.packId === 'pack-claimed-role')?.slots[0]?.status).toBe('unclaimed');

    // Terminal reclaimed slot remains unchanged & sent unclaimed slot reconciles spent via RPC
    await Repo.claimPackets.put(
      makePacket('pack-reclaimed-role', {
        role: 'sent',
        txId: 'tx-completed-noop',
        reclaimHeight: 500,
        slots: [
          {
            index: 0,
            noteId: '0xnote0',
            nullifier: '0xnull0',
            serialHex: '0x1',
            digestHex: '0x2',
            tag: 1,
            amount: '100',
            status: 'reclaimed'
          },
          {
            index: 1,
            noteId: '0xnote1',
            nullifier: '0xnull1',
            serialHex: '0x3',
            digestHex: '0x4',
            tag: 2,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );
    const { checkPacketSlotStatuses } = jest.requireMock('./transport') as { checkPacketSlotStatuses: jest.Mock };
    checkPacketSlotStatuses.mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true, spentAtBlock: 15 }]
      ])
    );
    const syncedClaimed = await syncClaimPacketStatuses({
      network: 'testnet',
      rpcClient: {} as RpcClient,
      currentBlockHeight: 20
    });
    const updatedPack = syncedClaimed.find(p => p.packId === 'pack-reclaimed-role');
    expect(updatedPack?.slots[0]?.status).toBe('reclaimed');
    expect(updatedPack?.slots[1]?.status).toBe('claimed');

    // Reconstructs missing ClaimPackets rows from send transaction extraInputs after DB wipe
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-restore-valid',
        accountId: '0x111111111111111111111111111111',
        type: 'send',
        displayIcon: 'SEND',
        initiatedAt: 500,
        completedAt: 550,
        status: ITransactionStatus.Completed,
        extraInputs: {
          claimPacket: {
            packId: 'pack-restored-1',
            mode: 'group',
            faucetId: '0x222222222222222222222222222222',
            totalAmount: '200',
            slotCount: 1,
            reclaimHeight: 900,
            memo: 'Recovered gift'
          },
          claimPacketReclaimMeta: {
            network: 'testnet',
            senderAccountId: '0x111111111111111111111111111111',
            createdAtBlock: 120,
            feeDustFaucetId: '0x333333333333333333333333333333',
            feeDustPerSlot: '500'
          },
          claimPacketReclaimSlots: [
            {
              index: 0,
              noteId: '0xnote0',
              nullifier: '0xnull0',
              serialHex: '0x1',
              digestHex: '0x2',
              tag: 1,
              amount: '200',
              feeDustAmount: '500',
              status: 'pending'
            }
          ]
        }
      },
      {
        id: 'tx-restore-incomplete',
        accountId: '0x111111111111111111111111111111',
        type: 'send',
        displayIcon: 'SEND',
        initiatedAt: 501,
        status: ITransactionStatus.Completed,
        extraInputs: {}
      }
    ]);
    await restoreClaimPacketsFromHistoryTransactions();
    const restoredRow = await Repo.claimPackets.get('pack-restored-1');
    expect(restoredRow?.network).toBe('testnet');
    expect(restoredRow?.feeDustPerSlot).toBe('500');
    expect(restoredRow?.memo).toBe('Recovered gift');
    expect(restoredRow?.slots[0]?.status).toBe('unclaimed');
    // Calling again skips already-present packIds
    await restoreClaimPacketsFromHistoryTransactions();
    expect(await Repo.claimPackets.count()).toBe(1);

    // Minimal send tx without optional meta/memo/completedAt/feeDustAmount/status defaults safely
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.transactions.add({
      id: 'tx-restore-minimal',
      accountId: '0xfallback-sender',
      type: 'send',
      displayIcon: 'SEND',
      initiatedAt: 700,
      status: ITransactionStatus.Completed,
      extraInputs: {
        claimPacket: {
          packId: 'pack-restored-min',
          mode: 'individual',
          faucetId: '0xfaucet',
          totalAmount: '100',
          slotCount: 1,
          reclaimHeight: 0
        },
        claimPacketReclaimSlots: [
          {
            index: 0,
            noteId: '0xmin',
            nullifier: '0xminu',
            serialHex: '0x1',
            digestHex: '0x2',
            tag: 1,
            amount: '100'
          } as unknown as NonNullable<import('./types').IClaimPacketRecord['slots']>[number]
        ]
      }
    });
    await restoreClaimPacketsFromHistoryTransactions();
    const restoredMin = await Repo.claimPackets.get('pack-restored-min');
    expect(restoredMin?.network).toBe('testnet');
    expect(restoredMin?.senderAccountId).toBe('0xfallback-sender');
    expect(restoredMin?.createdAtBlock).toBe(0);
    expect(restoredMin?.updatedAt).toBe(700);
    expect(restoredMin?.memo).toBeUndefined();
    expect(restoredMin?.slots[0]?.status).toBe('unclaimed');
  });

  it('derives restored slot status from send tx.status, expires failed sends with unclaimed slots, and attributes reclaimed per noteId', async () => {
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();

    const slotStatuses = [undefined, 'pending', 'unclaimed', 'reclaimed'] as const;
    const makeRestorableSend = (id: string, packId: string, status: ITransactionStatus) => ({
      id,
      accountId: '0x111111111111111111111111111111',
      type: 'send' as const,
      displayIcon: 'SEND' as const,
      initiatedAt: 800,
      status,
      extraInputs: {
        claimPacket: {
          packId,
          mode: 'group' as const,
          faucetId: '0x222222222222222222222222222222',
          totalAmount: '400',
          slotCount: slotStatuses.length,
          reclaimHeight: 900
        },
        claimPacketReclaimSlots: slotStatuses.map((slotStatus, index) => ({
          packId,
          slotIndex: index,
          index,
          noteId: `0x${packId}-n${index}`,
          nullifier: `0x${packId}-null${index}`,
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          // Some legacy history slots predate the stored status.
          status: slotStatus as IClaimPacketSlotRecord['status']
        }))
      }
    });

    await Repo.transactions.bulkAdd([
      makeRestorableSend('tx-send-failed-restore', 'pack-rest-failed', ITransactionStatus.Failed),
      makeRestorableSend('tx-send-queued-restore', 'pack-rest-queued', ITransactionStatus.Queued),
      makeRestorableSend('tx-send-completed-restore', 'pack-rest-completed', ITransactionStatus.Completed)
    ]);
    await restoreClaimPacketsFromHistoryTransactions();
    expect((await Repo.claimPackets.get('pack-rest-failed'))?.slots.map(slot => slot.status)).toEqual([
      'expired',
      'expired',
      'expired',
      'reclaimed'
    ]);
    expect((await Repo.claimPackets.get('pack-rest-queued'))?.slots.map(slot => slot.status)).toEqual([
      'pending',
      'pending',
      'pending',
      'reclaimed'
    ]);
    expect((await Repo.claimPackets.get('pack-rest-completed'))?.slots.map(slot => slot.status)).toEqual([
      'unclaimed',
      'unclaimed',
      'unclaimed',
      'reclaimed'
    ]);

    // Step 1: failed creation send transitions prematurely-unclaimed slots to expired
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.transactions.add({
      id: 'tx-send-failed-sync',
      accountId: '0x111111111111111111111111111111',
      type: 'send',
      displayIcon: 'SEND',
      initiatedAt: 1,
      status: ITransactionStatus.Failed
    });
    await Repo.claimPackets.put(
      makePacket('pack-failed-unclaimed', {
        txId: 'tx-send-failed-sync',
        slots: [
          {
            index: 0,
            noteId: '0xfn0',
            nullifier: '0xfnull0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );
    const failedSynced = await syncClaimPacketStatuses({ currentBlockHeight: 10 });
    expect(failedSynced[0]?.slots[0]?.status).toBe('expired');

    // Step 2: per-note reclaim attribution across recipient-claimed slot 0 and sender-reclaimed slot 1
    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-send-split',
        accountId: '0x111111111111111111111111111111',
        type: 'send',
        displayIcon: 'SEND',
        initiatedAt: 1,
        status: ITransactionStatus.Completed
      },
      {
        id: 'tx-reclaim-slot1',
        accountId: '0x111111111111111111111111111111',
        type: 'consume',
        displayIcon: 'RECEIVE',
        initiatedAt: 2,
        status: ITransactionStatus.Completed,
        extraInputs: {
          ...reclaimSettlement('pack-per-note', '0xnote1'),
          claimPacketReclaimSlots: [
            {
              packId: 'pack-per-note',
              slotIndex: 1,
              noteId: '0xnote1',
              faucetId: '0x222222222222222222222222222222',
              amount: '100',
              senderAccountId: '0x111111111111111111111111111111',
              serialHex: '0x03',
              digestHex: '0x04',
              tag: 2,
              createdAtBlock: 1,
              reclaimHeight: 50,
              isReclaim: true
            }
          ]
        }
      }
    ]);
    await Repo.claimPackets.put(
      makePacket('pack-per-note', {
        txId: 'tx-send-split',
        slots: [
          {
            index: 0,
            noteId: '0xnote0',
            nullifier: '0xnull0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'unclaimed'
          },
          {
            index: 1,
            noteId: '0xnote1',
            nullifier: '0xnull1',
            serialHex: '0x03',
            digestHex: '0x04',
            tag: 2,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );
    const { checkPacketSlotStatuses } = jest.requireMock('./transport') as { checkPacketSlotStatuses: jest.Mock };
    checkPacketSlotStatuses.mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true, spentAtBlock: 20 }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true, spentAtBlock: 60 }]
      ])
    );
    const perNote = await syncClaimPacketStatuses({
      network: 'testnet',
      rpcClient: {} as RpcClient,
      currentBlockHeight: 70
    });
    expect(perNote[0]?.slots[0]?.status).toBe('claimed');
    expect(perNote[0]?.slots[1]?.status).toBe('reclaimed');
  });
});
