import type { CompactRequest } from '@epoch-protocol/epoch-intents-sdk';
import type { Hex } from 'viem';

import {
  RelayApiError,
  type RelayErrorCode,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnavailableError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import type { RelaySendHooks } from 'lib/evm-relay/provider';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { IBridgedReceiveExtraInputs, IEpochLockedDeposit } from 'lib/miden/db/types';

import {
  cancelLockWithdrawal,
  findRetryableLockedDeposit,
  finishLockedDepositWithdrawal,
  finishLockWithdrawal,
  isRelaySponsor,
  LockedDepositError,
  type LockedDepositErrorReason,
  lockedDepositsOnLock,
  markEpochLockedDepositReallocated,
  patchLockedDepositsOnLock,
  readCompactData,
  retryableLockedDepositId,
  retryLockedDeposit,
  sponsorWalletRefusal,
  startLockedDepositWithdrawal,
  startLockWithdrawal,
  submitWhenRegistered
} from './bridge-in-recovery';

interface Row {
  id: string;
  type: string;
  restoredFromBackup?: boolean;
  error?: string;
  rawError?: string;
  extraInputs: IBridgedReceiveExtraInputs;
}

const rows = new Map<string, Row>();
jest.mock('lib/miden/repo', () => ({
  transactions: {
    get: async (id: string) => rows.get(id),
    where: (key: string | { id: string }) => {
      // `where('type').equals(type)`: every row of that type. `where({ id })`: the one row.
      if (typeof key === 'string') {
        return {
          equals: (type: string) => {
            const ofType = () => [...rows.values()].filter(row => row.type === type);
            return {
              toArray: async () => ofType(),
              modify: async (change: (row: Row) => void) => ofType().forEach(change)
            };
          }
        };
      }
      return {
        modify: async (change: (row: Row) => void) => {
          const row = rows.get(key.id);
          if (row) change(row);
        }
      };
    }
  }
}));

const mockFindRelaySource = jest.fn((_address: string): { accountPublicKey: string; address: string } | null => null);
const mockIsRelayAccountAddress = jest.fn((address: string): boolean => mockFindRelaySource(address) !== null);
jest.mock('lib/evm-relay/source', () => ({
  findRelaySource: (address: string) => mockFindRelaySource(address),
  isRelayAccountAddress: (address: string) => mockIsRelayAccountAddress(address)
}));

const storage = new Map<string, unknown>();
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: async (key: string) => storage.get(key) ?? null,
  putToStorage: async (key: string, value: unknown) => {
    storage.set(key, value);
  }
}));

const mockConnection = jest.fn();
const mockSwitchChain = jest.fn(async (_chainId: number) => undefined);
const mockWriteContract = jest.fn(async (_request: unknown) => '0xregister');
const mockBuildWalletClient = jest.fn((_address: string, _opts?: unknown) => ({
  chain: { id: 11155111, name: 'Sepolia' },
  writeContract: mockWriteContract
}));
// The source of a bridge (`getEvmSourceConnection`) and the connected external wallet (`getEvmConnection`). The
// source answers as the external wallet unless a case gives it its own answer.
const mockSourceConnection = jest.fn((_sourceAddress?: string, _chainId?: number) => mockConnection());
jest.mock('./client', () => ({
  getEvmConnection: () => mockConnection(),
  getEvmSourceConnection: (sourceAddress?: string, chainId?: number) => mockSourceConnection(sourceAddress, chainId),
  switchWebWalletChain: (chainId: number) => mockSwitchChain(chainId),
  buildEpochWalletClient: async (address: string, opts?: unknown) => mockBuildWalletClient(address, opts),
  epochChain: (id: number) => ({ id, name: 'Sepolia' })
}));

const sdk = {
  getForcedWithdrawalStatus: jest.fn(),
  initateDepositWithdrawal: jest.fn(async (_id: string) => ({ success: true, transactionHash: '0xenable' })),
  disableForcedWithdrawal: jest.fn(async (_id: string) => ({ success: true, transactionHash: '0xdisable' })),
  withdrawToken: jest.fn(async (_id: string, _to: string, _amount: string) => ({
    success: true,
    transactionHash: '0xwithdraw'
  })),
  getDepositedBalances: jest.fn(),
  submitAllocation: jest.fn()
};
const mockGetEpochSdk = jest.fn(async (_opts: { relayHooks?: RelaySendHooks }): Promise<typeof sdk | null> => sdk);
jest.mock('./sdk', () => ({ getEpochSdk: (opts: { relayHooks?: RelaySendHooks }) => mockGetEpochSdk(opts) }));

const mockGetCompactData = jest.fn();
jest.mock('@epoch-protocol/epoch-intents-sdk/dist/services/compact-data.js', () => ({
  getCompactData: (...args: unknown[]) => mockGetCompactData(...args)
}));
jest.mock('@epoch-protocol/epoch-intents-sdk/dist/services/shared.js', () => ({
  resolveCompactAddress: async () => '0x00000000000000000000000000000000000000cc'
}));
const mockBuildRequest = jest.fn((..._args: unknown[]) => ({ compact: { nonce: '77' } }));
jest.mock('@epoch-protocol/epoch-intents-sdk/dist/sdk/quote.js', () => ({
  buildCreateAllocationRequest: (...args: unknown[]) => mockBuildRequest(...args)
}));
const mockWaitForReceipt = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('lib/walletconnect/receipt', () => ({
  waitForEvmReceipt: (...args: unknown[]) => mockWaitForReceipt(...args)
}));
const mockRegisterPending = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('lib/miden/activity/bridge-in', () => ({
  registerPendingBridgeIn: (...args: unknown[]) => mockRegisterPending(...args)
}));
jest.mock('lib/remote-config/values', () => ({ getEpochAllocatorUrl: () => 'https://allocator.document' }));

