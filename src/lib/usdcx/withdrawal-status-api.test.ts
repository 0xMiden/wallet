import { readCircleWithdrawalStatus, readUsdcxWithdrawal } from './withdrawal-status-api';

jest.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mockPlatform
  },
  CapacitorHttp: { request: (...args: unknown[]) => mockHttpRequest(...args) },
  registerPlugin: () => ({ get: (...args: unknown[]) => mockGet(...args) })
}));

const mockGet = jest.fn();
const mockHttpRequest = jest.fn();
const mockFetch = jest.fn();
const noteId = `0x${'01'.repeat(32)}`;
const payoutHash = `0x${'02'.repeat(32)}`;
const withdrawalId = '00000000-0000-0000-0000-000000000001';
const originalFetch = globalThis.fetch;
let mockPlatform: string;

beforeEach(() => {
  mockPlatform = 'ios';
  mockGet.mockReset();
  mockHttpRequest.mockReset();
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

describe('on Android', () => {
  const mappingUrl = `https://usdcx.testnet.miden.io/withdrawals/${noteId}.json`;

  beforeEach(() => {
    mockPlatform = 'android';
  });

  it('reads the withdrawal mapping through native HTTP, which parses a JSON body into an object', async () => {
    mockHttpRequest.mockResolvedValue({ status: 200, data: { withdrawal_id: withdrawalId, revision: 3 } });

    await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toEqual({ id: withdrawalId, revision: 3 });
    expect(mockHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: mappingUrl,
        method: 'GET',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache, no-store' },
        responseType: 'text',
        disableRedirects: true,
        connectTimeout: 10_000,
        readTimeout: 10_000
      })
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads a native text body', async () => {
    mockHttpRequest.mockResolvedValue({ status: 200, data: JSON.stringify({ withdrawal_id: null, revision: 0 }) });

    await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toEqual({ id: null, revision: 0 });
  });

  it('skips stringifying non-2xx native bodies while keeping 404 pending and refusing redirects and errors', async () => {
    const toJSON = jest.fn(() => ({ error: true }));
    mockHttpRequest
      .mockResolvedValueOnce({ status: 404, data: { toJSON } })
      .mockResolvedValueOnce({ status: 302, data: { toJSON } })
      .mockResolvedValueOnce({ status: 500, data: { toJSON } });

    await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toBeUndefined();
    await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('HTTP 302');
    await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('HTTP 500');
    expect(toJSON).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns undefined for JSON null and rejects an undefined 200 body', async () => {
    mockHttpRequest.mockResolvedValueOnce({ status: 200, data: null }).mockResolvedValueOnce({
      status: 200,
      data: undefined
    });

    await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toBeUndefined();
    await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('Circle status unavailable');
  });

  it('rejects an oversized parsed JSON object without falling back to fetch', async () => {
    mockHttpRequest.mockResolvedValueOnce({ status: 200, data: { pad: 'a'.repeat(256 * 1024) } });

    await expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('Circle status unavailable');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('coalesces unsettled native requests per URL and clears entries after settlement', async () => {
    const createDeferred = () => {
      let settled = false;
      let resolve!: (value: { status: number; data: unknown }) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<{ status: number; data: unknown }>((res, rej) => {
        resolve = value => {
          settled = true;
          res(value);
        };
        reject = reason => {
          settled = true;
          rej(reason);
        };
      });
      return {
        promise,
        resolve,
        reject,
        settleIfPending: () => {
          if (!settled) resolve({ status: 404, data: {} });
        }
      };
    };

    jest.useFakeTimers();
    const secondNoteId = `0x${'03'.repeat(32)}`;
    const okResponse = { status: 200, data: { withdrawal_id: withdrawalId, revision: 3 } };
    const d1 = createDeferred();
    const d2 = createDeferred();
    try {
      mockHttpRequest.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise).mockResolvedValue(okResponse);

      await Promise.all([
        expect(readUsdcxWithdrawal('testnet', noteId)).rejects.toThrow('Circle status unavailable'),
        jest.advanceTimersByTimeAsync(10_000)
      ]);

      const repeatFirst = readUsdcxWithdrawal('testnet', noteId);
      expect(mockHttpRequest).toHaveBeenCalledTimes(1);

      const second = readUsdcxWithdrawal('testnet', secondNoteId);
      const secondError = second.then(
        () => undefined,
        (error: unknown) => error
      );
      expect(mockHttpRequest).toHaveBeenCalledTimes(2);

      d1.resolve(okResponse);
      await expect(repeatFirst).resolves.toEqual({ id: withdrawalId, revision: 3 });

      d2.reject(new Error('network reset'));
      await expect(secondError).resolves.toMatchObject({
        name: 'CircleStatusUnavailableError',
        message: 'Circle status unavailable'
      });
      await Promise.resolve();

      await expect(readUsdcxWithdrawal('testnet', noteId)).resolves.toEqual({ id: withdrawalId, revision: 3 });
      await expect(readUsdcxWithdrawal('testnet', secondNoteId)).resolves.toEqual({ id: withdrawalId, revision: 3 });
      expect(mockHttpRequest).toHaveBeenCalledTimes(4);
    } finally {
      d1.settleIfPending();
      d2.settleIfPending();
      jest.useRealTimers();
    }
  });

  it('keeps the Circle payout read on fetch, which Circle answers with CORS', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ withdrawalId, burnTxId: noteId, status: 'confirmed' })
    });

    await expect(readCircleWithdrawalStatus('testnet', noteId, withdrawalId)).resolves.toEqual({
      status: 'confirmed',
      transactionHash: undefined
    });
    expect(mockFetch).toHaveBeenCalledWith(
      `https://xreserve-api-testnet.circle.com/v1/withdrawal/${withdrawalId}`,
      expect.objectContaining({ redirect: 'error' })
    );
    expect(mockHttpRequest).not.toHaveBeenCalled();
  });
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
