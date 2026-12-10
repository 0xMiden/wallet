import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import type { CaliburPin } from '../../../src/lib/evm-relay/batch/calibur';
import { parseRelayService } from '../../../src/lib/evm-relay/parse';

/**
 * A local evm-relay Worker (services/evm-relay) under `wrangler dev`, against a real chain, for the
 * deposit-address E2E suite. No relay is deployed, so the suite starts its own Worker.
 *
 * The Calibur pin (RELAY_CONFIG) and the Wrangler version come from the committed files of the
 * service (wrangler.jsonc and package.json), never from a copy here. The Worker reads its prices
 * from its production sources.
 *
 * The relayer key and the RPC URL go to the Worker only through `.dev.vars`, a file with mode 0600
 * in a temporary folder. They are never on a command line, they are not in the environment of the
 * Worker process, and the log tail that an error shows has them replaced.
 */

export interface LocalEvmRelayOptions {
  /** JSON-RPC URL of the chain. It can hold an API key: it goes only to `.dev.vars`. */
  rpcUrl: string;
  chainId: number;
  /** Port of the Worker. Default 8788. */
  port?: number;
  gasMode: 'sponsor' | 'deduct';
  /** Exact origins the Worker accepts, for example `chrome-extension://<id>`. */
  allowedOrigins: string[];
  /** Key of the relayer account. The caller funds it. */
  relayerPrivateKey: Hex;
}

export interface LocalEvmRelay {
  baseUrl: string;
  /** Address derived from `relayerPrivateKey`. In `deduct` mode it also gets the fee. */
  executor: Address;
  calibur: CaliburPin;
  stop(): Promise<void>;
}

const SERVICE_DIR = path.resolve(__dirname, '../../../services/evm-relay');
const DEFAULT_PORT = 8788;
/** The first start can download the pinned Wrangler and its workerd. */
const START_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 500;
const STOP_TIMEOUT_MS = 10_000;
const LOG_TAIL_BYTES = 8_000;
const REDACTED = '[redacted]';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lowerHex(value: string): `0x${string}` {
  return `0x${value.slice(2).toLowerCase()}`;
}

/** Read the committed wrangler.jsonc. Its comments are whole lines (as prepare-deployment.mjs reads it). */
export function readWranglerConfig(file = path.join(SERVICE_DIR, 'wrangler.jsonc')): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  if (!isRecord(value)) throw new Error(`${file} is not a JSON object`);
  return value;
}

/** The committed `vars.RELAY_CONFIG` text of wrangler.jsonc. */
function committedRelayConfig(config: Record<string, unknown>): string {
  const vars = config.vars;
  if (!isRecord(vars) || typeof vars.RELAY_CONFIG !== 'string') {
    throw new Error('wrangler.jsonc has no vars.RELAY_CONFIG');
  }
  return vars.RELAY_CONFIG;
}

/** The Calibur pin of `RELAY_CONFIG` in the committed wrangler.jsonc, with the Worker's own rules. */
export function caliburPinOf(config: Record<string, unknown>): CaliburPin {
  const relayConfig: unknown = JSON.parse(committedRelayConfig(config));
  const calibur = isRecord(relayConfig) ? relayConfig.calibur : undefined;
  if (!isRecord(calibur)) throw new Error('RELAY_CONFIG of wrangler.jsonc has no calibur pin');
  const { address, runtimeHash, domainName, domainVersion } = calibur;
  if (typeof address !== 'string' || !ADDRESS.test(address)) throw new Error('The Calibur pin has no valid address');
  if (typeof runtimeHash !== 'string' || !HASH.test(runtimeHash)) {
    throw new Error('The Calibur pin has no valid runtimeHash');
  }
  if (
    typeof domainName !== 'string' ||
    domainName === '' ||
    typeof domainVersion !== 'string' ||
    domainVersion === ''
  ) {
    throw new Error('The Calibur pin has no valid domain name and version');
  }
  return { address: lowerHex(address), runtimeHash: lowerHex(runtimeHash), domainName, domainVersion };
}

/** The Wrangler version that services/evm-relay/package.json pins in its `dev` script. */
export function pinnedWranglerVersion(file = path.join(SERVICE_DIR, 'package.json')): string {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const scripts = isRecord(value) ? value.scripts : undefined;
  const dev = isRecord(scripts) ? scripts.dev : undefined;
  const version = typeof dev === 'string' ? /wrangler@(\d+\.\d+\.\d+)/.exec(dev)?.[1] : undefined;
  if (version === undefined) throw new Error(`${file} pins no wrangler version in its dev script`);
  return version;
}

