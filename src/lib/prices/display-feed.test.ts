import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';

import {
  _resetDisplayFeedForTest,
  DISPLAY_QUOTE_MAX_AGE_MS,
  feedFoundNoQuote,
  readDisplayFeed,
  writeDisplayFeed
} from './display-feed';

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn,
  putToStorage: jest.fn(async () => undefined)
}));

const NOW = 1_700_000_000_000;
const market = { price: 3000, change24h: 1, percentageChange24h: 1, kind: 'market' as const };
const basket = { price: 1.5, change24h: 0, percentageChange24h: 0, kind: 'basket' as const };

function useStoredFeed() {
  const stored = new Map<string, unknown>();
  jest.mocked(fetchFromStorage).mockImplementation(async key => stored.get(key) ?? null);
  jest.mocked(putToStorage).mockImplementation(async (key, value) => {
    stored.set(key, JSON.parse(JSON.stringify(value)));
  });
  return stored;
}

beforeEach(() => {
  _resetDisplayFeedForTest();
  jest.mocked(fetchFromStorage).mockReset().mockResolvedValue(undefined);
  jest.mocked(putToStorage).mockReset().mockResolvedValue(undefined);
});

it('remembers which assets no market quotes, excluding assets it priced', async () => {
  await writeDisplayFeed('mainnet', { ETH: market, BLUEDW: basket }, ['GC', 'ETH'], 'list-a', NOW);
  expect(putToStorage).toHaveBeenCalledWith(
    'display_feed_v1:mainnet',
    expect.objectContaining({ fetchedAt: NOW, unquoted: ['GC'], listKey: 'list-a' })
  );
  expect(feedFoundNoQuote('mainnet', 'GC', NOW)).toBe(true);
  expect(feedFoundNoQuote('mainnet', 'ETH', NOW)).toBe(false);
  expect(feedFoundNoQuote('testnet', 'GC', NOW)).toBe(false);
});

it('restores both market movement fields and the quote source after reopening', async () => {
  useStoredFeed();
  const eth = {
    ...market,
    provider: 'binance' as const,
    observedAt: NOW - 1,
    change24h: -4,
    percentageChange24h: -0.13
  };
  await writeDisplayFeed('mainnet', { ETH: eth }, [], 'list-a', NOW);

  _resetDisplayFeedForTest();
  const quotes = await readDisplayFeed('mainnet', NOW + 1, 'list-a');
  expect(quotes.ETH).toEqual(eth);
});

it('restores a basket composition and movement only on the matching network and list', async () => {
  useStoredFeed();
  const blue = {
    ...basket,
    observedAt: NOW,
    change24h: -0.1,
    percentageChange24h: -6.25,
    composition: [
      { faucetId: 'eth-faucet', symbol: 'IETH', priceSymbol: 'ETH', weight: 0.75 },
      { faucetId: 'btc-faucet', symbol: 'IBTC', priceSymbol: 'BTC', weight: 0.25 }
    ]
  };
  await writeDisplayFeed('mainnet', { BLUEDW: blue }, [], 'list-a', NOW);

  _resetDisplayFeedForTest();
  expect((await readDisplayFeed('testnet', NOW + 1, 'list-a')).BLUEDW).toBeUndefined();
  expect((await readDisplayFeed('mainnet', NOW + 1, 'list-b')).BLUEDW).toBeUndefined();
  expect((await readDisplayFeed('mainnet', NOW + 1, 'list-a')).BLUEDW).toEqual(blue);
});

it('keeps the last market and basket quotes through an empty refresh after reopening', async () => {
  useStoredFeed();
  const eth = { ...market, observedAt: NOW };
  const blue = { ...basket, observedAt: NOW };
  await writeDisplayFeed('mainnet', { ETH: eth, BLUEDW: blue }, [], 'list-a', NOW);

  _resetDisplayFeedForTest();
  await writeDisplayFeed('mainnet', {}, [], 'list-a', NOW + 1);

  _resetDisplayFeedForTest();
  await expect(readDisplayFeed('mainnet', NOW + 2, 'list-a')).resolves.toEqual({ ETH: eth, BLUEDW: blue });
});

