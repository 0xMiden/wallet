import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { projectReport, summarizeSwap } from './swap-feed-projection.mjs';

const repoId = 853430876;
const workflowId = 391951744;
const workflowPath = '.github/workflows/e2e-mainnet-nightly.yml';
const archiveLimit = 576 * 1024;
const zipReader = fileURLToPath(new URL('./read-swap-report.py', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const key = row => `${row.runId}-${row.runAttempt}`;
const ref = row => (row ? { runId: row.runId, runAttempt: row.runAttempt } : null);
const attemptTime = row => Date.parse(row.swap?.testedAt ?? row.startedAt ?? row.createdAt);
const lastActivity = run =>
  Math.max(Date.parse(run.updated_at ?? run.created_at), Date.parse(run.run_started_at ?? run.created_at));
const newestFirst = (a, b) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
  Number(b.runId) - Number(a.runId) ||
  Number(b.runAttempt) - Number(a.runAttempt);

function gh(path, flags = [], maxBuffer = 32 * 1024 * 1024) {
  try {
    return execFileSync('gh', ['api', '--hostname', 'github.com', ...flags, `repos/0xMiden/wallet/actions/${path}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer,
      timeout: 90_000
    });
  } catch {
    throw new Error(`GitHub request failed for ${path.split('?')[0]}`);
  }
}
const json = (path, flags) => JSON.parse(gh(path, flags));
const github = {
  runs(start, end) {
    const query = new URLSearchParams({ branch: 'main', created: `${start}..${end}`, per_page: '100' });
    const pages = json(`workflows/${workflowId}/runs?${query}`, ['--paginate', '--slurp']);
    const runs = pages.flatMap(page => page.workflow_runs);
    const uniqueIds = new Set(runs.map(run => run.id));
    if (!pages.length || pages.some(page => page.total_count !== runs.length) || uniqueIds.size !== runs.length) {
      throw new Error('Incomplete nightly run listing');
    }
    return runs;
  },
  attempt: (id, attempt) => json(`runs/${id}/attempts/${attempt}`),
  artifacts: (id, name) => json(`runs/${id}/artifacts?name=${name}&per_page=2`),
  jobs(id, attempt) {
    const { jobs, total_count } = json(`runs/${id}/attempts/${attempt}/jobs?per_page=100`);
    if (jobs.length !== total_count) throw new Error('Incomplete nightly job listing');
    return jobs;
  },
  archive: id => gh(`artifacts/${id}/zip`, [], archiveLimit)
};

const id = value => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid Actions ID');
  return String(value);
};
const time = value => (value == null ? null : new Date(value).toISOString());
const publicRepo = repo => repo?.id === repoId && repo.full_name === '0xMiden/wallet';
function trusted(run) {
  return (
    publicRepo(run.repository) &&
    publicRepo(run.head_repository) &&
    run.head_branch === 'main' &&
    run.workflow_id === workflowId &&
    run.path === workflowPath &&
    ['schedule', 'workflow_dispatch'].includes(run.event)
  );
}
function state(item) {
  const statuses = ['requested', 'queued', 'pending', 'waiting', 'in_progress', 'completed'];
  const conclusions = [
    'success',
    'failure',
    'timed_out',
    'cancelled',
    'skipped',
    'action_required',
    'neutral',
    'stale',
    'startup_failure'
  ];
  return {
    status: statuses.includes(item.status) ? item.status : 'unknown',
    conclusion: item.conclusion == null ? null : conclusions.includes(item.conclusion) ? item.conclusion : 'unknown'
  };
}
function metadata(run) {
  if (!trusted(run) || typeof run.head_sha !== 'string' || !/^[a-f0-9]{40}$/.test(run.head_sha) || !run.created_at) {
    throw new Error('Invalid nightly run');
  }
  return {
    runId: id(run.id),
    runAttempt: id(run.run_attempt),
    runNumber: id(run.run_number),
    event: run.event,
    sourceSha: run.head_sha,
    sourceRef: 'refs/heads/main',
    trustedSource: true,
    ...state(run),
    createdAt: time(run.created_at),
    startedAt: ['in_progress', 'completed'].includes(run.status) ? time(run.run_started_at) : null,
    completedAt: null,
    reportAvailability: run.status === 'completed' ? 'missing' : 'unknown'
  };
}

// Only the named, digest-bound, single-file report may reach the public projection.
function reportArtifact(source, row) {
  const name = `wallet-e2e-v1-${key(row)}-mainnet`;
  const { artifacts, total_count } = source.artifacts(row.runId, name);
  if (total_count === 0 && artifacts.length === 0) return { availability: 'missing' };
  const rejected = { availability: 'rejected' };
  if (total_count !== 1 || artifacts.length !== 1) return rejected;
  const [artifact] = artifacts;
  const binding = artifact?.workflow_run;
  if (
    !binding ||
    artifact.name !== name ||
    String(binding.id) !== row.runId ||
    binding.head_sha !== row.sourceSha ||
    binding.head_branch !== 'main' ||
    binding.repository_id !== repoId ||
    binding.head_repository_id !== repoId
  ) {
    return rejected;
  }
  if (artifact.expired === true) return { availability: 'expired' };
  if (
    artifact.expired !== false ||
    !Number.isSafeInteger(artifact.id) ||
    artifact.id <= 0 ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes <= 0 ||
    artifact.size_in_bytes > archiveLimit ||
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
  )
    return rejected;
  return { artifact };
}

function readReport(source, artifact, row, job) {
  const bytes = source.archive(artifact.id);
  if (bytes.length !== artifact.size_in_bytes || `sha256:${digest(bytes)}` !== artifact.digest) return null;
  const decoded = spawnSync('python3', ['-I', '-S', zipReader], { input: bytes, maxBuffer: 512 * 1024, timeout: 5000 });
  if (decoded.error) throw new Error('Could not run report ZIP reader');
  if (decoded.status !== 0) return null;
  try {
    const payload = JSON.parse(decoded.stdout);
    if (typeof payload?.schemaVersion === 'string' && payload.schemaVersion !== 'wallet-e2e/v1')
      return { availability: 'unsupported_version' };
    return projectReport(payload, row, job);
  } catch {
    return null;
  }
}

export function collectAttempt(source, run, previous) {
  const row = metadata(run);
  const metadataOnly = () => ({ row: { ...row, detailPath: null, detailSha256: null, swap: null } });
  if (row.status !== 'completed') return metadataOnly();
  const { artifact, availability } = reportArtifact(source, row);
  let report;
  let job;
  // GitHub's updated_at is not a completion time. The last job may finish after the swap job.
  const jobs = artifact || !previous?.completedAt ? source.jobs(row.runId, row.runAttempt) : [];
  for (const item of jobs) {
    if (
      String(item.run_id) !== row.runId ||
      String(item.run_attempt) !== row.runAttempt ||
      item.head_sha !== row.sourceSha ||
      item.head_branch !== 'main'
    )
      throw new Error('Job identity mismatch');
  }
  const lastJobEnd = jobs
    .map(item => time(item.completed_at))
    .filter(Boolean)
    .sort()
    .at(-1);
  row.completedAt = lastJobEnd ?? previous?.completedAt ?? null;
  if (artifact) {
    const matches = jobs.filter(item => item.name === 'Chrome mainnet round trip');
    const item = matches[0];
    if (matches.length === 1 && item.status === 'completed' && item.conclusion !== 'skipped') {
      job = {
        jobId: id(item.id),
        jobKey: 'mainnet',
        ...state(item),
        startedAt: time(item.started_at),
        completedAt: time(item.completed_at),
        steps: []
      };
      report = readReport(source, artifact, row, job);
    }
  }
  row.reportAvailability = availability ?? report?.availability ?? 'rejected';
  if (!['available', 'partial'].includes(row.reportAvailability)) {
    return previous?.reportAvailability === 'partial' ? { row: previous } : metadataOnly();
  }
  const detail = Buffer.from(
    JSON.stringify({
      schemaVersion: 'wallet-e2e-detail/v1',
      run: row,
      jobs: [{ ...job, reportAvailability: report.availability, report }]
    }) + '\n'
  );
  row.detailSha256 = digest(detail);
  row.detailPath = `details/${key(row)}-${row.detailSha256}.json`;
  row.swap = summarizeSwap(report);
  return { row, detail };
}

export function collectSwapFeed(previousDir, outputDir, options = {}) {
  const { now = new Date(), source = github, completedRunId = process.env.COMPLETED_RUN_ID } = options;
  if (resolve(previousDir) === resolve(outputDir)) throw new Error('Use a separate output directory');
  const end = now.toISOString();
  const window = 30 * 86400_000;
  const cutoff = now.getTime() - window;
  // Runs can be retried up to 30 days after creation. GitHub only filters its listing by creation time.
  const createdSince = new Date(cutoff - window).toISOString().slice(0, 19) + 'Z';
  let previous = [];
  try {
    previous = JSON.parse(readFileSync(join(previousDir, 'index.json'))).runs;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Completed history survives source deletion until it ages out. Active state comes from this inventory.
  const retained = previous.filter(row => row.status === 'completed' && attemptTime(row) >= cutoff);
  const rows = new Map(retained.map(row => [key(row), row]));
  mkdirSync(outputDir, { recursive: true });
  if (readdirSync(outputDir).length) throw new Error('Use an empty output directory');
  mkdirSync(join(outputDir, 'details'));
  let attempts = 0;
  for (const latest of source.runs(createdSince, end.slice(0, 19) + 'Z').filter(trusted)) {
    if (lastActivity(latest) < cutoff) continue;
    const latestRow = metadata(latest);
    attempts += latest.run_attempt;
    if (attempts > 1000) throw new Error('30-day attempt limit exceeded');
    for (let attempt = latest.run_attempt; attempt >= 1; attempt--) {
      const prior = rows.get(`${latestRow.runId}-${attempt}`);
      const retry = !completedRunId || (completedRunId === latestRow.runId && attempt === latest.run_attempt);
      if (prior && (prior.reportAvailability === 'available' || !retry)) continue;
      const run = attempt === latest.run_attempt ? latest : source.attempt(latestRow.runId, attempt);
      if (
        run.id !== latest.id ||
        run.run_attempt !== attempt ||
        run.head_sha !== latest.head_sha ||
        run.event !== latest.event ||
        run.run_number !== latest.run_number ||
        run.created_at !== latest.created_at
      ) {
        throw new Error('Nightly attempt identity mismatch');
      }
      if (lastActivity(run) < cutoff) continue;
      const { row, detail } = collectAttempt(source, run, prior);
      if (attemptTime(row) < cutoff) {
        rows.delete(key(row));
        continue;
      }
      if (detail && row.detailPath !== prior?.detailPath) {
        writeFileSync(join(outputDir, row.detailPath), detail, { flag: 'wx' });
      }
      rows.set(key(row), row);
    }
  }
  const runs = [...rows.values()].sort(newestFirst);
  const completed = runs.filter(row => row.completedAt);
  completed.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
  const index = {
    schemaVersion: 'wallet-e2e-index/v1',
    generatedAt: end,
    lastSuccessfulGithubCheckAt: end,
    collectorStatus: 'ok',
    collectorError: null,
    coverage: { startAt: new Date(cutoff).toISOString(), endAt: end, truncated: false },
    expectedSchedule: { startUtc: '05:30', startGraceMinutes: 120 },
    latestScheduledRun: ref(runs.find(row => row.event === 'schedule')),
    lastCompletedRun: ref(completed[0]),
    runs
  };
  const bytes = JSON.stringify(index) + '\n';
  if (Buffer.byteLength(bytes) > 1024 * 1024) throw new Error('Index exceeds monitor size limit');
  writeFileSync(join(outputDir, 'index.json'), bytes, { flag: 'wx' });
  return index;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Usage: collect-swap-feed.mjs PREVIOUS_DIR OUTPUT_DIR');
  collectSwapFeed(process.argv[2], process.argv[3]);
}
