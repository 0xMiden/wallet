/** The two rows of a private bridge-out on real Dexie (`fake-indexeddb`): the send with its record, and the take-back. */
import * as Repo from 'lib/miden/repo';
import { privateBridgeOf } from 'lib/private-bridge/row';
import { RECORD } from 'lib/private-bridge/testing/fixtures';

import { initiatePrivateBridgeTransaction, initiatePrivateTakeBackTransaction } from './initiate';
import { ITransactionStatus } from '../db/types';

jest.mock('lib/miden/front/guardian-manager', () => ({
  isGuardianAccount: () => false,
  getOrCreateMultisigService: jest.fn()
}));
jest.mock('lib/miden/guardian/account', () => ({ resolveGuardianEndpoint: jest.fn() }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getActiveOverride: () => null,
  getEffectiveNetworkName: () => 'testnet'
}));
jest.mock('lib/usdcx/withdrawal', () => ({ requireUsdcxFaucetId: () => '0xusdcx' }));
jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  accountRefToSdk: (id: string) => id,
  getBech32AddressFromAccountId: (id: string) => `bech32:${id}`
}));
jest.mock('../back/miden-client-proxy', () => ({ midenClientProxy: {} }));
jest.mock('../activity/notes', () => ({ queueNoteImport: jest.fn() }));

const ACCOUNT = 'mtst1account';
beforeEach(() => Repo.transactions.clear());

it('stores the record in the write that queues the row', async () => {
  const id = await initiatePrivateBridgeTransaction(ACCOUNT, RECORD, new Uint8Array([1]), true);
  const row = await Repo.transactions.get(id);
  expect(row).toMatchObject({
    type: 'bridged-send',
    status: ITransactionStatus.Queued,
    amount: 5_011_000n,
    faucetId: 'bech32:0xusdcx',
    noteType: 'private',
    approvedOutputNoteIds: [RECORD.noteId],
    delegateTransaction: true,
    extraInputs: { provider: 'private-usdcx', destinationAddress: RECORD.destinationAddress }
  });
  expect(row && privateBridgeOf(row)).toEqual(RECORD);
  // The recipient of the private note is the passthrough account. No field of the row names it.
  expect(row?.secondaryAccountId).toBeUndefined();
});

it('queues one take-back for a note, and a new one only after a failure', async () => {
  const bridge = { id: 'bridge-1', accountId: ACCOUNT };
  const first = await initiatePrivateTakeBackTransaction(bridge, RECORD, true);
  expect(await initiatePrivateTakeBackTransaction(bridge, RECORD, true)).toBe(first);
  expect(await Repo.transactions.get(first)).toMatchObject({
    type: 'consume',
    noteId: RECORD.noteId,
    delegateTransaction: true,
    consumeEntryPoint: 'private_note_take_back',
    extraInputs: { privateBridgeTakeBack: { bridgeTxId: 'bridge-1' } }
  });

  await Repo.transactions.update(first, {
    status: ITransactionStatus.Failed,
    completedAt: Math.floor(Date.now() / 1000)
  });
  const second = await initiatePrivateTakeBackTransaction(bridge, RECORD, true);
  expect(second).not.toBe(first);

  await Repo.transactions.update(second, { status: ITransactionStatus.Completed });
  expect(await initiatePrivateTakeBackTransaction(bridge, RECORD, true)).toBe(second);
});
