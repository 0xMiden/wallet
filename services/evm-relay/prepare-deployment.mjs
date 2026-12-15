// Release check and release config of the evm-relay Worker. The deploy workflow runs it before `wrangler deploy`.
// It checks the release values, then it writes two files to RUNNER_TEMP: a release copy of wrangler.jsonc with the
// real variables, and the secrets file for `wrangler deploy --secrets-file`. The committed wrangler.jsonc does not
// change. A message names the setting that fails, and never the value of a secret.
//
// The Worker's own config parse (src/config.ts) and key check (src/secrets.ts) run on the values too: esbuild bundles
// them in memory and the script imports the bundle. So the deploy refuses a config that the live Worker would refuse.
//
// The operator dashboard (`/admin`) is optional. With no dashboard setting, the release copy has no static assets and
// no route, as before. Else the settings of one sign-in provider must be all set (ACCESS_SETTINGS or GOOGLE_SETTINGS):
// - `access`: Cloudflare Access. The release copy gets the three Access variables.
// - `google`: Google sign-in, done by the Worker. The release copy gets GOOGLE_CLIENT_ID, ADMIN_EMAIL_DOMAIN and
//   ADMIN_ORIGIN (`https://<EVM_RELAY_ADMIN_HOSTNAME>`), and the secrets file gets GOOGLE_CLIENT_SECRET and
//   ADMIN_SESSION_SECRET. A deploy never sets GOOGLE_OIDC_BASE: it is for local development only.
// With the dashboard on, the copy gets the assets of the page, and it keeps the workers.dev URL for the wallet. The
// assets are the build of admin-app/ in admin-dist/ (`yarn admin:build`), which Git does not keep: the script refuses
// a dashboard release without it. The dashboard hostname selects one of two modes:
// - `custom-domain`: a hostname of a zone of the account. The release copy adds it as a custom domain route.
// - `wallet-url`: the host of EVM_RELAY_URL. The release copy adds no route. With the `access` provider, an Access
//   application for the path `/admin` of that host must protect the dashboard, because the wallet calls the other
//   paths of the same host. The `google` provider needs no Access application.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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

/** The settings of the `access` provider of the dashboard (Cloudflare Access): all four or none. */
export const ACCESS_SETTINGS = [
  'EVM_RELAY_ACCESS_TEAM_DOMAIN',
  'EVM_RELAY_ACCESS_AUD',
  'EVM_RELAY_ADMIN_EMAIL_DOMAIN',
  'EVM_RELAY_ADMIN_HOSTNAME'
];
/** The settings of the `google` provider of the dashboard (Google sign-in): all five or none. */
export const GOOGLE_SETTINGS = [
  'EVM_RELAY_GOOGLE_CLIENT_ID',
  'EVM_RELAY_GOOGLE_CLIENT_SECRET',
  'EVM_RELAY_ADMIN_SESSION_SECRET',
  'EVM_RELAY_ADMIN_EMAIL_DOMAIN',
  'EVM_RELAY_ADMIN_HOSTNAME'
];
/**
 * Every optional setting of the operator dashboard (`/admin`). With none, the dashboard is off and the release is as
 * before. The email domain and the hostname belong to both providers.
 */
export const ADMIN_SETTINGS = [...new Set([...ACCESS_SETTINGS, ...GOOGLE_SETTINGS])];
/** The settings that select a provider: they belong to that provider only. */
const SHARED_SETTINGS = ['EVM_RELAY_ADMIN_EMAIL_DOMAIN', 'EVM_RELAY_ADMIN_HOSTNAME'];
const ACCESS_ONLY = ACCESS_SETTINGS.filter(key => !SHARED_SETTINGS.includes(key));
const GOOGLE_ONLY = GOOGLE_SETTINGS.filter(key => !SHARED_SETTINGS.includes(key));
const PROVIDER_CHOICE =
  'EVM_RELAY_ACCESS_TEAM_DOMAIN and EVM_RELAY_ACCESS_AUD (Cloudflare Access), or EVM_RELAY_GOOGLE_CLIENT_ID, ' +
  'EVM_RELAY_GOOGLE_CLIENT_SECRET and EVM_RELAY_ADMIN_SESSION_SECRET (Google sign-in)';
