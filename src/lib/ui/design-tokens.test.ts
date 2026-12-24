import fs from 'fs';
import path from 'path';

import { TRANSACTION_COLORS } from 'app/templates/history/transactionUtils';
import { CARD_COLORS } from 'lib/settings/constants';
import { ARROW_INK, arrowInkFor } from 'screens/generating-transaction/TransactionSummaryBadge';
import { ACCENT_HEX, PRIMARY_HEX } from 'utils/brand-colors';

import { escapeForRegExp, RETIRED_TOKEN_CSS_VARS } from './retired-tokens';

const css = fs.readFileSync(path.join(__dirname, '../../main.css'), 'utf8');
const config = fs.readFileSync(path.join(__dirname, '../../../tailwind.config.ts'), 'utf8');
const tabLayout = fs.readFileSync(path.join(__dirname, '../../app/layouts/TabLayout.tsx'), 'utf8');
const swapIconClass = tabLayout.match(/IconName\.Convert} className="([^"]+)"/)?.[1];

/** The custom properties declared in one top-level block of `@layer base`. */
function themeVars(selector: string): Record<string, string> {
  const layer = css.slice(css.indexOf('@layer base {'));
  const start = layer.indexOf(`  ${selector} {`);
  const end = layer.indexOf('\n  }', start);
  const vars: Record<string, string> = {};
  for (const m of layer.slice(start, end).matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    if (m[1] && m[2]) vars[m[1]] = m[2].trim();
  }
  return vars;
}