// ── Worker files ────────────────────────────────────────────────────────────

export interface WorkerFiles {
  /** The generated Wrangler config: the committed one, with an absolute `main` and the local variables. */
  config: Record<string, unknown>;
  /** The Worker variables of the generated config. */
  vars: Record<string, string>;
  /** The `.dev.vars` file next to the generated config: the secrets. */
  devVars: string;
}

export interface WorkerFileInputs {
  committed: Record<string, unknown>;
  options: LocalEvmRelayOptions;
}

/**
 * The generated Wrangler config and `.dev.vars` of a local run. The committed files do not change.
 * RELAY_CONFIG is the committed one (the Calibur pin only): the chain takes the Worker's default
 * native price, and the fee goes to the executor.
 */
export function workerFiles({ committed, options }: WorkerFileInputs): WorkerFiles {
  const main = committed.main;
  if (typeof main !== 'string') throw new Error('wrangler.jsonc has no main');
  caliburPinOf(committed);
  const vars: Record<string, string> = {
    ALLOWED_ORIGINS: JSON.stringify(options.allowedOrigins),
    DEPLOYMENT_REVISION: 'local-e2e',
    GAS_MODE: options.gasMode,
    RELAY_CONFIG: committedRelayConfig(committed)
  };
  const secrets: [string, string][] = [
    ['RELAYER_PRIVATE_KEY', options.relayerPrivateKey],
    [`RPC_URL_${options.chainId}`, options.rpcUrl]
  ];
  for (const [name, value] of secrets) {
    // The error names the variable only, never its value.
    if (value === '' || /[\s"'\\#]/.test(value)) {
      throw new Error(`${name} must not be empty or hold white space, quotes, # or \\`);
    }
  }
  return {
    config: { ...committed, main: path.resolve(SERVICE_DIR, main), vars },
    vars,
    devVars: secrets.map(([name, value]) => `${name}=${value}\n`).join('')
  };
}

/**
 * The text with each secret, and the key also without its `0x`, replaced by `[redacted]`. Letter case is ignored: a
 * hex key can be stored in either case.
 */
export function redact(text: string, secrets: readonly string[]): string {
  const forms = secrets.flatMap(secret => (secret.startsWith('0x') ? [secret, secret.slice(2)] : [secret]));
  return forms
    .filter(form => form.length >= 8)
    .reduce(
      (result, form) => result.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), REDACTED),
      text
    );
}

/**
 * The environment of the Worker process: this process's environment without an entry that holds a secret, in any
 * letter case.
 */
export function childEnv<Env extends Record<string, string | undefined>>(
  base: Env,
  secrets: readonly string[],
  extra: Record<string, string>
): Env {
  const env: Env = { ...base };
  for (const [name, value] of Object.entries(base)) {
    const holdsSecret = secrets.some(
      secret =>
        secret !== '' &&
        value !== undefined &&
        value.toLowerCase().includes((secret.startsWith('0x') ? secret.slice(2) : secret).toLowerCase())
    );
    if (holdsSecret) Reflect.deleteProperty(env, name);
  }
  return { ...env, ...extra };
}

// ── Process control ─────────────────────────────────────────────────────────

function listeningPort(server: { address(): string | AddressInfo | null }): number {
  const address: string | AddressInfo | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('The server has no TCP port');
  return address.port;
}

/** A free TCP port of 127.0.0.1, or the given port after a check that it is free. */
async function freePort(port = 0): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const chosen = listeningPort(server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return chosen;
}

/** Send a signal to the process group of a detached child. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has ended.
  }
}

async function endProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  signalGroup(child, 'SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), STOP_TIMEOUT_MS);
  });
  const result = await Promise.race([exited, timeout]);
  clearTimeout(timer);
  if (result === 'timeout') {
    signalGroup(child, 'SIGKILL');
    await exited;
  }
}

export interface StopParts {
  /** The Worker process, or null before it is spawned. */
  child(): ChildProcess | null;
  tempDir: string;
}

/**
 * The `stop` of a local relay: end the Worker process group and remove the temporary folder (with
 * `.dev.vars`). A second call returns the promise of the first, so it is safe to call twice.
 */
