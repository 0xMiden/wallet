// Parse and check the Worker variables. The parse is strict: an unknown field, a bad value or a missing
// field throws ConfigError. Every address and hash leaves the parse in lower case.
//
// All chains use one Calibur pin and one fee recipient, at the top of RELAY_CONFIG. The Worker serves each chain that
// has an `RPC_URL_<chainId>` secret, and no other chain. The optional `chains` object holds only the values that are
// different on each chain: the price symbol of the native coin, the fee tokens (token addresses), and the allowed
// targets (contract addresses) or the allowed calls (call-rules.ts).
//
// The default call rules of each known chain are in default-call-rules.json, in the Worker source: Cloudflare refuses a
// variable of more than 5 KB, and the rules of all chains are more than 20 KB. A served chain that has no call rule
// and no target list relays no call (fail closed).
import { parseCallRules, type CallRule } from './call-rules';
import defaultCallRules from './default-call-rules.json';
import { notConfigured } from './errors';
import { isRecord } from './http';
import { ParseError, address, fail, shape, type Hex } from './parse';
import { relayerAddress } from './secrets';
import type { Env } from './types';

export type { Hex } from './parse';

/**
 * `sponsor`: the relayer pays the gas. `deduct`: each batch pays a fee to `feeRecipient`. The fee is the simulated gas
 * cost of the batch, priced in the fee token (fee.ts).
 */
export type GasMode = 'sponsor' | 'deduct';

/**
 * The price of a coin or a token against USD. `usd`: a USD stablecoin, priced at 1 USD. Any other value is a market
 * USD market symbol of the price sources (prices.ts), for example `ETHUSDT`: 5 to 20 characters of `A-Z0-9`
 * ending in `USDT` or `USDC`.
 */
export type PriceSymbol = string;

/** The symbol of a USD stablecoin. Its price is 1 USD, and the Worker asks no price source for it. */
export const USD_SYMBOL = 'usd';

/**
 * The price symbol of the native coin of each known chain, by chain id. A served chain of this table needs no
 * `nativePrice` in RELAY_CONFIG; a `nativePrice` of its `chains` entry replaces the value of the table. A testnet has
 * no market, so it takes the symbol of its mainnet coin. For a new chain, add a line here.
 */
export const DEFAULT_NATIVE_PRICES: ReadonlyMap<number, PriceSymbol> = new Map([
  [1, 'ETHUSDT'], // Ethereum
  [10, 'ETHUSDT'], // Optimism
  [137, 'POLUSDT'], // Polygon
  [4663, 'ETHUSDT'], // Robinhood
  [5042, USD_SYMBOL], // Arc: the native coin is USDC
  [8453, 'ETHUSDT'], // Base
  [42161, 'ETHUSDT'], // Arbitrum One
  [84532, 'ETHUSDT'], // Base Sepolia
  [421614, 'ETHUSDT'], // Arbitrum Sepolia
  [5042002, USD_SYMBOL], // Arc Testnet: the native coin is USDC
  [11155111, 'ETHUSDT'] // Sepolia
]);

/** The fee tokens of one chain: token address in lower case to its price symbol. */
function tokens(...entries: [Hex, PriceSymbol][]): ReadonlyMap<Hex, PriceSymbol> {
  return new Map(entries);
}

/**
 * The price symbol of each known ERC-20 that a batch can pay its fee in, by chain id and token address in lower case.
 * These are the tokens that the wallet can bridge from the chain (the `supportedEvmChains` of the wallet config
 * documents), so a deposit pays its fee in the token that it bridges, with no `feeTokens` in RELAY_CONFIG. A
 * `feeTokens` entry of RELAY_CONFIG adds a token, or replaces the symbol of a token of this table. A wrapped token
 * takes the symbol of the coin that it wraps. For a new token, add a line here.
 */
