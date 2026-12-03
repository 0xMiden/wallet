import { isDeepStrictEqual } from 'node:util';

import { summarizeSwap, validateProjectedReport } from './swap-feed-projection.mjs';

export const MAX_ATTEMPTS = 300;
export const MAX_INDEX = 1024 * 1024;
export const MAX_DETAIL = 2 * 1024 * 1024;
export const schedule = { startUtc: '05:30', startGraceMinutes: 120 };
export const statuses = ['requested', 'queued', 'pending', 'waiting', 'in_progress', 'completed', 'unknown'];
export const conclusions = [
  'success',
  'failure',
  'timed_out',
  'cancelled',
  'skipped',
  'action_required',
  'neutral',
  'stale',
  'startup_failure',
  'unknown'
];
const availability = ['available', 'partial', 'missing', 'expired', 'unsupported_version', 'rejected', 'unknown'];
const runKeys =
  'runId runAttempt runNumber event sourceSha sourceRef trustedSource status conclusion createdAt startedAt completedAt reportAvailability';
const jobKeys = 'jobId jobKey status conclusion startedAt completedAt reportAvailability report steps';

// Only fixed workflow step names can become public diagnostics. Never copy Actions step text.
export const setupSteps = new Map([
  ['Require an original, unambiguous run', 'original_attempt_guard'],
  ['Install dependencies', 'install_dependencies'],
  ['Install dependencies (linked PRs injected)', 'install_linked_dependencies'],
  ['Install miden-client-cli', 'install_client_cli'],
  ['Install xvfb', 'install_xvfb'],
  ['Install Playwright browsers', 'install_browsers'],
  ['Start wallet eligibility fixture', 'start_eligibility_fixture'],
  ['Select owned provider overlay', 'select_provider_overlay'],
  ['Start owned provider loop config', 'start_provider_loop_config'],
  ['Find prior swap checkpoint', 'find_prior_swap_checkpoint'],
  ['Restore prior swap checkpoint', 'restore_prior_swap_checkpoint'],
  ['Check prior swap submission attempts', 'check_prior_swap_attempts'],
  ['Build the extension for mainnet', 'build_extension'],
  ['Recover prior mainnet swap', 'recover_prior_swap'],
  ['Clear all-provider recovery barrier', 'clear_recovery_barrier'],
  ['Prepare mainnet solver swap', 'prepare_fresh_swap']
]);
const stepKeys = new Set(setupSteps.values());
export const diagnosticConclusions = ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'];
export const check = (condition, message = 'Invalid wallet feed data') => {
  if (!condition) throw new Error(message);
};
const keys = (value, names) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === names.split(' ').length &&
  names.split(' ').every(key => Object.hasOwn(value, key));
const id = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && Number.isSafeInteger(Number(value));
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const utc = value =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
const validStatus = item =>
  statuses.includes(item.status) &&
  (item.conclusion === null || conclusions.includes(item.conclusion)) &&
  (item.startedAt === null || utc(item.startedAt)) &&
  (item.completedAt === null || utc(item.completedAt));
const ref = row => (row ? { runId: row.runId, runAttempt: row.runAttempt } : null);
export const referenceKey = row => `${row.runId}-${row.runAttempt}`;
export const newestFirst = (a, b) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
  Number(b.runId) - Number(a.runId) ||
  Number(b.runAttempt) - Number(a.runAttempt);
export function headlines(runs) {
  const completed = runs.filter(row => row.status === 'completed' && row.completedAt);
  completed.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
  return { latestScheduledRun: ref(runs.find(row => row.event === 'schedule')), lastCompletedRun: ref(completed[0]) };
}