function luminance(hex: string): number {
  const match = hex.replace('#', '').match(/../g);
  if (!match || match.length < 3) throw new Error(`not a hex color: ${hex}`);
  const channels = match
    .map(c => parseInt(c, 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function hue(hex: string): number {
  const match = hex.replace('#', '').match(/../g);
  if (!match || match.length < 3) throw new Error(`not a hex color: ${hex}`);
  const [r = 0, g = 0, b = 0] = match.map(c => parseInt(c, 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function contrast(a: string, b: string): number {
  const sorted = [luminance(a), luminance(b)].sort((x, y) => y - x);
  const [hi, lo] = [sorted[0]!, sorted[1]!];
  return (hi + 0.05) / (lo + 0.05);
}

const TOKENS = [
  'page',
  'fill',
  'fill-pressed',
  'metric',
  'hairline',
  'ink',
  'muted',
  'accent-tint',
  'accent-tint-ink',
  'positive-ink',
  'pending-ink',
  'negative-ink',
  'positive-tint',
  'pending-tint',
  'negative-tint',
  'positive-tint-ink',
  'pending-tint-ink',
  'negative-tint-ink',
  'well',
  'lens-raised',
  'lens-muted'
];

describe.each([':root', '.dark'] as const)('design tokens in %s', selector => {
  const vars = themeVars(selector);
  const v = (name: string) => vars[`ds-${name}`];
  const vRequired = (name: string): string => {
    const value = v(name);
    if (!value) throw new Error(`token ds-${name} not defined`);
    return value;
  };

  it('declares every token', () => {
    for (const name of TOKENS) expect(v(name)).toBeDefined();
  });

  it.each([
    ['ink', 'page'],
    ['ink', 'fill'],
    ['muted', 'page'],
    ['muted', 'fill'],
    ['accent-tint-ink', 'accent-tint'],
    ['positive-ink', 'page'],
    ['pending-ink', 'page'],
    ['negative-ink', 'page'],
    // StatusBadge: the ink on its own opaque tint, so the badge reads the same on `page` and `fill`.
    ['positive-tint-ink', 'positive-tint'],
    ['pending-tint-ink', 'pending-tint'],
    ['negative-tint-ink', 'negative-tint'],
    // Signed amounts in Activity rows and detail cards, on `fill` cards and on the page.
    ['positive-tint-ink', 'fill'],
    ['negative-tint-ink', 'fill'],
    ['positive-tint-ink', 'page'],
    ['negative-tint-ink', 'page'],
    // StatusBadge's neutral tone (cancelled, reclaimed, unavailable, not connected).
    ['ink', 'fill-pressed'],
    // The holdings boxes on a token's page.
    ['muted', 'metric'],
    ['ink', 'metric'],
    ['positive-ink', 'metric'],
    ['negative-tint-ink', 'metric'],
    // MarketsLensRail well & raised pill contrast parity.
    ['lens-muted', 'well'],
    ['ink', 'lens-raised']
  ])('%s on %s reads at 4.5:1 or better', (text, surface) => {
    expect(contrast(vRequired(text), vRequired(surface))).toBeGreaterThanOrEqual(4.5);
  });

  // The measured ratios, pinned so a token edit that erodes the margin shows up in review.
  it.each([
    ['positive-tint-ink', 'positive-tint', { ':root': 5.41, '.dark': 7.36 }],
    ['pending-tint-ink', 'pending-tint', { ':root': 5.33, '.dark': 6.91 }],
    ['negative-tint-ink', 'negative-tint', { ':root': 5.17, '.dark': 6.55 }],
    ['ink', 'fill-pressed', { ':root': 8.4, '.dark': 13.11 }]
  ] as const)('status badge %s on %s measures as documented', (text, surface, ratios) => {
    expect(contrast(vRequired(text), vRequired(surface))).toBeCloseTo(ratios[selector], 2);
  });

  // Pending used to share its orange-red with negative. The two tones must now sit apart in hue
  // (a sand and a clay), so the color agrees with the word instead of blurring into it.
  it('keeps the pending and negative badge inks at least 20 degrees apart in hue', () => {
    const diff = Math.abs(hue(vRequired('pending-tint-ink')) - hue(vRequired('negative-tint-ink')));
    expect(Math.min(diff, 360 - diff)).toBeGreaterThanOrEqual(20);
  });

  it('keeps white CTA labels at 3:1 on the brand orange (19px bold is large text)', () => {
    const accentPrimary = vars['accent-primary'];
    if (!accentPrimary) throw new Error('accent-primary not defined');
    expect(contrast('#FFFFFF', accentPrimary)).toBeGreaterThanOrEqual(3);
  });

  it('keeps white CTA labels at 3:1 on the hovered brand orange', () => {
    const accentPrimaryHover = vars['accent-primary-hover'];
    if (!accentPrimaryHover) throw new Error('accent-primary-hover not defined');
    expect(contrast('#FFFFFF', accentPrimaryHover)).toBeGreaterThanOrEqual(3);
  });

  // HistoryView paints every activity glyph white over its token
  // (`[&_path]:fill-pure-white`), so each square is non-text contrast under WCAG
  // 1.4.11 and owes 3:1. Four of the five sat between 2.10 and 2.42:1 and only
  // the faucet was ever looked at; a per-token row is what keeps the next one
  // from shipping the same way. These carry no `ds-` prefix, so they are read
  // straight off `vars`.
  //
  // HistoryView is no longer the only consumer: the transaction summary badge
  // paints white strokes on a disc filled with four of these five (every one but
  // the faucet), so this set is what BOTH owe, and neither can be lowered alone.
  it.each(['tx-received', 'tx-sent', 'tx-swap', 'tx-earn', 'tx-faucet'])(
    'keeps the white activity glyph at 3:1 on %s',
    token => {
      // RESOLVED, not as declared: these alias the action colours in `:root`, so reading the
      // declaration would compare a `var(--...)` string and pass on anything. The alias is exactly
      // what has to be checked - an action colour that flips light in one theme lands here.
      expect(contrast('#FFFFFF', resolved(selector, token))).toBeGreaterThanOrEqual(3);
    }
  );
});

it('maps every token to a Tailwind color', () => {
  for (const name of TOKENS) {
    // Escaped through the shared helper like every other regex built from a token name: a future
    // dotted name would otherwise make `.` match any character and this would PASS against a typo'd
    // config key, which is the silent direction.
    const escaped = escapeForRegExp(name);
    expect(config).toMatch(new RegExp(`'?${escaped}'?: 'var\\(--ds-${escaped}\\)'`));
  }
});

describe.each([':root', '.dark'] as const)('Command launcher in %s', selector => {
  it.each(['rest', 'hover', 'press', 'focus'])('keeps fixed ink at 4.5:1 on fixed fill in %s', () => {
    const vars = themeVars(selector);
    expect(vars['ds-launcher-fill']).toBe('#e77537');
    expect(vars['ds-launcher-ink']).toBe('#191919');
    expect(contrast(vars['ds-launcher-ink']!, vars['ds-launcher-fill']!)).toBeGreaterThanOrEqual(4.5);
    expect(config).toContain("'launcher-fill': 'var(--ds-launcher-fill)'");
    expect(config).toContain("'launcher-ink': 'var(--ds-launcher-ink)'");
  });
});

describe('Command launcher Devnet alias isolation', () => {
  it('does not use the Devnet accent override for the launcher', () => {
    expect(config).toContain("'launcher-fill': 'var(--ds-launcher-fill)'");
    expect(config).toContain("'launcher-ink': 'var(--ds-launcher-ink)'");
  });
});

describe.each([':root', '.dark'] as const)('legacy muted text in %s', selector => {
  it('matches the design system muted color', () => {
    const vars = themeVars(selector);
    expect(vars['color-text-muted']).toBe('var(--ds-muted)');
  });
});

describe('retired legacy surfaces', () => {
  // The "still declared in tailwind.config.ts" half is owned by retired-tokens.test.ts, driven off
  // the shared RETIRED_COLOUR_TOKENS list. This one case stays because it is NOT subsumed: the
  // survivor scans `gray:` blocks and the quoted flat form, while this is a file-wide line-anchored
  // check on the specific retired VALUES, and the two are incomparable.
  it('no longer defines the gray-25 / gray-50 surfaces', () => {
    expect(config).not.toMatch(/^\s*(25|50): 'var\(--color-surface-(secondary|tertiary)\)'/m);
  });

  it.each([':root', '.dark'] as const)('declares none of the retired surface vars in %s', selector => {
    const vars = themeVars(selector);
    // Driven off the shared list, so retiring a ninth token cannot leave its variable unchecked.
    // The list previously lived here as a literal, which is why the module docstring claiming two
    // consumers was false: this suite maintained its own parallel copy.
    for (const name of Object.values(RETIRED_TOKEN_CSS_VARS)) {
      expect(vars[name]).toBeUndefined();
    }
  });
});

describe('legacy ink', () => {
  it.each([':root', '.dark'] as const)('aliases the legacy black to ink in %s', selector => {
    const vars = themeVars(selector);
    // `color-text-secondary` moved into the shared iteration above; this case keeps the live
    // alias fact, which no retired-token list can carry.
    expect(vars['color-text-primary']).toBe('var(--ds-ink)');
  });

  it('still routes the legacy black through that aliased var', () => {
    expect(config).toMatch(/\bblack: 'var\(--color-text-primary\)'/);
  });
});

/** `#rrggbb` or `rgba(r, g, b, a)` as [r, g, b, alpha]. */
function rgba(value: string): [number, number, number, number] {
  const fn = value.match(/rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)/);
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3]), Number(fn[4])];
  const hex = value.replace('#', '').match(/../g);
  if (!hex || hex.length < 3) throw new Error(`not a color: ${value}`);
  return [parseInt(hex[0]!, 16), parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), 1];
}

/** `top` painted over the opaque `bottom`, as the browser composites it (sRGB). */
function over(top: string, bottom: string): string {
  const [r, g, b, a] = rgba(top);
  const [br, bg, bb] = rgba(bottom);
  return `#${[r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a)]
    .map(c => Math.round(c).toString(16).padStart(2, '0'))
    .join('')}`;
}

// The five card colors are BRAND colors: they never shift for contrast. Readability on them comes
// from the type instead, and this pins both halves of that rule.
describe('card colors are the brand colors', () => {
  const BRAND: Record<string, string> = {
    slate: '#777386',
    orange: '#e77537',
    blue: '#607c92',
    green: '#778c72',
    purple: '#847595'
  };
  const vars = themeVars(':root');

  it.each(Object.entries(BRAND))('light %s is exactly %s', (color, hex) => {
    expect(vars[`card-${color}`]?.toLowerCase()).toBe(hex);
  });
});

// The Home balance card draws its text in `surface-balance-fg` on the account's card color. Light
// mode paints the card solid; dark mode paints it at 50% over the page (`dark:bg-card-*\/50` on
// `app-bg`). What each text needs depends on its size (WCAG 1.4.3):
// - the amount (40-56px extrabold) and the currency (22px bold) are large text: 3:1 on the bare
//   color. White on the brand orange is 3.0:1, which is why they may never shrink below 18.66px bold.
// - the label (15px bold) sits on the bare color too, by choice: the card keeps its plain brand
//   color, so in light mode it falls under 4.5:1 on every color but slate. Not pinned.
// - the footer (13px bold) sits on `surface-balance-footer`, which clears 4.5:1 on every color but
//   light orange (4.47:1, accepted under rule 7). Pinned below.
// - the change pill (14px) is small text: 4.5:1 on `surface-balance-pill` over the color.
describe.each([':root', '.dark'] as const)('balance card ink on every card color in %s', selector => {
  const vars = themeVars(selector);
  const need = (name: string): string => {
    const value = vars[name];
    if (!value) throw new Error(`--${name} not defined in ${selector}`);
    return value;
  };
  // What the text actually sits on: the solid color in light mode, half of it over the page in dark.
  const card = (color: string): string => {
    const [r, g, b] = rgba(need(`card-${color}`));
    return selector === ':root' ? need(`card-${color}`) : over(`rgba(${r}, ${g}, ${b}, 0.5)`, need('color-app-bg'));
  };

  it.each(CARD_COLORS)('%s carries the large amount and currency at 3:1 on the bare color', color => {
    expect(contrast(need('surface-balance-fg'), card(color))).toBeGreaterThanOrEqual(3);
  });

  // The footer's well: 4.5:1 everywhere but light orange, held to its documented 4.47:1 (4.468 unrounded).
  it.each(CARD_COLORS)('%s carries the footer on its well', color => {
    const floor = selector === ':root' && color === 'orange' ? 4.46 : 4.5;
    expect(
      contrast(need('surface-balance-fg'), over(need('surface-balance-footer'), card(color)))
    ).toBeGreaterThanOrEqual(floor);
  });

  it.each(CARD_COLORS)('%s carries the change pill at 4.5:1', color => {
    expect(
      contrast(need('surface-balance-fg'), over(need('surface-balance-pill'), card(color)))
    ).toBeGreaterThanOrEqual(4.5);
  });
});

/** A custom property's value in a theme, `var(--x)` chains followed: `.dark` sits on the same root
 * element as `:root`, so it overrides `:root` and an alias declared once resolves per theme. */
function resolved(selector: ':root' | '.dark', name: string): string {
  const vars = selector === ':root' ? themeVars(':root') : { ...themeVars(':root'), ...themeVars('.dark') };
  let value = vars[name];
  for (let hops = 0; value?.startsWith('var(--') && hops < 5; hops++) value = vars[value.slice(6, -1)];
  if (!value) throw new Error(`--${name} does not resolve in ${selector}`);
  return value;
}

// Home's five actions each take one account card colour; the tab's icon and its flow's accent are
// that one colour (references/design-system.md, "Action colours").
const ACTION_CARD = [
  ['overview', 'orange'],
  ['send', 'blue'],
  ['receive', 'green'],
  ['earn', 'slate'],
  ['swap', 'purple']
] as const;
const FLOWS = ['send', 'receive', 'earn', 'swap'] as const;
const PERPS_THEME_COLORS = {
  ':root': {
    perps: '#477c82',
    tint: '#e9eff0',
    ink: '#3a696e',
    on: '#ffffff',
    tx: '#477c82'
  },
  '.dark': {
    perps: '#94c4ca',
    tint: '#282e2e',
    ink: '#94c4ca',
    on: '#191919',
    tx: '#6d989d'
  }
} as const;
const PREDICTIONS_THEME_COLORS = {
  ':root': {
    predictions: '#5b5bd6',
    tint: '#ebebfa',
    ink: '#4747b8',
    on: '#ffffff',
    tx: '#5b5bd6',
    yesBg: '#2f7236',
    yesOn: '#ffffff',
    noBg: '#b83227',
    noOn: '#ffffff'
  },
  '.dark': {
    predictions: '#9ea2ff',
    tint: '#292935',
    ink: '#9ea2ff',
    on: '#191919',
    tx: '#6266d6',
    yesBg: '#82c48c',
    yesOn: '#191919',
    noBg: '#f27469',
    noOn: '#191919'
  }
} as const;
const PACKET_THEME_COLORS = {
  ':root': {
    packet: '#b53528',
    tint: '#f6e7e5',
    ink: '#9c2b20',
    on: '#ffffff',
    tx: '#b53528'
  },
  '.dark': {
    packet: '#f08a78',
    tint: '#332724',
    ink: '#f08a78',
    on: '#191919',
    tx: '#c94436'
  }
} as const;

describe('action colours', () => {
  const root = themeVars(':root');

  it.each(ACTION_CARD)('%s is the %s card colour', (action, card) => {
    expect(root[`action-${action}`]).toBe(`var(--card-${card})`);
  });

  it.each(FLOWS)('the %s flow accent, its tint and its ink alias the action tokens', flow => {
    expect(root[`accent-${flow}`]).toBe(`var(--action-${flow})`);
    expect(root[`accent-${flow}-tint`]).toBe(`var(--action-${flow}-tint)`);
    expect(root[`accent-${flow}-ink`]).toBe(`var(--action-${flow}-ink)`);
  });

  it('draws every action in exactly its brand card colour, in both themes', () => {
    const brand = {
      ':root': { overview: '#e77537', send: '#607c92', receive: '#778c72', earn: '#777386', swap: '#847595' },
      '.dark': { overview: '#e77537', send: '#91acc1', receive: '#a8bba3', earn: '#777386', swap: '#beacd2' }
    } as const;
    for (const selector of [':root', '.dark'] as const) {
      for (const [action] of ACTION_CARD) {
        expect(resolved(selector, `action-${action}`).toLowerCase()).toBe(brand[selector][action]);
      }
    }
  });

  it.each([
    ['sent', 'send'],
    ['received', 'receive'],
    ['swap', 'swap'],
    ['earn', 'earn']
  ])('draws the %s activity icon in the %s action colour, and keeps its own value in dark', (row, action) => {
    expect(root[`tx-${row}`]).toBe(`var(--action-${action})`);
    // The square paints a WHITE glyph, so it owes 3:1 (pinned above, resolved). The card colours it
    // aliases flip to pastels in dark (2.04:1 to 2.37:1 against white), so the activity token takes
    // its own darker value there rather than following them. That is the one place the row and its
    // tab deliberately differ, and why this token is not simply an alias in both themes.
    expect(themeVars('.dark')[`tx-${row}`]).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('keeps dark flow accents tied to their action tokens', () => {
    const dark = themeVars('.dark');
    for (const flow of FLOWS) {
      expect(dark[`accent-${flow}`]).toBeUndefined();
      expect(dark[`accent-${flow}-tint`]).toBe(flow === 'send' ? 'var(--action-send-tint)' : undefined);
      expect(dark[`accent-${flow}-ink`]).toBeUndefined();
    }
  });

  // The tab sets the colour with `text-action-*`; a hex baked into the glyph would override it.
  it.each(['wallet', 'send-new', 'receive-new', 'earn', 'convert'])(
    'draws the %s action glyph in currentColor',
    icon => {
      const svg = fs.readFileSync(path.join(__dirname, `../../app/icons/v2/${icon}.svg`), 'utf8');
      expect(svg).toContain('currentColor');
      expect(svg.replace(/xmlns="[^"]*"/, '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  );

  it.each(ACTION_CARD)('maps action-%s to a Tailwind color', action => {
    expect(config).toContain(`'action-${action}': 'var(--action-${action})'`);
  });

  // Only a FLOW has a tint and an ink: they exist for a flow's surfaces and its text. Overview is a
  // tab colour and nothing else, so it carries the bare colour alone - a pair nothing reads is a
  // pair nothing can keep honest.
  it.each(FLOWS)("maps action-%s's tint and ink to Tailwind colors", flow => {
    expect(config).toContain(`'action-${flow}-tint': 'var(--action-${flow}-tint)'`);
    expect(config).toContain(`'action-${flow}-ink': 'var(--action-${flow}-ink)'`);
  });
});

// An action colour is a brand colour and is never darkened for contrast (references/design-system.md,
// "Action colours"). As a glyph (a tab icon, a chevron, the processing spinner, a border) it needs
// 3:1 on what it sits on; as text (Max, the Receive link, a route label) it is drawn in its `-ink`,
// which needs 4.5:1.
describe.each([':root', '.dark'] as const)('action colour contrast in %s', selector => {
  const value = (name: string) => resolved(selector, name);

  it.each(FLOWS)('%s tint is the colour at 12%% over the page', action => {
    const [r, g, b] = rgba(value(`action-${action}`));
    expect(value(`action-${action}-tint`)).toBe(over(`rgba(${r}, ${g}, ${b}, 0.12)`, value('ds-page')));
  });

  it.each(ACTION_CARD)('%s draws its tab icon at 3:1 on the action bar (page, and the raised bubble)', action => {
    for (const surface of ['ds-page', 'ds-raised']) {
      expect(contrast(value(`action-${action}`), value(surface))).toBeGreaterThanOrEqual(3);
    }
  });

  it('Swap tab glyph clears 3:1 on every tab surface', () => {
    const token = swapIconClass?.match(/(?:^|\s)text-([\w-]+)/)?.[1];
    if (!token) throw new Error('Convert tab icon has no text colour class');
    for (const surface of ['ds-page', 'ds-raised', 'ds-action-bar']) {
      expect(contrast(value(token), value(surface))).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(FLOWS)('%s draws its flow glyphs at 3:1 on page, fill and its own tint', action => {
    for (const surface of ['ds-page', 'ds-fill', `action-${action}-tint`]) {
      expect(contrast(value(`action-${action}`), value(surface))).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(FLOWS)('%s ink reads as text at 4.5:1 on page, fill and its own tint', action => {
    for (const surface of ['ds-page', 'ds-fill', `action-${action}-tint`]) {
      expect(contrast(value(`action-${action}-ink`), value(surface))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// A glyph, the toggle thumb or the 19px bold CTA label on a flow's fill is drawn in the flow's
// on-colour and needs 3:1. Small text in a flow's colour (the network pill) takes the ink on the tint
// instead: no one on-colour reads at 4.5:1 on every fill.
const FLOW_FILLS = [
  ['brand', 'accent-primary'],
  ['send', 'accent-send'],
  ['receive', 'accent-receive'],
  ['earn', 'accent-earn'],
  ['swap', 'accent-swap'],
  ['perps', 'accent-perps'],
  ['predictions', 'accent-predictions']
] as const;

describe.each([':root', '.dark'] as const)('flow on-colours in %s', selector => {
  const value = (name: string) => resolved(selector, name);

  it.each(FLOW_FILLS)('%s draws on its fill at 3:1', (flow, fill) => {
    expect(contrast(value(`accent-${flow}-on`), value(fill))).toBeGreaterThanOrEqual(3);
  });

  it.each(FLOWS)('%s ink reads at 4.5:1 on its own tint', flow => {
    expect(contrast(value(`accent-${flow}-ink`), value(`accent-${flow}-tint`))).toBeGreaterThanOrEqual(4.5);
  });
});

it.each(FLOW_FILLS)('maps accent-%s-on to a Tailwind color', flow => {
  expect(config).toContain(`'accent-${flow}-on': 'var(--accent-${flow}-on)'`);
});

// The QR palette. The modules are always drawn on a white tile, so these five never flip with the
// theme: they are the light card colors, pinned.
describe('QR palette', () => {
  const light = themeVars(':root');
  const dark = themeVars('.dark');
  const NAMES = ['qr-slate', 'qr-orange', 'qr-blue', 'qr-green', 'qr-purple'] as const;

  it.each(NAMES)('%s matches its light card color', name => {
    expect(light[name]).toBe(light[name.replace('qr-', 'card-')]);
  });

  it.each(NAMES)('%s is not redeclared in dark mode', name => {
    expect(dark[name]).toBeUndefined();
  });

  it.each(NAMES)('%s stays scannable on the white tile (3:1 or better)', name => {
    expect(contrast(light[name]!, '#FFFFFF')).toBeGreaterThanOrEqual(3);
  });
});

// The summary badge draws its arrow in an ink it derives from the fill, so every spelling a caller
// can pass must be an explicit ARROW_INK entry - not merely fall through to the white default by
// accident - and must read at 3:1 under that ink in both themes. This inventory is independent of
// ARROW_INK's own keys: the action, tx and accent aliases of send, receive, swap and earn, the
// faucet rose's var() and hex spellings, and the bridge/guardian slate. A spelling the table drops
// fails this test instead of silently vanishing from it.
const BADGE_FILL_ALIASES = [
  'var(--action-send)',
  'var(--tx-sent)',
  'var(--accent-send)',
  'var(--action-receive)',
  'var(--tx-received)',
  'var(--accent-receive)',
  'var(--action-swap)',
  'var(--tx-swap)',
  'var(--accent-swap)',
  'var(--action-earn)',
  'var(--tx-earn)',
  'var(--accent-earn)',
  'var(--tx-faucet)',
  '#ba839f',
  'var(--tx-bridge)',
  'var(--action-perps)',
  'var(--tx-perps)',
  'var(--accent-perps)',
  'var(--action-predictions)',
  'var(--tx-predictions)',
  'var(--accent-predictions)'
] as const;

it.each(BADGE_FILL_ALIASES)('%s is an explicit ARROW_INK entry', fill => {
  expect(Object.prototype.hasOwnProperty.call(ARROW_INK, fill)).toBe(true);
});

describe.each([':root', '.dark'] as const)('summary badge arrow in %s', selector => {
  const color = (value: string) => (value.startsWith('var(--') ? resolved(selector, value.slice(6, -1)) : value);

  it.each([...BADGE_FILL_ALIASES, ...Object.values(TRANSACTION_COLORS)])(
    'draws its arrow at 3:1 on the %s fill',
    fill => {
      expect(contrast(color(arrowInkFor(fill)), color(fill))).toBeGreaterThanOrEqual(3);
    }
  );
});

// On testnet the primary accent is blue, so the network reads at a glance (#1874). The overrides sit on
// the root element beside `.dark`, so each theme carries its own pair.
describe.each([':root', '.dark'] as const)('testnet accent in %s', selector => {
  const testnet = themeVars(`${selector}[data-network='testnet']`);
  const need = (name: string) => {
    const value = testnet[name];
    if (!value) throw new Error(`--${name} not overridden for testnet in ${selector}`);
    return value;
  };

  it('turns the primary accent blue', () => {
    for (const name of ['accent-primary', 'accent-primary-hover', 'ds-accent-tint', 'ds-accent-tint-ink']) {
      const h = hue(need(name));
      expect(h).toBeGreaterThanOrEqual(200);
      expect(h).toBeLessThanOrEqual(240);
    }
  });

  it('keeps white CTA labels at 3:1 on the blue and its hover', () => {
    expect(contrast('#FFFFFF', need('accent-primary'))).toBeGreaterThanOrEqual(3);
    expect(contrast('#FFFFFF', need('accent-primary-hover'))).toBeGreaterThanOrEqual(3);
  });

  it('keeps the banner ink at 4.5:1 on its tint', () => {
    expect(contrast(need('ds-accent-tint-ink'), need('ds-accent-tint'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('testnet accent reaches the dApp load retry button', () => {
  it('uses the primary ramp, which follows the network, not the fixed orange ramp', () => {
    const dappActive = fs.readFileSync(path.join(__dirname, '../../app/pages/Browser/DappActive.tsx'), 'utf8');
    const retry = dappActive.match(/className="([^"]+)"\s*>\s*\{t\('retry'\)\}/)?.[1];
    expect(retry).toContain('bg-primary-500');
    expect(retry).not.toMatch(/orange/);
  });

  it('gives the dApp confirmation deny button the shared Secondary button, never the fixed orange ramp', () => {
    const modal = fs.readFileSync(path.join(__dirname, '../../app/pages/Browser/DappConfirmationModal.tsx'), 'utf8');
    // Each deny is a `<Button ... data-testid="dapp-confirmation-deny">`: take the props from the tag's opening.
    const denies = [...modal.matchAll(/<Button\b((?:(?!<Button\b)[^>])*?)data-testid="dapp-confirmation-deny"/gs)].map(
      m => m[1]
    );
    expect(denies.length).toBeGreaterThan(0);
    for (const deny of denies) {
      expect(deny).toContain('variant={ButtonVariant.Secondary}');
      expect(deny).not.toMatch(/orange/);
    }
  });
});

describe('testnet recolors the Tailwind primary ramp', () => {
  const rampNames = [
    'primary-50',
    'primary-500',
    'primary-600',
    'primary-disabled',
    'primary-orange',
    'primary-orange-light',
    'primary-orange-dark',
    'primary-orange-lighter',
    'primary-orange-darker'
  ];

  it('turns every ramp variable blue on the light root', () => {
    const testnet = themeVars(":root[data-network='testnet']");
    for (const name of rampNames) {
      expect(testnet[name]).toBeDefined();
      const h = hue(testnet[name]!);
      expect(h).toBeGreaterThanOrEqual(200);
      expect(h).toBeLessThanOrEqual(240);
    }
  });

  it('keeps primary text readable at 4.5:1 on the dark surface', () => {
    const dark = themeVars(".dark[data-network='testnet']");
    const surface = themeVars('.dark')['color-surface-solid']!;
    expect(contrast(dark['primary-500']!, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['primary-orange']!, surface)).toBeGreaterThanOrEqual(4.5);
  });

  it('turns the dark disabled fill blue', () => {
    const h = hue(themeVars(".dark[data-network='testnet']")['primary-disabled-dark']!);
    expect(h).toBeGreaterThanOrEqual(200);
    expect(h).toBeLessThanOrEqual(240);
  });

  it('keeps the orange default in the stylesheet', () => {
    expect(themeVars(':root')['primary-500']).toBe('#e77537');
  });

  // Tailwind resolves the config at build time: outside a devnet build the ramp must read the variables above.
  const tailwindColors = (network: string | undefined) => {
    const previous = process.env.MIDEN_NETWORK;
    if (network === undefined) delete process.env.MIDEN_NETWORK;
    else process.env.MIDEN_NETWORK = network;
    try {
      let colors: Record<string, any> = {};
      jest.isolateModules(() => {
        colors = require('../../../tailwind.config').default.theme.colors;
      });
      return colors;
    } finally {
      if (previous === undefined) delete process.env.MIDEN_NETWORK;
      else process.env.MIDEN_NETWORK = previous;
    }
  };

  it.each([undefined, 'testnet', 'mainnet'])('reads every ramp color from a variable in a %s build', network => {
    const colors = tailwindColors(network);
    expect(colors.primary).toEqual({
      50: 'var(--primary-50)',
      500: 'var(--primary-500)',
      600: 'var(--primary-600)'
    });
    expect(colors['primary-orange']).toBe('var(--primary-orange)');
    expect(colors['primary-orange-dark']).toBe('var(--primary-orange-dark)');
    expect(colors['primary-disabled']).toEqual({
      DEFAULT: 'var(--primary-disabled)',
      dark: 'var(--primary-disabled-dark)'
    });
  });

  it('keeps the fixed slate ramp in a devnet build', () => {
    const colors = tailwindColors('devnet');
    expect(colors.primary[500]).toBe('#7286A0');
    expect(colors['primary-orange']).toBe('#8A9DB5');
    expect(colors['primary-disabled'].DEFAULT).toBe('#C4CCD7');
  });

  it('hands inline-style consumers the live accent variable outside a devnet build', () => {
    expect(PRIMARY_HEX).toBe('var(--accent-primary)');
    expect(ACCENT_HEX).toBe('var(--accent-primary)');
  });
});

describe('perps flow colours', () => {
  const root = themeVars(':root');
  const dark = themeVars('.dark');

  it('draws the perps tab glyph in currentColor without hardcoded hexes', () => {
    const svg = fs.readFileSync(path.join(__dirname, '../../app/icons/v2/perps.svg'), 'utf8');
    expect(svg).toContain('currentColor');
    expect(svg.replace(/xmlns="[^"]*"/, '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('wires action-perps, accent-perps, and tx-perps CSS vars and Tailwind tokens', () => {
    for (const token of [
      'action-perps',
      'action-perps-tint',
      'action-perps-ink',
      'accent-perps',
      'accent-perps-tint',
      'accent-perps-ink',
      'accent-perps-on',
      'tx-perps'
    ]) {
      expect(config).toContain(`'${token}': 'var(--${token})'`);
    }

    expect(root['accent-perps']).toBe('var(--action-perps)');
    expect(root['accent-perps-tint']).toBe('var(--action-perps-tint)');
    expect(root['accent-perps-ink']).toBe('var(--action-perps-ink)');
    expect(root['tx-perps']).toBe('var(--action-perps)');

    expect(dark['accent-perps']).toBeUndefined();
    expect(dark['accent-perps-tint']).toBeUndefined();
    expect(dark['accent-perps-ink']).toBeUndefined();
    expect(dark['action-perps-ink']).toBe('var(--action-perps)');
    expect(dark['tx-perps']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each([':root', '.dark'] as const)('holds exact Perps palette and WCAG AA contrast in %s', selector => {
    const value = (name: string) => resolved(selector, name);
    const expected = PERPS_THEME_COLORS[selector];

    expect(value('action-perps').toLowerCase()).toBe(expected.perps);
    expect(value('action-perps-ink').toLowerCase()).toBe(expected.ink);
    expect(value('accent-perps-on').toLowerCase()).toBe(expected.on);
    expect(value('tx-perps').toLowerCase()).toBe(expected.tx);

    const [r, g, b] = rgba(value('action-perps'));
    expect(value('action-perps-tint')).toBe(over(`rgba(${r}, ${g}, ${b}, 0.12)`, value('ds-page')));

    for (const surface of ['ds-page', 'ds-raised', 'ds-action-bar', 'ds-fill', 'action-perps-tint']) {
      expect(contrast(value('action-perps'), value(surface))).toBeGreaterThanOrEqual(3);
    }

    for (const surface of ['ds-page', 'ds-fill', 'action-perps-tint']) {
      expect(contrast(value('action-perps-ink'), value(surface))).toBeGreaterThanOrEqual(4.5);
    }

    expect(contrast('#FFFFFF', value('tx-perps'))).toBeGreaterThanOrEqual(3);
  });
});

describe('predictions flow colours', () => {
  const root = themeVars(':root');
  const dark = themeVars('.dark');

  it('draws the predictions glyph in currentColor without hardcoded hexes', () => {
    const svg = fs.readFileSync(path.join(__dirname, '../../app/icons/v2/predictions.svg'), 'utf8');
    expect(svg).toContain('currentColor');
    expect(svg.replace(/xmlns="[^"]*"/, '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('wires action-predictions, accent-predictions, tx-predictions, and outcome tokens', () => {
    for (const token of [
      'action-predictions',
      'action-predictions-tint',
      'action-predictions-ink',
      'accent-predictions',
      'accent-predictions-tint',
      'accent-predictions-ink',
      'accent-predictions-on',
      'tx-predictions',
      'predictions-yes-bg',
      'predictions-yes-on',
      'predictions-no-bg',
      'predictions-no-on'
    ]) {
      expect(config).toContain(`'${token}': 'var(--${token})'`);
    }

    expect(root['accent-predictions']).toBe('var(--action-predictions)');
    expect(root['accent-predictions-tint']).toBe('var(--action-predictions-tint)');
    expect(root['accent-predictions-ink']).toBe('var(--action-predictions-ink)');
    expect(root['tx-predictions']).toBe('var(--action-predictions)');

    expect(dark['accent-predictions']).toBeUndefined();
    expect(dark['accent-predictions-tint']).toBeUndefined();
    expect(dark['accent-predictions-ink']).toBeUndefined();
    expect(dark['action-predictions-ink']).toBe('var(--action-predictions)');
    expect(dark['tx-predictions']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each([':root', '.dark'] as const)('holds exact Predictions palette and WCAG AA contrast in %s', selector => {
    const value = (name: string) => resolved(selector, name);
    const expected = PREDICTIONS_THEME_COLORS[selector];

    expect(value('action-predictions').toLowerCase()).toBe(expected.predictions);
    expect(value('action-predictions-ink').toLowerCase()).toBe(expected.ink);
    expect(value('accent-predictions-on').toLowerCase()).toBe(expected.on);
    expect(value('tx-predictions').toLowerCase()).toBe(expected.tx);
    expect(value('predictions-yes-bg').toLowerCase()).toBe(expected.yesBg);
    expect(value('predictions-yes-on').toLowerCase()).toBe(expected.yesOn);
    expect(value('predictions-no-bg').toLowerCase()).toBe(expected.noBg);
    expect(value('predictions-no-on').toLowerCase()).toBe(expected.noOn);

    const [r, g, b] = rgba(value('action-predictions'));
    expect(value('action-predictions-tint')).toBe(over(`rgba(${r}, ${g}, ${b}, 0.12)`, value('ds-page')));

    for (const surface of ['ds-page', 'ds-raised', 'ds-action-bar', 'ds-fill', 'action-predictions-tint']) {
      expect(contrast(value('action-predictions'), value(surface))).toBeGreaterThanOrEqual(3);
    }

    for (const surface of ['ds-page', 'ds-fill', 'action-predictions-tint']) {
      expect(contrast(value('action-predictions-ink'), value(surface))).toBeGreaterThanOrEqual(4.5);
    }

    expect(contrast(value('predictions-yes-on'), value('predictions-yes-bg'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(value('predictions-no-on'), value('predictions-no-bg'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#FFFFFF', value('tx-predictions'))).toBeGreaterThanOrEqual(3);
  });
});

describe('seasonal rewards tier & streak tokens', () => {
  it.each([':root', '.dark'] as const)('passes WCAG AA >= 4.5:1 contrast in %s', selector => {
    const value = (name: string) => resolved(selector, name);
    const page = value('ds-page');
    const fill = value('ds-fill');

    for (const tier of ['starter', 'bronze', 'silver', 'gold', 'obsidian'] as const) {
      const ink = value(`tier-${tier}-ink`);
      const tint = value(`tier-${tier}-tint`);
      const accent = value(`tier-${tier}-accent`);
      expect(contrast(ink, tint)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ink, page)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(accent, page)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(accent, fill)).toBeGreaterThanOrEqual(4.5);
    }

    const streakInk = value('rewards-streak-ink');
    const streakTint = value('rewards-streak-tint');
    expect(contrast(streakInk, streakTint)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(streakInk, page)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(streakInk, fill)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('packet flow colours', () => {
  const root = themeVars(':root');
  const dark = themeVars('.dark');

  it('wires action-packet, accent-packet, and tx-packet CSS vars and Tailwind tokens', () => {
    for (const token of [
      'action-packet',
      'action-packet-tint',
      'action-packet-ink',
      'accent-packet',
      'accent-packet-tint',
      'accent-packet-ink',
      'accent-packet-on',
      'tx-packet'
    ]) {
      expect(config).toContain(`'${token}': 'var(--${token})'`);
    }

    expect(root['accent-packet']).toBe('var(--action-packet)');
    expect(root['accent-packet-tint']).toBe('var(--action-packet-tint)');
    expect(root['accent-packet-ink']).toBe('var(--action-packet-ink)');
    expect(root['tx-packet']).toBe('var(--action-packet)');

    expect(dark['accent-packet']).toBeUndefined();
    expect(dark['accent-packet-tint']).toBeUndefined();
    expect(dark['accent-packet-ink']).toBeUndefined();
    expect(dark['action-packet-ink']).toBe('var(--action-packet)');
    expect(dark['tx-packet']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each([':root', '.dark'] as const)('holds exact Packet palette and WCAG AA contrast in %s', selector => {
    const value = (name: string) => resolved(selector, name);
    const expected = PACKET_THEME_COLORS[selector];

    expect(value('action-packet').toLowerCase()).toBe(expected.packet);
    expect(value('action-packet-ink').toLowerCase()).toBe(expected.ink);
    expect(value('accent-packet-on').toLowerCase()).toBe(expected.on);
    expect(value('tx-packet').toLowerCase()).toBe(expected.tx);

    const [r, g, b] = rgba(value('action-packet'));
    expect(value('action-packet-tint')).toBe(over(`rgba(${r}, ${g}, ${b}, 0.12)`, value('ds-page')));

    for (const surface of ['ds-page', 'ds-raised', 'ds-action-bar', 'ds-fill', 'action-packet-tint']) {
      expect(contrast(value('action-packet'), value(surface))).toBeGreaterThanOrEqual(3);
    }

    for (const surface of ['ds-page', 'ds-fill', 'action-packet-tint']) {
      expect(contrast(value('action-packet-ink'), value(surface))).toBeGreaterThanOrEqual(4.5);
    }

    expect(contrast('#FFFFFF', value('tx-packet'))).toBeGreaterThanOrEqual(3);
  });

  it('pins light-invariant paper CTA ink and packet QR knob tokens and removes legacy .lens-sheen-packet CSS', () => {
    expect(root['packet-paper-ink']?.toLowerCase()).toBe('#8f2018');
    expect(dark['packet-paper-ink']).toBeUndefined();
    expect(config).toContain("'packet-paper-ink': 'var(--packet-paper-ink)'");
    expect(contrast(root['packet-paper-ink']!, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);

    expect(root['qr-packet']?.toLowerCase()).toBe('#b53528');
    expect(dark['qr-packet']).toBeUndefined();
    expect(contrast(root['qr-packet']!, '#FFFFFF')).toBeGreaterThanOrEqual(3);

    expect(css).not.toContain('.lens-sheen-packet');
  });
});
