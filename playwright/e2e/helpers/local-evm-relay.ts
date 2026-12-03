import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Address, type Hex, keccak256 } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import caliburFixture from './contracts/uniswap-calibur.runtime.json';

/**
 * The local relay environment of the hermetic deposit-address E2E suite: the evm-relay Worker
 * (services/evm-relay) under `wrangler dev`, against a local Anvil chain, with prices from a
 * loopback price fixture. Nothing here sends a request to the internet, except `npx` when the
 * pinned Wrangler is not in the npm cache yet.
 *
 * The Calibur pin (address, runtime hash, domain name and version) and the Wrangler version come
 * from the committed files of the service (wrangler.jsonc and package.json), never from a copy
 * here. The Calibur runtime code is the fixture contracts/uniswap-calibur.runtime.json.
 */

export interface LocalEvmRelayOptions {
  /** JSON-RPC URL of the local Anvil chain. */
  rpcUrl: string;
  chainId: number;
  /** Port of the Worker. Default 8788. */
  port?: number;
  gasMode: 'sponsor' | 'deduct';
  /** Exact origins the Worker accepts, for example `chrome-extension://<id>`. */
  allowedOrigins: string[];
  /** Key of the relayer account. The caller funds it on Anvil. */
  relayerPrivateKey: Hex;
  /** Recipient of the fee in `deduct` mode. Default: the executor. */
  feeRecipient?: Address;
  /** USD price for each symbol, as decimal strings, for example { ETH: '3000', USDC: '1' }. */
  prices?: Record<string, string>;
  /**
   * The `RELAY_CONFIG.chains` entry of the chain (services/evm-relay/README.md). Default:
   * `{ nativePrice: 'ETHUSDT' }`, because the coin of Anvil is ETH and a chain id outside the
   * Worker's default table needs a native price in `deduct` mode. Set `feeTokens` to take the fee
   * in a local ERC-20, and `allowedTargets` to limit the calls.
   */
  chainEntry?: LocalRelayChainEntry;
}

export interface LocalRelayChainEntry {
  nativePrice?: string;
  feeTokens?: Record<string, string>;
  allowedTargets?: string[];
}

export interface CaliburPin {
  address: Address;
  runtimeHash: Hex;
  domainName: string;
  domainVersion: string;
}

export interface LocalEvmRelay {
  baseUrl: string;
  /** Address derived from `relayerPrivateKey`. */
  executor: Address;
  calibur: CaliburPin;
  feeRecipient: Address | null;
  /** Replace the served prices while the Worker runs. */
  setPrices(prices: Record<string, string>): void;
  stop(): Promise<void>;
}

const SERVICE_DIR = path.resolve(__dirname, '../../../services/evm-relay');
const DEFAULT_PORT = 8788;
/** The first start can download the pinned Wrangler and its workerd. */
const START_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 500;
const STOP_TIMEOUT_MS = 10_000;
const LOG_TAIL_BYTES = 8_000;
const DEFAULT_NATIVE_PRICE = 'ETHUSDT';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const HEX_CODE = /^0x(?:[0-9a-fA-F]{2})+$/;
/** A market symbol against USD in the Binance form, for example ETHUSDT: the base asset, then the quote. */
const USD_MARKET = /^([A-Z0-9]+?)(USDT|USDC|USD)$/;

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

/** The Calibur pin of `RELAY_CONFIG` in the committed wrangler.jsonc, with the Worker's own rules. */
export function caliburPinOf(config: Record<string, unknown>): CaliburPin {
  const vars = config.vars;
  if (!isRecord(vars) || typeof vars.RELAY_CONFIG !== 'string') {
    throw new Error('wrangler.jsonc has no vars.RELAY_CONFIG');
  }
  const relayConfig: unknown = JSON.parse(vars.RELAY_CONFIG);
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

/** The deployed runtime code of the Uniswap Calibur, from the committed fixture. */
export function caliburRuntime(): Hex {
  const code = caliburFixture.runtime;
  if (!HEX_CODE.test(code)) throw new Error('contracts/uniswap-calibur.runtime.json holds no runtime code');
  return lowerHex(code);
}

// ── JSON-RPC ────────────────────────────────────────────────────────────────

async function rpc(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000)
  });
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error(`${method}: the RPC answer is not a JSON object`);
  if (body.error !== undefined) throw new Error(`${method} failed: ${JSON.stringify(body.error)}`);
  return body.result;
}

