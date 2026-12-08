import {
  classifyPredictionCategory,
  parsePipeVariables,
  resolveHip4OutcomeCopy,
  sanitizePredictionDisplayText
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
});
