#!/usr/bin/env node
/**
 * Builds the CI funds page's data.json from:
 *   --inventory <file>  the snapshot the Pages workflow took of every source (snapshot.mjs, phase inventory)
 *   --runs <dir>        the run artifacts collect-runs.mjs downloaded: one directory per artifact, each with a
 *                       start.json and an end.json snapshot taken inside a CI job
 *   --previous <file>   the data.json the site serves now, so the run history outlives the artifacts' retention
 *   --out <file>
 *
 * A run's cost is its end balances less its start balances, per account, chain and token. A top-up during the run
 * shows as a gain, and a balance that one of the two snapshots could not read gives no row for that token.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { EVM_CHAINS, MIDEN_NETWORKS } from './catalog.mjs';

export const SITE_SCHEMA = 'ci-funds-site/v1';
const SNAPSHOT_SCHEMA = 'ci-funds-snapshot/v1';
/** Rows kept on the page. Each is a few hundred bytes, so this caps data.json near 1 MB. */
export const MAX_RUN_ROWS = 3000;

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** @param {unknown} snapshot */
function isSnapshot(snapshot) {
  return (
    typeof snapshot === 'object' &&
    snapshot !== null &&
    Reflect.get(snapshot, 'schema') === SNAPSHOT_SCHEMA &&
    Array.isArray(Reflect.get(snapshot, 'accounts'))
  );
}

/** @param {unknown} value */
function safeRunUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname !== 'github.com' && !parsed.hostname.endsWith('.github.com')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * @param {{ source: string }} account
 * @param {{ chainId: number | null, asset: string }} balance
 */
function balanceKey(account, balance) {
  return `${account.source}|${balance.chainId ?? 'miden'}|${balance.asset}`;
}

/** @param {{ chainId: number | null, asset: string }} balance */
function accountBalanceKey(balance) {
  return `${balance.chainId ?? 'miden'}|${balance.asset}`;
}

/**
 * Preserve prior per-account/per-token balances when the latest inventory read had errors, while updating healthy reads.
 *
 * @param {any} inventory
 * @param {any} priorInventory
 */
function mergeInventory(inventory, priorInventory) {
  if (!isSnapshot(inventory)) return priorInventory;
  if (!Array.isArray(priorInventory?.accounts) || priorInventory.accounts.length === 0) {
    return { takenAt: inventory.takenAt, accounts: inventory.accounts };
  }
  const priorBySource = new Map(priorInventory.accounts.map(account => [account.source, account]));
  const accounts = inventory.accounts.map(account => {
    const prev = priorBySource.get(account.source);
    if (!prev || !Array.isArray(account.errors) || account.errors.length === 0) return account;
    const priorBalances = new Map((prev.balances ?? []).map(balance => [accountBalanceKey(balance), balance]));
    const seen = new Set((account.balances ?? []).map(accountBalanceKey));
    const fallbackBalances =
      account.balances.length === 0 || account.kind === 'evm'
        ? (prev.balances ?? []).filter(balance => !seen.has(accountBalanceKey(balance)))
        : [];
    const balances = account.balances.map(balance => {
      const priorBalance = priorBalances.get(accountBalanceKey(balance));
      if (balance.decimals !== null || priorBalance?.decimals == null) return balance;
      return { ...balance, symbol: priorBalance.symbol, decimals: priorBalance.decimals };
    });
    return {
      ...account,
      address: account.address ?? prev.address ?? null,
      explorer: account.explorer ?? prev.explorer ?? null,
      balances: [...balances, ...fallbackBalances]
    };
  });
  return { takenAt: inventory.takenAt, accounts };
}

/**
 * The run row of one job's start and end snapshots, or undefined when they do not belong to one job run.
 *
 * @param {any} start
 * @param {any} end
 */