/**
 * Put the Calibur runtime code at the pinned address on Anvil (`anvil_setCode`), then read it
 * back. Throw before any request when the code is not the pinned code, and after the read when
 * the installed code is not the pinned code.
 */
export async function installCalibur(rpcUrl: string, pin: CaliburPin, code: Hex = caliburRuntime()): Promise<void> {
  const fixtureHash = keccak256(code);
  if (fixtureHash !== pin.runtimeHash) {
    throw new Error(
      `The Calibur fixture code has keccak256 ${fixtureHash}, not the pinned runtimeHash ${pin.runtimeHash}. ` +
        'Update playwright/e2e/helpers/contracts/uniswap-calibur.runtime.json to the pinned code.'
    );
  }
  await rpc(rpcUrl, 'anvil_setCode', [pin.address, code]);
  const installed = await rpc(rpcUrl, 'eth_getCode', [pin.address, 'latest']);
  const installedHash =
    typeof installed === 'string' && HEX_CODE.test(installed) ? keccak256(lowerHex(installed)) : null;
  if (installedHash !== pin.runtimeHash) {
    throw new Error(
      `The code at ${pin.address} on ${rpcUrl} has keccak256 ${installedHash ?? '(none)'}, ` +
        `not the pinned runtimeHash ${pin.runtimeHash}.`
    );
  }
}

// ── Price fixture ───────────────────────────────────────────────────────────

/**
 * The fixture answer for the requested market symbols, in the Binance ticker form that the
 * Worker reads (services/evm-relay/README.md, Local price fixture). A symbol takes its own entry
 * of `prices` (`ETHUSDT`), else the entry of its base asset (`ETH` for `ETHUSDT`). A symbol
 * without an entry is left out, so the Worker has no price for it.
 */
export function priceAnswer(
  prices: Readonly<Record<string, string>>,
  symbols: readonly string[]
): { symbol: string; price: string }[] {
  const answer: { symbol: string; price: string }[] = [];
  for (const symbol of symbols) {
    const base = USD_MARKET.exec(symbol)?.[1];
    const price = prices[symbol] ?? (base === undefined ? undefined : prices[base]);
    if (price !== undefined) answer.push({ symbol, price });
  }
  return answer;
}

/** The `symbols` query of a fixture request: a JSON array of strings. Null for another value. */
function requestedSymbols(url: URL): string[] | null {
  const raw = url.searchParams.get('symbols');
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const symbols: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    symbols.push(entry);
  }
  return symbols;
}

export interface PriceFixture {
  /** The URL for PRICE_FIXTURE_URL. */
  url: string;
  /** Every request URL that the fixture received, in order. */
  requests: string[];
  setPrices(prices: Record<string, string>): void;
  close(): Promise<void>;
}

/** Start the price fixture on a free port of 127.0.0.1. */
export async function startPriceFixture(initial: Record<string, string> = {}): Promise<PriceFixture> {
  let prices: Record<string, string> = { ...initial };
  const requests: string[] = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname + url.search);
    const symbols = request.method === 'GET' ? requestedSymbols(url) : null;
    const [status, body] =
      symbols === null
        ? [400, { code: -1100, msg: 'Send GET ?symbols=<JSON array of symbols>.' }]
        : [200, priceAnswer(prices, symbols)];
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = listeningPort(server);
  let closed: Promise<void> | null = null;
  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    setPrices(next) {
      prices = { ...next };
    },
    close() {
      closed ??= new Promise<void>(resolve => server.close(() => resolve()));
      return closed;
    }
  };
}

function listeningPort(server: { address(): string | AddressInfo | null }): number {
  const address: string | AddressInfo | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('The server has no TCP port');
  return address.port;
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
  pin: CaliburPin;
  options: LocalEvmRelayOptions;
  priceFixtureUrl: string;
}

