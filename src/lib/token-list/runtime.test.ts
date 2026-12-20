import {
  _resetTokenListForTest,
  ensureTokenPriceAssets,
  loadTokenLogos,
  loadTokenPriceAssets,
  loadVerifiedFaucetIds,
  onTokenListUpdated,
  peekDeclaredBasketFaucetIds,
  peekTokenBaskets,
  peekTokenDecimals,
  peekTokenPriceAllowlistSnapshot,
  peekTokenPriceAssets
} from './runtime';

const doc = (ids: string[], network = 'testnet') => ({
  name: 'list',
  timestamp: '2026-09-28T00:00:00.000Z',
  version: { major: 1, minor: 0, patch: 0 },
  tokens: ids.map(faucetId => ({ network, faucetId, symbol: 'T', name: 'T', decimals: 8 }))
});

const memoryStorage = (initial: Record<string, unknown> = {}) => {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: jest.fn(async (keys: string[]) => Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]]))),
    set: jest.fn(async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    }),
    remove: jest.fn(async (keys: string[]) => keys.forEach(k => delete data[k]))
  };
};

const response = (
  body: unknown,
  { ok = true, status = ok ? 200 : 404, length }: { ok?: boolean; status?: number; length?: number } = {}
) => ({
  ok,
  status,
  headers: {
    get: (name: string) => (name === 'content-length' && length !== undefined ? String(length) : null)
  },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
});

const NOW = 1_800_000_000_000;
const KEY = 'token_list_cache_v2:testnet';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

let storage: ReturnType<typeof memoryStorage>;
let fetchMock: jest.Mock;
let warn: jest.SpyInstance;
const setup = () => {
  storage = memoryStorage();
  fetchMock = jest.fn();
  _resetTokenListForTest({ storage, fetch: fetchMock, now: () => NOW });
};
beforeEach(() => {
  setup();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  jest.useRealTimers();
});

