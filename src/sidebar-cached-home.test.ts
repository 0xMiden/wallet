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
  'src/app/templates/ArcadeBanner.tsx',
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
  'src/app/icons/v2/index.tsx'
];

const OPTIONAL_UNBOUND_VARS = new Set([
  '--default-font-feature-settings',
  '--default-font-variation-settings',
  '--wallet-control-safe-bottom',
  '--app-safe-bottom'
]);

// Extract className string literals from TSX/TS files without sweeping i18n/prop prose.
function extractHomeClassNames(): Set<string> {
  const classes = new Set<string>();
  const pageRouterHome = readFileSync(resolve('src/app/PageRouter.tsx'), 'utf8')
    .split('\n')
    .slice(1009, 1085)
    .join('\n');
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

    for (const node of root.nodes) {
      if (node.type === 'atrule' && node.name === 'layer' && node.nodes?.length) {
        layerNames.add(node.params.trim());
      }
      if (node.type === 'atrule' && node.name === 'keyframes') {
        keyframes.add(node.params.trim());
      }
      if (node.type === 'atrule' && node.name === 'property') {
        definedVars.add(node.params.trim());
      }
    }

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
      for (const cls of el.className.split(/\s+/)) {
        if (cls) visualClasses.add(cls);
      }
    }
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

describe('globals.js and sidebar-app-entry.ts full stylesheet activation', () => {
  const globalsSource = readFileSync(resolve('public/globals.js'), 'utf8');

  afterEach(() => {
    delete window.sidebarHomeReady;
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

  function runGlobals(entryScript: HTMLScriptElement, PerformanceObserverMock?: unknown) {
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
        performance: {
          getEntriesByName: () => [],
          mark: jest.fn()
        },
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

    runGlobals(entryScript, undefined);
    window.dispatchEvent(new Event('load'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fullCss.media).toBe('all');
  });

  it('falls back in sidebar-app-entry.ts to ensure data-sidebar-full-css uses media=all', async () => {
    const { fullCss } = setupGlobalsDom(false);
    window.sidebarHomeReady = Promise.resolve();

    await jest.isolateModulesAsync(async () => {
      jest.doMock('./sidepanel', () => ({}));
      jest.doMock('lib/telemetry/sidebar-startup', () => ({ markSidebarStartup: jest.fn() }));
      await import('./sidebar-app-entry');
      await window.sidebarHomeReady;
    });

    expect(fullCss.media).toBe('all');
  });
});
