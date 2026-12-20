#!/usr/bin/env node
/**
 * Runs scripts/ci-funds/snapshot.mjs with an optional cross-platform Node timeout:
 *
 *   node scripts/ci-funds/run.mjs [--timeout-ms <ms>] --out <file> [--phase inventory|start|end]
 *
 * Enforces the deadline inside Node (setTimeout + SIGTERM/SIGKILL) rather than relying on GNU coreutils `timeout`,
 * which is absent on macOS runners. @miden/hd-key bundling happens lazily inside snapshot.mjs only when needed.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_ENTRY = join(SCRIPT_DIR, 'snapshot.mjs');

/** @param {string[]} argv */
export function parseRunnerArgs(argv) {
  /** @type {number | undefined} */
  let timeoutMs;
  /** @type {string[]} */
  const forwardArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--timeout-ms') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--timeout-ms requires a value');
      timeoutMs = Number(value);
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = Number(arg.slice('--timeout-ms='.length));
    } else {
      forwardArgs.push(arg);
    }
  }

  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('--timeout-ms must be a positive number');
  }
  return { timeoutMs, forwardArgs };
}

/**
 * @param {{
 *   command?: string;
 *   args: string[];
 *   timeoutMs?: number;
 *   graceMs?: number;
 *   env?: NodeJS.ProcessEnv;
 * }} options
 * @returns {Promise<{ status: number; timedOut: boolean }>}
 */
export function spawnWithTimeout({ command = process.execPath, args, timeoutMs, graceMs = 2000, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    let timedOut = false;
    /** @type {NodeJS.Timeout | undefined} */
    let deadlineTimer;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
    };

    if (timeoutMs !== undefined) {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        console.error(`ci-funds snapshot timed out after ${timeoutMs} ms; terminating child process.`);
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, graceMs);
        killTimer.unref?.();
      }, timeoutMs);
    }

    child.on('error', error => {
      cleanup();
      reject(error);
    });

    child.on('close', code => {
      cleanup();
      resolve({ status: timedOut ? 124 : (code ?? 1), timedOut });
    });
  });
}

async function main() {
  const { timeoutMs, forwardArgs } = parseRunnerArgs(process.argv.slice(2));
  const { status } = await spawnWithTimeout({
    args: [SNAPSHOT_ENTRY, ...forwardArgs],
    timeoutMs,
    env: { ...process.env, CI_FUNDS_SNAPSHOT_MAIN: '1' }
  });
  process.exit(status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    console.error(`ci-funds runner failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
