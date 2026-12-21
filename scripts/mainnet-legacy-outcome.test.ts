/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import YAML from 'yaml';

import { chooseSwapCheckpoint } from './mainnet-swap-artifacts.mjs';

const base = 50;
const repository = { id: 853430876 };
const run = {
  id: 51,
  repository,
  head_repository: repository,
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  event: 'schedule',
  path: '.github/workflows/e2e-mainnet-nightly.yml',
  workflow_id: 391951744,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure'
};
const funded = { name: 'Run the mainnet AggLayer loop', status: 'completed', conclusion: 'failure', number: 16 };
const verified = {
  name: 'Verify original AggLayer failure is settled',
  status: 'completed',
  conclusion: 'success',
  number: 17
};
const job = {
  name: 'Chrome mainnet AggLayer loop',
  run_id: run.id,
  head_sha: run.head_sha,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure',
  steps: [funded, verified]
};

function recover(previous = run, jobSet = [job]) {
  return chooseSwapCheckpoint(
    [previous, { ...run, id: base }],
    async () => ({ artifacts: [] }),
    async () => ({ jobs: jobSet, total_count: jobSet.length }),
    base
  );
}

it('advances past a failed AggLayer loop only after its original official settlement check succeeds', async () => {
  await expect(recover()).resolves.toEqual({ bootstrap: true });
});

const unverified: Array<[string, typeof run, Array<typeof job>]> = [
  ['missing verification', run, [{ ...job, steps: [funded] }]],
  ['skipped verification', run, [{ ...job, steps: [funded, { ...verified, conclusion: 'skipped' }] }]],
  ['verification before spending', run, [{ ...job, steps: [funded, { ...verified, number: 15 }] }]],
  ['ambiguous verification', run, [{ ...job, steps: [funded, verified, verified] }]],
  ['different source', run, [{ ...job, head_sha: 'b'.repeat(40) }]],
  ['a rerun', run, [{ ...job, run_attempt: 2 }]],
  ['another repository', { ...run, head_repository: { id: 1 } }, [job]],
  ['another branch', { ...run, head_branch: 'feature' }, [job]],
  ['a still active run', { ...run, status: 'in_progress' }, [job]]
];

it.each(unverified)('keeps legacy spending blocked for %s', async (_name, previous, jobSet) => {
  await expect(recover(previous, jobSet)).rejects.toThrow('Unresolved legacy activity in run 51');
});

describe('the original AggLayer settlement verifier', () => {
  const workflow = YAML.parse(
    readFileSync(resolve(__dirname, '../.github/workflows/e2e-mainnet-nightly.yml'), 'utf8')
  ) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
  };
  const command = workflow.jobs['mainnet-agglayer']?.steps.find(step => step.name === verified.name)?.run;
  const binding = { run: String(run.id), attempt: String(run.run_attempt), source: run.head_sha };
  const deadline = { ...binding, kind: 'deadline-before-submit' };
  const history = { ...binding, kind: 'history-before-wallet' };
  const spending = { hash: `0x${'b'.repeat(64)}`, feeWei: '1000' };
  const revert = { ...binding, kind: 'finalized-revert', ...spending };

  function verify(proof?: object) {
    if (!command) throw new Error('Missing original AggLayer settlement verifier');
    const directory = mkdtempSync(resolve(tmpdir(), 'wallet-agglayer-outcome-'));
    try {
      if (proof) {
        const contents = JSON.stringify(proof);
        for (const stem of ['agglayer-revert', 'agglayer-deposit']) {
          writeFileSync(resolve(directory, `${stem}-${binding.run}-${binding.attempt}.json`), contents, {
            mode: 0o600
          });
        }
      }
      const result = spawnSync('bash', ['-e', '-c', command], {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          GITHUB_RUN_ID: binding.run,
          GITHUB_RUN_ATTEMPT: binding.attempt,
          GITHUB_SHA: binding.source,
          RUNNER_TEMP: directory
        },
        encoding: 'utf8',
        timeout: 5_000
      });
      expect(result.error).toBeUndefined();
      return result.status;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it.each([deadline, history, revert])('accepts exact $kind evidence', proof => {
    expect(verify(proof)).toBe(0);
  });

  it.each([
    ['absent evidence', undefined],
    ['another run', { ...deadline, run: '52' }],
    ['another attempt', { ...history, attempt: '2' }],
    ['another source', { ...revert, source: 'c'.repeat(40) }],
    ['an unknown kind carrying otherwise valid spending evidence', { ...revert, kind: 'unknown' }],
    ['deadline-before-submit evidence carrying spending fields', { ...deadline, ...spending }],
    ['history-before-wallet evidence carrying spending fields', { ...history, ...spending }]
  ] as const)('rejects %s', (_reason, proof) => {
    expect(verify(proof)).toBe(1);
  });
});

it('records a read-only AggLayer history failure before opening the wallet and rethrows it', () => {
  const source = readFileSync(
    resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-agglayer-loop.spec.ts'),
    'utf8'
  );
  const openWallet = source.indexOf('await openPlainAccount(walletA)');
  expect(openWallet).toBeGreaterThan(0);
  expect(source.slice(0, openWallet).replace(/\s+/g, ' ')).toMatch(
    /await fetchIndexedDeposits\(AGGLAYER_INDEXER, evm\.address, readAgglayerIndexerWithRetry\)\.catch\(\s*\(error: unknown\) => \{\s*writeAgglayerDepositOutcome\(\{ kind: 'history-before-wallet' \}\);\s*throw error;\s*\}\s*\);/
  );
  expect(source.match(/writeAgglayerDepositOutcome\(\{ kind: 'history-before-wallet' \}\)/g)).toHaveLength(1);
});
