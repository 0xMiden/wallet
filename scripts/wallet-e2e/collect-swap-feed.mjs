import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { projectReport, summarizeSwap } from './swap-feed-projection.mjs';
import {
  check,
  conclusions,
  diagnosticConclusions,
  headlines,
  MAX_ATTEMPTS,
  MAX_DETAIL,
  MAX_INDEX,
  newestFirst,
  referenceKey,
  schedule,
  setupSteps,
  statuses,
  utc,
  validateDetail,
  validateIndex
} from './swap-feed-snapshot.mjs';

const repo = '0xMiden/wallet';
const repoId = 853430876;
const workflowId = 391951744;
const workflowPath = '.github/workflows/e2e-mainnet-nightly.yml';
const api = `https://api.github.com/repos/${repo}`;
const archiveLimit = 576 * 1024;
const zipReader = fileURLToPath(new URL('./read-swap-report.py', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value) + '\n');
function parse(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid JSON response');
  }
}
const canonicalRepo = value => value?.id === repoId && value.full_name === repo;
const numberId = value => {
  check(Number.isSafeInteger(value) && value > 0, 'Invalid Actions identifier');
  return String(value);
};

async function boundedBody(response, limit) {
  check(response.body && Number(response.headers.get('content-length')) <= limit, 'Response exceeds size limit');
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    check(length <= limit, 'Response exceeds size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function github(fetcher, token) {
  check(typeof token === 'string' && token.length, 'GH_TOKEN is required');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  let requests = 0;
  async function get(url, headers) {
    check(++requests <= 900, 'Actions request budget exceeded');
    return fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  }
  async function metadata(path) {
    const response = await get(api + path, headers);
    check(response.status === 200, `GitHub metadata request failed (HTTP ${response.status})`);
    return parse(await boundedBody(response, 4 * 1024 * 1024));
  }
  async function list(path, key, limit, query = {}) {
    const values = [];
    let total;
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({ ...query, per_page: '100', page: String(page) });
      const result = await metadata(`${path}?${params}`);
      check(
        Number.isInteger(result.total_count) &&
          result.total_count >= 0 &&
          result.total_count <= limit &&
          (total === undefined || result.total_count === total),
        'Actions inventory incomplete or exceeds limit'
      );
      total = result.total_count;
      const items = result[key];
      check(Array.isArray(items) && items.length === Math.min(100, total - values.length), 'Incomplete Actions page');
      values.push(...items);
      if (values.length === total) return values;
    }
  }
  async function archive(artifact) {
    const response = await get(`${api}/actions/artifacts/${numberId(artifact.id)}/zip`, headers);
    if (response.status === 404 || response.status === 410)
      return { availability: response.status === 410 ? 'expired' : 'missing' };
    check(response.status === 302, `GitHub artifact request failed (HTTP ${response.status})`);
    const url = new URL(response.headers.get('location'));
    check(
      url.protocol === 'https:' &&
        !url.port &&
        !url.username &&
        !url.password &&
        !url.hash &&
        ['.blob.core.windows.net', '.actions.githubusercontent.com', '.githubusercontent.com'].some(suffix =>
          url.hostname.endsWith(suffix)
        ),
      'Invalid artifact redirect'
    );
    // The short-lived storage URL is fetched without the Actions token and never logged or published.
    const file = await get(url, {});
    check(file.status === 200, `Artifact storage request failed (HTTP ${file.status})`);
    return { bytes: await boundedBody(file, archiveLimit) };
  }
  return { metadata, list, archive };
}

function progress(item) {
  const status = statuses.includes(item.status) ? item.status : 'unknown';
  const conclusion =
    item.conclusion == null ? null : conclusions.includes(item.conclusion) ? item.conclusion : 'unknown';
  return { status, conclusion };
}

function runMetadata(item, event) {
  check(
    canonicalRepo(item.repository) &&
      item.workflow_id === workflowId &&
      item.path === workflowPath &&
      item.event === event,
    'Workflow identity mismatch'
  );
  if (!canonicalRepo(item.head_repository) || item.head_branch !== 'main') return null;
  check(
    typeof item.head_sha === 'string' && /^[a-f0-9]{40}$/.test(item.head_sha) && utc(item.created_at),
    'Invalid run metadata'
  );
  const state = progress(item);
  return {
    runId: numberId(item.id),
    runNumber: numberId(item.run_number),
    runAttempt: numberId(item.run_attempt),
    sourceSha: item.head_sha,
    sourceRef: 'refs/heads/main',
    trustedSource: true,
    event,
    ...state,
    createdAt: item.created_at,
    startedAt: ['in_progress', 'completed'].includes(state.status) ? (item.run_started_at ?? null) : null,
    completedAt: null
  };
}

const sameRun = (a, b) =>
  ['runId', 'runNumber', 'sourceSha', 'sourceRef', 'trustedSource', 'event', 'createdAt'].every(
    key => a[key] === b[key]
  );
