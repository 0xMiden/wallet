import {
  assertWalletStorageAvailable,
  beginStartupProbe,
  checkStorage,
  getWalletStorageFailure,
  isStorageStalled,
  isStorageStalledError,
  isStorageStalledNow,
  markWalletStorageUnavailable,
  markWalletStorageUnavailableIfUnset,
  observeWalletStorageError,
  probeStorage,
  resetStorageHealthForTests,
  STORAGE_PROBE_DEADLINE_MS,
  STORAGE_RECHECK_INTERVAL_MS,
  STORAGE_STALL_KEY,
  StorageStalledError,
  WALLET_STORAGE_FAILURE_KEY,
  WalletStorageUnavailableError
} from './storage-health';

let storedValues: Record<string, unknown> = {};
const mockPutToStorage = jest.fn(async (key: string, value: unknown) => {
  storedValues[key] = value;
});
const storageTurnQueues = new Map<string, Promise<unknown>>();
const mockInStorageTurn = jest.fn(async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const prev = storageTurnQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  storageTurnQueues.set(key, next);
  try {
    return await next;
  } finally {
    if (storageTurnQueues.get(key) === next) storageTurnQueues.delete(key);
  }
});
jest.mock('lib/miden/front/storage', () => ({
  putToStorage: (key: string, value: unknown) => mockPutToStorage(key, value),
  inStorageTurn: <T>(key: string, fn: () => Promise<T>) => mockInStorageTurn(key, fn)
}));

const mockStorageGet = jest.fn(async (keys: string[]): Promise<Record<string, unknown>> => {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in storedValues) result[key] = storedValues[key];
  }
  return result;
});
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({ get: (keys: string[]) => mockStorageGet(keys) })
}));

const mockReportWalletStorageUnavailable = jest.fn();
jest.mock('lib/telemetry/storage-recovery-diagnostics', () => ({
  reportWalletStorageUnavailable: (...args: unknown[]) => mockReportWalletStorageUnavailable(...args)
}));

type FakeRequest = {
  onsuccess?: () => void;
  onerror?: () => void;
  onblocked?: () => void;
  result: { close: jest.Mock };
};

let requests: FakeRequest[];
let answer: 'never' | 'success' | 'error';

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation();
  storedValues = {};
  mockPutToStorage.mockClear();
  mockInStorageTurn.mockClear();
  mockStorageGet.mockReset().mockImplementation(async (keys: string[]) => {
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      if (key in storedValues) result[key] = storedValues[key];
    }
    return result;
  });
  storageTurnQueues.clear();
  resetStorageHealthForTests();
  requests = [];
  answer = 'never';
  (globalThis as any).indexedDB = {
    open: jest.fn(() => {
      const req: FakeRequest = { result: { close: jest.fn() } };
      requests.push(req);
      if (answer !== 'never') {
        void Promise.resolve().then(() => (answer === 'success' ? req.onsuccess?.() : req.onerror?.()));
      }
      return req;
    })
  };
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete (globalThis as any).indexedDB;
});

describe('probeStorage', () => {
  it('reports stalled when the open never answers within the deadline', async () => {
    const probe = probeStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await expect(probe).resolves.toBe('stalled');
  });

  it('reports ok on success and closes the probe connection', async () => {
    answer = 'success';
    await expect(probeStorage()).resolves.toBe('ok');
    expect(requests[0]!.result.close).toHaveBeenCalled();
  });

  it('counts an error answer as alive: only silence is a stall', async () => {
    answer = 'error';
    await expect(probeStorage()).resolves.toBe('ok');
  });

  it('treats an unavailable indexedDB global as not stalled', async () => {
    (globalThis as any).indexedDB = {
      open: () => {
        throw new Error('SecurityError');
      }
    };
    await expect(probeStorage()).resolves.toBe('ok');
  });
});

