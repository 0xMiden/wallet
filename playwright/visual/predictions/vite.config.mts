import { resolve } from 'node:path';

import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react-swc';
import { defineConfig, transformWithOxc, type Plugin } from 'vite';

import extension from '../../../vite.extension.config';

const root = resolve(import.meta.dirname, '../../..');
const stubs = resolve(import.meta.dirname, 'stubs.tsx');

const compileSvgJsx: Plugin = {
  name: 'predictions-svg-jsx-compile',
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

export default defineConfig({
  root: import.meta.dirname,
  publicDir: resolve(root, 'public'),
  plugins: [
    tailwind(),
    react(),
    ...extension.plugins!.filter(plugin => plugin && 'name' in plugin && plugin.name === 'svg-to-react'),
    compileSvgJsx
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      ...[
        'lib/woozie',
        'app/hooks/useBackWithFallback',
        'app/hooks/useHardwareProtector',
        'app/hooks/useHasUnreadActivity',
        'lib/mobile/haptics',
        'lib/mobile/useCloseOnBack',
        'lib/mobile/useHideNavbarWhileOpen',
        'lib/telemetry',
        'lib/telemetry/use-user-visible-error',
        'lib/markets/hooks',
        'lib/miden/front/storage',
        'lib/miden/repo',
        'lib/store',
        'lib/platform',
        'lib/platform/storage-adapter',
        'lib/perps/use-perps-availability',
        'lib/predictions/signing',
        'lib/predictions/use-predictions-availability',
        'lib/predictions/use-predictions-exposure-bootstrap',
        'lib/predictions/recovery/scanner',
        'screens/predictions/usePredictionsRuntime'
      ].map(path => ({ find: new RegExp('^' + path + '$'), replacement: stubs })),
      { find: /^\.\/usePredictionsRuntime$/, replacement: stubs },
      ...['app', 'components', 'lib', 'utils', 'screens', 'shared'].map(path => ({
        find: new RegExp('^' + path + '/'),
        replacement: resolve(root, 'src', path) + '/'
      }))
    ]
  },
  server: { host: '127.0.0.1', port: 5196, strictPort: true, fs: { allow: [root] } },
  define: { 'process.env': {}, global: 'globalThis' }
});
