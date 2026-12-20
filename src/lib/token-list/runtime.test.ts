import browser from 'webextension-polyfill';

import { onStorageChanged, rereadStorageCache } from 'lib/miden/front/storage';
import { hasExtensionRuntime, isExtension } from 'lib/platform';
import { storageCleared } from 'lib/storage-cleared';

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
  peekTokenPriceAssets,
  peekVerifiedFaucetIds,
  preloadTokenList
} from './runtime';

jest.mock('lib/platform', () => {
  const actual = jest.requireActual<typeof import('lib/platform')>('lib/platform');
  return {
    ...actual,
    isExtension: jest.fn(() => actual.isExtension()),
    hasExtensionRuntime: jest.fn(() => actual.hasExtensionRuntime())
  };
});

jest.mock('lib/miden/front/storage', () => {
  const actual = jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage');
  return {
    ...actual,
    onStorageChanged: jest.fn((...args: Parameters<typeof actual.onStorageChanged>) => actual.onStorageChanged(...args))
  };
});

const realIsExtension = jest.requireActual<typeof import('lib/platform')>('lib/platform').isExtension;
const realHasExtensionRuntime = jest.requireActual<typeof import('lib/platform')>('lib/platform').hasExtensionRuntime;
const realOnStorageChanged =
  jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage').onStorageChanged;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  jest.mocked(isExtension).mockImplementation(() => realIsExtension());
  jest.mocked(hasExtensionRuntime).mockImplementation(() => realHasExtensionRuntime());
  jest.mocked(onStorageChanged).mockImplementation((...args) => realOnStorageChanged(...args));
  jest.mocked(onStorageChanged).mockClear();
  setup();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  jest.useRealTimers();
  jest.restoreAllMocks();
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
    await browser.storage.local.remove([mainnetKey, 'token_list_cache_v1:mainnet', KEY]);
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

  it('handles same-realm reread off-extension without subscribing to onStorageChanged or wiping fresh fetches on delayed storageCleared', async () => {
    jest.mocked(isExtension).mockReturnValue(false);
    const onStorageChangedSpy = jest.mocked(onStorageChanged);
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
    expect(onStorageChangedSpy).not.toHaveBeenCalled();
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['m1', 'T']]));
    listener.mockClear();

    await rereadStorageCache();
    storageCleared();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m1', 'T']]));

    // Standalone reread observes removal; a delayed storageCleared() after a fresh fetch must not wipe it.
    delete storage.data[mainnetKey];
    await rereadStorageCache();
    await flush();

    expect(listener).toHaveBeenCalledWith('mainnet');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));

    listener.mockClear();
    storageCleared();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['m2', 'T']]));
    expect(onStorageChangedSpy).not.toHaveBeenCalled();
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

  it('adopts a list written before a same-realm reread off-extension without re-fetching', async () => {
    jest.mocked(isExtension).mockReturnValue(false);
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

  it('keeps extension storage.onChanged listener attached across same-realm reread', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const removeSpy = jest.spyOn(browser.storage.onChanged, 'removeListener');
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValueOnce(response(doc(['m1'], 'mainnet')));

    await loadTokenPriceAssets('mainnet');
    await flush();
    removeSpy.mockClear();

    await rereadStorageCache();
    await flush();
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('evicts failed and rejected attached subscriptions, retries on load/preloadTokenList, notifies on recovery, and caches attached: undefined', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const listeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    const unsubscribe1 = jest.fn();
    const unsubscribe2 = jest.fn();
    const unsubscribe3 = jest.fn();
    const makeSub = (unsub: jest.Mock, attached?: Promise<boolean>) =>
      Object.assign(unsub, attached ? { attached } : {});
    const onChangedSpy = jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => makeSub(unsubscribe1, Promise.resolve(false)))
      .mockImplementationOnce(() => makeSub(unsubscribe2, Promise.reject(new Error('attach boom'))))
      .mockImplementationOnce((_key, cb) => {
        listeners.push(changes => {
          const entry = changes[mainnetKey];
          if (entry) cb(entry.newValue);
        });
        return makeSub(unsubscribe3);
      });

    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    const updated = jest.fn();
    onTokenListUpdated(updated);

    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['old', 'T']]));
    await flush();
    expect(unsubscribe1).toHaveBeenCalledTimes(1);
    expect(onChangedSpy).toHaveBeenCalledTimes(1);

    // Retry via load() hits rejected attached promise and evicts it.
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['old', 'T']]));
    await flush();
    expect(unsubscribe2).toHaveBeenCalledTimes(1);
    expect(onChangedSpy).toHaveBeenCalledTimes(2);

    // Missed remote write while unsubscribed is discovered by preloadTokenList() retry and notifies listeners.
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 5, body: doc(['fresh'], 'mainnet') } });
    updated.mockClear();
    preloadTokenList('mainnet');
    await flush();

    expect(onChangedSpy).toHaveBeenCalledTimes(3);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));
    expect(updated).toHaveBeenCalledWith('mainnet');

    // Subscription with attached === undefined stays cached and clears needsResubscribe across loads.
    const getSpy = jest.spyOn(browser.storage.local, 'get');
    getSpy.mockClear();
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(3);
    expect(getSpy).not.toHaveBeenCalled();
    expect(unsubscribe3).not.toHaveBeenCalled();

    listeners[0]?.({ [mainnetKey]: { newValue: { fetchedAt: NOW + 6, body: doc(['live'], 'mainnet') } } }, 'local');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['live', 'T']]));
  });

  it('ignores stale readList result in load() during concurrent needsResubscribe retry and resolves without hanging when retry has attached: undefined', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const attach1 = deferred<boolean>();
    const get1 = deferred<Record<string, unknown>>();
    const onChangedSpy = jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: attach1.promise }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    const controlledStorage = {
      get: jest
        .fn()
        .mockImplementationOnce(() => get1.promise)
        .mockImplementation((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 1, body: doc(['fresh'], 'mainnet') } });

    const p1 = loadTokenPriceAssets('mainnet');
    await flush();
    attach1.resolve(false);
    await flush();

    // P1 is suspended on storage.get(); P2 retries via preloadTokenList() with attached === undefined and finishes first.
    preloadTokenList('mainnet');
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));

    get1.resolve({ [mainnetKey]: { fetchedAt: NOW, body: doc(['stale'], 'mainnet') } });
    await expect(p1).resolves.toEqual(new Map([['fresh', 'T']]));
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));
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

  it('discards stale valid and empty readList completions during reread when storage.onChanged already updated the cache', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const staleValidGet = deferred<Record<string, unknown>>();
    const staleEmptyGet = deferred<Record<string, unknown>>();
    const oldEntry = { fetchedAt: NOW, body: doc(['old'], 'mainnet') };
    const freshEntry = { fetchedAt: NOW + 10, body: doc(['fresh'], 'mainnet') };
    await browser.storage.local.set({ [mainnetKey]: oldEntry });
    let getCall = 0;
    const controlledStorage = {
      get: jest.fn((keys: string[]) => {
        getCall += 1;
        if (getCall === 2) return staleValidGet.promise;
        if (getCall === 3) return staleEmptyGet.promise;
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValueOnce(response(doc(['ignored'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['old', 'T']]));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    listener.mockClear();

    // Case 1: reread storage.get() is interrupted by onChanged(fresh) then resolves with stale oldEntry.
    const reread1 = rereadStorageCache();
    await flush();
    await browser.storage.local.set({ [mainnetKey]: freshEntry });
    staleValidGet.resolve({ [mainnetKey]: oldEntry });
    await reread1;
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));
    expect(listener).toHaveBeenCalledTimes(1);

    const freshEntry2 = { fetchedAt: NOW + 11, body: doc(['fresh2'], 'mainnet') };
    // Case 2: reread storage.get() is interrupted by onChanged(fresh2) then resolves with stale {}.
    listener.mockClear();
    const reread2 = rereadStorageCache();
    await flush();
    await browser.storage.local.set({ [mainnetKey]: freshEntry2 });
    staleEmptyGet.resolve({});
    await reread2;
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh2', 'T']]));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Re-observing fresh2 via reread must stay quiet (proves storedEntries was not cleared).
    listener.mockClear();
    await rereadStorageCache();
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh2', 'T']]));
    expect(listener).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-fetches and ignores stale completion when cache is removed during the first readList', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    const firstGet = deferred<Record<string, unknown>>();
    const controlledStorage = {
      get: jest
        .fn()
        .mockImplementationOnce(() => firstGet.promise)
        .mockImplementation((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValue(response(doc(['reloaded'], 'mainnet')));

    const pending = loadTokenPriceAssets('mainnet');
    await flush();
    await browser.storage.local.remove(mainnetKey);
    firstGet.resolve({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });

    await expect(pending).resolves.toBeNull();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['reloaded', 'T']]));
  });

  it('handles invalid defined-value replacement mid-fetch after a cached read and from empty storage', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const fetch1 = deferred<ReturnType<typeof response>>();
    const fetch2 = deferred<ReturnType<typeof response>>();
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => fetch1.promise).mockImplementationOnce(() => fetch2.promise);
    let peekDuringInvalidNotice: Map<string, string> | null | undefined = new Map();
    onTokenListUpdated(network => {
      if (network === 'mainnet') {
        peekDuringInvalidNotice = peekTokenPriceAssets('mainnet');
        void loadTokenPriceAssets('mainnet');
      }
    });

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Invalid write mid-fetch cancels fetch1, clears refreshing/attempted, and lets listener retry start fetch2 immediately.
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 1, body: { invalid: true } } });
    await flush();
    expect(peekDuringInvalidNotice).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetch1.resolve(response(doc(['stale-fetch'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toBeNull();
    expect(warn).not.toHaveBeenCalled();

    fetch2.resolve(response(doc(['retry'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['retry', 'T']]));

    // Empty-storage initial fetch interrupted by invalid write must not strand attempted.
    await browser.storage.local.remove(mainnetKey);
    const emptyFetch1 = deferred<ReturnType<typeof response>>();
    const emptyFetch2 = deferred<ReturnType<typeof response>>();
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => emptyFetch1.promise).mockImplementationOnce(() => emptyFetch2.promise);
    onTokenListUpdated(network => {
      if (network === 'mainnet') void loadTokenPriceAssets('mainnet');
    });

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 2, body: { invalid: true } } });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    emptyFetch1.resolve(response(doc(['cancelled'], 'mainnet')));
    emptyFetch2.resolve(response(doc(['healed'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['healed', 'T']]));
  });

  it('prevents overlapping rereads from stealing generation and keeps preserved-cache fetch running', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const fetch1 = deferred<ReturnType<typeof response>>();
    const oldEntry = { fetchedAt: NOW, body: doc(['old'], 'mainnet') };
    const v2Entry = { fetchedAt: NOW + 5, body: doc(['v2'], 'mainnet') };
    await browser.storage.local.set({ [mainnetKey]: oldEntry });
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => fetch1.promise);
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    listener.mockClear();

    // Preserved-cache wipe while fetch1 is in flight must not cancel fetch1.
    await rereadStorageCache();
    fetch1.resolve(response(doc(['fetched'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fetched', 'T']]));
    expect(listener).toHaveBeenCalledTimes(1);

    // Back-to-back overlapping rereadStorageCache() calls on extension must not drop the v2 notification.
    const controlledStorage = {
      get: jest.fn((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    let nextRead: Record<string, unknown> = { [mainnetKey]: oldEntry };
    controlledStorage.get.mockImplementation(async () => nextRead);
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValue(new TypeError('offline'));
    const overlapListener = jest.fn();
    onTokenListUpdated(overlapListener);
    await loadTokenPriceAssets('mainnet');
    await flush();
    overlapListener.mockClear();

    nextRead = { [mainnetKey]: v2Entry };
    await Promise.all([rereadStorageCache(), rereadStorageCache()]);
    await flush();
    expect(overlapListener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['v2', 'T']]));
  });

  it('fences concurrent readList and reread against refresh() commits, legacy-remove waits, and mid-fetch removal', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const fetch1 = deferred<ReturnType<typeof response>>();
    const fetch2 = deferred<ReturnType<typeof response>>();
    const removeLegacy = deferred<void>();
    const controlledStorage = {
      get: jest.fn((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => {
        if (keys.includes('token_list_cache_v1:mainnet')) return removeLegacy.promise;
        return browser.storage.local.remove(keys);
      })
    };
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => fetch1.promise).mockImplementationOnce(() => fetch2.promise);
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    fetch1.resolve(response(doc(['refreshed'], 'mainnet')));
    await flush();
    // Committed immediately after storage.set(), even while legacy-key removal is still pending.
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['refreshed', 'T']]));
    // Removal while legacy-key remove is pending skips notifyListeners when removeLegacy resolves.
    await browser.storage.local.remove(mainnetKey);
    listener.mockClear();
    removeLegacy.resolve();
    await flush();
    expect(listener).not.toHaveBeenCalled();

    // Concurrent readList resolving stale data while fetchAndStore awaits legacy-key remove cannot clobber committed state.
    const removeLegacy2 = deferred<void>();
    const staleGet = deferred<Record<string, unknown>>();
    const fetchWinner = deferred<ReturnType<typeof response>>();
    const oldEntry = { fetchedAt: NOW, body: doc(['old'], 'mainnet') };
    await browser.storage.local.set({ [mainnetKey]: oldEntry });
    let getIdx = 0;
    controlledStorage.get.mockImplementation((keys: string[]) => {
      getIdx += 1;
      if (getIdx === 2) return staleGet.promise;
      return browser.storage.local.get(keys);
    });
    controlledStorage.remove.mockImplementation((keys: string[]) => {
      if (keys.includes('token_list_cache_v1:mainnet')) return removeLegacy2.promise;
      return browser.storage.local.remove(keys);
    });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW + 1 });
    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(() => fetchWinner.promise);
    await loadTokenPriceAssets('mainnet');
    await flush();
    const rereadDuringLegacy = rereadStorageCache();
    await flush();
    fetchWinner.resolve(response(doc(['winner'], 'mainnet')));
    await flush();
    // Committed before legacy remove resolved; staleGet resolving oldEntry afterward must not revert it.
    staleGet.resolve({ [mainnetKey]: oldEntry });
    await rereadDuringLegacy;
    removeLegacy2.resolve();
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['winner', 'T']]));
  });

  it('clears lastWritten on commit/echo so rollbacks succeed, and recovers when storage.set() rejects after an echo', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const entry1 = { fetchedAt: NOW, body: doc(['e1'], 'mainnet') };
    const entry2 = { fetchedAt: NOW + 1, body: doc(['e2'], 'mainnet') };
    const setDeferred = deferred<void>();
    let rejectNextSet = false;
    const controlledStorage = {
      get: jest.fn((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn(async (items: Record<string, unknown>) => {
        if (rejectNextSet) {
          await browser.storage.local.set(items);
          throw new Error('post-commit ipc failure');
        }
        if (items[mainnetKey]) {
          await browser.storage.local.set(items);
          await setDeferred.promise;
          return;
        }
        await browser.storage.local.set(items);
      }),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };

    // Case 1: deferred storage.set(entry2) emits onChanged(entry2) echo then onChanged(entry1) rollback before resolving.
    await browser.storage.local.set({ [mainnetKey]: entry1 });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW + 1 });
    fetchMock.mockResolvedValueOnce(response(entry2.body));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    // Echo already updated storedEntries to entry2; rollback to entry1 must be accepted and fence entry2 commit.
    await browser.storage.local.set({ [mainnetKey]: entry1 });
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e1', 'T']]));
    listener.mockClear();
    setDeferred.resolve();
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e1', 'T']]));
    expect(listener).not.toHaveBeenCalled();

    // Case 2: storage.set() rejects after onChanged(entry) echo from empty cache with mounted listener:
    // must revert storedEntries (no ghost removal loop -> fetch stays at 1) and clear settled / notify.
    await browser.storage.local.remove(mainnetKey);
    rejectNextSet = true;
    const emptyControlledStorage = {
      get: jest.fn(async () => ({})),
      set: jest.fn(async (items: Record<string, unknown>) => {
        // Emit onChanged echo matching lastWritten while backing get() remains empty, then reject.
        await browser.storage.local.set(items);
        throw new Error('post-echo reject');
      }),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: emptyControlledStorage, fetch: fetchMock, now: () => NOW + 2 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(entry2.body));
    const rejectListener = jest.fn();
    onTokenListUpdated(network => {
      if (network === 'mainnet') void loadTokenPriceAssets('mainnet');
    });
    onTokenListUpdated(rejectListener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rejectListener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toBeNull();

    // Case 3: without a mounted listener, a later real onChanged(entry) after echo+reject restores settled and notifies.
    await browser.storage.local.remove(mainnetKey);
    _resetTokenListForTest({ storage: emptyControlledStorage, fetch: fetchMock, now: () => NOW + 3 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response(entry2.body));
    const laterListener = jest.fn();
    onTokenListUpdated(laterListener);
    await loadTokenPriceAssets('mainnet');
    await flush();
    laterListener.mockClear();
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 3, body: entry2.body } });
    await flush();
    expect(laterListener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e2', 'T']]));
  });

  it('fences empty-storage fetch against reread adopting entry3 and accepts rollback to entry2', async () => {
    jest.mocked(isExtension).mockReturnValue(false);
    const entry2 = { fetchedAt: NOW + 1, body: doc(['e2'], 'mainnet') };
    const entry3 = { fetchedAt: NOW + 2, body: doc(['e3'], 'mainnet') };
    const fetch1 = deferred<ReturnType<typeof response>>();
    _resetTokenListForTest({ storage, fetch: fetchMock, now: () => NOW + 1 });
    fetchMock.mockImplementationOnce(() => fetch1.promise);
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();

    // Reread adopts entry3 from empty storage while fetch1 is in flight -> cancels fetch1.
    storage.data[mainnetKey] = entry3;
    await rereadStorageCache();
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e3', 'T']]));

    fetch1.resolve(response(entry2.body));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e3', 'T']]));
    expect(storage.data[mainnetKey]).toEqual(entry3);

    // Subsequent reread adopting entry2 succeeds (no stale lastWritten blocking rollback).
    storage.data[mainnetKey] = entry2;
    await rereadStorageCache();
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e2', 'T']]));
  });

  it('preserves settled cache on transient post-refresh storage.get() rejection', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    let failGet = false;
    const controlledStorage = {
      get: jest.fn(async (keys: string[]) => {
        if (failGet) throw new Error('transient get failure');
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValueOnce(response(doc(['committed'], 'mainnet')));
    onTokenListUpdated(network => {
      if (network === 'mainnet') {
        failGet = true;
        void loadTokenPriceAssets('mainnet');
      }
    });

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['committed', 'T']]));
  });

  it('clears refreshing on removal so listener retries start immediately and suppresses stale refresh rejection warnings', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const fetch1 = deferred<ReturnType<typeof response>>();
    const fetch2 = deferred<ReturnType<typeof response>>();
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW, body: doc(['old'], 'mainnet') } });
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => fetch1.promise).mockImplementationOnce(() => fetch2.promise);
    onTokenListUpdated(network => {
      if (network === 'mainnet') void loadTokenPriceAssets('mainnet');
    });

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await browser.storage.local.remove(mainnetKey);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetch1.reject(new Error('stale network failure'));
    await flush();
    expect(warn).not.toHaveBeenCalled();

    fetch2.resolve(response(doc(['retry-after-remove'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['retry-after-remove', 'T']]));
  });

  it('fences superseded unsubscribed readList before retry completes and preserves refresh across transient readFailed', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const attach1 = deferred<boolean>();
    const get1 = deferred<Record<string, unknown>>();
    const get2 = deferred<Record<string, unknown>>();
    const fetch1 = deferred<ReturnType<typeof response>>();
    const oldEntry = { fetchedAt: NOW, body: doc(['old'], 'mainnet') };
    const freshEntry = { fetchedAt: NOW + 5, body: doc(['fresh'], 'mainnet') };
    jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: attach1.promise }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    let getIdx = 0;
    const controlledStorage = {
      get: jest.fn((keys: string[]) => {
        getIdx += 1;
        if (getIdx === 1) return get1.promise;
        if (getIdx === 2) return get2.promise;
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockImplementationOnce(() => fetch1.promise);

    const p1 = loadTokenPriceAssets('mainnet');
    await flush();
    attach1.resolve(false);
    await flush();

    // Start retry p2 while p1 is still suspended on get1.
    const p2 = loadTokenPriceAssets('mainnet');
    await flush();

    // p1 resolves BEFORE p2 with oldEntry: issuedReadSeq must fence p1 so it cannot commit or cancel p2's refresh.
    get1.resolve({ [mainnetKey]: oldEntry });
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toBeUndefined();

    // p2 resolves with freshEntry and starts fetch1 without p1 cancelling it.
    get2.resolve({ [mainnetKey]: freshEntry });
    await expect(p1).resolves.toEqual(new Map([['fresh', 'T']]));
    await expect(p2).resolves.toEqual(new Map([['fresh', 'T']]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetch1.resolve(response(doc(['refreshed'], 'mainnet')));
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['refreshed', 'T']]));

    // Subcase 2: p1 resolves stale data while retry p2 hits readFailed; p1 stays fenced, load() does not spin.
    const attachA = deferred<boolean>();
    const getA = deferred<Record<string, unknown>>();
    const getB = deferred<Record<string, unknown>>();
    jest.mocked(onStorageChanged).mockClear();
    jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: attachA.promise }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    let getIdx2 = 0;
    const controlledStorage2 = {
      get: jest.fn((keys: string[]) => {
        getIdx2 += 1;
        if (getIdx2 === 1) return getA.promise;
        if (getIdx2 === 2) return getB.promise;
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    await browser.storage.local.set({ [mainnetKey]: freshEntry });
    _resetTokenListForTest({ storage: controlledStorage2, fetch: fetchMock, now: () => NOW });
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('offline'));

    const q1 = loadTokenPriceAssets('mainnet');
    await flush();
    attachA.resolve(false);
    await flush();
    const q2 = loadTokenPriceAssets('mainnet');
    await flush();
    getA.resolve({ [mainnetKey]: oldEntry });
    await flush();
    getB.reject(new Error('transient read error'));
    await expect(q1).resolves.toBeNull();
    await expect(q2).resolves.toBeNull();
    expect(peekTokenPriceAssets('mainnet')).toBeNull();
  });

  it('persists needsReread across transient readFailed and deduplicates concurrent recovery reads via runningReads', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const oldEntry = { fetchedAt: NOW, body: doc(['old'], 'mainnet') };
    const freshEntry = { fetchedAt: NOW + 5, body: doc(['fresh'], 'mainnet') };
    const get3 = deferred<Record<string, unknown>>();
    const onChangedSpy = jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: Promise.resolve(false) }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    let getIdx = 0;
    const controlledStorage = {
      get: jest.fn((keys: string[]) => {
        getIdx += 1;
        if (getIdx === 2) return Promise.reject(new Error('transient recovery failure'));
        if (getIdx === 3) return get3.promise;
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    await browser.storage.local.set({ [mainnetKey]: oldEntry });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockRejectedValue(new TypeError('offline'));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    // Initial read sees oldEntry while attach1 resolves false.
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['old', 'T']]));
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(1);

    // Remote write missed while unsubscribed; recovery read attaches sub2 then fails storage.get() transiently.
    await browser.storage.local.set({ [mainnetKey]: freshEntry });
    listener.mockClear();
    await expect(loadTokenPriceAssets('mainnet')).resolves.toEqual(new Map([['old', 'T']]));
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['old', 'T']]));

    // Next external callers arrive concurrently while recovery read p3 is in flight: share one storage.get().
    const p3a = loadTokenPriceAssets('mainnet');
    preloadTokenList('mainnet');
    const p3b = loadTokenPriceAssets('mainnet');
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(2);
    expect(controlledStorage.get).toHaveBeenCalledTimes(3);

    get3.resolve({ [mainnetKey]: freshEntry });
    await expect(p3a).resolves.toEqual(new Map([['fresh', 'T']]));
    await expect(p3b).resolves.toEqual(new Map([['fresh', 'T']]));
    expect(listener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['fresh', 'T']]));

    // Once recovery read succeeds, needsReread is cleared and subsequent loads do not re-read storage.get().
    await loadTokenPriceAssets('mainnet');
    expect(controlledStorage.get).toHaveBeenCalledTimes(3);

    // Also cover missed removal + invalidation mid-recovery whose replacement fails storage.get().
    const get5 = deferred<Record<string, unknown>>();
    jest.mocked(onStorageChanged).mockClear();
    jest
      .mocked(onStorageChanged)
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: Promise.resolve(false) }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    let getIdx2 = 0;
    const controlledStorage2 = {
      get: jest.fn((keys: string[]) => {
        getIdx2 += 1;
        if (getIdx2 === 2) return get5.promise;
        if (getIdx2 === 3) return Promise.reject(new Error('replacement read failed'));
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    await browser.storage.local.set({ [mainnetKey]: oldEntry });
    _resetTokenListForTest({ storage: controlledStorage2, fetch: fetchMock, now: () => NOW });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(doc(['recovered'], 'mainnet')));
    const removalListener = jest.fn();
    onTokenListUpdated(removalListener);
    await loadTokenPriceAssets('mainnet');
    await flush();
    // Simulate removal while unsubscribed, start recovery read, invalidate mid-flight with reread whose get fails.
    await browser.storage.local.remove(mainnetKey);
    removalListener.mockClear();
    const recovery = loadTokenPriceAssets('mainnet');
    await flush();
    await rereadStorageCache();
    get5.resolve({});
    await recovery;
    await flush();
    // Next preload retries because needsReread survived invalidation + readFailed.
    preloadTokenList('mainnet');
    await flush();
    expect(removalListener).toHaveBeenCalledWith('mainnet');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['recovered', 'T']]));
  });

  it('clears attempted on removal when storedEntries and loaded are empty after echo+reject or invalid write', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const entry1 = { fetchedAt: NOW, body: doc(['e1'], 'mainnet') };
    const emptyRejectStorage = {
      get: jest.fn(async () => ({})),
      set: jest.fn(async (items: Record<string, unknown>) => {
        await browser.storage.local.set(items);
        throw new Error('post-echo reject');
      }),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: emptyRejectStorage, fetch: fetchMock, now: () => NOW });
    fetchMock.mockResolvedValueOnce(response(entry1.body)).mockResolvedValueOnce(response(doc(['e2'], 'mainnet')));
    const listener = jest.fn();
    onTokenListUpdated(listener);

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // No listener reloaded; storedEntries and loaded are empty while attempted is still set.
    listener.mockClear();
    await browser.storage.local.remove(mainnetKey);
    await flush();
    expect(listener).toHaveBeenCalledWith('mainnet');

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Case 2: empty-storage failed fetch followed by invalid defined write then removal.
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(response(doc(['ok'], 'mainnet')));
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await browser.storage.local.set({ [mainnetKey]: { fetchedAt: NOW + 1, body: { invalid: true } } });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await browser.storage.local.remove(mainnetKey);
    await flush();
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['ok', 'T']]));
  });

  it('restores settled from previousStored when storage.set() rejects after an echo over a cached entry', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const entry1 = { fetchedAt: NOW, body: doc(['e1'], 'mainnet') };
    let failGet = false;
    const controlledStorage = {
      get: jest.fn(async (keys: string[]) => {
        if (failGet) throw new Error('transient get failure');
        return browser.storage.local.get(keys);
      }),
      set: jest.fn(async (items: Record<string, unknown>) => {
        await browser.storage.local.set(items);
        throw new Error('post-echo reject');
      }),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    await browser.storage.local.set({ [mainnetKey]: entry1 });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW + 1 });
    fetchMock.mockResolvedValueOnce(response(doc(['e2'], 'mainnet')));

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e1', 'T']]));

    // Even with a listener whose reload hits transient storage.get() failure, settled retains e1.
    await browser.storage.local.set({ [mainnetKey]: entry1 });
    _resetTokenListForTest({ storage: controlledStorage, fetch: fetchMock, now: () => NOW + 2 });
    fetchMock.mockResolvedValueOnce(response(doc(['e3'], 'mainnet')));
    onTokenListUpdated(network => {
      if (network === 'mainnet') {
        failGet = true;
        void loadTokenPriceAssets('mainnet');
      }
    });

    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['e1', 'T']]));
  });

  it('restores bundled and legacy v1 settled lists when storage.set() rejects after an echo over empty v2 storage', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    const legacyKey = 'token_list_cache_v1:mainnet';
    const echoRejectStorage = {
      get: jest.fn((keys: string[]) => browser.storage.local.get(keys)),
      set: jest.fn(async (items: Record<string, unknown>) => {
        await browser.storage.local.set(items);
        throw new Error('post-echo reject');
      }),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };

    // Case 1: bundled testnet list (empty v2 storage, no reload listener).
    _resetTokenListForTest({ storage: echoRejectStorage, fetch: fetchMock, now: () => NOW + 1 });
    fetchMock.mockResolvedValueOnce(response(doc(['new-t'], 'testnet')));
    await loadTokenPriceAssets('testnet');
    await flush();
    expect(peekTokenPriceAssets('testnet')?.get('mtst1arcf9xpxfrc7wygpv744ytgr6cw2df6h')).toBe('IETH');

    // Case 2: valid legacy v1 cache on mainnet (empty v2 storage, no reload listener).
    await browser.storage.local.set({ [legacyKey]: { fetchedAt: NOW, body: doc(['legacy-m'], 'mainnet') } });
    _resetTokenListForTest({ storage: echoRejectStorage, fetch: fetchMock, now: () => NOW + 2 });
    fetchMock.mockResolvedValueOnce(response(doc(['new-m'], 'mainnet')));
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['legacy-m', 'T']]));
  });

  it('skips extension subscriptions when !hasExtensionRuntime() and caps repeated attach and readFailed retries at 3', async () => {
    // 1. Orphaned extension page: isExtension() is true while hasExtensionRuntime() is false.
    jest.mocked(isExtension).mockReturnValue(true);
    jest.mocked(hasExtensionRuntime).mockReturnValue(false);
    const onChangedSpy = jest.mocked(onStorageChanged);
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await loadTokenPriceAssets('mainnet');
    await flush();
    await rereadStorageCache();
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(onChangedSpy).not.toHaveBeenCalled();

    // 2. Pending attach resolving false after runtime is lost must not promote needsResubscribe into needsReread.
    jest.mocked(hasExtensionRuntime).mockReturnValue(true);
    const pendingAttach = deferred<boolean>();
    onChangedSpy.mockImplementationOnce(() => Object.assign(jest.fn(), { attached: pendingAttach.promise }));
    let failGet = false;
    const orphanStorage = {
      get: jest.fn(async (keys: string[]) => {
        if (failGet) throw new Error('get failed');
        return browser.storage.local.get(keys);
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: orphanStorage, fetch: fetchMock, now: () => NOW });
    const firstLoad = loadTokenPriceAssets('mainnet');
    await flush();
    // Resolve attach false while runtime is still live so needsResubscribe is set, then lose runtime.
    pendingAttach.resolve(false);
    await firstLoad;
    await flush();
    jest.mocked(hasExtensionRuntime).mockReturnValue(false);
    failGet = true;
    const getsAfterOrphan = orphanStorage.get.mock.calls.length;
    await rereadStorageCache();
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(1);
    expect(orphanStorage.get).toHaveBeenCalledTimes(getsAfterOrphan + 1);

    // 3. Live extension runtime caps consecutive attach failures at 3 even across rereadStorageCache().
    jest.mocked(hasExtensionRuntime).mockReturnValue(true);
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    onChangedSpy.mockReset();
    onChangedSpy.mockImplementation(() => Object.assign(jest.fn(), { attached: Promise.resolve(false) }));
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => NOW });
    await loadTokenPriceAssets('mainnet');
    await flush();
    await loadTokenPriceAssets('mainnet');
    await flush();
    await loadTokenPriceAssets('mainnet');
    await flush();
    await loadTokenPriceAssets('mainnet');
    await rereadStorageCache();
    await flush();
    expect(onChangedSpy).toHaveBeenCalledTimes(3);

    // 4. Live extension runtime caps consecutive readFailed recovery reads at 3 attempts.
    onChangedSpy.mockReset();
    onChangedSpy
      .mockImplementationOnce(() => Object.assign(jest.fn(), { attached: Promise.resolve(false) }))
      .mockImplementationOnce(() => Object.assign(jest.fn()));
    let getCount = 0;
    const flakyStorage = {
      get: jest.fn(async (keys: string[]) => {
        getCount += 1;
        if (getCount === 1) return browser.storage.local.get(keys);
        throw new Error('persistent read failure');
      }),
      set: jest.fn((items: Record<string, unknown>) => browser.storage.local.set(items)),
      remove: jest.fn((keys: string[]) => browser.storage.local.remove(keys))
    };
    _resetTokenListForTest({ storage: flakyStorage, fetch: fetchMock, now: () => NOW });
    await loadTokenPriceAssets('mainnet');
    await flush();
    // 3 failed recovery reads (getCount 2, 3, 4), then 4th external load stops retrying.
    await loadTokenPriceAssets('mainnet');
    await flush();
    await loadTokenPriceAssets('mainnet');
    await flush();
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(flakyStorage.get).toHaveBeenCalledTimes(4);
    await loadTokenPriceAssets('mainnet');
    await flush();
    expect(flakyStorage.get).toHaveBeenCalledTimes(4);
  });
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

