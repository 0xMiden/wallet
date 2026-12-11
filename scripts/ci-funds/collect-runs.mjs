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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** The workflows whose jobs take CI funds snapshots (.github/actions/ci-funds-snapshot). */
export const SPENDING_WORKFLOWS = [
  'e2e-mainnet-nightly.yml',
  'e2e-mainnet-wallet-canary.yml',
  'e2e-upgrade.yml',
  'e2e-usdcx-live.yml',
  'e2e-usdcx.yml',
  'e2e-deposit-address.yml'
];
/** Runs listed per workflow and build. Builds run every few hours, so this covers several days of runs. */
const RUNS_PER_WORKFLOW = 40;
/** Downloads per build, so one build after a long gap cannot take an hour. */
const MAX_DOWNLOADS = 60;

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
 */
export function needsRead(run, processed) {
  return run?.status === 'completed' && !processed.has(`${run.databaseId}/${run.attempt}`);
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

  const read = [];
  let downloads = 0;
  for (const workflow of SPENDING_WORKFLOWS) {
    let runs = [];
    try {
      runs = JSON.parse(
        gh([
          'run',
          'list',
          '--repo',
          values.repo,
          '--workflow',
          workflow,
          '--limit',
          String(RUNS_PER_WORKFLOW),
          '--json',
          'databaseId,attempt,status'
        ])
      );
    } catch {
      // A workflow that is not on the default branch yet has no runs to list.
      console.log(`${workflow}: no runs listed`);
      continue;
    }
    for (const run of runs) {
      if (!needsRead(run, processed)) continue;
      if (downloads >= MAX_DOWNLOADS) break;
      downloads++;
      const key = `${run.databaseId}/${run.attempt}`;
      const target = join(values.dir, `${run.databaseId}-${run.attempt}`);
      mkdirSync(target, { recursive: true });
      try {
        gh([
          'run',
          'download',
          String(run.databaseId),
          '--repo',
          values.repo,
          '--pattern',
          'ci-funds-run-*',
          '--dir',
          target
        ]);
        read.push(key);
        console.log(`${workflow}: read run ${key}`);
      } catch (error) {
        const stderr = String(error?.stderr ?? '');
        if (/no (valid )?artifacts? (found|matches)/i.test(stderr)) {
          read.push(key);
        } else {
          console.log(
            `${workflow}: run ${key} not read (${stderr.split('\n')[0] || 'download failed'}); next build retries`
          );
        }
      }
    }
  }
  writeFileSync(values['processed-out'], `${JSON.stringify(read)}\n`);
  console.log(`Read ${read.length} new runs.`);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main();