it('returns the cache and checks once per launch with HTTP cache revalidation', async () => {
  storage.data[KEY] = { fetchedAt: NOW, body: doc(['old']) };
  fetchMock.mockResolvedValue(response(doc(['new'])));
  const listener = jest.fn();
  onTokenListUpdated(listener);
  await expect(loadVerifiedFaucetIds('testnet')).resolves.toEqual(new Set(['old']));
  await flush();
  expect(fetchMock).toHaveBeenCalledWith(
    'https://raw.githubusercontent.com/0xMiden/token-list/main/testnet.json',
    expect.objectContaining({ cache: 'no-cache' })
  );
  expect(listener).toHaveBeenCalledWith('testnet');
  await expect(loadVerifiedFaucetIds('testnet')).resolves.toEqual(new Set(['new']));
  await Promise.all([loadTokenPriceAssets('testnet'), loadTokenLogos('testnet')]);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  _resetTokenListForTest({ storage, fetch: fetchMock, now: () => NOW + 1 });
  await expect(loadVerifiedFaucetIds('testnet')).resolves.toEqual(new Set(['new']));
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('shares one attempt across concurrent consumers', async () => {
  fetchMock.mockResolvedValue(response(doc(['a'])));
  await Promise.all([loadVerifiedFaucetIds('testnet'), loadTokenPriceAssets('testnet'), loadTokenLogos('testnet')]);
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([
  ['a failed request', response(doc(['new']), { ok: false })],
  ['invalid JSON', response('{')],
  ['an invalid document', response({ name: 'invalid' })],
  ['a declared large body', response(doc(['new']), { length: 300 * 1024 })],
  ['a large body', response(' '.repeat(300 * 1024))]
])('keeps persistent data after %s and makes no further attempt', async (_label, bad) => {
  const entry = { fetchedAt: NOW, body: doc(['old']) };
  storage.data[KEY] = entry;
  fetchMock.mockResolvedValue(bad);
  await loadVerifiedFaucetIds('testnet');
  await flush();
  await expect(loadTokenPriceAssets('testnet')).resolves.toEqual(new Map([['old', 'T']]));
  expect(storage.data[KEY]).toEqual(entry);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('uses the bundled full symbols offline and isolates networks', async () => {
  fetchMock.mockRejectedValue(new TypeError('offline'));
  expect(peekTokenPriceAssets('testnet')).toBeUndefined();
  const assets = await loadTokenPriceAssets('testnet');
  expect(assets?.get('mtst1arcf9xpxfrc7wygpv744ytgr6cw2df6h')).toBe('IETH');
  expect(peekTokenPriceAssets('testnet')).toEqual(assets);
  await expect(loadTokenPriceAssets('devnet')).resolves.toBeNull();
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await loadTokenPriceAssets('devnet');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('does not read or fetch a list for localnet', async () => {
  await expect(loadTokenPriceAssets('localnet')).resolves.toBeNull();
  await expect(loadVerifiedFaucetIds('localnet')).resolves.toBeNull();
  await expect(loadTokenLogos('localnet')).resolves.toBeNull();
  expect(peekTokenPriceAssets('localnet')).toBeNull();
  expect(storage.get).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('stops the request after 10 seconds without a second attempt', async () => {
  jest.useFakeTimers();
  fetchMock.mockImplementation(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      })
  );
  await loadTokenPriceAssets('testnet');
  await jest.advanceTimersByTimeAsync(10_000);
  await loadTokenPriceAssets('testnet');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('testnet'),
    expect.objectContaining({ name: 'TimeoutError' })
  );
  expect(jest.getTimerCount()).toBe(0);
});

it('uses a valid legacy cache until a new list is stored', async () => {
  const key = 'token_list_cache_v1:testnet';
  storage.data[key] = { fetchedAt: NOW, body: doc(['old']) };
  fetchMock.mockResolvedValue(response(doc(['new'])));
  await expect(loadTokenPriceAssets('testnet')).resolves.toEqual(new Map([['old', 'T']]));
  await flush();
  expect(storage.data[key]).toBeUndefined();
  await expect(loadTokenPriceAssets('testnet')).resolves.toEqual(new Map([['new', 'T']]));
});

it('uses the bundled list when storage cannot be read', async () => {
  storage.get.mockRejectedValue(new Error('storage failed'));
  fetchMock.mockRejectedValue(new Error('offline'));
  await expect(loadVerifiedFaucetIds('testnet')).resolves.toContain('mtst1arcf9xpxfrc7wygpv744ytgr6cw2df6h');
  await flush();
});

it('keeps the current list when storage cannot save the fetched document', async () => {
  storage.data[KEY] = { fetchedAt: NOW, body: doc(['old']) };
  storage.set.mockRejectedValue(new Error('storage failed'));
  fetchMock.mockResolvedValue(response(doc(['new'])));
  const listener = jest.fn();
  onTokenListUpdated(listener);
  await loadTokenPriceAssets('testnet');
  await flush();
  await expect(loadTokenPriceAssets('testnet')).resolves.toEqual(new Map([['old', 'T']]));
  expect(listener).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('adopts a fetched price override for a network with no bundled list', async () => {
  const body = doc(['coin'], 'devnet');
  fetchMock.mockResolvedValue(
    response({ ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) })
  );
  await expect(loadTokenPriceAssets('devnet')).resolves.toBeNull();
  await flush();
  await expect(loadTokenPriceAssets('devnet')).resolves.toEqual(new Map([['coin', 'ETH']]));
});

it('loads the baskets and decimals with the price assets', async () => {
  const body = doc(['coin', 'basket'], 'devnet');
  const tokens = body.tokens.map(token =>
    token.faucetId === 'basket' ? { ...token, symbol: 'B', basket: { constituents: ['coin'] } } : token
  );
  fetchMock.mockResolvedValue(response({ ...body, tokens }));
  expect(peekTokenBaskets('devnet')).toBeUndefined();
  expect(peekDeclaredBasketFaucetIds('devnet')).toBeUndefined();
  await loadTokenPriceAssets('devnet');
  expect(peekTokenBaskets('devnet')).toBeNull();
  expect(peekDeclaredBasketFaucetIds('devnet')).toBeNull();
  await flush();
  await loadTokenPriceAssets('devnet');
  expect(peekTokenBaskets('devnet')).toEqual(new Map([['basket', ['coin']]]));
  expect(peekDeclaredBasketFaucetIds('devnet')).toEqual(new Set(['basket']));
  expect(peekTokenDecimals('devnet')).toEqual(
    new Map([
      ['coin', 8],
      ['basket', 8]
    ])
  );
  expect(peekTokenPriceAllowlistSnapshot('devnet')).toEqual({
    priceAssets: new Map([
      ['coin', 'T'],
      ['basket', 'B']
    ]),
    declaredBasketIds: new Set(['basket'])
  });
  expect(peekTokenPriceAllowlistSnapshot('localnet')).toEqual({
    priceAssets: null,
    declaredBasketIds: null
  });
  expect(peekTokenBaskets('localnet')).toBeNull();
  expect(peekDeclaredBasketFaucetIds('localnet')).toBeNull();
});

it('preserves a non-null settled list when a subsequent reload hits a storage read error', async () => {
  const body = doc(['coin'], 'mainnet');
  storage.data['token_list_cache_v2:mainnet'] = {
    fetchedAt: 1_000,
    body: { ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) }
  };
  fetchMock.mockResolvedValueOnce(
    response({ ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) })
  );
  await loadTokenPriceAssets('mainnet');
  expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['coin', 'ETH']]));
  await flush();

  storage.get.mockRejectedValueOnce(new Error('storage failure'));
  await loadTokenPriceAssets('mainnet');
  expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['coin', 'ETH']]));
});

