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
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&amp;/g, '&')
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
    const links = [...html.matchAll(/href="#([^"]+)"/g)].map(([, id]) => id);
    expect(links.length).toBeGreaterThan(0);
    for (const id of links) expect(ids.has(id)).toBe(true);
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

const chapterIds = (page: string) =>
  [...page.matchAll(/<section\b[^>]*>/g)]
    .map(([tag]) => tag)
    .filter(tag => /\bclass="[^"]*\bchapter\b/.test(tag))
    .map(tag => tag.match(/\bid="([^"]+)"/)?.[1] ?? '');
const unlinkedChapterIds = (page: string) => chapterIds(page).filter(id => !page.includes(`href="#${id}"`));

describe('knowledge base chapter links', () => {
  const html = readKb('index.html').toString('utf8');

  it('links every chapter from the page', () => {
    expect(chapterIds(html)).toHaveLength(ANCHORS.length);
    expect(unlinkedChapterIds(html)).toEqual([]);
  });

  it('reports chapters that nothing links to', () => {
    const fixture =
      '<section id="using-bread" class="chapter p1"></section><section id="privacy" class="chapter p3"></section>';
    expect(unlinkedChapterIds(fixture)).toEqual(['using-bread', 'privacy']);
  });

  it('qualifies the validators row with the policy wording', () => {
    const row = html.match(/<tr data-party="validators">[\s\S]*?<\/tr>/)?.[0] ?? '';
    expect(row).toMatch(/stored encrypted; any two validators acting together can decrypt them/);
  });
});

describe('knowledge base page script', () => {
  const observers: { cb: IntersectionObserverCallback; targets: Element[] }[] = [];
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const intersect = (el: Element, isIntersecting = true) => {
    const io = observers.find(o => o.targets.includes(el) && (el.classList.contains('hero') || o.targets.length > 1));
    io!.cb([{ target: el, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
  };
  const byId = (id: string) => document.getElementById(id)!;
  const arriveAt = (hash: string) => {
    window.history.replaceState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  };

  beforeAll(() => {
    const html = readKb('index.html').toString('utf8');
    document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener() {},
      removeEventListener() {}
    })) as never;
    window.IntersectionObserver = class {
      targets: Element[] = [];
      constructor(cb: IntersectionObserverCallback) {
        observers.push({ cb, targets: this.targets });
      }
      observe(el: Element) {
        this.targets.push(el);
      }
      unobserve() {}
      disconnect() {}
    } as never;
    Element.prototype.scrollIntoView = () => {};
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    // Browsers queue the close event as a task after close() returns.
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      setTimeout(() => this.dispatchEvent(new Event('close')));
    };
    // The page script is a classic script with no exports, so run its source directly.
    // eslint-disable-next-line no-new-func
    new Function(readKb('kb.js').toString('utf8'))();
  });

  it('opens the status answer when a status heading is the target', () => {
    arriveAt('#pending-and-stuck--claim-asset-h');
    expect(byId('pending-and-stuck--claim-asset').classList.contains('on')).toBe(true);
    expect(
      document.querySelector('[data-picker] a[href="#pending-and-stuck--claim-asset"]')!.getAttribute('aria-current')
    ).toBe('true');
  });

  it('runs one backdrop close per click however often a dialog opens', async () => {
    const sheet = document.querySelector<HTMLDialogElement>('[data-sheet]')!;
    const pill = document.querySelector<HTMLElement>('[data-pill]')!;
    pill.click();
    sheet.close();
    await tick();
    pill.click();
    const close = jest.spyOn(sheet, 'close');
    sheet.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
    await tick();
  });

  it('leaves focus on the heading a search link opened', async () => {
    document.querySelector<HTMLElement>('[data-search-open]')!.click();
    document.querySelector<HTMLElement>('[data-palette] a[href="#privacy"]')!.click();
    await tick();
    expect(document.activeElement!.id).toBe('privacy-title');
  });

  it('keeps a subsection hash when its chapter becomes active', async () => {
    window.dispatchEvent(new KeyboardEvent('keydown'));
    intersect(byId('how-miden-works'));
    arriveAt('#using-bread-unlock');
    intersect(byId('using-bread'));
    await tick(350);
    expect(window.location.hash).toBe('#using-bread-unlock');
    arriveAt('#privacy');
    intersect(byId('using-bread'));
    intersect(byId('notes'));
    await tick(350);
    expect(window.location.hash).toBe('#notes');
  });

  it('keeps the hero paused while it is offscreen and the tab becomes visible', () => {
    const hero = document.querySelector('.hero')!;
    intersect(hero, false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(hero.classList.contains('paused')).toBe(true);
  });

  it('caps search input at 80 characters', () => {
    const q = document.querySelector<HTMLInputElement>('[data-q]')!;
    expect(q.getAttribute('maxlength')).toBe('80');
    q.value = `${'a'.repeat(80)}Z`;
    q.dispatchEvent(new Event('input'));
    expect(q.value).toHaveLength(80);
  });

  it('keeps the proving service in the lens for bridges and Earn with on-device proving', () => {
    const rows = () => [...document.querySelectorAll('[data-rows] .lrow')];
    const pick = (value: string) => {
      const radio = document.querySelector<HTMLInputElement>(`input[name="lens"][value="${value}"]`)!;
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
    };
    const remote: Record<string, RegExp> = { '3': /bridge withdrawals/, '4': /Earn deposits/ };
    document.querySelector<HTMLElement>('[data-prove]')!.click();
    for (const value of ['0', '1', '2', '3', '4']) {
      pick(value);
      const validators = rows().find(r => r.textContent!.includes('Validators'))!;
      expect(validators.textContent).toMatch(/can decrypt/);
      const proving = rows().find(r => r.textContent!.includes('Proving service'))!;
      expect(proving.classList.contains('muted')).toBe(remote[value] === undefined);
      expect(proving.textContent).toMatch(remote[value] ?? /off: proving on your device/);
    }
  });
});
