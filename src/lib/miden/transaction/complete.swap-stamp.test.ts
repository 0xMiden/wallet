import type { TransactionResult } from '@miden-sdk/miden-sdk/lazy';

import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { peekEphemeralClaimSecret, setEphemeralClaimSecret } from 'lib/miden/claim-links/ephemeral-secrets';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { persistReclaimSettlementIfMissing } from './claim-packet-settlement';
import { completeConsumeTransaction, settleLandedClaimPacketConsume, syncClaimPacketSlotRecords } from './complete';
import { isOpenRecoveredOrder } from '../swap/recovered-order';

jest.mock('lib/backup/adopt-signal', () => ({ signalTransactionCompleted: jest.fn() }));

jest.mock('../activity/bridge-in', () => ({
  adoptBridgeDeliveries: jest.fn(async () => undefined)
}));
jest.mock('./helper', () => {
  const actual = jest.requireActual('./helper');
  return {
    ...actual,
    updateTransactionStatus: jest.fn(actual.updateTransactionStatus)
  };
});
jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  getBech32AddressFromAccountId: (id: string) => id
}));

// The reclaim of the account's own order note: 70 offered, sent by the account itself.
function reclaimOfOrderNote(noteId = 'order-note'): TransactionResult {
  const result: TransactionResult = Object.create(null);
  Object.assign(result, {
    executedTransaction: () => ({
      id: () => ({ toHex: () => 'chain-tx' }),
      inputNotes: () => ({
        notes: () => [
          {
            note: () => ({
              id: () => ({ toString: () => noteId }),
              metadata: () => ({ sender: () => 'account', noteType: () => 0 }),
              assets: () => ({ fungibleAssets: () => [{ faucetId: () => 'offer', amount: () => 70n }] })
            })
          }
        ]
      })
    }),
    serialize: () => new Uint8Array([1])
  });
  return result;
}

const swapOrder = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'swap',
  type: 'swap',
  accountId: 'account',
  status: ITransactionStatus.Completed,
  initiatedAt: 1,
  completedAt: 2,
  displayIcon: 'SWAP',
  faucetId: 'offer',
  amount: 70n,
  outputNoteIds: ['order-note'],
  extraInputs: { orderId: '42', requestedFaucetId: 'requested', requestedAmount: 30n, expiresAt: 5 },
  ...overrides
});

beforeEach(async () => {
  await Repo.transactions.clear();
  await Repo.transactions.add({
    id: 'reclaim',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    displayIcon: 'RECEIVE',
    initiatedAt: 3,
    noteId: 'order-note',
    noteIds: ['order-note'],
    extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'reclaim' }
  });
});

it("stamps a live order's reclaim on the order once its consume completes", async () => {
  await Repo.transactions.add(swapOrder());

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());

  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toEqual(expect.any(Number));
});

const settlementClaim = (
  id: string,
  swapSettleKind: 'settle' | 'reclaim',
  status: ITransactionStatus
): ITransaction => ({
  id,
  type: 'consume',
  accountId: 'account',
  status,
  displayIcon: 'RECEIVE',
  initiatedAt: 3,
  noteId: `${id}-note`,
  noteIds: [`${id}-note`],
  extraInputs: { swapOrderTxId: 'swap', swapSettleKind }
});

// A settlement over the claim cap is several consume rows (#1644); the stamp is the last one's, so a chunk that
// fails leaves the order unstamped and the next tick queues its notes again.
it('stamps a settlement split over several claims only once the last of them completes (#1644)', async () => {
  await Repo.transactions.add(swapOrder());
  await Repo.transactions.add(settlementClaim('reclaim-2', 'reclaim', ITransactionStatus.Queued));

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());
  expect((await Repo.transactions.get('reclaim'))?.status).toBe(ITransactionStatus.Completed);
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toBeUndefined();

  await completeConsumeTransaction('reclaim-2', reclaimOfOrderNote());
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toEqual(expect.any(Number));
});

