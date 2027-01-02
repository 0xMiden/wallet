import type { CompactLockState } from 'lib/epoch/bridge-in-lock-scan';
import { type IBridgedReceiveExtraInputs, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { recordFundsAtSource, recordReturnedDeposits } from './returned-deposit-watch';

const ADDRESS = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE = 8453;

jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: async () => ({ status: 'ready' }) }));
let mockServed = true;
jest.mock('lib/remote-config/values', () => ({
  selectRelayChain: (_snapshot: unknown, chainId: number) => (mockServed ? { chainId } : null),
  selectEpochDepositTokens: () => [
    { symbol: 'USDC', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 }
  ]
}));
jest.mock('lib/evm-relay/source', () => ({
  isRelayAccountAddress: (address: string) => address === '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'
}));
const mockAssertMatches = jest.fn();
jest.mock('lib/evm-relay/guards', () => ({ assertRelayAccountMatches: () => mockAssertMatches() }));
const mockFetchAccount = jest.fn();
jest.mock('lib/evm-relay/client', () => ({ fetchRelayAccount: (query: unknown) => mockFetchAccount(query) }));
const mockSignal = jest.fn();
jest.mock('lib/backup/adopt-signal', () => ({ signalTransactionCompleted: () => mockSignal() }));

const mockLockState = jest.fn<Promise<CompactLockState>, unknown[]>();
jest.mock('./bridge-in-lock-scan', () => ({ readCompactLockState: (...args: unknown[]) => mockLockState(...args) }));
// The real one is in the module of the recovery calls, which loads the Epoch SDK. This writes the same field.
jest.mock('./bridge-in-recovery', () => ({
  recordLockEmpty: async () => {
    const repo = jest.requireActual<typeof import('lib/miden/repo')>('lib/miden/repo');
    await repo.transactions.toCollection().modify(row => {
      row.extraInputs = {
        ...row.extraInputs,
        epochLockedDeposit: { ...row.extraInputs.epochLockedDeposit, emptiedAt: 9 }
      };
    });
  }
}));

const NOW = Date.parse('2027-01-02T07:00:00.000Z');
const LOCK: IBridgedReceiveExtraInputs['epochLockedDeposit'] = {
  sponsorAddress: ADDRESS,
  chainId: BASE,
  lockId: '42',
  tokenAddress: USDC,
  isNative: false,
  amount: '11397875',
  taskTypeString: 'task',
  intentData: {},
  lockedAt: 1
};

let nextId = 0;
/** Adds a failed 11.4 USDC deposit and gives its id. Each case gets a new id, since the waits are kept per row. */
async function addRow(
  inputs: Partial<IBridgedReceiveExtraInputs> = {},
  row: Partial<ITransaction> = {}
): Promise<string> {
  const id = `row-${(nextId += 1)}`;
  const extraInputs: IBridgedReceiveExtraInputs = {
    provider: 'epoch',
    phase: 'failed',
    sourceAddress: ADDRESS,
    sourceChainId: BASE,
    sourceAmount: '11.4',
    sourceSymbol: 'USDC',
    ...inputs
  };
  await Repo.transactions.add({
    id,
    type: 'bridged-receive',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: NOW / 1000 - 60,
    displayIcon: 'RECEIVE',
    extraInputs,
    ...row
  });
  return id;
}

const stampOf = async (id: string): Promise<number | undefined> => {
  const inputs: IBridgedReceiveExtraInputs | undefined = (await Repo.transactions.get(id))?.extraInputs;
  return inputs?.fundsAtSourceAt;
};
const balanceIs = (balance: bigint) => mockFetchAccount.mockResolvedValue({ balances: [{ token: USDC, balance }] });

let warn: jest.SpyInstance;
beforeEach(async () => {
  jest.clearAllMocks();
  mockServed = true;
  mockAssertMatches.mockReset();
  balanceIs(11_397_875n);
  mockLockState.mockResolvedValue({ balance: 0n });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  await Repo.transactions.clear();
});
afterEach(() => warn.mockRestore());

