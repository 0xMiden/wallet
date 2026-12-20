import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const RELEASE_SUITES = [
  { file: 'bread-connect-sdks.yml', inputs: {} },
  { file: 'e2e-android.yml', inputs: { network: 'testnet' } },
  {
    file: 'e2e-blockchain.yml',
    inputs: {
      network: 'testnet',
      release_falcon_signature: 'true',
      falcon_guardian_url: 'https://guardian-testnet.openzeppelin.com'
    }
  },
  { file: 'e2e-bridge.yml', inputs: {} },
  { file: 'e2e-bridge-in.yml', inputs: {} },
  { file: 'e2e-dapp.yml', inputs: { network: 'testnet' } },
  { file: 'e2e-dapp-browser.yml', inputs: {} },
  { file: 'e2e-deposit-address.yml', inputs: {} },
  { file: 'e2e-live-push.yml', inputs: {}, trustedReleaseRefOnly: true },
  { file: 'e2e-multi-device.yml', inputs: { long_holds: 'true' } },
  { file: 'e2e-red-packets.yml', inputs: { network: 'testnet' } },
  { file: 'e2e-resilience.yml', inputs: {}, cronOwned: true },
  { file: 'e2e-stress.yml', inputs: {}, cronOwned: true },
  { file: 'e2e-telemetry.yml', inputs: {} },
  { file: 'e2e-upgrade.yml', inputs: {} },
  { file: 'e2e-usdcx.yml', inputs: {} },
  { file: 'e2e-usdcx-live.yml', inputs: {}, cronOwned: true },
  { file: 'pr-compile-surfaces.yml', inputs: {} },
  { file: 'pr-e2e-bridge-guardian.yml', inputs: {} },
  { file: 'pr-e2e-earn.yml', inputs: {} },
  { file: 'pr-e2e-force-update.yml', inputs: {} },
  { file: 'pr-e2e-guardian-lifecycle.yml', inputs: {} },
  { file: 'pr-e2e-swap.yml', inputs: {} }
];

export const NIGHTLY_SUITE = { file: 'nightly-e2e.yml', inputs: {}, cronOwned: true };

const DEFAULT_GH_TIMEOUT_MS = 30_000;
const DEFAULT_DISPATCH_DELAY_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 345 * 60_000;
const DEFAULT_REUSE_MAX_AGE_MS = 24 * 60 * 60_000;
const DISPATCH_DEADLINE_ERROR = 'gate deadline expired before dispatch';
const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;

export function isTrustedReleaseRef(event, ref, isTag = false) {
  return event === 'release' || ref === 'main' || (Boolean(isTag) && RELEASE_TAG.test(ref));
}