/** The generated Wrangler config and `.dev.vars` of a local run. The committed files do not change. */
export function workerFiles({ committed, pin, options, priceFixtureUrl }: WorkerFileInputs): WorkerFiles {
  const main = committed.main;
  if (typeof main !== 'string') throw new Error('wrangler.jsonc has no main');
  const entry = { nativePrice: DEFAULT_NATIVE_PRICE, ...options.chainEntry };
  const relayConfig = {
    calibur: pin,
    ...(options.feeRecipient === undefined ? {} : { feeRecipient: options.feeRecipient }),
    chains: { [String(options.chainId)]: entry }
  };
  const vars: Record<string, string> = {
    ALLOWED_ORIGINS: JSON.stringify(options.allowedOrigins),
    DEPLOYMENT_REVISION: 'local-e2e',
    GAS_MODE: options.gasMode,
    RELAY_CONFIG: JSON.stringify(relayConfig),
    PRICE_FIXTURE_URL: priceFixtureUrl
  };
  const secrets: [string, string][] = [
    ['RELAYER_PRIVATE_KEY', options.relayerPrivateKey],
    [`RPC_URL_${options.chainId}`, options.rpcUrl]
  ];
  for (const [name, value] of secrets) {
    if (/[\s"'\\#]/.test(value)) throw new Error(`${name} must not hold white space, quotes, # or \\`);
  }
  return {
    config: { ...committed, main: path.resolve(SERVICE_DIR, main), vars },
    vars,
    devVars: secrets.map(([name, value]) => `${name}=${value}\n`).join('')
  };
}

// ── Process control ─────────────────────────────────────────────────────────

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
  fixture: PriceFixture;
  tempDir: string;
}

/**
 * The `stop` of a local relay: end the Worker process group, close the price fixture and remove
 * the temporary folder. A second call returns the promise of the first, so it is safe to call twice.
 */
export function stopperOf(parts: StopParts): () => Promise<void> {
  let stopped: Promise<void> | null = null;
  return () => {
    stopped ??= (async () => {
      try {
        const child = parts.child();
        if (child !== null) await endProcess(child);
      } finally {
        await parts.fixture.close();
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

/** True when `/healthz` answers ok and `/v1/chains` lists the chain. */
async function workerReady(baseUrl: string, chainId: number): Promise<boolean> {
  const health = await getJson(`${baseUrl}/healthz`);
  if (health === null || health.status !== 200 || !isRecord(health.body) || health.body.ok !== true) return false;
  const chains = await getJson(`${baseUrl}/v1/chains`);
  if (chains === null || chains.status !== 200 || !isRecord(chains.body)) return false;
  const served = chains.body.chains;
  return Array.isArray(served) && served.includes(chainId);
}

/**
 * Start the local relay: install the pinned Calibur code on Anvil, start the price fixture and
 * start the Worker under `wrangler dev` with a generated config in a temporary folder. Resolve
 * when `/healthz` answers ok and `/v1/chains` lists the chain; reject with the Worker log tail on
 * a time-out or an early exit.
 */
export async function startLocalEvmRelay(options: LocalEvmRelayOptions): Promise<LocalEvmRelay> {
  const committed = readWranglerConfig();
  const pin = caliburPinOf(committed);
  const executor = lowerHex(privateKeyToAddress(options.relayerPrivateKey));
  const feeRecipient = options.gasMode === 'deduct' ? lowerHex(options.feeRecipient ?? executor) : null;
  const port = options.port ?? DEFAULT_PORT;
  const baseUrl = `http://127.0.0.1:${port}`;

  await installCalibur(options.rpcUrl, pin);
  // A server that already listens on the port would answer the readiness probe in place of this Worker.
  try {
    await freePort(port);
  } catch {
    throw new Error(`Port ${port} of 127.0.0.1 is in use: stop the server on it, or pass another port`);
  }

  const fixture = await startPriceFixture(options.prices);
  const tempDir = mkdtempSync(path.join(tmpdir(), 'miden-evm-relay-'));
  let child: ChildProcess | null = null;
  let log = '';
  const stop = stopperOf({ child: () => child, fixture, tempDir });

  try {
    const files = workerFiles({ committed, pin, options, priceFixtureUrl: fixture.url });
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
        env: {
          ...process.env,
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_LOG_PATH: path.join(tempDir, 'logs'),
          NO_COLOR: '1'
        }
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
    throw new Error(`${reason}\n--- wrangler dev log (tail) ---\n${log}`);
  }

  return {
    baseUrl,
    executor,
    calibur: pin,
    feeRecipient,
    setPrices: prices => fixture.setPrices(prices),
    stop
  };
}
