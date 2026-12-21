/** @jest-environment jsdom */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, Script, constants as vmConstants } from 'node:vm';
import postcss from 'postcss';

import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { transformChromeSidepanelHtml } from 'lib/extension/sidepanel-html';

const HOME_SURFACE_FILES = [
  'src/app/layouts/TabLayout.tsx',
  'src/app/layouts/HomePanes.tsx',
  'src/app/layouts/MobilePageLayers.tsx',
  'src/app/layouts/CommandLauncher.tsx',
  'src/app/pages/Explore.tsx',
  'src/app/templates/Balance.tsx',
  'src/app/templates/HomeMoveActions.tsx',
  'src/app/templates/HomePrompts.tsx',
  'src/app/templates/WalletPostQuantumBadge.tsx',
  'src/components/MainnetCountdownBanner.tsx',
  'src/components/ConnectivityIssueBanner.tsx',
  'src/components/TokenLogo.tsx',
  'src/components/AssetRow.tsx',
  'src/components/ui/BalanceCard.tsx',
  'src/components/ui/SegmentedActionBar.tsx',
  'src/components/ui/BottomNav.tsx',
  'src/components/ui/AssetListItem.tsx',
  'src/components/ui/Pill.tsx',
  'src/components/ui/Card.tsx',
  'src/components/ui/FactRow.tsx',
  'src/components/ui/HeaderRule.tsx',
  'src/components/ui/UnreadDot.tsx',
  'src/components/ui/CopyButton.tsx',
  'src/components/ui/Avatar.tsx',
  'src/components/ui/Button.tsx',
  'src/components/ui/PromptCard.tsx',
  'src/components/ui/Sparkline.tsx',
  'src/components/ui/surfaces.ts',
  'src/screens/alerts/HomeAlertsBell.tsx',
  'src/screens/deposit-flow/PendingDepositHomeRow.tsx',
  'src/screens/perps/PerpsHomeStrip.tsx',
  'src/screens/predictions/PredictionsHomeStrip.tsx',
  'src/screens/red-packets/RedPacketsHomeStrip.tsx',
  'src/screens/rewards/RewardsHomeStrip.tsx',
  'src/screens/markets/HomeWatchlistStrip.tsx',
  'src/app/icons/v2/index.tsx',
  'src/sidebar-home-prefetch.ts'
];

const OPTIONAL_UNBOUND_VARS = new Set([
  '--default-font-feature-settings',
  '--default-font-variation-settings',
  '--wallet-control-safe-bottom',
  '--app-safe-bottom'
]);

const THEME_TOKEN_SELECTORS = [
  ':root',
  '.dark',
  ':root[data-network="testnet"]',
  '.dark[data-network="testnet"]'
] as const;

const SHARED_BASE_AND_LAYOUT_SELECTORS = [
  '*',
  'button, [role="button"]',
  'button:disabled, [role="button"][aria-disabled="true"]',
  '[data-popper-reference-hidden]',
  'html, body',
  '#root',
  'button, [type="button"], [type="reset"], [type="submit"]',
  '.no-scrollbar',
  '.no-scrollbar::-webkit-scrollbar',
  '::-webkit-scrollbar',
  '::-webkit-scrollbar-track',
  '::-webkit-scrollbar-thumb',
  '::-webkit-scrollbar-thumb:hover',
  '::-webkit-scrollbar-button',
  '[data-dapp-bubble-host="true"]',
  'body[data-drawer-open] [data-dapp-bubble-host="true"]',
  'html[data-ios-wallet-canvas] [data-tabbar-footer="true"]',
  '[data-tabbar-footer="true"]',
  'body[data-hide-navbar] [data-tabbar-footer="true"]',
  'body[data-hide-navbar] [data-tabbar-footer="true"] nav',
  '[data-navbar-cushion="true"]',
  'body[data-hide-navbar] [data-navbar-cushion="true"]',
  '[data-tab-layout="floating"]',
  '[data-navbar-cushion="true"][data-flow-footer]',
  'html:not([data-ios-wallet-canvas]) body[data-hide-navbar]::after',
  'body[data-hide-home-actions] [data-home-actions="true"]',
  'body[data-home-band][data-hide-home-actions]::before',
  'body[data-home-band]::before'
] as const;