it('a sibling claim awaiting its verdict holds the stamp, a failed one does not', async () => {
  await Repo.transactions.add(swapOrder());
  await Repo.transactions.add(settlementClaim('reclaim-failed', 'reclaim', ITransactionStatus.Failed));
  await Repo.transactions.add(settlementClaim('reclaim-unconfirmed', 'reclaim', ITransactionStatus.Unconfirmed));

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toBeUndefined();

  await Repo.transactions.update('reclaim-unconfirmed', { status: ITransactionStatus.Failed });
  await Repo.transactions.update('reclaim', { status: ITransactionStatus.GeneratingTransaction });
  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toEqual(expect.any(Number));
});

// One chunk of a split settlement covers only part of the order's notes, and a refused or failed chunk leaves no
// open sibling to wait for, so its completion never stamps; the settlement tick's repair stamps the order once no
// note of it is left to claim (#1644).
it('never stamps the order from one chunk of a split settlement', async () => {
  await Repo.transactions.add(swapOrder());
  await Repo.transactions.update('reclaim', {
    extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'reclaim', swapSettlePartial: true }
  });
  await Repo.transactions.add(settlementClaim('reclaim-failed', 'reclaim', ITransactionStatus.Failed));

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());

  expect((await Repo.transactions.get('reclaim'))?.status).toBe(ITransactionStatus.Completed);
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toBeUndefined();
});

// The payback side outranks the tip: a reclaimedAt written while the order has settle claims would shut the repair,
// which runs only with both stamps absent, so a split payback settlement would never read Confirmed (#1644).
it('leaves an order with settle claims to the settle stamp when its lone reclaim completes', async () => {
  await Repo.transactions.add(swapOrder());
  await Repo.transactions.add({
    ...settlementClaim('settle-chunk', 'settle', ITransactionStatus.Completed),
    extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'settle', swapSettlePartial: true }
  });

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());

  expect((await Repo.transactions.get('reclaim'))?.status).toBe(ITransactionStatus.Completed);
  expect((await Repo.transactions.get('swap'))?.extraInputs?.reclaimedAt).toBeUndefined();
});