export const DEFAULT_FEE_TOKENS: ReadonlyMap<number, ReadonlyMap<Hex, PriceSymbol>> = new Map([
  [
    1, // Ethereum
    tokens(
      ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', USD_SYMBOL], // USDC
      ['0xdac17f958d2ee523a2206206994597c13d831ec7', USD_SYMBOL], // USDT
      ['0x6c3ea9036406852006290770bedfcaba0e23a0e8', USD_SYMBOL], // PYUSD
      ['0xe343167631d89b6ffc58b88d6b7fb0228795491d', USD_SYMBOL], // USDG
      ['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', 'BTCUSDT'], // WBTC
      ['0xd31a59c85ae9d8edefec411d448f90841571b89c', 'SOLUSDT'], // WSOL
      ['0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4', 'NEARUSDT'], // NEAR
      ['0x45804880de22913dafe09f4980848ece6ecbaf78', 'PAXGUSDT'], // PAXG
      ['0x418d75f65a02b3d53b2418fb8e1fe493759c7605', 'BNBUSDT'], // WBNB
      ['0x455e53cbb86018ac2b8092fdcd39d8444affc3f6', 'POLUSDT'] // POL
    )
  ],
  [137, tokens(['0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', USD_SYMBOL])], // Polygon: USDC
  [10, tokens(['0x0b2c639c533813f4aa9d7837caf62653d097ff85', USD_SYMBOL])], // OP Mainnet: USDC
  [4663, tokens(['0x5fc5360d0400a0fd4f2af552add042d716f1d168', USD_SYMBOL])], // Robinhood: USDG
  [5042, tokens(['0x3600000000000000000000000000000000000000', USD_SYMBOL])], // Arc: USDC
  [8453, tokens(['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', USD_SYMBOL])], // Base: USDC
  [42161, tokens(['0xaf88d065e77c8cc2239327c5edb3a432268e5831', USD_SYMBOL])], // Arbitrum One: USDC
  [84532, tokens(['0x036cbd53842c5426634e7929541ec2318f3dcf7e', USD_SYMBOL])], // Base Sepolia: USDC
  [421614, tokens(['0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d', USD_SYMBOL])], // Arbitrum Sepolia: USDC
  [5042002, tokens(['0x3600000000000000000000000000000000000000', USD_SYMBOL])], // Arc Testnet: USDC
  [
    11155111, // Sepolia
    tokens(
      ['0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', USD_SYMBOL], // USDC of Circle
      ['0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', USD_SYMBOL] // The test USDC of Epoch and Agglayer
    )
  ]
]);

/** The fee tokens of a served chain: the tokens of `DEFAULT_FEE_TOKENS`, then the tokens of its `chains` entry. */
function feeTokensOf(chainId: number, configured: ReadonlyMap<Hex, PriceSymbol> | undefined): Map<Hex, PriceSymbol> {
  const merged = new Map<Hex, PriceSymbol>(DEFAULT_FEE_TOKENS.get(chainId) ?? []);
  for (const [token, symbol] of configured ?? []) merged.set(token, symbol);
  return merged;
}

export interface CaliburConfig {
  address: Hex;
  /** The hash of the Calibur runtime code. */
  runtimeHash: Hex;
  domainName: string;
  domainVersion: string;
}

/** The config of one served chain. `calibur` and `feeRecipient` are the shared values of RELAY_CONFIG. */
export interface ChainConfig {
  chainId: number;
  calibur: CaliburConfig;
  feeRecipient: Hex | null;
  /**
   * The price symbol of the native coin: the `nativePrice` of the chain's entry, else the value of
   * `DEFAULT_NATIVE_PRICES`, else null. `deduct` mode needs it on each served chain.
   */
  nativePrice: PriceSymbol | null;
  /**
   * The ERC-20 tokens that the chain takes a fee in, keyed by token address in config order, with the price symbol of
   * each. The native coin is not in the map: in `deduct` mode it is always a fee token, and it needs no price.
   */
  feeTokens: ReadonlyMap<Hex, PriceSymbol>;
  /**
   * The addresses that a call of a batch can go to, in config order. Null when the chain's entry has no
   * `allowedTargets`: then the call rules apply.
   */
  allowedTargets: readonly Hex[] | null;
  /**
   * The call rules of the chain: each call of a batch must match one rule (call-rules.ts). They are the `allowedCalls`
   * of the chain's entry, else the rules of `DEFAULT_CALL_RULES`. Null only when the entry has `allowedTargets`: an
   * entry has `allowedTargets` or `allowedCalls`, never both. An empty list when the chain has none of the three: no
   * call matches, so the chain relays no call.
   */
  allowedCalls: readonly CallRule[] | null;
}

export interface RelayConfig {
  gasMode: GasMode;
  allowedOrigins: ReadonlySet<string>;
  /** The Calibur pin of every chain. */
  calibur: CaliburConfig;
  feeRecipient: Hex | null;
  /** The chains that the Worker serves: each chain with an `RPC_URL_<chainId>` secret, in chain id order. */
  chains: ReadonlyMap<number, ChainConfig>;
}

export class ConfigError extends Error {}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const CHAIN_ID = /^[1-9][0-9]*$/;
/** A USD market symbol of the price sources, for example `ETHUSDT`. */
const MARKET_SYMBOL = /^[A-Z0-9]{1,16}(?:USDT|USDC)$/;
/** The prefix of the secret that holds the RPC URL of a chain. */
const RPC_URL_PREFIX = 'RPC_URL_';