const SPONSOR = '0x00000000000000000000000000000000000000aa';
const TOKEN = '0x0000000000000000000000000000000000000002';
const CLAIM: Hex = `0x${'11'.repeat(32)}`;
const TYPEHASH = `0x${'22'.repeat(32)}`;

const LOCK: IEpochLockedDeposit = {
  sponsorAddress: SPONSOR,
  chainId: 11155111,
  lockId: '42',
  tokenAddress: TOKEN,
  isNative: false,
  amount: '1000000',
  taskTypeString: 'task',
  intentData: { tokenIn: TOKEN, tokenInAmount: '0' },
  lockedAt: 1
};

function seedRow(lock: Partial<IEpochLockedDeposit> = {}, row: Partial<Row> = {}): void {
  rows.set('row-1', {
    id: 'row-1',
    type: 'bridged-receive',
    error: 'Nonce has already been used; request a fresh nonce',
    extraInputs: {
      provider: 'epoch',
      phase: 'failed',
      sourceAddress: SPONSOR,
      sourceAmount: '1',
      sourceSymbol: 'USDC',
      error: 'Nonce has already been used; request a fresh nonce',
      epochAllocatorUrl: 'https://allocator.saved',
      epochLockedDeposit: { ...LOCK, ...lock }
    },
    ...row
  });
}

const lockOf = (): IEpochLockedDeposit | undefined => rows.get('row-1')?.extraInputs.epochLockedDeposit;
const lockBalance = (balance: string) =>
  sdk.getDepositedBalances.mockResolvedValue([
    { depositId: '42', symbol: '', balance, decimals: 0, withdrawStatus: 'Disabled' }
  ]);

beforeEach(() => {
  rows.clear();
  storage.clear();
  seedRow();
  jest.clearAllMocks();
  mockSourceConnection.mockReset().mockImplementation(() => mockConnection());
  mockConnection.mockResolvedValue({ address: SPONSOR, isNative: true });
  sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Disabled', enabledAt: 0n });
  lockBalance('1000000');
  sdk.submitAllocation.mockResolvedValue({ nonce: '77' });
  mockGetCompactData.mockResolvedValue({
    compactData: { id: 42n },
    witnessTypeString: 'task',
    claimHash: CLAIM,
    typehash: TYPEHASH
  });
  jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
});
afterEach(() => jest.restoreAllMocks());

describe('row writers', () => {
  it('merge withdrawal progress only into a locked deposit of the same lock', async () => {
    await expect(patchLockedDepositsOnLock(LOCK, () => ({ withdrawableAt: 5 }))).resolves.toBe(1);
    expect(lockOf()?.withdrawableAt).toBe(5);

    // Another lock id, another chain or another sponsor is another lock.
    await expect(patchLockedDepositsOnLock({ ...LOCK, lockId: '43' }, () => ({ withdrawableAt: 7 }))).resolves.toBe(0);
    await expect(patchLockedDepositsOnLock({ ...LOCK, chainId: 1 }, () => ({ withdrawableAt: 7 }))).resolves.toBe(0);
    await expect(
      patchLockedDepositsOnLock({ ...LOCK, sponsorAddress: TOKEN }, () => ({ withdrawableAt: 7 }))
    ).resolves.toBe(0);
    expect(lockOf()?.withdrawableAt).toBe(5);

    seedRow({}, { restoredFromBackup: true });
    await expect(patchLockedDepositsOnLock(LOCK, () => ({ withdrawableAt: 6 }))).resolves.toBe(0);
    expect(lockOf()?.withdrawableAt).toBeUndefined();
  });

  it('move a retried row back into delivery with its new nonce and no error', async () => {
    seedRow({ withdrawEnabledAt: 3, withdrawableAt: 4 });

    await expect(markEpochLockedDepositReallocated('row-1', '77', 'https://allocator.saved')).resolves.toBe(true);

    const row = rows.get('row-1');
    expect(row?.error).toBeUndefined();
    expect(row?.extraInputs).toMatchObject({ phase: 'delivering', intentNonce: '77', error: undefined });
    expect(lockOf()).toMatchObject({ reallocatedAt: 1000, withdrawEnabledAt: undefined, withdrawableAt: undefined });
    // A second write finds no locked deposit and changes nothing.
    await expect(markEpochLockedDepositReallocated('row-1', '78', 'https://allocator.saved')).resolves.toBe(false);
  });
});

