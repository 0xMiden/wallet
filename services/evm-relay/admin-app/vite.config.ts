// The build of the operator dashboard. The Worker serves the files of `admin-dist/` under `/admin/`, behind its gate.
// - `index.html` and `assets/*` need a session. The asset names have a hash.
// - `public/` holds the files with fixed names: the sign-in page (`signin.html`, `signin.js`, `style.css`, the only
//   files that a caller without a session can read) and `theme.js`, the theme script that runs before the first paint.
// The page CSP (PAGE_CSP of src/admin/gate.ts) forbids inline scripts and inline styles, so nothing here may add one.

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react-swc';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

// ADMIN_MOCK_PORT, ADMIN_DEV_PORT and ADMIN_OUT_DIR let two developers (or two agents) work on one machine: each one
// has its own mock, its own dev server and its own build folder. dev/admin-mock.mjs reads ADMIN_OUT_DIR too.
const MOCK_ORIGIN = `http://127.0.0.1:${Number(process.env.ADMIN_MOCK_PORT) || 8791}`;
const DEV_PORT = Number(process.env.ADMIN_DEV_PORT) || 5174;
const OUT_ROOT = process.env.ADMIN_OUT_DIR;
/** Set ADMIN_PRIMITIVES=1 to also build the page of all UI primitives (primitives.html). Never for a deploy. */
const withPrimitives = process.env.ADMIN_PRIMITIVES === '1';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * The Worker serves the sign-in page at `/admin/signin`. The dev server knows only the file name, so it rewrites the
 * path and keeps the query (`?error=<code>`).
 */
function signInRoute(): Plugin {
  return {
    name: 'relay-admin-signin-route',
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        const url = request.url ?? '';
        if (url === '/admin/signin' || url.startsWith('/admin/signin?')) {
          request.url = `/admin/signin.html${url.slice('/admin/signin'.length)}`;
        }
        next();
      });
    }
  };
}

export default defineConfig({
  root: here('.'),
  base: '/admin/',
  plugins: [react(), tailwindcss(), signInRoute()],
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${here('./src')}/` },
      // Radix modals lock the page scroll with react-remove-scroll, which adds a <style> element at run time. The CSP
      // refuses it. This module does the same with the static rule `body[data-scroll-locked]` of src/index.css.
      { find: /^react-style-singleton$/, replacement: here('./src/lib/csp/style-singleton.ts') }
    ]
  },
  build: {
    outDir: OUT_ROOT ? `${OUT_ROOT}/admin` : here('../admin-dist/admin'),
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
    // Modern browsers only: no preload polyfill in the entry.
    modulePreload: { polyfill: false },
    // One chunk for the whole page (about 165 kB gzip: React, Radix, Framer Motion, TanStack Table). The page is an
    // internal tool behind a sign-in, so one request is better than a split.
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      input: withPrimitives
        ? { index: here('./index.html'), primitives: here('./primitives.html') }
        : { index: here('./index.html') }
    }
  },
  server: {
    host: '127.0.0.1',
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      '/admin/api': { target: MOCK_ORIGIN, changeOrigin: false },
      '/admin/auth': { target: MOCK_ORIGIN, changeOrigin: false },
      // POST /__mock/reset of the mock: reset the one-time switches, the rebalance state and the controls.
      '/__mock': { target: MOCK_ORIGIN, changeOrigin: false }
    }
  },
  preview: { host: '127.0.0.1', port: 5174, strictPort: true }
});
