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
  perps: 14,
  perpsDeposit: 16,
  perpsWithdraw: 16,
  perpsHistory: 16,
  perpsLong: 12,
  perpsShort: 12,
  perpsCancelOrder: 18,
  perpsMarketFilterAll: 12,
  perpsMarketFilterVolume: 16,
  perpsMarketFilterFunding: 18,
  perpsActivatedBadge: 18,
  perpsUnactivatedBadge: 20
};

describe('perps i18n parity and 360px slot character budgets', () => {
  const en = loadFlatLocale('en');
  const de = loadFlatLocale('de');
  const ru = loadFlatLocale('ru');
  const perpsKeys = Object.keys(en).filter(key => key.startsWith('perps') || key.startsWith('authReasonPerps'));

  it('includes all English perps keys in de and ru with matching placeholders', () => {
    expect(perpsKeys.length).toBe(229);

    for (const key of perpsKeys) {
      const enTokens = extractPlaceholders(en[key]!);
      expect(de[key]).toEqual(expect.any(String));
      expect(ru[key]).toEqual(expect.any(String));
      expect(extractPlaceholders(de[key]!)).toEqual(enTokens);
      expect(extractPlaceholders(ru[key]!)).toEqual(enTokens);
    }
  });

  it('keeps critical UI button, pill, and nav labels within 360px character budgets in en, de, and ru', () => {
    for (const [key, maxLen] of Object.entries(SLOT_BUDGETS)) {
      expect(en[key]?.length).toBeLessThanOrEqual(maxLen);
      expect(de[key]?.length).toBeLessThanOrEqual(maxLen);
      expect(ru[key]?.length).toBeLessThanOrEqual(maxLen);
    }
  });
});