describe('stall flag', () => {
  it('a silent probe sets the flag and mirrors it once; a later answer clears and mirrors it', async () => {
    const check = checkStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await expect(check).resolves.toBe(true);
    expect(isStorageStalled()).toBe(true);
    expect(mockPutToStorage).toHaveBeenCalledWith(STORAGE_STALL_KEY, true);

    answer = 'success';
    requests[0]!.onsuccess?.();
    await jest.advanceTimersByTimeAsync(STORAGE_RECHECK_INTERVAL_MS);
    await expect(isStorageStalledNow()).resolves.toBe(false);
    expect(mockPutToStorage).toHaveBeenLastCalledWith(STORAGE_STALL_KEY, false);
    expect(mockPutToStorage).toHaveBeenCalledTimes(2);
  });

  it('writes the first healthy result so a mirror left by a previous worker is replaced', async () => {
    answer = 'success';
    await checkStorage();
    expect(mockPutToStorage).toHaveBeenCalledWith(STORAGE_STALL_KEY, false);
  });

  it('while stalled, gates answer from the flag and probe at most once per recheck interval', async () => {
    const check = checkStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await check;
    const opens = (globalThis as any).indexedDB.open.mock.calls.length;

    await expect(isStorageStalledNow()).resolves.toBe(true);
    await expect(isStorageStalledNow()).resolves.toBe(true);
    expect((globalThis as any).indexedDB.open).toHaveBeenCalledTimes(opens);

    await jest.advanceTimersByTimeAsync(STORAGE_RECHECK_INTERVAL_MS);
    const again = isStorageStalledNow();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await expect(again).resolves.toBe(true);
    // The recheck reuses the pending open instead of starting another.
    expect((globalThis as any).indexedDB.open).toHaveBeenCalledTimes(opens);
  });

  it('closes the connection when a pending open finally succeeds, and the next probe opens afresh', async () => {
    const check = checkStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await check;
    requests[0]!.onsuccess?.();
    await jest.advanceTimersByTimeAsync(0);
    expect(requests[0]!.result.close).toHaveBeenCalled();

    answer = 'success';
    await jest.advanceTimersByTimeAsync(STORAGE_RECHECK_INTERVAL_MS);
    await expect(isStorageStalledNow()).resolves.toBe(false);
    expect(requests).toHaveLength(2);
  });

  it('retries a failed clear of a persisted stall on the next call', async () => {
    const check = checkStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await check;
    expect(mockPutToStorage).toHaveBeenCalledTimes(1);

    answer = 'success';
    requests[0]!.onsuccess?.();
    mockPutToStorage.mockRejectedValueOnce(new Error('quota'));
    await jest.advanceTimersByTimeAsync(STORAGE_RECHECK_INTERVAL_MS);
    await expect(isStorageStalledNow()).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockPutToStorage).toHaveBeenCalledTimes(2);

    await expect(isStorageStalledNow()).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockPutToStorage).toHaveBeenCalledTimes(3);
    expect(mockPutToStorage).toHaveBeenLastCalledWith(STORAGE_STALL_KEY, false);
    await expect(isStorageStalledNow()).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockPutToStorage).toHaveBeenCalledTimes(3);
  });

  it('every gate waits for the startup probe, which writes the mirror', async () => {
    beginStartupProbe();
    const gate = isStorageStalledNow();
    let settled = false;
    void gate.then(() => (settled = true));
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(gate).resolves.toBe(true);
    expect(mockPutToStorage).toHaveBeenCalledWith(STORAGE_STALL_KEY, true);
  });

  it('is free while healthy: no probe', async () => {
    await expect(isStorageStalledNow()).resolves.toBe(false);
    expect((globalThis as any).indexedDB.open).not.toHaveBeenCalled();
  });

  it('shares one probe between concurrent checks', async () => {
    const a = checkStorage();
    const b = checkStorage();
    await jest.advanceTimersByTimeAsync(STORAGE_PROBE_DEADLINE_MS);
    await Promise.all([a, b]);
    expect((globalThis as any).indexedDB.open).toHaveBeenCalledTimes(1);
  });
});

describe('StorageStalledError', () => {
  it('is recognised by class and by name', () => {
    expect(isStorageStalledError(new StorageStalledError())).toBe(true);
    expect(isStorageStalledError(Object.assign(new Error('x'), { name: 'StorageStalledError' }))).toBe(true);
    expect(isStorageStalledError(new Error('Sync timeout'))).toBe(false);
  });
});

describe('observeWalletStorageError', () => {
  beforeEach(() => {
    mockReportWalletStorageUnavailable.mockClear();
  });

  it('deduplicates when a raw DOMException is observed before a matching wrapper', async () => {
    const raw = new DOMException('Quota exceeded', 'QuotaExceededError');
    const wrapped = Object.assign(new Error('Dexie wrapper'), { name: 'QuotaExceededError', inner: raw });

    expect(
      observeWalletStorageError(raw, 'dexie_storage_error', {
        site: 'dexie_middleware',
        storageOwner: 'wallet_transactions',
        storageOperation: 'query'
      })
    ).toBe(true);
    const firstFailure = await getWalletStorageFailure();

    expect(observeWalletStorageError(wrapped, 'unknown')).toBe(true);
    await jest.advanceTimersByTimeAsync(0);

    expect(await getWalletStorageFailure()).toBe(firstFailure);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledTimes(1);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('dexie_storage_error', {
      site: 'dexie_middleware',
      storageOwner: 'wallet_transactions',
      storageOperation: 'query',
      kind: 'quota'
    });
  });

  it('deduplicates when a matching wrapper is observed before its inner DOMException', async () => {
    const raw = new DOMException('backing store I/O error', 'UnknownError');
    const wrapped = Object.assign(new Error('Dexie wrapper'), { name: 'UnknownError', inner: raw });

    expect(
      observeWalletStorageError(wrapped, 'dexie_storage_error', {
        site: 'dexie_generation',
        storageOwner: 'wallet_database',
        storageOperation: 'transaction'
      })
    ).toBe(true);
    const firstFailure = await getWalletStorageFailure();

    expect(observeWalletStorageError(raw, 'dexie_storage_error', { site: 'dexie_middleware' })).toBe(true);
    await jest.advanceTimersByTimeAsync(0);

    expect(await getWalletStorageFailure()).toBe(firstFailure);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledTimes(1);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('dexie_storage_error', {
      site: 'dexie_generation',
      storageOwner: 'wallet_database',
      storageOperation: 'transaction',
      kind: 'io'
    });
  });

  it('breaks cleanly on cyclic error causes without matching', () => {
    const cyclic: { name: string; cause?: unknown } = { name: 'TypeError' };
    cyclic.cause = cyclic;
    expect(observeWalletStorageError(cyclic, 'unknown')).toBe(false);
    expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  });
});

