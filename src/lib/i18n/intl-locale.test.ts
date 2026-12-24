import { formatCandleTooltipTime } from 'screens/perps/formatters';

import { appIntlLocale } from './intl-locale';
import { getSavedLocale } from './saving';

jest.mock('./saving', () => ({ getSavedLocale: jest.fn() }));

jest.mock('lib/platform', () => ({ isExtension: () => false }));

describe('appIntlLocale', () => {
  it.each([
    ['de', 'de'],
    ['en_GB', 'en-GB'],
    ['zh_CN', 'zh-CN'],
    ['zh_TW', 'zh-TW']
  ])('gives Intl the app language %s as %s', (saved, tag) => {
    jest.mocked(getSavedLocale).mockReturnValue(saved);

    expect(appIntlLocale()).toBe(tag);
  });

  it('writes a date in the app language rather than the device language', () => {
    jest.mocked(getSavedLocale).mockReturnValue('de');

    // jsdom's device language is English, where this reads "Dec 5, 09:30 AM".
    expect(formatCandleTooltipTime(new Date(2026, 11, 5, 9, 30).getTime())).toBe('5. Dez., 09:30');
  });
});
