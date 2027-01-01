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

it.each(['bridged-send', 'bridged-receive'] as const)(
  'keeps the loan of a %s receipt, and drops a broken one',
  type => {
    const borrow = { loanId: 'account:0', operationId: 'operation', kind: 'open' };
    const projected = readReceiptExtra(type, { borrow: { ...borrow, other: 'dropped' } });
    expect(projected).toEqual({ borrow });
    expect(readReceiptExtra(type, JSON.parse(JSON.stringify(projected)))).toEqual({ borrow });
    expect(readReceiptExtra(type, { borrow: { loanId: 'account:0' } })).toBeUndefined();
  }
);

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

it('keeps valid receipt fields when adjacent persisted values have invalid types', () => {
  expect(readReceiptExtra('swap', { orderId: false, settledAt: 100, autoConsume: 'true' })).toEqual({ settledAt: 100 });
  expect(readReceiptExtra('swap', { orderId: 123n, autoConsume: false })).toEqual({
    orderId: '123',
    autoConsume: false
  });
  expect(readReceiptExtra('send', { recallBlocks: 8, calendarRecallTarget: 5, claimPacketReclaimSlots: {} })).toEqual({
    recallBlocks: 8
  });
  expect(readReceiptExtra('send', { recallBlocks: 8, calendarRecallTarget: null })).toEqual({ recallBlocks: 8 });
  expect(readReceiptExtra('send', { calendarRecallTarget: '2026-12-11' })).toEqual({
    calendarRecallTarget: '2026-12-11'
  });
});

it.each([{ badKey: '25', '0xabc': 'invalid-amount' }, 'invalid-map'])(
  'drops an invalid swap payback map while keeping the settlement',
  swapPaybackAmounts => {
    expect(readReceiptExtra('consume', { swapOrderTxId: 'order', swapPaybackAmounts })).toEqual({
      swapOrderTxId: 'order'
    });
  }
);

it('keeps only payback amounts keyed by valid note IDs', () => {
  expect(readReceiptExtra('consume', { swapPaybackAmounts: { '0xabc': '25', 'not-a-note': '40' } })).toEqual({
    swapPaybackAmounts: { '0xabc': '25' }
  });
});

it('normalizes receipt note IDs and drops invalid entries without losing the valid settlement', () => {
  expect(
    readReceiptExtra('consume', {
      claimPacketReclaimSettlement: { packId: 'packet', noteIds: ['0xAB42', 'bad-id', 7, null] }
    })
  ).toEqual({ claimPacketReclaimSettlement: { packId: 'packet', noteIds: ['0xab42'] } });
});