describe('markWalletStorageUnavailableIfUnset', () => {
  beforeEach(() => {
    jest.useRealTimers();
    mockReportWalletStorageUnavailable.mockClear();
  });

  it('marks storage unavailable and persists when no failure exists', async () => {
    const result = await markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce');

    expect(result).toBe('marked');
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledTimes(1);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('balance_snapshot_missing_nonce');
    const written = mockPutToStorage.mock.calls.find(call => call[0] === WALLET_STORAGE_FAILURE_KEY)?.[1];
    expect(typeof written).toBe('string');
    expect((written as string).length).toBeGreaterThan(0);
  });

  it('preserves an existing persisted string failure without writing or reporting telemetry', async () => {
    mockStorageGet.mockResolvedValueOnce({ [WALLET_STORAGE_FAILURE_KEY]: 'existing-failure-id' });

    const result = await markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce');

    expect(result).toBe('existing');
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  });

  it('preserves a concurrent primary failure set while reading storage', async () => {
    let primaryMark!: Promise<void>;
    mockStorageGet.mockImplementationOnce(async () => {
      primaryMark = markWalletStorageUnavailable('journal_write_failed');
      return {};
    });

    const result = await markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce');
    await primaryMark;

    expect(result).toBe('existing');
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledTimes(1);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledWith('journal_write_failed');
  });

  it('serializes concurrent conditional calls so only the first marks and writes', async () => {
    const [first, second] = await Promise.all([
      markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce'),
      markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce')
    ]);

    expect([first, second].sort()).toEqual(['existing', 'marked']);
    expect(mockPutToStorage).toHaveBeenCalledTimes(1);
    expect(mockReportWalletStorageUnavailable).toHaveBeenCalledTimes(1);
  });

  it('returns unreadable for a corrupt or empty marker and for read errors without overwriting', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockStorageGet.mockResolvedValueOnce({ [WALLET_STORAGE_FAILURE_KEY]: 42 });
      await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce')).resolves.toBe('unreadable');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('corrupt-marker (number)'));

      mockStorageGet.mockResolvedValueOnce({ [WALLET_STORAGE_FAILURE_KEY]: '' });
      await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce')).resolves.toBe('unreadable');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('corrupt-marker (string)'));

      mockStorageGet.mockResolvedValueOnce({ [WALLET_STORAGE_FAILURE_KEY]: '' });
      await expect(getWalletStorageFailure()).rejects.toBeInstanceOf(WalletStorageUnavailableError);

      mockStorageGet.mockResolvedValueOnce({ [WALLET_STORAGE_FAILURE_KEY]: '' });
      await expect(assertWalletStorageAvailable()).rejects.toBeInstanceOf(WalletStorageUnavailableError);

      mockStorageGet.mockRejectedValueOnce(new Error('storage read failed'));
      await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce')).resolves.toBe('unreadable');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stage: read'));

      expect(mockPutToStorage).not.toHaveBeenCalled();
      expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('returns aborted when shouldProceed turns false before or after reading storage', async () => {
    await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce', () => false)).resolves.toBe(
      'aborted'
    );
    expect(mockStorageGet).not.toHaveBeenCalled();

    let proceed = true;
    mockStorageGet.mockImplementationOnce(async () => {
      proceed = false;
      return {};
    });
    await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce', () => proceed)).resolves.toBe(
      'aborted'
    );
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  });

  it('propagates shouldProceed throws instead of returning unreadable', async () => {
    let calls = 0;
    const boom = new Error('wasm trap');
    const shouldProceed = () => {
      calls += 1;
      if (calls === 2) throw boom;
      return true;
    };

    await expect(markWalletStorageUnavailableIfUnset('balance_snapshot_missing_nonce', shouldProceed)).rejects.toBe(
      boom
    );
    expect(mockPutToStorage).not.toHaveBeenCalled();
    expect(mockReportWalletStorageUnavailable).not.toHaveBeenCalled();
  });
});
