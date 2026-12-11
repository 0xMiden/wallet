import fs from 'fs';
import path from 'path';

const LOCALES_ROOT = path.resolve(__dirname, '../../../../../public/_locales');

function loadFlatLocale(locale: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_ROOT, locale, `${locale}.json`), 'utf8')) as Record<
    string,
    string
  >;
}

function extractPlaceholders(value: string): string[] {
  return Array.from(value.matchAll(/\$([A-Za-z0-9_]+)\$/g), match => match[1]!).sort();
}

const SLOT_BUDGETS: Record<string, number> = {
  commandPredictions: 10,
  predictions: 16,
  predictionsYes: 10,
  predictionsNo: 10,
  predictionsBuy: 10,
  predictionsSell: 10,
  predictionsDeposit: 12,
  predictionsWithdraw: 12,
  predictionsCancelOrder: 12,
  predictionsCategoryAll: 12,
  predictionsCategoryCrypto: 12,
  predictionsCategoryMacro: 12,
  predictionsCategorySports: 12,
  predictionsCategoryOther: 12,
  predictionsCategoryWatchlist: 14,
  predictionsActivatedBadge: 12,
  predictionsUnactivatedBadge: 14
};

const SIX_LOCALES = ['en', 'de', 'es', 'fr', 'pt', 'ru'] as const;

describe('predictions i18n parity and 360px slot character budgets', () => {
  const en = loadFlatLocale('en');
  const bundles = Object.fromEntries(SIX_LOCALES.map(loc => [loc, loadFlatLocale(loc)])) as Record<
    (typeof SIX_LOCALES)[number],
    Record<string, string>
  >;

  const predKeys = Object.keys(en).filter(
    key => key === 'commandPredictions' || key.startsWith('predictions') || key.startsWith('authReasonPredictions')
  );

  it('includes all Predictions keys across 6 core locales with matching placeholders and zero seed-phrase copy', () => {
    expect(predKeys.length).toBeGreaterThanOrEqual(160);

    for (const key of predKeys) {
      expect(en[key]).not.toMatch(/seed phrase/i);
      const enTokens = extractPlaceholders(en[key]!);
      for (const loc of SIX_LOCALES) {
        const val = bundles[loc][key];
        expect(val).toEqual(expect.any(String));
        expect(val).not.toContain('{{');
        expect(extractPlaceholders(val!)).toEqual(enTokens);
      }
    }
  });

  it('keeps critical UI button, pill, and dock labels within 360px character budgets in 6 locales', () => {
    for (const [key, maxLen] of Object.entries(SLOT_BUDGETS)) {
      for (const loc of SIX_LOCALES) {
        expect((bundles[loc][key] ?? '').length).toBeGreaterThan(0);
        expect((bundles[loc][key] ?? '').length).toBeLessThanOrEqual(maxLen);
      }
    }
  });
});