describe('retryLockedDeposit', () => {
  it('registers the locked amount again with a fresh nonce and continues the bridge', async () => {
    await expect(retryLockedDeposit('row-1')).resolves.toBe('77');

    expect(mockGetEpochSdk).toHaveBeenCalledWith({
      chainId: 11155111,
      allocatorUrl: 'https://allocator.saved',
      account: SPONSOR
    });
    expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
    expect(mockGetCompactData).toHaveBeenCalledWith(
      expect.objectContaining({ apiBaseUrl: 'https://allocator.saved' }),
      expect.objectContaining({
        sponsorAddress: SPONSOR,
        isNative: false,
        intentData: { tokenIn: TOKEN, tokenInAmount: '1000000' }
      })
    );
    expect(mockWriteContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: 'register', args: [CLAIM, TYPEHASH], account: SPONSOR })
    );
    expect(mockWaitForReceipt).toHaveBeenCalledWith('0xregister', expect.objectContaining({ id: 11155111 }));
    expect(mockBuildRequest).toHaveBeenCalledWith(expect.anything(), { id: 42n }, 'task', '1000000');
    expect(rows.get('row-1')?.extraInputs).toMatchObject({ phase: 'delivering', intentNonce: '77' });
    expect(mockRegisterPending).toHaveBeenCalledWith(
      SPONSOR,
      '77',
      expect.objectContaining({ bridgeReceiveTxId: 'row-1', intentNonce: '77' })
    );
  });

  it('stops a forced withdrawal in progress before it registers again', async () => {
    seedRow({ withdrawEnabledAt: 3, withdrawableAt: 4 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 4n });

    await retryLockedDeposit('row-1');

    expect(sdk.disableForcedWithdrawal).toHaveBeenCalledWith('42');
    const [disabledAt] = sdk.disableForcedWithdrawal.mock.invocationCallOrder;
    const [registeredAt] = mockWriteContract.mock.invocationCallOrder;
    expect(disabledAt).toBeLessThan(registeredAt ?? 0);
  });

  it('refuses without the sponsor wallet, and for a restored row', async () => {
    mockConnection.mockResolvedValue({ isNative: true });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'walletDisconnected' });

    mockConnection.mockResolvedValue({ address: '0x00000000000000000000000000000000000000bb', isNative: true });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'wrongAccount' });

    mockConnection.mockResolvedValue({ address: SPONSOR, isNative: true });
    seedRow({}, { restoredFromBackup: true });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'notRecoverable' });
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('switches a web wallet to the deposit chain first', async () => {
    mockConnection
      .mockResolvedValueOnce({ address: SPONSOR, isNative: false, chainId: 1 })
      .mockResolvedValue({ address: SPONSOR, isNative: false, chainId: 11155111 });

    await retryLockedDeposit('row-1');

    expect(mockSwitchChain).toHaveBeenCalledWith(11155111);
  });

  it('refuses when the wallet account changes while it switches to the deposit chain', async () => {
    mockConnection
      .mockResolvedValueOnce({ address: SPONSOR, isNative: false, chainId: 1 })
      .mockResolvedValue({ address: '0x00000000000000000000000000000000000000bb', isNative: false, chainId: 11155111 });

    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'wrongAccount' });

    expect(mockSwitchChain).toHaveBeenCalledWith(11155111);
    expect(mockGetEpochSdk).not.toHaveBeenCalled();
    expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(rows.get('row-1')?.extraInputs.phase).toBe('failed');
  });

  it('binds the SDK to the sponsor, and refuses when the SDK finds another account connected', async () => {
    await retryLockedDeposit('row-1');
    expect(mockGetEpochSdk).toHaveBeenCalledWith(expect.objectContaining({ account: SPONSOR }));

    // The wallet account changed between the check and the SDK build: the SDK getter answers null.
    seedRow();
    mockGetEpochSdk.mockResolvedValueOnce(null);
    mockConnection
      .mockResolvedValueOnce({ address: SPONSOR, isNative: true })
      .mockResolvedValueOnce({ address: '0x00000000000000000000000000000000000000bb', isNative: true });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'wrongAccount' });

    // The wallet disconnected in that window.
    seedRow();
    mockGetEpochSdk.mockResolvedValueOnce(null);
    mockConnection
      .mockResolvedValueOnce({ address: SPONSOR, isNative: true })
      .mockResolvedValueOnce({ isNative: true });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'walletDisconnected' });
  });

  it('refuses when the lock no longer holds the deposit or the compact names another lock', async () => {
    lockBalance('10');
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });

    lockBalance('1000000');
    mockGetCompactData.mockResolvedValue({
      compactData: { id: 43n },
      witnessTypeString: 'task',
      claimHash: CLAIM,
      typehash: TYPEHASH
    });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'lockMismatch' });
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(rows.get('row-1')?.extraInputs.phase).toBe('failed');
  });

  it('leaves the row locked when the allocator refuses again', async () => {
    sdk.submitAllocation.mockRejectedValue(new Error('Nonce has already been used'));

    await expect(retryLockedDeposit('row-1')).rejects.toThrow('Nonce has already been used');

    expect(rows.get('row-1')?.extraInputs.phase).toBe('failed');
    expect(mockRegisterPending).not.toHaveBeenCalled();
  });
});

describe('withdrawal', () => {
  it('starts the forced withdrawal and records when it is due', async () => {
    sdk.getForcedWithdrawalStatus
      .mockResolvedValueOnce({ status: 'Disabled', enabledAt: 0n })
      .mockResolvedValueOnce({ status: 'Pending', enabledAt: 4900n });

    await expect(startLockedDepositWithdrawal('row-1')).resolves.toBe(4900);

    expect(sdk.initateDepositWithdrawal).toHaveBeenCalledWith('42');
    expect(lockOf()).toMatchObject({ withdrawEnabledAt: 1000, withdrawableAt: 4900 });
  });

  it('does not start a second withdrawal when one is already pending', async () => {
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 4900n });

    await startLockedDepositWithdrawal('row-1');

    expect(sdk.initateDepositWithdrawal).not.toHaveBeenCalled();
    expect(lockOf()?.withdrawableAt).toBe(4900);
  });

  it('refuses to withdraw before the withdrawal is due, and records the due time', async () => {
    seedRow({ withdrawEnabledAt: 900 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 4900n });

    await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'withdrawalNotDue' });

    expect(sdk.withdrawToken).not.toHaveBeenCalled();
    expect(lockOf()?.withdrawableAt).toBe(4900);
  });

  it('refuses to withdraw before the withdrawal starts', async () => {
    await expect(finishLockedDepositWithdrawal('row-1')).rejects.toBeInstanceOf(LockedDepositError);
    expect(sdk.withdrawToken).not.toHaveBeenCalled();
  });

  it('clears a recorded withdrawal that The Compact reports as off, so the row can start one again', async () => {
    seedRow({ withdrawEnabledAt: 900, withdrawableAt: 990 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Disabled', enabledAt: 0n });

    await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'withdrawalNotStarted' });

    expect(lockOf()?.withdrawEnabledAt).toBeUndefined();
    expect(lockOf()?.withdrawableAt).toBeUndefined();
    expect(sdk.withdrawToken).not.toHaveBeenCalled();
    expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
  });

  it('withdraws the whole lock balance to the sponsor once due, and records the amount sent', async () => {
    seedRow({ withdrawEnabledAt: 900, withdrawableAt: 990 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });
    // The lock holds more than this deposit: an earlier deposit of the same sponsor and token is in it too.
    lockBalance('2500000');

    await expect(finishLockedDepositWithdrawal('row-1')).resolves.toBe('0xwithdraw');

    expect(sdk.withdrawToken).toHaveBeenCalledWith('42', SPONSOR, '2500000');
    expect(lockOf()).toMatchObject({ withdrawTxHash: '0xwithdraw', withdrawnAmount: '2500000', withdrawnAt: 1000 });
    // A withdrawn deposit is no longer recoverable.
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'notRecoverable' });
  });

  it('withdraws less than the deposit when that is all the lock holds', async () => {
    seedRow({ withdrawEnabledAt: 900, withdrawableAt: 990 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });
    lockBalance('400000');

    await finishLockedDepositWithdrawal('row-1');

    expect(sdk.withdrawToken).toHaveBeenCalledWith('42', SPONSOR, '400000');
    expect(lockOf()?.withdrawnAmount).toBe('400000');
  });

  it('marks every locked row of the lock withdrawn, since the lock is empty after it', async () => {
    seedRow({ withdrawEnabledAt: 900 });
    const first = rows.get('row-1');
    if (first) {
      rows.set('row-2', {
        ...first,
        id: 'row-2',
        extraInputs: { ...first.extraInputs, epochLockedDeposit: { ...LOCK, withdrawEnabledAt: 900 } }
      });
    }
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });

    await finishLockedDepositWithdrawal('row-1');

    expect(rows.get('row-2')?.extraInputs.epochLockedDeposit).toMatchObject({ withdrawnAt: 1000 });
  });
});