/** Run a parse and report its ParseError as ConfigError. */
function configured<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ParseError) throw new ConfigError(error.message);
    throw error;
  }
}

function hash(value: unknown, path: string): Hex {
  if (typeof value !== 'string' || !HASH.test(value)) fail(path, 'must be a 32-byte hex hash');
  return `0x${value.slice(2).toLowerCase()}`;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(path, 'must be a non-empty string');
  return value;
}

function parseCalibur(value: unknown, path: string): CaliburConfig {
  const fields = shape(value, path, ['address', 'runtimeHash', 'domainName', 'domainVersion']);
  return {
    address: address(fields.address, `${path}.address`),
    runtimeHash: hash(fields.runtimeHash, `${path}.runtimeHash`),
    domainName: text(fields.domainName, `${path}.domainName`),
    domainVersion: text(fields.domainVersion, `${path}.domainVersion`)
  };
}

/** A price symbol: `usd`, or 5 to 20 characters of `A-Z0-9` ending in `USDT` or `USDC`. */
function priceSymbol(value: unknown, path: string): PriceSymbol {
  if (value === USD_SYMBOL || (typeof value === 'string' && MARKET_SYMBOL.test(value))) return value;
  fail(path, 'must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9)');
}

/**
 * The `feeTokens` object: ERC-20 token address to its price symbol. Absent means no ERC-20 fee token. The zero address
 * is refused, because the native coin is always a fee token in `deduct` mode.
 */
function parseFeeTokens(value: unknown, path: string): Map<Hex, PriceSymbol> {
  const tokens = new Map<Hex, PriceSymbol>();
  if (value === undefined) return tokens;
  if (!isRecord(value)) fail(path, 'must be an object');
  for (const [key, entry] of Object.entries(value)) {
    const token = address(key, `${path}.${key}`);
    if (tokens.has(token)) fail(`${path}.${key}`, 'repeats a token address');
    tokens.set(token, priceSymbol(entry, `${path}.${key}`));
  }
  return tokens;
}

/** The `allowedTargets` list: absent means any target, else a non-empty list of distinct non-zero addresses. */
function parseTargets(value: unknown, path: string): Hex[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array');
  const targets: Hex[] = [];
  value.forEach((entry: unknown, index) => {
    const target = address(entry, `${path}.${index}`);
    if (targets.includes(target)) fail(`${path}.${index}`, 'repeats a target address');
    targets.push(target);
  });
  return targets;
}

/** The values of `RELAY_CONFIG.chains.<chainId>`: the values that are different on each chain. */
interface ChainEntry {
  nativePrice: PriceSymbol | null;
  feeTokens: Map<Hex, PriceSymbol>;
  allowedTargets: Hex[] | null;
  allowedCalls: CallRule[] | null;
}

/** A positive decimal chain id that is a safe integer, else null. */
function chainIdOf(key: string): number | null {
  const chainId = Number(key);
  return CHAIN_ID.test(key) && Number.isSafeInteger(chainId) ? chainId : null;
}

/** Parse default-call-rules.json: chain id to a non-empty list of call rules. */
function parseDefaultCallRules(value: Record<string, unknown>): Map<number, readonly CallRule[]> {
  const rules = new Map<number, readonly CallRule[]>();
  for (const [key, entry] of Object.entries(value)) {
    const path = `default-call-rules.json.${key}`;
    const chainId = chainIdOf(key);
    if (chainId === null) throw new ConfigError(`${path} must have a positive decimal chain id key.`);
    const parsed = configured(() => parseCallRules(entry, path));
    if (parsed === null) throw new ConfigError(`${path} must be a non-empty array.`);
    rules.set(chainId, parsed);
  }
  return rules;
}

/**
 * The call rules of each known chain, by chain id: the bridge-in calls to Miden of the wallet-config documents (testnet
 * and mainnet), and the calls that recover a locked Epoch deposit. The README section "Call rules" gives their source.
 * The rules relay only a bridge-in to Miden: a call of another feature (for example Hyperliquid funding) is not
 * allowed. An `allowedCalls` or `allowedTargets` entry of RELAY_CONFIG replaces the rules of its chain.
 */
export const DEFAULT_CALL_RULES: ReadonlyMap<number, readonly CallRule[]> = parseDefaultCallRules(defaultCallRules);

/**
 * The call rules of a served chain (`ChainConfig.allowedCalls`): the `allowedCalls` of its entry, else null when the
 * entry has `allowedTargets`, else the rules of `DEFAULT_CALL_RULES`, else an empty list (fail closed).
 */
