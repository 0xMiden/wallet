import type { RpcClient } from '@miden-sdk/miden-sdk/lazy';

import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { syncClaimPacketStatuses } from './recovery';
import type { IClaimPacketRecord } from './types';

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
  });
});
