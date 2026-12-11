import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react-swc';
import { resolve } from 'node:path';
import { defineConfig, transformWithOxc, type Plugin } from 'vite';

import extension from '../../../vite.extension.config';

const root = resolve(import.meta.dirname, '../../..');
const stubs = resolve(import.meta.dirname, 'stubs.tsx');
const faucetIdStub = resolve(import.meta.dirname, 'useMidenFaucetId.stub.ts');
const historyStub = resolve(import.meta.dirname, 'History.stub.tsx');
const webextStub = resolve(import.meta.dirname, 'webextension-polyfill.stub.ts');

const compileSvgJsx: Plugin = {
  name: 'markets-svg-jsx-compile',
  enforce: 'pre',
  async transform(code, id) {
    if (!id.endsWith('?svgr')) return;
    const transformed = await transformWithOxc(code, id, {
      lang: 'jsx',
      jsx: { runtime: 'classic' }
    });
    return { code: transformed.code, map: transformed.map, moduleType: 'js' };
  }
};

const aliasFrontBarrel: Plugin = {
  name: 'markets-alias-front-barrel',
  enforce: 'pre',
  resolveId(source, importer) {
    if (
      importer &&
      (source === './front' || source === '../front' || source === './front/index') &&
      importer.includes('/src/lib/miden/')
    ) {
      return stubs;
    }
    return null;
  }
};

export default defineConfig({
  root: import.meta.dirname,
  publicDir: resolve(root, 'public'),
  plugins: [
    aliasFrontBarrel,
    tailwind(),
    react(),
    ...extension.plugins!.filter(plugin => plugin && 'name' in plugin && plugin.name === 'svg-to-react'),
    compileSvgJsx
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: /^webextension-polyfill$/, replacement: webextStub },
      { find: /^app\/hooks\/useMidenFaucetId$/, replacement: faucetIdStub },
      { find: /^app\/templates\/history\/History$/, replacement: historyStub },
      ...[
        'lib/woozie',
        'app/hooks/useBackWithFallback',
        'app/hooks/useHardwareProtector',
        'app/hooks/useHasUnreadActivity',
        'app/hooks/useHiddenTokens',
        'app/env',
        'app/templates/WalletPostQuantumBadge',
        'app/templates/history/useActivityClaimList',
        'lib/mobile/haptics',
        'lib/mobile/external-browser',
        'lib/mobile/useCloseOnBack',
        'lib/mobile/useHideNavbarWhileOpen',
        'lib/telemetry',
        'lib/telemetry/use-user-visible-error',
        'lib/miden/repo',
        'lib/miden/front',
        'lib/miden/front/storage',
        'lib/miden/front/claimable-notes',
        'lib/miden/front/use-tracked-position',
        'lib/miden/swap/tokens',
        'lib/miden/swap/use-swap-tokens',
        'lib/miden-chain/effective-endpoints',
        'lib/miden-chain/constants',
        'lib/store',
        'lib/platform',
        'lib/platform/storage-adapter',
        'lib/prices/display-cache',
        'lib/prices/display-klines',
        'lib/prices/use-quote-clock',
        'lib/token-list/runtime',
        'lib/token-list/useTokenVerification',
        'lib/token-list/useTokenLogoUri',
        'lib/remote-config/runtime',
        'lib/remote-config/use-feature-availability',
        'lib/remote-config/token-availability',
        'lib/remote-config/token-labels',
        'lib/perps/use-perps-availability',
        'lib/perps/use-perps-exposure-bootstrap',
        'lib/perps/use-perps-transfer-reconciler',
        'screens/perps/usePerpsRuntime',
        'lib/predictions/signing',
        'lib/predictions/use-predictions-availability',
        'lib/predictions/use-predictions-exposure-bootstrap',
        'lib/predictions/recovery/scanner',
        'screens/predictions/usePredictionsRuntime',
        'screens/command/command-ai-plan',
        'screens/command/useCommandPortfolio',
        'screens/command/CommandRecentActions',
        'screens/command/CommandHomePrompts'
      ].map(path => ({ find: new RegExp('^' + path + '$'), replacement: stubs })),
      { find: /^\.\/usePredictionsRuntime$/, replacement: stubs },
      { find: /^\.\/usePerpsRuntime$/, replacement: stubs },
      { find: /^\.\/command-ai-plan$/, replacement: stubs },
      { find: /^\.\/useCommandPortfolio$/, replacement: stubs },
      { find: /^\.\/CommandRecentActions$/, replacement: stubs },
      { find: /^\.\/CommandHomePrompts$/, replacement: stubs },
      ...['app', 'components', 'lib', 'utils', 'screens', 'shared'].map(path => ({
        find: new RegExp('^' + path + '/'),
        replacement: resolve(root, 'src', path) + '/'
      }))
    ]
  },
  server: { host: '127.0.0.1', port: 5197, strictPort: true, fs: { allow: [root] } },
  define: { 'process.env': {}, global: 'globalThis' }
});