function normalizeSelector(selector: string): string {
  return selector
    .replace(/'/g, '"')
    .replace(/::?(before|after)\b/g, '::$1')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeColorToken(token: string): string {
  const hex = token.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const raw = hex[1]!;
    const expanded = raw.length <= 4 ? [...raw].map(c => c + c).join('') : raw;
    const r = Number.parseInt(expanded.slice(0, 2), 16);
    const g = Number.parseInt(expanded.slice(2, 4), 16);
    const b = Number.parseInt(expanded.slice(4, 6), 16);
    const a = expanded.length === 8 ? Number.parseInt(expanded.slice(6, 8), 16) : 255;
    return `rgba(${r},${g},${b},${a})`;
  }
  const rgb = token.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    const a = rgb[4] === undefined ? 255 : Math.round(Number(rgb[4]) * 255);
    return `rgba(${r},${g},${b},${a})`;
  }
  return token;
}

function normalizeCssValue(prop: string, value: string): string {
  let out = value.replace(/\s+/g, ' ').trim();
  if (prop === 'background' && out === 'none') {
    out = 'transparent';
  }
  out = out.replace(/rgba?\([^)]+\)|#[0-9a-f]{3,8}\b/gi, match => normalizeColorToken(match));
  out = out.replace(/(\d+)ms\b/g, (_, ms: string) => `${Number(ms) / 1000}s`);
  out = out.replace(/(?<![\d])\.(\d+)/g, '0.$1');
  out = out
    .replace(/\s*,\s*/g, ', ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');
  out = out.replace(/^''$/, '""');
  if (prop === 'font-family' || prop.startsWith('--font-') || prop === '--default-font-family') {
    out = out
      .replace(
        /system-ui,\s*-apple-system,\s*Segoe UI,\s*Roboto,\s*Ubuntu,\s*Cantarell,\s*Noto Sans,\s*sans-serif/gi,
        'system-ui'
      )
      .replace(/system-ui,\s*(?:-apple-system|sans-serif)\b/gi, 'system-ui')
      .replace(/['"]/g, '');
  }
  return out;
}

function extractPageRouterHomeBlock(source: string): string {
  const marker = source.indexOf('data-sidebar-home-view');
  if (marker < 0) {
    throw new Error('data-sidebar-home-view marker missing from src/app/PageRouter.tsx');
  }
  const start = source.lastIndexOf('<div', marker);
  if (start < 0) {
    throw new Error('Enclosing <div> for data-sidebar-home-view missing from src/app/PageRouter.tsx');
  }
  const tagRe = /<\/?div\b[^>]*>/g;
  tagRe.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(source)) !== null) {
    const tag = match[0];
    if (tag.startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, match.index + tag.length);
      }
    } else if (!tag.endsWith('/>')) {
      depth += 1;
    }
  }
  throw new Error('Unclosed <div> for data-sidebar-home-view in src/app/PageRouter.tsx');
}