it('preserves a previously settled testnet cached list instead of overwriting with bundled snapshot on storage read failure', async () => {
  const body = doc(['cached-coin'], 'testnet');
  storage.data['token_list_cache_v2:testnet'] = {
    fetchedAt: 1_000,
    body: { ...body, tokens: body.tokens.map(token => ({ ...token, binanceAsset: 'SOL' })) }
  };
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  await loadTokenPriceAssets('testnet');
  expect(peekTokenPriceAssets('testnet')).toEqual(new Map([['cached-coin', 'SOL']]));
  await flush();

  storage.get.mockRejectedValueOnce(new Error('storage failure'));
  await loadTokenPriceAssets('testnet');
  expect(peekTokenPriceAssets('testnet')).toEqual(new Map([['cached-coin', 'SOL']]));
});

describe('ensureTokenPriceAssets', () => {
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(async () => {
    if (prevChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
    await browser.storage.local.remove(['token_list_cache_v2:mainnet', 'token_list_cache_v1:mainnet']);
  });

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

  it('clears on-demand backoff on valid cross-realm v2 update and resets settled/backoff on removal', async () => {
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-runtime-id' } };
    jest.mocked(isExtension).mockReturnValue(true);
    jest.mocked(hasExtensionRuntime).mockReturnValue(true);
    let now = NOW;
    _resetTokenListForTest({ storage: browser.storage.local, fetch: fetchMock, now: () => now });
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Valid cross-realm v2 write clears backoff and makes ensureTokenPriceAssets immediately return ready.
    const nextBody = doc(['new'], 'mainnet');
    await browser.storage.local.set({
      'token_list_cache_v2:mainnet': {
        fetchedAt: now + 1_000,
        body: { ...nextBody, tokens: nextBody.tokens.map(token => ({ ...token, binanceAsset: 'BTC' })) }
      }
    });
    await flush();
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('ready');
    expect(peekTokenPriceAssets('mainnet')).toEqual(new Map([['new', 'BTC']]));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Persisted cache removal clears settled and resets backoff so ensureTokenPriceAssets re-fetches immediately.
    await browser.storage.local.remove('token_list_cache_v2:mainnet');
    await flush();
    expect(peekTokenPriceAssets('mainnet')).toBeUndefined();
    await expect(ensureTokenPriceAssets('mainnet')).resolves.toBe('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
