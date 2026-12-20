/**
 * Vite config for the Chrome extension.
 *
 * Builds all UI pages (popup, fullpage, options, sidepanel, confirm),
 * content scripts, and the background service worker in one pass.
 *
 * Replaces webpack.config.js entirely for the extension build.
 */
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react-swc';
import { appendFileSync, readFileSync, existsSync, mkdirSync, writeFileSync, cpSync, readdirSync, statSync } from 'fs';
import { resolve, join, sep } from 'path';
import { build, defineConfig, type Plugin } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
// vite-plugin-svgr doesn't work with Vite 8's Rolldown -- use custom plugin
import wasm from 'vite-plugin-wasm';

import { walletCrashArtifactRegistry } from './src/lib/build-assets/crash-artifact-registry';
import { readWalletBuildIdentity } from './src/lib/build-assets/crash-build-identity';
import { transformChromeSidepanelHtml } from './src/lib/extension/sidepanel-html';
import { devEligibilityOpen } from './src/lib/remote-config/dev-eligibility-open';

const walletBuildIdentity = readWalletBuildIdentity(__dirname);

const pkg = require('./package.json');
const TARGET_BROWSER = process.env.TARGET_BROWSER ?? 'chrome';
const MANIFEST_VERSION = process.env.MANIFEST_VERSION ?? '3';
const MANIFEST_FILE = MANIFEST_VERSION === '3' ? 'manifest.json' : 'manifest.v2.json';
const MIDEN_NETWORK = process.env.MIDEN_NETWORK ?? '';
const DEFAULT_WALLETCONNECT_PROJECT_ID = 'd18d112eb50cbe764f03e51a90210611';
// Stable origin for the dedicated Reown project in scoped E2E only: chrome-extension://dfkbipcpggpmndndboecmjgjdgcncbhl.
const ONE_CLICK_E2E_EXTENSION_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApKxTXezKO16d/iNeGTeu0MkL2LSOkZ6qgXSMwdWxd54MprilKDBwYNo/DMgFVJxtp9XFJH100IMdb/bycbTvjZP+Lj17cwZdu7gfToS7o5RohyFgCmrnWT5rD8C0Yzv9aF0eySFojrv+TcJUGOGt2XKKgf3loe/yvJ8bteHqSyHWZv15sKG2Ike2FvI5uggGHbuSB6gopRIur8EdM2Qb9lvE7xOahKNcYRvc9tO1c9FeWV279WxEqNP4T26gu7SgE1Srk+gPD/v0ul0yqYrmcjE82z+m6pjwT02pWahd8uy5nOZdtC6YOWuHFN8EmGZMU8BvuoUhJvsfcWYE50xtqwIDAQAB';

// ── Manifest transform (ported from webpack.public.config.js) ───────────────

const browserVendors = ['chrome', 'firefox', 'opera', 'edge', 'safari'];
const vendorRegExp = new RegExp(`^__((?:(?:${browserVendors.join('|')})\\|?)+)__(.*)`);

function transformManifestKeys(manifest: any, vendor: string): any {
  if (Array.isArray(manifest)) return manifest.map(m => transformManifestKeys(m, vendor));
  if (typeof manifest === 'object' && manifest !== null) {
    return Object.entries(manifest).reduce((acc: any, [key, value]) => {
      const match = key.match(vendorRegExp);
      if (match) {
        const vendors = match[1].split('|');
        if (vendors.includes(vendor)) acc[match[2]] = value;
      } else if (key === 'version') {
        // Chrome requires dotted integers. Keep the prerelease as version_name.
        acc[key] = String(pkg.version).split('-')[0];
        if (String(pkg.version).includes('-')) acc.version_name = pkg.version;
      } else {
        acc[key] = transformManifestKeys(value, vendor);
      }
      return acc;
    }, {});
  }
  return manifest;
}

// ── Copy public assets (ported from webpack.public.config.js) ───────────────

