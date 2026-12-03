import { readCircleWithdrawalStatus, readUsdcxWithdrawal } from './withdrawal-status-api';

jest.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mockPlatform
  },
  registerPlugin: () => ({ get: (...args: unknown[]) => mockGet(...args) })
}));

const mockGet = jest.fn();
const mockFetch = jest.fn();
const noteId = `0x${'01'.repeat(32)}`;
const payoutHash = `0x${'02'.repeat(32)}`;
const withdrawalId = '00000000-0000-0000-0000-000000000001';
const originalFetch = globalThis.fetch;
let mockPlatform: string;

beforeEach(() => {
  mockPlatform = 'ios';
  mockGet.mockReset();
  mockFetch.mockReset().mockRejectedValue(new TypeError('WebView access rejected'));
  globalThis.fetch = mockFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

it('reads the withdrawal mapping from native iOS after WebView access is denied', async () => {
  mockGet.mockResolvedValue({ status: 200, data: JSON.stringify({ withdrawal_id: withdrawalId, revision: 1 }) });

  await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toEqual({ id: withdrawalId, revision: 1 });
  expect(mockGet).toHaveBeenCalledWith({ network: 'testnet', kind: 'mapping', id: noteId });
  expect(mockFetch).not.toHaveBeenCalled();
});

it('reads the bound Circle payout from native iOS after WebView access is denied', async () => {
  mockGet.mockResolvedValue({
    status: 200,
    data: JSON.stringify({ withdrawalId, burnTxId: noteId, status: 'finalized', transactionHash: payoutHash })
  });

  await expect(readCircleWithdrawalStatus('testnet', noteId, withdrawalId)).resolves.toEqual({
    status: 'finalized',
    transactionHash: payoutHash
  });
  expect(mockGet).toHaveBeenCalledWith({ network: 'testnet', kind: 'status', id: withdrawalId });
  expect(mockFetch).not.toHaveBeenCalled();
});

it('treats a native iOS mapping 404 as pending', async () => {
  mockGet.mockResolvedValue({ status: 404, data: '' });

  await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toBeUndefined();
  expect(mockFetch).not.toHaveBeenCalled();
});

it('keeps browser withdrawal reads on fetch with cache and redirect protections', async () => {
  mockPlatform = 'web';
  mockFetch.mockResolvedValue({
    ok: true,
    text: async () => JSON.stringify({ withdrawal_id: withdrawalId, revision: 2 })
  });

  await expect(readUsdcxWithdrawal('mainnet', noteId)).resolves.toEqual({ id: withdrawalId, revision: 2 });
  expect(mockFetch).toHaveBeenCalledWith(
    `https://usdcx.mainnet.miden.io/withdrawals/${noteId}.json`,
    expect.objectContaining({ cache: 'no-store', redirect: 'error' })
  );
  expect(mockGet).not.toHaveBeenCalled();
});

it('refuses native redirects and oversized JSON without falling back to fetch', async () => {
  mockGet
    .mockResolvedValueOnce({ status: 302, data: '' })
    .mockResolvedValueOnce({ status: 200, data: ' '.repeat(256 * 1024) + '{}' });

  await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('HTTP 302');
  await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('Circle status unavailable');
  expect(mockFetch).not.toHaveBeenCalled();
});

it('bounds a native bridge call that does not settle', async () => {
  jest.useFakeTimers();
  try {
    mockGet.mockReturnValue(new Promise(() => undefined));
    await Promise.all([
      expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('Circle status unavailable'),
      jest.advanceTimersByTimeAsync(10_000)
    ]);
  } finally {
    jest.useRealTimers();
  }
});

it('rejects invalid lookup paths and ignores a payout bound to a different burn', async () => {
  await expect(readUsdcxWithdrawal('testnet', '../bad')).resolves.toBeUndefined();
  await expect(readCircleWithdrawalStatus('testnet', noteId, '../bad')).resolves.toBeUndefined();
  expect(mockGet).not.toHaveBeenCalled();

  mockGet.mockResolvedValue({
    status: 200,
    data: JSON.stringify({ withdrawalId, burnTxId: payoutHash, status: 'finalized', transactionHash: payoutHash })
  });
  await expect(readCircleWithdrawalStatus('testnet', noteId, withdrawalId)).resolves.toBeUndefined();
});
