import { BridgedReceiveTransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { BRIDGE_DELIVERY_TIMED_OUT } from './bridge-in';
import { reconcileBridgedReceives } from './bridge-receive';

// The real reconciler and store. The SDK's id parse and the discovered native asset are stood in for, and no network
// read is made: an attested (`ready`) row is never polled again.
const ACCOUNT = 'mtst1account000000000000000000';
const USDCX_FAUCET = 'mtst1usdcxfaucet000000000000000';
const DEPOSIT = 2_000_000_000n;

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  Address: {
    fromBech32: (address: string) => {
      const known: Record<string, string> = {
        mtst1account000000000000000000: '0x8da911727d5b53916f2c221c00c091',
        mtst1usdcxfaucet000000000000000: '0x4cbdcaffe75f0a317482224dae6436'
      };
      const hex = known[address];
      if (hex === undefined) throw new Error(`invalid bech32 address: ${address}`);
      return { accountId: () => ({ toString: () => hex }) };
    }
  }
}));
const mockGetNativeAssetId = jest.fn(async () => '0x4cbdcaffe75f0a317482224dae6436');
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetId: () => mockGetNativeAssetId()
}));

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () =>
    jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot(),
  initBridgeConfig: async () => undefined
}));

const fetchMock = jest.fn();
Object.defineProperty(globalThis, 'fetch', { value: fetchMock, writable: true, configurable: true });

const WEEK_AND_A_DAY = 8 * 24 * 60 * 60;

/** A deposit Circle attested more than a week ago, whose note no claim has landed. */
const addStaleReadyDeposit = async (): Promise<{ id: string; attestedAt: number }> => {
  const attestedAt = Math.floor(Date.now() / 1000) - WEEK_AND_A_DAY;
  const row = new BridgedReceiveTransaction(ACCOUNT, DEPOSIT, USDCX_FAUCET, 'usdcx', '0xsource', '2000', 'USDC');
  row.initiatedAt = attestedAt - 600;
  row.extraInputs = {
    ...row.extraInputs,
    phase: 'ready',
    readyAt: attestedAt,
    sourceChainId: 5042002,
    evmTxHash: `0x${'5'.repeat(64)}`
  };
  await Repo.transactions.add(row);
  return { id: row.id, attestedAt };
};

const addFailedClaim = async (initiatedAt: number): Promise<void> => {
  await Repo.transactions.add({
    id: 'failed-claim',
    type: 'consume',
    accountId: ACCOUNT,
    status: ITransactionStatus.Failed,
    displayIcon: 'RECEIVE',
    initiatedAt,
    completedAt: initiatedAt + 5,
    noteId: 'mint-note',
    noteIds: ['mint-note'],
    consumedNotes: [{ id: 'mint-note', senderAddress: USDCX_FAUCET, faucetId: USDCX_FAUCET, amount: DEPOSIT }],
    error: 'Proof failed'
  });
};

beforeEach(async () => {
  jest.clearAllMocks();
  await Repo.transactions.clear();
  fetchMock.mockRejectedValue(new Error('no network in this test'));
});

describe('the delivery timeout of an attested USDCx deposit', () => {
  it('does not fail the deposit while the claim of its minted note has failed', async () => {
    const { id, attestedAt } = await addStaleReadyDeposit();
    await addFailedClaim(attestedAt + 60);

    await reconcileBridgedReceives();

    const row = await Repo.transactions.get(id);
    expect(row?.extraInputs).toMatchObject({ phase: 'ready' });
    expect(row?.error).not.toBe(BRIDGE_DELIVERY_TIMED_OUT);
  });

  // A retry of the failed claim is live: the note is still the deposit's, so the deposit must not time out under it.
  it('does not fail the deposit while a retry of its minted note is queued', async () => {
    const { id, attestedAt } = await addStaleReadyDeposit();
    await addFailedClaim(attestedAt + 60);
    await Repo.transactions.add({
      id: 'retry-claim',
      type: 'consume',
      accountId: ACCOUNT,
      status: ITransactionStatus.Queued,
      displayIcon: 'RECEIVE',
      initiatedAt: attestedAt + 120,
      noteId: 'mint-note',
      noteIds: ['mint-note'],
      consumedNotes: [{ id: 'mint-note', senderAddress: USDCX_FAUCET, faucetId: USDCX_FAUCET, amount: DEPOSIT }]
    });

    await reconcileBridgedReceives();

    const row = await Repo.transactions.get(id);
    expect(row?.extraInputs).toMatchObject({ phase: 'ready' });
    expect(row?.error).not.toBe(BRIDGE_DELIVERY_TIMED_OUT);
  });

  it('fails the deposit as before when no claim of its note failed', async () => {
    const { id } = await addStaleReadyDeposit();

    await reconcileBridgedReceives();

    const row = await Repo.transactions.get(id);
    expect(row?.extraInputs).toMatchObject({ phase: 'failed' });
    expect(row?.error).toBe(BRIDGE_DELIVERY_TIMED_OUT);
  });

  it('fails the deposit as before when the claim read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { id, attestedAt } = await addStaleReadyDeposit();
    await addFailedClaim(attestedAt + 60);
    mockGetNativeAssetId.mockRejectedValueOnce(new Error('native asset unknown'));

    await reconcileBridgedReceives();

    expect((await Repo.transactions.get(id))?.error).toBe(BRIDGE_DELIVERY_TIMED_OUT);
    warn.mockRestore();
  });

  it('aborts the timeout if the row updates concurrently during the mint-claim read', async () => {
    const { id, attestedAt } = await addStaleReadyDeposit();
    const freshReadyAt = Math.floor(Date.now() / 1000);
    mockGetNativeAssetId.mockImplementationOnce(async () => {
      await Repo.transactions.update(id, { 'extraInputs.readyAt': freshReadyAt });
      return '0x4cbdcaffe75f0a317482224dae6436';
    });

    await reconcileBridgedReceives();

    const row = await Repo.transactions.get(id);
    expect(row?.extraInputs).toMatchObject({ phase: 'ready', readyAt: freshReadyAt });
    expect(row?.error).not.toBe(BRIDGE_DELIVERY_TIMED_OUT);
    expect(attestedAt).toBeLessThan(freshReadyAt);
  });
});