async function bundleSidebarPainter(outDir: string): Promise<void> {
  const built = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: { alias: { lib: resolve(__dirname, 'src/lib') } },
    build: {
      target: 'es2022',
      write: false,
      lib: {
        entry: resolve(__dirname, 'src/sidebar-home-prefetch.ts'),
        name: 'SidebarHomePrefetch',
        formats: ['iife']
      }
    }
  });
  const bundled = Array.isArray(built) ? built[0] : built;
  const painter = bundled && 'output' in bundled && bundled.output[0];
  if (!painter || painter.type !== 'chunk') throw new Error('Sidebar painter bundle missing');
  appendFileSync(join(outDir, 'globals.js'), `\n${painter.code}\n`);

  const mainCssPath = join(outDir, 'static', 'styles', 'main.css');
  const cachedCssPath = join(outDir, 'sidebar-cached-home.css');
  if (existsSync(mainCssPath) && existsSync(cachedCssPath)) {
    const fontFaces = readFileSync(mainCssPath, 'utf8').match(/@font-face\s*\{[^}]*\}/g);
    if (fontFaces?.length) {
      const existing = readFileSync(cachedCssPath, 'utf8');
      const declaration = existing.match(/^@layer\s+cached-base\s*,\s*cached-utilities\s*;/);
      const injected = declaration
        ? `${declaration[0]}\n${fontFaces.join('\n')}\n${existing.slice(declaration[0].length)}`
        : `${fontFaces.join('\n')}\n${existing}`;
      writeFileSync(cachedCssPath, injected);
    }
  }
}