function callRulesOf(chainId: number, entry: ChainEntry | undefined): readonly CallRule[] | null {
  if (entry?.allowedCalls) return entry.allowedCalls;
  if (entry?.allowedTargets) return null;
  return DEFAULT_CALL_RULES.get(chainId) ?? [];
}

function parseChainEntry(key: string, value: unknown): [number, ChainEntry] {
  const path = `RELAY_CONFIG.chains.${key}`;
  const chainId = chainIdOf(key);
  if (chainId === null) fail(path, 'must have a positive decimal chain id key');
  const fields = shape(value, path, [], ['nativePrice', 'feeTokens', 'allowedTargets', 'allowedCalls']);
  const allowedTargets = parseTargets(fields.allowedTargets, `${path}.allowedTargets`);
  const allowedCalls = parseCallRules(fields.allowedCalls, `${path}.allowedCalls`);
  // The call rules name their targets, so a second target list can only contradict them.
  if (allowedTargets !== null && allowedCalls !== null) {
    fail(`${path}.allowedCalls`, 'must not be set together with allowedTargets');
  }
  return [
    chainId,
    {
      nativePrice: fields.nativePrice === undefined ? null : priceSymbol(fields.nativePrice, `${path}.nativePrice`),
      feeTokens: parseFeeTokens(fields.feeTokens, `${path}.feeTokens`),
      allowedTargets,
      allowedCalls
    }
  ];
}

/** The optional `chains` object: chain id to its entry. Absent means no entry. */
function parseChainEntries(value: unknown): Map<number, ChainEntry> {
  const entries = new Map<number, ChainEntry>();
  if (value === undefined) return entries;
  if (!isRecord(value)) fail('RELAY_CONFIG.chains', 'must be an object');
  for (const [key, entry] of Object.entries(value)) {
    const [chainId, parsed] = parseChainEntry(key, entry);
    entries.set(chainId, parsed);
  }
  return entries;
}

/**
 * The chains that the Worker serves: the chain id of each `RPC_URL_<chainId>` key of the env, in ascending order. A
 * key with this prefix and another suffix is a config error. The message does not name the key or its value.
 */
export function servedChainIds(env: Env): number[] {
  const chainIds: number[] = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith(RPC_URL_PREFIX)) continue;
    const chainId = chainIdOf(key.slice(RPC_URL_PREFIX.length));
    if (chainId === null) throw new ConfigError('Each RPC_URL_ secret must end in a positive decimal chain id.');
    chainIds.push(chainId);
  }
  return chainIds.sort((left, right) => left - right);
}

export function parseGasMode(value: string | undefined): GasMode {
  switch (value) {
    case 'sponsor':
    case 'deduct':
      return value;
    default:
      throw new ConfigError('GAS_MODE must be sponsor or deduct.');
  }
}

/** The exact allowed origins. A wildcard is refused. */
export function parseOrigins(allowedOrigins: string | undefined): Set<string> {
  let values: unknown;
  try {
    values = JSON.parse(allowedOrigins ?? '[]');
  } catch {
    throw new ConfigError('ALLOWED_ORIGINS must be JSON.');
  }
  if (!Array.isArray(values)) throw new ConfigError('ALLOWED_ORIGINS must be a JSON array.');
  const origins = new Set<string>();
  values.forEach((value: unknown) => {
    if (typeof value !== 'string' || !value || value.includes('*')) {
      throw new ConfigError('ALLOWED_ORIGINS must hold exact origins.');
    }
    origins.add(value);
  });
  return origins;
}

/** The parsed `RELAY_CONFIG`: the shared values, and the config of each served chain. */
export interface ParsedRelayConfig {
  calibur: CaliburConfig;
  feeRecipient: Hex | null;
  chains: Map<number, ChainConfig>;
}

/**
 * Parse `RELAY_CONFIG` for the served chains `chainIds`. Each served chain gets the one Calibur pin and the one fee
 * recipient, and the native price, the fee tokens, the allowed targets and the allowed calls of its `chains` entry. A
 * served chain without an entry gets the native price of `DEFAULT_NATIVE_PRICES` (none for a chain that the table does
 * not have), the fee tokens of `DEFAULT_FEE_TOKENS`, no target list and the call rules of `DEFAULT_CALL_RULES` (none for
 * a chain that the table does not have: that chain relays no call). In `deduct` mode each served chain needs a native price:
 * a chain that is not in the table needs an entry with `nativePrice`. The parse checks an entry of a chain that is not
 * served, but does not keep it: that chain is not supported.
 *
 * `relayer` is the relayer address, or null when the relayer key is missing or not valid. In `deduct` mode a config
 * without `feeRecipient` pays the fee to the relayer. `sponsor` mode has no fee, so it keeps only a configured value.
 */
