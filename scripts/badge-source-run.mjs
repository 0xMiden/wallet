#!/usr/bin/env node
/**
 * Decides whether a main commit's coverage numbers may replace the published badges.
 *
 *   BADGE_SOURCE_FILE=<path> badge-source-run.mjs --check-source <owner/repo> <sha>
 *     prints `publish=true|false` and `status=none|ahead|behind|identical|diverged`
 *
 * BADGE_SOURCE_FILE is the badges branch's source.json, {"sha": "<main commit the
 * badges came from>"}; `status` is `none` when it is missing, holds no valid sha,
 * or names a commit GitHub cannot find. Every key is printed, so the output can go straight into $GITHUB_OUTPUT. Any
 * gh API failure exits 1 with nothing on stdout; any other thrown error (a bug
 * in this script, or gh reporting success with a response it cannot use) exits
 * 3, so the workflow fails the job instead of quietly leaving the badges alone.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BADGE_ARTIFACT = 'coverage-badge-data';

const SHA_RE = /^[0-9a-f]{40}$/;
const COMPARE_STATUSES = ['ahead', 'behind', 'identical', 'diverged'];

function recordedSha(sourceFile) {
  let text;
  try {
    text = readFileSync(sourceFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const sha = JSON.parse(text)?.sha;
    return typeof sha === 'string' && SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// GitHub's answers when the recorded sha is not a commit it knows, e.g. one force-pushed away.
function isUnknownCommit(err) {
  return err?.status === 404 || (err?.status === 422 && /no common ancestor|no commit found/i.test(err.message));
}

// Main only moves forward, so publish when this commit is ahead of the one the badges came from. A rerun for an
// older commit sees `behind` and leaves the newer numbers alone. Compare is unpaginated: every page repeats the
// status and only the commit list pages.
export async function shouldPublish({ ghApi, repo, sha, sourceFile }) {
  const recorded = recordedSha(sourceFile);
  if (!recorded) return { publish: true, status: 'none' };
  let pages;
  try {
    pages = await ghApi(`repos/${repo}/compare/${recorded}...${sha}?per_page=1`, { paginate: false });
  } catch (err) {
    if (isUnknownCommit(err)) return { publish: true, status: 'none' };
    throw err;
  }
  const status = pages[0]?.status;
  if (!COMPARE_STATUSES.includes(status)) throw new Error(`unexpected compare status ${JSON.stringify(status)}`);
  return { publish: status === 'ahead', status };
}

// Resolves to the response's pages, as `gh api --paginate --slurp` gives them; unpaginated it is one page. A failure
// rejects with the HTTP status on `status` when there is one, and `ghApiFailure: true` always, so main() can tell a
// real gh failure (exit 1) from a bug in this script (exit 3).
function ghApiCli(path, { paginate = true } = {}) {
  const args = paginate ? ['api', '--paginate', '--slurp', path] : ['api', path];
  let out;
  try {
    out = execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    // gh prints the error body on stdout and `gh: <message> (HTTP <status>)` on stderr.
    const stderr = String(err.stderr ?? '').trim();
    const status = Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1]) || undefined;
    let message = stderr || err.message;
    try {
      message = JSON.parse(String(err.stdout)).message || message;
    } catch {
      // not a JSON body; keep gh's own message
    }
    return Promise.reject(Object.assign(new Error(`gh api ${path}: ${message}`), { status, ghApiFailure: true }));
  }
  const body = JSON.parse(out);
  return Promise.resolve(paginate ? body : [body]);
}

export function parseArgs(argv) {
  if (argv.length !== 3 || argv[0] !== '--check-source') return null;
  const [repo, sha] = argv.slice(1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !SHA_RE.test(sha)) return null;
  return { repo, sha };
}

async function main(argv) {
  const args = parseArgs(argv);
  const sourceFile = process.env.BADGE_SOURCE_FILE;
  if (!args || !sourceFile) {
    console.error('usage: BADGE_SOURCE_FILE=<path> badge-source-run.mjs --check-source <owner/repo> <40-hex sha>');
    process.exit(2);
  }
  const { publish, status } = await shouldPublish({ ghApi: ghApiCli, repo: args.repo, sha: args.sha, sourceFile });
  process.stdout.write(`publish=${publish ? 'true' : 'false'}\nstatus=${status}\n`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(err => {
    console.error(`badge-source-run: ${err.message}`);
    process.exit(err?.ghApiFailure ? 1 : 3);
  });
}