function copyPublicAssets(outDir: string, prepareSidebar?: (directory: string) => Promise<void>): Plugin {
  return {
    name: 'copy-public-assets',
    closeBundle() {
      const publicDir = resolve(__dirname, 'public');
      const localesDir = join(publicDir, '_locales');
      const enDir = join(localesDir, 'en');

      function copyRecursive(src: string, dest: string) {
        if (!existsSync(src)) return;
        const stat = statSync(src);
        if (stat.isDirectory()) {
          mkdirSync(dest, { recursive: true });
          for (const entry of readdirSync(src)) {
            copyRecursive(join(src, entry), join(dest, entry));
          }
        } else {
          mkdirSync(resolve(dest, '..'), { recursive: true });
          cpSync(src, dest);
        }
      }

      // Copy all public files except HTML, manifest.v2.json, and non-EN locales
      for (const entry of readdirSync(publicDir)) {
        const src = join(publicDir, entry);
        const dest = join(outDir, entry);
        if (entry.endsWith('.html')) continue;
        if (entry === 'manifest.v2.json') continue;
        if (entry === 'sidebar-cache-start.js' && TARGET_BROWSER !== 'chrome') continue;
        if (entry === 'sidebar-cached-home.css' && TARGET_BROWSER !== 'chrome') continue;
        // sw.js IS needed -- it registers onInstalled before importing background.js
        if (entry === '_locales') {
          // Only copy EN locale
          if (existsSync(enDir)) copyRecursive(enDir, join(outDir, '_locales', 'en'));
          continue;
        }
        if (entry === 'manifest.json') continue; // Handled below
        copyRecursive(src, dest);
      }

      // Transform and write manifest
      const manifestSrc = join(publicDir, MANIFEST_FILE);
      const manifestContent = JSON.parse(readFileSync(manifestSrc, 'utf8'));
      const transformed = transformManifestKeys(manifestContent, TARGET_BROWSER);

      if (
        process.env.MIDEN_E2E_TEST === 'true' &&
        (process.env.MIDEN_E2E_ONE_CLICK_TESTNET === 'true' ||
          (MIDEN_NETWORK === 'mainnet' && process.env.MIDEN_E2E_MAINNET_NIGHTLY === 'true'))
      ) {
        const projectId = (process.env.WALLETCONNECT_PROJECT_ID ?? '').trim();
        if (!/^[a-f0-9]{32}$/i.test(projectId) || projectId.toLowerCase() === DEFAULT_WALLETCONNECT_PROJECT_ID) {
          throw new Error('WalletConnect E2E requires its dedicated WALLETCONNECT_PROJECT_ID');
        }
        transformed.key = ONE_CLICK_E2E_EXTENSION_KEY;
      }

      // Devnet builds get green icons so the extension can be told apart from
      // a production wallet at a glance. Swap both the top-level `icons` (shown
      // on chrome://extensions/, app launcher, etc.) and `action.default_icon`
      // (shown in the browser toolbar pin/pop-out row). Swap is done at
      // manifest-write time so the source manifest stays canonical and we
      // don't have to duplicate the vendor-key machinery.
      //
      // Also suffix the display name with "(Devnet)" so the extension is
      // labeled as such in chrome://extensions/, the toolbar tooltip, and
      // the app launcher. The source manifest stays canonical.
      if (MIDEN_NETWORK === 'devnet') {
        const swap = (path: string) =>
          path.replace(/logo-white-bg(-\d+)?\.png$/, (_, suffix) => `logo-devnet${suffix ?? ''}.png`);
        const swapIconDict = (dict: Record<string, string> | undefined) =>
          dict ? Object.fromEntries(Object.entries(dict).map(([k, v]) => [k, swap(String(v))])) : dict;
        if (transformed.icons) transformed.icons = swapIconDict(transformed.icons);
        if (transformed.action?.default_icon) {
          transformed.action.default_icon = swapIconDict(transformed.action.default_icon);
        }
        if (transformed.browser_action?.default_icon) {
          transformed.browser_action.default_icon = swapIconDict(transformed.browser_action.default_icon);
        }
        if (typeof transformed.name === 'string' && !transformed.name.includes('Devnet')) {
          transformed.name = `${transformed.name} (Devnet)`;
        }
      }

      writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(transformed, null, 2));

      // Copy WASM to paths the SDK's classic Worker expects — but only when
      // we're building for a target that actually runs the classic worker at
      // runtime (Safari). On Chrome / Firefox / Edge, `WebClient._shouldUseClassicWorker`
      // picks the module worker and never instantiates the classic one, so the
      // classic-path WASM copies are pure bloat (~28 MB in-zip, two duplicates
      // of a 14.6 MB binary).
      //
      // The classic worker's bundle has `self.location.href`-rewritten
      // `new URL("assets/miden_client_web.wasm", ...)` which Vite can't statically
      // trace, so we still have to hand-copy the peer when we DO ship the
      // classic path.
      if (TARGET_BROWSER === 'safari') {
        const assetsDir = join(outDir, 'assets');
        const sdkWasm = resolve(
          __dirname,
          'node_modules',
          '@miden-sdk',
          'miden-sdk',
          'dist',
          'assets',
          'miden_client_web.wasm'
        );
        if (existsSync(sdkWasm) && existsSync(assetsDir)) {
          const nestedDir = join(assetsDir, 'assets');
          mkdirSync(nestedDir, { recursive: true });
          cpSync(sdkWasm, join(nestedDir, 'miden_client_web.wasm'));
          cpSync(sdkWasm, join(assetsDir, 'miden_client_web.wasm'));
        }
      }
      return prepareSidebar?.(outDir);
    }
  };
}

// ── SW patches (TLA strip, document/window refs) ────────────────────────────

function swPatches(): Plugin {
  return {
    name: 'sw-patches',
    enforce: 'post',
    generateBundle(_, bundle) {
      for (const [, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.code) continue;

        // Patch document/window references for SW compatibility
        chunk.code = chunk.code
          .replace(/document\.getElementsByTagName\([^)]*\)/g, '[]')
          .replace(/document\.querySelector\([^)]*\)/g, 'null')
          .replace(/document\.head\.appendChild\([^)]*\)/g, 'undefined')
          .replace(/document\.createElement\([^)]*\)/g, '({setAttribute(){},addEventListener(){}})')
          .replace(/\bwindow\.dispatchEvent\b/g, 'self.dispatchEvent');

        // Strip top-level await for SW compatibility
        // Chrome MV3 SWs don't support TLA in ESM modules
        if (chunk.fileName === 'background.js') {
          chunk.code = chunk.code.replace(/^await /gm, '/* tla-stripped */ ');
        }
      }
    }
  };
}

