import type { TransactionResult } from '@miden-sdk/miden-sdk/lazy';

import { peekEphemeralClaimSecret, setEphemeralClaimSecret } from 'lib/miden/claim-links/ephemeral-secrets';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { completeConsumeTransaction } from './complete';
import { isOpenRecoveredOrder } from '../swap/recovered-order';

jest.mock('../activity/bridge-in', () => ({
  adoptBridgeDeliveries: jest.fn(async () => undefined)
}));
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