/** The path of the Google redirect URI under the dashboard origin. The Worker's GOOGLE_CALLBACK_PATH must agree. */
export const GOOGLE_CALLBACK_PATH = '/admin/auth/callback';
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
        'export { GOOGLE_CALLBACK_PATH, isEmailDomain, isGoogleClientId, isSessionSecret, parseAdminAccess, ' +
        "parseAdminAuth, parseConfig, teamDomainKind } from './src/config.ts';\n" +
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
 * The sign-in provider of the dashboard settings: `access`, `google`, or null when no dashboard setting is set. A
 * partial set and settings of both providers fail with the names of the settings.
 */
function adminProvider(env) {
  const isSet = key => Boolean(env[key]);
  let provider;
  switch (true) {
    case ACCESS_ONLY.some(isSet) && GOOGLE_ONLY.some(isSet):
      throw new Error(`Set the dashboard settings of one provider only: ${PROVIDER_CHOICE}`);
    case ACCESS_ONLY.some(isSet):
      provider = 'access';
      break;
    case GOOGLE_ONLY.some(isSet):
      provider = 'google';
      break;
    case SHARED_SETTINGS.some(isSet): {
      const missing = [
        ...SHARED_SETTINGS.filter(key => !isSet(key)),
        `the settings of one provider: ${PROVIDER_CHOICE}`
      ];
      throw new Error(`The dashboard settings must be all set or all empty. Missing: ${missing.join(', ')}`);
    }
    default:
      return null;
  }
  const required = provider === 'access' ? ACCESS_SETTINGS : GOOGLE_SETTINGS;
  const missing = required.filter(key => !isSet(key));
  if (missing.length > 0) {
    throw new Error(`The dashboard settings must be all set or all empty. Missing: ${missing.join(', ')}`);
  }
  return provider;
}

/**
 * The mode of the dashboard hostname. A hostname equal to the host of `endpoint` (the checked EVM_RELAY_URL) selects
 * the `wallet-url` mode. Any other hostname selects the `custom-domain` mode, and it must not be a workers.dev host.
 */
function dashboardHostMode(hostname, endpoint) {
  const mode = hostname === new URL(endpoint).hostname ? 'wallet-url' : 'custom-domain';
  // A workers.dev host is not a zone of the account, so it can only be the Worker's own host of EVM_RELAY_URL.
  if (
    !HOSTNAME.test(hostname) ||
    hostname.endsWith('.cloudflareaccess.com') ||
    (mode === 'custom-domain' && hostname.endsWith('.workers.dev'))
  ) {
    throw new Error(
      'EVM_RELAY_ADMIN_HOSTNAME must be a bare lower-case hostname of a zone of the account, ' +
        'or the host of EVM_RELAY_URL'
    );
  }
  return mode;
}

/**
 * The Worker's own parse of the dashboard variables (and secrets): the deploy refuses a dashboard config that the live
 * Worker would answer with 503. The Worker's messages name a variable, never a value.
 */
function workerAdminAuth(worker, values, provider) {
  let auth;
  try {
    auth = worker.parseAdminAuth(values);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new Error(`The Worker refuses the dashboard config: ${reason}`);
  }
  if (auth === null || auth.provider !== provider) {
    throw new Error(`The Worker does not read the dashboard config as the ${provider} provider`);
  }
  return auth;
}

/** The Worker variables of the `access` provider. */
function accessRelease(env, worker) {
  const teamDomain = env.EVM_RELAY_ACCESS_TEAM_DOMAIN;
  if (worker.teamDomainKind(teamDomain) !== 'cloudflare') {
    throw new Error('EVM_RELAY_ACCESS_TEAM_DOMAIN must be https://<team>.cloudflareaccess.com with no path');
  }
  if (!ACCESS_AUD.test(env.EVM_RELAY_ACCESS_AUD)) {
    throw new Error('EVM_RELAY_ACCESS_AUD must be the Application Audience tag: 64 lower-case hex characters');
  }
  return {
    vars: {
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: env.EVM_RELAY_ACCESS_AUD,
      ADMIN_EMAIL_DOMAIN: env.EVM_RELAY_ADMIN_EMAIL_DOMAIN
    },
    secrets: {}
  };
}