// ── SVG stub for background (SW doesn't render UI) ──────────────────────────

function svgStubForBackground(): Plugin {
  return {
    name: 'svg-stub-background',
    enforce: 'pre',
    load(id) {
      // Only stub SVGs when building the background entry
      if (id.endsWith('.svg') && this.getModuleInfo?.(id)?.isEntry === false) {
        return 'export const ReactComponent = () => null; export default "";';
      }
    }
  };
}

// ── Config ──────────────────────────────────────────────────────────────────

const OUTPUT_DIR = `dist/${TARGET_BROWSER}_unpacked`;

const sharedAlias = {
  lib: resolve(__dirname, 'src/lib'),
  app: resolve(__dirname, 'src/app'),
  shared: resolve(__dirname, 'src/shared'),
  components: resolve(__dirname, 'src/components'),
  screens: resolve(__dirname, 'src/screens'),
  utils: resolve(__dirname, 'src/utils'),
  stories: resolve(__dirname, 'src/stories')
};

const sharedDefine = {
  'process.env.VERSION': JSON.stringify(pkg.version),
  'process.env.TARGET_BROWSER': JSON.stringify(TARGET_BROWSER),
  'process.env.MIDEN_UPDATE_NOTIFICATIONS': JSON.stringify(
    process.env.MIDEN_UPDATE_NOTIFICATIONS ?? (TARGET_BROWSER === 'chrome' ? 'true' : 'false')
  ),
  'process.env.MIDEN_USE_MOCK_CLIENT': JSON.stringify(process.env.MIDEN_USE_MOCK_CLIENT ?? 'false'),
  // Issue #260 slice 1: route flag-gated WASM-client reads (getAccount) through
  // the chrome.offscreen document. DEFAULT OFF *in this bundle* — the popup/side
  // panel cannot open an offscreen document at all; the service worker's bundle
  // (`vite.background.config.ts`) defaults the same flag to `'true'`. Off is a strict
  // no-op vs. the inline client. See src/lib/miden/back/miden-client-proxy.ts.
  'process.env.MIDEN_USE_OFFSCREEN_CLIENT': JSON.stringify(process.env.MIDEN_USE_OFFSCREEN_CLIENT ?? 'false'),
  'process.env.MIDEN_WRITE_DEADLINE_MS': JSON.stringify(process.env.MIDEN_WRITE_DEADLINE_MS ?? '180000'),
  'process.env.MIDEN_NETWORK': JSON.stringify(process.env.MIDEN_NETWORK ?? ''),
  'process.env.MIDEN_NOTE_TRANSPORT_URL': JSON.stringify(process.env.MIDEN_NOTE_TRANSPORT_URL ?? ''),
  'process.env.MIDEN_E2E_TEST': JSON.stringify(process.env.MIDEN_E2E_TEST ?? 'false'),
  'process.env.MIDEN_E2E_SKIP_MARKETS_GEO': JSON.stringify(
    TARGET_BROWSER === 'chrome' ? (process.env.MIDEN_E2E_SKIP_MARKETS_GEO ?? 'false') : 'false'
  ),
  'process.env.MIDEN_E2E_FALCON_GUARDIAN_URL': 'undefined',
  'process.env.MIDEN_E2E_ONE_CLICK_TESTNET': JSON.stringify(process.env.MIDEN_E2E_ONE_CLICK_TESTNET ?? 'false'),
  'process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY': JSON.stringify(
    process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY ?? ''
  ),
  // E2E builds read the bridge config document from this base instead of the published repo. Ignored unless
  // MIDEN_E2E_TEST is 'true' (lib/remote-config/source.ts); empty by default, so every other build reads the repo.
  'process.env.MIDEN_REMOTE_CONFIG_URL': JSON.stringify(process.env.MIDEN_REMOTE_CONFIG_URL ?? ''),
  // E2E builds read the Explore catalog from this base instead of the published repo. Ignored unless MIDEN_E2E_TEST
  // is 'true' (lib/explore-config/source.ts); empty by default, so every other build reads the repo.
  'process.env.MIDEN_EXPLORE_CONFIG_URL': JSON.stringify(process.env.MIDEN_EXPLORE_CONFIG_URL ?? ''),
  'process.env.MIDEN_FEE_FAUCET_ID': JSON.stringify(process.env.MIDEN_FEE_FAUCET_ID ?? ''),
  // Loopback-only development override of the encrypted-backup service base URL (lib/backup/api-client.ts): an
  // http://localhost or http://127.0.0.1 URL of a local Worker goes before the wallet-config document's
  // backup.baseUrl; any other value is ignored. Empty by default, so every other build reads the document.
  'process.env.MIDEN_WALLET_API_URL': JSON.stringify(process.env.MIDEN_WALLET_API_URL ?? ''),
  // Loopback-only development override of the actionable alerts push base URL (lib/alerts/api-client.ts).
  'process.env.MIDEN_ALERTS_API_URL': JSON.stringify(process.env.MIDEN_ALERTS_API_URL ?? ''),
  // Loopback-only development override of the deposit relay base URL (lib/evm-relay/base-url.ts): an
  // http://localhost or http://127.0.0.1 URL of a local Worker goes before the wallet-config document's
  // relay.baseUrl; any other value is ignored. Empty by default, so every other build reads the document.
  'process.env.MIDEN_EVM_RELAY_URL': JSON.stringify(process.env.MIDEN_EVM_RELAY_URL ?? ''),
  // E2E behaviour opt-outs. Separate from MIDEN_E2E_TEST (which only installs
  // the __TEST_*__ hooks) so a harness build can keep the hooks while still
  // exercising the real side panel / endpoint-override paths. Default 'false'
  // => identical to today in every non-E2E build.
  //
  // Both MUST stay defined here AND in every other config that bundles the
  // reading module. A `process.env.X` read with no matching define does NOT
  // fail loudly: the bundler rewrites the un-matched `process.env` base to an
  // empty object literal, so the shipped code is `{}.X === '...'` — always
  // `undefined`, i.e. the flag is silently OFF in that bundle with no
  // diagnostic at all. (That is exactly how DEBUG_DAPP_BRIDGE went dead across
  // all five configs.) Adding a flag to one config and not the others is
  // therefore a silent behaviour split, not a crash.
  'process.env.MIDEN_E2E_DISABLE_SIDEPANEL': JSON.stringify(process.env.MIDEN_E2E_DISABLE_SIDEPANEL ?? 'false'),
  'process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES': JSON.stringify(
    process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES ?? 'false'
  ),
  'process.env.WALLETCONNECT_PROJECT_ID': JSON.stringify(process.env.WALLETCONNECT_PROJECT_ID ?? ''),
  'process.env.E2E_EVM_RPC_URL': JSON.stringify(process.env.E2E_EVM_RPC_URL ?? ''),
  'process.env.MIDEN_E2E_USDCX_CHAIN': JSON.stringify(process.env.MIDEN_E2E_USDCX_CHAIN ?? ''),
  // dApp-bridge debug logging: `dappDebug` (lib/miden/back/dapp.ts) and `dlog`
  // (lib/dapp-browser/message-handler.ts) both read this. It MUST be defined in
  // every config that bundles either module — an un-defined `process.env.X` read
  // is rewritten to `{}.X`, i.e. `undefined`, so the flag would be permanently
  // off and the documented `DEBUG_DAPP_BRIDGE=1` escape hatch would do nothing.
  'process.env.DEBUG_DAPP_BRIDGE': JSON.stringify(process.env.DEBUG_DAPP_BRIDGE ?? ''),
  'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
  // Requires the explicit-prover fix from 0xMiden/web-sdk#182
  // (>= 0.15.0-alpha.6); see the rationale block in
  // vite.background.config.ts.
  'process.env.MIDEN_USE_OFFSCREEN_PROVING': JSON.stringify(process.env.MIDEN_USE_OFFSCREEN_PROVING ?? 'true'),
  'process.env.MODE_ENV': JSON.stringify(process.env.MODE_ENV ?? 'development'),
  'process.env.APTABASE_APP_KEY': JSON.stringify(process.env.APTABASE_APP_KEY ?? ''),
  'process.env.APTABASE_HOST': JSON.stringify(process.env.APTABASE_HOST ?? ''),
  'process.env.WALLET_BUILD_TARGET': JSON.stringify('extension'),
  'process.env.WALLET_BUILD_REVISION': JSON.stringify(walletBuildIdentity.revision),
  'process.env.WALLET_BUILD_DIRTY': JSON.stringify(walletBuildIdentity.dirty),
  'process.env.SENTRY_DSN': JSON.stringify(process.env.SENTRY_DSN ?? ''),
  'process.env.FEATURE_ELIGIBILITY_URL': JSON.stringify(process.env.FEATURE_ELIGIBILITY_URL ?? ''),
  'process.env.MIDEN_ELIGIBILITY_OPEN': JSON.stringify(devEligibilityOpen(process.env) ? 'true' : ''),
  'process.env.COMMAND_AI_PROXY_URL': JSON.stringify(process.env.COMMAND_AI_PROXY_URL ?? '')
};