export function parseRelayConfig(
  relayConfig: string | undefined,
  gasMode: GasMode,
  chainIds: readonly number[],
  relayer: Hex | null = null
): ParsedRelayConfig {
  let value: unknown;
  try {
    value = JSON.parse(relayConfig ?? '');
  } catch {
    throw new ConfigError('RELAY_CONFIG must be JSON.');
  }
  return configured(() => {
    const fields = shape(value, 'RELAY_CONFIG', ['calibur'], ['feeRecipient', 'chains']);
    const calibur = parseCalibur(fields.calibur, 'RELAY_CONFIG.calibur');
    const configuredRecipient =
      fields.feeRecipient === undefined ? null : address(fields.feeRecipient, 'RELAY_CONFIG.feeRecipient');
    const feeRecipient = gasMode === 'deduct' ? (configuredRecipient ?? relayer) : configuredRecipient;
    const entries = parseChainEntries(fields.chains);
    // Only without a valid relayer key: the Worker then relays nothing in any case.
    if (gasMode === 'deduct' && feeRecipient === null) {
      fail('RELAY_CONFIG.feeRecipient', 'is required when GAS_MODE is deduct');
    }
    const chains = new Map<number, ChainConfig>();
    for (const chainId of chainIds) {
      const entry = entries.get(chainId);
      const nativePrice = entry?.nativePrice ?? DEFAULT_NATIVE_PRICES.get(chainId) ?? null;
      if (gasMode === 'deduct' && nativePrice === null) {
        fail(`RELAY_CONFIG.chains.${chainId}.nativePrice`, 'is required when GAS_MODE is deduct');
      }
      chains.set(chainId, {
        chainId,
        calibur,
        feeRecipient,
        nativePrice,
        feeTokens: feeTokensOf(chainId, entry?.feeTokens),
        allowedTargets: entry?.allowedTargets ?? null,
        allowedCalls: callRulesOf(chainId, entry)
      });
    }
    return { calibur, feeRecipient, chains };
  });
}

/** Parse every variable of the Worker. Throw ConfigError on the first bad value. */
export function parseConfig(env: Env): RelayConfig {
  return parseConfigFor(env, parseGasMode(env.GAS_MODE));
}

/**
 * Parse every variable of the Worker but GAS_MODE, with the rules of `gasMode`. The gas mode that an operator sets
 * from the dashboard (gas-mode.ts) uses it, so the rules of a mode are in `parseRelayConfig` only.
 */
export function parseConfigFor(env: Env, gasMode: GasMode): RelayConfig {
  const allowedOrigins = parseOrigins(env.ALLOWED_ORIGINS);
  const relayer = relayerAddress(env);
  return { gasMode, allowedOrigins, ...parseRelayConfig(env.RELAY_CONFIG, gasMode, servedChainIds(env), relayer) };
}

/** The Access settings of the operator dashboard (`/admin`). */
export interface AdminAccessConfig {
  /** The Access team domain: the `iss` of each token, and the origin of the signing keys. No trailing slash. */
  teamDomain: string;
  /** The Application Audience (AUD) tag. Each token must name it in `aud`. */
  audience: string;
  /** The email domain of the operators, lower case, without `@`. */
  emailDomain: string;
}

/**
 * The kind of a team domain. `cloudflare`: `https://<label>.cloudflareaccess.com`. `local`: the local Access emulator
 * (dev/access-emulator.mjs) at `http://127.0.0.1:<port>` or `http://localhost:<port>`. The release check accepts only
 * `cloudflare`.
 */
export type TeamDomainKind = 'cloudflare' | 'local';

/** One DNS label in lower case. */
const TEAM_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CLOUDFLARE_ACCESS_SUFFIX = '.cloudflareaccess.com';
/** An AUD tag. Cloudflare gives 64 hex characters; the local emulator gives `local-dev`. */
const ACCESS_AUD = /^[A-Za-z0-9_-]{1,128}$/;
/** A lower-case DNS name with at least two labels, for example `miden.team`. */
const EMAIL_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * The kind of a team domain, or null when it is not valid. The value must be an exact origin: no path, no trailing
 * slash, no credentials, no default port and lower case. A team domain that is not exact would never equal the `iss`
 * of a token.
 */