async function inventory(source, start, end) {
  const rows = new Map();
  for (const event of ['schedule', 'workflow_dispatch']) {
    const runs = await source.list(`/actions/workflows/${workflowId}/runs`, 'workflow_runs', MAX_ATTEMPTS, {
      event,
      branch: 'main',
      created: `${start.slice(0, 19)}Z..${end.slice(0, 19)}Z`
    });
    for (const item of runs) {
      const latest = runMetadata(item, event);
      if (!latest || Date.parse(latest.createdAt) < Date.parse(start) || Date.parse(latest.createdAt) > Date.parse(end))
        continue;
      check(Number(latest.runAttempt) + rows.size <= MAX_ATTEMPTS, '30-day attempt limit exceeded');
      for (let attempt = Number(latest.runAttempt); attempt >= 1; attempt--) {
        const row =
          attempt === Number(latest.runAttempt)
            ? latest
            : runMetadata(await source.metadata(`/actions/runs/${latest.runId}/attempts/${attempt}`), event);
        check(
          row && sameRun(latest, row) && row.runAttempt === String(attempt) && !rows.has(referenceKey(row)),
          'Attempt identity mismatch'
        );
        rows.set(referenceKey(row), row);
      }
    }
  }
  return [...rows.values()].sort(newestFirst);
}