// A Guardian-recovered order is closed by its lineage on the node once the walk reads finished, which then takes the
// stamp from this consume; stamped here, a cancel of a remainder would close an order a later fill may still own (#1487).
it('leaves the close of a Guardian-recovered order to its lineage when its reclaim completes', async () => {
  await Repo.transactions.add(
    swapOrder({
      restoredFromBackup: true,
      recovered: true,
      recovery: {
        version: 1,
        network: 'testnet',
        operators: ['https://one'],
        nonce: 2,
        inputNotes: [],
        outputNotes: [
          {
            id: 'order-note',
            visibility: 'public',
            assets: [{ faucetId: 'offer', amount: '70' }],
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
        expiresAt: 5,
        expiryTriggeredAt: 5
      }
    })
  );

  await completeConsumeTransaction('reclaim', reclaimOfOrderNote());

  const order = await Repo.transactions.get('swap');
  expect((await Repo.transactions.get('reclaim'))?.status).toBe(ITransactionStatus.Completed);
  expect(order?.extraInputs?.reclaimedAt).toBeUndefined();
  expect(order && isOpenRecoveredOrder(order)).toBe(true);
});

it('purges ephemeral claim secret and marks claimPacket slot claimed when Red Packet consume settles', async () => {
  await Repo.transactions.put({
    id: 'claim-row',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: 1,
    extraInputs: {
      claimPacketClaim: {
        packId: 'pack-c1',
        slotIndex: 0,
        noteId: 'order-note',
        faucetId: 'offer',
        amount: '70',
        senderAccountId: 'sender',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        createdAtBlock: 1,
        reclaimHeight: 100,
        isReclaim: false
      }
    }
  } as ITransaction);
  await Repo.claimPackets.put({
    packId: 'pack-c1',
    role: 'claimed',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'sender',
    faucetId: 'offer',
    totalAmount: '70',
    slotCount: 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: [
      {
        index: 0,
        noteId: 'order-note',
        nullifier: '0xnull',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        amount: '70',
        status: 'pending'
      }
    ]
  });
  setEphemeralClaimSecret('claim-row', new Uint8Array(32).fill(0x5a));

  await completeConsumeTransaction('claim-row', reclaimOfOrderNote());

  expect(peekEphemeralClaimSecret('claim-row')).toBeUndefined();
  const updatedPack = await Repo.claimPackets.get('pack-c1');
  expect(updatedPack?.slots[0]?.status).toBe('claimed');
  expect((await Repo.transactions.get('claim-row'))?.displayMessage).toBe('Red Packet claimed');
});

it('stamps only executed inputs when completing a partial Red Packet reclaim', async () => {
  const packId = 'pack-partial-reclaim';
  const consumedNoteId = `0x${'b'.repeat(64)}`;
  const skippedNoteId = `0x${'a'.repeat(64)}`;
  const claimPacketReclaimSlots = [skippedNoteId, consumedNoteId].map((noteId, slotIndex) => ({
    packId,
    slotIndex,
    noteId,
    faucetId: 'offer',
    amount: '70',
    senderAccountId: 'account',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: slotIndex + 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    isReclaim: true
  }));
  await Repo.transactions.add({
    id: 'partial-reclaim-row',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketReclaimSlots }
  });
  await Repo.claimPackets.put({
    packId,
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'account',
    faucetId: 'offer',
    totalAmount: '140',
    slotCount: 2,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: claimPacketReclaimSlots.map(link => ({
      index: link.slotIndex,
      noteId: link.noteId,
      nullifier: '',
      serialHex: link.serialHex,
      digestHex: link.digestHex,
      tag: link.tag,
      amount: link.amount,
      status: 'unclaimed'
    }))
  });

  await completeConsumeTransaction('partial-reclaim-row', reclaimOfOrderNote(consumedNoteId));

  expect((await Repo.claimPackets.get(packId))?.slots).toEqual([
    expect.objectContaining({ noteId: skippedNoteId, status: 'unclaimed' }),
    expect.objectContaining({ noteId: consumedNoteId, status: 'reclaimed', txId: 'chain-tx' })
  ]);
  expect(await Repo.transactions.get('partial-reclaim-row')).toMatchObject({
    status: ITransactionStatus.Completed,
    extraInputs: {
      claimPacketReclaimSlots,
      claimPacketReclaimSettlement: { packId, noteIds: [consumedNoteId] }
    }
  });
});

it('settleLandedClaimPacketConsume syncs single-slot reclaims, existing settlements, and recipient claims without misattributing multi-slot reclaims', async () => {
  await Repo.claimPackets.clear();
  const makeLink = (packId: string, noteId: string, isReclaim: boolean, slotIndex = 0) => ({
    packId,
    slotIndex,
    noteId,
    faucetId: 'offer',
    amount: '70',
    senderAccountId: 'account',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: slotIndex + 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    isReclaim
  });
  const makePacket = (packId: string, role: 'sent' | 'claimed', noteIds: string[]) => ({
    packId,
    role,
    mode: 'group' as const,
    network: 'testnet' as const,
    senderAccountId: 'account',
    faucetId: 'offer',
    totalAmount: '140',
    slotCount: noteIds.length,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: noteIds.map((noteId, index) => ({
      index,
      noteId,
      nullifier: `0xnull${index}`,
      serialHex: '0x01',
      digestHex: '0x02',
      tag: index + 1,
      amount: '70',
      status: role === 'sent' ? ('expired' as const) : ('pending' as const)
    }))
  });

  // 1. Single-slot reclaim without claimPacketReclaimSettlement stamps settlement (preserving extraInputs) & syncs reclaimed
  await Repo.claimPackets.put(makePacket('pack-s1', 'sent', ['0xs1']));
  await Repo.transactions.put({
    id: 'tx-s1',
    transactionId: 'chain-s1',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketClaim: makeLink('pack-s1', '0xs1', true), preservedFlag: true }
  } as ITransaction);
  setEphemeralClaimSecret('tx-s1', new Uint8Array(32).fill(1));
  await settleLandedClaimPacketConsume('tx-s1');
  expect(peekEphemeralClaimSecret('tx-s1')).toBeUndefined();
  expect((await Repo.claimPackets.get('pack-s1'))?.slots[0]).toMatchObject({ status: 'reclaimed', txId: 'chain-s1' });
  expect((await Repo.transactions.get('tx-s1'))?.extraInputs).toMatchObject({
    preservedFlag: true,
    claimPacketReclaimSettlement: { packId: 'pack-s1', noteIds: ['0xs1'] }
  });

  // 2. Existing claimPacketReclaimSettlement syncs only those exact note IDs
  await Repo.claimPackets.put(makePacket('pack-settled', 'sent', ['0xkeep', '0xreclaimed']));
  await Repo.transactions.put({
    id: 'tx-settled',
    transactionId: 'chain-settled',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: {
      claimPacketReclaimSlots: [
        makeLink('pack-settled', '0xkeep', true, 0),
        makeLink('pack-settled', '0xreclaimed', true, 1)
      ],
      claimPacketReclaimSettlement: { packId: 'pack-settled', noteIds: ['0xreclaimed'] }
    }
  } as ITransaction);
  await settleLandedClaimPacketConsume('tx-settled');
  expect((await Repo.claimPackets.get('pack-settled'))?.slots.map(s => s.status)).toEqual(['expired', 'reclaimed']);

  // 3. Multi-slot reclaim without claimPacketReclaimSettlement does not blindly mark slots reclaimed
  await Repo.claimPackets.put(makePacket('pack-multi', 'sent', ['0xm0', '0xm1']));
  await Repo.transactions.put({
    id: 'tx-multi',
    transactionId: 'chain-multi',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: {
      claimPacketReclaimSlots: [makeLink('pack-multi', '0xm0', true, 0), makeLink('pack-multi', '0xm1', true, 1)]
    }
  } as ITransaction);
  await settleLandedClaimPacketConsume('tx-multi');
  expect((await Repo.claimPackets.get('pack-multi'))?.slots.map(s => s.status)).toEqual(['expired', 'expired']);
  expect((await Repo.transactions.get('tx-multi'))?.extraInputs?.claimPacketReclaimSettlement).toBeUndefined();

  // 4. Recipient claim syncs claimed and purges ephemeral secret
  await Repo.claimPackets.put(makePacket('pack-rc', 'claimed', ['0xrc0']));
  await Repo.transactions.put({
    id: 'tx-rc',
    transactionId: 'chain-rc',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketClaim: makeLink('pack-rc', '0xrc0', false) }
  } as ITransaction);
  setEphemeralClaimSecret('tx-rc', new Uint8Array(32).fill(2));
  await settleLandedClaimPacketConsume('tx-rc');
  expect(peekEphemeralClaimSecret('tx-rc')).toBeUndefined();
  expect((await Repo.claimPackets.get('pack-rc'))?.slots[0]).toMatchObject({ status: 'claimed', txId: 'chain-rc' });

  // 5. Skips non-Completed and restoredFromBackup rows, signals backup once on stamp, and falls back past empty reclaim array
  jest.mocked(signalTransactionCompleted).mockClear();
  await Repo.claimPackets.put(makePacket('pack-guard-pending', 'sent', ['0xg0']));
  await Repo.transactions.put({
    id: 'tx-guard-pending',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Unconfirmed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketClaim: makeLink('pack-guard-pending', '0xg0', true) }
  } as ITransaction);
  setEphemeralClaimSecret('tx-guard-pending', new Uint8Array(32).fill(3));
  await settleLandedClaimPacketConsume('tx-guard-pending');
  expect(peekEphemeralClaimSecret('tx-guard-pending')).toBeDefined();
  expect((await Repo.claimPackets.get('pack-guard-pending'))?.slots[0]?.status).toBe('expired');
  expect((await Repo.transactions.get('tx-guard-pending'))?.extraInputs?.claimPacketReclaimSettlement).toBeUndefined();
  expect(signalTransactionCompleted).not.toHaveBeenCalled();

  await Repo.transactions.put({
    id: 'tx-guard-restored',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    restoredFromBackup: true,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketClaim: makeLink('pack-guard-pending', '0xg0', true) }
  } as ITransaction);
  await settleLandedClaimPacketConsume('tx-guard-restored');
  expect((await Repo.claimPackets.get('pack-guard-pending'))?.slots[0]?.status).toBe('expired');
  expect(signalTransactionCompleted).not.toHaveBeenCalled();

  await Repo.claimPackets.put(makePacket('pack-empty-arr', 'sent', ['0xea0']));
  await Repo.transactions.put({
    id: 'tx-empty-arr',
    transactionId: 'chain-empty-arr',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: {
      claimPacketReclaimSlots: [],
      claimPacketClaim: makeLink('pack-empty-arr', '0xea0', true)
    }
  } as ITransaction);
  await settleLandedClaimPacketConsume('tx-empty-arr');
  expect((await Repo.claimPackets.get('pack-empty-arr'))?.slots[0]).toMatchObject({
    status: 'reclaimed',
    txId: 'chain-empty-arr'
  });
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);
  await settleLandedClaimPacketConsume('tx-empty-arr');
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);
});