export function teamDomainKind(value: string): TeamDomainKind | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== value) return null;
  switch (url.protocol) {
    case 'https:': {
      if (url.port !== '' || !url.hostname.endsWith(CLOUDFLARE_ACCESS_SUFFIX)) return null;
      const label = url.hostname.slice(0, -CLOUDFLARE_ACCESS_SUFFIX.length);
      return TEAM_LABEL.test(label) ? 'cloudflare' : null;
    }
    case 'http:':
      switch (url.hostname) {
        case '127.0.0.1':
        case 'localhost':
          return url.port === '' ? null : 'local';
        default:
          return null;
      }
    default:
      return null;
  }
}

/** True for a lower-case domain with at least two labels and no `@`, for example `miden.team`. */
export function isEmailDomain(value: string): boolean {
  return EMAIL_DOMAIN.test(value);
}

/** True for a variable that holds a value. An empty string counts as not set. */
function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

/**
 * The Access settings of the dashboard. Null when none of the three variables is set: the dashboard is off. Throws
 * ConfigError when only some of them are set, or when a value is not valid. The message names the variable, and the
 * values are not secret.
 */
export function parseAdminAccess(env: Env): AdminAccessConfig | null {
  const { ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD: audience, ADMIN_EMAIL_DOMAIN: emailDomain } = env;
  if (!isSet(teamDomain) && !isSet(audience) && !isSet(emailDomain)) return null;
  if (!isSet(teamDomain) || !isSet(audience) || !isSet(emailDomain)) {
    throw new ConfigError('ACCESS_TEAM_DOMAIN, ACCESS_AUD and ADMIN_EMAIL_DOMAIN must be all set or all empty.');
  }
  if (teamDomainKind(teamDomain) === null) {
    throw new ConfigError('ACCESS_TEAM_DOMAIN must be https://<team>.cloudflareaccess.com with no path.');
  }
  if (!ACCESS_AUD.test(audience)) throw new ConfigError('ACCESS_AUD must be the AUD tag of the Access application.');
  if (!isEmailDomain(emailDomain)) {
    throw new ConfigError('ADMIN_EMAIL_DOMAIN must be a lower-case domain such as miden.team, without @.');
  }
  return { teamDomain, audience, emailDomain };
}

/** The `access` provider of the dashboard: the Cloudflare Access token of each request. */
export interface AdminAccessAuth extends AdminAccessConfig {
  provider: 'access';
}

/** The OpenID Connect endpoints of the `google` provider. */
export interface GoogleOidcEndpoints {
  /** The authorization endpoint: the browser goes there to sign in. */
  authorize: string;
  /** The token endpoint: the Worker sends the code there. */
  token: string;
  /** The signing keys (a JWKS) of the ID token. */
  certs: string;
  /** The values of `iss` that an ID token can have. */
  issuers: readonly string[];
}

/** The endpoints of Google. */
export const GOOGLE_OIDC: GoogleOidcEndpoints = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  certs: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['https://accounts.google.com', 'accounts.google.com']
};

/** The path of the redirect URI under ADMIN_ORIGIN. */
export const GOOGLE_CALLBACK_PATH = '/admin/auth/callback';

/**
 * The `google` provider of the dashboard: the operators sign in with a Google account of one Google Workspace domain.
 * The Worker does the OAuth 2.0 authorization code flow (with PKCE, `state` and `nonce`), then sets its own signed
 * session cookie (src/admin/session.ts).
 */
export interface AdminGoogleAuth {
  provider: 'google';
  /** GOOGLE_CLIENT_ID: `<id>.apps.googleusercontent.com`. */
  clientId: string;
  /** GOOGLE_CLIENT_SECRET. A secret: never log it. */
  clientSecret: string;
  /** The 32 bytes of ADMIN_SESSION_SECRET: the HMAC key of the cookies. A secret: never log it. */
  sessionSecret: Uint8Array;
  /** ADMIN_EMAIL_DOMAIN: the Workspace domain, lower case, without `@`. */
  emailDomain: string;
  /** ADMIN_ORIGIN: the one origin of the dashboard. An `/admin` request on another origin answers `404`. */
  origin: string;
  /** `<origin>/admin/auth/callback`. The Worker never builds it from the request. */
  redirectUri: string;
  /**
   * True when `origin` is a loopback `http:` origin (local development). Then the cookies have no `__Host-` prefix and
   * no `Secure` attribute, so a browser on `http://127.0.0.1` keeps them.
   */
  loopback: boolean;
  /** The endpoints of Google, or of the local stand-in of GOOGLE_OIDC_BASE (dev/google-emulator.mjs). */
  oidc: GoogleOidcEndpoints;
}

