import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const RELEASE_SUITES = [
  { file: 'bread-connect-sdks.yml', args: [] },
  { file: 'e2e-android.yml', args: ['-f', 'network=testnet'] },
  { file: 'e2e-blockchain.yml', args: ['-f', 'network=testnet'] },
  { file: 'e2e-bridge.yml', args: [] },
  { file: 'e2e-bridge-in.yml', args: [] },
  { file: 'e2e-dapp.yml', args: ['-f', 'network=testnet'] },
  { file: 'e2e-dapp-browser.yml', args: [] },
  { file: 'e2e-multi-device.yml', args: ['-f', 'long_holds=true'] },
  { file: 'e2e-resilience.yml', args: [], cronOwned: true },
  { file: 'e2e-stress.yml', args: [], cronOwned: true },
  { file: 'e2e-telemetry.yml', args: [] },
  { file: 'e2e-upgrade.yml', args: [] },
  { file: 'e2e-usdcx.yml', args: [] },
  { file: 'e2e-usdcx-live.yml', args: [], cronOwned: true },
  { file: 'pr-compile-surfaces.yml', args: [] },
  { file: 'pr-e2e-bridge-guardian.yml', args: [] },
  { file: 'pr-e2e-earn.yml', args: [] },
  { file: 'pr-e2e-force-update.yml', args: [] },
  { file: 'pr-e2e-guardian-lifecycle.yml', args: [] },
  { file: 'pr-e2e-swap.yml', args: [] }
];

export const NIGHTLY_SUITE = { file: 'nightly-e2e.yml', args: [], cronOwned: true };

const DEFAULT_GH_TIMEOUT_MS = 30_000;
const DEFAULT_DISPATCH_DELAY_MS = 250;
const DEFAULT_DISCOVERY_POLL_MS = 10_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 345 * 60_000;
const CREATED_CLOCK_SKEW_MS = 10_000;

export function parseSuiteManifest(text) {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
    .map(line => {
      const [file, ...args] = line.split(/\s+/);
      return { file, args };
    });
}

export function selectSuitesForEvent(event, request, suites = RELEASE_SUITES) {
  const all = [...suites, { ...NIGHTLY_SUITE, args: ['-f', `request=${request}`] }];
  return all.map(suite => {
    if (event === 'schedule' && suite.cronOwned) {
      return { ...suite, run: false, skippedReason: 'its own nightly cron' };
    }
    return { ...suite, run: true };
  });
}

export function matchDispatchedRun({ file, targetSha, request, dispatchStartedAtMs, existingRunIds, runs }) {
  const expectedTitle = `nightly-e2e ${request}`;
  const candidates = (Array.isArray(runs) ? runs : []).filter(run => {
    if (!run || typeof run.databaseId !== 'number') return false;
    if (file === NIGHTLY_SUITE.file) {
      return run.displayTitle === expectedTitle;
    }
    if (existingRunIds.has(run.databaseId)) return false;
    const createdMs = Date.parse(run.createdAt ?? '');
    if (Number.isFinite(createdMs) && createdMs < dispatchStartedAtMs - CREATED_CLOCK_SKEW_MS) {
      return false;
    }
    return true;
  });

  const exact = candidates.find(run => run.headSha === targetSha);
  if (exact) {
    return { kind: 'matched', run: exact };
  }

  const mismatch = candidates[0];
  if (mismatch) {
    return { kind: 'candidate_sha_mismatch', run: mismatch };
  }

  return { kind: 'pending' };
}

