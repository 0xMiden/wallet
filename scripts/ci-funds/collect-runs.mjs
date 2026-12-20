#!/usr/bin/env node
/**
 * Downloads the `ci-funds-run-*` artifacts of the spending workflows' completed runs that the page has not read yet.
 *
 *   node scripts/ci-funds/collect-runs.mjs --previous <data.json> --dir <dir> --processed-out <file>
 *
 * It reads the run ids the page already holds from the previous data.json (`processedRuns`), lists each workflow's
 * newest runs with the gh CLI, and downloads the artifacts of the others into `<dir>/<run>-<attempt>/`. It writes the
 * run keys it read, including runs with no such artifact, to --processed-out. A run whose download failed is left
 * out, so the next build tries it again. Needs GH_TOKEN with actions: read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** The workflows whose jobs take CI funds snapshots (.github/actions/ci-funds-snapshot). */
export const SPENDING_WORKFLOWS = ['e2e-usdcx-live.yml', 'e2e-usdcx.yml'];
/** Runs listed per workflow and build. Builds run every few hours, so this covers several days of runs. */
const RUNS_PER_WORKFLOW = 40;
/** Actual artifact downloads per build, so one build after a long gap cannot take an hour. */
const MAX_DOWNLOADS = 60;
/** Only collect snapshot artifacts from runs targeting this branch. */
const TARGET_BRANCH = 'main';
const DEFAULT_REPO = '0xMiden/wallet';

/**
 * @param {string[]} args
 * @returns {string}
 */
function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * @param {any} run
 * @param {Set<string>} processed
 * @param {string} [repo]
 */
export function needsRead(run, processed, repo = DEFAULT_REPO) {
  return (
    run?.status === 'completed' &&
    run?.head_branch === TARGET_BRANCH &&
    Boolean(repo) &&
    run?.head_repository?.full_name === repo &&
    typeof run?.event === 'string' &&
    run.event !== 'pull_request' &&
    run.event !== 'pull_request_target' &&
    run?.id != null &&
    run?.run_attempt != null &&
    !processed.has(`${run.id}/${run.run_attempt}`)
  );
}

/**
 * @param {{
 *   repo: string,
 *   dir: string,
 *   processed: Set<string>,
 *   ghExec?: (args: string[]) => string,
 *   workflows?: string[],
 *   maxDownloads?: number,
 *   log?: (message: string) => void
 * }} options
 * @returns {string[]}
 */
export function collectRuns({
  repo,
  dir,
  processed,
  ghExec = gh,
  workflows = SPENDING_WORKFLOWS,
  maxDownloads = MAX_DOWNLOADS,
  log = console.log
}) {
  if (!repo) throw new Error('--repo is required');
  /** @type {string[]} */
  const read = [];
  let downloads = 0;
  outer: for (const workflow of workflows) {
    let runs = [];
    try {
      const path = `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${TARGET_BRANCH}&per_page=${RUNS_PER_WORKFLOW}`;
      runs = JSON.parse(ghExec(['api', path])).workflow_runs ?? [];
    } catch {
      // A workflow that is not on the default branch yet has no runs to list.
      log(`${workflow}: no runs listed`);
      continue;
    }
    for (const run of runs) {
      if (!needsRead(run, processed, repo)) continue;
      if (downloads >= maxDownloads) break outer;
      const id = run.id;
      const attempt = run.run_attempt;
      const key = `${id}/${attempt}`;
      const target = join(dir, `${id}-${attempt}`);
      mkdirSync(target, { recursive: true });
      try {
        ghExec(['run', 'download', String(id), '--repo', repo, '--pattern', 'ci-funds-run-*', '--dir', target]);
        downloads++;
        read.push(key);
        log(`${workflow}: read run ${key}`);
      } catch (error) {
        const stderr = String(error?.stderr ?? '');
        try {
          if (readdirSync(target).length === 0) rmSync(target, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
        if (/no (valid )?artifacts? (found|matches)/i.test(stderr)) {
          read.push(key);
        } else {
          log(`${workflow}: run ${key} not read (${stderr.split('\n')[0] || 'download failed'}); next build retries`);
        }
      }
    }
  }
  return read;
}

function main() {
  const { values } = parseArgs({
    options: {
      previous: { type: 'string' },
      dir: { type: 'string' },
      'processed-out': { type: 'string' },
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY ?? '0xMiden/wallet' }
    }
  });
  if (!values.dir || !values['processed-out']) throw new Error('--dir and --processed-out are required');
  /** @type {Set<string>} */
  let processed = new Set();
  try {
    if (values.previous) processed = new Set(JSON.parse(readFileSync(values.previous, 'utf8')).processedRuns ?? []);
  } catch {
    // No page yet, or it does not parse: read every listed run.
  }

  const read = collectRuns({ repo: values.repo, dir: values.dir, processed });
  writeFileSync(values['processed-out'], `${JSON.stringify(read)}\n`);
  console.log(`Read ${read.length} new runs.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