it('updates only newly observed quotes and does not renew retained quote expiry', async () => {
  useStoredFeed();
  const eth = { ...market, observedAt: NOW };
  const blue = { ...basket, observedAt: NOW };
  await writeDisplayFeed('mainnet', { ETH: eth, BLUEDW: blue }, [], 'list-a', NOW);
  const updated = { ...eth, price: 3100, observedAt: NOW + 1 };
  await writeDisplayFeed('mainnet', { ETH: updated }, [], 'list-a', NOW + 1);

  _resetDisplayFeedForTest();
  await expect(readDisplayFeed('mainnet', NOW + 2, 'list-a')).resolves.toEqual({ ETH: updated, BLUEDW: blue });
  await expect(readDisplayFeed('mainnet', NOW + DISPLAY_QUOTE_MAX_AGE_MS + 1, 'list-a')).resolves.toEqual({
    ETH: updated
  });
});

it('does not discard another realm’s saved quote when a storage read rejects', async () => {
  useStoredFeed();
  const btc = { ...market, observedAt: NOW };
  await writeDisplayFeed('mainnet', { BTC: btc }, [], 'list-a', NOW);
  _resetDisplayFeedForTest();
  jest.mocked(fetchFromStorage).mockRejectedValueOnce(new Error('read unavailable'));

  await writeDisplayFeed('mainnet', { ETH: market }, [], 'list-a', NOW + 1);

  _resetDisplayFeedForTest();
  expect((await readDisplayFeed('mainnet', NOW + 2, 'list-a')).BTC).toEqual(btc);
});

it('retains a quote stored by another realm after a more recent write fails', async () => {
  useStoredFeed();
  const storageKey = 'display_feed_v1:mainnet';
  const eth = { ...market, observedAt: NOW };
  const sol = { ...market, observedAt: NOW + 1 };
  await writeDisplayFeed('mainnet', { ETH: eth }, [], 'list-a', NOW);
  jest.mocked(putToStorage).mockRejectedValueOnce(new Error('write unavailable'));
  await writeDisplayFeed('mainnet', { BTC: market }, [], 'list-a', NOW + 2);
  await putToStorage(storageKey, {
    fetchedAt: NOW + 1,
    quotes: { ETH: eth, SOL: sol },
    unquoted: [],
    listKey: 'list-a'
  });

  await writeDisplayFeed('mainnet', { BTC: market }, [], 'list-a', NOW + 3);

  _resetDisplayFeedForTest();
  await expect(readDisplayFeed('mainnet', NOW + 4, 'list-a')).resolves.toEqual({
    ETH: eth,
    SOL: sol,
    BTC: { ...market, observedAt: NOW + 3 }
  });
});

it('stops displaying a previously saved quote after confirmed deletion', async () => {
  const storage = useStoredFeed();
  await writeDisplayFeed('mainnet', { BTC: market }, ['GC'], 'list-a', NOW);
  storage.delete('display_feed_v1:mainnet');

  await expect(readDisplayFeed('mainnet', NOW + 1, 'list-a')).resolves.toEqual({});
  expect(feedFoundNoQuote('mainnet', 'GC', NOW + 1)).toBe(false);
});

it('does not restore deleted quotes when saving a partial new feed', async () => {
  const storage = useStoredFeed();
  await writeDisplayFeed('mainnet', { BTC: market }, [], 'list-a', NOW);
  storage.delete('display_feed_v1:mainnet');

  await writeDisplayFeed('mainnet', { ETH: market }, [], 'list-a', NOW + 1);
  _resetDisplayFeedForTest();

  await expect(readDisplayFeed('mainnet', NOW + 2, 'list-a')).resolves.toEqual({
    ETH: { ...market, observedAt: NOW + 1 }
  });
});

it('does not invent movement or composition from incomplete persisted data', async () => {
  jest.mocked(fetchFromStorage).mockResolvedValue({
    fetchedAt: NOW,
    quotes: {
      BLUEDW: {
        ...basket,
        observedAt: NOW,
        change24h: null,
        percentageChange24h: '0.4',
        composition: [{ faucetId: 'eth-faucet', symbol: 'IETH', priceSymbol: 'ETH', weight: -1 }]
      },
      FUTURE: { ...market, observedAt: NOW + 1 },
      MISSING: { ...market, observedAt: undefined }
    },
    unquoted: [],
    listKey: 'list-a'
  });
  await expect(readDisplayFeed('mainnet', NOW, 'list-a')).resolves.toEqual({
    BLUEDW: { price: 1.5, observedAt: NOW, kind: 'basket', change24h: NaN, percentageChange24h: NaN }
  });
});