describe('ensureTokenPriceAssets', () => {
  it('returns none on localnet without reading storage or fetching', async () => {
    await expect(ensureTokenPriceAssets('localnet')).resolves.toBe('none');
    expect(storage.get).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for an uncached devnet list fetch and shares an in-flight attempt', async () => {
    let release!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    await loadVerifiedFaucetIds('devnet');
    const ensured = ensureTokenPriceAssets('devnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body = doc(['coin'], 'devnet');
    release(response({ ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) }));
    await expect(ensured).resolves.toBe('ready');
    expect(peekTokenPriceAssets('devnet')).toEqual(new Map([['coin', 'ETH']]));
  });

  it('returns unavailable when no cached or bundled list exists and the fetch fails, backs off, then recovers on retry', async () => {
    let now = 1_000;
    _resetTokenListForTest({ storage, fetch: fetchMock, now: () => now });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Inside the 60s backoff window, repeated calls must not re-fetch.
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After the backoff window elapses, retry runs and recovers.
    now += 60_000;
    const body = doc(['coin'], 'mainnet');
    fetchMock.mockResolvedValueOnce(
      response({ ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'BTC' })) })
    );
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['coin', 'BTC']]));
  });

  it('uses the bundled testnet list offline without blocking on network', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(ensureTokenPriceAssets('testnet')).resolves.toBe('ready');
    expect(peekTokenPriceAssets('testnet')?.get('mtst1arcf9xpxfrc7wygpv744ytgr6cw2df6h')).toBe('IETH');
  });

  it('re-reads storage when a previous offline load cached null so another realm write is observed', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');

    const body = doc(['coin'], 'mainnet');
    storage.data['token_list_cache_v2:mainnet'] = {
      fetchedAt: 1_000,
      body: { ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) }
    };
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('ready');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['coin', 'ETH']]));
  });

  it('charges one backoff failure across concurrent waiters sharing a failing refresh', async () => {
    let now = 1_000;
    _resetTokenListForTest({ storage, fetch: fetchMock, now: () => now });
    let rejectFetch!: (error: Error) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
        })
    );

    const calls = Promise.all([
      ensureTokenPriceAssets('mainnet'),
      ensureTokenPriceAssets('mainnet'),
      ensureTokenPriceAssets('mainnet')
    ]);
    await flush();
    rejectFetch(new Error('offline'));
    await expect(calls).resolves.toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 60s (1 failure) must be enough to retry, not 120s/240s.
    now += 60_000;
    const body = doc(['coin'], 'mainnet');
    fetchMock.mockResolvedValueOnce(
      response({ ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'BTC' })) })
    );
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('adopts valid cross-realm v2 storage updates, ignores removals/corrupt entries, and unsubscribes on reset', async () => {
    const handlers = new Map<string, Set<() => void>>();
    const unsubscribeSpies: jest.Mock[] = [];
    const onStorageChangedMock = (key: string, cb: () => void) => {
      const set = handlers.get(key) ?? new Set<() => void>();
      set.add(cb);
      handlers.set(key, set);
      const unsub = jest.fn(() => {
        set.delete(cb);
      });
      unsubscribeSpies.push(unsub);
      return Object.assign(unsub, { attached: Promise.resolve(true) });
    };
    _resetTokenListForTest({
      storage,
      fetch: fetchMock,
      now: () => NOW,
      onStorageChanged: onStorageChangedMock
    });

    const initialBody = doc(['old'], 'mainnet');
    storage.data['token_list_cache_v2:mainnet'] = {
      fetchedAt: NOW,
      body: { ...initialBody, tokens: initialBody.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) }
    };
    fetchMock.mockRejectedValue(new Error('offline'));
    const updated = jest.fn();
    onTokenListUpdated(updated);

    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['old']));
    await flush();

    // Valid cross-realm v2 write updates loaded/settled and notifies listeners.
    const nextBody = doc(['new'], 'mainnet');
    storage.data['token_list_cache_v2:mainnet'] = {
      fetchedAt: NOW + 1_000,
      body: { ...nextBody, tokens: nextBody.tokens.map(token => ({ ...token, binanceAsset: 'BTC' })) }
    };
    handlers.get('token_list_cache_v2:mainnet')?.forEach(cb => cb());
    await flush();
    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['new']));
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['new', 'BTC']]));
    expect(updated).toHaveBeenCalledWith('mainnet');

    // Removal or corrupt write must not clobber the valid in-memory list.
    delete storage.data['token_list_cache_v2:mainnet'];
    handlers.get('token_list_cache_v2:mainnet')?.forEach(cb => cb());
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['new', 'BTC']]));

    storage.data['token_list_cache_v2:mainnet'] = { fetchedAt: NOW + 2_000, body: { invalid: true } };
    handlers.get('token_list_cache_v2:mainnet')?.forEach(cb => cb());
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['new', 'BTC']]));

    // Reset unsubscribes active listeners.
    _resetTokenListForTest({ storage, fetch: fetchMock, now: () => NOW });
    expect(unsubscribeSpies.length).toBeGreaterThan(0);
    unsubscribeSpies.forEach(spy => expect(spy).toHaveBeenCalledTimes(1));
  });

  it('retries storage subscription when initial attached resolves to false', async () => {
    const handlers = new Map<string, Set<() => void>>();
    let attempts = 0;
    const onStorageChangedMock = (key: string, cb: () => void) => {
      attempts += 1;
      const attached = Promise.resolve(attempts > 1);
      const set = handlers.get(key) ?? new Set<() => void>();
      if (attempts > 1) set.add(cb);
      handlers.set(key, set);
      return Object.assign(
        () => {
          set.delete(cb);
        },
        { attached }
      );
    };
    _resetTokenListForTest({ storage, fetch: fetchMock, now: () => NOW, onStorageChanged: onStorageChangedMock });
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');
    // The initial read's unattached listener is dropped and retried on the post-refresh read.
    expect(attempts).toBe(2);
    await flush();

    // Once attached resolves to true, subsequent reads keep the subscription and observe updates.
    const body = doc(['new'], 'mainnet');
    storage.data['token_list_cache_v2:mainnet'] = {
      fetchedAt: NOW,
      body: { ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'BTC' })) }
    };
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('ready');
    expect(attempts).toBe(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['new', 'BTC']]));
  });

  it('re-reads storage instead of refetching when an in-flight refresh completes during an empty initial load', async () => {
    const body = doc(['coin'], 'mainnet');
    const valid = { ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'ETH' })) };
    let releaseFetch!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseFetch = resolve;
        })
    );

    // 1) Initial load reads empty storage, settles null, and leaves refresh #1 in flight.
    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toBeNull();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2) ensureTokenPriceAssets drops the null cache and holds read #2 open.
    let releaseRead!: (value: Record<string, unknown>) => void;
    storage.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = resolve;
        })
    );
    const ensured = ensureTokenPriceAssets('mainnet');
    await flush();

    // 3) Refresh #1 succeeds, stores the valid list, deletes loaded, and clears refreshing.
    releaseFetch(response(valid));
    await flush();

    // 4) Stale empty read #2 finishes: F22 re-reads storage instead of firing fetch #2.
    releaseRead({});
    await expect(ensured).resolves.toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['coin', 'ETH']]));
  });
});
