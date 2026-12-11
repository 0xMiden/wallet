#!/usr/bin/env node
/**
 * Runs the CI funds snapshot (snapshot.mjs) with the given arguments:
 *
 *   node scripts/ci-funds/run.mjs --out <file> [--phase inventory|start|end]
 *
 * It bundles snapshot.mjs with esbuild first. @miden/hd-key, the wallet's derivation package, ships extensionless ESM
 * imports, which a bundler reads and Node does not. Every other package stays external and loads from node_modules,
 * so the bundle goes under node_modules/.cache, where Node finds them.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outfile = join(root, 'node_modules', '.cache', 'ci-funds', 'snapshot.mjs');
mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [join(root, 'scripts', 'ci-funds', 'snapshot.mjs')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
  plugins: [
    {
      name: 'external-packages-but-hd-key',
      setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, args =>
          args.path === '@miden/hd-key' ? undefined : { path: args.path, external: true }
        );
      }
    }
  ]
});

const result = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, CI_FUNDS_SNAPSHOT_MAIN: '1' }
});
process.exit(result.status ?? 1);
