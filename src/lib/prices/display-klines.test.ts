import { fetchFromStorage } from 'lib/miden/front/storage';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';

import { readCachedDisplayKlines } from './display-klines';

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn,
  putToStorage: jest.fn()
}));

describe('readCachedDisplayKlines', () => {
  beforeEach(() => {
    jest.mocked(fetchFromStorage).mockReset();
  });

  it('returns cached series matching provider preference and skips invalid/expired entries without fetching', async () => {
    const now = Date.now();
    jest.mocked(fetchFromStorage).mockResolvedValue({
      'ETH:1D:binance': {
        requestedAt: now - 5_000,
        fetchedAt: now - 5_000,
        series: {
          stepMs: 3600_000,
          points: [
            { time: now - 7200_000, value: 3100 },
            { time: now - 3600_000, value: 3200 }
          ]
        }
      },
      'ETH:1D:kraken': {
        requestedAt: now - 1_000,
        fetchedAt: now - 1_000,
        series: {
          stepMs: 3600_000,
          points: [{ time: now - 3600_000, value: 3250 }]
        }
      },
      'OLD:1D': {
        requestedAt: now - DISPLAY_QUOTE_MAX_AGE_MS - 10_000,
        fetchedAt: now - DISPLAY_QUOTE_MAX_AGE_MS - 10_000,
        series: {
          stepMs: 3600_000,
          points: [{ time: now - DISPLAY_QUOTE_MAX_AGE_MS - 10_000, value: 1 }]
        }
      },
      [`BTC:${new Date().getFullYear()}`]: {
        requestedAt: now - 2_000,
        fetchedAt: now - 2_000,
        series: {
          stepMs: 86_400_000,
          points: [{ time: now - 86_400_000, value: 95_000 }]
        }
      }
    });

    const quotes = {
      ETH: {
        price: 3200,
        change24h: 100,
        percentageChange24h: 3.2,
        kind: 'market' as const,
        provider: 'binance' as const
      }
    };

    const result1d = await readCachedDisplayKlines(['ETH', 'OLD', 'invalid!'], '1D', quotes);
    expect(result1d.get('ETH')?.points.at(-1)?.value).toBe(3200);
    expect(result1d.has('OLD')).toBe(false);
    expect(result1d.has('invalid!')).toBe(false);

    const resultYtd = await readCachedDisplayKlines(['BTC'], 'YTD');
    expect(resultYtd.get('BTC')?.points[0]?.value).toBe(95_000);
  });

  it('returns an empty map when storage read fails or cache is empty', async () => {
    jest.mocked(fetchFromStorage).mockRejectedValueOnce(new Error('storage failure'));
    const empty = await readCachedDisplayKlines(['ETH'], '1D');
    expect(empty.size).toBe(0);
  });
});