export function evaluateResults(entries, targetSha) {
  const failures = [];
  for (const entry of entries) {
    if (entry.skippedReason) continue;
    if (!entry.dispatched) {
      failures.push({
        file: entry.file,
        status: 'not dispatched',
        detail: entry.error || 'workflow dispatch failed',
        url: null
      });
      continue;
    }
    if (!entry.run) {
      failures.push({
        file: entry.file,
        status: 'run not found',
        detail: `no matching workflow_dispatch run found for ${targetSha}`,
        url: null
      });
      continue;
    }
    if (entry.shaMismatch) {
      failures.push({
        file: entry.file,
        status: 'sha mismatch',
        detail: `expected ${targetSha.slice(0, 9)}, got ${String(entry.run.headSha || 'unknown').slice(0, 9)}`,
        url: entry.run.url || null
      });
      continue;
    }
    if (entry.run.status !== 'completed') {
      failures.push({
        file: entry.file,
        status: `timed out (${entry.run.status || 'unknown'})`,
        detail: 'run did not complete before the gate wait timeout',
        url: entry.run.url || null
      });
      continue;
    }
    if (entry.run.conclusion !== 'success') {
      const hint =
        entry.run.conclusion === 'cancelled' ? ' (cancelled while queued or by hand; dispatch Release E2E again)' : '';
      failures.push({
        file: entry.file,
        status: `${entry.run.conclusion || 'unknown'}${hint}`,
        detail: `conclusion=${entry.run.conclusion || 'unknown'}`,
        url: entry.run.url || null
      });
    }
  }
  return {
    passed: failures.length === 0,
    failures
  };
}

export function formatSummaryMarkdown({ ref, targetSha, isTag, event, entries }) {
  const shortSha = targetSha.slice(0, 9);
  const heading = isTag
    ? `### Release E2E on tag \`${ref}\` (${shortSha}), ${event}`
    : `### Release E2E on branch \`${ref}\`, head ${shortSha} at dispatch, ${event}`;

  const lines = [
    heading,
    '',
    "Each suite's own run records the commit it tested.",
    '',
    '| Suite | Commit | Result |',
    '| --- | --- | --- |'
  ];

  for (const entry of entries) {
    if (entry.skippedReason) {
      lines.push(`| ${entry.file} | - | ${entry.skippedReason} |`);
      continue;
    }
    if (!entry.dispatched) {
      lines.push(`| ${entry.file} | - | **not dispatched** |`);
      continue;
    }
    if (!entry.run) {
      lines.push(`| ${entry.file} | - | **run not found** |`);
      continue;
    }
    const url = entry.run.url || '#';
    const testedSha = entry.run.headSha ? `\`${entry.run.headSha.slice(0, 9)}\`` : '-';
    if (entry.shaMismatch) {
      lines.push(`| [${entry.file}](${url}) | ${testedSha} (expected \`${shortSha}\`) | **sha mismatch** |`);
      continue;
    }
    if (entry.run.status !== 'completed') {
      lines.push(`| [${entry.file}](${url}) | ${testedSha} | **timed out (${entry.run.status})** |`);
      continue;
    }
    const conclusion = entry.run.conclusion || 'unknown';
    if (conclusion === 'success') {
      lines.push(`| [${entry.file}](${url}) | ${testedSha} | success |`);
      continue;
    }
    const hint = conclusion === 'cancelled' ? ' (cancelled while queued or by hand; dispatch Release E2E again)' : '';
    lines.push(`| [${entry.file}](${url}) | ${testedSha} | **${conclusion}**${hint} |`);
  }

  return `${lines.join('\n')}\n`;
}

