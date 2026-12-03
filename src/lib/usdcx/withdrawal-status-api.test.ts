import { readCircleWithdrawalStatus, readUsdcxWithdrawal } from './withdrawal-status-api';

jest.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => 'ios',
    isNativePlatform: () => true
  },
  registerPlugin: () => ({ get: (...args: unknown[]) => mockGet(...args) })
}));

const mockGet = jest.fn();
const mockFetch = jest.fn();
const noteId = `0x${'01'.repeat(32)}`;
const payoutHash = `0x${'02'.repeat(32)}`;
const withdrawalId = '00000000-0000-0000-0000-000000000001';
const originalFetch = globalThis.fetch;

beforeEach(() => {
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