async function readFileBounded(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    check(stat.isFile() && stat.size <= limit, 'Invalid previous feed file');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function previousRows(dir) {
  const stat = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return new Map();
  check(stat.isDirectory(), 'Invalid previous feed directory');
  if (!(await readdir(dir)).length) return new Map();
  const index = validateIndex(parse(await readFileBounded(join(dir, 'index.json'), MAX_INDEX)));
  if (index.runs.length) check((await lstat(join(dir, 'details'))).isDirectory(), 'Invalid previous details directory');
  return new Map(index.runs.map(row => [referenceKey(row), row]));
}

async function verifiedPriorReport(dir, previous, run, job) {
  if (!previous) return null;
  check(sameRun(previous, run) && previous.runAttempt === run.runAttempt, 'Previous run identity mismatch');
  if (!['available', 'partial'].includes(previous.reportAvailability)) return null;
  const bytes = await readFileBounded(join(dir, previous.detailPath), MAX_DETAIL);
  check(sha256(bytes) === previous.detailSha256, 'Previous detail digest mismatch');
  const detail = validateDetail(parse(bytes), previous);
  check(
    job?.status === 'completed' && job.conclusion !== 'skipped' && detail.jobs[0].jobId === job.jobId,
    'Previous report job identity mismatch'
  );
  return detail.jobs[0].report;
}

async function readReport(source, row, job) {
  const name = `wallet-e2e-v1-${row.runId}-${row.runAttempt}-mainnet`;
  const matches = (await source.list(`/actions/runs/${row.runId}/artifacts`, 'artifacts', 100, { name })).filter(
    item => item.name === name
  );
  if (!matches.length) return { availability: 'missing' };
  const [artifact] = matches;
  const binding = artifact.workflow_run;
  if (
    matches.length !== 1 ||
    !Number.isSafeInteger(artifact.id) ||
    artifact.id <= 0 ||
    !binding ||
    String(binding.id) !== row.runId ||
    binding.head_branch !== 'main' ||
    binding.repository_id !== repoId ||
    binding.head_repository_id !== repoId ||
    binding.head_sha !== row.sourceSha ||
    typeof artifact.expired !== 'boolean' ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes <= 0 ||
    artifact.size_in_bytes > archiveLimit ||
    typeof artifact.digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
  )
    return { availability: 'rejected' };
  if (artifact.expired) return { availability: 'expired' };
  const { bytes, availability } = await source.archive(artifact);
  if (!bytes) return { availability };
  if (bytes.length !== artifact.size_in_bytes || `sha256:${sha256(bytes)}` !== artifact.digest)
    return { availability: 'rejected' };
  const decoded = spawnSync('python3', ['-I', '-S', zipReader], {
    input: bytes,
    maxBuffer: 512 * 1024,
    timeout: 5000,
    env: { PATH: process.env.PATH }
  });
  if (decoded.error) throw new Error('Could not run report ZIP reader');
  if (decoded.status !== 0) return { availability: 'rejected' };
  try {
    const payload = parse(decoded.stdout);
    if (typeof payload?.schemaVersion === 'string' && payload.schemaVersion !== 'wallet-e2e/v1')
      return { availability: 'unsupported_version' };
    const report = projectReport(payload, row, job);
    return { availability: report.availability, report };
  } catch {
    return { availability: 'rejected' };
  }
}

function jobMetadata(item) {
  const times = step => ({
    ...progress(step),
    startedAt: step.started_at ?? null,
    completedAt: step.completed_at ?? null
  });
  const steps = item.steps ?? [];
  check(Array.isArray(steps) && steps.length <= 256, 'Invalid job steps');
  return {
    jobId: numberId(item.id),
    jobKey: 'mainnet',
    ...times(item),
    steps: steps
      .filter(step => setupSteps.has(step.name) && diagnosticConclusions.includes(step.conclusion))
      .map(step => ({ key: setupSteps.get(step.name), ...times(step) }))
  };
}

async function collectAttempt(source, run, previous, previousDir) {
  const items = await source.list(`/actions/runs/${run.runId}/attempts/${run.runAttempt}/jobs`, 'jobs', 100);
  for (const item of items) {
    check(
      numberId(item.run_id) === run.runId &&
        numberId(item.run_attempt) === run.runAttempt &&
        item.head_branch === 'main' &&
        item.head_sha === run.sourceSha,
      'Job identity mismatch'
    );
  }
  // The full workflow can finish later than the swap job, including on an unrelated bridge failure.
  const ends = items
    .map(item => item.completed_at)
    .filter(utc)
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  if (run.status === 'completed') run.completedAt = ends[0] ?? null;
  const matches = items.filter(item => item.name === 'Chrome mainnet round trip');
  const job = matches.length === 1 ? jobMetadata(matches[0]) : null;
  const prior = await verifiedPriorReport(previousDir, previous, run, job);
  let result = { availability: matches.length > 1 ? 'rejected' : run.status === 'completed' ? 'missing' : 'unknown' };
  if (prior?.availability !== 'available' && job?.status === 'completed' && job.conclusion !== 'skipped') {
    result = await readReport(source, run, job);
  }
  // An expired or removed artifact cannot erase evidence already verified for this job.
  if (prior && !result.report) result = { availability: prior.availability, report: prior };
  const report = result.report ?? null;
  run.reportAvailability = result.availability;
  const detail = {
    schemaVersion: 'wallet-e2e-detail/v1',
    run,
    jobs: job ? [{ ...job, reportAvailability: result.availability, report }] : []
  };
  const bytes = encode(detail);
  check(bytes.length <= MAX_DETAIL, 'Detail exceeds size limit');
  const digest = sha256(bytes);
  const row = {
    ...run,
    detailSha256: digest,
    detailPath: `details/${referenceKey(run)}-${digest}.json`,
    swap: report ? summarizeSwap(report) : null
  };
  validateDetail(detail, row);
  return { row, bytes };
}

export async function collectSwapFeed(
  previousDir,
  outputDir,
  { now = new Date(), token = process.env.GH_TOKEN, fetcher = fetch } = {}
) {
  check(resolve(previousDir) !== resolve(outputDir), 'Output must be separate from previous feed');
  const end = now.toISOString();
  const start = new Date(now.getTime() - 30 * 86400_000).toISOString();
  const previous = await previousRows(previousDir);
  const source = github(fetcher, token);
  const metadata = await source.metadata('');
  check(canonicalRepo(metadata) && metadata.default_branch === 'main', 'Wallet repository identity mismatch');
  const inventoryRows = await inventory(source, start, end);
  const discovered = new Set(inventoryRows.map(referenceKey));
  for (const [key, row] of previous) {
    check(
      Date.parse(row.createdAt) < Date.parse(start) || discovered.has(key),
      'Previously published attempt absent from Actions inventory'
    );
  }
  await mkdir(outputDir, { recursive: true });
  check((await lstat(outputDir)).isDirectory() && !(await readdir(outputDir)).length, 'Output directory must be empty');
  await mkdir(join(outputDir, 'details'));
  const runs = [];
  for (const run of inventoryRows) {
    const { row, bytes } = await collectAttempt(source, run, previous.get(referenceKey(run)), previousDir);
    await writeFile(join(outputDir, row.detailPath), bytes, { flag: 'wx' });
    runs.push(row);
  }
  const index = validateIndex({
    schemaVersion: 'wallet-e2e-index/v1',
    generatedAt: end,
    lastSuccessfulGithubCheckAt: end,
    collectorStatus: 'ok',
    collectorError: null,
    coverage: { startAt: start, endAt: end, truncated: false },
    expectedSchedule: schedule,
    ...headlines(runs),
    runs
  });
  const bytes = encode(index);
  check(bytes.length <= MAX_INDEX, 'Index exceeds size limit');
  await writeFile(join(outputDir, 'index.json'), bytes, { flag: 'wx' });
  return index;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    check(process.argv.length === 4, 'Usage: collect-swap-feed.mjs PREVIOUS_DIR OUTPUT_DIR');
    const index = await collectSwapFeed(process.argv[2], process.argv[3]);
    console.log(`Collected ${index.runs.length} wallet nightly attempts.`);
  } catch (error) {
    // A fetch error's cause can contain a signed URL. Never serialize causes, headers or response bodies.
    console.error(`Wallet feed collection failed: ${error.message}`);
    process.exitCode = 1;
  }
}