export function createDefaultGhRunner({ token, timeoutMs = DEFAULT_GH_TIMEOUT_MS } = {}) {
  return async args => {
    const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
    const { stdout, stderr } = await execFileAsync('gh', args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024
    });
    return { stdout, stderr };
  };
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function runReleaseE2eGate({
  repo,
  ref,
  event,
  request,
  serverUrl = 'https://github.com',
  suites = RELEASE_SUITES,
  gh,
  sleep = defaultSleep,
  now = () => Date.now(),
  log = message => console.log(message),
  warn = message => console.error(message),
  dispatchDelayMs = DEFAULT_DISPATCH_DELAY_MS,
  discoveryPollMs = DEFAULT_DISCOVERY_POLL_MS,
  discoveryTimeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS
}) {
  if (!repo) throw new Error('GITHUB_REPOSITORY is required');
  if (!ref) throw new Error('REF is required');
  if (!event) throw new Error('EVENT is required');
  if (!request && event !== 'schedule') throw new Error('REQUEST is required for non-schedule runs');
  if (!gh) throw new Error('gh runner is required');

  let targetSha;
  try {
    const { stdout } = await gh(['api', `repos/${repo}/commits/${ref}`, '--jq', '.sha']);
    targetSha = stdout.trim();
  } catch (error) {
    warn(`::error title=Release E2E::${ref} does not name a commit in ${repo}`);
    throw error;
  }
  if (!targetSha) {
    warn(`::error title=Release E2E::${ref} does not name a commit in ${repo}`);
    throw new Error(`Resolved empty commit SHA for ${ref}`);
  }

  let isTag = false;
  try {
    await gh(['api', `repos/${repo}/git/ref/tags/${ref}`, '--silent']);
    isTag = true;
  } catch {
    isTag = false;
  }

  const plan = selectSuitesForEvent(event, request, suites);
  const entries = plan.map(item => ({
    file: item.file,
    args: item.args,
    skippedReason: item.skippedReason ?? null,
    existingRunIds: new Set(),
    dispatchStartedAtMs: 0,
    dispatched: false,
    error: null,
    run: null,
    shaMismatch: false
  }));

  for (const entry of entries) {
    if (entry.skippedReason) continue;
    try {
      const { stdout } = await gh([
        'run',
        'list',
        '--repo',
        repo,
        '--workflow',
        entry.file,
        '--event',
        'workflow_dispatch',
        '--limit',
        '20',
        '--json',
        'databaseId'
      ]);
      const existing = JSON.parse(stdout || '[]');
      for (const item of existing) {
        if (typeof item?.databaseId === 'number') entry.existingRunIds.add(item.databaseId);
      }
    } catch {
      // Best effort: createdAt + targetSha still prevent matching unrelated historical runs.
    }

    entry.dispatchStartedAtMs = now();
    try {
      await gh(['workflow', 'run', entry.file, '--repo', repo, '--ref', ref, ...entry.args]);
      entry.dispatched = true;
      log(`Dispatched ${entry.file} on ${ref} (${targetSha.slice(0, 9)})`);
    } catch (error) {
      entry.dispatched = false;
      entry.error = error instanceof Error ? error.message : String(error);
      warn(`::error title=Release E2E::could not dispatch ${entry.file} on ${ref}`);
    }
    if (dispatchDelayMs > 0) await sleep(dispatchDelayMs);
  }

  const discoveryDeadline = now() + discoveryTimeoutMs;
  while (true) {
    const unresolved = entries.filter(e => !e.skippedReason && e.dispatched && !e.run);
    if (unresolved.length === 0) break;

    for (const entry of unresolved) {
      try {
        const { stdout } = await gh([
          'run',
          'list',
          '--repo',
          repo,
          '--workflow',
          entry.file,
          '--event',
          'workflow_dispatch',
          '--limit',
          '20',
          '--json',
          'databaseId,displayTitle,headSha,createdAt,status,conclusion,url'
        ]);
        const runs = JSON.parse(stdout || '[]');
        const match = matchDispatchedRun({
          file: entry.file,
          targetSha,
          request,
          dispatchStartedAtMs: entry.dispatchStartedAtMs,
          existingRunIds: entry.existingRunIds,
          runs
        });
        if (match.kind === 'matched') {
          entry.run = {
            ...match.run,
            url: match.run.url || `${serverUrl}/${repo}/actions/runs/${match.run.databaseId}`
          };
          entry.shaMismatch = false;
          log(`Tracking ${entry.file}: ${entry.run.url}`);
        } else if (match.kind === 'candidate_sha_mismatch') {
          entry.latestMismatchRun = {
            ...match.run,
            url: match.run.url || `${serverUrl}/${repo}/actions/runs/${match.run.databaseId}`
          };
          if (entry.file === NIGHTLY_SUITE.file) {
            entry.run = entry.latestMismatchRun;
            entry.shaMismatch = true;
          }
        }
      } catch {
        // Retry discovery on the next iteration.
      }
    }

    const stillUnresolved = entries.filter(e => !e.skippedReason && e.dispatched && !e.run);
    if (stillUnresolved.length === 0 || now() >= discoveryDeadline) break;
    await sleep(discoveryPollMs);
  }

  for (const entry of entries) {
    if (!entry.skippedReason && entry.dispatched && !entry.run && entry.latestMismatchRun) {
      entry.run = entry.latestMismatchRun;
      entry.shaMismatch = true;
    }
    if (!entry.skippedReason && entry.dispatched && !entry.run) {
      warn(`::error title=Release E2E::found no ${entry.file} run on ${ref}`);
    } else if (entry.shaMismatch) {
      warn(
        `::error title=Release E2E::${entry.file} tested ${entry.run.headSha}, expected ${targetSha}: ${entry.run.url}`
      );
    }
  }

  const waitDeadline = now() + waitTimeoutMs;
  while (true) {
    const pending = entries.filter(
      e => !e.skippedReason && e.dispatched && e.run && !e.shaMismatch && e.run.status !== 'completed'
    );
    if (pending.length === 0 || now() >= waitDeadline) break;

    for (const entry of pending) {
      try {
        const { stdout } = await gh([
          'run',
          'view',
          String(entry.run.databaseId),
          '--repo',
          repo,
          '--json',
          'status,conclusion,headSha,url'
        ]);
        const updated = JSON.parse(stdout);
        entry.run = {
          ...entry.run,
          ...updated,
          url: updated.url || entry.run.url
        };
      } catch {
        // Transient API error: retry on next poll.
      }
    }

    const stillRunning = entries.filter(
      e => !e.skippedReason && e.dispatched && e.run && !e.shaMismatch && e.run.status !== 'completed'
    );
    const completedCount = entries.filter(
      e => !e.skippedReason && e.dispatched && e.run && !e.shaMismatch && e.run.status === 'completed'
    ).length;
    const totalActive = entries.filter(e => !e.skippedReason).length;
    const failedSoFar = entries.filter(
      e => !e.skippedReason && e.dispatched && e.run && e.run.status === 'completed' && e.run.conclusion !== 'success'
    ).length;

    if (stillRunning.length === 0 || now() >= waitDeadline) break;
    log(
      `Release E2E progress: ${completedCount}/${totalActive} completed (${failedSoFar} non-success); waiting on ${stillRunning.map(e => e.file).join(', ')}`
    );
    await sleep(pollIntervalMs);
  }

  const summary = formatSummaryMarkdown({ ref, targetSha, isTag, event, entries });
  const evaluation = evaluateResults(entries, targetSha);
  for (const failure of evaluation.failures) {
    if (failure.url) {
      warn(`::error title=Release E2E::${failure.file} ${failure.status} on ${ref}: ${failure.url}`);
    } else {
      warn(`::error title=Release E2E::${failure.file} ${failure.status} on ${ref}`);
    }
  }
  if (!evaluation.passed) {
    const names = evaluation.failures.map(f => `${f.file} (${f.status})`).join(', ');
    warn(`::error title=Release E2E::${evaluation.failures.length} suite(s) failed on ${ref} (${targetSha}): ${names}`);
  }

  return {
    targetSha,
    isTag,
    entries,
    summary,
    ...evaluation
  };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const ref = process.env.REF;
  const event = process.env.EVENT;
  const request = process.env.REQUEST || '';
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;

  const gh = createDefaultGhRunner({ token: process.env.GH_TOKEN });
  const result = await runReleaseE2eGate({
    repo,
    ref,
    event,
    request,
    serverUrl,
    gh
  });

  if (summaryPath) {
    appendFileSync(summaryPath, result.summary, 'utf8');
  } else {
    process.stdout.write(result.summary);
  }

  if (!result.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