it('reads a stored run into the realm and forgets it after the display window', async () => {
  jest
    .mocked(fetchFromStorage)
    .mockResolvedValue({ fetchedAt: NOW, baskets: { BLUEDW: 1.5, BAD: -1 }, unquoted: ['GC', 7], listKey: 'list-a' });
  expect(feedFoundNoQuote('mainnet', 'GC', NOW)).toBe(false);
  await expect(readDisplayFeed('mainnet', NOW + 1, 'list-a')).resolves.toEqual({
    BLUEDW: { price: 1.5, observedAt: NOW, kind: 'basket', change24h: NaN, percentageChange24h: NaN }
  });
  expect(feedFoundNoQuote('mainnet', 'GC', NOW + 1)).toBe(true);
  const late = NOW + DISPLAY_QUOTE_MAX_AGE_MS + 1;
  expect(feedFoundNoQuote('mainnet', 'GC', late)).toBe(false);
  await expect(readDisplayFeed('mainnet', late, 'list-a')).resolves.toEqual({});
});

it('ignores a malformed record and never lets an older stored run replace a newer one', async () => {
  jest.mocked(fetchFromStorage).mockResolvedValue({ fetchedAt: 'soon', baskets: {}, unquoted: ['GC'] });
  await readDisplayFeed('mainnet', NOW, 'list-a');
  expect(feedFoundNoQuote('mainnet', 'GC', NOW)).toBe(false);

  await writeDisplayFeed('mainnet', {}, ['POL'], 'list-a', NOW);
  jest.mocked(fetchFromStorage).mockResolvedValue({ fetchedAt: NOW - 1, baskets: {}, unquoted: ['GC'] });
  await readDisplayFeed('mainnet', NOW, 'list-a');
  expect(feedFoundNoQuote('mainnet', 'POL', NOW)).toBe(true);
  expect(feedFoundNoQuote('mainnet', 'GC', NOW)).toBe(false);
});

it('recovers a normal write when storage contains a future-dated feed', async () => {
  useStoredFeed();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  const listKey = 'list-a';
  const storageKey = 'display_feed_v1:mainnet';
  const eth = { ...market, observedAt: NOW };
  try {
    await putToStorage(storageKey, {
      fetchedAt: NOW + 60_000,
      quotes: { BTC: { ...market, observedAt: NOW } },
      unquoted: [],
      listKey
    });
    await writeDisplayFeed('mainnet', { ETH: eth }, [], listKey);

    _resetDisplayFeedForTest();
    await expect(readDisplayFeed('mainnet', NOW, listKey)).resolves.toEqual({ ETH: eth });
  } finally {
    clock.mockRestore();
  }
});

it('recovers a normal write when a remembered feed becomes future-dated after the clock moves back', async () => {
  useStoredFeed();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW + 60_000);
  const listKey = 'list-a';
  const eth = { ...market, observedAt: NOW };
  try {
    await writeDisplayFeed('mainnet', { BTC: market }, [], listKey);
    await putToStorage('display_feed_v1:mainnet', null);

    clock.mockReturnValue(NOW);
    await writeDisplayFeed('mainnet', { ETH: eth }, [], listKey);

    _resetDisplayFeedForTest();
    await expect(readDisplayFeed('mainnet', NOW, listKey)).resolves.toEqual({ ETH: eth });
  } finally {
    clock.mockRestore();
  }
});

it('withholds basket values computed for another list revision and still reports unquoted', async () => {
  jest
    .mocked(fetchFromStorage)
    .mockResolvedValue({ fetchedAt: NOW, baskets: { BLUEDW: 1.5 }, unquoted: ['GC'], listKey: 'list-a' });
  await expect(readDisplayFeed('mainnet', NOW, 'list-b')).resolves.toEqual({});
  expect(feedFoundNoQuote('mainnet', 'GC', NOW)).toBe(true);
  await expect(readDisplayFeed('mainnet', NOW, 'list-a')).resolves.toEqual({
    BLUEDW: { price: 1.5, observedAt: NOW, kind: 'basket', change24h: NaN, percentageChange24h: NaN }
  });
  // A record from before revisions were stored proves no revision, so it shows no basket.
  _resetDisplayFeedForTest();
  jest.mocked(fetchFromStorage).mockResolvedValue({ fetchedAt: NOW, baskets: { BLUEDW: 1.5 }, unquoted: [] });
  await expect(readDisplayFeed('mainnet', NOW, '')).resolves.toEqual({});
});