function validateRow(row) {
  check(
    keys(row, `${runKeys} detailPath detailSha256 swap`) && id(row.runId) && id(row.runNumber) && id(row.runAttempt)
  );
  check(
    row.trustedSource === true &&
      row.sourceRef === 'refs/heads/main' &&
      typeof row.sourceSha === 'string' &&
      /^[a-f0-9]{40}$/.test(row.sourceSha)
  );
  check(
    ['schedule', 'workflow_dispatch'].includes(row.event) &&
      validStatus(row) &&
      utc(row.createdAt) &&
      availability.includes(row.reportAvailability)
  );
  check(hash(row.detailSha256) && row.detailPath === `details/${referenceKey(row)}-${row.detailSha256}.json`);
  const swap = row.swap;
  if (swap === null) return;
  check(
    keys(swap, 'selection status reason started testedAt recovery') &&
      ['available', 'partial'].includes(row.reportAvailability)
  );
  check(
    ['selected', 'not_selected', 'unknown'].includes(swap.selection) &&
      ['passed', 'failed', 'timed_out', 'skipped', 'interrupted', 'not_started', 'in_progress', 'unknown'].includes(
        swap.status
      ) &&
      [
        null,
        'blocked_by_recovery',
        'blocked_by_setup',
        'workflow_selection',
        'report_incomplete',
        'outside_job'
      ].includes(swap.reason)
  );
  check(
    (swap.started === null || (Number.isInteger(swap.started) && swap.started >= 0 && swap.started <= 17)) &&
      (swap.testedAt === null || utc(swap.testedAt)) &&
      typeof swap.recovery === 'boolean'
  );
}

export function validateIndex(index) {
  check(
    keys(
      index,
      'schemaVersion generatedAt lastSuccessfulGithubCheckAt collectorStatus collectorError coverage expectedSchedule latestScheduledRun lastCompletedRun runs'
    )
  );
  check(
    index.schemaVersion === 'wallet-e2e-index/v1' &&
      utc(index.generatedAt) &&
      index.generatedAt === index.lastSuccessfulGithubCheckAt
  );
  check(
    index.collectorStatus === 'ok' &&
      index.collectorError === null &&
      isDeepStrictEqual(index.expectedSchedule, schedule)
  );
  const coverage = index.coverage;
  check(
    keys(coverage, 'startAt endAt truncated') &&
      utc(coverage.startAt) &&
      coverage.endAt === index.generatedAt &&
      coverage.truncated === false &&
      Date.parse(coverage.endAt) - Date.parse(coverage.startAt) === 30 * 86400_000
  );
  check(Array.isArray(index.runs) && index.runs.length <= MAX_ATTEMPTS);
  for (const row of index.runs) {
    validateRow(row);
    check(
      Date.parse(row.createdAt) >= Date.parse(coverage.startAt) &&
        Date.parse(row.createdAt) <= Date.parse(coverage.endAt)
    );
  }
  check(new Set(index.runs.map(referenceKey)).size === index.runs.length);
  check(index.runs.every((row, i) => i === 0 || newestFirst(index.runs[i - 1], row) <= 0));
  const { latestScheduledRun, lastCompletedRun } = headlines(index.runs);
  check(
    isDeepStrictEqual(index.latestScheduledRun, latestScheduledRun) &&
      isDeepStrictEqual(index.lastCompletedRun, lastCompletedRun)
  );
  return index;
}

export function validateDetail(detail, row) {
  validateRow(row);
  const { detailPath, detailSha256, swap, ...run } = row;
  check(
    keys(detail, 'schemaVersion run jobs') &&
      detail.schemaVersion === 'wallet-e2e-detail/v1' &&
      isDeepStrictEqual(detail.run, run)
  );
  check(Array.isArray(detail.jobs) && detail.jobs.length <= 1);
  const [job] = detail.jobs;
  if (!job) {
    check(swap === null && ['missing', 'unknown', 'rejected'].includes(run.reportAvailability));
    return detail;
  }
  check(
    keys(job, jobKeys) &&
      id(job.jobId) &&
      job.jobKey === 'mainnet' &&
      validStatus(job) &&
      job.reportAvailability === run.reportAvailability
  );
  check(Array.isArray(job.steps) && job.steps.length <= 100);
  for (const step of job.steps) {
    check(
      keys(step, 'key status conclusion startedAt completedAt') &&
        stepKeys.has(step.key) &&
        diagnosticConclusions.includes(step.conclusion) &&
        validStatus(step)
    );
  }
  if (['available', 'partial'].includes(job.reportAvailability)) {
    validateProjectedReport(job.report, row, job);
    check(job.report.availability === job.reportAvailability && isDeepStrictEqual(summarizeSwap(job.report), swap));
  } else {
    check(job.report === null && swap === null);
  }
  return detail;
}
