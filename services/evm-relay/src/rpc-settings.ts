// The JSON-RPC endpoints at run time. The deploy value of a chain's endpoint is the secret `RPC_URL_<chainId>`, and a
// chain is served exactly when the env holds that key (`servedChainIds` in config.ts). An operator can set an endpoint
// from the dashboard (src/admin/routes/rpc.ts) in place of the secret, or for a chain with no secret, which makes the
// Worker serve that chain. The settings instance stores the dashboard endpoints (gas-mode.ts), with the gas mode.
//
// "The env in effect" (`envInEffect`) is the deploy env with the `RPC_URL_<chainId>` values of the dashboard on top, as
// a plain object with own keys. Each request makes it once, at its start, and every reader of an RPC URL or of the
// served chains (`rpcUrlOf`, `servedChainIds`, the config parse) then reads it as before. The Sender of a chain makes it
// for each chain call (`SenderEndpoints`). /healthz reads the deploy env only.
//
// A URL is write-only: it usually holds an API key. No answer, log line, error message or change log entry holds a
// URL, a path or a query. The page and the change log get only the host name (`rpcHostOf`).
import { MAX_RPC_URL_LENGTH, RPC_CHECK_TIMEOUT_MS, type RpcChange, type RpcView } from './admin/contract';
import { ApiError, invalidRequest } from './errors';
import { isRecord } from './http';
import type { Env } from './types';

/** The dashboard endpoint of one chain, as the settings instance stores it. */
export interface RpcSetting {
  chainId: number;
  /** Null: an operator removed the endpoint. The row stays for its change. */
  url: string | null;
  change: RpcChange;
}

/** The text of a removed endpoint, or of a chain with no endpoint, in the change log. */
export const NOT_SERVED = 'not served';
/** The prefix of the key of a chain's endpoint in the env. */
const RPC_URL_PREFIX = 'RPC_URL_';
/** The most bytes of an `eth_chainId` answer that the check reads. */
const MAX_CHECK_BODY = 16 * 1024;

/** The env in effect: a copy of the deploy env with the endpoint of each dashboard setting that has one. */
export function envInEffect(env: Env, rpc: readonly RpcSetting[]): Env {
  const effective: Env = { ...env };
  for (const setting of rpc) {
    if (setting.url !== null) Reflect.set(effective, `${RPC_URL_PREFIX}${setting.chainId}`, setting.url);
  }
  return effective;
}

/** The value of the secret `RPC_URL_<chainId>` of the deploy env, or null when the env has no such text. */
export function deployRpcUrl(env: Env, chainId: number): string | null {
  const value: unknown = Reflect.get(env, `${RPC_URL_PREFIX}${chainId}`);
  return typeof value === 'string' ? value : null;
}

