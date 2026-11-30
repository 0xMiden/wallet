/**
 * @jest-environment node
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import YAML from 'yaml';

const workflow = readFileSync(resolve(__dirname, '../.github/workflows/pr-compile-surfaces.yml'), 'utf8');
const compileWorkflow = YAML.parseDocument(workflow);

it('builds a linked SDK once on Linux and binds each compile job to the same artifact', () => {
  expect(workflow).toMatch(/  prepare-linked-sdk:\n[\s\S]+?runs-on: ubuntu-latest/);
  expect(workflow.match(/uses: \.\/\.github\/actions\/inject-linked-web-sdk-pr/g)).toHaveLength(1);
  expect(workflow.match(/needs: prepare-linked-sdk/g)).toHaveLength(3);
  expect(workflow.match(/artifact-id: \$\{\{ needs\.prepare-linked-sdk\.outputs\.artifact-id \}\}/g)).toHaveLength(3);
});

it('publishes the packed SDK and retains it for partial workflow reruns', () => {
  expect(compileWorkflow.getIn(['jobs', 'prepare-linked-sdk', 'outputs', 'artifact-id'])).toBe(
    '${{ steps.upload.outputs.artifact-id }}'
  );
  const steps = compileWorkflow.getIn(['jobs', 'prepare-linked-sdk', 'steps']);
  if (!YAML.isSeq(steps)) throw new Error('Missing portable SDK producer steps');
  expect(steps.toJSON()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        run: expect.stringContaining('compile-surfaces-portable-sdk.cjs pack "$RUNNER_TEMP/portable-sdk"')
      })
    ])
  );
  const upload = steps.items.find(step => YAML.isMap(step) && step.get('id') === 'upload');
  if (!YAML.isMap(upload)) throw new Error('Missing portable SDK upload');
  expect(upload.get('uses')).toMatch(/^actions\/upload-artifact@/);
  expect(upload.getIn(['with', 'path'])).toBe('${{ runner.temp }}/portable-sdk');
  expect(upload.getIn(['with', 'retention-days'])).toBeGreaterThanOrEqual(30);
});

it('extracts the exact-ID SDK artifact into the manifest directory', () => {
  const action = YAML.parseDocument(
    readFileSync(resolve(__dirname, '../.github/actions/restore-linked-web-sdk/action.yml'), 'utf8')
  );
  const steps = action.getIn(['runs', 'steps']);
  if (!YAML.isSeq(steps)) throw new Error('Missing portable SDK restore steps');
  expect(steps.toJSON()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        uses: expect.stringMatching(/^actions\/download-artifact@/),
        with: {
          'artifact-ids': '${{ inputs.artifact-id }}',
          'merge-multiple': true,
          path: '${{ runner.temp }}/portable-sdk'
        }
      }),
      expect.objectContaining({
        run: 'node scripts/compile-surfaces-portable-sdk.cjs restore "$RUNNER_TEMP/portable-sdk"'
      })
    ])
  );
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
    devDependencies: { '@miden-sdk/react': '0.18.2', '@miden-sdk/vite-plugin': '0.18.2' },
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
      devDependencies: {
        '@miden-sdk/react': `file:${resolve(root, 'react', 'package.tgz')}`,
        '@miden-sdk/vite-plugin': `file:${resolve(root, 'vite-plugin', 'package.tgz')}`
      },
      resolutions: { lodash: '4.17.21' }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