it('persists claimPacketReclaimSettlement from consumedNoteIds before result_serialize throws on multi-slot reclaim', async () => {
  const packId = 'pack-multi-serialize-throw';
  const consumedNoteId = `0x${'c'.repeat(64)}`;
  const skippedNoteId = `0x${'d'.repeat(64)}`;
  const claimPacketReclaimSlots = [skippedNoteId, consumedNoteId].map((noteId, slotIndex) => ({
    packId,
    slotIndex,
    noteId,
    faucetId: 'offer',
    amount: '70',
    senderAccountId: 'account',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: slotIndex + 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    isReclaim: true
  }));
  await Repo.transactions.put({
    id: 'multi-serialize-throw-row',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: { claimPacketReclaimSlots }
  } as ITransaction);
  const base = reclaimOfOrderNote(consumedNoteId);
  const throwingSerialize: TransactionResult = Object.create(null);
  Object.assign(throwingSerialize, {
    executedTransaction: base.executedTransaction,
    serialize: () => {
      throw new Error('serialize boom');
    }
  });

  await expect(completeConsumeTransaction('multi-serialize-throw-row', throwingSerialize)).rejects.toThrow(
    'serialize boom'
  );
  expect((await Repo.transactions.get('multi-serialize-throw-row'))?.extraInputs?.claimPacketReclaimSettlement).toEqual(
    { packId, noteIds: [consumedNoteId] }
  );
});