/** The Worker variables and secrets of the `google` provider. They never hold GOOGLE_OIDC_BASE. */
function googleRelease(env, worker) {
  if (!worker.isGoogleClientId(env.EVM_RELAY_GOOGLE_CLIENT_ID)) {
    throw new Error(
      'EVM_RELAY_GOOGLE_CLIENT_ID must be the client id of a Google OAuth client: <id>.apps.googleusercontent.com'
    );
  }
  if (!worker.isSessionSecret(env.EVM_RELAY_ADMIN_SESSION_SECRET)) {
    throw new Error('EVM_RELAY_ADMIN_SESSION_SECRET must be 64 hex characters: make it with openssl rand -hex 32');
  }
  return {
    vars: {
      GOOGLE_CLIENT_ID: env.EVM_RELAY_GOOGLE_CLIENT_ID,
      ADMIN_EMAIL_DOMAIN: env.EVM_RELAY_ADMIN_EMAIL_DOMAIN,
      ADMIN_ORIGIN: `https://${env.EVM_RELAY_ADMIN_HOSTNAME}`
    },
    secrets: {
      GOOGLE_CLIENT_SECRET: env.EVM_RELAY_GOOGLE_CLIENT_SECRET,
      ADMIN_SESSION_SECRET: env.EVM_RELAY_ADMIN_SESSION_SECRET
    }
  };
}

/**
 * Check the dashboard settings. Returns null when none is set (the dashboard is off), else the provider, the Worker
 * variables, the Worker secrets (none for `access`), the dashboard hostname and the mode. A partial set, settings of
 * both providers and a bad value fail with the name of the setting. `endpoint` is the checked EVM_RELAY_URL.
 */
export function adminRelease(env, worker, endpoint) {
  // The local stand-in of Google (dev/google-emulator.mjs) must never reach a deployed Worker.
  if (env.GOOGLE_OIDC_BASE || env.EVM_RELAY_GOOGLE_OIDC_BASE) {
    throw new Error('GOOGLE_OIDC_BASE is for local development only: a deploy must not set it');
  }
  const provider = adminProvider(env);
  if (provider === null) return null;
  let release;
  switch (provider) {
    case 'access':
      release = accessRelease(env, worker);
      break;
    case 'google':
      release = googleRelease(env, worker);
      break;
  }
  if (!worker.isEmailDomain(env.EVM_RELAY_ADMIN_EMAIL_DOMAIN)) {
    throw new Error('EVM_RELAY_ADMIN_EMAIL_DOMAIN must be a lower-case domain such as miden.team, without @');
  }
  const hostname = env.EVM_RELAY_ADMIN_HOSTNAME;
  const mode = dashboardHostMode(hostname, endpoint);
  const auth = workerAdminAuth(worker, { ...release.vars, ...release.secrets }, provider);
  if (provider === 'google') {
    const origin = `https://${hostname}`;
    // The redirect URI that the step log prints must be the one that the Worker sends to Google.
    if (
      auth.origin !== origin ||
      auth.loopback ||
      worker.GOOGLE_CALLBACK_PATH !== GOOGLE_CALLBACK_PATH ||
      auth.redirectUri !== `${origin}${GOOGLE_CALLBACK_PATH}`
    ) {
      throw new Error('The Worker does not read EVM_RELAY_ADMIN_HOSTNAME as the dashboard origin and redirect URI');
    }
  }
  return { provider, vars: release.vars, secrets: release.secrets, hostname, mode };
}

/** The step log line of the dashboard. `admin` is null (off) or the `admin` of validateRelease. */
export function dashboardStatus(admin) {
  if (admin === null) return 'Operator dashboard: off';
  const url = `https://${admin.hostname}/admin/`;
  switch (`${admin.provider}:${admin.mode}`) {
    case 'access:custom-domain':
      return `Operator dashboard: on at ${url}`;
    case 'access:wallet-url':
      return `Operator dashboard: on, at the wallet URL ${url} (a path-scoped Access application must protect /admin)`;
    case 'google:custom-domain':
      return `Operator dashboard: on, Google sign-in, at ${url}`;
    case 'google:wallet-url':
      return `Operator dashboard: on, Google sign-in, at the wallet URL ${url}`;
    default:
      throw new Error(
        ['custom-domain', 'wallet-url'].includes(admin.mode)
          ? `Unknown dashboard provider: ${admin.provider}`
          : `Unknown dashboard mode: ${admin.mode}`
      );
  }
}

