import { buildPerpsInfoClient } from './info-client';

const jsonRes = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body)
  }) as unknown as Response;

describe('perps info-client', () => {
  it('parses metaAndAssetCtxs into normalized PerpsMarket entries and queries clearinghouse/userRole', async () => {
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.type === 'metaAndAssetCtxs') {
        return jsonRes([
          { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 50 }] },
          [
            {
              funding: '0.0001',
              openInterest: '1234',
              prevDayPx: '90000',
              dayNtlVlm: '50000000',
              oraclePx: '94950',
              markPx: '94500',
              midPx: '94505'
            }
          ]
        ]);
      }
      if (body.type === 'userRole') {
        return jsonRes({ role: 'user' });
      }
      if (body.type === 'maxBuilderFee') {
        return jsonRes(50);
      }
      return jsonRes({});
    });

    const client = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const { markets } = await client.fetchMetaAndAssetCtxs();
    expect(markets).toHaveLength(1);
    expect(markets[0]).toMatchObject({
      assetIndex: 0,
      coin: 'BTC',
      szDecimals: 5,
      maxLeverage: 50,
      markPx: '94500',
      change24hPct: 5
    });
    expect(await client.fetchUserRole('0x1111111111111111111111111111111111111111')).toBe('user');
    expect(
      await client.fetchMaxBuilderFee(
        '0x1111111111111111111111111111111111111111',
        '0x2222222222222222222222222222222222222222'
      )
    ).toBe(50);
  });

  it('skips delisted assets while preserving original universe assetIndex on later markets', async () => {
    const fetchMock = jest.fn(async () =>
      jsonRes([
        {
          universe: [
            { name: 'OLD', szDecimals: 1, maxLeverage: 10, isDelisted: true },
            { name: 'BTC', szDecimals: 5, maxLeverage: 40 }
          ]
        },
        [
          { funding: '0', openInterest: '0', prevDayPx: '1', dayNtlVlm: '0', oraclePx: '1', markPx: '1' },
          {
            funding: '0.0001',
            openInterest: '500',
            prevDayPx: '90000',
            dayNtlVlm: '1000',
            oraclePx: '95000',
            markPx: '95000'
          }
        ]
      ])
    );
    const client = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const { markets } = await client.fetchMetaAndAssetCtxs();
    expect(markets).toHaveLength(1);
    expect(markets[0]).toMatchObject({
      coin: 'BTC',
      assetIndex: 1,
      markPx: '95000'
    });
  });

  it('keeps a new market with no daily reference price and skips markets without a matching context', async () => {
    const fetchImpl = jest.fn(async () =>
      jsonRes([
        {
          universe: [
            { name: 'NEW', szDecimals: 2, maxLeverage: 5, onlyIsolated: true },
            { name: 'LATER', szDecimals: 3, maxLeverage: 10 }
          ]
        },
        [{ funding: '0', openInterest: '0', prevDayPx: '0', dayNtlVlm: '0', oraclePx: '12', markPx: '12' }]
      ])
    );
    const client = buildPerpsInfoClient({ apiUrl: 'https://hl.test', fetchImpl });

    const { markets } = await client.fetchMetaAndAssetCtxs();
    expect(markets).toEqual([
      expect.objectContaining({ coin: 'NEW', assetIndex: 0, change24hPct: 0, onlyIsolated: true })
    ]);
  });
});
