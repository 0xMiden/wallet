// Finds the newest checkpoint of the mainnet deposit-address job in earlier runs of this workflow. A run
// uploads `mainnet-deposit-address-fund-<route>-<run id>` before each funding transfer and
// `mainnet-deposit-address-final-<run id>` at its end. The final record is the newest state of its run; a
// funding record without a final record is the state at the last transfer that the run authorized.
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';

const PREFIX = 'mainnet-deposit-address-';
const FUNDING = /^mainnet-deposit-address-fund-(usdcx|epoch|agglayer)-(\d{1,20})$/;
const FINAL = /^mainnet-deposit-address-final-(\d{1,20})$/;

/** The kind of a checkpoint artifact of run `runId`, or undefined for another artifact. */
export function depositAddressArtifactKind(name, runId) {
  const final = FINAL.exec(name);
  if (final) return final[1] === String(runId) ? 'final' : undefined;
  const funding = FUNDING.exec(name);
  if (funding) return funding[2] === String(runId) ? 'funding' : undefined;
  return undefined;
}

/**
 * The checkpoint artifact to restore: from the newest run (highest id) that has one, its final record, else its
 * newest funding record. Undefined when no run has one. An error when the chosen record expired, or when a run names
 * a checkpoint artifact that this script does not know: then nobody can say what that run left.
 */
export async function chooseDepositAddressArtifact(runs, getArtifacts) {
  const ordered = [...runs].sort((a, b) => b.id - a.id);
  for (const run of ordered) {
    if (!Number.isSafeInteger(run.id) || run.id < 1) throw new Error('Invalid workflow run identity');
    const listing = await getArtifacts(run.id);
    if (!Array.isArray(listing?.artifacts)) throw new Error('Invalid artifact listing');
    if (listing.total_count > listing.artifacts.length) throw new Error('Artifact listing is incomplete');
    const own = listing.artifacts.filter(artifact => String(artifact.name).startsWith(PREFIX));
    if (own.length === 0) continue;
    const typed = own.map(artifact => ({ artifact, kind: depositAddressArtifactKind(String(artifact.name), run.id) }));
    if (typed.some(entry => entry.kind === undefined))
      throw new Error('A run names an unknown deposit-address artifact');
    const finals = typed.filter(entry => entry.kind === 'final');
    if (finals.length > 1) throw new Error('A run has two final deposit-address records');
    const fundings = typed
      .filter(entry => entry.kind === 'funding')
      .sort(
        (a, b) => Date.parse(b.artifact.created_at) - Date.parse(a.artifact.created_at) || b.artifact.id - a.artifact.id
      );
    const chosen = finals[0] ?? fundings[0];
    if (chosen.artifact.expired) throw new Error('The newest deposit-address record expired; its legs are unknown');
    return { runId: run.id, name: String(chosen.artifact.name) };
  }
  return undefined;
}

async function github(path) {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) throw new Error('Missing GitHub workflow identity/token');
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`Checkpoint GitHub API failed: HTTP ${response.status}`);
  return response.json();
}

function output(name, value) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('This command must run in GitHub Actions');
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function main() {
  if (process.argv[2] !== 'find') throw new Error('Use find');
  const currentId = Number(process.env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(currentId)) throw new Error('Missing workflow run identity');
  const current = await github(`actions/runs/${currentId}`);
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const result = await github(`actions/workflows/${current.workflow_id}/runs?per_page=100&page=${page}`);
    if (!Array.isArray(result.workflow_runs)) throw new Error('Invalid workflow history response');
    runs.push(...result.workflow_runs.filter(run => run.id < currentId && run.workflow_id === current.workflow_id));
    if (result.workflow_runs.length < 100) break;
  }
  const selected = await chooseDepositAddressArtifact(runs, id => github(`actions/runs/${id}/artifacts?per_page=100`));
  if (selected) {
    output('run_id', selected.runId);
    output('name', selected.name);
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'mainnet-deposit-address-artifacts.mjs') {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