// Extract className string literals from TSX/TS files without sweeping i18n/prop prose.
function extractHomeClassNames(): Set<string> {
  const classes = new Set<string>();
  const pageRouterHome = extractPageRouterHomeBlock(readFileSync(resolve('src/app/PageRouter.tsx'), 'utf8'));
  const sources = [pageRouterHome, ...HOME_SURFACE_FILES.map(file => readFileSync(resolve(file), 'utf8'))];
  for (const src of sources) {
    for (const match of src.matchAll(/className\s*=\s*["']([^"']+)["']/g)) {
      for (const token of match[1]!.trim().split(/\s+/)) {
        if (token) classes.add(token);
      }
    }
    for (const match of src.matchAll(/className\s*=\s*\{`([^`]+)`\}/g)) {
      const staticPart = match[1]!.replace(/\$\{[^}]*\}/g, ' ');
      for (const token of staticPart.trim().split(/\s+/)) {
        if (token) classes.add(token);
      }
    }
  }

  const utilityLike =
    /^(?:!|-)?(?:(?:dark|hover|active|focus|focus-visible|focus-within|disabled|before|after|first|sm|md|lg|contrast-more|motion-safe|motion-reduce|group-hover|group-focus-visible|min-\[[^\]]+\]|max-\[[^\]]+\]|\[[^\]]+\]):)*(?:flex|inline-flex|grid|block|inline|hidden$|relative|absolute|fixed|sticky|inset-|top-|bottom-(?:\d|px|auto|\[)|left-|right-|z-|w-|h-|size-|min-|max-|p-|px-|py-|pt-|pb-|pl-|pr-|m-|mx-|my-|mt-|mb-|ml-|mr-|ms-|gap-|space-|divide-|flex-|items-|justify-|self-|shrink|grow|col-|row-|rounded|border|ring|shadow|bg-|text-(?!card-ink$)|font-|leading-|tracking-|tabular-nums|truncate|whitespace-|select-|cursor-|opacity-|scale-|rotate-|transition|duration-|ease-|animate-|overflow-|overscroll-|aspect-|outline|stroke-|fill-(?!pressed$)|contrast-|motion-(?:safe|reduce):|no-scrollbar)/;
  for (const src of sources) {
    for (const match of src.matchAll(/["'`]([^"'`\n]+)["'`]/g)) {
      if (match[1]!.includes('http')) continue;
      for (const token of match[1]!
        .replace(/\$\{[^}]*\}/g, ' ')
        .trim()
        .split(/\s+/)) {
        if (utilityLike.test(token)) classes.add(token);
      }
    }
  }
  return classes;
}

