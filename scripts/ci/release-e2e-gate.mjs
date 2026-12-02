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
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 345 * 60_000;
const DISPATCH_DEADLINE_ERROR = 'gate deadline expired before dispatch';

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

function runLookupDiagnostic(error) {
  for (const field of [error?.message, error?.stderr, error?.stdout]) {
    if (typeof field !== 'string' && !Buffer.isBuffer(field)) continue;
    const code = /HTTP[ \t]+([1-5]\d{2})(?!\d)/.exec(String(field))?.[1];
    if (code) return `run lookup failed (HTTP ${code})`;
  }
  return 'run lookup failed';
}

function timeoutLabel(entry) {
  const status = `timed out (${entry.run.status || 'unknown'})`;
  return entry.lookupError ? `${status}; ${entry.lookupError}` : status;
}

export function evaluateResults(entries, targetSha) {
  const failures = [];
  for (const entry of entries) {
    if (entry.skippedReason) continue;
    if (!entry.dispatched) {
      failures.push({
        file: entry.file,
        status: entry.error === DISPATCH_DEADLINE_ERROR ? 'not dispatched (deadline expired)' : 'not dispatched',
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
        status: timeoutLabel(entry),
        detail: entry.lookupError || 'run did not complete before the gate wait timeout',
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
  const shortSha = targetSha ? targetSha.slice(0, 9) : 'unresolved commit';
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
      const status = entry.error === DISPATCH_DEADLINE_ERROR ? 'not dispatched (deadline expired)' : 'not dispatched';
      lines.push(`| ${entry.file} | - | **${status}** |`);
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
      lines.push(`| [${entry.file}](${url}) | ${testedSha} | **${timeoutLabel(entry)}** |`);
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
  return async (args, { timeoutMs: callTimeoutMs = timeoutMs } = {}) => {
    const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
    const { stdout, stderr } = await execFileAsync('gh', args, {
      env,
      timeout: Math.min(timeoutMs, callTimeoutMs),
      killSignal: 'SIGKILL',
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
  now = () => performance.now(),
  log = message => console.log(message),
  warn = message => console.error(message),
  dispatchDelayMs = DEFAULT_DISPATCH_DELAY_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS
}) {
  if (!repo) throw new Error('GITHUB_REPOSITORY is required');
  if (!ref) throw new Error('REF is required');
  if (!event) throw new Error('EVENT is required');
  if (!request && event !== 'schedule') throw new Error('REQUEST is required for non-schedule runs');
  if (!gh) throw new Error('gh runner is required');

  const deadline = now() + waitTimeoutMs;
  const remainingMs = () => Math.max(0, Math.floor(deadline - now()));
  const runGh = args => {
    const timeoutMs = Math.min(DEFAULT_GH_TIMEOUT_MS, remainingMs());
    if (timeoutMs === 0) throw new Error('Release E2E deadline expired');
    return gh(args, { timeoutMs });
  };
  const pause = async ms => {
    const duration = Math.min(ms, remainingMs());
    if (duration > 0) await sleep(duration);
  };

  let targetSha = '';
  try {
    const { stdout } = await runGh(['api', `repos/${repo}/commits/${ref}`, '--jq', '.sha']);
    targetSha = stdout.trim();
    if (!targetSha) throw new Error(`Resolved empty commit SHA for ${ref}`);
  } catch (error) {
    if (remainingMs() > 0) {
      warn(`::error title=Release E2E::${ref} does not name a commit in ${repo}`);
      throw error;
    }
  }

  let isTag = false;
  if (remainingMs() > 0) {
    try {
      await runGh(['api', `repos/${repo}/git/ref/tags/${ref}`, '--silent']);
      isTag = true;
    } catch {
      isTag = false;
    }
  }

  const plan = selectSuitesForEvent(event, request, suites);
  const entries = plan.map(item => ({
    file: item.file,
    args: item.args,
    skippedReason: item.skippedReason ?? null,
    dispatched: false,
    error: null,
    run: null,
    shaMismatch: false
  }));

  for (const entry of entries) {
    if (entry.skippedReason) continue;
    if (remainingMs() === 0) {
      entry.error = DISPATCH_DEADLINE_ERROR;
      continue;
    }

    const args = [
      'api',
      `repos/${repo}/actions/workflows/${entry.file}/dispatches`,
      '--method',
      'POST',
      '-H',
      'X-GitHub-Api-Version: 2026-03-10',
      '-f',
      `ref=${ref}`
    ];
    for (let i = 1; i < entry.args.length; i += 2) {
      const flag = entry.args[i];
      const separator = flag.indexOf('=');
      args.push('-f', `inputs[${flag.slice(0, separator)}]=${flag.slice(separator + 1)}`);
    }
    try {
      const { stdout } = await runGh(args);
      const id = JSON.parse(stdout || '{}')?.workflow_run_id;
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error('workflow dispatch returned no valid run ID');
      }
      if (entries.some(other => other.run?.databaseId === id)) {
        throw new Error(`workflow dispatch returned duplicate run ID ${id}`);
      }
      entry.dispatched = true;
      entry.run = { databaseId: id, status: 'unknown', url: `${serverUrl}/${repo}/actions/runs/${id}` };
      log(`Dispatched ${entry.file} on ${ref} (${targetSha.slice(0, 9)}): ${entry.run.url}`);
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      warn(`::error title=Release E2E::could not dispatch ${entry.file} on ${ref}`);
    }
    await pause(dispatchDelayMs);
  }

  const isPending = entry => entry.run && !entry.shaMismatch && entry.run.status !== 'completed';
  while (remainingMs() > 0) {
    const pending = entries.filter(isPending);
    if (pending.length === 0) break;

    for (const entry of pending) {
      if (remainingMs() === 0) break;
      try {
        const { stdout } = await runGh([
          'run',
          'view',
          String(entry.run.databaseId),
          '--repo',
          repo,
          '--json',
          'status,conclusion,headSha'
        ]);
        if (now() > deadline) break;
        const updated = JSON.parse(stdout);
        const { status, conclusion } = updated;
        if (typeof status !== 'string') continue;
        const headSha = typeof updated.headSha === 'string' ? updated.headSha : '';
        Object.assign(entry.run, { status, conclusion, headSha });
        entry.lookupError = null;
        entry.shaMismatch = headSha !== targetSha;
        if (entry.shaMismatch) {
          const tested = headSha || 'unknown';
          warn(
            `::error title=Release E2E::${entry.file} tested ${tested}, expected ${targetSha}: ${entry.run.url}`
          );
        }
      } catch (error) {
        entry.lookupError = runLookupDiagnostic(error);
      }
    }

    const stillRunning = entries.filter(isPending);
    if (stillRunning.length === 0 || remainingMs() === 0) break;
    const completedCount = entries.filter(e => !e.shaMismatch && e.run?.status === 'completed').length;
    const totalActive = entries.filter(e => !e.skippedReason).length;
    const failedSoFar = entries.filter(
      e => e.shaMismatch || (e.run?.status === 'completed' && e.run.conclusion !== 'success')
    ).length;
    log(
      `Release E2E progress: ${completedCount}/${totalActive} completed (${failedSoFar} non-success); waiting on ${stillRunning.map(e => e.file).join(', ')}`
    );
    await pause(pollIntervalMs);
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