/** The host name of an endpoint, lower case. `unknown` when the value is not a URL. Never a path or a query. */
export function rpcHostOf(url: string): string {
  try {
    return new URL(url).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The endpoint in effect of a chain for the page: the dashboard endpoint when one is set, else the secret. Null when
 * the chain has neither: it is not served.
 */
export function rpcViewOf(deployEnv: Env, rpc: readonly RpcSetting[], chainId: number): RpcView | null {
  const setting = rpc.find(entry => entry.chainId === chainId);
  const deploy = deployRpcUrl(deployEnv, chainId);
  const change = setting?.change ?? null;
  if (setting !== undefined && setting.url !== null) {
    return { host: rpcHostOf(setting.url), source: 'dashboard', hasDeploy: deploy !== null, change };
  }
  if (deploy === null) return null;
  return { host: rpcHostOf(deploy), source: 'deploy', hasDeploy: true, change };
}

/** The host of the endpoint in effect, or NOT_SERVED. The change log uses it. */
export function rpcHostText(deployEnv: Env, rpc: readonly RpcSetting[], chainId: number): string {
  return rpcViewOf(deployEnv, rpc, chainId)?.host ?? NOT_SERVED;
}

/** One DNS label: lower case letters, digits and hyphens, no hyphen at an end. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A host that is all digits and dots: the URL parser gives an IPv4 address in this form. */
const IPV4 = /^[0-9.]+$/;
/** The host names that resolve to the local machine or to a private network only. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal'];

function badUrl(rule: string): ApiError {
  return invalidRequest(`url ${rule}.`);
}

/**
 * Check a new endpoint URL. Return it as the request gave it. Every refusal is `400 invalid_request` with a message
 * that names the rule, never the value. The rules: `https:` only, at most MAX_RPC_URL_LENGTH characters, no user name
 * and no password, no fragment, and a host that is a DNS name with at least one dot: not an IP address (v4 or v6), not
 * `localhost`, and not a `.localhost`, `.local` or `.internal` name.
 */
export function checkRpcUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw badUrl('must be null or a non-empty string');
  if (value.length > MAX_RPC_URL_LENGTH) throw badUrl(`must be at most ${MAX_RPC_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badUrl('must be a valid URL');
  }
  if (url.protocol !== 'https:') throw badUrl('must be an https: URL');
  if (url.username !== '' || url.password !== '') throw badUrl('must not have a user name or a password');
  if (value.includes('#')) throw badUrl('must not have a fragment');
  const host = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
  if (host.startsWith('[') || IPV4.test(host)) throw badUrl('must have a host name, not an IP address');
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every(label => DNS_LABEL.test(label))) {
    throw badUrl('must have a DNS host name with a dot');
  }
  if (host === 'localhost' || LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    throw badUrl('must not have a local host name');
  }
  return value;
}

export type CheckFetcher = (url: string, init: RequestInit) => Promise<Response>;

const defaultCheckFetcher: CheckFetcher = (url, init) => fetch(url, init);

const endpointSilent = (): ApiError => new ApiError(502, 'rpc_unavailable', 'The endpoint did not answer.');

/** The text of a body, or null when it is longer than MAX_CHECK_BODY bytes. */
async function limitedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('Content-Length') ?? '0');
  if (declared > MAX_CHECK_BODY) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength > MAX_CHECK_BODY ? null : new TextDecoder().decode(bytes);
}

/** The chain id of an `eth_chainId` answer, or null when the answer is not one. */
function chainIdOfAnswer(text: string): bigint | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const { result } = payload;
  if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(result)) return null;
  return BigInt(result);
}

/**
 * Send `eth_chainId` to the endpoint, with RPC_CHECK_TIMEOUT_MS and no redirect. It must answer exactly `chainId`.
 * No answer, an HTTP error, a redirect, a body that is not an `eth_chainId` answer or a timeout is
 * `502 rpc_unavailable`; another chain id is `400 invalid_request`. No error holds the URL or the node's text.
 */
export async function checkRpcChainId(
  url: string,
  chainId: number,
  fetcher: CheckFetcher = defaultCheckFetcher,
  timeoutMs: number = RPC_CHECK_TIMEOUT_MS
): Promise<void> {
  let text: string | null;
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    // A redirect answers 3xx here: `manual` does not follow it, and `ok` is false.
    if (!response.ok) throw endpointSilent();
    text = await limitedText(response);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw endpointSilent();
  }
  const answered = text === null ? null : chainIdOfAnswer(text);
  if (answered === null) throw endpointSilent();
  if (answered !== BigInt(chainId)) {
    throw invalidRequest(`The endpoint answers for chain ${answered.toString()}, not ${chainId}.`);
  }
}

/**
 * The endpoints of the Sender of a chain (sender-object.ts): the env in effect, from a read of the settings instance
 * that each Sender instance keeps for `maxAgeMs`. When a read fails, the last value applies, also an expired one. With
 * no value the call fails: the Sender never uses the secret in place of a dashboard endpoint, so the tick fails and the
 * alarm runs again later.
 */
export class SenderEndpoints {
  private known: { rpc: readonly RpcSetting[]; storedAt: number } | null = null;

  constructor(
    private readonly deployEnv: Env,
    private readonly read: () => Promise<readonly RpcSetting[]>,
    private readonly now: () => number,
    private readonly maxAgeMs: number
  ) {}

  async env(): Promise<Env> {
    const known = this.known;
    if (known !== null && this.now() - known.storedAt < this.maxAgeMs) return envInEffect(this.deployEnv, known.rpc);
    let rpc: readonly RpcSetting[];
    try {
      rpc = await this.read();
    } catch {
      if (this.known === null) {
        // A fixed text only.
        console.error('evm-relay: the Sender could not read the RPC settings.');
        throw new Error('The RPC settings are not available.');
      }
      console.warn('evm-relay: the Sender could not read the RPC settings; the last known value applies.');
      return envInEffect(this.deployEnv, this.known.rpc);
    }
    this.known = { rpc, storedAt: this.now() };
    return envInEffect(this.deployEnv, rpc);
  }
}