it('persists claimPacketReclaimSettlement when status_write fails on multi-slot reclaim and signals backup if already Completed', async () => {
  const packId = 'pack-multi-status-write-throw';
  const consumedNoteId = `0x${'e'.repeat(64)}`;
  const skippedNoteId = `0x${'f'.repeat(64)}`;
  const claimPacketReclaimSlots = [skippedNoteId, consumedNoteId].map((noteId, slotIndex) => ({
    packId,
    slotIndex,
    noteId,
    faucetId: 'offer',
    amount: '70',
    senderAccountId: 'account',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: slotIndex + 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    isReclaim: true
  }));

  const { updateTransactionStatus } = require('./helper') as typeof import('./helper');
  const statusSpy = jest.mocked(updateTransactionStatus);
  try {
    jest.mocked(signalTransactionCompleted).mockClear();
    await Repo.transactions.put({
      id: 'multi-status-pending',
      type: 'consume',
      accountId: 'account',
      status: ITransactionStatus.GeneratingTransaction,
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      extraInputs: { claimPacketReclaimSlots }
    } as ITransaction);
    statusSpy.mockRejectedValueOnce(new Error('idb abort'));
    await expect(
      completeConsumeTransaction('multi-status-pending', reclaimOfOrderNote(consumedNoteId))
    ).rejects.toThrow('idb abort');
    expect((await Repo.transactions.get('multi-status-pending'))?.extraInputs?.claimPacketReclaimSettlement).toEqual({
      packId,
      noteIds: [consumedNoteId]
    });
    expect(signalTransactionCompleted).not.toHaveBeenCalled();

    jest.mocked(signalTransactionCompleted).mockClear();
    await Repo.transactions.put({
      id: 'multi-status-completed',
      type: 'consume',
      accountId: 'account',
      status: ITransactionStatus.Completed,
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      extraInputs: { claimPacketReclaimSlots }
    } as ITransaction);
    statusSpy.mockRejectedValueOnce(new Error('already completed'));
    await expect(
      completeConsumeTransaction('multi-status-completed', reclaimOfOrderNote(consumedNoteId))
    ).rejects.toThrow('already completed');
    expect((await Repo.transactions.get('multi-status-completed'))?.extraInputs?.claimPacketReclaimSettlement).toEqual({
      packId,
      noteIds: [consumedNoteId]
    });
    expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

    jest.mocked(signalTransactionCompleted).mockClear();
    await Repo.transactions.put({
      id: 'multi-serialize-restored',
      type: 'consume',
      accountId: 'account',
      status: ITransactionStatus.Completed,
      restoredFromBackup: true,
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      extraInputs: { claimPacketReclaimSlots }
    } as ITransaction);
    const base = reclaimOfOrderNote(consumedNoteId);
    const throwingSerialize: TransactionResult = Object.create(null);
    Object.assign(throwingSerialize, {
      executedTransaction: base.executedTransaction,
      serialize: () => {
        throw new Error('serialize boom restored');
      }
    });
    await expect(completeConsumeTransaction('multi-serialize-restored', throwingSerialize)).rejects.toThrow(
      'serialize boom restored'
    );
    expect(
      (await Repo.transactions.get('multi-serialize-restored'))?.extraInputs?.claimPacketReclaimSettlement
    ).toBeUndefined();
    expect(signalTransactionCompleted).not.toHaveBeenCalled();
  } finally {
    statusSpy.mockImplementation((jest.requireActual('./helper') as typeof import('./helper')).updateTransactionStatus);
  }
});