describe('the lock balance decides before a withdrawal or a retry changes anything', () => {
  const RECORD_KEY = `epoch_forced_withdrawal_v1:11155111:42:${SPONSOR}`;
  const ACTIVE = [
    ['Pending', { status: 'Pending', enabledAt: 990n }],
    ['Enabled', { status: 'Enabled', enabledAt: 990n }]
  ] as const;
  const seedActiveWithdrawal = (): void => {
    seedRow({ withdrawEnabledAt: 900, withdrawableAt: 990 });
    storage.set(RECORD_KEY, { enabledAt: 900, withdrawableAt: 990 });
  };
  const expectNothingChanged = (): void => {
    expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
    expect(sdk.withdrawToken).not.toHaveBeenCalled();
    expect(mockGetCompactData).not.toHaveBeenCalled();
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(sdk.submitAllocation).not.toHaveBeenCalled();
    expect(lockOf()).toMatchObject({ withdrawEnabledAt: 900, withdrawableAt: 990 });
    expect(lockOf()?.emptiedAt).toBeUndefined();
    expect(lockOf()?.withdrawnAt).toBeUndefined();
    expect(rows.get('row-1')?.extraInputs.phase).toBe('failed');
    expect(storage.get(RECORD_KEY)).toEqual({ enabledAt: 900, withdrawableAt: 990 });
  };

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    seedActiveWithdrawal();
  });

  it('refuses a withdrawal with balanceUnreadable when the read fails, and changes nothing', async () => {
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });
    sdk.getDepositedBalances.mockRejectedValue(new Error('rpc down'));

    await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'balanceUnreadable' });

    expectNothingChanged();
  });

  it.each(ACTIVE)(
    'refuses a retry with balanceUnreadable, %s withdrawal, and changes nothing',
    async (_name, status) => {
      sdk.getForcedWithdrawalStatus.mockResolvedValue(status);
      sdk.getDepositedBalances.mockRejectedValue(new Error('rpc down'));

      await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'balanceUnreadable' });

      expectNothingChanged();
    }
  );

  it('keeps a withdrawal that is on when the balance is of another lock, for a withdrawal and for a retry', async () => {
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });
    sdk.getDepositedBalances.mockResolvedValue([
      { depositId: '43', symbol: '', balance: '0', decimals: 0, withdrawStatus: 'Enabled' }
    ]);

    await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });
    expectNothingChanged();
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });
    expectNothingChanged();
  });

  it.each(ACTIVE)(
    'keeps a %s withdrawal when the lock holds less than the deposit, and sends no disable',
    async (_name, status) => {
      sdk.getForcedWithdrawalStatus.mockResolvedValue(status);
      lockBalance('10');

      await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });

      expectNothingChanged();
    }
  );

  it('still stops the withdrawal before it registers when the balance covers the deposit', async () => {
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 990n });

    await expect(retryLockedDeposit('row-1')).resolves.toBe('77');

    const [disabledAt] = sdk.disableForcedWithdrawal.mock.invocationCallOrder;
    const [registeredAt] = mockWriteContract.mock.invocationCallOrder;
    expect(disabledAt).toBeLessThan(registeredAt ?? 0);
    expect(storage.get(RECORD_KEY)).toBeNull();
  });

  describe('an empty lock', () => {
    const addSecondRow = (): void => {
      const first = rows.get('row-1');
      if (first === undefined) return;
      rows.set('row-2', {
        ...first,
        id: 'row-2',
        extraInputs: { ...first.extraInputs, epochLockedDeposit: { ...LOCK, withdrawEnabledAt: 900 } }
      });
    };
    const emptied = (id: string) => rows.get(id)?.extraInputs.epochLockedDeposit;

    it('moves every locked row of the lock out of Deposit locked on a zero balance in a withdrawal', async () => {
      addSecondRow();
      sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });
      lockBalance('0');

      await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });

      for (const id of ['row-1', 'row-2']) {
        expect(emptied(id)).toMatchObject({ emptiedAt: 1000 });
        expect(emptied(id)?.withdrawnAt).toBeUndefined();
        expect(emptied(id)?.withdrawTxHash).toBeUndefined();
        expect(emptied(id)?.withdrawnAmount).toBeUndefined();
      }
      expect(storage.get(RECORD_KEY)).toBeNull();
      expect(sdk.withdrawToken).not.toHaveBeenCalled();
      // The row is no longer a locked deposit, so a second call is refused up front.
      await expect(finishLockedDepositWithdrawal('row-1')).rejects.toMatchObject({ reason: 'notRecoverable' });
    });

    it.each(ACTIVE)(
      'does the same for a retry with a %s withdrawal, with no disable and no register',
      async (_n, status) => {
        sdk.getForcedWithdrawalStatus.mockResolvedValue(status);
        lockBalance('0');

        await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'depositMissing' });

        expect(lockOf()).toMatchObject({ emptiedAt: 1000 });
        expect(lockOf()?.withdrawnAt).toBeUndefined();
        expect(storage.get(RECORD_KEY)).toBeNull();
        expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
        expect(mockWriteContract).not.toHaveBeenCalled();
        await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'notRecoverable' });
      }
    );
  });
});

