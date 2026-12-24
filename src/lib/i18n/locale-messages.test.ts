import i18n from 'i18next';

import { getMessage, getNumberSymbols, init } from './core';
import { updateLocale } from './loading';

jest.mock('lib/platform', () => ({ isExtension: () => false }));

// Each `messages.json` bundle the wallet fetches, keyed by its directory, and how long it takes to arrive.
const bundles: Record<string, { hello: { message: string } }> = {
  en: { hello: { message: 'Hello' } },
  fr: { hello: { message: 'Bonjour' } },
  de: { hello: { message: 'Hallo' } }
};
const fetchDelayMs: Record<string, number> = {};

const setDeviceLanguage = (language: string) =>
  Object.defineProperty(window.navigator, 'language', { value: language, configurable: true });

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: {
      en: { translation: { hello: 'Hello' } },
      fr: { translation: { hello: 'Bonjour' } },
      de: { translation: { hello: 'Hallo' } }
    }
  });
});

beforeEach(() => {
  localStorage.clear();
  Object.keys(fetchDelayMs).forEach(dir => delete fetchDelayMs[dir]);
  global.fetch = jest.fn(async (url: string) => {
    const dir = /_locales\/([^/]+)\//.exec(url)?.[1] ?? '';
    await new Promise(resolve => setTimeout(resolve, fetchDelayMs[dir] ?? 0));
    return { json: async () => JSON.parse(JSON.stringify(bundles[dir])) };
  }) as unknown as typeof fetch;
});

/** The app as it starts: i18next on the saved locale (or the detected one), then core's init. */
const start = async ({ device, saved, detected }: { device: string; saved?: string; detected?: string }) => {
  setDeviceLanguage(device);
  if (saved) localStorage.setItem('locale', saved);
  await i18n.changeLanguage((saved ?? detected ?? device).replace('_', '-'));
  await init();
};

describe('getMessage and the number symbols follow the app language', () => {
  it('reads a saved locale that is also the device language in that language, not the default', async () => {
    await start({ device: 'fr-FR', saved: 'fr' });

    expect(getMessage('hello')).toBe('Bonjour');
  });

  it('switches with the language picked in Settings, without a restart', async () => {
    await start({ device: 'en-US', saved: 'fr' });
    expect(getMessage('hello')).toBe('Bonjour');
    expect(getNumberSymbols().decimal).toBe(',');

    await updateLocale('en');

    expect(getMessage('hello')).toBe('Hello');
    expect(getNumberSymbols().decimal).toBe('.');

    await updateLocale('fr');

    expect(getMessage('hello')).toBe('Bonjour');
    expect(getNumberSymbols().decimal).toBe(',');
  });

  it('keeps the language picked last when an earlier load finishes after it', async () => {
    await start({ device: 'en-US', saved: 'en' });
    // Another page's refresh to French is still fetching its bundle when German is picked here.
    fetchDelayMs.fr = 50;
    localStorage.setItem('locale', 'fr');
    await i18n.changeLanguage('fr');
    const frenchLoad = init();

    await updateLocale('de');
    await frenchLoad;

    expect(getMessage('hello')).toBe('Hallo');
  });

  it('reads the numbers of a detected device language with a region in that language', async () => {
    await start({ device: 'fr-FR', detected: 'fr-FR' });

    expect(getNumberSymbols().decimal).toBe(',');
  });
});