export default defineConfig({
  plugins: [
    walletCrashArtifactRegistry(),
    tailwindcss(),
    react(),
    // Custom SVG → React component transform (replaces vite-plugin-svgr for Vite 8)
    // Uses resolveId + load (not transform) to intercept before Rolldown parses the SVG
    {
      name: 'svg-to-react',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source.endsWith('.svg') && importer) {
          // Resolve to the actual file path but mark with a query param
          const resolved = resolve(importer ? resolve(importer, '..', source) : source);
          return resolved + '?svgr';
        }
      },
      async load(id) {
        if (!id.endsWith('?svgr')) return;
        const filePath = id.replace('?svgr', '');
        const { readFileSync } = await import('fs');
        const svgContent = readFileSync(filePath, 'utf8');
        const { transform } = await import('@svgr/core');
        const jsxCode = await transform(
          svgContent,
          {
            plugins: ['@svgr/plugin-jsx'],
            exportType: 'named',
            namedExport: 'ReactComponent',
            // Classic runtime so SVGR emits `import * as React from "react"` into
            // each generated component. The output is returned as `moduleType: 'jsx'`
            // and recompiled by the bundler with the CLASSIC runtime (tsconfig
            // `jsx: "react"`, which rolldown-vite honors for these modules and which
            // neither `esbuild` nor `oxc` JSX options override) → `React.createElement`.
            // With the automatic runtime SVGR imports nothing from 'react', so those
            // `React.createElement` calls reference an undefined `React` — harmless in
            // unminified dev builds (a stray React leaks into the chunk) but crashing
            // minified production builds ("React is not defined"). Classic keeps the
            // import and the reference matched.
            jsxRuntime: 'classic',
            prettier: false,
            svgo: false,
            titleProp: true,
            ref: true
          },
          { filePath }
        );
        const code = jsxCode + '\nexport default "";';
        // Return as JSX so Vite/Rolldown transforms it to JS
        return { code, moduleType: 'jsx' };
      }
    } satisfies Plugin,
    wasm(),
    // Polyfill Node built-ins used by crypto/stream libraries (readable-stream uses util.debuglog)
    // Only include specific modules -- do NOT set globals.Buffer or globals.process
    // to avoid injecting fake document/window that break React's CSS animation detection.
    nodePolyfills({
      include: ['util', 'stream', 'assert', 'buffer', 'process'],
      globals: { Buffer: false, process: false }
    }),
    // Extension HTML fixes
    {
      name: 'extension-html-fixes',
      enforce: 'post',
      transformIndexHtml(html, { path }) {
        let out = html.replace(/ crossorigin/g, '');
        if (TARGET_BROWSER === 'chrome' && path.endsWith('/sidepanel.html')) {
          out = transformChromeSidepanelHtml(out);
        } else {
          // Inject process global via external script (inline scripts blocked by CSP)
          out = out.replace('<script type="module"', '<script src="/globals.js"></script>\n    <script type="module"');
        }
        // Devnet builds: swap the tab favicon to the green devnet icon, mirroring
        // the manifest icon swap above, so a wallet tab is recognizable as devnet
        // instead of showing the orange production logo.
        if (MIDEN_NETWORK === 'devnet') {
          out = out.replace(/logo-white-bg(-\d+)?\.png/g, (_, suffix) => `logo-devnet${suffix ?? ''}.png`);
        }
        return out;
      },
      // Inject global React + Buffer for CJS dependencies that expect them.
      // Rolldown's CJS-to-ESM interop scopes `var React = require_react()` inside
      // a function, but other code in the same chunk references unscoped `React`.
      generateBundle(_, bundle) {
        for (const [, chunk] of Object.entries(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.code) continue;
          if (!chunk.code.includes('React.createElement')) continue;
          // Wrap chunk in an IIFE that provides React globally
          chunk.code = chunk.code.replace(
            /var React = (require_react\(\));/,
            'var React = $1; globalThis.React = globalThis.React || React;'
          );
        }
      }
    } satisfies Plugin,
    copyPublicAssets(resolve(__dirname, OUTPUT_DIR), TARGET_BROWSER === 'chrome' ? bundleSidebarPainter : undefined)
  ],

  // Disable Vite's built-in public dir handling -- our copyPublicAssets plugin
  // handles it. Without this, Vite copies public/*.html to dist/ and overwrites
  // the processed HTML that Vite generated from the project-root HTML entry points.
  publicDir: false,

  build: {
    outDir: OUTPUT_DIR,
    emptyOutDir: false, // background build puts files here first
    sourcemap: process.env.MODE_ENV !== 'production',
    target: 'es2022',
    minify: process.env.MODE_ENV === 'production',
    // `false`, not just `{ polyfill: false }`: the polyfill flag only drops the
    // runtime shim, leaving Vite to inject a <link rel="modulepreload"> per chunk
    // into every HTML entry (18 of them in sidepanel.html). Chrome then logs
    // "was preloaded using link preload but not used within a few seconds" for
    // each chunk that doesn't execute right away — six entry pages' worth of
    // console noise.
    //
    // Preloading buys ~nothing here anyway: modulepreload exists to hide NETWORK
    // latency, and every chunk in a packaged extension is a local
    // chrome-extension:// file. Dropping the links costs no real load time and
    // avoids eagerly fetching + parsing chunks a given page may never run.
    modulePreload: false,
    rollupOptions: {
      input: {
        // UI pages (HTML entry points at project root for Vite processing)
        popup: resolve(__dirname, 'popup.html'),
        fullpage: resolve(__dirname, 'fullpage.html'),
        confirm: resolve(__dirname, 'confirm.html'),
        options: resolve(__dirname, 'options.html'),
        sidepanel: resolve(__dirname, 'sidepanel.html'),
        // Offscreen prover (chrome.offscreen.createDocument target). Hidden
        // doc the SW spawns so it can run a wasm-bindgen-rayon thread pool
        // (SWs can't spawn Workers themselves). See src/offscreen/main.ts.
        offscreen: resolve(__dirname, 'offscreen.html')
        // NOTE: background is built separately via vite.background.config.ts
        // because it needs inlineDynamicImports (import() is banned in SWs).
        // Content scripts (contentScript, addToWindow) are built separately
        // via vite.contentScripts.config.ts because Chrome MV3 content scripts
        // run as classic scripts and cannot use ES-module `import` statements.
      },
      output: {
        entryFileNames: chunkInfo => {
          // background is emitted here by its own config; keep the fixed name
          if (chunkInfo.name === 'background') return 'background.js';
          return '[name].js';
        },
        chunkFileNames: 'chunks/[name].[hash].js',
        manualChunks(id) {
          // Force the wasm-bindgen glue into a single shared chunk so static
          // and dynamic imports resolve to the same `class Account` / `class WebClient` —
          // otherwise Rolldown duplicates the module per chunk and `_assertClass` fails across them.
          if (id.includes('@miden-sdk/miden-sdk/dist/Cargo-')) return 'miden-sdk-wasm';
        },
        assetFileNames: assetInfo => {
          if (assetInfo.names?.[0]?.endsWith('.wasm')) {
            return 'static/wasm/[name].[hash][extname]';
          }
          if (assetInfo.names?.[0]?.endsWith('.css')) {
            return 'static/styles/[name][extname]';
          }
          return 'static/media/[name].[hash][extname]';
        }
      }
    }
  },

  worker: {
    format: 'es',
    // Same reason as vite.background.config.ts: Vite bundles workers in a
    // separate pass with its own asset naming, so this config also emitted a
    // second copy of the SDK's 19.5 MB wasm as `assets/miden_client_web-<hash>.wasm`
    // alongside the main pass's `static/wasm/…`. BOTH configs need this — fixing
    // only one leaves the other re-adding the duplicate (verified the hard way).
    rollupOptions: {
      output: {
        assetFileNames: assetInfo =>
          assetInfo.names?.[0]?.endsWith('.wasm')
            ? 'static/wasm/[name].[hash][extname]'
            : 'static/media/[name].[hash][extname]'
      }
    }
  },

  resolve: {
    // See vite.background.config.ts comment — same reason: the mt-wasm SDK
    // is symlinked, and we need module resolution to walk through the
    // symlink path (where the wallet's node_modules is reachable) rather
    // than the real path (where peer packages like vite-plugin-node-polyfills
    // aren't installed).
    preserveSymlinks: true,
    // Array form (not object) so we can use anchored RegExp finds — a string
    // alias for `@miden-sdk/miden-sdk` would prefix-match `/mt/lazy` and
    // double-rewrite it. Mirrors vite.background.config.ts.
    alias: [
      // Path aliases (lib, app, …), spread from sharedAlias as array entries.
      ...Object.entries(sharedAlias).map(([find, replacement]) => ({ find, replacement })),
      // Chrome extension pages get cross-origin isolation from the manifest's
      // declared COOP=`same-origin` + COEP=`require-corp`, so we use the
      // multi-threaded SDK build for ~3-5× faster proving. The anchored regexes
      // redirect the EXACT eager and single-threaded-lazy specifiers to
      // `/mt/lazy` (without double-rewriting `/mt/lazy` itself).
      //
      // The EAGER `@miden-sdk/miden-sdk` redirect is load-bearing for bundle
      // size: @openzeppelin/miden-multisig-client imports the eager entry
      // transitively, and without this redirect the front bundle resolves it to
      // the default single-threaded build — pulling in a SECOND ~15M WASM
      // alongside the MT one (the SW config already redirects it, but the front
      // bundle did not). Mobile (vite.mobile.config.ts) deliberately omits this
      // — Capacitor / WKWebView / Android WebView don't expose cross-origin
      // isolation, so mobile uses delegated proving and the ST WASM.
      { find: /^@miden-sdk\/miden-sdk$/, replacement: '@miden-sdk/miden-sdk/mt/lazy' },
      { find: /^@miden-sdk\/miden-sdk\/lazy$/, replacement: '@miden-sdk/miden-sdk/mt/lazy' },
      // Ensure consistent React instance across all imports
      { find: 'react', replacement: resolve(__dirname, 'node_modules/react') },
      { find: 'react-dom', replacement: resolve(__dirname, 'node_modules/react-dom') },
      // Node module polyfills for browser context
      { find: 'buffer', replacement: 'buffer' },
      { find: 'stream', replacement: 'stream-browserify' },
      { find: 'assert', replacement: 'assert' }
    ]
  },

  define: {
    ...sharedDefine,
    // Provide process.browser for libraries that check it
    'process.browser': 'true',
    // Global process object for compatibility
    global: 'globalThis'
  },

  css: {
    modules: {
      generateScopedName: '[path][name]__[local]--[hash:base64:5]'
    }
  }
});
