/**
 * @jest-environment node
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const workflow = readFileSync(resolve(__dirname, '../.github/workflows/pr-compile-surfaces.yml'), 'utf8');

it('builds a linked SDK once on Linux and binds each compile job to the same artifact', () => {
  expect(workflow).toMatch(/  prepare-linked-sdk:\n[\s\S]+?runs-on: ubuntu-latest/);
  expect(workflow.match(/uses: \.\/\.github\/actions\/inject-linked-web-sdk-pr/g)).toHaveLength(1);
  expect(workflow.match(/needs: prepare-linked-sdk/g)).toHaveLength(3);
  expect(workflow.match(/artifact-id: \$\{\{ needs\.prepare-linked-sdk\.outputs\.artifact-id \}\}/g)).toHaveLength(3);
});

const { restore } = require('./compile-surfaces-portable-sdk.cjs');

it('rewrites dependencies only after all portable packages match the source and the manifest', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'wallet-portable-sdk-'));
  const env = {
    SDK_REPO: '0xMiden/web-sdk',
    SDK_SHA: 'a'.repeat(40),
    GITHUB_SHA: 'b'.repeat(40),
    GITHUB_RUN_ID: '123'
  };
  const packageFile = resolve(root, 'package.json');
  const original = JSON.stringify({
    dependencies: { '@miden-sdk/miden-sdk': '0.18.2' },
    resolutions: { '@miden-sdk/miden-sdk': '0.18.2', lodash: '4.17.21' }
  });
  try {
    const manifest = {
      sdkRepo: env.SDK_REPO,
      sdkSha: env.SDK_SHA,
      walletSha: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID,
      packages: Object.fromEntries(
        ['miden-sdk', 'react', 'vite-plugin'].map(name => {
          mkdirSync(resolve(root, name));
          writeFileSync(resolve(root, name, 'package.tgz'), name);
          return [name, { file: 'package.tgz', sha256: createHash('sha256').update(name).digest('hex') }];
        })
      )
    };
    writeFileSync(resolve(root, 'manifest.json'), JSON.stringify(manifest));
    writeFileSync(packageFile, original);
    expect(() => restore(root, packageFile, { ...env, GITHUB_RUN_ID: '456' })).toThrow('runId');
    writeFileSync(resolve(root, 'vite-plugin', 'package.tgz'), 'bad archive');
    expect(() => restore(root, packageFile, env)).toThrow('Invalid archive digest for vite-plugin');
    expect(readFileSync(packageFile, 'utf8')).toBe(original);
    writeFileSync(resolve(root, 'vite-plugin', 'package.tgz'), 'vite-plugin');
    restore(root, packageFile, env);
    expect(JSON.parse(readFileSync(packageFile, 'utf8'))).toEqual({
      dependencies: { '@miden-sdk/miden-sdk': `file:${resolve(root, 'miden-sdk', 'package.tgz')}` },
      resolutions: { lodash: '4.17.21' }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
