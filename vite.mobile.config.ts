/**
 * Vite config for the mobile (Capacitor) build.
 * Single entry point, webextension-polyfill mocked.
 */
import { midenVitePlugin } from '@miden-sdk/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react-swc';
import { resolve } from 'path';
import { defineConfig, type Plugin } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import wasm from 'vite-plugin-wasm';

import { readWalletBuildIdentity } from './src/lib/build-assets/crash-build-identity';
import { devEligibilityOpen } from './src/lib/remote-config/dev-eligibility-open';
import { walletCrashArtifactRegistry } from './src/lib/build-assets/crash-artifact-registry';

const walletBuildIdentity = readWalletBuildIdentity(__dirname);

const pkg = require('./package.json');

export default defineConfig({
  plugins: [
    walletCrashArtifactRegistry(),
    {
      name: 'miden-sdk-eager-to-lazy',
      enforce: 'pre',
      async resolveId(id, importer) {
        // @openzeppelin/miden-multisig-client imports the bare @miden-sdk/miden-sdk,
        // which @miden-sdk/vite-plugin's alias rewrites to the package DIRECTORY
        // (→ exports['.'] = dist/st/eager.js, a top-level `await loadWasm()` that
        // hangs at module init inside WKWebView/Capacitor — the app never mounts).
        // That alias runs before this hook, so we match BOTH the bare specifier
        // and the rewritten directory path, and redirect to the lazy entry
        // (identical API, no top-level await; callers already await readiness).
        // Mobile is single-threaded (no SAB), so /lazy (st), not /mt/lazy.
        if (id === '@miden-sdk/miden-sdk' || /[\\/]node_modules[\\/]@miden-sdk[\\/]miden-sdk$/.test(id)) {
          return this.resolve('@miden-sdk/miden-sdk/lazy', importer, { skipSelf: true });
        }
        return null;
      }
    },
    midenVitePlugin({
      rpcProxyTarget:
        process.env.MIDEN_NETWORK === 'devnet' ? 'https://rpc.devnet.miden.io' : 'https://rpc.testnet.miden.io'
    }),
    tailwindcss(),
    react(),
    // Capacitor expects index.html. Rename mobile.html → index.html.
    // Strip crossorigin attrs (not needed for Capacitor's local server).
    {
      name: 'mobile-html-fixes',
      transformIndexHtml(html) {
        return html.replace(/ crossorigin/g, '');
      },
      closeBundle() {
        const { renameSync, existsSync } = require('fs');
        const src = resolve(__dirname, 'dist/mobile/mobile.html');
        const dest = resolve(__dirname, 'dist/mobile/index.html');
        if (existsSync(src)) renameSync(src, dest);
      }
    } satisfies Plugin,
    // SVG → React component transform.
    // Mirrors webpack's @svgr/webpack behavior: default export is a URL to the
    // file (for `<img src={Logo}>` usage) and named export `ReactComponent` is
    // a JSX component (for `<ReactComponent>` usage). Both patterns are used
    // throughout the wallet codebase.
    {
      name: 'svg-to-react',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source.endsWith('.svg') && importer) {
          return resolve(importer, '..', source) + '?svgr';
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
            // Classic runtime so SVGR imports React into each generated component,
            // matching the bundler's classic JSX compile (see vite.extension.config.ts
            // for the full rationale) — automatic emits `React.createElement` with an
            // undefined `React`, crashing minified production builds.
            jsxRuntime: 'classic'
          },
          { filePath }
        );
        // Emit the SVG as a Vite asset so we get a hashed URL for the default
        // export. `this.emitFile` returns a reference id that Vite rewrites to
        // the final URL at bundle time.
        const refId = this.emitFile({
          type: 'asset',
          name: filePath.split('/').pop(),
          source: svgContent
        });
        return {
          code: `${jsxCode}\nexport default import.meta.ROLLUP_FILE_URL_${refId};`,
          moduleType: 'jsx'
        };
      }
    } satisfies Plugin,
    // Hoist React to global for CJS dependencies that expect React.createElement
    {
      name: 'react-global',
      generateBundle(_, bundle) {
        for (const [, chunk] of Object.entries(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.code) continue;
          if (!chunk.code.includes('React.createElement')) continue;
          chunk.code = chunk.code.replace(
            /var React = (require_react\(\));/,
            'var React = $1; globalThis.React = globalThis.React || React;'
          );
        }
      }
    } satisfies Plugin,
    wasm(),
    nodePolyfills({
      include: ['buffer', 'stream', 'assert', 'process', 'util'],
      globals: { Buffer: true, process: true }
    })
  ],

  // publicDir must be enabled for mobile — Capacitor needs misc/ icons, _locales, etc.
  // Unlike the extension build, the mobile HTML input is mobile.html (not in public/),
  // so Vite's publicDir copy won't overwrite the processed HTML.
  publicDir: 'public',

  build: {
    outDir: 'dist/mobile',
    emptyOutDir: true,
    sourcemap: process.env.MODE_ENV !== 'production',
    target: 'es2022',
    // midenVitePlugin's esnext build.target wins the merge, and an esnext CSS minify drops -webkit-backdrop-filter.
    cssTarget: 'es2022',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: resolve(__dirname, 'mobile.html'),
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].[hash].js',
        assetFileNames: 'static/[name].[hash][extname]'
        // NB: inlineDynamicImports was true here, but rolldown-vite (Vite 8)
        // emits non-async arrow wrappers around inlined TLA-using modules
        // (e.g. @miden-sdk/miden-sdk/lazy → `(()=>{ await _V() })`), which
        // JavaScriptCore rejects with "SyntaxError: Unexpected identifier
        // '_V'". Letting dynamic imports stay as real chunks keeps the TLA
        // contained to module-level where the runtime supports it.
      }
    }
  },

  // Vite builds workers in a separate pass with its own default asset names, which wrote a second
  // copy of the SDK wasm under assets/. One naming scheme makes both passes emit the same file.
  worker: {
    rollupOptions: { output: { assetFileNames: 'static/[name].[hash][extname]' } }
  },

  resolve: {
    // @capacitor/core MUST resolve to a single instance. Without this, Rollup
    // inlines a second copy of the Capacitor runtime into the walletconnect
    // chunk; that second `createCapacitor()` is NOT the one wired to
    // `window.Capacitor`, so `registerPlugin('Reown')` on it dispatches into a
    // dead bridge and every native Reown call hangs forever (bridge/EVM connect
    // stuck on "Preparing connection…"). Deduping collapses it to the live
    // runtime. (Same class of bug as the dexie/@miden-sdk duplication.)
    dedupe: ['@capacitor/core'],
    // NOTE: the eager→lazy @miden-sdk/miden-sdk redirect is done by the
    // `miden-sdk-eager-to-lazy` plugin above (resolveId), NOT here. A
    // resolve.alias entry can't win: @miden-sdk/vite-plugin installs its own
    // `^@miden-sdk/miden-sdk$` alias (→ package dir → eager) that takes
    // precedence in the alias array.
    alias: {
      lib: resolve(__dirname, 'src/lib'),
      app: resolve(__dirname, 'src/app'),
      shared: resolve(__dirname, 'src/shared'),
      components: resolve(__dirname, 'src/components'),
      screens: resolve(__dirname, 'src/screens'),
      utils: resolve(__dirname, 'src/utils'),
      stories: resolve(__dirname, 'src/stories'),
      // Mock webextension-polyfill for mobile
      'webextension-polyfill': resolve(__dirname, 'src/lib/webextension-polyfill-mock.js')
    }
  },

  define: {
    'process.env.VERSION': JSON.stringify(pkg.version),
    'process.env.MIDEN_PLATFORM': JSON.stringify('mobile'),
    'process.env.MIDEN_UPDATE_NOTIFICATIONS': JSON.stringify(process.env.MIDEN_UPDATE_NOTIFICATIONS ?? 'true'),
    'process.env.MIDEN_USE_MOCK_CLIENT': JSON.stringify(process.env.MIDEN_USE_MOCK_CLIENT ?? 'false'),
    // Issue #260: hardcoded OFF on mobile — Capacitor / WKWebView / Android
    // WebView have no chrome.offscreen document to rehost the client into.
    'process.env.MIDEN_USE_OFFSCREEN_CLIENT': JSON.stringify('false'),
    'process.env.MIDEN_WRITE_DEADLINE_MS': JSON.stringify(process.env.MIDEN_WRITE_DEADLINE_MS ?? '180000'),
    'process.env.MIDEN_NETWORK': JSON.stringify(process.env.MIDEN_NETWORK ?? ''),
    'process.env.MIDEN_NOTE_TRANSPORT_URL': JSON.stringify(process.env.MIDEN_NOTE_TRANSPORT_URL ?? ''),
    'process.env.MIDEN_E2E_TEST': JSON.stringify(process.env.MIDEN_E2E_TEST ?? 'false'),
    'process.env.MIDEN_E2E_SKIP_MARKETS_GEO': JSON.stringify('false'),
    'process.env.MIDEN_E2E_NO_TRANSACTIONS': JSON.stringify(
      process.env.MIDEN_E2E_TEST === 'true' && process.env.MIDEN_E2E_NO_TRANSACTIONS === 'true' ? 'true' : 'false'
    ),
    'process.env.MIDEN_E2E_PIN_TESTNET': JSON.stringify(
      process.env.MIDEN_E2E_TEST === 'true' && process.env.MIDEN_E2E_PIN_TESTNET === 'true' ? 'true' : 'false'
    ),
    'process.env.MIDEN_E2E_FALCON_GUARDIAN_URL': JSON.stringify(process.env.MIDEN_E2E_FALCON_GUARDIAN_URL ?? ''),
    'process.env.MIDEN_E2E_ONE_CLICK_TESTNET': JSON.stringify(process.env.MIDEN_E2E_ONE_CLICK_TESTNET ?? 'false'),
    'process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY': JSON.stringify(
      process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY ?? ''
    ),
    // Bridge config E2E source; see vite.extension.config.ts.
    'process.env.MIDEN_REMOTE_CONFIG_URL': JSON.stringify(process.env.MIDEN_REMOTE_CONFIG_URL ?? ''),
    // Explore catalog E2E source; see vite.extension.config.ts.
    'process.env.MIDEN_EXPLORE_CONFIG_URL': JSON.stringify(process.env.MIDEN_EXPLORE_CONFIG_URL ?? ''),
    'process.env.MIDEN_FEE_FAUCET_ID': JSON.stringify(process.env.MIDEN_FEE_FAUCET_ID ?? ''),
    // Loopback-only development override of the encrypted-backup base URL; see vite.extension.config.ts.
    'process.env.MIDEN_WALLET_API_URL': JSON.stringify(process.env.MIDEN_WALLET_API_URL ?? ''),
    // Loopback-only development override of the actionable alerts push base URL; see vite.extension.config.ts.
    'process.env.MIDEN_ALERTS_API_URL': JSON.stringify(process.env.MIDEN_ALERTS_API_URL ?? ''),
    // Loopback-only development override of the deposit relay base URL; see vite.extension.config.ts.
    'process.env.MIDEN_EVM_RELAY_URL': JSON.stringify(process.env.MIDEN_EVM_RELAY_URL ?? ''),
    'process.env.COMMAND_AI_PROXY_URL': JSON.stringify(process.env.COMMAND_AI_PROXY_URL ?? ''),
    // E2E behaviour opt-outs — see vite.extension.config.ts. Default 'false'.
    // (The side-panel one is inert on mobile — no chrome.sidePanel — but it is
    // still defined so the read folds to a constant like every other flag here;
    // the shared onboarding code that reads it is in this bundle too.)
    'process.env.MIDEN_E2E_DISABLE_SIDEPANEL': JSON.stringify(process.env.MIDEN_E2E_DISABLE_SIDEPANEL ?? 'false'),
    'process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES': JSON.stringify(
      process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES ?? 'false'
    ),
    'process.env.E2E_EVM_RPC_URL': JSON.stringify(process.env.E2E_EVM_RPC_URL ?? ''),
    'process.env.MIDEN_E2E_USDCX_CHAIN': JSON.stringify(process.env.MIDEN_E2E_USDCX_CHAIN ?? ''),
    'process.env.WALLETCONNECT_PROJECT_ID': JSON.stringify(process.env.WALLETCONNECT_PROJECT_ID ?? ''),
    // dApp-bridge debug logging: `dappDebug` (lib/miden/back/dapp.ts) and `dlog`
    // (lib/dapp-browser/message-handler.ts) both read this. It MUST be defined in
    // every config that bundles either module — an un-defined `process.env.X` read
    // is rewritten to `{}.X`, i.e. `undefined`, so the flag would be permanently
    // off and the documented `DEBUG_DAPP_BRIDGE=1` escape hatch would do nothing.
    'process.env.DEBUG_DAPP_BRIDGE': JSON.stringify(process.env.DEBUG_DAPP_BRIDGE ?? ''),
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
    'process.env.MODE_ENV': JSON.stringify(process.env.MODE_ENV ?? 'development'),
    // Mobile (Capacitor / WKWebView / Android WebView) cannot use the
    // chrome.offscreen path — that API only exists in Chrome MV3 extensions.
    // Force the flag false at build time so a stray shell env never opts
    // mobile into a code path it can't run. The runtime guard
    // (isOffscreenAvailable) also catches it, but pinning the build-time
    // constant lets dead-code elimination drop the offscreen import entirely.
    'process.env.MIDEN_USE_OFFSCREEN_PROVING': JSON.stringify('false'),
    'process.env.APTABASE_APP_KEY': JSON.stringify(process.env.APTABASE_APP_KEY ?? ''),
    'process.env.APTABASE_HOST': JSON.stringify(process.env.APTABASE_HOST ?? ''),
    'process.env.WALLET_BUILD_TARGET': JSON.stringify('mobile'),
    'process.env.WALLET_BUILD_REVISION': JSON.stringify(walletBuildIdentity.revision),
    'process.env.WALLET_BUILD_DIRTY': JSON.stringify(walletBuildIdentity.dirty),
    'process.env.SENTRY_DSN': JSON.stringify(process.env.SENTRY_DSN ?? ''),
    'process.env.FEATURE_ELIGIBILITY_URL': JSON.stringify(process.env.FEATURE_ELIGIBILITY_URL ?? ''),
    'process.env.MIDEN_ELIGIBILITY_OPEN': JSON.stringify(devEligibilityOpen(process.env) ? 'true' : ''),
    'process.browser': 'true',
    global: 'globalThis'
  }
});
