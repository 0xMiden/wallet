// Release check and release config of the evm-relay Worker. The deploy workflow runs it before `wrangler deploy`.
// It checks the release values, then it writes two files to RUNNER_TEMP: a release copy of wrangler.jsonc with the
// real variables, and the secrets file for `wrangler deploy --secrets-file`. The committed wrangler.jsonc does not
// change. A message names the setting that fails, and never the value of a secret.
//
// The Worker's own config parse (src/config.ts) and key check (src/secrets.ts) run on the values too: esbuild bundles
// them in memory and the script imports the bundle. So the deploy refuses a config that the live Worker would refuse.
//
// The operator dashboard (`/admin`) is optional: the four ADMIN_SETTINGS, all set or all empty. With none, the release
// copy has no static assets and no route, as before. With all four, it gets the three Access variables, the assets of
// the page and a custom domain route, and it keeps the workers.dev URL for the wallet.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateEndpoint, validateOrigins } from './check-deployment.mjs';

const SERVICE = dirname(fileURLToPath(import.meta.url));
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const CHAIN_ID = /^[1-9][0-9]{0,15}$/;
/** The most bytes of one Worker variable that Cloudflare takes (5 KB). */
export const MAX_VARIABLE_BYTES = 5 * 1024;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The workflow settings, by environment name. The step sets each one from a secret or a variable. */
export const REQUIRED_SETTINGS = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'EVM_RELAY_RELAYER_PRIVATE_KEY',
  'EVM_RELAY_RPC_URLS',
  'EVM_RELAY_ALLOWED_ORIGINS',
  'EVM_RELAY_GAS_MODE',
  'EVM_RELAY_CONFIG',
  'EVM_RELAY_URL',
  'DEPLOYMENT_REVISION'
];

/**
 * The optional settings of the operator dashboard (`/admin`): all four or none. With none, the dashboard is off and the
 * release is as before. With all four, the release copy gets the three Worker variables and a custom domain route.
 */
