import { format, formatDistanceStrict } from 'date-fns';

import { LANGUAGES } from 'app/templates/LanguageSettings';

import { getDateFnsLocale } from './core';
import { getSavedLocale } from './saving';

jest.mock('./saving', () => ({ getSavedLocale: jest.fn() }));

jest.mock('lib/platform', () => ({ isExtension: () => false }));

const withLocale = (locale: string) => {
  jest.mocked(getSavedLocale).mockReturnValue(locale);
  return getDateFnsLocale();
};

describe('getDateFnsLocale', () => {
  it.each(LANGUAGES.map(({ code }) => code))('gives %s its own date locale', code => {
    // date-fns codes are BCP 47 (`zh-CN`); Portuguese maps to Brazilian Portuguese, like the bundle.
    expect(withLocale(code).code).toBe({ en: 'en-US', pt: 'pt-BR' }[code] ?? code.replace('_', '-'));
  });

  it('keeps the British English date locale', () => {
    expect(withLocale('en_GB').code).toBe('en-GB');
  });

  it.each([
    ['fr-FR', 'fr'],
    ['de_AT', 'de'],
    ['ja-JP', 'ja'],
    ['pt-PT', 'pt-BR'],
    ['zh-CN', 'zh-CN']
  ])('reads a device tag with a region the wallet has no bundle for (%s) in its language', (tag, code) => {
    expect(withLocale(tag).code).toBe(code);
  });

  it('falls back to American English for a language the wallet does not ship', () => {
    expect(withLocale('nl-NL').code).toBe('en-US');
  });

  it('writes the activity dates and durations in the app language', () => {
    const date = new Date(2026, 11, 5, 9, 30);
    expect(format(date, 'dd MMM yyyy', { locale: withLocale('de') })).toBe('05 Dez. 2026');
    expect(format(date, 'dd MMM yyyy', { locale: withLocale('es') })).toBe('05 dic 2026');
    expect(formatDistanceStrict(date, new Date(2026, 11, 5, 12, 30), { locale: withLocale('tr') })).toBe('3 saat');
    expect(formatDistanceStrict(date, new Date(2026, 11, 5, 12, 30), { locale: withLocale('fr-FR') })).toBe('3 heures');
  });
});
