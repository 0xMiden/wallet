import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { COMMAND_HELP_TOPICS } from './help';
import helpCards from '../../../services/command-ai/src/help-cards.json';

const KB = 'https://0xmiden.github.io/wallet/kb/';
const ANCHORS = [
  'using-bread',
  'how-miden-works',
  'accounts-and-addresses',
  'notes',
  'accepting-payments',
  'declining',
  'pending-and-stuck',
  'privacy',
  'check-what-is-private',
  'proving',
  'guardian',
  'recovery-and-backup',
  'staying-safe',
  'fees-and-usdcx',
  'swaps',
  'bridges',
  'earn',
  'mainnet-and-testnet',
  'bread-assistant',
  'getting-help'
];

const kbPath = (file: string) => join(__dirname, '..', '..', '..', 'docs', 'kb', file);
const readKb = (file: string) => (existsSync(kbPath(file)) ? readFileSync(kbPath(file)) : Buffer.alloc(0));
const KB_FILES = ['index.html', 'kb.css', 'kb.js', 'fonts/Inter-latin.woff2', 'fonts/GeistMono.woff2'];

describe('knowledge base page (docs/kb)', () => {
  const bytes = readKb('index.html');
  const html = bytes.toString('utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id));
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ');

  it.each(KB_FILES)('publishes %s', file => {
    expect(existsSync(kbPath(file))).toBe(true);
  });

  it.each(ANCHORS)('has a chapter section #%s', anchor => {
    expect(html).toMatch(new RegExp(`<section[^>]*\\bid="${anchor}"`));
  });

  it('routes every assistant Read more link to an existing KB anchor', () => {
    for (const { source } of Object.values(COMMAND_HELP_TOPICS)) {
      expect(source.startsWith(`${KB}#`)).toBe(true);
      expect(ids.has(source.slice(KB.length + 1))).toBe(true);
    }
  });

  it('keeps every in-page link pointing at an existing id', () => {
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) expect(ids.has(id)).toBe(true);
  });

  it('contains no em or en dash bytes', () => {
    const has = (buf: Buffer, ch: string) => buf.includes(Buffer.from(ch, 'utf8'));
    const emDash = Buffer.from([0xe2, 0x80, 0x94]).toString('utf8');
    const enDash = Buffer.from([0xe2, 0x80, 0x93]).toString('utf8');
    expect(has(Buffer.from(`a${emDash}b`), emDash)).toBe(true);
    for (const file of ['index.html', 'kb.css', 'kb.js']) {
      expect(has(readKb(file), emDash)).toBe(false);
      expect(has(readKb(file), enDash)).toBe(false);
    }
  });

  it('avoids every phrase the help cards forbid', () => {
    expect(helpCards.forbid.length).toBeGreaterThan(0);
    for (const pattern of helpCards.forbid) expect(text).not.toMatch(new RegExp(pattern, 'i'));
  });

  it('quotes the approved privacy wording verbatim', () => {
    const card = helpCards.cards.find(({ id }) => id === 'privacy_overview');
    expect(card).toBeDefined();
    expect(text).toContain(card!.answer);
  });

  it('has no front matter, inline script, inline style or remote resource', () => {
    expect(html.startsWith('---')).toBe(false);
    expect(html).not.toMatch(/<script\b(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=|<style\b/);
    expect(html).not.toMatch(/\b(?:src|href)="(?:https?:)?\/\/(?!0xmiden\.github\.io|support\.miden\.xyz|github\.com)/);
  });
});