it('releases superseded pending slot to unclaimed without txId on sent-packet group self-claim fallback', async () => {
  await Repo.claimPackets.clear();
  await Repo.transactions.put({
    id: 'sent-self-fallback-row',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: 1,
    extraInputs: {
      claimPacketClaim: {
        packId: 'pack-sent-fb-1',
        slotIndex: 1,
        noteId: 'order-note',
        nullifierHex: '0xnullfb1',
        faucetId: 'offer',
        amount: '250',
        senderAccountId: 'account',
        serialHex: '0x11',
        digestHex: '0x22',
        tag: 2,
        createdAtBlock: 1,
        reclaimHeight: 100,
        isReclaim: false
      }
    }
  } as ITransaction);
  await Repo.claimPackets.put({
    packId: 'pack-sent-fb-1',
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'account',
    faucetId: 'offer',
    totalAmount: '500',
    slotCount: 2,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: [
      {
        index: 0,
        noteId: '0xnote-abandoned-0',
        nullifier: '0xnull0',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        amount: '250',
        status: 'pending',
        txId: 'sent-self-fallback-row'
      },
      {
        index: 1,
        noteId: 'order-note',
        nullifier: '0xnullfb1',
        serialHex: '0x11',
        digestHex: '0x22',
        tag: 2,
        amount: '250',
        status: 'pending',
        txId: 'sent-self-fallback-row'
      }
    ]
  });

  await completeConsumeTransaction('sent-self-fallback-row', reclaimOfOrderNote());

  const updatedPack = await Repo.claimPackets.get('pack-sent-fb-1');
  expect(updatedPack?.slots).toEqual([
    expect.objectContaining({ index: 0, noteId: '0xnote-abandoned-0', status: 'unclaimed', txId: undefined }),
    expect.objectContaining({ index: 1, noteId: 'order-note', status: 'claimed', txId: 'chain-tx' })
  ]);
});

