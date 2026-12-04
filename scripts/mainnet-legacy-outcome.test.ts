/** @jest-environment node */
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