describe('sponsorWalletRefusal', () => {
  it('names why the connected wallet cannot sign for the sponsor', () => {
    expect(sponsorWalletRefusal(undefined, SPONSOR)).toBe('walletDisconnected');
    expect(sponsorWalletRefusal(TOKEN, SPONSOR)).toBe('wrongAccount');
    expect(sponsorWalletRefusal(SPONSOR.toUpperCase().replace('0X', '0x'), SPONSOR)).toBeUndefined();
  });

  it('needs no connected wallet for a sponsor that is a relay address of this wallet', () => {
    mockFindRelaySource.mockReturnValueOnce({ accountPublicKey: 'miden-account', address: SPONSOR });
    expect(sponsorWalletRefusal(undefined, SPONSOR)).toBeUndefined();
    expect(mockIsRelayAccountAddress).toHaveBeenCalledWith(SPONSOR);
  });

  it('recognizes a wallet relay address even when the relay is off', () => {
    mockFindRelaySource.mockReturnValue(null);
    mockIsRelayAccountAddress.mockReturnValueOnce(true);
    expect(isRelaySponsor(SPONSOR)).toBe(true);
  });
});

describe('a relay sponsor', () => {
  afterEach(() => mockFindRelaySource.mockReturnValue(null));

  it('retries with no external wallet and no chain switch, and binds the SDK to the relay address', async () => {
    mockFindRelaySource.mockReturnValue({ accountPublicKey: 'miden-account', address: SPONSOR });
    // No external wallet is connected: only the source read can name the relay sponsor.
    mockConnection.mockResolvedValue({ address: undefined, isNative: false });
    mockSourceConnection.mockResolvedValue({ address: SPONSOR, chainId: 11155111, isNative: false, isRelay: true });

    await expect(retryLockedDeposit('row-1')).resolves.toBe('77');

    expect(mockSourceConnection).toHaveBeenCalledWith(SPONSOR, 11155111);
    expect(mockConnection).not.toHaveBeenCalled();
    expect(mockSwitchChain).not.toHaveBeenCalled();
    expect(mockGetEpochSdk).toHaveBeenCalledWith(expect.objectContaining({ chainId: 11155111, account: SPONSOR }));
  });

  it('still switches an external web wallet that is on another chain', async () => {
    mockConnection.mockResolvedValue({ address: SPONSOR, chainId: 1, isNative: false });
    await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'wrongChain' });
    expect(mockSwitchChain).toHaveBeenCalledWith(11155111);
  });

  describe('the recovery claim', () => {
    const REF = { sponsorAddress: SPONSOR, chainId: 11155111, lockId: '42' };
    const JOB: RelayJobRef = { chainId: 11155111, id: CLAIM, deadline: 1 };
    const DISABLED = { status: 'Disabled', enabledAt: 0n };
    const ENABLED = { status: 'Enabled', enabledAt: 990n };
    const claimHooks = { recovery: { lockId: 42n }, onSendError: expect.any(Function) };
    // Each entry point that sends from the sponsor, with the chain status that makes it send, and its first send.
    const entryPoints: [string, typeof ENABLED, jest.Mock, () => Promise<unknown>][] = [
      ['retryLockedDeposit', ENABLED, sdk.disableForcedWithdrawal, () => retryLockedDeposit('row-1')],
      [
        'startLockedDepositWithdrawal',
        DISABLED,
        sdk.initateDepositWithdrawal,
        () => startLockedDepositWithdrawal('row-1')
      ],
      ['finishLockedDepositWithdrawal', ENABLED, sdk.withdrawToken, () => finishLockedDepositWithdrawal('row-1')],
      ['startLockWithdrawal', DISABLED, sdk.initateDepositWithdrawal, () => startLockWithdrawal(REF)],
      ['finishLockWithdrawal', ENABLED, sdk.withdrawToken, () => finishLockWithdrawal(REF)],
      ['cancelLockWithdrawal', ENABLED, sdk.disableForcedWithdrawal, () => cancelLockWithdrawal(REF)]
    ];

    /** The hooks of the SDK that the recovery built last. */
    function sdkHooks(): RelaySendHooks {
      const hooks = mockGetEpochSdk.mock.lastCall?.[0].relayHooks;
      if (hooks === undefined) throw new Error('the SDK has no relay hooks');
      return hooks;
    }

    /** A send that the relay fails: the provider reports the typed error, and the SDK throws its text alone. */
    async function relayFails(error: Error): Promise<never> {
      sdkHooks().onSendError?.(error);
      throw new Error(error.message);
    }

    beforeEach(() => {
      mockFindRelaySource.mockReturnValue({ accountPublicKey: 'miden-account', address: SPONSOR });
      mockConnection.mockResolvedValue({ address: SPONSOR, chainId: 11155111, isNative: false, isRelay: true });
    });

    it.each(entryPoints)('%s sends with the claim of its lock', async (_name, status, send, run) => {
      sdk.getForcedWithdrawalStatus.mockResolvedValue(status);
      await run();

      expect(mockGetEpochSdk).toHaveBeenCalledWith(
        expect.objectContaining({ account: SPONSOR, relayHooks: claimHooks })
      );
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('goes with the register of a retry too', async () => {
      await expect(retryLockedDeposit('row-1')).resolves.toBe('77');

      expect(mockBuildWalletClient).toHaveBeenCalledWith(SPONSOR, { chainOverride: 11155111, relayHooks: claimHooks });
    });

    it.each(entryPoints)('%s gives an external wallet no relay hooks', async (_name, status, send, run) => {
      mockFindRelaySource.mockReturnValue(null);
      mockConnection.mockResolvedValue({ address: SPONSOR, isNative: true });
      sdk.getForcedWithdrawalStatus.mockResolvedValue(status);

      await run();

      expect(send).toHaveBeenCalledTimes(1);
      expect(mockGetEpochSdk.mock.lastCall?.[0]).not.toHaveProperty('relayHooks');
      for (const [, opts] of mockBuildWalletClient.mock.calls) expect(opts).toEqual({ chainOverride: 11155111 });
    });

    it.each(entryPoints)('%s throws the typed failure of its relay send', async (_name, status, send, run) => {
      const refusal = new RelayRefusedError('recovery-not-sponsored');
      sdk.getForcedWithdrawalStatus.mockResolvedValue(status);
      send.mockImplementationOnce(() => relayFails(refusal));

      const error = await run().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(LockedDepositError);
      expect(error).toMatchObject({ reason: 'relayNotSponsored' });
      expect(error instanceof Error ? error.cause : undefined).toBe(refusal);
    });

    const api = (code: RelayErrorCode, status = 400) => new RelayApiError(code, status, code);
    it.each<[LockedDepositErrorReason, string, Error]>([
      ['relayNotSponsored', 'a refused target', new RelayRefusedError('target-not-allowed')],
      ['relayNotSponsored', 'recovery_not_sponsored', api('recovery_not_sponsored')],
      ['relayNotSponsored', 'fee_too_low', api('fee_too_low')],
      ['relayNotSponsored', 'target_not_allowed', api('target_not_allowed')],
      ['relayNotSponsored', 'unsupported_chain', api('unsupported_chain')],
      ['relayNotSponsored', 'invalid_request', api('invalid_request')],
      ['relayLimited', 'rate_limited', api('rate_limited', 429)],
      ['relayPending', 'a job that is still pending', new RelayStillPendingError(JOB, CLAIM)],
      ['relayPending', 'an unknown outcome', new RelayUnknownOutcomeError(JOB)],
      ['relayPending', 'busy', api('busy', 409)],
      ['relayFailed', 'a reverted job', new RelayRevertedError(CLAIM, CLAIM)],
      ['relayFailed', 'an expired job', new RelayExpiredError(CLAIM, CLAIM)],
      ['relayFailed', 'a job that was not submitted', new RelayNotSubmittedError(JOB)],
      ['relayFailed', 'simulation_failed', api('simulation_failed', 409)],
      ['relayFailed', 'stale_request', api('stale_request', 409)],
      ['relayUnavailable', 'no answer', new RelayUnavailableError('network', 'down')],
      ['relayUnavailable', 'an answer that cannot be trusted', new RelayMismatchError('other')],
      ['relayUnavailable', 'relayer_unfunded', api('relayer_unfunded', 503)],
      ['relayUnavailable', 'rpc_unavailable', api('rpc_unavailable', 502)],
      ['relayUnavailable', 'service_unavailable', api('service_unavailable', 503)],
      ['relayUnavailable', 'a code that this build does not know', api('unknown_error', 418)],
      ['relayUnavailable', 'another refusal of the wallet', new RelayRefusedError('no-reviewed-fee')]
    ])('fails with %s for %s', async (reason, _name, cause) => {
      sdk.initateDepositWithdrawal.mockImplementationOnce(() => relayFails(cause));
      await expect(startLockWithdrawal(REF)).rejects.toMatchObject({ name: 'LockedDepositError', reason, cause });
    });

    it('fails with the typed relay error of the register of a retry', async () => {
      const cause = new RelayApiError('rate_limited', 429, 'limit', 3600);
      mockWriteContract.mockImplementationOnce(() => relayFails(cause));
      await expect(retryLockedDeposit('row-1')).rejects.toMatchObject({ reason: 'relayLimited', cause });
      expect(sdk.submitAllocation).not.toHaveBeenCalled();
      expect(rows.get('row-1')?.extraInputs.phase).toBe('failed');
    });

    it('passes on an error of the vault in a relay send as it is', async () => {
      const thrown = new Error('Wallet is locked');
      sdk.initateDepositWithdrawal.mockImplementationOnce(async () => {
        sdkHooks().onSendError?.(new Error('the vault is locked'));
        throw thrown;
      });
      await expect(startLockWithdrawal(REF)).rejects.toBe(thrown);
    });

    it.each<[string, (thrown: Error) => void]>([
      ['a compact read', thrown => mockGetCompactData.mockRejectedValueOnce(thrown)],
      ['the register, before its send', thrown => mockWriteContract.mockRejectedValueOnce(thrown)],
      ['the allocator', thrown => sdk.submitAllocation.mockRejectedValueOnce(thrown)]
    ])('never puts an earlier relay error in the place of a later error of %s', async (_name, fail) => {
      const thrown = new Error('Nonce has already been used');
      sdk.getForcedWithdrawalStatus.mockResolvedValue(ENABLED);
      // The disable reports a relay error and still succeeds (the SDK sent it a second time).
      sdk.disableForcedWithdrawal.mockImplementationOnce(async () => {
        sdkHooks().onSendError?.(new RelayApiError('busy', 409, 'busy'));
        return { success: true, transactionHash: '0xdisable' };
      });
      fail(thrown);

      await expect(retryLockedDeposit('row-1')).rejects.toBe(thrown);
    });

    it('refuses with relayUnavailable, and asks for no external wallet, when the relay does not serve the chain', async () => {
      // The source read falls back to the external wallet, which is not connected here.
      mockConnection.mockResolvedValue({ address: undefined, chainId: 1, isNative: false });
      await expect(startLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'relayUnavailable' });
      expect(mockSwitchChain).not.toHaveBeenCalled();
      expect(mockGetEpochSdk).not.toHaveBeenCalled();

      // The relay stops serving the chain between the source read and the SDK build.
      mockConnection.mockResolvedValue({ address: SPONSOR, chainId: 11155111, isNative: false, isRelay: true });
      mockGetEpochSdk.mockResolvedValueOnce(null);
      await expect(startLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'relayUnavailable' });

      // The relay flips off inside getEpochSdk after the source check passed.
      const notConfigured = new RelayUnavailableError('not_configured', 'relay: the service is not configured');
      mockGetEpochSdk.mockRejectedValueOnce(notConfigured);
      await expect(startLockWithdrawal(REF)).rejects.toMatchObject({
        name: 'LockedDepositError',
        reason: 'relayUnavailable',
        cause: notConfigured
      });
    });

    it('preserves relayHooks in registerCompactAgain if relay flips off during disableForcedWithdrawal', async () => {
      seedRow({ withdrawEnabledAt: 3, withdrawableAt: 4 });
      sdk.getForcedWithdrawalStatus.mockResolvedValue(ENABLED);
      sdk.disableForcedWithdrawal.mockImplementationOnce(async () => {
        mockFindRelaySource.mockReturnValue(null);
        mockIsRelayAccountAddress.mockReturnValue(false);
        return { success: true, transactionHash: '0xdisable' };
      });
      await expect(retryLockedDeposit('row-1')).resolves.toBe('77');
      expect(mockBuildWalletClient).toHaveBeenCalledWith(SPONSOR, {
        chainOverride: 11155111,
        relayHooks: claimHooks
      });
      mockIsRelayAccountAddress.mockImplementation(address => mockFindRelaySource(address) !== null);
    });
  });
});

