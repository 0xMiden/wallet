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
const KB_FILES = [
  'index.html',
  'kb.css',
  'kb.js',
  'fonts/Inter-latin.woff2',
  'fonts/GeistMono.woff2',
  'fonts/Fraunces.woff2',
  'fonts/OFL-Fraunces.txt'
];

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
    expect(text).toContain('A public note shows its token, amount, sender and recipient account to anyone.');
  });

  it('has no front matter, inline script, inline style or remote resource', () => {
    expect(html.startsWith('---')).toBe(false);
    expect(html).not.toMatch(/<script\b(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=|<style\b/);
    expect(html).not.toMatch(/\b(?:src|href)="(?:https?:)?\/\/(?!0xmiden\.github\.io|support\.miden\.xyz|github\.com)/);
  });

  it('scopes Retry payout guidance in Payout stuck to Auto accept on', () => {
    const section = html.match(/<section[^>]*id="pending-and-stuck--payout-stuck"[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(section).toContain('Payout stuck');
    const whatToDo = section.match(/<b>What to do\.<\/b>[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(whatToDo).toMatch(/"Retry payout"[^.]*"Auto accept" on/i);
    expect(whatToDo).not.toMatch(/Read the reason,\s*then use "Retry payout"\./);
    expect(whatToDo).toMatch(
      /With "Auto accept" off,[^.]*unfilled part still comes back automatically[^.]*accept the filled part yourself/i
    );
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

  it('has exactly one part index and no hub', () => {
    expect(html.match(/class="spread"/g)).toHaveLength(1);
    expect(html).not.toMatch(/class="(hub|tiles)"/);
  });

  it('puts the contents button in the header', () => {
    const bar = html.match(/<header class="bar">[\s\S]*?<\/header>/)?.[0] ?? '';
    expect(bar).toMatch(/\sdata-pill(?=[\s>])/);
    expect(html.match(/\sdata-pill(?=[\s>])/g)).toHaveLength(1);
  });

  it('keeps the address checksum and prefix unbroken', () => {
    expect(readKb('kb.css').toString('utf8')).toMatch(/\.addr-prefix,\s*\.addr-sum\s*\{[^}]*white-space:\s*nowrap/);
  });

  it('qualifies the validators row with the policy wording', () => {
    const row = html.match(/<tr data-party="validators">[\s\S]*?<\/tr>/)?.[0] ?? '';
    expect(row).toMatch(
      /Each validator can read what you submit; the copy they store is encrypted so that two of them together can open it/
    );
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

  it('indexes visible text with spaces between elements and skips hidden figures', () => {
    document.querySelector<HTMLElement>('[data-search-open]')!.click();
    const q = document.querySelector<HTMLInputElement>('[data-q]')!;
    const items = () => [...document.querySelectorAll('[data-results] li')];
    const snip = (li: Element) => li.querySelector('span')!.textContent ?? '';

    // The review row <span>Amount</span><span>25 USDCx</span> has no text node between
    // the spans, so only a space-joining readable() yields the "Amount 25 USDCx" snippet.
    q.value = '25';
    q.dispatchEvent(new Event('input'));
    const phoneRow = items().find(li => snip(li) === 'Amount 25 USDCx');
    expect(phoneRow).toBeDefined();
    expect(phoneRow!.querySelector('b')!.textContent).toBe('Check what is private');

    // The visible Payout stuck answer stays searchable; the aria-hidden js-skip-index
    // swaps ribbon ("Payout stuck: Retry payout") is dropped before the join.
    q.value = 'Retry payout';
    q.dispatchEvent(new Event('input'));
    expect(items().some(li => li.querySelector('b')!.textContent === 'Payout stuck')).toBe(true);
    expect(items().some(li => snip(li).includes('Payout stuck: Retry payout'))).toBe(false);
    expect(items().some(li => snip(li).includes('PayoutPayout'))).toBe(false);

    document.querySelector<HTMLDialogElement>('[data-palette]')!.close();
  });

  it('marks no chapter current while the hero is in view, and a hash arrival marks its chapter', () => {
    const hero = document.querySelector('.hero')!;
    intersect(hero, true);
    expect(document.querySelectorAll('[data-nav][aria-current]')).toHaveLength(0);
    expect(document.querySelector('[data-pill-label]')!.textContent).toBe('Contents');
    intersect(byId('notes'));
    expect(document.querySelectorAll('[data-nav][aria-current]')).toHaveLength(0);
    arriveAt('#swaps-slippage');
    expect(document.querySelector('.rail [data-nav="swaps"]')!.getAttribute('aria-current')).toBe('true');
    expect(document.querySelector('[data-pill-label]')!.textContent).toBe('Swaps');
  });

  it('shows only data-derived lens items and marks parties with none as not involved', () => {
    const radio = document.querySelector<HTMLInputElement>('input[name="lens"][value="1"]')!;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
    const rows = [...document.querySelectorAll('[data-rows] .lrow')];
    expect(rows).toHaveLength(10);
    const delivery = rows.find(r => r.textContent!.includes('Private-note delivery'))!;
    expect(delivery.textContent).toMatch(/Not involved in this scenario/);
    expect(document.querySelector('[data-rows]')!.textContent).not.toMatch(/(cannot|does not) see/i);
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
      expect(validators.textContent).toMatch(/two of them together can open it/);
      const proving = rows().find(r => r.textContent!.includes('Proving service'))!;
      expect(proving.classList.contains('muted')).toBe(remote[value] === undefined);
      expect(proving.textContent).toMatch(remote[value] ?? /off: proving on your device/);
    }
  });

  it('steps a figure with one Previous, counter and Next row', () => {
    const ctl = document.querySelector('#note-figure .step-ctl')!;
    expect([...ctl.querySelectorAll('.btn')].map(b => b.textContent)).toEqual(['Previous', 'Next']);
    ctl.querySelector<HTMLElement>('[data-n]')!.click();
    expect(ctl.querySelector('.count')!.textContent).toBe('Step 2 of 4');
    expect(document.querySelector('#note-figure')!.getAttribute('data-at')).toBe('1');
    expect(ctl.querySelector('[data-all]')!.textContent).toBe('Show all steps');
  });

  it('collapses a party with more than three lens items behind an expandable button', () => {
    const radio = document.querySelector<HTMLInputElement>('input[name="lens"][value="1"]')!;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
    const more = document.querySelector<HTMLButtonElement>('[data-rows] .more')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(more.parentElement!.querySelectorAll('.fchip[hidden]').length).toBeGreaterThan(0);
    more.click();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(more.parentElement!.querySelectorAll('.fchip[hidden]')).toHaveLength(0);
  });

  it('redacts the sample message on Send to the assistant and restores it on Reset', () => {
    const red = document.querySelector('[data-redact]')!;
    const msg = () => red.querySelector('.msg-before')!.textContent;
    red.querySelector<HTMLElement>('[data-send]')!.click();
    expect(msg()).toMatch(/<AMT_1> USDCx to <CONTACT_1> at <ADDR_1>/);
    expect(red.querySelector('.red-status')!.textContent).toMatch(/^Sent to the AI service: Send <AMT_1>/);
    red.querySelector<HTMLElement>('[data-reset]')!.click();
    expect(msg()).toMatch(/Send 25 USDCx to Maria at mm1ap8/);
  });

  it('flips one address character and keeps the address plain text', () => {
    const addr = document.querySelector('[data-address]')!;
    const plain = addr.querySelector('.addr-sample')!.textContent;
    const flip = addr.querySelector<HTMLElement>('[data-flip]')!;
    flip.click();
    expect(addr.querySelector('.addr-body .fl')).not.toBeNull();
    expect(addr.querySelector('[data-status]')!.textContent).toMatch(/does not match/);
    expect(addr.querySelector('.addr-sample')!.textContent).toHaveLength(plain!.length);
    flip.click();
    expect(addr.querySelector('.addr-sample')!.textContent).toBe(plain);
    expect(addr.querySelector('[data-status]')!.textContent).toBe('Checksum matches');
  });
  it('clears title, progress, and the pending hash when the hero returns', async () => {
    const hero = document.querySelector('.hero')!;
    window.dispatchEvent(new KeyboardEvent('keydown'));
    intersect(hero, false);
    intersect(byId('privacy'));
    window.history.replaceState(null, '', '#top');
    intersect(hero, true);
    expect(document.title).toBe('How Bread works');
    expect(document.documentElement.hasAttribute('data-part')).toBe(false);
    expect(document.querySelector<HTMLElement>('.progress span')!.style.getPropertyValue('--p')).toBe('');
    expect(document.querySelector('[data-pill-label]')!.textContent).toBe('Contents');
    await tick(350);
    expect(window.location.hash).toBe('#top');
  });

  it('activates the chapter that was in the band when the hero leaves', () => {
    const hero = document.querySelector('.hero')!;
    intersect(hero, true);
    intersect(byId('notes'));
    expect(document.querySelectorAll('[data-nav][aria-current]')).toHaveLength(0);
    intersect(hero, false);
    expect(document.querySelector('.rail [data-nav="notes"]')!.getAttribute('aria-current')).toBe('true');
    expect(document.title).toBe('Notes · How Bread works');
  });

  it('ignores a chapter that left the band before the hero leaves', () => {
    const hero = document.querySelector('.hero')!;
    intersect(hero, true);
    intersect(byId('notes'));
    intersect(byId('privacy'));
    intersect(byId('privacy'), false);
    intersect(hero, false);
    expect(document.querySelector('.rail [data-nav="notes"]')!.getAttribute('aria-current')).toBe('true');
    expect(document.querySelector('.rail [data-nav="privacy"]')!.hasAttribute('aria-current')).toBe(false);
  });

  it('names private-note delivery in every non-assistant proving-off statement', () => {
    const offCap =
      'Off: Bread proves on your device, which is slower. Turning it off does not hide payments from your Guardian, the validators or private-note delivery.';
    const onCap =
      'On: an online service makes each proof, so private details leave your device. Your keys stay on your device.';
    const threeParty =
      'Turning it off does not hide payments from your Guardian, the validators or private-note delivery.';
    const twoParty = 'Turning it off does not hide payments from your Guardian or the validators.';
    const del = document.querySelector<HTMLButtonElement>('[data-delegate]')!;
    const cap = document.querySelector('[data-split-cap]')!;
    expect(del.getAttribute('aria-pressed')).toBe('true');

    del.click();
    expect(cap.textContent).toBe(offCap);
    expect(document.querySelector('.split-line')!.textContent).toBe(threeParty);
    expect(document.querySelector('[data-prove-note]')!.textContent).toContain(threeParty);
    expect(byId('proving-setting').nextElementSibling!.textContent).toContain(threeParty);
    const lede = document.querySelector('#proving .lede p:last-child')!;
    expect(lede.textContent).toContain(twoParty);
    expect(lede.textContent).not.toContain(threeParty);

    del.click();
    expect(cap.textContent).toBe(onCap);
  });
});

// The rule that starts at the first `{` at or after `from`, braces balanced.
const blockAt = (css: string, from: number) => {
  const open = css.indexOf('{', from);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(from, i + 1);
  }
  return css.slice(from);
};

describe('knowledge base motion, drawings and header', () => {
  const css = readKb('kb.css').toString('utf8');

  it('keeps motion end frames when the effect cannot run', () => {
    const hero = css.slice(css.indexOf('Default: the final frame'), css.indexOf('@keyframes kbx-pay'));
    expect(hero).toContain('translate(490px, 92px)');
    const at = hero.indexOf('@supports (offset-path:');
    expect(at).toBeGreaterThan(-1);
    const supports = blockAt(hero, at);
    expect(supports).toMatch(/\.js \.scene \.slip\s*\{[^}]*transform: none;[^}]*animation: kbx-pay/);
    expect(hero.replace(supports, '')).not.toContain('transform: none');
    const reduce = blockAt(css, css.indexOf('@media (prefers-reduced-motion: reduce)'));
    const rules = [...reduce.slice(reduce.indexOf('{') + 1).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const stillFlat = rules.filter(
      ([, sel = '', body = '']) => body.includes('transform: none') && /\.packet\b/.test(sel)
    );
    expect(stillFlat).toEqual([]);
  });

  it('normalizes every plate-scene stroke to pathLength 1', () => {
    const doc = new DOMParser().parseFromString(readKb('index.html').toString('utf8'), 'text/html');
    const scenes = [...doc.querySelectorAll('svg.plate-scene')];
    expect(scenes).toHaveLength(5);
    for (const scene of scenes) {
      for (const shape of [...scene.children].filter(c =>
        /^(rect|circle|ellipse|path|line|polyline|polygon)$/.test(c.tagName.toLowerCase())
      )) {
        expect(shape.getAttribute('pathLength')).toBe('1');
      }
    }
  });

  it('includes the top inset in the header height and scroll offsets', () => {
    expect(css).toContain('--bar-h: calc(56px + env(safe-area-inset-top');
    const bars = [...css.matchAll(/\n\.bar \{[^}]*\}/g)].map(([b]) => b);
    expect(bars[0]).toMatch(/height: var\(--bar-h\);/);
    expect(bars.some(b => b.includes('padding-top: env(safe-area-inset-top)'))).toBe(true);
    expect(css).not.toContain('scroll-margin-top: 72px');
    expect(css).not.toContain('max-height: calc(100vh - 88px)');
    expect(css).toContain('scroll-padding-top: calc(var(--bar-h) + 8px)');
    for (const line of css.split('\n').filter(l => l.includes('var(--bar-h)'))) {
      expect(line).not.toContain('env(safe-area-inset-top');
    }
  });
});