/**
 * The step log lines of the dashboard: the status line and, for the `google` provider, the redirect URI that the
 * Google OAuth client must have.
 */
export function dashboardLog(admin) {
  const status = dashboardStatus(admin);
  if (admin === null || admin.provider !== 'google') return [status];
  return [
    status,
    `Authorized redirect URI of the Google OAuth client: https://${admin.hostname}${GOOGLE_CALLBACK_PATH}`
  ];
}

/**
 * Check every release value. `worker` is the result of loadWorkerChecks. Returns the Worker variables, the Worker
 * secrets, the relayer address (public), the served chains and the dashboard (`{ provider, hostname, mode }`, null
 * while it is off).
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
  if (admin === null) return { vars, secrets, executor, chainIds: rpc.chainIds, admin: null };
  return {
    vars: { ...vars, ...admin.vars },
    // The secrets of the `google` provider go to the secrets file only, never to the release copy.
    secrets: { ...secrets, ...admin.secrets },
    executor,
    chainIds: rpc.chainIds,
    admin: { provider: admin.provider, hostname: admin.hostname, mode: admin.mode }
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
 * The files that a dashboard release must have in the assets directory. `yarn admin:build` makes them. The entry page
 * and the sign-in page with its two files are the ones that the gate (src/admin/gate.ts) serves by name.
 */
export const DASHBOARD_BUILD_FILES = ['admin/index.html', 'admin/signin.html', 'admin/signin.js', 'admin/style.css'];

/**
 * Refuse a dashboard release without the build of the page. Git does not keep the build, so a deploy from a new
 * checkout has an empty assets directory, and the dashboard would answer 404 for each file. `directory` is the absolute
 * assets directory. The check does not compare the build with the source: build again before each deploy.
 */
export function checkDashboardBuild(directory, exists = existsSync) {
  const missing = DASHBOARD_BUILD_FILES.filter(file => !exists(join(directory, file)));
  if (missing.length > 0) {
    throw new Error(
      `The dashboard build has no ${missing.join(', ')} in ${directory}. Run "yarn admin:build" in services/evm-relay.`
    );
  }
}

/**
 * The release copy of the committed config: the same bindings, an absolute `main` and the release variables. `admin`
 * is the `admin` of validateRelease. With the dashboard on (with either provider), the copy has an absolute assets
 * directory, and in the `custom-domain` mode also the custom domain route. The `wallet-url` mode adds no route: the
 * hostname is the Worker's own host. With the dashboard off, the copy has no assets, so the deploy uploads no file of
 * the page. The copy never holds a secret: the secrets of the `google` provider go to the secrets file.
 */
export function renderRelease(config, vars, { service = SERVICE, admin = null } = {}) {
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
  if (admin === null) {
    delete release.assets;
    return release;
  }
  // The wallet calls the workers.dev URL, so the copy keeps it on in both modes.
  const dashboard = {
    ...release,
    assets: { ...assets, directory: resolve(service, assets.directory) },
    workers_dev: true
  };
  switch (admin.mode) {
    case 'custom-domain':
      // A config with routes turns the workers.dev URL off unless it says true.
      return { ...dashboard, routes: [{ pattern: admin.hostname, custom_domain: true }] };
    case 'wallet-url':
      return dashboard;
    default:
      throw new Error(`Unknown dashboard mode: ${admin.mode}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (!process.env.RUNNER_TEMP) throw new Error('Set RUNNER_TEMP to the folder for the release files');
    const release = validateRelease(process.env, await loadWorkerChecks());
    const config = renderRelease(readWranglerConfig(join(SERVICE, 'wrangler.jsonc')), release.vars, {
      admin: release.admin
    });
    if (release.admin !== null) checkDashboardBuild(config.assets.directory);
    writeFileSync(join(process.env.RUNNER_TEMP, 'evm-relay-release.json'), JSON.stringify(config), { mode: 0o600 });
    writeFileSync(join(process.env.RUNNER_TEMP, 'evm-relay-secrets.json'), JSON.stringify(release.secrets), {
      mode: 0o600
    });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `executor=${release.executor}\n`);
    console.log(`Release values pass for chains ${release.chainIds.join(', ')}`);
    console.log(`Relayer address (executor): ${release.executor}`);
    for (const line of dashboardLog(release.admin)) console.log(line);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The release check failed');
    process.exitCode = 1;
  }
}