/** The provider of the dashboard sign-in. */
export type AdminAuthConfig = AdminAccessAuth | AdminGoogleAuth;

/**
 * The kind of an ADMIN_ORIGIN. `https`: a deployed origin. `local`: `http://127.0.0.1:<port>` or
 * `http://localhost:<port>`, for local development only.
 */
export type AdminOriginKind = 'https' | 'local';

/** `<id>.apps.googleusercontent.com`, the form of a Google OAuth client id. */
const GOOGLE_CLIENT_ID = /^[a-z0-9][a-z0-9-]{0,127}\.apps\.googleusercontent\.com$/;
/** Printable ASCII with no space, as a Google client secret (`GOCSPX-...`). */
const CLIENT_SECRET = /^[\x21-\x7e]{1,256}$/;
/** 32 bytes of hex. */
const SESSION_SECRET = /^[0-9a-fA-F]{64}$/;

/** The URL of an exact origin (no path, no trailing slash, no credentials, lower case), else null. */
function exactOrigin(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.origin === value ? url : null;
}

/** True for `http://127.0.0.1:<port>` or `http://localhost:<port>`. */
function isLoopbackHttp(url: URL): boolean {
  if (url.protocol !== 'http:' || url.port === '') return false;
  switch (url.hostname) {
    case '127.0.0.1':
    case 'localhost':
      return true;
    default:
      return false;
  }
}

/**
 * The kind of an ADMIN_ORIGIN, or null when it is not valid. The value must be an exact origin: `https://<host>`, or a
 * loopback `http:` origin with a port for local development.
 */
export function adminOriginKind(value: string): AdminOriginKind | null {
  const url = exactOrigin(value);
  if (url === null) return null;
  switch (url.protocol) {
    case 'https:':
      return 'https';
    case 'http:':
      return isLoopbackHttp(url) ? 'local' : null;
    default:
      return null;
  }
}

/** True for a Google OAuth client id, `<id>.apps.googleusercontent.com`. */
export function isGoogleClientId(value: string): boolean {
  return GOOGLE_CLIENT_ID.test(value);
}

/** True for a session secret: 64 hex characters (32 bytes). */
export function isSessionSecret(value: string): boolean {
  return SESSION_SECRET.test(value);
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** The endpoints of a GOOGLE_OIDC_BASE, or of Google when it is not set. */
function oidcEndpointsOf(base: string | undefined, originKind: AdminOriginKind): GoogleOidcEndpoints {
  if (!isSet(base)) return GOOGLE_OIDC;
  const url = exactOrigin(base);
  if (url === null || !isLoopbackHttp(url)) {
    throw new ConfigError('GOOGLE_OIDC_BASE must be http://127.0.0.1:<port> or http://localhost:<port> with no path.');
  }
  if (originKind !== 'local') {
    throw new ConfigError('GOOGLE_OIDC_BASE is allowed only when ADMIN_ORIGIN is a loopback http origin.');
  }
  return { authorize: `${base}/authorize`, token: `${base}/token`, certs: `${base}/certs`, issuers: [base] };
}

/** The Google endpoints of the low-gas alerts (src/alerts/): the token refresh, the Gmail send and the revocation. */
export interface GoogleApiEndpoints {
  token: string;
  gmailSend: string;
  revoke: string;
}

/** The endpoints of Google for the alerts. */
export const GOOGLE_API: GoogleApiEndpoints = {
  token: 'https://oauth2.googleapis.com/token',
  gmailSend: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  revoke: 'https://oauth2.googleapis.com/revoke'
};

/**
 * The endpoints of the alerts for the sign-in settings. With the endpoints of Google, the endpoints of Google. With a
 * GOOGLE_OIDC_BASE, the same paths on that local stand-in. A token goes to the local stand-in only when the dashboard
 * origin is a loopback origin AND the stand-in is a loopback `http:` origin: `oidcEndpointsOf` refuses each other set,
 * and this function checks both facts again. Each other value throws ConfigError, so no token goes to another host.
 */
export function googleApiEndpoints(auth: AdminGoogleAuth): GoogleApiEndpoints {
  if (auth.oidc.token === GOOGLE_OIDC.token) return GOOGLE_API;
  let url: URL;
  try {
    url = new URL(auth.oidc.token);
  } catch {
    throw new ConfigError('GOOGLE_OIDC_BASE must be http://127.0.0.1:<port> or http://localhost:<port> with no path.');
  }
  if (!auth.loopback || !isLoopbackHttp(url) || url.pathname !== '/token' || url.search !== '') {
    throw new ConfigError('GOOGLE_OIDC_BASE is allowed only when ADMIN_ORIGIN is a loopback http origin.');
  }
  const base = url.origin;
  return {
    token: `${base}/token`,
    gmailSend: `${base}/gmail/v1/users/me/messages/send`,
    revoke: `${base}/revoke`
  };
}

const ACCESS_NAMES = ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD'] as const;
const GOOGLE_NAMES = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'ADMIN_SESSION_SECRET',
  'ADMIN_ORIGIN',
  'GOOGLE_OIDC_BASE'
] as const;