it('updates claimedSlotIndex on sent-packet group self-claim fallback without overwriting totalAmount', async () => {
  await Repo.claimPackets.clear();
  await Repo.claimPackets.put({
    packId: 'pack-sent-fb-pending',
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'account',
    faucetId: 'offer',
    totalAmount: '500',
    slotCount: 2,
    claimedSlotIndex: 0,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: [
      {
        index: 0,
        noteId: '0xnote-fb-0',
        nullifier: '0xnull0',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        amount: '250',
        status: 'pending',
        txId: 'tx-self-fb'
      },
      {
        index: 1,
        noteId: '0xnote-fb-1',
        nullifier: '0xnull1',
        serialHex: '0x03',
        digestHex: '0x04',
        tag: 2,
        amount: '250',
        status: 'unclaimed'
      }
    ]
  });

  await syncClaimPacketSlotRecords({
    localTxId: 'tx-self-fb',
    claimPacketSlots: [
      {
        packId: 'pack-sent-fb-pending',
        slotIndex: 1,
        noteId: '0xnote-fb-1',
        faucetId: 'offer',
        amount: '250',
        senderAccountId: 'account',
        serialHex: '0x03',
        digestHex: '0x04',
        tag: 2,
        createdAtBlock: 1,
        reclaimHeight: 100,
        isReclaim: false
      }
    ],
    targetStatus: 'pending',
    recordedTxId: 'tx-self-fb',
    strict: true
  });

  const updated = await Repo.claimPackets.get('pack-sent-fb-pending');
  expect(updated?.claimedSlotIndex).toBe(1);
  expect(updated?.totalAmount).toBe('500');
  expect(updated?.slots).toEqual([
    expect.objectContaining({ index: 0, status: 'unclaimed', txId: undefined }),
    expect.objectContaining({ index: 1, status: 'pending', txId: 'tx-self-fb' })
  ]);
});

it('retries transient Dexie errors in persistReclaimSettlementIfMissing and keeps replay idempotent in syncClaimPacketSlotRecords', async () => {
  await Repo.claimPackets.clear();
  await Repo.transactions.put({
    id: 'tx-retry-stamp',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: {
      claimPacketReclaimSlots: [
        {
          packId: 'pack-retry-stamp',
          slotIndex: 0,
          noteId: '0xr0',
          faucetId: 'offer',
          amount: '70',
          senderAccountId: 'account',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          createdAtBlock: 1,
          reclaimHeight: 100,
          isReclaim: true
        }
      ]
    }
  } as ITransaction);

  jest.mocked(signalTransactionCompleted).mockClear();
  const realWhere = Repo.transactions.where.bind(Repo.transactions);
  let failOnce = true;
  const whereSpy = jest.spyOn(Repo.transactions, 'where').mockImplementation(((criteria: unknown) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('AbortError: transient contention');
    }
    return realWhere(criteria as never);
  }) as typeof Repo.transactions.where);
  try {
    await persistReclaimSettlementIfMissing('tx-retry-stamp', { packId: 'pack-retry-stamp', noteIds: ['0xr0'] });
  } finally {
    whereSpy.mockRestore();
  }
  expect((await Repo.transactions.get('tx-retry-stamp'))?.extraInputs?.claimPacketReclaimSettlement).toEqual({
    packId: 'pack-retry-stamp',
    noteIds: ['0xr0']
  });
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

  const originalClaimedAt = 1_700_000_000_000;
  const originalUpdatedAt = 1_700_000_000_500;
  await Repo.claimPackets.put({
    packId: 'pack-idemp',
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'account',
    faucetId: 'offer',
    totalAmount: '70',
    slotCount: 1,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: originalUpdatedAt,
    slots: [
      {
        index: 0,
        noteId: '0xi0',
        nullifier: '0xnull-i0',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        amount: '70',
        status: 'reclaimed',
        claimedAt: originalClaimedAt,
        txId: 'chain-i0'
      }
    ]
  });
  await Repo.transactions.put({
    id: 'tx-idemp',
    transactionId: 'chain-i0',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt: 1,
    extraInputs: {
      claimPacketClaim: {
        packId: 'pack-idemp',
        slotIndex: 0,
        noteId: '0xi0',
        faucetId: 'offer',
        amount: '70',
        senderAccountId: 'account',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        createdAtBlock: 1,
        reclaimHeight: 100,
        isReclaim: true
      },
      claimPacketReclaimSettlement: { packId: 'pack-idemp', noteIds: ['0xi0'] }
    }
  } as ITransaction);

  const putSpy = jest.spyOn(Repo.claimPackets, 'put');
  try {
    await settleLandedClaimPacketConsume('tx-idemp');
    expect(putSpy).not.toHaveBeenCalled();
  } finally {
    putSpy.mockRestore();
  }
  const afterReplay = await Repo.claimPackets.get('pack-idemp');
  expect(afterReplay?.updatedAt).toBe(originalUpdatedAt);
  expect(afterReplay?.slots[0]?.claimedAt).toBe(originalClaimedAt);
});

