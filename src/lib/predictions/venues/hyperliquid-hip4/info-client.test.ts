import { buildHip4InfoClient, invertCandlesForSide1, normalizeHip4Markets } from './info-client';

function jsonRes(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body)
  } as Response;
}

function createMemoryStorage() {
  const data: Record<string, unknown> = {};
  return {
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (k in data) out[k] = data[k];
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) delete data[k];
    }
  };
}

describe('HIP-4 info client', () => {
  it('joins outcomeMeta to USDC-quoted spotMetaAndAssetCtxs by coin Map, guards prevDayPx=0, and derives NO prices', async () => {
    const l2Coins: Array<string | undefined> = [];
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; coin?: string; outcome?: number };
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            { outcome: 5, name: 'BTC above $120k', description: 'category:crypto', question: 1 },
            { outcome: 9, name: 'Non-USDC test', description: 'category:other' }
          ],
          questions: [{ question: 1, name: 'Bitcoin 2026 Milestones' }]
        });
      }
      if (body.type === 'outcomeTemplates') {
        return jsonRes([]);
      }
      if (body.type === 'spotMetaAndAssetCtxs') {
        // Put outcomes at shuffled indices and include a non-USDC quote pair to verify Map join + USDC filter!
        return jsonRes([
          {
            tokens: [
              { name: 'USDC', index: 0 },
              { name: 'USDH', index: 1 },
              { name: '#90', index: 2 },
              { name: '#50', index: 3 }
            ],
            universe: [
              { name: '#90/USDH', tokens: [2, 1], index: 0 },
              { name: '#50/USDC', tokens: [3, 0], index: 1 }
            ]
          },
          [
            { coin: '#90/USDH', midPx: '0.3', markPx: '0.3', prevDayPx: '0.2', dayNtlVlm: '100' },
            { coin: '#50/USDC', midPx: null, markPx: '0.72', prevDayPx: '0', dayNtlVlm: '42000' }
          ]
        ]);
      }
      if (body.type === 'l2Book') {
        l2Coins.push(body.coin);
        return jsonRes({
          coin: '#50',
          time: 1000,
          levels: [[{ px: '0.71', sz: '20', n: 1 }], [{ px: '0.73', sz: '15', n: 1 }]]
        });
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });
    const { outcomes, groups } = await info.fetchMarkets();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.outcomeId).toBe(5);
    expect(outcomes[0]!.yesPx).toBe('0.72');
    expect(outcomes[0]!.noPx).toBe('0.28');
    expect(outcomes[0]!.change24hPct).toBe(0);
    expect(groups[0]!.title).toBe('Bitcoin 2026 Milestones');

    const book = await info.fetchMergedOrderBook(5);
    expect(l2Coins).toEqual(['#50']);
    expect(book.yesCoin).toBe('#50');
    expect(book.noBids).toEqual([{ px: '0.27', sz: '15', n: 1 }]);
    expect(book.noAsks).toEqual([{ px: '0.29', sz: '20', n: 1 }]);
  });

  it.each([
    { label: 'last', usdc: { coin: '#50', midPx: '0.25' }, yesPx: '0.25', observedYesProbability: 0.25 },
    { label: 'the only quote', usdc: {}, yesPx: '0.5', observedYesProbability: null }
  ])('C-14 ignores a bare same-base non-USDC quote when it is $label', ({ usdc, yesPx, observedYesProbability }) => {
    const { outcomes } = normalizeHip4Markets(
      { outcomes: [{ outcome: 5, name: 'Open market' }] },
      [],
      [
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 1, name: 'USDH' },
            { index: 2, name: '#50' }
          ],
          universe: [
            { index: 0, name: '#50/USDC', tokens: [2, 0] },
            { index: 1, name: '#50/USDH', tokens: [2, 1] }
          ]
        },
        [usdc, { coin: '#50', midPx: '0.75' }]
      ]
    );
    expect(outcomes).toEqual([expect.objectContaining({ outcomeId: 5, yesPx, observedYesProbability })]);
  });

  it.each([
    ['0', 0],
    ['1', 1],
    ['', null],
    [null, null]
  ] as const)('keeps actual mark-only observations for odds alerts (%s)', (markPx, observedYesProbability) => {
    const { outcomes } = normalizeHip4Markets(
      { outcomes: [{ outcome: 5, name: 'Open market' }] },
      [],
      [
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 1, name: '#50' }
          ],
          universe: [{ index: 0, name: '#50/USDC', tokens: [1, 0] }]
        },
        [{ coin: '#50/USDC', midPx: null, markPx }]
      ]
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ yesPx: '0.5', observedYesProbability });
  });

  it('keeps the displayed settled price without publishing it as an odds observation', () => {
    const { outcomes } = normalizeHip4Markets(
      {
        outcomes: [
          { outcome: 5, name: 'Open' },
          { outcome: 6, name: 'Closed by outcome', settled: true },
          { outcome: 7, name: 'Closed by question' }
        ],
        questions: [{ question: 2, namedOutcomes: [7], settledNamedOutcomes: [7] }]
      },
      [],
      [
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 1, name: '#50' },
            { index: 2, name: '#60' },
            { index: 3, name: '#70' }
          ],
          universe: [
            { index: 0, name: '#50/USDC', tokens: [1, 0] },
            { index: 1, name: '#60/USDC', tokens: [2, 0] },
            { index: 2, name: '#70/USDC', tokens: [3, 0] }
          ]
        },
        ['#50/USDC', '#60/USDC', '#70/USDC'].map(coin => ({ coin, midPx: '0.65', markPx: '0.65' }))
      ]
    );

    expect(outcomes).toMatchObject([
      { outcomeId: 5, settled: false, yesPx: '0.65', observedYesProbability: 0.65 },
      { outcomeId: 6, settled: true, yesPx: '0.65', observedYesProbability: null },
      { outcomeId: 7, settled: true, yesPx: '0.65', observedYesProbability: null }
    ]);
  });

  it('normalizes sparse spot responses and groups open and settled outcomes together', () => {
    const { outcomes, groups } = normalizeHip4Markets(
      {
        outcomes: [
          { outcome: 5, name: 'Open market' },
          { outcome: 6, name: 'Settled group member' },
          { outcome: 7, name: 'Standalone outcome' },
          { outcome: 8, name: 'Live market without a price' }
        ],
        questions: [{ question: 2, outcomes: [5, 6], settledNamedOutcomes: [6] }]
      },
      [],
      [
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 1, name: '+50' },
            { index: 2, name: '#70' }
          ],
          universe: [
            { index: 0, name: 'Open/USDC', tokens: [1, 0] },
            { index: 1, name: '#70', tokens: [2, 0] }
          ]
        },
        [{ midPx: '0.123456', dayNtlVlm: '15' }, { coin: '#70/USDC', midPx: '1', dayNtlVlm: 'NaN' }, {}]
      ]
    );

    expect(outcomes).toMatchObject([
      { outcomeId: 5, questionId: 2, yesPx: '0.12346', noPx: '0.87654', markPx: '0.12346', settled: false },
      { outcomeId: 6, questionId: 2, yesPx: '0.5', dayNtlVlm: '0', settled: true },
      { outcomeId: 7, yesPx: '0.5', markPx: '0.5', settled: false }
    ]);
    expect(groups).toMatchObject([
      {
        groupKey: 'q:2',
        outcomes: [{ outcomeId: 5 }, { outcomeId: 6 }],
        totalDayNtlVlm: 15,
        settled: false
      },
      { groupKey: 'o:7', title: 'Standalone outcome', totalDayNtlVlm: 0, settled: false }
    ]);
  });

  it('keeps a fully settled question visible without spot metadata or quotes', () => {
    const { outcomes, groups } = normalizeHip4Markets(
      {
        outcomes: [
          { outcome: 5, name: 'First settled option' },
          { outcome: 6, name: 'Second settled option' },
          { outcome: -1, name: 'Unassigned option' }
        ],
        questions: [
          { question: 2, name: 'Closed question', namedOutcomes: [5, 6], settledNamedOutcomes: [5, 6] },
          { question: -0.5, namedOutcomes: [5] }
        ]
      },
      [],
      [{}, []]
    );

    expect(outcomes).toMatchObject([
      { outcomeId: 5, settled: true, questionId: 2, yesPx: '0.5' },
      { outcomeId: 6, settled: true, questionId: 2, yesPx: '0.5' }
    ]);
    expect(groups).toMatchObject([{ groupKey: 'q:2', title: 'Closed question', settled: true }]);
  });

  it('normalizes winning-side-only settlements and leaves unresolved results uncached', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonRes({ winningSide: 0 }))
      .mockResolvedValueOnce(jsonRes({ winningSide: 1 }))
      .mockResolvedValueOnce(jsonRes({ settledAt: 1 }))
      .mockResolvedValueOnce(jsonRes({ settledPx: ['0.4', '0.6'] }));
    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });

    await expect(info.fetchSettledOutcome(5)).resolves.toMatchObject({
      winningSide: 0,
      settledPxBySide: ['1', '0']
    });
    await expect(info.fetchSettledOutcome(6)).resolves.toMatchObject({
      winningSide: 1,
      settledPxBySide: ['0', '1']
    });
    await expect(info.fetchSettledOutcome(7)).resolves.toBeNull();
    await expect(info.fetchSettledOutcome(7)).resolves.toMatchObject({
      winningSide: null,
      settleFractionSide0: 0.4,
      settledPxBySide: ['0.4', '0.6']
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('inverts NO-side candles cleanly and caches immutable settledOutcome responses', async () => {
    const calls: number[] = [];
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; outcome?: number };
      if (body.type === 'settledOutcome') {
        calls.push(body.outcome!);
        if (body.outcome === 5) {
          return jsonRes({ settledPx: ['1', '0'], settledAt: 12345 });
        }
        if (body.outcome === 9) {
          return jsonRes({ finalValue: 4000, settledAt: 54321 });
        }
        return jsonRes(null);
      }
      if (body.type === 'candleSnapshot') {
        return jsonRes([{ t: 100, T: 160, s: '#50', i: '1m', o: '0.6', c: '0.7', h: '0.8', l: '0.55', v: '10', n: 2 }]);
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });

    const noCandles = await info.fetchOutcomeCandles(5, 1, '1m', 0, 200);
    expect(noCandles[0]).toMatchObject({ o: '0.4', c: '0.3', h: '0.45', l: '0.2' });
    expect(invertCandlesForSide1(noCandles)[0]).toMatchObject({ o: '0.6', c: '0.7', h: '0.8', l: '0.55' });
    expect(
      invertCandlesForSide1([{ t: 10, T: 20, s: '#50', i: '1m', o: '0', c: '1', h: '1', l: '0', v: '1', n: 1 }])[0]
    ).toMatchObject({
      o: '0.9999',
      c: '0.0001',
      h: '0.9999',
      l: '0.0001'
    });
    expect(
      invertCandlesForSide1([{ t: 10, T: 20, s: '#50', i: '1m', o: 'NaN', c: '1', h: '1', l: '1', v: '1', n: 1 }])[0]
    ).toMatchObject({
      o: '0.5',
      c: '0.0001',
      h: '0.0001',
      l: '0.0001'
    });

    expect(
      invertCandlesForSide1([
        { t: 10, T: 20, s: '#50', i: '1m', o: '0.5', c: '0.5', h: '0.2', l: '0.8', v: '1', n: 1 }
      ])[0]
    ).toMatchObject({ h: '0.8', l: '0.2' });

    // Query scoped holdings (including deduplicated IDs) -> repeated calls hit immutable cache!
    const s1 = await info.fetchSettledOutcomesForHoldings([5, 5, 11]);
    expect(s1[5]).toMatchObject({ outcomeId: 5, winningSide: 0, settleFractionSide0: 1 });
    expect(s1[11]).toBeUndefined();
    const s2 = await info.fetchSettledOutcomesForHoldings([5]);
    expect(s2[5]).toEqual(s1[5]);
    expect(calls.filter(id => id === 5)).toHaveLength(1);

    const scalar = await info.fetchSettledOutcome(9, undefined, { isScalar: true, low: 2000, high: 6000 });
    expect(scalar).toMatchObject({ outcomeId: 9, settleFractionSide0: 0.5, settledPxBySide: ['0.5', '0.5'] });
  });

  it('supports +<enc> base spot tokens and sanitizes pipe metadata in question titles', async () => {
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string };
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            {
              outcome: 5,
              question: 10,
              name: 'template:fed_decision',
              description: 'category:macro|label:Cut 25bps|FOMC cut by 25 bps',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }]
            }
          ],
          questions: [{ question: 10, name: 'category:macro|Federal Reserve Decision', settledNamedOutcomes: [] }]
        });
      }
      if (body.type === 'outcomeTemplates') {
        return jsonRes([{ name: 'fed_decision', title: 'Fed Decision: {label}', description: '' }]);
      }
      if (body.type === 'spotMetaAndAssetCtxs') {
        return jsonRes([
          {
            tokens: [
              { name: 'USDC', index: 0 },
              { name: '+50', index: 1 }
            ],
            universe: [{ name: '+50/USDC', tokens: [1, 0], index: 0 }]
          },
          [{ coin: '+50/USDC', midPx: '0.58', markPx: '0.58', prevDayPx: '0.52', dayNtlVlm: '780000' }]
        ]);
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });
    const { outcomes, groups } = await info.fetchMarkets();
    expect(outcomes[0]!.yesPx).toBe('0.58');
    expect(groups[0]!.title).toBe('Federal Reserve Decision');
    expect(groups[0]!.title).not.toContain('category:');
  });

  it('handles empty universe USDC fallback, scalar settlement bounds, and frontendOpenOrders/fills/ledger queries', async () => {
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; outcome?: number };
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            { outcome: 20, name: 'Scalar Q', description: 'class:scalarPrice|low:100|high:200|unit:pts' },
            { outcome: 21, name: 'Zero universe fallback', description: '' }
          ]
        });
      }
      if (body.type === 'spotMetaAndAssetCtxs') {
        return jsonRes([
          { tokens: [{ name: 'USDH', index: 0 }], universe: [{ name: '#200/USDH', tokens: [0, 0], index: 0 }] },
          [{ coin: '#200/USDH', midPx: '0.25', markPx: '0.25', prevDayPx: '0.2', dayNtlVlm: '10' }]
        ]);
      }
      if (body.type === 'spotClearinghouseState') return jsonRes({ balances: [] });
      if (body.type === 'clearinghouseState') {
        return jsonRes({
          marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          withdrawable: '0',
          assetPositions: []
        });
      }
      if (body.type === 'frontendOpenOrders') return jsonRes([]);
      if (body.type === 'userFillsByTime') return jsonRes([]);
      if (body.type === 'userNonFundingLedgerUpdates') return jsonRes([]);
      if (body.type === 'userRole') return jsonRes(null);
      if (body.type === 'settledOutcome') return jsonRes({ settledPx: ['0.3', '0.7'] });
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example/', fetchImpl, storage: createMemoryStorage() });
    const { outcomes } = await info.fetchMarkets();
    expect(outcomes).toHaveLength(0);
    expect(await info.fetchUserRole('0x1111111111111111111111111111111111111111')).toBe('missing');
    expect(await info.fetchSpotClearinghouseState('0x1111111111111111111111111111111111111111')).toEqual({
      balances: []
    });
    expect(await info.fetchClearinghouseState('0x1111111111111111111111111111111111111111')).toHaveProperty(
      'withdrawable',
      '0'
    );
    expect(await info.fetchFrontendOpenOrders('0x1111111111111111111111111111111111111111')).toEqual([]);
    expect(await info.fetchUserFillsByTime('0x1111111111111111111111111111111111111111', 0)).toEqual([]);
    expect(await info.fetchUserNonFundingLedgerUpdates('0x1111111111111111111111111111111111111111', 0)).toEqual([]);
    expect(await info.fetchSettledOutcome(20)).toMatchObject({ settleFractionSide0: 0.3, winningSide: null });
  });

  it('normalizes live mainnet bare #<enc> ctxs beyond spotMeta.universe and groups namedOutcomes via questions', async () => {
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string };
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            {
              outcome: 1480,
              name: 'template:sportsTournamentParticipant',
              description: 'participant:Barcelona',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
              quoteToken: 'USDC'
            },
            {
              outcome: 1481,
              name: 'template:sportsTournamentParticipant',
              description: 'participant:Real Madrid',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
              quoteToken: 'USDC'
            },
            {
              outcome: 1482,
              name: 'template:sportsTournamentParticipant',
              description: 'participant:NonUSDC',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
              quoteToken: 'USDH'
            }
          ],
          questions: [
            {
              question: 50,
              name: 'template:sportsContestResult',
              description: 'participantA:Barcelona|participantB:Real Madrid|sport:Soccer|competition:La Liga',
              namedOutcomes: [1480],
              fallbackOutcome: 1481,
              settledNamedOutcomes: []
            }
          ]
        });
      }
      if (body.type === 'outcomeTemplates') {
        return jsonRes([
          {
            id: 'sportsContestResult',
            name: '{participantA} vs {participantB} ({competition})',
            description: 'Settled per {sport} rules. metadata=category:sports'
          }
        ]);
      }
      if (body.type === 'spotMetaAndAssetCtxs') {
        return jsonRes([
          {
            tokens: [
              { name: 'USDC', index: 0 },
              { name: 'PURR', index: 1 }
            ],
            universe: [{ name: 'PURR/USDC', tokens: [1, 0], index: 0 }]
          },
          [
            { coin: 'PURR/USDC', midPx: '0.1', markPx: '0.1', prevDayPx: '0.1', dayNtlVlm: '100' },
            { coin: '#14800', midPx: '0.213', markPx: '0.212', prevDayPx: '0.207', dayNtlVlm: '265754' },
            { coin: '#14810', midPx: '0.18', markPx: '0.18', prevDayPx: '0.19', dayNtlVlm: '120000' },
            { coin: '#14820', midPx: '0.50', markPx: '0.50', prevDayPx: '0.50', dayNtlVlm: '50' }
          ]
        ]);
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });
    const { outcomes, groups } = await info.fetchMarkets();
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map(o => o.shortLabel)).toEqual(['Barcelona', 'Real Madrid']);
    expect(outcomes[0]!.questionId).toBe(50);
    expect(outcomes[1]!.questionId).toBe(50);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.title).toBe('Barcelona vs Real Madrid (La Liga)');
    expect(groups[0]!.outcomes).toHaveLength(2);
  });

  it('does not collide questionId with outcome cachedTitles or emit Market #<id> when templates miss', async () => {
    const storage = createMemoryStorage();
    await storage.set({
      'predictions_title_cache_v1:https://api.example': {
        '50': {
          title: 'UNRELATED OUTCOME 50 TITLE',
          shortLabel: 'O50',
          category: 'other',
          sideLabels: ['Yes', 'No'],
          updatedAt: 100
        }
      }
    });
    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string };
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            {
              outcome: 1480,
              name: 'Barcelona wins La Liga',
              description: 'category:sports',
              quoteToken: 'USDC'
            }
          ],
          questions: [
            {
              question: 50,
              name: 'template:missingTemplate',
              description: 'category:sports',
              namedOutcomes: [1480]
            }
          ]
        });
      }
      if (body.type === 'outcomeTemplates') {
        return jsonRes([]);
      }
      if (body.type === 'spotMetaAndAssetCtxs') {
        return jsonRes([
          { tokens: [{ name: 'USDC', index: 0 }], universe: [] },
          [{ coin: '#14800', midPx: '0.5', markPx: '0.5', prevDayPx: '0.5', dayNtlVlm: '100' }]
        ]);
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage });
    const { outcomes, groups } = await info.fetchMarkets();
    expect(outcomes).toHaveLength(1);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.title).toBe('Barcelona wins La Liga');
    expect(groups[0]!.title).not.toBe('UNRELATED OUTCOME 50 TITLE');
    expect(groups[0]!.title).not.toBe('Market #50');
  });

  it('starts a fresh settlement read after the sole subscriber cancels', async () => {
    let requestSignal: AbortSignal | null | undefined;
    const fetchImpl = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementationOnce((_url, init) => {
        requestSignal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true
          });
        });
      })
      .mockResolvedValueOnce(jsonRes({ winningSide: 1 }));
    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });
    const controller = new AbortController();
    const first = info.fetchSettledOutcome(5, controller.signal);
    controller.abort();
    await expect(first).rejects.toThrow(/request aborted/i);
    expect(requestSignal?.aborted).toBe(true);

    const settled = await info.fetchSettledOutcome(5);
    expect(settled).toMatchObject({ outcomeId: 5, settledPxBySide: ['0', '1'] });
    await expect(info.fetchSettledOutcome(5)).resolves.toBe(settled);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent fetchSettledOutcome calls cleanly and hydrates scalar bounds on cold holdings lookup', async () => {
    const settled5Deferred: { release?: () => void } = {};
    const settled5Gate = new Promise<void>(resolve => {
      settled5Deferred.release = resolve;
    });
    const calls: string[] = [];

    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; outcome?: number };
      calls.push(`${body.type}:${body.outcome ?? ''}`);
      if (body.type === 'settledOutcome') {
        if (body.outcome === 5) {
          await settled5Gate;
          return jsonRes({ settledPx: ['1', '0'], settledAt: 12345 });
        }
        if (body.outcome === 9) {
          return jsonRes({ finalValue: 4000, settledAt: 54321 });
        }
        return jsonRes(null);
      }
      if (body.type === 'outcomeMeta') {
        return jsonRes({
          outcomes: [
            {
              outcome: 9,
              name: 'ETH Q4 Range',
              description: 'class:scalarPrice|low:2000|high:6000|unit:USD',
              quoteToken: 'USDC',
              sideSpecs: [{ name: 'Long' }, { name: 'Short' }]
            }
          ],
          questions: []
        });
      }
      if (body.type === 'outcomeTemplates') {
        return jsonRes([]);
      }
      return jsonRes([]);
    }) as unknown as typeof fetch;

    const info = buildHip4InfoClient({ apiUrl: 'https://api.example', fetchImpl, storage: createMemoryStorage() });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = info.fetchSettledOutcome(5, ac1.signal);
    const p2 = info.fetchSettledOutcome(5, ac2.signal);
    await Promise.resolve();
    ac1.abort();
    settled5Deferred.release?.();

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2).toMatchObject({
      status: 'fulfilled',
      value: { outcomeId: 5, winningSide: 0, settleFractionSide0: 1 }
    });
    expect(calls.filter(c => c === 'settledOutcome:5')).toHaveLength(1);

    // Cold fetchSettledOutcomesForHoldings on scalar outcome 9 must lazily resolve scalar bounds via outcomeMeta.
    const coldScalar = await info.fetchSettledOutcomesForHoldings([9]);
    expect(coldScalar[9]).toMatchObject({
      outcomeId: 9,
      settleFractionSide0: 0.5,
      settledPxBySide: ['0.5', '0.5']
    });
  });
});
