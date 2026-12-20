/**
 * Vite config for Chrome-extension content scripts.
 *
 * Chrome MV3 content_scripts (and scripts injected into the page via
 * `document.createElement('script')` without `type="module"`) run as
 * CLASSIC scripts. ES-module output with `import` statements fails to
 * parse silently, leaving window.midenWallet never set.
 *
 * This config builds a single entry at a time as an IIFE with all
 * dynamic imports inlined. Invoke once per entry via CS_ENTRY:
 *   CS_ENTRY=contentScript vite build --config vite.contentScripts.config.ts
 *   CS_ENTRY=addToWindow  vite build --config vite.contentScripts.config.ts
 *   CS_ENTRY=addShieldToWindow vite build --config vite.contentScripts.config.ts
 */
import { resolve } from 'path';

import { devEligibilityOpen } from './src/lib/remote-config/dev-eligibility-open';
import { defineConfig, type Plugin } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

const pkg = require('./package.json');
const TARGET_BROWSER = process.env.TARGET_BROWSER ?? 'chrome';
const ENTRY = process.env.CS_ENTRY;

if (ENTRY !== 'contentScript' && ENTRY !== 'addToWindow' && ENTRY !== 'addShieldToWindow') {
  throw new Error(
    `CS_ENTRY must be 'contentScript', 'addToWindow', or 'addShieldToWindow', got: ${ENTRY ?? '(unset)'}`
  );
}

// Content scripts run in extension pages only — never in mobile or desktop
// hosts — so the intercom mobile/desktop adapters are statically dead.
// `inlineDynamicImports: true` would still drag their transitive deps (the
// full backend `lib/miden/back/*`, which pulls the wasm-bindgen SDK) into
// the bundle, which breaks the IIFE build (TLA in eager.js) and would
// bloat the bundle by ~15 MB. Stub the adapters to empty modules for this
// build. Match both relative specifiers (`./mobile-adapter`) and resolved
// absolute paths.
function stubIntercomPlatformAdapters(): Plugin {
  const isTarget = (id: string) => /(?:^|[\\/])(?:mobile|desktop)-adapter(?:\.[tj]sx?)?$/.test(id);
  const stubSource = 'export default {};';
  return {
    name: 'stub-intercom-platform-adapters',
    enforce: 'pre',
    resolveId(source) {
      if (isTarget(source)) return '\0cs-stub:' + source;
    },
    load(id) {
      if (id.startsWith('\0cs-stub:')) return stubSource;
    }
  };
}

