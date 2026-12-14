import {
  buildOutcomeTitleCacheKey,
  classifyPredictionCategory,
  parsePipeVariables,
  readCachedOutcomeTitles,
  resolveHip4OutcomeCopy,
  resolveHip4QuestionTitle,
  sanitizePredictionDisplayText,
  writeCachedOutcomeTitles
} from './templates';

describe('HIP-4 template resolution and zero-leak sanitizer', () => {
  it('interpolates pipe variables, normalizes all 4 sideSpec forms, extracts scalar bounds, and avoids raw token leaks', () => {
    const vars = parsePipeVariables(
      'template:priceBinary|asset:BTC|target:120000|category:crypto|shortNameA:Above|shortNameB:Below'
    );
    expect(vars.get('asset')).toBe('BTC');

    const resolved1 = resolveHip4OutcomeCopy(
      {
        outcome: 42,
        name: 'template:priceBinary',
        description: 'template:priceBinary|asset:BTC|target:120000|category:crypto|shortNameA:Above|shortNameB:Below',
        sideSpecs: [{ name: 'template:{shortNameA}' }, { name: 'template:{shortNameB}' }]
      },
      [
        {
          name: 'priceBinary',
          // eslint-disable-next-line no-template-curly-in-string
          title: 'Will ${asset} close above $${target}?',
          // eslint-disable-next-line no-template-curly-in-string
          description: 'Resolves Yes if ${asset} spot price closes at or above $${target}.'
        }
      ]
    );
    expect(resolved1.title).toBe('Will BTC close above $120000?');
    expect(resolved1.description).toContain('BTC spot price');
    expect(resolved1.sideLabels).toEqual(['Above', 'Below']);
    expect(resolved1.category).toBe('crypto');
    expect(JSON.stringify(resolved1)).not.toMatch(/template:/i);
    expect(JSON.stringify(resolved1)).not.toMatch(/class:|shortNameA:/);

    const resolvedYesNo = resolveHip4OutcomeCopy({
      outcome: 7,
      name: 'Fed cuts rates in June',
      description: 'category:macro|summary:Resolves Yes on FOMC 25bp cut',
      sideSpecs: [{ name: 'template:Yes' }, { name: 'template:No' }]
    });
    expect(resolvedYesNo.sideLabels).toEqual(['Yes', 'No']);
    expect(resolvedYesNo.category).toBe('macro');

    const resolvedScalar = resolveHip4OutcomeCopy({
      outcome: 9,
      name: 'ETH Q4 Range',
      description: 'class:scalarPrice|low:2000|high:6000|unit:USD',
      sideSpecs: [{ name: 'template:Long' }, { name: 'template:Short' }]
    });
    expect(resolvedScalar.sideLabels).toEqual(['Long', 'Short']);
    expect(resolvedScalar.scalarBounds).toEqual({ isScalar: true, low: 2000, high: 6000, unit: 'USD' });
  });

  it('uses persisted title cache for expired opaque markets and strips #<enc>/+<enc> artifacts', () => {
    expect(sanitizePredictionDisplayText('NBA Finals Winner #120 +120', 'Fallback')).toBe('NBA Finals Winner');
    expect(classifyPredictionCategory('Lakers vs Celtics NBA Playoffs')).toBe('sports');

    const expired = resolveHip4OutcomeCopy(
      {
        outcome: 88,
        name: 'template:unknown',
        description: 'template:unknown|#880'
      },
      [],
      {
        '88': {
          title: 'Solana ETF approved in 2026',
          shortLabel: 'SOL ETF',
          category: 'crypto',
          sideLabels: ['Yes', 'No'],
          updatedAt: 100
        }
      }
    );
    expect(expired.title).toBe('Solana ETF approved in 2026');
  });

  it('extracts template:<name> from raw.name and strips spaced category:/label: pipe segments cleanly', () => {
    expect(sanitizePredictionDisplayText('category:macro|label:Cut 25bps|FOMC decision', 'Fallback')).toBe(
      'FOMC decision'
    );
    const resolved = resolveHip4OutcomeCopy(
      {
        outcome: 102,
        name: 'template:fed_decision',
        description: 'category:macro|label:Cut 25bps|FOMC cuts target range by 25 bps.'
      },
      [
        {
          name: 'fed_decision',
          title: 'Fed Decision: {label}',
          description: 'category:macro|FOMC policy rate resolution for {label}.'
        }
      ]
    );
    expect(resolved.title).toBe('Fed Decision: Cut 25bps');
    expect(resolved.shortLabel).toBe('Cut 25bps');
    expect(resolved.category).toBe('macro');
    expect(resolved.description).toBe('FOMC policy rate resolution for Cut 25bps.');
    expect(JSON.stringify(resolved)).not.toMatch(/fed_decision|category:|label:/);
  });

  it('handles edge cases across pipe vars, sanitization, categories, scalar bounds, and templates', () => {
    expect(parsePipeVariables(undefined).size).toBe(0);
    expect(
      parsePipeVariables('no-colon|:emptyKey|shortTitle:Fed Cut|option:Alt|details:Detail text').get('option')
    ).toBe('Alt');
    expect(sanitizePredictionDisplayText(undefined, 'Fallback')).toBe('Fallback');
    expect(sanitizePredictionDisplayText('category:crypto|template:foo', 'Fallback')).toBe('Fallback');
    expect(classifyPredictionCategory('Unrecognized niche topic')).toBe('other');
    expect(classifyPredictionCategory('Anything', new Map([['cat', 'sports']]))).toBe('sports');

    const questionTemplate = resolveHip4OutcomeCopy(
      {
        outcome: 201,
        name: 'template:Election2028',
        description: 'shortTitle:Winner|details:Resolves at certification|cat:macro',
        sideSpecs: [{ name: 'Candidate A' }, { name: 'Candidate B' }]
      },
      [{ name: 'election2028', question: 'Who wins 2028?' }]
    );
    expect(questionTemplate.title).toBe('Who wins 2028?');
    expect(questionTemplate.shortLabel).toBe('Winner');
    expect(questionTemplate.description).toBe('Resolves at certification');
    expect(questionTemplate.sideLabels).toEqual(['Candidate A', 'Candidate B']);
    expect(questionTemplate.category).toBe('macro');

    const nonScalar = resolveHip4OutcomeCopy({
      outcome: 202,
      name: 'CPI print',
      description: 'class:binary|floor:5|cap:2|question:Will CPI fall?'
    });
    expect(nonScalar.title).toBe('Will CPI fall?');
    expect(nonScalar.scalarBounds).toBeUndefined();
  });

  it('uses template side names and cached labels for sparse scalar outcome metadata', () => {
    const resolved = resolveHip4OutcomeCopy(
      {
        outcome: 19,
        name: 'scoreRange',
        description: 'template:scoreRange|label:template:unknown|low:10|high:20|unit:points'
      },
      [
        {
          id: 'scoreRange',
          title: 'Total score {period} ||',
          role: { standaloneOutcome: { sideNames: ['long', 'short'] } }
        }
      ],
      {
        '19': {
          title: 'Cached score range',
          shortLabel: 'Score range',
          category: 'sports',
          sideLabels: ['Yes', 'No'],
          updatedAt: 1
        }
      }
    );

    expect(resolved).toMatchObject({
      title: 'Total score',
      shortLabel: 'Score range',
      sideLabels: ['Long', 'Short'],
      scalarBounds: { isScalar: true, low: 10, high: 20, unit: 'points' }
    });
  });

  it('scopes persisted outcome title cache keys, trims beyond 400 entries, and ignores storage errors', async () => {
    expect(buildOutcomeTitleCacheKey()).toBe('predictions_title_cache_v1');
    expect(buildOutcomeTitleCacheKey(' HTTPS://API.HYPERLIQUID.XYZ ')).toBe(
      'predictions_title_cache_v1:https://api.hyperliquid.xyz'
    );

    const backing: Record<string, unknown> = {};
    const storage = {
      get: jest.fn(async (keys: string[]) => Object.fromEntries(keys.map(k => [k, backing[k]]))),
      set: jest.fn(async (items: Record<string, unknown>) => {
        Object.assign(backing, items);
      })
    };

    expect(await readCachedOutcomeTitles(storage as never, 'testnet')).toEqual({});
    await writeCachedOutcomeTitles({}, storage as never, 'testnet');
    expect(storage.set).not.toHaveBeenCalled();

    const bulk: Record<
      string,
      { title: string; shortLabel: string; category: 'crypto'; sideLabels: [string, string]; updatedAt: number }
    > = {};
    for (let i = 0; i < 405; i += 1) {
      bulk[String(i)] = {
        title: `Market ${i}`,
        shortLabel: `M${i}`,
        category: 'crypto',
        sideLabels: ['Yes', 'No'],
        updatedAt: i + 1
      };
    }
    backing[buildOutcomeTitleCacheKey('testnet')] = {
      legacy: { title: 'Legacy market', shortLabel: 'Legacy', category: 'crypto', sideLabels: ['Yes', 'No'] }
    };
    await writeCachedOutcomeTitles(bulk, storage as never, 'testnet');
    const saved = await readCachedOutcomeTitles(storage as never, 'testnet');
    expect(Object.keys(saved)).toHaveLength(400);
    expect(saved['0']).toBeUndefined();
    expect(saved.legacy).toBeUndefined();
    expect(saved['404']?.title).toBe('Market 404');

    // Array payloads or storage errors fail safely
    backing[buildOutcomeTitleCacheKey('testnet')] = ['invalid-array'];
    expect(await readCachedOutcomeTitles(storage as never, 'testnet')).toEqual({});

    const brokenStorage = {
      get: jest.fn(async () => {
        throw new Error('storage read failed');
      }),
      set: jest.fn(async () => {
        throw new Error('storage write failed');
      })
    };
    expect(await readCachedOutcomeTitles(brokenStorage as never, 'testnet')).toEqual({});
    await expect(
      writeCachedOutcomeTitles(
        { '1': { title: 'T', shortLabel: 'T', category: 'other', sideLabels: ['Yes', 'No'], updatedAt: 10 } },
        brokenStorage as never,
        'testnet'
      )
    ).resolves.toBeUndefined();
  });

  it('renders a live typed UTC timestamp in the title while preserving the venue rules', () => {
    const raw = {
      outcome: 53892,
      name: 'template:priceTouch',
      description: 'perp:HYPE|priceDescription:HYPE-USDC perp mark|seconds:3|target:80|time:20270101-0000',
      sideSpecs: [{ name: 'template:Yes' }, { name: 'template:No' }],
      quoteToken: 'USDC'
    };
    const template = {
      id: 'priceTouch',
      keywords: [['time', 'dateTime']],
      name: '{perp} touches {target} by {time}',
      description: 'Resolve from the HYPE mark before {time}.'
    };
    const cached = {
      [raw.outcome]: {
        title: 'HYPE touches 80 by 20270101-0000',
        shortLabel: 'HYPE touches 80 by 20270101-0000',
        category: 'crypto' as const,
        sideLabels: ['Yes', 'No'] as [string, string],
        updatedAt: 1
      }
    };
    const resolved = resolveHip4OutcomeCopy(raw, [template], cached);

    expect(resolved.title).toBe('HYPE touches 80 by Jan 1, 2027, 00:00 UTC');
    expect(resolved.shortLabel).toBe(resolved.title);
    expect(resolved.description).toBe('Resolve from the HYPE mark before 20270101-0000.');
    expect(raw.description).toContain('time:20270101-0000');
  });

  it.each([
    ['20270229-1730', 'dateTime'],
    ['20270101-2400', 'dateTime'],
    ['20270101-0000', 'string'],
    ['20270101', 'date']
  ])('keeps invalid or unsupported title tokens %s (%s) as written', (value, hint) => {
    const question = { name: 'template:checkpoint', description: `time:${value}` };
    const template = { id: 'checkpoint', name: 'Checkpoint at {time}', keywords: [['time', hint]] };
    expect(resolveHip4QuestionTitle(question, [template])).toBe(`Checkpoint at ${value}`);
  });

  it('resolves live Hyperliquid Mainnet id-based templates, strips metadata= suffixes, and extracts participant shortLabel', () => {
    const priceTouch = resolveHip4OutcomeCopy(
      {
        outcome: 53892,
        name: 'template:priceTouch',
        description: 'perp:HYPE|priceDescription:HYPE-USDC perp mark|seconds:3|target:80|time:20270101-0000',
        sideSpecs: [{ name: 'template:Yes' }, { name: 'template:No' }],
        quoteToken: 'USDC'
      },
      [
        {
          id: 'priceTouch',
          role: { standaloneOutcome: { sideNames: ['Yes', 'No'] } },
          name: '{perp} touches {target} by {time}',
          description:
            'The market resolves to Yes if the {perp} price touches {target}. metadata=category:price|subCategory:N/A|semanticRestriction:This market must refer to the price of a Hyperliquid perp.'
        }
      ]
    );
    expect(priceTouch.title).toBe('HYPE touches 80 by 20270101-0000');
    expect(priceTouch.description).toBe('The market resolves to Yes if the HYPE price touches 80.');
    expect(priceTouch.description).not.toContain('metadata=');
    expect(priceTouch.category).toBe('crypto');
    expect(priceTouch.sideLabels).toEqual(['Yes', 'No']);

    const participant = resolveHip4OutcomeCopy({
      outcome: 1480,
      name: 'template:sportsTournamentParticipant',
      description: 'participant:Barcelona',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }]
    });
    expect(participant.shortLabel).toBe('Barcelona');
  });

  it('resolves question titles without outcome cachedTitles or Market #<id> fallbacks', () => {
    expect(
      resolveHip4QuestionTitle(
        {
          name: 'template:sportsContestResult',
          description: 'participantA:Barcelona|participantB:Real Madrid|competition:La Liga'
        },
        [{ id: 'sportsContestResult', name: '{participantA} vs {participantB} ({competition})' }]
      )
    ).toBe('Barcelona vs Real Madrid (La Liga)');

    expect(
      resolveHip4QuestionTitle({
        name: 'category:macro|Federal Reserve Decision',
        description: ''
      })
    ).toBe('Federal Reserve Decision');

    expect(
      resolveHip4QuestionTitle(
        {
          name: 'template:missingTemplate',
          description: 'category:sports'
        },
        []
      )
    ).toBeUndefined();

    expect(resolveHip4QuestionTitle({ name: '', description: '' }, [])).toBeUndefined();
    expect(resolveHip4QuestionTitle({ description: 'question:Will the club win?' })).toBe('Will the club win?');
  });
});