describe('recordReturnedDeposits', () => {
  it('records a deposit whose funds are at its address, one time, and asks for a backup', async () => {
    const id = await addRow();
    await recordReturnedDeposits(NOW);

    expect(mockFetchAccount).toHaveBeenCalledWith({ chainId: BASE, address: ADDRESS, tokens: [USDC] });
    expect(await stampOf(id)).toEqual(expect.any(Number));
    expect(mockSignal).toHaveBeenCalledTimes(1);

    await recordReturnedDeposits(NOW + 3_600_000);
    expect(mockFetchAccount).toHaveBeenCalledTimes(1);
  });

  it('waits two times longer after each read that finds nothing', async () => {
    const id = await addRow();
    balanceIs(0n);
    await recordReturnedDeposits(NOW);
    await recordReturnedDeposits(NOW + 29_000);
    expect(mockFetchAccount).toHaveBeenCalledTimes(1);
    await recordReturnedDeposits(NOW + 30_000);
    expect(mockFetchAccount).toHaveBeenCalledTimes(2);
    await recordReturnedDeposits(NOW + 60_000);
    expect(mockFetchAccount).toHaveBeenCalledTimes(2);

    // Epoch sends the funds back after the first reads.
    balanceIs(11_397_875n);
    await recordReturnedDeposits(NOW + 90_000);
    expect(mockFetchAccount).toHaveBeenCalledTimes(3);
    expect(await stampOf(id)).toEqual(expect.any(Number));
  });

  it.each<[string, Partial<IBridgedReceiveExtraInputs>, Partial<ITransaction>]>([
    ['an external wallet made the deposit', { sourceAddress: '0x00000000000000000000000000000000000000e5' }, {}],
    ['the deposit is on its way', { phase: 'delivering' }, {}],
    ['another route made the deposit', { provider: 'agglayer' }, {}],
    ['the row comes from a backup', {}, { restoredFromBackup: true }],
    ['the row is old', {}, { initiatedAt: NOW / 1000 - 15 * 24 * 60 * 60 }]
  ])('reads nothing when %s', async (_case, inputs, row) => {
    const id = await addRow(inputs, row);
    await recordReturnedDeposits(NOW);

    expect(mockFetchAccount).not.toHaveBeenCalled();
    expect(await stampOf(id)).toBeUndefined();
  });

  it('reads nothing on a chain that the relay does not serve', async () => {
    mockServed = false;
    await addRow();
    await recordReturnedDeposits(NOW);

    expect(mockFetchAccount).not.toHaveBeenCalled();
  });

  it('records nothing from an answer that fails its checks, and goes on to the next row', async () => {
    const ids = [await addRow(), await addRow()];
    mockAssertMatches.mockImplementationOnce(() => {
      throw new Error('relay: the account is for another address');
    });
    await recordReturnedDeposits(NOW);

    // The first read is refused, whichever row it is for. The pass still reads and records the other one.
    expect(mockFetchAccount).toHaveBeenCalledTimes(2);
    const stamps = await Promise.all(ids.map(stampOf));
    expect(stamps.filter(stamp => stamp !== undefined)).toHaveLength(1);
  });

  describe('a deposit that the row shows in the lock', () => {
    it('leaves Deposit locked when the chain says that the lock is empty', async () => {
      const id = await addRow({ epochLockedDeposit: LOCK });
      await recordReturnedDeposits(NOW);

      expect(mockLockState).toHaveBeenCalledWith(BASE, ADDRESS, 42n);
      expect((await Repo.transactions.get(id))?.extraInputs).toMatchObject({
        epochLockedDeposit: { emptiedAt: 9 },
        fundsAtSourceAt: expect.any(Number)
      });
    });

    it.each<[string, CompactLockState]>([
      ['still holds it, whatever else is at the address', { balance: 11_397_875n }],
      ['could not be read', {}]
    ])('stays as it is when the lock %s', async (_case, state) => {
      mockLockState.mockResolvedValue(state);
      const id = await addRow({ epochLockedDeposit: LOCK });
      await recordReturnedDeposits(NOW);

      expect(mockLockState).toHaveBeenCalledTimes(1);
      expect((await Repo.transactions.get(id))?.extraInputs.epochLockedDeposit).toEqual(LOCK);
      expect(await stampOf(id)).toBeUndefined();
    });

    it('is left to the withdrawal that is on', async () => {
      const id = await addRow({ epochLockedDeposit: { ...LOCK, withdrawEnabledAt: 2 } });
      await recordReturnedDeposits(NOW);

      expect(mockLockState).not.toHaveBeenCalled();
      expect(await stampOf(id)).toBeUndefined();
    });
  });
});

describe('recordFundsAtSource', () => {
  it('refuses a row whose lock still holds the deposit, and a row that is not failed', async () => {
    const locked = await addRow({ epochLockedDeposit: LOCK });
    const open = await addRow({ phase: 'delivering' });
    await recordFundsAtSource(locked);
    await recordFundsAtSource(open);

    expect([await stampOf(locked), await stampOf(open)]).toEqual([undefined, undefined]);
    expect(mockSignal).not.toHaveBeenCalled();
  });
});