export default defineConfig({
  // Public assets (especially the vendor-prefixed manifest) are handled by
  // vite.extension.config.ts. This partial build must not copy them verbatim.
  publicDir: false,

  plugins: [
    stubIntercomPlatformAdapters(),
    nodePolyfills({
      include: ['buffer', 'util', 'stream', 'assert', 'process'],
      globals: { Buffer: true, process: true }
    })
  ],

  build: {
    outDir: `dist/${TARGET_BROWSER}_unpacked`,
    emptyOutDir: false,
    sourcemap: process.env.MODE_ENV !== 'production',
    target: 'es2022',
    minify: process.env.MODE_ENV === 'production',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: resolve(__dirname, `src/${ENTRY}.ts`),
      output: {
        entryFileNames: `${ENTRY}.js`,
        format: 'iife',
        inlineDynamicImports: true
      }
    }
  },

  resolve: {
    alias: {
      lib: resolve(__dirname, 'src/lib'),
      app: resolve(__dirname, 'src/app'),
      shared: resolve(__dirname, 'src/shared'),
      components: resolve(__dirname, 'src/components'),
      screens: resolve(__dirname, 'src/screens'),
      utils: resolve(__dirname, 'src/utils'),
      buffer: 'buffer',
      stream: 'stream-browserify',
      assert: 'assert'
    }
  },

  define: {
    'process.env.VERSION': JSON.stringify(pkg.version),
    'process.env.TARGET_BROWSER': JSON.stringify(TARGET_BROWSER),
    'process.env.MIDEN_UPDATE_NOTIFICATIONS': JSON.stringify(process.env.MIDEN_UPDATE_NOTIFICATIONS ?? 'false'),
    'process.env.MIDEN_USE_MOCK_CLIENT': JSON.stringify(process.env.MIDEN_USE_MOCK_CLIENT ?? 'false'),
    // Issue #260: offscreen client rehost is Chrome-MV3 only; keep the flag
    // defined (default OFF) so shared code that reads it resolves cleanly.
    'process.env.MIDEN_USE_OFFSCREEN_CLIENT': JSON.stringify(process.env.MIDEN_USE_OFFSCREEN_CLIENT ?? 'false'),
    'process.env.MIDEN_WRITE_DEADLINE_MS': JSON.stringify(process.env.MIDEN_WRITE_DEADLINE_MS ?? '180000'),
    'process.env.MIDEN_NETWORK': JSON.stringify(process.env.MIDEN_NETWORK ?? ''),
    'process.env.MIDEN_NOTE_TRANSPORT_URL': JSON.stringify(process.env.MIDEN_NOTE_TRANSPORT_URL ?? ''),
    'process.env.MIDEN_E2E_TEST': JSON.stringify(process.env.MIDEN_E2E_TEST ?? 'false'),
    'process.env.MIDEN_E2E_SKIP_MARKETS_GEO': JSON.stringify(
      TARGET_BROWSER === 'chrome' ? (process.env.MIDEN_E2E_SKIP_MARKETS_GEO ?? 'false') : 'false'
    ),
    'process.env.MIDEN_E2E_ONE_CLICK_TESTNET': JSON.stringify(process.env.MIDEN_E2E_ONE_CLICK_TESTNET ?? 'false'),
    'process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY': JSON.stringify(
      process.env.MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY ?? ''
    ),
    // Bridge config E2E source; see vite.extension.config.ts.
    'process.env.MIDEN_REMOTE_CONFIG_URL': JSON.stringify(process.env.MIDEN_REMOTE_CONFIG_URL ?? ''),
    // Explore catalog E2E source; see vite.extension.config.ts.
    'process.env.MIDEN_EXPLORE_CONFIG_URL': JSON.stringify(process.env.MIDEN_EXPLORE_CONFIG_URL ?? ''),
    'process.env.MIDEN_FEE_FAUCET_ID': JSON.stringify(process.env.MIDEN_FEE_FAUCET_ID ?? ''),
    // E2E behaviour opt-outs — see vite.extension.config.ts. Default 'false'.
    'process.env.MIDEN_E2E_DISABLE_SIDEPANEL': JSON.stringify(process.env.MIDEN_E2E_DISABLE_SIDEPANEL ?? 'false'),
    'process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES': JSON.stringify(
      process.env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES ?? 'false'
    ),
    'process.env.E2E_EVM_RPC_URL': JSON.stringify(process.env.E2E_EVM_RPC_URL ?? ''),
    'process.env.MIDEN_E2E_USDCX_CHAIN': JSON.stringify(process.env.MIDEN_E2E_USDCX_CHAIN ?? ''),
    // dApp-bridge debug logging: `dappDebug` (lib/miden/back/dapp.ts) and `dlog`
    // (lib/dapp-browser/message-handler.ts) both read this. It MUST be defined in
    // every config that bundles either module — an un-defined `process.env.X` read
    // is rewritten to `{}.X`, i.e. `undefined`, so the flag would be permanently
    // off and the documented `DEBUG_DAPP_BRIDGE=1` escape hatch would do nothing.
    'process.env.DEBUG_DAPP_BRIDGE': JSON.stringify(process.env.DEBUG_DAPP_BRIDGE ?? ''),
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
    'process.env.MODE_ENV': JSON.stringify(process.env.MODE_ENV ?? 'development'),
    'process.env.FEATURE_ELIGIBILITY_URL': JSON.stringify(process.env.FEATURE_ELIGIBILITY_URL ?? ''),
    'process.env.MIDEN_ELIGIBILITY_OPEN': JSON.stringify(devEligibilityOpen(process.env) ? 'true' : ''),
    'process.browser': 'true',
    global: 'globalThis'
  }
});
