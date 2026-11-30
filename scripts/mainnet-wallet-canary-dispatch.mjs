import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

const REPOSITORY = '0xMiden/wallet';
const REPOSITORY_ID = 853430876;
const WORKFLOW_PATH = '.github/workflows/e2e-mainnet-wallet-canary.yml';
const BRANCH = 'main';
const REF = 'refs/heads/main';
const JOB = 'wallet-canary';
const RUNNER_GROUP = 'wallet-canary-protected';
const SLOT_MS = 5 * 60_000;
const SHA = /^[a-f0-9]{40}$/;

function numericId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && Number.isSafeInteger(Number(value));
}

function canaryRepository(value) {
  return value?.id === REPOSITORY_ID && value.full_name === REPOSITORY;
}

export function requireCanaryDispatchSlot(mode, slot, now = Date.now()) {
  if (mode !== 'canary' && mode !== 'canary-recover') throw new Error('Invalid wallet canary dispatch mode.');
  const start = Date.parse(slot);
  if (
    typeof slot !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:[0-5][05]:00Z$/.test(slot) ||
    !Number.isFinite(start) ||
    new Date(start).toISOString() !== slot.replace(/Z$/, '.000Z') ||
    start > now
  )
    throw new Error('Wallet canary dispatch needs a valid, already due five-minute UTC slot.');
  if (mode === 'canary' && now >= start + SLOT_MS)
    throw new Error('Fresh wallet canary slot elapsed before launch. No browser was started for this dispatch.');
}

export async function verifyCanaryDispatch(env, event, readMetadata, now = Date.now()) {
  const { MAINNET_SWAP_MODE: mode, MAINNET_CANARY_SLOT: slot, MAINNET_CANARY_POLICY: policy } = env;
  requireCanaryDispatchSlot(mode, slot, now);
  if (policy !== 'active' && !(policy === 'recovery-only' && mode === 'canary-recover'))
    throw new Error('Repository wallet canary policy does not authorize this dispatch mode.');

  const { MAINNET_CANARY_WORKFLOW_ID: workflowId, GITHUB_RUN_ID: runId, GITHUB_SHA: sha } = env;
  if (
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    env.GITHUB_REPOSITORY !== REPOSITORY ||
    env.GITHUB_REPOSITORY_ID !== String(REPOSITORY_ID) ||
    env.GITHUB_REF !== REF ||
    env.GITHUB_REF_PROTECTED !== 'true' ||
    env.GITHUB_WORKFLOW_REF !== `${REPOSITORY}/${WORKFLOW_PATH}@${REF}` ||
    env.GITHUB_WORKFLOW_SHA !== sha ||
    !SHA.test(sha ?? '') ||
    env.GITHUB_JOB !== JOB ||
    env.GITHUB_RUN_ATTEMPT !== '1' ||
    env.RUNNER_ENVIRONMENT !== 'self-hosted' ||
    env.RUNNER_OS !== 'Linux' ||
    !env.RUNNER_NAME ||
    !numericId(runId) ||
    !numericId(workflowId) ||
    !canaryRepository(event?.repository) ||
    ![BRANCH, REF].includes(event.ref) ||
    event.inputs?.mode !== mode ||
    event.inputs?.slot_start !== slot
  )
    throw new Error('Wallet canary context does not match a protected first-attempt dispatch.');

  const repo = `repos/${REPOSITORY}`;
  const attempt = `${repo}/actions/runs/${runId}/attempts/1`;
  const [branch, workflow, run, listing] = await Promise.all([
    readMetadata(`${repo}/branches/${BRANCH}`),
    readMetadata(`${repo}/actions/workflows/${workflowId}`),
    readMetadata(attempt),
    readMetadata(`${attempt}/jobs?per_page=2`)
  ]);
  if (branch?.name !== BRANCH || branch.protected !== true)
    throw new Error('GitHub does not identify main as a protected branch.');
  if (workflow?.id !== Number(workflowId) || workflow.path !== WORKFLOW_PATH || workflow.state !== 'active')
    throw new Error('GitHub workflow registration does not match the configured wallet canary ID.');
  if (
    run?.id !== Number(runId) ||
    run.run_attempt !== 1 ||
    run.workflow_id !== Number(workflowId) ||
    run.path !== WORKFLOW_PATH ||
    run.event !== 'workflow_dispatch' ||
    run.head_branch !== BRANCH ||
    run.head_sha !== sha ||
    run.display_title !== `Wallet canary ${mode} ${slot}` ||
    !canaryRepository(run.repository) ||
    !canaryRepository(run.head_repository)
  )
    throw new Error('GitHub run does not match the requested wallet canary slot and source.');
  const job = Array.isArray(listing?.jobs) && listing.jobs.length === 1 ? listing.jobs[0] : undefined;
  if (
    listing?.total_count !== 1 ||
    job?.name !== JOB ||
    job.run_id !== Number(runId) ||
    job.run_attempt !== 1 ||
    job.head_branch !== BRANCH ||
    job.head_sha !== sha ||
    job.status !== 'in_progress' ||
    job.runner_name !== env.RUNNER_NAME ||
    job.runner_group_name !== RUNNER_GROUP ||
    !Array.isArray(job.labels) ||
    !job.labels.includes(JOB)
  )
    throw new Error('GitHub did not confirm the single running wallet canary job.');
}

async function readGitHub(path) {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('GitHub Actions read access is required to verify the wallet canary dispatch.');
  try {
    const response = await fetch(`https://api.github.com/${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    });
    if (response.ok) return await response.json();
  } catch {
    // The token and response bytes stay outside logs.
  }
  throw new Error('GitHub metadata could not be read for the wallet canary dispatch.');
}

async function main() {
  const env = process.env;
  if (process.argv[2] === 'check-slot')
    return requireCanaryDispatchSlot(env.MAINNET_SWAP_MODE, env.MAINNET_CANARY_SLOT);
  if (process.argv[2] !== 'verify' || !env.GITHUB_EVENT_PATH) throw new Error('Missing GitHub dispatch context.');
  let event;
  try {
    event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    throw new Error('GitHub dispatch context could not be read.');
  }
  return verifyCanaryDispatch(env, event, readGitHub);
}

if (basename(process.argv[1] ?? '') === 'mainnet-wallet-canary-dispatch.mjs') {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