describe('lock actions (Settings recovery page)', () => {
  // A lock with no history row: the Settings scan found it on chain. Its token is the low 160 bits of the id.
  const LOCK_ID = ((7n << 160n) | 0x2n).toString();
  const REF = { sponsorAddress: SPONSOR, chainId: 11155111, lockId: LOCK_ID };
  const storedRecord = () => storage.get(`epoch_forced_withdrawal_v1:11155111:${LOCK_ID}:${SPONSOR}`);

  beforeEach(() => {
    rows.clear();
    sdk.getDepositedBalances.mockResolvedValue([
      { depositId: LOCK_ID, symbol: '', balance: '3000000', decimals: 0, withdrawStatus: 'Enabled' }
    ]);
  });

  it('starts the forced withdrawal and keeps its time in the storage record when no row holds the lock', async () => {
    sdk.getForcedWithdrawalStatus
      .mockResolvedValueOnce({ status: 'Disabled', enabledAt: 0n })
      .mockResolvedValueOnce({ status: 'Pending', enabledAt: 4900n });

    await expect(startLockWithdrawal(REF)).resolves.toBe(4900);

    expect(sdk.initateDepositWithdrawal).toHaveBeenCalledWith(LOCK_ID);
    expect(mockGetEpochSdk).toHaveBeenCalledWith({
      chainId: 11155111,
      allocatorUrl: 'https://allocator.document',
      account: SPONSOR
    });
    expect(storedRecord()).toEqual({ enabledAt: 1000, withdrawableAt: 4900 });
  });

  it('writes the enable time on the matching history row instead of the storage record', async () => {
    seedRow({ lockId: LOCK_ID });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 4900n });

    await startLockWithdrawal(REF);

    expect(lockOf()).toMatchObject({ withdrawEnabledAt: 1000, withdrawableAt: 4900 });
    expect(storedRecord()).toBeUndefined();
  });

  it('withdraws the whole balance to the sponsor once due and clears the record', async () => {
    storage.set(`epoch_forced_withdrawal_v1:11155111:${LOCK_ID}:${SPONSOR}`, { enabledAt: 900 });
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Enabled', enabledAt: 990n });

    await expect(finishLockWithdrawal(REF)).resolves.toBe('0xwithdraw');

    expect(sdk.getDepositedBalances).toHaveBeenCalledWith(SPONSOR, [
      { address: '0x0000000000000000000000000000000000000002', symbol: '', decimals: 0 }
    ]);
    expect(sdk.withdrawToken).toHaveBeenCalledWith(LOCK_ID, SPONSOR, '3000000');
    expect(storedRecord()).toBeNull();
  });

  it('refuses to withdraw before the withdrawal is due', async () => {
    sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Pending', enabledAt: 4900n });

    await expect(finishLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'withdrawalNotDue' });
    expect(sdk.withdrawToken).not.toHaveBeenCalled();
  });

  describe('cancelLockWithdrawal reads the status before it writes', () => {
    const seedRecordedWithdrawal = () => {
      seedRow({ lockId: LOCK_ID, withdrawEnabledAt: 900, withdrawableAt: 4900 });
      storage.set(`epoch_forced_withdrawal_v1:11155111:${LOCK_ID}:${SPONSOR}`, { enabledAt: 900 });
    };

    it.each(['Pending', 'Enabled'] as const)(
      'sends one disable for status %s and clears the recorded times',
      async status => {
        seedRecordedWithdrawal();
        sdk.getForcedWithdrawalStatus.mockResolvedValue({ status, enabledAt: 4900n });

        await cancelLockWithdrawal(REF);

        expect(sdk.getForcedWithdrawalStatus).toHaveBeenCalledWith(SPONSOR, LOCK_ID);
        expect(sdk.disableForcedWithdrawal).toHaveBeenCalledTimes(1);
        expect(sdk.disableForcedWithdrawal).toHaveBeenCalledWith(LOCK_ID);
        expect(lockOf()).toMatchObject({ withdrawEnabledAt: undefined, withdrawableAt: undefined });
        expect(storedRecord()).toBeNull();
      }
    );

    it('sends no disable when the chain already shows Disabled, and clears the recorded times', async () => {
      seedRecordedWithdrawal();
      sdk.getForcedWithdrawalStatus.mockResolvedValue({ status: 'Disabled', enabledAt: 0n });

      await cancelLockWithdrawal(REF);

      expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
      expect(lockOf()).toMatchObject({ withdrawEnabledAt: undefined, withdrawableAt: undefined });
      expect(storedRecord()).toBeNull();
    });

    it('throws and sends nothing when the status cannot be read, and keeps the recorded times', async () => {
      seedRecordedWithdrawal();
      sdk.getForcedWithdrawalStatus.mockRejectedValue(new Error('rpc down'));

      await expect(cancelLockWithdrawal(REF)).rejects.toThrow('rpc down');

      expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
      expect(lockOf()).toMatchObject({ withdrawEnabledAt: 900, withdrawableAt: 4900 });
      expect(storedRecord()).toEqual({ enabledAt: 900 });
    });
  });

  it('refuses without the sponsor wallet, and for an address that is not one', async () => {
    mockConnection.mockResolvedValue({ address: TOKEN, isNative: true });
    await expect(startLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'wrongAccount' });
    mockConnection.mockResolvedValue({ isNative: true });
    await expect(cancelLockWithdrawal(REF)).rejects.toMatchObject({ reason: 'walletDisconnected' });
    await expect(finishLockWithdrawal({ ...REF, sponsorAddress: 'nope' })).rejects.toMatchObject({
      reason: 'notRecoverable'
    });
    expect(sdk.disableForcedWithdrawal).not.toHaveBeenCalled();
  });

  it('offers Retry bridge only for a locked row that still holds the refused intent', async () => {
    await expect(findRetryableLockedDeposit(REF)).resolves.toBeUndefined();

    seedRow({ lockId: LOCK_ID });
    await expect(findRetryableLockedDeposit(REF)).resolves.toBe('row-1');

    seedRow({ lockId: LOCK_ID, intentData: {} });
    await expect(findRetryableLockedDeposit(REF)).resolves.toBeUndefined();

    seedRow({ lockId: LOCK_ID }, { restoredFromBackup: true });
    await expect(findRetryableLockedDeposit(REF)).resolves.toBeUndefined();
  });

  it('picks the retryable row from rows that were already read', async () => {
    expect(retryableLockedDepositId(await lockedDepositsOnLock(REF))).toBeUndefined();

    seedRow({ lockId: LOCK_ID });
    expect(retryableLockedDepositId(await lockedDepositsOnLock(REF))).toBe('row-1');

    seedRow({ lockId: LOCK_ID, intentData: {} });
    expect(retryableLockedDepositId(await lockedDepositsOnLock(REF))).toBeUndefined();

    seedRow({ lockId: LOCK_ID }, { restoredFromBackup: true });
    expect(retryableLockedDepositId(await lockedDepositsOnLock(REF))).toBeUndefined();
  });
});

