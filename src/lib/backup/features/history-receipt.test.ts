import { readReceiptExtra } from './history-receipt';

it('round-trips the closed unconfirmed bridge reply marker without provider error text', () => {
  const errorId = 'bridgeWalletReplyUnconfirmed';
  const projected = readReceiptExtra('bridged-receive', { errorId, error: 'opaque provider fixture' });

  expect(projected).toEqual({ errorId });
  expect(readReceiptExtra('bridged-receive', JSON.parse(JSON.stringify(projected)))).toEqual({ errorId });
  expect(readReceiptExtra('bridged-receive', { errorId: 'unknown-fixture-error' })).toBeUndefined();
  expect(readReceiptExtra('bridged-send', { errorId })).toBeUndefined();

  const sendReceipt = readReceiptExtra('send', {
    claimPacket: {
      packId: 'p1',
      mode: 'group',
      slotCount: 1,
      reclaimHeight: 200,
      faucetId: '0x22',
      totalAmount: '500',
      feeDustPerSlot: '100',
      memo: 'Gift'
    },
    claimPacketReclaimMeta: {
      network: 'testnet',
      senderAccountId: '0x11',
      createdAtBlock: 10,
      feeDustFaucetId: '0x33',
      feeDustPerSlot: '100'
    },
    claimPacketReclaimSlots: [
      {
        index: 0,
        noteId: '0xn0',
        nullifier: '0xu0',
        serialHex: '0x1',
        digestHex: '0x2',
        tag: 1,
        amount: '500',
        feeDustAmount: '100'
      },
      null
    ]
  });
  expect(sendReceipt).toMatchObject({
    claimPacket: { packId: 'p1', slotCount: 1 },
    claimPacketReclaimMeta: { network: 'testnet', createdAtBlock: 10 },
    claimPacketReclaimSlots: [{ index: 0, noteId: '0xn0' }]
  });
});

it('round-trips executed reclaim inputs in a consume receipt without retaining request fields', () => {
  const noteId = `0x${'a'.repeat(64)}`;
  const settlement = { packId: 'partial-reclaim', noteIds: [noteId] };

  const projected = readReceiptExtra('consume', {
    claimPacketReclaimSettlement: settlement,
    claimPacketReclaimSlots: [{ noteId: `0x${'b'.repeat(64)}` }]
  });

  expect(projected).toEqual({ claimPacketReclaimSettlement: settlement });
  expect(readReceiptExtra('consume', JSON.parse(JSON.stringify(projected)))).toEqual(projected);
});