export function stopperOf(parts: StopParts): () => Promise<void> {
  let stopped: Promise<void> | null = null;
  return () => {
    stopped ??= (async () => {
      try {
        const child = parts.child();
        if (child !== null) await endProcess(child);
      } finally {
        rmSync(parts.tempDir, { recursive: true, force: true });
      }
    })();
    return stopped;
  };
}

async function getJson(url: string): Promise<{ status: number; body: unknown } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    const body: unknown = await response.json();
    return { status: response.status, body };
  } catch {
    return null;
  }
}

/**
 * True when a `GET /v1/chains` answer lists the chain. It is read with the wallet's own parser, so the suite does not
 * start on an answer the wallet refuses.
 */
export function servesChain(body: unknown, chainId: number): boolean {
  try {
    return parseRelayService(body).chains.includes(chainId);
  } catch {
    return false;
  }
}

/** True when `/healthz` answers ok and `/v1/chains` lists the chain. */
async function workerReady(baseUrl: string, chainId: number): Promise<boolean> {
  const health = await getJson(`${baseUrl}/healthz`);
  if (health === null || health.status !== 200 || !isRecord(health.body) || health.body.ok !== true) return false;
  const chains = await getJson(`${baseUrl}/v1/chains`);
  return chains !== null && chains.status === 200 && servesChain(chains.body, chainId);
}

/**
 * Start the Worker under `wrangler dev` with a generated config in a temporary folder. Resolve
 * when `/healthz` answers ok and `/v1/chains` lists the chain; reject with the redacted Worker log
 * tail on a time-out or an early exit. The Durable Object state is in the temporary folder, so
 * each start begins with no relay jobs and no nonce record.
 */
export async function startLocalEvmRelay(options: LocalEvmRelayOptions): Promise<LocalEvmRelay> {
  const committed = readWranglerConfig();
  const pin = caliburPinOf(committed);
  const executor = lowerHex(privateKeyToAddress(options.relayerPrivateKey));
  const port = options.port ?? DEFAULT_PORT;
  const baseUrl = `http://127.0.0.1:${port}`;
  const secrets = [options.relayerPrivateKey, options.rpcUrl];

  // A server that already listens on the port would answer the readiness probe in place of this Worker.
  try {
    await freePort(port);
  } catch {
    throw new Error(`Port ${port} of 127.0.0.1 is in use: stop the server on it, or pass another port`);
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), 'miden-evm-relay-'));
  let child: ChildProcess | null = null;
  let log = '';
  const stop = stopperOf({ child: () => child, tempDir });

  try {
    const files = workerFiles({ committed, options });
    const configFile = path.join(tempDir, 'wrangler.json');
    writeFileSync(configFile, JSON.stringify(files.config, null, 2), { mode: 0o600 });
    writeFileSync(path.join(tempDir, '.dev.vars'), files.devVars, { mode: 0o600 });
    const inspectorPort = await freePort();
    const spawned = spawn(
      'npx',
      [
        '--yes',
        `wrangler@${pinnedWranglerVersion()}`,
        'dev',
        '--config',
        configFile,
        '--local',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(inspectorPort),
        '--persist-to',
        path.join(tempDir, 'state'),
        '--show-interactive-dev-session=false',
        '--log-level',
        'info'
      ],
      {
        cwd: tempDir,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv(process.env, secrets, {
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_LOG_PATH: path.join(tempDir, 'logs'),
          NO_COLOR: '1'
        })
      }
    );
    child = spawned;
    const keep = (chunk: Buffer): void => {
      log = (log + chunk.toString('utf8')).slice(-LOG_TAIL_BYTES);
    };
    spawned.stdout?.on('data', keep);
    spawned.stderr?.on('data', keep);
    const spawnState: { failure: Error | null } = { failure: null };
    spawned.once('error', error => {
      spawnState.failure = error;
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (spawnState.failure !== null) throw new Error(`wrangler dev did not start: ${spawnState.failure.message}`);
      if (spawned.exitCode !== null || spawned.signalCode !== null) {
        throw new Error(`wrangler dev exited (${spawned.exitCode ?? spawned.signalCode}) before it was ready`);
      }
      if (await workerReady(baseUrl, options.chainId)) break;
      if (Date.now() > deadline) {
        throw new Error(`The local relay at ${baseUrl} was not ready after ${START_TIMEOUT_MS / 1000} s`);
      }
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await stop();
    throw new Error(redact(`${reason}\n--- wrangler dev log (tail) ---\n${log}`, secrets));
  }

  return { baseUrl, executor, calibur: pin, stop };
}
