import browser from 'webextension-polyfill';

import { rereadStorageCache } from 'lib/miden/front/storage';
import { storageCleared } from 'lib/storage-cleared';

import {
  _resetTokenListForTest,
  loadTokenLogos,
  loadTokenPriceAssets,
  loadVerifiedFaucetIds,
  onTokenListUpdated,
  peekTokenBaskets,
  peekTokenDecimals,
  peekTokenPriceAssets,
  peekVerifiedFaucetIds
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
  await loadTokenPriceAssets('devnet');
  expect(peekTokenBaskets('devnet')).toBeNull();
  await flush();
  await loadTokenPriceAssets('devnet');
  expect(peekTokenBaskets('devnet')).toEqual(new Map([['basket', ['coin']]]));
  expect(peekTokenDecimals('devnet')).toEqual(
    new Map([
      ['coin', 8],
      ['basket', 8]
    ])
  );
  expect(peekTokenBaskets('localnet')).toBeNull();
});

it('re-fetches mainnet when the persisted cache is deleted in the same session', async () => {
  const mainnetKey = 'token_list_cache_v2:mainnet';
  fetchMock
    .mockResolvedValueOnce(response(doc(['m1'], 'mainnet')))
    .mockResolvedValueOnce(response(doc(['m2'], 'mainnet')));
  const listener = jest.fn();
  onTokenListUpdated(listener);

  await expect(loadVerifiedFaucetIds('mainnet')).resolves.toBeNull();
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(storage.data[mainnetKey]).toBeDefined();
  expect(peekVerifiedFaucetIds('mainnet')).toEqual(new Set(['m1']));

  delete storage.data[mainnetKey];

  await expect(loadTokenPriceAssets('mainnet')).resolves.toBeNull();
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenLastCalledWith('mainnet');
  expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));
  await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['m2']));
});

describe('cross-realm and same-realm cache invalidation', () => {
  const mainnetKey = 'token_list_cache_v2:mainnet';
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(async () => {
    if (prevChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
    await browser.storage.local.remove([mainnetKey, 'token_list_cache_v1:mainnet']);
  });

  it('re-fetches in an open extension page when another realm removes token_list_cache_v2:mainnet via storage.onChanged', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock
      .mockResolvedValueOnce(response(doc(['m1'], 'mainnet')))
      .mockResolvedValueOnce(response(doc(['m2'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(network => {
      if (network === 'mainnet') void loadVerifiedFaucetIds('mainnet');
    });
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    await browser.storage.local.remove(mainnetKey);
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['m2']));
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));
  });

  it('resets the attempt guard on cross-realm removal even when no listener is subscribed yet', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock
      .mockResolvedValueOnce(response(doc(['m1'], 'mainnet')))
      .mockResolvedValueOnce(response(doc(['m2'], 'mainnet')));

    await loadTokenPriceAssets('mainnet');
    await flush();
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['m1', 'T']]));

    await browser.storage.local.remove(mainnetKey);
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toBeUndefined();

    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toBeNull();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['m2']));
  });

  it('adopts a token list written by another realm via storage.onChanged', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await expect(loadTokenPriceAssets('mainnet')).resolves.toBeNull();
    await flush();
    expect(listener).not.toHaveBeenCalled();

    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 5, body: doc(['remote'], 'mainnet') } });
    await flush();

    expect(listener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['remote', 'T']]));
    await expect(loadVerifiedFaucetIds('mainnet')).resolves.toEqual(new Set(['remote']));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('handles same-realm storage reread: keeps preserved caches quiet and re-fetches removed caches', async () => {
    fetchMock
      .mockResolvedValueOnce(response(doc(['m1'], 'mainnet')))
      .mockResolvedValueOnce(response(doc(['m2'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['m1', 'T']]));
    listener.mockClear();

    await rereadStorageCache();
    storageCleared();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m1', 'T']]));

    delete storage.data[mainnetKey];
    await rereadStorageCache();
    storageCleared();
    await flush();

    expect(listener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toBeUndefined();

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));
  });

  it('clears the attempt guard when another realm replaces the cache with an invalid document', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock
      .mockResolvedValueOnce(response(doc(['m1'], 'mainnet')))
      .mockResolvedValueOnce(response(doc(['m2'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);

    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 1, body: { invalid: true } } });
    await flush();

    expect(listener).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toBeUndefined();

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));
  });

  it('adopts a list written before a same-realm reread without re-fetching', async () => {
    fetchMock.mockResolvedValueOnce(response(doc(['m1'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    listener.mockClear();

    storage.data[mainnetKey] = { fetchedAt: NOW + 10, body: doc(['reread'], 'mainnet') };
    await rereadStorageCache();
    storageCleared();
    await flush();

    expect(listener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['reread', 'T']]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-reads rather than settling stale data when storage changes while an initial read is in flight', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    let resolveFirstGet!: (items: Record<string, unknown>) => void;
    const controlledStorage = {
      get: jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveFirstGet = resolve;
            })
        )
        .mockImplementation((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValue(new TypeError('offline'));

    const pending = loadTokenPriceAssets('mainnet');
    await flush();

    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 20, body: doc(['fresh'], 'mainnet') } });
    resolveFirstGet({});

    await expect(pending).resolves.toEqual(new Map([['fresh', 'T']]));
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));
  });

  it('keeps fresh data and skips stale write-back if removed mid-read after an earlier cached read', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    let resolveFirstGet!: (items: Record<string, unknown>) => void;
    const controlledStorage = {
      get: jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveFirstGet = resolve;
            })
        )
        .mockImplementation((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValue(response(doc(['reloaded'], 'mainnet')));

    const pending = loadTokenPriceAssets('mainnet');
    await flush();
    await browser.storage.local.remove(mainnetKey);
    resolveFirstGet({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });

    await expect(pending).resolves.toBeNull();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['reloaded', 'T']]));
  });
});