describe('submitWhenRegistered', () => {
  const REQUEST: CompactRequest = {
    chainId: '11155111',
    isRegisteredOnchain: true,
    sponsorSignature: '0x',
    witnessTypeString: 'task',
    compact: {
      arbiter: SPONSOR,
      sponsor: SPONSOR,
      nonce: '77',
      expires: '1',
      id: '42',
      lockTag: '0x00',
      token: TOKEN,
      amount: '1000000'
    }
  };

  it('retries while the allocator has not seen the registration yet', async () => {
    const submitAllocation = jest
      .fn()
      .mockRejectedValueOnce(new Error('Claim not found on-chain'))
      .mockResolvedValue({ nonce: '77' });

    await expect(submitWhenRegistered({ submitAllocation }, REQUEST, { delayMs: 0 })).resolves.toBe('77');
    expect(submitAllocation).toHaveBeenCalledTimes(2);
  });

  it('does not retry another refusal', async () => {
    const submitAllocation = jest.fn().mockRejectedValue(new Error('Nonce has already been used'));

    await expect(submitWhenRegistered({ submitAllocation }, REQUEST, { delayMs: 0 })).rejects.toThrow(
      'Nonce has already been used'
    );
    expect(submitAllocation).toHaveBeenCalledTimes(1);
  });
});

describe('readCompactData', () => {
  it('reads the compact, its hashes and its lock id', () => {
    expect(
      readCompactData({ compactData: { id: 42n }, witnessTypeString: 'w', claimHash: CLAIM, typehash: TYPEHASH })
    ).toMatchObject({ lockId: '42', claimHash: CLAIM, typehash: TYPEHASH, witnessTypeString: 'w' });
  });

  it('refuses a result without hashes or an id', () => {
    expect(readCompactData(undefined)).toBeUndefined();
    expect(
      readCompactData({ compactData: { id: 42n }, witnessTypeString: 'w', claimHash: 'x', typehash: TYPEHASH })
    ).toBeUndefined();
    expect(
      readCompactData({ compactData: {}, witnessTypeString: 'w', claimHash: CLAIM, typehash: TYPEHASH })
    ).toBeUndefined();
  });
});