it('upserts settled fallback slot 1 as claimed while removing superseded pending slot 0 and survives backup/import', async () => {
  await Repo.claimPackets.clear();
  await Repo.transactions.put({
    id: 'claim-fallback-row',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: 1,
    extraInputs: {
      claimPacketClaim: {
        packId: 'pack-fb-1',
        slotIndex: 1,
        noteId: 'order-note',
        nullifierHex: '0xnullfb1',
        faucetId: 'offer',
        amount: '250',
        senderAccountId: 'sender',
        serialHex: '0x11',
        digestHex: '0x22',
        tag: 2,
        createdAtBlock: 1,
        reclaimHeight: 100,
        isReclaim: false
      }
    }
  } as ITransaction);
  await Repo.claimPackets.put({
    packId: 'pack-fb-1',
    role: 'claimed',
    mode: 'group',
    network: 'testnet',
    senderAccountId: 'sender',
    faucetId: 'offer',
    totalAmount: '70',
    slotCount: 2,
    claimedSlotIndex: 0,
    createdAtBlock: 1,
    reclaimHeight: 100,
    createdAt: 1,
    updatedAt: 1,
    slots: [
      {
        index: 0,
        noteId: '0xnote-abandoned-0',
        nullifier: '0xnull0',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        amount: '70',
        status: 'pending',
        txId: 'claim-fallback-row'
      }
    ]
  });
  setEphemeralClaimSecret('claim-fallback-row', new Uint8Array(32).fill(0x5a));

  await completeConsumeTransaction('claim-fallback-row', reclaimOfOrderNote());

  const updatedPack = await Repo.claimPackets.get('pack-fb-1');
  expect(updatedPack?.claimedSlotIndex).toBe(1);
  expect(updatedPack?.totalAmount).toBe('250');
  expect(updatedPack?.slots).toEqual([
    expect.objectContaining({
      index: 1,
      noteId: 'order-note',
      nullifier: '0xnullfb1',
      amount: '250',
      status: 'claimed',
      txId: 'chain-tx'
    })
  ]);

  const exported = await Repo.exportDb();
  await Repo.claimPackets.clear();
  await Repo.importDb(exported);
  const restoredPack = await Repo.claimPackets.get('pack-fb-1');
  expect(restoredPack?.claimedSlotIndex).toBe(1);
  expect(restoredPack?.totalAmount).toBe('250');
  expect(restoredPack?.slots).toEqual([
    expect.objectContaining({ index: 1, noteId: 'order-note', nullifier: '0xnullfb1', status: 'claimed' })
  ]);
});