describe('sidebar cached-home critical CSS', () => {
  const cssPath = resolve('public/sidebar-cached-home.css');

  it('exists under public/ and remains dramatically smaller than full styles', () => {
    expect(existsSync(cssPath)).toBe(true);
    const bytes = statSync(cssPath).size;
    expect(bytes).toBeGreaterThan(2000);
    expect(bytes).toBeLessThan(70_000);
    expect(readFileSync(cssPath, 'utf8')).not.toMatch(/font-family:\s*Inter\b/);
  });

  it('parses cleanly, layers rules below unlayered main.css, and defines theme and layout tokens', () => {
    const raw = readFileSync(cssPath, 'utf8');
    const root = postcss.parse(raw);

    const firstNode = root.nodes.find(node => node.type !== 'comment');
    expect(firstNode?.type).toBe('atrule');
    expect(firstNode?.type === 'atrule' ? firstNode.name : null).toBe('layer');
    expect(firstNode?.type === 'atrule' ? firstNode.params.replace(/\s+/g, '') : null).toBe(
      'cached-base,cached-utilities'
    );

    const layerNames = new Set<string>();
    const selectors: string[] = [];
    const keyframes = new Set<string>();
    const definedVars = new Set<string>();
    const usedVars = new Set<string>();

    const topLevelTypes = new Set<string>();
    for (const node of root.nodes) {
      if (node.type === 'comment') continue;
      expect(node.type).toBe('atrule');
      if (node.type !== 'atrule') continue;
      topLevelTypes.add(node.name);
      expect(['layer', 'keyframes', 'property']).toContain(node.name);
      if (node.name === 'layer' && node.nodes?.length) {
        layerNames.add(node.params.trim());
      }
      if (node.name === 'keyframes') {
        keyframes.add(node.params.trim());
      }
      if (node.name === 'property') {
        definedVars.add(node.params.trim());
      }
    }
    expect(topLevelTypes.has('layer')).toBe(true);

    root.walkRules(rule => {
      selectors.push(rule.selector);
      rule.walkDecls(decl => {
        if (decl.prop.startsWith('--')) definedVars.add(decl.prop);
        for (const match of decl.value.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
          usedVars.add(match[1]!);
        }
      });
    });

    expect(layerNames).toEqual(new Set(['cached-base', 'cached-utilities']));
    expect(keyframes).toEqual(new Set(['spin', 'pulse']));
    expect(selectors.some(sel => sel.includes(':root'))).toBe(true);
    expect(selectors.some(sel => sel.includes('.dark'))).toBe(true);
    expect(selectors.some(sel => sel.includes('data-network="testnet"'))).toBe(true);
    expect(selectors.some(sel => sel.includes('[data-tab-layout="floating"]'))).toBe(true);
    expect(selectors.some(sel => sel.includes('[data-tabbar-footer="true"]'))).toBe(true);

    const undefinedVars = [...usedVars].filter(name => !definedVars.has(name) && !OPTIONAL_UNBOUND_VARS.has(name));
    expect(undefinedVars).toEqual([]);
  });

  it('keeps theme tokens, font stacks, shared base/layout rules, and type utilities aligned with src/main.css', () => {
    const mainRoot = postcss.parse(readFileSync(resolve('src/main.css'), 'utf8'));
    const cachedRoot = postcss.parse(readFileSync(cssPath, 'utf8'));

    const collectRuleDecls = (root: postcss.Root, includeCustomProps: boolean) => {
      const map = new Map<string, Map<string, string>>();
      root.walkRules(rule => {
        if (rule.parent?.type === 'atrule' && ['keyframes', 'supports', 'media'].includes(rule.parent.name)) {
          return;
        }
        const sel = normalizeSelector(rule.selector);
        if (!map.has(sel)) map.set(sel, new Map());
        const decls = map.get(sel)!;
        rule.walkDecls(decl => {
          if (includeCustomProps || !decl.prop.startsWith('--')) {
            decls.set(decl.prop, normalizeCssValue(decl.prop, decl.value));
          }
        });
      });
      return map;
    };

    const mainRuleDecls = collectRuleDecls(mainRoot, true);
    const cachedRuleDecls = collectRuleDecls(cachedRoot, true);

    for (const selector of THEME_TOKEN_SELECTORS) {
      const mainVars = mainRuleDecls.get(selector);
      const cachedVars = cachedRuleDecls.get(selector);
      expect(mainVars).toBeDefined();
      expect(cachedVars).toBeDefined();
      const cachedCustomProps = [...cachedVars!.entries()].filter(([prop]) => prop.startsWith('--'));
      expect(cachedCustomProps.length).toBeGreaterThan(0);
      for (const [prop, cachedVal] of cachedCustomProps) {
        expect([selector, prop, cachedVal]).toEqual([selector, prop, mainVars!.get(prop)]);
      }
    }

    const cachedThemeTokens = new Set<string>();
    for (const prop of cachedRuleDecls.get(':root')?.keys() ?? []) {
      if (prop.startsWith('--')) cachedThemeTokens.add(prop);
    }
    cachedRoot.walkDecls(decl => {
      for (const match of decl.value.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
        cachedThemeTokens.add(match[1]!);
      }
    });
    expect(cachedThemeTokens.size).toBeGreaterThan(0);

    for (const selector of ['.dark', ':root[data-network="testnet"]', '.dark[data-network="testnet"]'] as const) {
      const mainVars = mainRuleDecls.get(selector)!;
      const cachedVars = cachedRuleDecls.get(selector)!;
      const expectedOverrides = [...cachedThemeTokens].filter(prop => mainVars.has(prop));
      expect(expectedOverrides.length).toBeGreaterThan(0);
      for (const prop of expectedOverrides) {
        expect([selector, prop, cachedVars.get(prop)]).toEqual([selector, prop, mainVars.get(prop)]);
      }
    }

    const mainFontTokens = new Map<string, string>();
    mainRoot.walkAtRules('theme', atRule => {
      atRule.walkDecls(decl => {
        if (decl.prop.startsWith('--font-') || decl.prop === '--default-font-family') {
          mainFontTokens.set(decl.prop, normalizeCssValue(decl.prop, decl.value));
        }
      });
    });
    const cachedRootHost = cachedRuleDecls.get(':root, :host');
    expect(cachedRootHost).toBeDefined();
    for (const prop of [
      '--font-sans',
      '--font-heading',
      '--font-onboarding-heading',
      '--font-inter',
      '--default-font-family'
    ]) {
      expect([prop, cachedRootHost!.get(prop)]).toEqual([prop, mainFontTokens.get(prop)]);
    }

    for (const selector of SHARED_BASE_AND_LAYOUT_SELECTORS) {
      const mainDecls = mainRuleDecls.get(selector);
      const cachedDecls = cachedRuleDecls.get(selector);
      expect(mainDecls).toBeDefined();
      expect(cachedDecls).toBeDefined();
      for (const [prop, mainVal] of mainDecls!.entries()) {
        expect([selector, prop, cachedDecls!.get(prop)]).toEqual([selector, prop, mainVal]);
      }
    }

    const mainTypeUtilities = new Map<string, Map<string, string>>();
    mainRoot.walkAtRules('utility', atRule => {
      const decls = new Map<string, string>();
      atRule.walkDecls(decl => {
        decls.set(decl.prop, normalizeCssValue(decl.prop, decl.value));
      });
      mainTypeUtilities.set(atRule.params.trim(), decls);
    });
    let checkedTypeUtilities = 0;
    for (const [name, expectedDecls] of mainTypeUtilities.entries()) {
      const cachedDecls = cachedRuleDecls.get(`.${name}`);
      if (!cachedDecls) continue;
      checkedTypeUtilities += 1;
      for (const [prop, expectedVal] of expectedDecls.entries()) {
        expect([name, prop, cachedDecls.get(prop)]).toEqual([name, prop, expectedVal]);
      }
    }
    expect(checkedTypeUtilities).toBeGreaterThanOrEqual(15);

    expect(() => extractPageRouterHomeBlock('export default function PageRouter() { return <div />; }')).toThrow(
      /data-sidebar-home-view/
    );
  });

  it('covers every class used across Home components and renderSidebarVisual output', () => {
    const raw = readFileSync(cssPath, 'utf8');
    const root = postcss.parse(raw);
    const coveredClasses = new Set<string>();
    const unescape = (s: string) => s.replace(/\\(.)/g, '$1');

    root.walkRules(rule => {
      if (rule.parent?.type === 'atrule' && rule.parent.name === 'keyframes') return;
      for (const match of rule.selector.matchAll(/\.((?:\\.|[a-zA-Z0-9_-])+)/g)) {
        coveredClasses.add(unescape(match[1]!));
      }
    });

    const missingHomeClasses = [...extractHomeClassNames()].filter(cls => !coveredClasses.has(cls));
    expect(missingHomeClasses).toEqual([]);

    const rendered = renderSidebarVisual(
      {
        tag: 'main',
        attributes: {
          class: 'flex h-full min-h-0 w-full flex-col bg-app-bg text-ink',
          'data-tab-layout': 'floating'
        },
        children: [
          {
            tag: 'div',
            attributes: { class: 'relative flex flex-col gap-3 bg-app-bg px-4 pt-3 pb-24 no-scrollbar' },
            children: [
              {
                tag: 'section',
                attributes: {
                  class:
                    'relative overflow-hidden rounded-2xl border border-hairline bg-surface-balance-pill text-surface-balance-fg dark:border-pure-white/10'
                },
                children: [
                  { tag: 'span', attributes: { class: 'font-heading text-3xl tabular-nums' }, children: ['$10.00'] }
                ]
              },
              {
                tag: 'footer',
                attributes: { 'data-tabbar-footer': 'true', class: 'fixed inset-x-0 bottom-0 z-10' },
                children: ['Nav']
              }
            ]
          }
        ]
      },
      'chrome-extension://wallet/'
    );
    expect(rendered).toBeInstanceOf(Element);
    const rootEl = rendered as Element;
    const visualClasses = new Set<string>();
    for (const el of [rootEl, ...rootEl.querySelectorAll('[class]')]) {
      for (const cls of (el.getAttribute('class') ?? '').split(/\s+/)) {
        if (cls) visualClasses.add(cls);
      }
    }
    expect(visualClasses.size).toBeGreaterThan(0);
    const missingVisualClasses = [...visualClasses].filter(cls => !coveredClasses.has(cls));
    expect(missingVisualClasses).toEqual([]);
  });
});