function parseGoogleAuth(env: Env): AdminGoogleAuth {
  const {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    ADMIN_SESSION_SECRET: sessionSecret,
    ADMIN_ORIGIN: origin,
    ADMIN_EMAIL_DOMAIN: emailDomain
  } = env;
  if (!isSet(clientId) || !isSet(clientSecret) || !isSet(sessionSecret) || !isSet(origin) || !isSet(emailDomain)) {
    throw new ConfigError(
      'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ADMIN_SESSION_SECRET, ADMIN_ORIGIN and ADMIN_EMAIL_DOMAIN must be all ' +
        'set for the google dashboard provider.'
    );
  }
  if (!isGoogleClientId(clientId)) {
    throw new ConfigError('GOOGLE_CLIENT_ID must be <id>.apps.googleusercontent.com.');
  }
  if (!CLIENT_SECRET.test(clientSecret)) {
    throw new ConfigError('GOOGLE_CLIENT_SECRET must be printable ASCII with no space, at most 256 characters.');
  }
  if (!isSessionSecret(sessionSecret)) {
    throw new ConfigError('ADMIN_SESSION_SECRET must be 64 hex characters (32 random bytes).');
  }
  if (!isEmailDomain(emailDomain)) {
    throw new ConfigError('ADMIN_EMAIL_DOMAIN must be a lower-case domain such as miden.team, without @.');
  }
  const originKind = adminOriginKind(origin);
  if (originKind === null) {
    throw new ConfigError(
      'ADMIN_ORIGIN must be https://<host> with no path, or http://127.0.0.1:<port> for local development.'
    );
  }
  return {
    provider: 'google',
    clientId,
    clientSecret,
    sessionSecret: hexToBytes(sessionSecret),
    emailDomain,
    origin,
    redirectUri: `${origin}${GOOGLE_CALLBACK_PATH}`,
    loopback: originKind === 'local',
    oidc: oidcEndpointsOf(env.GOOGLE_OIDC_BASE, originKind)
  };
}

/**
 * The sign-in provider of the dashboard. Null when none of the provider variables is set: the dashboard is off. The
 * `access` provider has ACCESS_TEAM_DOMAIN and ACCESS_AUD; the `google` provider has GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_SECRET, ADMIN_SESSION_SECRET, ADMIN_ORIGIN and the optional GOOGLE_OIDC_BASE. ADMIN_EMAIL_DOMAIN belongs
 * to both. Throws ConfigError for a partial set, a value that is not valid, or variables of both providers. The message
 * names the variable, never a value.
 */
export function parseAdminAuth(env: Env): AdminAuthConfig | null {
  const access = ACCESS_NAMES.some(name => isSet(env[name]));
  const google = GOOGLE_NAMES.some(name => isSet(env[name]));
  switch (true) {
    case access && google:
      throw new ConfigError(
        'Set the variables of one dashboard provider only: ACCESS_TEAM_DOMAIN and ACCESS_AUD, or the GOOGLE_ ' +
          'variables with ADMIN_SESSION_SECRET and ADMIN_ORIGIN.'
      );
    case access: {
      const parsed = parseAdminAccess(env);
      // Not null: an ACCESS_ variable is set.
      if (parsed === null) throw new ConfigError('ACCESS_TEAM_DOMAIN and ACCESS_AUD must be set.');
      return { provider: 'access', ...parsed };
    }
    case google:
      return parseGoogleAuth(env);
    case isSet(env.ADMIN_EMAIL_DOMAIN):
      throw new ConfigError(
        'ADMIN_EMAIL_DOMAIN is set without a dashboard provider: set ACCESS_TEAM_DOMAIN and ACCESS_AUD, or the ' +
          'GOOGLE_ variables.'
      );
    default:
      return null;
  }
}

/**
 * The config of a route, in the gas mode of GAS_MODE. A variable that does not parse gives
 * `503 service_unavailable`. A public route that depends on the gas mode uses `configInEffect` (gas-mode.ts).
 */
export function routeConfig(env: Env): RelayConfig {
  try {
    return parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) throw notConfigured();
    throw error;
  }
}