export function runRow(start, end) {
  if (!isSnapshot(start) || !isSnapshot(end) || !start.run || !end.run) return undefined;
  const same = ['runId', 'runAttempt', 'job', 'jobLabel'].every(field => start.run[field] === end.run[field]);
  if (!same) return undefined;

  /** @type {Map<string, any>} */
  const startAccounts = new Map();
  /** @type {Map<string, { account: any, balance: any }>} */
  const before = new Map();
  for (const account of start.accounts) {
    startAccounts.set(account.source, account);
    for (const balance of account.balances) before.set(balanceKey(account, balance), { account, balance });
  }
  /** @type {Map<string, any>} */
  const endAccounts = new Map();
  for (const account of end.accounts) endAccounts.set(account.source, account);

  /** @param {any} account @param {any} balance @param {bigint} delta */
  const toChange = (account, balance, delta) => ({
    source: account.source,
    label: account.label,
    network: account.network,
    address: account.address,
    chain: balance.chain,
    chainId: balance.chainId,
    symbol: balance.symbol,
    asset: balance.asset,
    decimals: balance.decimals,
    usd: balance.usd,
    delta: delta.toString()
  });

  const changes = [];
  /** Every balance both snapshots read, changed or not: a run that spent none of a token still counts toward the
   * page's runs-left estimate for it. */
  const read = [];
  const seenInEnd = new Set();
  const unread = new Set();
  for (const account of end.accounts) {
    for (const error of account.errors) unread.add(`${account.label}: ${error}`);
    const priorAccount = startAccounts.get(account.source);
    // Miden vaults list non-zero assets only; when both snapshots read the account cleanly, an absent asset is 0.
    const canZeroFillMiden =
      account.kind === 'miden' &&
      Boolean(priorAccount) &&
      priorAccount.errors.length === 0 &&
      account.errors.length === 0;
    for (const balance of account.balances) {
      const key = balanceKey(account, balance);
      seenInEnd.add(key);
      const prior = before.get(key);
      if (!prior && !canZeroFillMiden) continue;
      read.push(key);
      const delta = BigInt(balance.amount) - BigInt(prior ? prior.balance.amount : '0');
      if (delta === 0n) continue;
      let changeBalance = balance;
      if (balance.decimals == null && prior?.balance.decimals != null) {
        changeBalance = { ...balance, symbol: prior.balance.symbol, decimals: prior.balance.decimals };
      }
      changes.push(toChange(account, changeBalance, delta));
    }
  }
  for (const account of start.accounts) {
    for (const error of account.errors) unread.add(`${account.label}: ${error}`);
    const nextAccount = endAccounts.get(account.source);
    if (account.kind !== 'miden' || !nextAccount || account.errors.length > 0 || nextAccount.errors.length > 0)
      continue;
    for (const balance of account.balances) {
      const key = balanceKey(account, balance);
      if (seenInEnd.has(key)) continue;
      read.push(key);
      const delta = -BigInt(balance.amount);
      if (delta === 0n) continue;
      changes.push(toChange(account, balance, delta));
    }
  }

  const run = end.run;
  return {
    key: `${run.runId}/${run.runAttempt}/${run.job}${run.jobLabel ? `/${run.jobLabel}` : ''}`,
    workflow: run.workflow,
    job: run.job,
    jobLabel: run.jobLabel,
    runId: run.runId,
    runAttempt: run.runAttempt,
    runNumber: run.runNumber,
    event: run.event,
    ref: run.ref,
    sha: run.sha,
    url: safeRunUrl(run.url),
    status: run.jobStatus,
    startedAt: start.takenAt,
    endedAt: end.takenAt,
    networks: [...new Set(end.accounts.map(account => account.network))],
    changes,
    read,
    unread: [...unread]
  };
}

/**
 * Every run row found under `dir`: each directory that holds an end.json is one downloaded artifact. collect-runs.mjs
 * puts them at `<dir>/<run>/<artifact>/`, so the walk goes at most three levels down.
 *
 * @param {string} dir
 * @param {number} [depth]
 */
export function rowsFromRunsDir(dir, depth = 0) {
  if (!existsSync(dir)) return [];
  if (existsSync(join(dir, 'end.json'))) {
    const row = runRow(readJson(join(dir, 'start.json')), readJson(join(dir, 'end.json')));
    return row ? [row] : [];
  }
  if (depth >= 3) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => rowsFromRunsDir(join(dir, entry.name), depth + 1));
}

/**
 * @param {any} previous the data.json the site serves now, if any
 * @param {any} inventory
 * @param {any[]} newRows
 * @param {string[]} processedRuns run ids collect-runs.mjs has now read, kept so the next build skips them
 * @param {string} generatedAt
 */
export function buildSiteData(previous, inventory, newRows, processedRuns, generatedAt) {
  const prior = previous?.schema === SITE_SCHEMA ? previous : undefined;
  /** @type {Map<string, any>} */
  const rows = new Map();
  for (const row of prior?.runs ?? []) rows.set(row.key, row);
  for (const row of newRows) rows.set(row.key, row);
  const runs = [...rows.values()]
    .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)))
    .slice(0, MAX_RUN_ROWS);

  // Preserve prior per-account/per-token balances on partial or failed reads so transient RPC errors never blank data.
  const current = mergeInventory(inventory, prior?.inventory);
  const processed = [...new Set([...(prior?.processedRuns ?? []), ...processedRuns])].slice(-5000);

  return {
    schema: SITE_SCHEMA,
    generatedAt,
    inventory: current ? { takenAt: current.takenAt, accounts: current.accounts } : { takenAt: null, accounts: [] },
    chains: EVM_CHAINS,
    miden: MIDEN_NETWORKS,
    runs,
    processedRuns: processed
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: 'string' },
      runs: { type: 'string' },
      previous: { type: 'string' },
      processed: { type: 'string' },
      out: { type: 'string' }
    }
  });
  if (!values.out) throw new Error('--out is required');
  const previous = values.previous ? readJson(values.previous) : undefined;
  const inventory = values.inventory ? readJson(values.inventory) : undefined;
  const rows = values.runs ? rowsFromRunsDir(values.runs) : [];
  const processed = values.processed ? (readJson(values.processed) ?? []) : [];
  const data = buildSiteData(previous, inventory, rows, processed, new Date().toISOString());
  writeFileSync(values.out, `${JSON.stringify(data)}\n`);
  console.log(
    `CI funds data: ${data.inventory.accounts.length} accounts, ${rows.length} new run rows, ${data.runs.length} rows in all.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