export const ADMIN_SETTINGS = [
  'EVM_RELAY_ACCESS_TEAM_DOMAIN',
  'EVM_RELAY_ACCESS_AUD',
  'EVM_RELAY_ADMIN_EMAIL_DOMAIN',
  'EVM_RELAY_ADMIN_HOSTNAME'
];
/** The Application Audience tag of an Access application: 64 hex characters. */
const ACCESS_AUD = /^[0-9a-f]{64}$/;
/** A bare lower-case hostname with at least two labels: no scheme, port, path or wildcard. */
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Bundle the Worker's config parse and key check, and import them. */
export async function loadWorkerChecks() {
  const { build } = await import('esbuild');
  const result = await build({
    stdin: {
      contents:
        "export { isEmailDomain, parseAdminAccess, parseConfig, teamDomainKind } from './src/config.ts';\n" +
        "export { relayerAddress } from './src/secrets.ts';\n",
      resolveDir: SERVICE,
      sourcefile: 'release-checks.ts',
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent'
  });
  const [output] = result.outputFiles;
  return import(`data:text/javascript;base64,${Buffer.from(output.text).toString('base64')}`);
}

function parseVariable(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} must be JSON`);
  }
}

export function checkGasMode(value) {
  switch (value) {
    case 'sponsor':
    case 'deduct':
      return value;
    default:
      throw new Error('EVM_RELAY_GAS_MODE must be sponsor or deduct');
  }
}

/**
 * The keys of the optional `chains` object of RELAY_CONFIG: the chains that have a native price, fee tokens or allowed
 * targets. It can be empty. The Worker's parse checks each key and value, also the deduct rules (a `nativePrice` on
 * each served chain that the Worker's default table does not have, and no old `fees` table).
 */
export function configChainIds(relayConfig) {
  const value = parseVariable(relayConfig, 'EVM_RELAY_CONFIG');
  if (!record(value)) throw new Error('EVM_RELAY_CONFIG must be a JSON object');
  return record(value.chains) ? Object.keys(value.chains) : [];
}

/** True for an `https:` URL with a host. */
function isHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * The `RPC_URL_<chainId>` secrets from the JSON object `{ "<chainId>": "<url>" }`. Its chains are the chains that the
 * Worker serves, so it must name at least one chain, and each URL must be https. A message names a chain id at most,
 * never a URL or a key that is not a chain id. Returns the secrets and the chain ids in the order of the object.
 */
export function rpcSecrets(rpcUrls) {
  let value;
  try {
    value = JSON.parse(rpcUrls);
  } catch {
    // The parse error quotes the input, so it must not leave this function.
    throw new Error('EVM_RELAY_RPC_URLS must be a JSON object of chain id to URL');
  }
  if (!record(value)) throw new Error('EVM_RELAY_RPC_URLS must be a JSON object of chain id to URL');
  const chainIds = Object.keys(value);
  if (!chainIds.length) throw new Error('EVM_RELAY_RPC_URLS must name at least one chain');
  const secrets = {};
  for (const chainId of chainIds) {
    if (!CHAIN_ID.test(chainId)) throw new Error('EVM_RELAY_RPC_URLS has a key that is not a decimal chain id');
    if (!isHttpsUrl(value[chainId])) throw new Error(`EVM_RELAY_RPC_URLS must give an https URL for chain ${chainId}`);
    secrets[`RPC_URL_${chainId}`] = value[chainId];
  }
  return { secrets, chainIds };
}

/**
 * Check the dashboard settings. Returns null when none is set (the dashboard is off), else the three Worker variables
 * and the hostname of the custom domain. A partial set and a bad value fail with the name of the setting. `endpoint`
 * is the checked EVM_RELAY_URL: the dashboard must not take the hostname of the public API, because Access would then
 * stop the wallet.
 */
export function adminRelease(env, worker, endpoint) {
  const missing = ADMIN_SETTINGS.filter(key => !env[key]);
  if (missing.length === ADMIN_SETTINGS.length) return null;
  if (missing.length > 0) {
    throw new Error(`The dashboard settings must be all set or all empty. Missing: ${missing.join(', ')}`);
  }
  const teamDomain = env.EVM_RELAY_ACCESS_TEAM_DOMAIN;
  if (worker.teamDomainKind(teamDomain) !== 'cloudflare') {
    throw new Error('EVM_RELAY_ACCESS_TEAM_DOMAIN must be https://<team>.cloudflareaccess.com with no path');
  }
  if (!ACCESS_AUD.test(env.EVM_RELAY_ACCESS_AUD)) {
    throw new Error('EVM_RELAY_ACCESS_AUD must be the Application Audience tag: 64 lower-case hex characters');
  }
  if (!worker.isEmailDomain(env.EVM_RELAY_ADMIN_EMAIL_DOMAIN)) {
    throw new Error('EVM_RELAY_ADMIN_EMAIL_DOMAIN must be a lower-case domain such as miden.team, without @');
  }
  const hostname = env.EVM_RELAY_ADMIN_HOSTNAME;
  if (!HOSTNAME.test(hostname) || hostname.endsWith('.workers.dev') || hostname.endsWith('.cloudflareaccess.com')) {
    throw new Error('EVM_RELAY_ADMIN_HOSTNAME must be a bare lower-case hostname of a zone of the account');
  }
  if (hostname === new URL(endpoint).hostname) {
    throw new Error('EVM_RELAY_ADMIN_HOSTNAME must not be the hostname of EVM_RELAY_URL');
  }
  const vars = {
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_AUD: env.EVM_RELAY_ACCESS_AUD,
    ADMIN_EMAIL_DOMAIN: env.EVM_RELAY_ADMIN_EMAIL_DOMAIN
  };
  try {
    // The Worker's own parse: the deploy refuses a dashboard config that the live Worker would answer with 503.
    worker.parseAdminAccess(vars);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`The Worker refuses the dashboard config: ${reason}`);
  }
  return { vars, hostname };
}

/**
 * Check every release value. `worker` is the result of loadWorkerChecks. Returns the Worker variables, the Worker
 * secrets, the relayer address (public), the served chains and the dashboard hostname (null while it is off).
 */
export function validateRelease(env, worker) {
  for (const key of REQUIRED_SETTINGS) {
    if (!env[key]) throw new Error(`Missing production setting: ${key}`);
  }
  const gasMode = checkGasMode(env.EVM_RELAY_GAS_MODE);
  if (!PRIVATE_KEY.test(env.EVM_RELAY_RELAYER_PRIVATE_KEY)) {
    throw new Error('EVM_RELAY_RELAYER_PRIVATE_KEY must be 0x and 64 hex characters');
  }
  try {
    validateOrigins(parseVariable(env.EVM_RELAY_ALLOWED_ORIGINS, 'EVM_RELAY_ALLOWED_ORIGINS'));
  } catch {
    throw new Error('EVM_RELAY_ALLOWED_ORIGINS must be a nonempty JSON array of exact wallet origins');
  }
  try {
    validateEndpoint(env.EVM_RELAY_URL);
  } catch {
    throw new Error('EVM_RELAY_URL must be an https URL with no credentials, query, fragment or trailing slash');
  }
  if (!REVISION.test(env.DEPLOYMENT_REVISION)) throw new Error('DEPLOYMENT_REVISION must be a full commit SHA');
  // The chains of the RPC URLs are the chains that the Worker serves.
  const rpc = rpcSecrets(env.EVM_RELAY_RPC_URLS);
  const entryChainIds = configChainIds(env.EVM_RELAY_CONFIG);

  const vars = {
    ALLOWED_ORIGINS: env.EVM_RELAY_ALLOWED_ORIGINS,
    DEPLOYMENT_REVISION: env.DEPLOYMENT_REVISION,
    GAS_MODE: gasMode,
    RELAY_CONFIG: env.EVM_RELAY_CONFIG
  };
  // Cloudflare refuses a larger variable at deploy. The default call rules are in the Worker source for this reason.
  for (const [name, value] of Object.entries(vars)) {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > MAX_VARIABLE_BYTES) {
      throw new Error(`The Worker variable ${name} has ${bytes} bytes; Cloudflare takes at most ${MAX_VARIABLE_BYTES}`);
    }
  }
  let parsed;
  try {
    // The Worker reads its served chains from the RPC_URL_<chainId> keys, so the parse gets them too. It gets the
    // relayer key also: in deduct mode a config without feeRecipient pays the fee to the relayer.
    parsed = worker.parseConfig({ ...vars, ...rpc.secrets, RELAYER_PRIVATE_KEY: env.EVM_RELAY_RELAYER_PRIVATE_KEY });
  } catch (error) {
    // The Worker's messages name a variable path and a rule, never a secret key or value.
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`The Worker refuses the release config: ${reason}`);
  }
  // The Worker relays no call on a served chain without call rules and without a target list (fail closed). Here it
  // is an error: the chain would be served but useless.
  for (const chain of parsed.chains.values()) {
    if (chain.allowedCalls !== null && chain.allowedCalls.length === 0) {
      throw new Error(
        `Chain ${chain.chainId} has no call rules: add them to src/default-call-rules.json, or give the chain ` +
          'allowedCalls or allowedTargets in EVM_RELAY_CONFIG'
      );
    }
  }
  // The Worker ignores the entry of a chain that it does not serve. Here it is an error: the key can be a mistake,
  // and then the chain that the entry is for has no native price, no fee token and no target list.
  const served = new Set(rpc.chainIds);
  for (const chainId of entryChainIds) {
    if (!served.has(chainId)) {
      throw new Error(`EVM_RELAY_CONFIG has an entry for chain ${chainId}, which EVM_RELAY_RPC_URLS does not name`);
    }
  }
  const executor = worker.relayerAddress({ RELAYER_PRIVATE_KEY: env.EVM_RELAY_RELAYER_PRIVATE_KEY });
  if (executor === null) throw new Error('EVM_RELAY_RELAYER_PRIVATE_KEY is not a valid secp256k1 private key');
  const secrets = { RELAYER_PRIVATE_KEY: env.EVM_RELAY_RELAYER_PRIVATE_KEY, ...rpc.secrets };
  const admin = adminRelease(env, worker, env.EVM_RELAY_URL);
  return {
    vars: admin === null ? vars : { ...vars, ...admin.vars },
    secrets,
    executor,
    chainIds: rpc.chainIds,
    adminHostname: admin === null ? null : admin.hostname
  };
}

/** Read wrangler.jsonc. Its comments are whole lines. */
export function readWranglerConfig(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
}

/**
 * The static assets of the dashboard page. The binding must be ASSETS, and the Worker must run first for every
 * request: else the platform serves a file of the page that matches a path before the Access check of the Worker.
 */
function checkAssets(config) {
  const { assets } = config;
  if (
    !record(assets) ||
    assets.binding !== 'ASSETS' ||
    assets.run_worker_first !== true ||
    typeof assets.directory !== 'string' ||
    !assets.directory
  ) {
    throw new Error('wrangler.jsonc must bind the ASSETS directory with run_worker_first: true');
  }
  return assets;
}

/**
 * The release copy of the committed config: the same bindings, an absolute `main` and the release variables. With a
 * dashboard hostname it adds the custom domain route and an absolute assets directory. Without one the dashboard is
 * off, and the copy has no assets, so the deploy uploads no file of the page.
 */
export function renderRelease(config, vars, { service = SERVICE, adminHostname = null } = {}) {
  const readLimit = config.ratelimits?.find(binding => binding.name === 'READ_RATE_LIMIT');
  const relayLimit = config.ratelimits?.find(binding => binding.name === 'RELAY_RATE_LIMIT');
  if (
    readLimit?.simple?.limit !== 60 ||
    readLimit.simple.period !== 60 ||
    relayLimit?.simple?.limit !== 10 ||
    relayLimit.simple.period !== 60 ||
    !readLimit.namespace_id ||
    readLimit.namespace_id === relayLimit.namespace_id
  ) {
    throw new Error('Missing or invalid evm-relay rate limit bindings');
  }
  const sender = config.durable_objects?.bindings?.some(
    binding => binding.name === 'RELAY_SENDER' && binding.class_name === 'RelaySenderObject' && !binding.script_name
  );
  const migrated = config.migrations?.some(migration => migration.new_sqlite_classes?.includes('RelaySenderObject'));
  if (!sender || !migrated) {
    throw new Error('wrangler.jsonc must bind RELAY_SENDER to RelaySenderObject and migrate it as a SQLite class');
  }
  const assets = checkAssets(config);
  if (config.route !== undefined || config.routes !== undefined) {
    throw new Error('wrangler.jsonc must have no route: the release check adds the dashboard route');
  }
  // The rendered copy lives outside the service folder, so the entry path and the assets path are absolute: Wrangler
  // reads a relative path from the folder of the config file.
  const release = { ...config, main: resolve(service, config.main), vars: { ...vars } };
  if (adminHostname === null) {
    delete release.assets;
    return release;
  }
  return {
    ...release,
    assets: { ...assets, directory: resolve(service, assets.directory) },
    routes: [{ pattern: adminHostname, custom_domain: true }],
    // A config with routes turns the workers.dev URL off unless it says true. The wallet calls that URL.
    workers_dev: true
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (!process.env.RUNNER_TEMP) throw new Error('Set RUNNER_TEMP to the folder for the release files');
    const release = validateRelease(process.env, await loadWorkerChecks());
    const config = renderRelease(readWranglerConfig(join(SERVICE, 'wrangler.jsonc')), release.vars, {
      adminHostname: release.adminHostname
    });
    writeFileSync(join(process.env.RUNNER_TEMP, 'evm-relay-release.json'), JSON.stringify(config), { mode: 0o600 });
    writeFileSync(join(process.env.RUNNER_TEMP, 'evm-relay-secrets.json'), JSON.stringify(release.secrets), {
      mode: 0o600
    });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `executor=${release.executor}\n`);
    console.log(`Release values pass for chains ${release.chainIds.join(', ')}`);
    console.log(`Relayer address (executor): ${release.executor}`);
    console.log(
      release.adminHostname === null
        ? 'Operator dashboard: off'
        : `Operator dashboard: on at https://${release.adminHostname}/admin/`
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The release check failed');
    process.exitCode = 1;
  }
}
