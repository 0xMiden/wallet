import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import {
  markClaimPacketSlotsObservedSpent,
  reconcileStoredClaimPackets,
  restoreClaimPacketsFromHistoryTransactions,
  syncClaimPacketStatuses
} from './recovery';
import type { ClaimHistorySpentLookup } from './transport';
import type { IClaimPacketRecord, IClaimPacketSlotRecord } from './types';

const reclaimSettlement = (packId: string, noteId: string) => ({
  claimPacketReclaimSettlement: { packId, noteIds: [noteId] }
});

const lookupSpentNullifiers = jest.fn<ReturnType<ClaimHistorySpentLookup>, Parameters<ClaimHistorySpentLookup>>(
  async nullifiers => new Map(nullifiers.filter(hex => hex.endsWith('0')).map(hex => [hex.toLowerCase(), 45]))
);

describe('claim-links recovery reconciliation', () => {
  beforeEach(async () => {
    lookupSpentNullifiers.mockClear();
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
        nullifier: `${packet.packId}-${slot.index}-nullifier`,
        status: 'expired'
      }));
      return packet;
    });
    const foreign = makePacket('batch-devnet', { network: 'devnet', txId: undefined, createdAt: 20 });
    foreign.slots = foreign.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
    await Repo.claimPackets.bulkAdd([...packets, foreign]);

    let finishFirstLookup = () => {};
    const firstLookupPending = new Promise<void>(resolve => {
      finishFirstLookup = resolve;
    });
    let notifyFirstLookup = () => {};
    const firstLookupStarted = new Promise<void>(resolve => {
      notifyFirstLookup = resolve;
    });
    lookupSpentNullifiers.mockImplementationOnce(async () => {
      notifyFirstLookup();
      await firstLookupPending;
      throw new Error('history batch unavailable');
    });

    const options = { network: packets[0]!.network, lookupSpentNullifiers };
    const refresh = syncClaimPacketStatuses(options);
    await firstLookupStarted;
    try {
      expect(lookupSpentNullifiers).toHaveBeenCalledTimes(1);
    } finally {
      finishFirstLookup();
      await refresh;
    }

    const batches = lookupSpentNullifiers.mock.calls.map(([nullifiers, createdAtBlock]) => ({
      size: nullifiers.length,
      createdAtBlock
    }));
    expect(batches).toEqual([
      { size: 32, createdAtBlock: 11 },
      { size: 2, createdAtBlock: 10 }
    ]);
    expect(lookupSpentNullifiers.mock.calls.flatMap(([nullifiers]) => nullifiers)).not.toContain('0xnull0');
    expect(await Repo.claimPackets.get(foreign.packId)).toEqual(foreign);
  });

  it.each<IClaimPacketRecord['network'] | undefined>(['devnet', undefined])(
    'does not apply chain status or expiry to testnet packets when the refresh network is %s',
    async network => {
      const packet = makePacket('unmatched-network', { txId: undefined });
      packet.slots = packet.slots.map(slot => ({ ...slot, status: 'unclaimed' }));
      await Repo.claimPackets.put(packet);
      const options = { network, lookupSpentNullifiers, currentBlockHeight: 60 };
      const [updated] = await syncClaimPacketStatuses(options);

      expect(updated?.slots.map(slot => slot.status)).toEqual(['unclaimed', 'unclaimed']);
      expect(lookupSpentNullifiers).not.toHaveBeenCalled();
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
    lookupSpentNullifiers.mockImplementationOnce(async () => {
      await Repo.claimPackets.update(packet.packId, {
        slots: packet.slots.map(slot => (slot.index === 1 ? { ...slot, status: 'claimed', claimedAt: 1700 } : slot))
      });
      return new Map(packet.slots.map(slot => [slot.nullifier, 45]));
    });

    await syncClaimPacketStatuses({ network: 'testnet', lookupSpentNullifiers, currentBlockHeight: 60 });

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
    lookupSpentNullifiers.mockImplementationOnce(async () => {
      startLookup();
      await lookupCanFinish;
      return new Map();
    });
    const refresh = syncClaimPacketStatuses({ network: 'testnet', lookupSpentNullifiers, currentBlockHeight: 60 });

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
      lookupSpentNullifiers.mockImplementationOnce(async () => {
        await Repo.claimPackets.put(replacement);
        return new Map();
      });

      expect(
        await syncClaimPacketStatuses({ network: 'testnet', lookupSpentNullifiers, currentBlockHeight: 60 })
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
      lookupSpentNullifiers,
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
      lookupSpentNullifiers,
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
      lookupSpentNullifiers,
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
    lookupSpentNullifiers.mockResolvedValueOnce(
      new Map([
        ['0xnull0', 15],
        ['0xnull1', 15]
      ])
    );
    const syncedClaimed = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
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
    lookupSpentNullifiers.mockResolvedValueOnce(
      new Map([
        ['0xnull0', 20],
        ['0xnull1', 60]
      ])
    );
    const perNote = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
      currentBlockHeight: 70
    });
    expect(perNote[0]?.slots[0]?.status).toBe('claimed');
    expect(perNote[0]?.slots[1]?.status).toBe('reclaimed');
  });

  it('markClaimPacketSlotsObservedSpent updates eligible slots without overwriting reclaimed or attributed claims', async () => {
    const packet = makePacket('pack-observed-spent', {
      txId: undefined,
      slots: [
        {
          index: 0,
          noteId: '0xNotePending',
          nullifier: '0xnull0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          status: 'pending'
        },
        {
          index: 1,
          noteId: '0xNoteUnclaimed',
          nullifier: '0xnull1',
          serialHex: '0x03',
          digestHex: '0x04',
          tag: 2,
          amount: '100',
          status: 'unclaimed',
          txId: 'stale-claim-1'
        },
        {
          index: 2,
          noteId: '0xNoteExpired',
          nullifier: '0xnull2',
          serialHex: '0x05',
          digestHex: '0x06',
          tag: 3,
          amount: '100',
          status: 'expired',
          txId: 'stale-claim-2'
        },
        {
          index: 3,
          noteId: '0xNoteReclaimed',
          nullifier: '0xnull3',
          serialHex: '0x07',
          digestHex: '0x08',
          tag: 4,
          amount: '100',
          status: 'reclaimed',
          txId: 'chain-reclaim',
          claimedAt: 1234
        },
        {
          index: 4,
          noteId: '0xNoteAttributed',
          nullifier: '0xnull4',
          serialHex: '0x09',
          digestHex: '0x0a',
          tag: 5,
          amount: '100',
          status: 'claimed',
          txId: 'chain-claim',
          claimedAt: 5678
        }
      ]
    });
    await Repo.claimPackets.put(packet);

    await markClaimPacketSlotsObservedSpent(packet.packId, [
      '0xnotepending',
      '0xnoteunclaimed',
      '0xnoteexpired',
      '0xnotereclaimed',
      '0xnoteattributed'
    ]);

    const updated = await Repo.claimPackets.get(packet.packId);
    expect(updated?.slots[0]).toMatchObject({ status: 'claimed', txId: undefined, claimedAt: expect.any(Number) });
    expect(updated?.slots[1]).toMatchObject({ status: 'claimed', txId: undefined, claimedAt: expect.any(Number) });
    expect(updated?.slots[2]).toMatchObject({ status: 'claimed', txId: undefined, claimedAt: expect.any(Number) });
    expect(updated?.slots[3]).toMatchObject({ status: 'reclaimed', txId: 'chain-reclaim', claimedAt: 1234 });
    expect(updated?.slots[4]).toMatchObject({ status: 'claimed', txId: 'chain-claim', claimedAt: 5678 });

    // A later local reclaim settlement upgrades an observed-spent slot to reclaimed.
    await Repo.transactions.add({
      id: 'tx-reclaim-upgrade',
      transactionId: 'chain-reclaim-upgrade',
      type: 'consume',
      accountId: packet.senderAccountId,
      status: ITransactionStatus.Completed,
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      completedAt: 9,
      extraInputs: reclaimSettlement(packet.packId, '0xnoteexpired')
    });
    await reconcileStoredClaimPackets();
    expect((await Repo.claimPackets.get(packet.packId))?.slots[2]).toMatchObject({
      status: 'reclaimed',
      txId: 'chain-reclaim-upgrade',
      claimedAt: 9000
    });
  });

  it('reconciles sent packet txId via transactionId fallback', async () => {
    await Repo.transactions.add({
      id: 'local-send-id',
      transactionId: 'chain-send-hash',
      type: 'send',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND',
      initiatedAt: 1
    });
    await Repo.claimPackets.put(makePacket('pack-chain-txid', { txId: 'chain-send-hash' }));

    const [reconciled] = await reconcileStoredClaimPackets();
    expect(reconciled?.slots.map(slot => slot.status)).toEqual(['unclaimed', 'unclaimed']);
  });

  it('self-heals completed single-slot reclaim rows missing claimPacketReclaimSettlement without misattributing multi-slot rows', async () => {
    const slotLink = (packId: string, noteId: string, slotIndex: number) => ({
      packId,
      slotIndex,
      noteId,
      faucetId: '0x222222222222222222222222222222',
      amount: '100',
      senderAccountId: '0x111111111111111111111111111111',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: slotIndex + 1,
      createdAtBlock: 1,
      reclaimHeight: 50,
      isReclaim: true
    });

    await Repo.claimPackets.put(
      makePacket('pack-single-array', {
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xsingle0',
            nullifier: '0xns0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'expired'
          }
        ]
      })
    );
    await Repo.claimPackets.put(
      makePacket('pack-single-claim', {
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xsingle1',
            nullifier: '0xns1',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'claimed'
          }
        ]
      })
    );
    await Repo.claimPackets.put(
      makePacket('pack-multi-no-settlement', {
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xmulti0',
            nullifier: '0xnm0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'unclaimed'
          },
          {
            index: 1,
            noteId: '0xmulti1',
            nullifier: '0xnm1',
            serialHex: '0x03',
            digestHex: '0x04',
            tag: 2,
            amount: '100',
            status: 'unclaimed'
          }
        ]
      })
    );

    await Repo.transactions.bulkAdd([
      {
        id: 'tx-single-array',
        transactionId: 'chain-single-array',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        completedAt: 5,
        extraInputs: { claimPacketReclaimSlots: [slotLink('pack-single-array', '0xsingle0', 0)] }
      },
      {
        id: 'tx-single-claim',
        transactionId: 'chain-single-claim',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        completedAt: 6,
        extraInputs: { claimPacketClaim: slotLink('pack-single-claim', '0xsingle1', 0) }
      },
      {
        id: 'tx-multi-no-settlement',
        transactionId: 'chain-multi-no-settlement',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        completedAt: 7,
        extraInputs: {
          claimPacketReclaimSlots: [
            slotLink('pack-multi-no-settlement', '0xmulti0', 0),
            slotLink('pack-multi-no-settlement', '0xmulti1', 1)
          ]
        }
      }
    ]);

    const result = await reconcileStoredClaimPackets();
    expect(result.find(p => p.packId === 'pack-single-array')?.slots[0]).toMatchObject({
      status: 'reclaimed',
      txId: 'chain-single-array',
      claimedAt: 5000
    });
    expect(result.find(p => p.packId === 'pack-single-claim')?.slots[0]).toMatchObject({
      status: 'reclaimed',
      txId: 'chain-single-claim',
      claimedAt: 6000
    });
    expect(result.find(p => p.packId === 'pack-multi-no-settlement')?.slots.map(s => s.status)).toEqual([
      'unclaimed',
      'unclaimed'
    ]);
  });

  it('checks pending nullifiers for sent packets while skipping empty nullifiers and pending claimed packets', async () => {
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-sent-pending-rpc', {
        role: 'sent',
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xsp0',
            nullifier: '0xnull-sent-0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending'
          },
          {
            index: 1,
            noteId: '0xsp1',
            nullifier: '',
            serialHex: '0x03',
            digestHex: '0x04',
            tag: 2,
            amount: '100',
            status: 'pending'
          }
        ]
      }),
      makePacket('pack-claimed-pending-rpc', {
        role: 'claimed',
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xcp0',
            nullifier: '0xnull-claimed-0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending'
          }
        ]
      })
    ]);

    lookupSpentNullifiers.mockResolvedValueOnce(
      new Map([
        ['0xnull-sent-0', 50],
        ['0xnull-claimed-0', 50]
      ])
    );

    const synced = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
      currentBlockHeight: 60
    });

    expect(lookupSpentNullifiers).toHaveBeenCalledWith(['0xnull-sent-0'], 10);
    expect(synced.find(p => p.packId === 'pack-sent-pending-rpc')?.slots.map(s => s.status)).toEqual([
      'claimed',
      'pending'
    ]);
    expect(synced.find(p => p.packId === 'pack-claimed-pending-rpc')?.slots.map(s => s.status)).toEqual(['pending']);
  });

  it('preserves active self-claim pending txId on sent packets, skips claimed-role packets in markClaimPacketSlotsObservedSpent, and clears stale txId in syncClaimPacketStatuses', async () => {
    await Repo.transactions.add({
      id: 'local-send-self',
      transactionId: 'chain-send-self',
      type: 'send',
      accountId: '0x111111111111111111111111111111',
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND',
      initiatedAt: 1
    });
    const sentWithSelfClaim = makePacket('pack-self-claim', {
      txId: 'chain-send-self',
      slots: [
        {
          index: 0,
          noteId: '0xsc0',
          nullifier: '0xnull-sc0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          status: 'pending',
          txId: 'local-self-claim-tx'
        },
        {
          index: 1,
          noteId: '0xsc1',
          nullifier: '0xnull-sc1',
          serialHex: '0x03',
          digestHex: '0x04',
          tag: 2,
          amount: '100',
          status: 'pending'
        },
        {
          index: 2,
          noteId: '0xsc2',
          nullifier: '0xnull-sc2',
          serialHex: '0x05',
          digestHex: '0x06',
          tag: 3,
          amount: '100',
          status: 'unclaimed',
          txId: 'stale-failed-claim-tx'
        }
      ]
    });
    const claimedRolePacket = makePacket('pack-role-claimed-guard', {
      role: 'claimed',
      txId: undefined,
      slots: [
        {
          index: 0,
          noteId: '0xrc-guard',
          nullifier: '0xnull-rc-guard',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          status: 'unclaimed'
        }
      ]
    });
    await Repo.claimPackets.bulkAdd([sentWithSelfClaim, claimedRolePacket]);

    const reconciled = await reconcileStoredClaimPackets();
    const selfReconciled = reconciled.find(p => p.packId === 'pack-self-claim');
    expect(selfReconciled?.slots[0]).toMatchObject({ status: 'pending', txId: 'local-self-claim-tx' });
    expect(selfReconciled?.slots[1]).toMatchObject({ status: 'unclaimed' });

    await markClaimPacketSlotsObservedSpent('pack-self-claim', ['0xsc0']);
    await markClaimPacketSlotsObservedSpent('pack-role-claimed-guard', ['0xrc-guard']);
    expect((await Repo.claimPackets.get('pack-self-claim'))?.slots[0]).toMatchObject({
      status: 'pending',
      txId: 'local-self-claim-tx'
    });
    expect((await Repo.claimPackets.get('pack-role-claimed-guard'))?.slots[0]?.status).toBe('unclaimed');

    lookupSpentNullifiers.mockResolvedValueOnce(
      new Map([
        ['0xnull-sc0', 50],
        ['0xnull-sc2', 50]
      ])
    );
    const synced = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
      currentBlockHeight: 60
    });
    expect(lookupSpentNullifiers).toHaveBeenCalledWith(['0xnull-sc1', '0xnull-sc2', '0xnull-rc-guard'], 10);
    const selfSynced = synced.find(p => p.packId === 'pack-self-claim');
    expect(selfSynced?.slots[0]).toMatchObject({ status: 'pending', txId: 'local-self-claim-tx' });
    expect(selfSynced?.slots[2]).toMatchObject({ status: 'claimed', txId: undefined });

    await Repo.transactions.add({
      id: 'tx-reclaim-sc2',
      transactionId: 'chain-reclaim-sc2',
      type: 'consume',
      accountId: sentWithSelfClaim.senderAccountId,
      status: ITransactionStatus.Completed,
      displayIcon: 'RECEIVE',
      initiatedAt: 2,
      completedAt: 10,
      extraInputs: reclaimSettlement('pack-self-claim', '0xsc2')
    });
    await reconcileStoredClaimPackets();
    expect((await Repo.claimPackets.get('pack-self-claim'))?.slots[2]).toMatchObject({
      status: 'reclaimed',
      txId: 'chain-reclaim-sc2',
      claimedAt: 10000
    });
  });

  it('releases sent-packet pending slots whose local self-claim tx failed or completed on a different slot', async () => {
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-send-dead-self',
        transactionId: 'chain-send-dead-self',
        type: 'send',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND',
        initiatedAt: 1
      },
      {
        id: 'tx-failed-self-claim',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        displayIcon: 'RECEIVE',
        initiatedAt: 2,
        noteIds: ['0xdead0']
      },
      {
        id: 'tx-fallback-completed-self',
        transactionId: 'chain-fallback-completed-self',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 3,
        noteIds: ['0xother-slot'],
        inputNoteIds: ['0xother-slot']
      },
      {
        id: 'tx-active-self-claim',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Unconfirmed,
        displayIcon: 'RECEIVE',
        initiatedAt: Math.floor(Date.now() / 1000) - 30,
        noteIds: ['0xlive0'],
        submitEvidence: [
          {
            attemptId: 'a-live',
            capturedAt: Math.floor(Date.now() / 1000) - 30,
            source: 'stage',
            transactionId: `0x${'1'.repeat(64)}`,
            initialCommitment: `0x${'2'.repeat(64)}`,
            finalCommitment: `0x${'3'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'4'.repeat(64)}`,
            expirationBlock: 700
          }
        ]
      }
    ]);
    await Repo.claimPackets.put(
      makePacket('pack-dead-self', {
        txId: 'chain-send-dead-self',
        slots: [
          {
            index: 0,
            noteId: '0xdead0',
            nullifier: '0xnull-dead0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-failed-self-claim'
          },
          {
            index: 1,
            noteId: '0xfb0',
            nullifier: '0xnull-fb0',
            serialHex: '0x03',
            digestHex: '0x04',
            tag: 2,
            amount: '100',
            status: 'pending',
            txId: 'tx-fallback-completed-self'
          },
          {
            index: 2,
            noteId: '0xlive0',
            nullifier: '0xnull-live0',
            serialHex: '0x05',
            digestHex: '0x06',
            tag: 3,
            amount: '100',
            status: 'pending',
            txId: 'tx-active-self-claim'
          }
        ]
      })
    );

    const reconciled = await reconcileStoredClaimPackets();
    const packet = reconciled.find(p => p.packId === 'pack-dead-self');
    expect(packet?.slots[0]).toMatchObject({ status: 'unclaimed', txId: undefined });
    expect(packet?.slots[1]).toMatchObject({ status: 'unclaimed', txId: undefined });
    expect(packet?.slots[2]).toMatchObject({ status: 'pending', txId: 'tx-active-self-claim' });
  });

  it('self-heals pending slots whose linked non-reclaim consume row completed on the same slot', async () => {
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-self-done',
        transactionId: 'chain-self-done',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        completedAt: 10,
        noteIds: ['0xsdone0'],
        inputNoteIds: ['0xsdone0'],
        extraInputs: {
          claimPacketClaim: {
            packId: 'pack-self-done',
            slotIndex: 0,
            noteId: '0xsdone0',
            faucetId: '0x02',
            amount: '100',
            senderAccountId: '0x111111111111111111111111111111',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            createdAtBlock: 10,
            reclaimHeight: 100,
            isReclaim: false
          }
        }
      },
      {
        id: 'tx-recv-done',
        transactionId: 'chain-recv-done',
        type: 'consume',
        accountId: '0x222222222222222222222222222222',
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE',
        initiatedAt: 2,
        completedAt: 20,
        noteIds: ['0xrdone0'],
        inputNoteIds: ['0xrdone0'],
        extraInputs: {
          claimPacketClaim: {
            packId: 'pack-recv-done',
            slotIndex: 0,
            noteId: '0xrdone0',
            faucetId: '0x02',
            amount: '100',
            senderAccountId: '0x111111111111111111111111111111',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            createdAtBlock: 10,
            reclaimHeight: 100,
            isReclaim: false
          }
        }
      }
    ]);
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-self-done', {
        slots: [
          {
            index: 0,
            noteId: '0xsdone0',
            nullifier: '0xnull-sdone0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-self-done'
          }
        ]
      }),
      makePacket('pack-recv-done', {
        role: 'claimed',
        txId: undefined,
        slots: [
          {
            index: 0,
            noteId: '0xrdone0',
            nullifier: '0xnull-rdone0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-recv-done'
          }
        ]
      })
    ]);

    const reconciled = await reconcileStoredClaimPackets();
    expect(reconciled.find(p => p.packId === 'pack-self-done')?.slots[0]).toMatchObject({
      status: 'claimed',
      txId: 'chain-self-done',
      claimedAt: 10000
    });
    expect(reconciled.find(p => p.packId === 'pack-recv-done')?.slots[0]).toMatchObject({
      status: 'claimed',
      txId: 'chain-recv-done',
      claimedAt: 20000
    });
  });

  it('clears claimedSlotIndex when resetting a failed sent-packet self-claim, skips active reclaim packets in syncClaimPacketStatuses, and skips rw tx on unchanged reclaimed packets', async () => {
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-failed-self-idx',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        noteIds: ['0xfsi0']
      },
      {
        id: 'tx-active-reclaim-skip',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Unconfirmed,
        displayIcon: 'RECEIVE',
        initiatedAt: Math.floor(Date.now() / 1000) - 30,
        noteIds: ['0xars0'],
        submitEvidence: [
          {
            attemptId: 'a-ars',
            capturedAt: Math.floor(Date.now() / 1000) - 30,
            source: 'stage',
            transactionId: `0x${'5'.repeat(64)}`,
            initialCommitment: `0x${'6'.repeat(64)}`,
            finalCommitment: `0x${'7'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'8'.repeat(64)}`,
            expirationBlock: 700
          }
        ],
        extraInputs: {
          claimPacketReclaimSlots: [
            {
              packId: 'pack-active-reclaim-skip',
              slotIndex: 0,
              noteId: '0xars0',
              faucetId: '0x02',
              amount: '100',
              senderAccountId: '0x111111111111111111111111111111',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100,
              isReclaim: true
            }
          ]
        }
      }
    ]);
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-failed-self-idx', {
        claimedSlotIndex: 0,
        slots: [
          {
            index: 0,
            noteId: '0xfsi0',
            nullifier: '0xnull-fsi0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-failed-self-idx'
          }
        ]
      }),
      makePacket('pack-active-reclaim-skip', {
        slots: [
          {
            index: 0,
            noteId: '0xars0',
            nullifier: '0xnull-ars0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'expired'
          }
        ]
      })
    ]);

    const reconciled = await reconcileStoredClaimPackets();
    const resetPack = reconciled.find(p => p.packId === 'pack-failed-self-idx');
    expect(resetPack?.claimedSlotIndex).toBeUndefined();
    expect(resetPack?.slots[0]).toMatchObject({ status: 'unclaimed', txId: undefined });

    lookupSpentNullifiers.mockResolvedValueOnce(new Map([['0xnull-ars0', 50]]));
    const synced = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
      currentBlockHeight: 120
    });
    expect(synced.find(p => p.packId === 'pack-active-reclaim-skip')?.slots[0]?.status).toBe('expired');

    await Repo.claimPackets.clear();
    await Repo.transactions.clear();
    await Repo.claimPackets.put(
      makePacket('pack-all-reclaimed-norw', {
        slots: [
          {
            index: 0,
            noteId: '0xarn0',
            nullifier: '0xnull-arn0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'reclaimed',
            claimedAt: 1000,
            txId: 'chain-arn0'
          }
        ]
      })
    );
    const txSpy = jest.spyOn(Repo.db, 'transaction');
    try {
      await reconcileStoredClaimPackets();
      expect(txSpy).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
    }
  });

  it('keeps a verdict-bound Failed self-claim pending, releases an unreconcilable one, and blocks markClaimPacketSlotsObservedSpent during an active reclaim', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-verdict-failed-self',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        displayIcon: 'RECEIVE',
        initiatedAt: nowSec - 30,
        noteIds: ['0xvfs0'],
        submitEvidence: [
          {
            attemptId: 'a1',
            capturedAt: nowSec - 30,
            source: 'stage',
            transactionId: `0x${'a'.repeat(64)}`,
            initialCommitment: `0x${'b'.repeat(64)}`,
            finalCommitment: `0x${'c'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'d'.repeat(64)}`,
            expirationBlock: 700
          }
        ]
      },
      {
        id: 'tx-unconf-failed-self',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        displayIcon: 'RECEIVE',
        initiatedAt: 1,
        noteIds: ['0xufs0']
      },
      {
        id: 'tx-reclaim-other-account',
        type: 'consume',
        accountId: '0x999999999999999999999999999999',
        status: ITransactionStatus.Unconfirmed,
        displayIcon: 'RECEIVE',
        initiatedAt: nowSec - 30,
        noteIds: ['0xrmg0'],
        submitEvidence: [
          {
            attemptId: 'a-rmg',
            capturedAt: nowSec - 30,
            source: 'stage',
            transactionId: `0x${'9'.repeat(64)}`,
            initialCommitment: `0x${'a'.repeat(64)}`,
            finalCommitment: `0x${'b'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'c'.repeat(64)}`,
            expirationBlock: 700
          }
        ],
        extraInputs: {
          claimPacketReclaimSlots: [
            {
              packId: 'pack-rmg',
              slotIndex: 0,
              noteId: '0xrmg0',
              faucetId: '0x02',
              amount: '100',
              senderAccountId: '0x111111111111111111111111111111',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100,
              isReclaim: true
            }
          ]
        }
      }
    ]);
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-verdict-failed-self', {
        claimedSlotIndex: 0,
        slots: [
          {
            index: 0,
            noteId: '0xvfs0',
            nullifier: '0xnull-vfs0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-verdict-failed-self'
          }
        ]
      }),
      makePacket('pack-unconf-failed-self', {
        claimedSlotIndex: 0,
        slots: [
          {
            index: 0,
            noteId: '0xufs0',
            nullifier: '0xnull-ufs0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-unconf-failed-self'
          }
        ]
      }),
      makePacket('pack-rmg', {
        slots: [
          {
            index: 0,
            noteId: '0xrmg0',
            nullifier: '0xnull-rmg0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'expired'
          }
        ]
      })
    ]);

    const reconciled = await reconcileStoredClaimPackets();
    const verdictPack = reconciled.find(p => p.packId === 'pack-verdict-failed-self');
    expect(verdictPack?.claimedSlotIndex).toBe(0);
    expect(verdictPack?.slots[0]).toMatchObject({ status: 'pending', txId: 'tx-verdict-failed-self' });

    const unconfPack = reconciled.find(p => p.packId === 'pack-unconf-failed-self');
    expect(unconfPack?.claimedSlotIndex).toBeUndefined();
    expect(unconfPack?.slots[0]).toMatchObject({ status: 'unclaimed', txId: undefined });

    await markClaimPacketSlotsObservedSpent('pack-rmg', ['0xrmg0']);
    expect((await Repo.claimPackets.get('pack-rmg'))?.slots[0]?.status).toBe('expired');
  });

  it('holds Failed reclaim rows with checkable submitEvidence as active and keeps unconfirmed Failed sends pending', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-failed-reclaim-verdict',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        displayIcon: 'RECEIVE',
        initiatedAt: nowSec - 30,
        noteIds: ['0xfrv0'],
        submitEvidence: [
          {
            attemptId: 'a1',
            capturedAt: nowSec - 30,
            source: 'stage',
            transactionId: `0x${'1'.repeat(64)}`,
            initialCommitment: `0x${'2'.repeat(64)}`,
            finalCommitment: `0x${'3'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'4'.repeat(64)}`,
            expirationBlock: 700
          }
        ],
        extraInputs: {
          claimPacketReclaimSlots: [
            {
              packId: 'pack-frv',
              slotIndex: 0,
              noteId: '0xfrv0',
              faucetId: '0x02',
              amount: '100',
              senderAccountId: '0x111111111111111111111111111111',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100,
              isReclaim: true
            }
          ]
        }
      },
      {
        id: 'tx-send-unconf-fail',
        type: 'send',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Failed,
        mayHaveSubmitted: true,
        displayIcon: 'SEND',
        initiatedAt: nowSec - 20
      }
    ]);
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-frv', {
        slots: [
          {
            index: 0,
            noteId: '0xfrv0',
            nullifier: '0xnull-frv0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'expired'
          }
        ]
      }),
      makePacket('pack-send-unconf-fail', {
        txId: 'tx-send-unconf-fail',
        slots: [
          {
            index: 0,
            noteId: '0xsuf0',
            nullifier: '0xnull-suf0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending'
          }
        ]
      })
    ]);

    await markClaimPacketSlotsObservedSpent('pack-frv', ['0xfrv0']);
    expect((await Repo.claimPackets.get('pack-frv'))?.slots[0]?.status).toBe('expired');

    lookupSpentNullifiers.mockResolvedValueOnce(new Map([['0xnull-frv0', 50]]));
    const synced = await syncClaimPacketStatuses({
      network: 'testnet',
      lookupSpentNullifiers,
      currentBlockHeight: 120
    });
    expect(synced.find(p => p.packId === 'pack-frv')?.slots[0]?.status).toBe('expired');

    const reconciled = await reconcileStoredClaimPackets();
    expect(reconciled.find(p => p.packId === 'pack-send-unconf-fail')?.slots[0]?.status).toBe('pending');
  });

  it('releases unreconcilable Unconfirmed reclaims and self-claims when holdsNotes is false', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.bulkAdd([
      {
        id: 'tx-dead-unconf-reclaim',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Unconfirmed,
        displayIcon: 'RECEIVE',
        initiatedAt: nowSec - 60,
        noteIds: ['0xdur0'],
        submitEvidence: [
          {
            attemptId: 'a-dur',
            capturedAt: nowSec - 60,
            source: 'stage',
            transactionId: `0x${'1'.repeat(64)}`,
            initialCommitment: `0x${'2'.repeat(64)}`,
            finalCommitment: `0x${'3'.repeat(64)}`,
            initialNonce: '1',
            outputNoteIds: [],
            nullifiers: [],
            refBlock: 100,
            refBlockCommitment: `0x${'4'.repeat(64)}`,
            expirationBlock: 700,
            verdict: 'unresolvable'
          }
        ],
        extraInputs: {
          claimPacketReclaimSlots: [
            {
              packId: 'pack-dur',
              slotIndex: 0,
              noteId: '0xdur0',
              faucetId: '0x02',
              amount: '100',
              senderAccountId: '0x111111111111111111111111111111',
              serialHex: '0x01',
              digestHex: '0x02',
              tag: 1,
              createdAtBlock: 10,
              reclaimHeight: 100,
              isReclaim: true
            }
          ]
        }
      },
      {
        id: 'tx-dead-unconf-self',
        type: 'consume',
        accountId: '0x111111111111111111111111111111',
        status: ITransactionStatus.Unconfirmed,
        displayIcon: 'RECEIVE',
        initiatedAt: nowSec - 60,
        noteIds: ['0xdus0']
      }
    ]);
    await Repo.claimPackets.bulkAdd([
      makePacket('pack-dur', {
        slots: [
          {
            index: 0,
            noteId: '0xdur0',
            nullifier: '0xnull-dur0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'expired'
          }
        ]
      }),
      makePacket('pack-dus', {
        claimedSlotIndex: 0,
        slots: [
          {
            index: 0,
            noteId: '0xdus0',
            nullifier: '0xnull-dus0',
            serialHex: '0x01',
            digestHex: '0x02',
            tag: 1,
            amount: '100',
            status: 'pending',
            txId: 'tx-dead-unconf-self'
          }
        ]
      })
    ]);

    await markClaimPacketSlotsObservedSpent('pack-dur', ['0xdur0']);
    expect((await Repo.claimPackets.get('pack-dur'))?.slots[0]?.status).toBe('claimed');

    const reconciled = await reconcileStoredClaimPackets();
    const dus = reconciled.find(p => p.packId === 'pack-dus');
    expect(dus?.claimedSlotIndex).toBeUndefined();
    expect(dus?.slots[0]).toMatchObject({ status: 'unclaimed', txId: undefined });
  });
});