describe('sidepanel.html transform and CSP compliance', () => {
  const sourceHtml = readFileSync(resolve('sidepanel.html'), 'utf8');
  const viteBuiltHtml = sourceHtml
    .replace(/\s*<script type="module" src="\/src\/sidebar-app-entry\.ts"><\/script>/, '')
    .replace(
      '</head>',
      '    <script type="module" crossorigin src="/sidepanel.js"></script>\n    <link rel="stylesheet" crossorigin href="/static/styles/main.css">\n  </head>'
    );

  it('adds critical stylesheet, preloads, and non-blocking full stylesheet matching toolbar regex', () => {
    const out = transformChromeSidepanelHtml(viteBuiltHtml);
    const cacheScript = '<script src="/sidebar-cache-start.js"></script>';

    expect(out).toContain('<div id="root"');
    expect(out).toContain(cacheScript);
    expect(out).toContain('<link rel="preload" href="/sidebar-cached-home.css" as="style">');
    expect(out).toContain('<link rel="preload" href="/static/styles/main.css" as="style">');
    expect(out).toContain('<script src="/globals.js" data-sidebar-entry="/sidepanel.js"></script>');
    expect(out).not.toMatch(/<script\b[^>]*\stype="module"/);
    expect(out).toContain('<link rel="stylesheet" href="/sidebar-cached-home.css">');
    expect(out).toContain('<link rel="stylesheet" href="/static/styles/main.css" media="print" data-sidebar-full-css>');
    expect(out).toMatch(/<link\b[^>]*rel="stylesheet"[^>]*href="\/static\/styles\/main\.css"/);
    expect(out.indexOf(cacheScript)).toBeLessThan(out.indexOf('<script src="/globals.js"'));
    expect(out.indexOf('<link rel="stylesheet" href="/sidebar-cached-home.css">')).toBeLessThan(
      out.indexOf('data-sidebar-full-css')
    );
  });

  it('handles arbitrary attribute order without letting data-* attributes shadow type or src', () => {
    const reorderedHtml = sourceHtml
      .replace(
        '<script type="module" src="/src/sidebar-app-entry.ts"></script>',
        '<script crossorigin data-type="other" data-src="/decoy.js" src="/sidepanel.js" type="module"></script>'
      )
      .replace('</head>', '    <link href="/static/styles/main.css" crossorigin rel="stylesheet">\n  </head>');

    const out = transformChromeSidepanelHtml(reorderedHtml);
    expect(out).toContain('<script src="/globals.js" data-sidebar-entry="/sidepanel.js"></script>');
    expect(out).not.toContain('/decoy.js');
    expect(out).toContain('<link rel="stylesheet" href="/static/styles/main.css" media="print" data-sidebar-full-css>');

    const decoyHtml = sourceHtml
      .replace(
        '<script type="module" src="/src/sidebar-app-entry.ts"></script>',
        '<script data-type="module" data-src="/decoy.js"></script>'
      )
      .replace('</head>', '    <link rel="stylesheet" href="/static/styles/main.css">\n  </head>');
    expect(() => transformChromeSidepanelHtml(decoyHtml)).toThrow(/entry script/i);
  });

  it('satisfies manifest MV3 CSP without inline scripts, inline styles, or inline event handlers', () => {
    const manifest = JSON.parse(readFileSync(resolve('public/manifest.json'), 'utf8')) as {
      content_security_policy: { extension_pages: string };
    };
    expect(manifest.content_security_policy.extension_pages).not.toContain('unsafe-inline');

    const out = transformChromeSidepanelHtml(viteBuiltHtml);
    expect(out).not.toMatch(/<style\b/i);
    expect(out).not.toMatch(/<script\b(?![^>]*\bsrc=)[^>]*>/i);
    expect(out).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('throws clear errors if required head, entry script, or main stylesheet tag is missing', () => {
    expect(() => transformChromeSidepanelHtml('<html><body></body></html>')).toThrow();
    expect(() =>
      transformChromeSidepanelHtml('<html><head><link rel="stylesheet" href="/static/styles/main.css"></head></html>')
    ).toThrow(/entry script/i);
    expect(() => transformChromeSidepanelHtml(sourceHtml)).toThrow(/stylesheet/i);
  });
});

describe('globals.js full stylesheet activation', () => {
  const globalsSource = readFileSync(resolve('public/globals.js'), 'utf8');

  afterEach(() => {
    delete window.sidebarHomeReady;
    document.documentElement.removeAttribute('data-sidebar-startup-probe');
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  function setupGlobalsDom(withCachedHome: boolean) {
    document.head.innerHTML =
      '<link rel="stylesheet" href="/sidebar-cached-home.css">' +
      '<link rel="stylesheet" href="/static/styles/main.css" media="print" data-sidebar-full-css>';
    const entryScript = document.createElement('script');
    entryScript.setAttribute('data-sidebar-entry', 'data:text/javascript,export {}');
    document.head.append(entryScript);
    if (withCachedHome) {
      const cached = document.createElement('main');
      cached.setAttribute('data-sidebar-cached-home', '');
      document.body.append(cached);
    }
    return {
      entryScript,
      fullCss: document.querySelector<HTMLLinkElement>('link[data-sidebar-full-css]')!
    };
  }

  function runGlobals(
    entryScript: HTMLScriptElement,
    PerformanceObserverMock?: unknown,
    performanceMock: { getEntriesByName: (name: string, type?: string) => unknown[]; mark: jest.Mock } = {
      getEntriesByName: () => [],
      mark: jest.fn()
    }
  ) {
    const fakeDocument = new Proxy(document, {
      get(target, prop) {
        if (prop === 'currentScript') return entryScript;
        const val = Reflect.get(target, prop);
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });
    const script = new Script(globalsSource, {
      importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER
    } as unknown as ConstructorParameters<typeof Script>[1]);
    script.runInContext(
      createContext({
        window,
        document: fakeDocument,
        localStorage,
        performance: performanceMock,
        PerformanceObserver: PerformanceObserverMock,
        clearTimeout,
        setTimeout
      })
    );
  }

  it('keeps main.css media=print during cached-home FCP wait and switches to all once FCP arrives', async () => {
    const { entryScript, fullCss } = setupGlobalsDom(true);
    let resolveReady!: () => void;
    window.sidebarHomeReady = new Promise<void>(resolve => (resolveReady = resolve));

    let paintCallback!: (list: { getEntriesByName: (name: string) => unknown[] }) => void;
    class FakePerformanceObserver {
      static supportedEntryTypes = ['paint'];
      constructor(cb: typeof paintCallback) {
        paintCallback = cb;
      }
      observe() {}
      disconnect() {}
    }

    runGlobals(entryScript, FakePerformanceObserver);
    window.dispatchEvent(new Event('load'));
    expect(fullCss.media).toBe('print');

    resolveReady();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fullCss.media).toBe('print');

    paintCallback({ getEntriesByName: name => (name === 'first-contentful-paint' ? [{}] : []) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fullCss.media).toBe('all');
  });

  it('activates main.css immediately on load when no cached home element is present', async () => {
    const { entryScript, fullCss } = setupGlobalsDom(false);
    window.sidebarHomeReady = Promise.resolve();
    const observeSpy = jest.fn();
    class FakePerformanceObserver {
      static supportedEntryTypes = ['paint'];
      observe() {
        observeSpy();
      }
      disconnect() {}
    }

    runGlobals(entryScript, FakePerformanceObserver);
    window.dispatchEvent(new Event('load'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fullCss.media).toBe('all');
    expect(observeSpy).not.toHaveBeenCalled();
  });

  it('activates main.css immediately on load when PerformanceObserver is unavailable', async () => {
    const { entryScript, fullCss } = setupGlobalsDom(true);
    window.sidebarHomeReady = Promise.resolve();

    runGlobals(entryScript, undefined);
    window.dispatchEvent(new Event('load'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fullCss.media).toBe('all');
  });

  it('defers sidebar-entry-after-load mark and import to a macrotask after load', async () => {
    const { entryScript } = setupGlobalsDom(true);
    document.documentElement.setAttribute('data-sidebar-startup-probe', 'true');
    window.sidebarHomeReady = Promise.resolve();
    const performanceMock = {
      getEntriesByName: (name: string, type?: string) =>
        name === 'first-contentful-paint' && type === 'paint' ? [{}] : [],
      mark: jest.fn()
    };
    class FakePerformanceObserver {
      static supportedEntryTypes = ['paint'];
      observe() {}
      disconnect() {}
    }

    runGlobals(entryScript, FakePerformanceObserver, performanceMock);
    window.dispatchEvent(new Event('load'));
    await Promise.resolve();
    await Promise.resolve();
    expect(performanceMock.mark).not.toHaveBeenCalled();

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(performanceMock.mark).toHaveBeenCalledWith('sidebar-startup:sidebar-entry-after-load');
  });
});