export function selectSuitesForEvent(event, request, suites = RELEASE_SUITES, { ref = 'main', isTag = false } = {}) {
  const all = [...suites, { ...NIGHTLY_SUITE, inputs: { request } }];
  // A published release must run the child even if its tag subsequently fails child validation.
  const trustedReleaseRef = isTrustedReleaseRef(event, ref, isTag);
  return all.map(suite => {
    if (event === 'schedule' && suite.cronOwned) {
      return { ...suite, run: false, skippedReason: 'its own nightly cron' };
    }
    if (suite.trustedReleaseRefOnly && !trustedReleaseRef) {
      return { ...suite, run: false, skippedReason: 'requires main or a Wallet release tag' };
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

function classifyEntry(entry, targetSha) {
  if (entry.skippedReason) {
    return { kind: 'skipped', label: entry.skippedReason, hint: '' };
  }
  if (!entry.run) {
    return {
      kind: 'failed',
      label: entry.error === DISPATCH_DEADLINE_ERROR ? 'not dispatched (deadline expired)' : 'not dispatched',
      hint: '',
      detail: entry.error || 'workflow dispatch failed',
      url: null
    };
  }
  if (entry.shaMismatch) {
    return {
      kind: 'failed',
      label: 'sha mismatch',
      hint: '',
      detail: `expected ${targetSha.slice(0, 9)}, got ${((entry.run.testedSha ?? entry.run.headSha) || 'unknown').slice(0, 9)}`,
      url: entry.run.url || null
    };
  }
  if (entry.run.status !== 'completed') {
    return {
      kind: 'failed',
      label: timeoutLabel(entry),
      hint: '',
      detail: entry.lookupError || 'run did not complete before the gate wait timeout',
      url: entry.run.url || null
    };
  }
  const conclusion = entry.run.conclusion || 'unknown';
  if (entry.run.conclusion !== 'success') {
    const hint = conclusion === 'cancelled' ? ' (cancelled while queued or by hand; dispatch Release E2E again)' : '';
    return {
      kind: 'failed',
      label: conclusion,
      hint,
      detail: `conclusion=${conclusion}`,
      url: entry.run.url || null
    };
  }
  return { kind: 'passed', label: entry.reused ? 'reused (success)' : 'success', hint: '' };
}

export function evaluateResults(entries, targetSha) {
  const failures = [];
  for (const entry of entries) {
    const outcome = classifyEntry(entry, targetSha);
    if (outcome.kind !== 'failed') continue;
    failures.push({
      file: entry.file,
      status: `${outcome.label}${outcome.hint}`,
      detail: outcome.detail,
      url: outcome.url
    });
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
    const outcome = classifyEntry(entry, targetSha);
    const resultCell = outcome.kind === 'failed' ? `**${outcome.label}**${outcome.hint}` : outcome.label;
    if (outcome.kind === 'skipped' || !entry.run) {
      lines.push(`| ${entry.file} | - | ${resultCell} |`);
      continue;
    }
    const url = entry.run.url || '#';
    const observedSha = entry.run.testedSha ?? entry.run.headSha;
    const testedSha = observedSha ? `\`${observedSha.slice(0, 9)}\`` : '-';
    const commitCell = entry.shaMismatch ? `${testedSha} (expected \`${shortSha}\`)` : testedSha;
    lines.push(`| [${entry.file}](${url}) | ${commitCell} | ${resultCell} |`);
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

export async function findReusableGreenRun({
  runGh,
  repo,
  ref,
  event = 'workflow_dispatch',
  isTag = false,
  entry,
  targetSha,
  serverUrl,
  nowWall,
  reuseMaxAgeMs,
  usedRunIds
}) {
  if (!isTrustedReleaseRef(event, ref, isTag)) return null;

  const query = entry.trustedReleaseRefOnly
    ? `repos/${repo}/actions/workflows/${entry.file}/runs?branch=main&status=success&per_page=20`
    : `repos/${repo}/actions/workflows/${entry.file}/runs?head_sha=${targetSha}&status=success&per_page=20`;
  try {
    const { stdout } = await runGh(['api', query]);
    const runs = JSON.parse(stdout || '{}')?.workflow_runs;
    if (!Array.isArray(runs)) return null;

    const isVerifiedReleaseTagRef = (event === 'release' || Boolean(isTag)) && RELEASE_TAG.test(ref);
    const cutoffMs = nowWall() - reuseMaxAgeMs;
    for (const run of runs) {
      if (!run || !Number.isSafeInteger(run.id) || run.id <= 0) continue;
      if (usedRunIds?.has(run.id)) continue;
      if (run.status !== 'completed' || run.conclusion !== 'success') continue;

      const allowedDispatchBranch =
        run.head_branch === 'main' ||
        (!entry.trustedReleaseRefOnly && isVerifiedReleaseTagRef && run.head_branch === ref);
      const isBotDispatch =
        run.event === 'workflow_dispatch' &&
        run.actor?.login === 'github-actions[bot]' &&
        (!run.triggering_actor?.login || run.triggering_actor.login === 'github-actions[bot]') &&
        allowedDispatchBranch;
      const isScheduledCronOwned = Boolean(entry.cronOwned) && run.event === 'schedule' && run.head_branch === 'main';
      if (!isBotDispatch && !isScheduledCronOwned) continue;

      const testedSha = entry.trustedReleaseRefOnly
        ? (run.head_branch === 'main' &&
            /^Live Android push ([a-f0-9]{40})$/.exec(run.display_title || run.name || '')?.[1]) ||
          ''
        : typeof run.head_sha === 'string'
          ? run.head_sha
          : '';
      if (testedSha !== targetSha) continue;

      const updatedAtMs = Date.parse(run.updated_at || run.run_started_at || run.created_at || '');
      if (!Number.isFinite(updatedAtMs) || updatedAtMs < cutoffMs) continue;

      return {
        databaseId: run.id,
        status: 'completed',
        conclusion: 'success',
        headSha: typeof run.head_sha === 'string' ? run.head_sha : targetSha,
        testedSha: targetSha,
        url: run.html_url || `${serverUrl}/${repo}/actions/runs/${run.id}`
      };
    }
    return null;
  } catch {
    return null;
  }
}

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
  nowWall = () => Date.now(),
  forceRerun = false,
  reuseMaxAgeMs = DEFAULT_REUSE_MAX_AGE_MS,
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
    }
    throw error;
  }

  let isTag = event === 'release';
  if (!isTag && remainingMs() > 0) {
    try {
      await runGh(['api', `repos/${repo}/git/ref/tags/${ref}`, '--silent']);
      isTag = true;
    } catch (error) {
      if (RELEASE_TAG.test(ref) && suites.some(suite => suite.trustedReleaseRefOnly) &&
          runLookupDiagnostic(error) !== 'run lookup failed (HTTP 404)') {
        throw new Error(`Release E2E could not verify the Wallet release tag ${ref}`, { cause: error });
      }
    }
  }

  const plan = selectSuitesForEvent(event, request, suites, { ref, isTag });
  const entries = plan.map(item => ({
    file: item.file,
    trustedReleaseRefOnly: item.trustedReleaseRefOnly,
    cronOwned: Boolean(item.cronOwned),
    inputs: item.trustedReleaseRefOnly ? { source_ref: ref, source_sha: targetSha } : (item.inputs ?? {}),
    skippedReason: item.skippedReason ?? null,
    error: null,
    run: null,
    reused: false,
    shaMismatch: false
  }));

  const usedRunIds = new Set();
  for (const entry of entries) {
    if (entry.skippedReason) continue;
    if (remainingMs() === 0) {
      entry.error = DISPATCH_DEADLINE_ERROR;
      continue;
    }

    if (event !== 'schedule' && !forceRerun && reuseMaxAgeMs > 0) {
      const reusable = await findReusableGreenRun({
        runGh,
        repo,
        ref,
        event,
        isTag,
        entry,
        targetSha,
        serverUrl,
        nowWall,
        reuseMaxAgeMs,
        usedRunIds
      });
      if (reusable) {
        usedRunIds.add(reusable.databaseId);
        entry.reused = true;
        entry.run = reusable;
        log(`Reusing green ${entry.file} run for ${ref} (${targetSha.slice(0, 9)}): ${entry.run.url}`);
        continue;
      }
    }

    const args = [
      'api',
      `repos/${repo}/actions/workflows/${entry.file}/dispatches`,
      '--method',
      'POST',
      '-H',
      'X-GitHub-Api-Version: 2026-03-10',
      '-f',
      `ref=${entry.trustedReleaseRefOnly ? 'main' : ref}`
    ];
    for (const [key, value] of Object.entries(entry.inputs ?? {})) {
      args.push('-f', `inputs[${key}]=${value}`);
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
      usedRunIds.add(id);
      entry.run = { databaseId: id, status: 'unknown', url: `${serverUrl}/${repo}/actions/runs/${id}` };
      log(`Dispatched ${entry.file} on ${ref} (${targetSha.slice(0, 9)}): ${entry.run.url}`);
    } catch (error) {
      if (error instanceof Error && error.message === 'Release E2E deadline expired') {
        entry.error = DISPATCH_DEADLINE_ERROR;
        continue;
      }
      entry.error = error instanceof Error ? error.message : String(error);
      warn(`::error title=Release E2E::could not dispatch ${entry.file} on ${ref}`);
    }
    await pause(dispatchDelayMs);
  }

  const isPending = entry => entry.run && !entry.shaMismatch && entry.run.status !== 'completed';
  while (remainingMs() > 0) {
    const pending = entries.filter(isPending);
    if (pending.length === 0) break;

    const isRetryable = entry =>
      !entry.shaMismatch && entry.run?.status === 'completed' && entry.run.conclusion === 'failure';
    function* pollTargets() {
      yield* [...pending, ...entries.filter(isRetryable)];
      // An earlier failure could have been rerun while the last pending suite was still active.
      if (!entries.some(isPending)) yield* pending.slice(0, -1).filter(isRetryable);
    }
    for (const entry of pollTargets()) {
      if (remainingMs() === 0) break;
      try {
        const { stdout } = await runGh([
          'run',
          'view',
          String(entry.run.databaseId),
          '--repo',
          repo,
          '--json',
          entry.trustedReleaseRefOnly ? 'status,conclusion,headSha,headBranch,displayTitle' : 'status,conclusion,headSha'
        ]);
        if (now() > deadline) break;
        const updated = JSON.parse(stdout);
        const { status, conclusion } = updated;
        if (typeof status !== 'string') continue;
        const headSha = typeof updated.headSha === 'string' ? updated.headSha : '';
        const testedSha = entry.trustedReleaseRefOnly
          ? (updated.headBranch === 'main' && /^Live Android push ([a-f0-9]{40})$/.exec(updated.displayTitle)?.[1]) || ''
          : headSha;
        Object.assign(entry.run, { status, conclusion, headSha, testedSha });
        entry.lookupError = null;
        entry.shaMismatch = testedSha !== targetSha;
        if (entry.shaMismatch) {
          const tested = testedSha || 'unknown';
          warn(
            `::error title=Release E2E::${entry.file} tested ${tested}, expected ${targetSha}: ${entry.run.url}`
          );
        }
      } catch (error) {
        if (
          now() > deadline ||
          (error instanceof Error && error.message === 'Release E2E deadline expired') ||
          (remainingMs() === 0 && Boolean(error && typeof error === 'object' && error.killed))
        ) {
          break;
        }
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
  const forceRerun = process.env.FORCE_RERUN === 'true';
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;

  const gh = createDefaultGhRunner({ token: process.env.GH_TOKEN });
  const result = await runReleaseE2eGate({
    repo,
    ref,
    event,
    request,
    forceRerun,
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
