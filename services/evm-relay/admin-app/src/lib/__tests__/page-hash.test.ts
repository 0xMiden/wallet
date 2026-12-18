// The tab of the page and a chain in the URL hash. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import { isPageTab, pageHash, parsePageHash } from '../page-hash';

describe('parsePageHash', () => {
  test('no hash, or a hash that names no tab: Overview', () => {
    expect(parsePageHash('')).toEqual({ tab: 'overview', chainId: null });
    expect(parsePageHash('#')).toEqual({ tab: 'overview', chainId: null });
    expect(parsePageHash('#main')).toEqual({ tab: 'overview', chainId: null });
    expect(parsePageHash('#Configuration')).toEqual({ tab: 'overview', chainId: null });
    expect(parsePageHash('#/configuration')).toEqual({ tab: 'overview', chainId: null });
  });

  test('each tab, with or without the #', () => {
    expect(parsePageHash('#overview')).toEqual({ tab: 'overview', chainId: null });
    expect(parsePageHash('#transactions')).toEqual({ tab: 'transactions', chainId: null });
    expect(parsePageHash('configuration')).toEqual({ tab: 'configuration', chainId: null });
  });

  test('a chain after the tab', () => {
    expect(parsePageHash('#configuration/8453')).toEqual({ tab: 'configuration', chainId: 8453 });
    expect(parsePageHash('#overview/1')).toEqual({ tab: 'overview', chainId: 1 });
  });

  test('a chain id that is not a positive integer, or more parts: the tab with no chain', () => {
    for (const chain of ['', '0', '08453', '-1', '1.5', 'base', '1e3', '99999999999999999']) {
      expect(parsePageHash(`#configuration/${chain}`)).toEqual({ tab: 'configuration', chainId: null });
    }
    expect(parsePageHash('#configuration/8453/x')).toEqual({ tab: 'configuration', chainId: null });
    expect(parsePageHash('#configuration/8453/')).toEqual({ tab: 'configuration', chainId: null });
  });
});

describe('pageHash', () => {
  test('a tab, and a tab with a chain; the parse gives them back', () => {
    expect(pageHash('transactions')).toBe('#transactions');
    expect(pageHash('configuration', 42161)).toBe('#configuration/42161');
    expect(parsePageHash(pageHash('configuration', 42161))).toEqual({ tab: 'configuration', chainId: 42161 });
  });

  test('isPageTab', () => {
    expect(isPageTab('overview')).toBe(true);
    expect(isPageTab('chains')).toBe(false);
  });
});
