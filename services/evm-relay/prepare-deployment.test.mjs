import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCESS_SETTINGS,
  ADMIN_SETTINGS,
  DASHBOARD_BUILD_FILES,
  GOOGLE_SETTINGS,
  MAX_VARIABLE_BYTES,
  REQUIRED_SETTINGS,
  checkDashboardBuild,
  checkGasMode,
  configChainIds,
  dashboardLog,
  dashboardStatus,
  loadWorkerChecks,
  readWranglerConfig,
  renderRelease,
  rpcSecrets,
  validateRelease
} from './prepare-deployment.mjs';

const SERVICE = fileURLToPath(new URL('.', import.meta.url));
// A dummy key: 32 bytes of 0x11. Its address is the one viem derives.
const KEY = `0x${'11'.repeat(32)}`;
const KEY_ADDRESS = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const RPC_URL = 'https://rpc.example/v2/secret-api-key';
const SECRET_FRAGMENT = 'secret-api-key';
// Dummy values of the google provider. The two secrets must never be in a message or in the release copy.
const GOOGLE_CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const GOOGLE_CLIENT_SECRET = 'GOCSPX-dummy-client-secret';
const SESSION_SECRET = 'cd'.repeat(32);

const CALIBUR = {
  address: `0x${'aa'.repeat(20)}`,
  runtimeHash: `0x${'bb'.repeat(32)}`,
  domainName: 'Calibur',
  domainVersion: '1.0.0'
};
const FEE_RECIPIENT = `0x${'dd'.repeat(20)}`;
const chain = (extra = {}) => ({ allowedTargets: [`0x${'cc'.repeat(20)}`], ...extra });
/** RELAY_CONFIG: one Calibur pin, the chains entries and the top fields of `top`. */
const relayConfig = (chains = { 8453: chain() }, top = {}) => JSON.stringify({ calibur: CALIBUR, chains, ...top });

const env = (overrides = {}) => ({
  CLOUDFLARE_API_TOKEN: 'token',
  CLOUDFLARE_ACCOUNT_ID: 'account',
  EVM_RELAY_RELAYER_PRIVATE_KEY: KEY,
  EVM_RELAY_RPC_URLS: JSON.stringify({ 8453: RPC_URL }),
  EVM_RELAY_ALLOWED_ORIGINS: JSON.stringify(['https://wallet.example', 'capacitor://localhost']),
  EVM_RELAY_GAS_MODE: 'sponsor',
  EVM_RELAY_CONFIG: relayConfig(),
  EVM_RELAY_URL: 'https://evm-relay.example',
  DEPLOYMENT_REVISION: 'a'.repeat(40),
  ...overrides
});

let worker;
before(async () => {
  worker = await loadWorkerChecks();
});

/** Assert that the release check fails with the message and that the message holds no secret. */
const refuses = (values, message) => {
  assert.throws(
    () => validateRelease(env(values), worker),
    error => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(SECRET_FRAGMENT), error.message);
      assert.ok(!error.message.includes(KEY.slice(2, 20)), error.message);
      assert.ok(!error.message.includes(GOOGLE_CLIENT_SECRET), error.message);
      assert.ok(!error.message.includes(SESSION_SECRET.slice(0, 16)), error.message);
      return true;
    }
  );
};

test('passes good values and returns the variables, the secrets and the relayer address', () => {
  const release = validateRelease(env(), worker);
  assert.deepEqual(release.vars, {
    ALLOWED_ORIGINS: env().EVM_RELAY_ALLOWED_ORIGINS,
    DEPLOYMENT_REVISION: 'a'.repeat(40),
    GAS_MODE: 'sponsor',
    RELAY_CONFIG: env().EVM_RELAY_CONFIG
  });
  assert.deepEqual(release.secrets, { RELAYER_PRIVATE_KEY: KEY, RPC_URL_8453: RPC_URL });
  assert.equal(release.executor, KEY_ADDRESS);
  assert.deepEqual(release.chainIds, ['8453']);
});

test('names every missing setting', () => {
  for (const key of REQUIRED_SETTINGS) refuses({ [key]: '' }, new RegExp(`Missing production setting: ${key}$`));
});

test('refuses a gas mode other than sponsor or deduct', () => {
  assert.equal(checkGasMode('deduct'), 'deduct');
  refuses({ EVM_RELAY_GAS_MODE: 'free' }, /EVM_RELAY_GAS_MODE must be sponsor or deduct/);
  refuses({ EVM_RELAY_GAS_MODE: 'Sponsor' }, /EVM_RELAY_GAS_MODE/);
});

test('refuses a relayer key that is not 0x and 64 hex characters, and names no value', () => {
  refuses({ EVM_RELAY_RELAYER_PRIVATE_KEY: KEY.slice(2) }, /EVM_RELAY_RELAYER_PRIVATE_KEY must be 0x and 64 hex/);
  refuses({ EVM_RELAY_RELAYER_PRIVATE_KEY: `${KEY}00` }, /EVM_RELAY_RELAYER_PRIVATE_KEY must be 0x and 64 hex/);
  refuses({ EVM_RELAY_RELAYER_PRIVATE_KEY: `0x${'zz'.repeat(32)}` }, /EVM_RELAY_RELAYER_PRIVATE_KEY/);
});

test('refuses a relayer key that is not a valid secp256k1 scalar', () => {
  refuses({ EVM_RELAY_RELAYER_PRIVATE_KEY: `0x${'00'.repeat(32)}` }, /not a valid secp256k1 private key/);
  refuses({ EVM_RELAY_RELAYER_PRIVATE_KEY: `0x${'ff'.repeat(32)}` }, /not a valid secp256k1 private key/);
});

test('refuses origins that are not a nonempty JSON array of exact strings', () => {
  refuses({ EVM_RELAY_ALLOWED_ORIGINS: '' }, /Missing production setting: EVM_RELAY_ALLOWED_ORIGINS/);
  for (const bad of ['not json', '"https://wallet.example"', '[]', '["*"]', '["https://*.example"]', '[1]', '[""]']) {
    refuses({ EVM_RELAY_ALLOWED_ORIGINS: bad }, /EVM_RELAY_ALLOWED_ORIGINS must be a nonempty JSON array/);
  }
});

test('refuses a Worker URL that is not https or has a trailing slash', () => {
  for (const bad of [
    'http://evm-relay.example',
    'https://evm-relay.example/',
    'https://user:pw@evm-relay.example',
    'https://evm-relay.example?x=1',
    'not a url'
  ]) {
    refuses({ EVM_RELAY_URL: bad }, /EVM_RELAY_URL must be an https URL/);
  }
});

test('refuses a revision that is not a full commit SHA', () => {
  refuses({ DEPLOYMENT_REVISION: 'abc123' }, /DEPLOYMENT_REVISION must be a full commit SHA/);
});

test('reads the chains entries of the relay config, and refuses a config that is not a JSON object', () => {
  assert.deepEqual(configChainIds(relayConfig({ 1: chain(), 8453: chain() })), ['1', '8453']);
  assert.deepEqual(configChainIds(JSON.stringify({ calibur: CALIBUR })), []);
  refuses({ EVM_RELAY_CONFIG: '{' }, /EVM_RELAY_CONFIG must be JSON/);
  refuses({ EVM_RELAY_CONFIG: '[]' }, /EVM_RELAY_CONFIG must be a JSON object/);
  refuses({ EVM_RELAY_CONFIG: '{"chains":[]}' }, /Worker refuses the release config: RELAY_CONFIG\.calibur is missing/);
});

test('passes a sponsor config with one Calibur pin and no chains entry: the RPC URLs name the chains', () => {
  const release = validateRelease(env({ EVM_RELAY_CONFIG: JSON.stringify({ calibur: CALIBUR }) }), worker);
  assert.deepEqual(release.chainIds, ['8453']);
  assert.deepEqual(release.secrets, { RELAYER_PRIVATE_KEY: KEY, RPC_URL_8453: RPC_URL });
});

test("runs the Worker's own parse and reports its path", () => {
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({ 8453: chain({ extra: true }) }) },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.8453\.extra is not a known field/
  );
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({}, { calibur: { address: '0x1' } }) },
    /Worker refuses the release config: RELAY_CONFIG\.calibur/
  );
  // The old per-chain Calibur pin and the old token policy field are gone: the Worker refuses them.
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({ 8453: chain({ calibur: CALIBUR }) }) },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.8453\.calibur is not a known field/
  );
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({ 8453: chain({ tokens: {} }) }) },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.8453\.tokens is not a known field/
  );
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({ 8453: chain({ allowedTargets: [] }) }) },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.8453\.allowedTargets must be a non-empty array/
  );
  // Deduct mode needs the price symbol of the native coin on each served chain. The Worker knows the symbol of a chain
  // of its default table (8453 and 1 are in it). 999 is not in the table. A config without feeRecipient is valid: the
  // fee then goes to the relayer.
  const noRecipient = validateRelease(env({ EVM_RELAY_GAS_MODE: 'deduct' }), worker);
  assert.equal(noRecipient.vars.GAS_MODE, 'deduct');
  const deduct = chain({ nativePrice: 'ETHUSDT', feeTokens: { [`0x${'ee'.repeat(20)}`]: 'usd' } });
  const deductConfig = relayConfig({ 8453: deduct }, { feeRecipient: FEE_RECIPIENT });
  refuses(
    {
      EVM_RELAY_GAS_MODE: 'deduct',
      EVM_RELAY_CONFIG: deductConfig,
      EVM_RELAY_RPC_URLS: JSON.stringify({ 999: 'https://one.example', 8453: RPC_URL })
    },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.999\.nativePrice is required when GAS_MODE is deduct/
  );
  const release = validateRelease(env({ EVM_RELAY_GAS_MODE: 'deduct', EVM_RELAY_CONFIG: deductConfig }), worker);
  assert.equal(release.vars.GAS_MODE, 'deduct');
  // A chain of the default table needs no nativePrice: an entry without one, and no entry at all.
  const defaults = relayConfig({ 8453: chain() }, { feeRecipient: FEE_RECIPIENT });
  const defaultRelease = validateRelease(
    env({
      EVM_RELAY_GAS_MODE: 'deduct',
      EVM_RELAY_CONFIG: defaults,
      EVM_RELAY_RPC_URLS: JSON.stringify({ 1: 'https://one.example', 8453: RPC_URL })
    }),
    worker
  );
  assert.equal(defaultRelease.vars.GAS_MODE, 'deduct');
  // A chain whose native coin is a USD stablecoin (Arc) takes "usd", and feeTokens is optional.
  const arc = relayConfig({ 8453: chain({ nativePrice: 'usd' }) }, { feeRecipient: FEE_RECIPIENT });
  const arcRelease = validateRelease(env({ EVM_RELAY_GAS_MODE: 'deduct', EVM_RELAY_CONFIG: arc }), worker);
  assert.equal(arcRelease.vars.GAS_MODE, 'deduct');
});

test('refuses the old fixed fee table and a bad price symbol of a deduct config', () => {
  const zero = `0x${'00'.repeat(20)}`;
  const cases = [
    [{ fees: { [zero]: '10' } }, /RELAY_CONFIG\.chains\.8453\.fees is not a known field/],
    [{ nativePrice: 'eth' }, /RELAY_CONFIG\.chains\.8453\.nativePrice must be "usd" or a market symbol/],
    [{ feeTokens: { [zero]: 'usd' } }, /RELAY_CONFIG\.chains\.8453\.feeTokens\.0x0{40} must not be the zero address/],
    [{ feeTokens: { [`0x${'ee'.repeat(20)}`]: 'USD' } }, /feeTokens\.0x(ee){20} must be "usd" or a market symbol/]
  ];
  for (const [extra, message] of cases) {
    const entry = chain({ nativePrice: 'ETHUSDT', ...extra });
    const config = relayConfig({ 8453: entry }, { feeRecipient: FEE_RECIPIENT });
    refuses({ EVM_RELAY_GAS_MODE: 'deduct', EVM_RELAY_CONFIG: config }, message);
  }
});

test('refuses a Worker variable of more than 5 KB, which Cloudflare refuses at deploy', () => {
  // 128 target addresses of 42 characters make the config more than 5 KB.
  const targets = Array.from({ length: 128 }, (_, index) => `0x${(index + 1).toString(16).padStart(40, '0')}`);
  const large = relayConfig({ 8453: chain({ allowedTargets: targets }) });
  assert.ok(Buffer.byteLength(large) > MAX_VARIABLE_BYTES);
  refuses(
    { EVM_RELAY_CONFIG: large },
    /^The Worker variable RELAY_CONFIG has \d+ bytes; Cloudflare takes at most 5120$/
  );
});

test('passes a served chain with no entry when the Worker has default call rules for it', () => {
  const release = validateRelease(env({ EVM_RELAY_CONFIG: JSON.stringify({ calibur: CALIBUR }) }), worker);
  assert.deepEqual(release.chainIds, ['8453']);
});

test('refuses a served chain with no call rules and no target list: the Worker would relay no call there', () => {
  // 10 (Optimism) is not in src/default-call-rules.json.
  refuses(
    {
      EVM_RELAY_RPC_URLS: JSON.stringify({ 8453: RPC_URL, 10: RPC_URL }),
      EVM_RELAY_CONFIG: relayConfig({ 8453: chain() })
    },
    /^Chain 10 has no call rules: add them to src\/default-call-rules\.json, or give the chain allowedCalls or allowedTargets in EVM_RELAY_CONFIG$/
  );
});

test('turns the RPC URL object into one RPC_URL secret per served chain', () => {
  assert.deepEqual(rpcSecrets(JSON.stringify({ 1: 'https://one.example', 8453: 'https://base.example/key' })), {
    secrets: { RPC_URL_8453: 'https://base.example/key', RPC_URL_1: 'https://one.example' },
    chainIds: ['1', '8453']
  });
  const two = validateRelease(
    env({
      EVM_RELAY_CONFIG: relayConfig({ 8453: chain() }),
      EVM_RELAY_RPC_URLS: JSON.stringify({ 1: 'https://one.example', 8453: RPC_URL })
    }),
    worker
  );
  assert.deepEqual(Object.keys(two.secrets).sort(), ['RELAYER_PRIVATE_KEY', 'RPC_URL_1', 'RPC_URL_8453']);
  assert.deepEqual(two.chainIds, ['1', '8453']);
});

test('refuses RPC URLs that name no chain', () => {
  refuses({ EVM_RELAY_RPC_URLS: '{}' }, /EVM_RELAY_RPC_URLS must name at least one chain$/);
});

test('refuses a chains entry for a chain with no RPC URL', () => {
  refuses(
    { EVM_RELAY_CONFIG: relayConfig({ 1: chain(), 8453: chain() }) },
    /EVM_RELAY_CONFIG has an entry for chain 1, which EVM_RELAY_RPC_URLS does not name$/
  );
});

test('refuses an RPC URL key that is not a decimal chain id', () => {
  refuses({ EVM_RELAY_RPC_URLS: JSON.stringify({ 8453: RPC_URL, [RPC_URL]: RPC_URL }) }, /not a decimal chain id$/);
  refuses({ EVM_RELAY_RPC_URLS: JSON.stringify({ '08453': RPC_URL }) }, /not a decimal chain id$/);
});

test('refuses an RPC URL that is not https, and names no URL', () => {
  for (const bad of [
    `http://rpc.example/${SECRET_FRAGMENT}`,
    `wss://rpc.example/${SECRET_FRAGMENT}`,
    SECRET_FRAGMENT,
    42,
    null
  ]) {
    refuses({ EVM_RELAY_RPC_URLS: JSON.stringify({ 8453: bad }) }, /must give an https URL for chain 8453$/);
  }
});

test('refuses RPC URLs that are not a JSON object, and does not quote the input', () => {
  for (const bad of [`{"8453": ${RPC_URL}}`, `["${RPC_URL}"]`, `"${RPC_URL}"`]) {
    refuses({ EVM_RELAY_RPC_URLS: bad }, /EVM_RELAY_RPC_URLS must be a JSON object of chain id to URL$/);
  }
});

test('renders the committed config with an absolute entry and the release variables', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const { vars } = validateRelease(env(), worker);
  const rendered = renderRelease(committed, vars);
  assert.equal(rendered.main, join(SERVICE, 'src/worker.ts'));
  assert.deepEqual(rendered.vars, vars);
  assert.deepEqual(rendered.ratelimits, committed.ratelimits);
  assert.deepEqual(rendered.durable_objects, committed.durable_objects);
  assert.deepEqual(rendered.migrations, committed.migrations);
  assert.equal(rendered.name, committed.name);
  // The committed object keeps its defaults: the one Calibur pin, with the hash of the Uniswap Calibur runtime code.
  // The call rules are in the Worker source (src/default-call-rules.json), so the variable stays under 5 KB.
  assert.deepEqual(JSON.parse(committed.vars.RELAY_CONFIG), {
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    }
  });
  for (const value of Object.values(committed.vars)) assert.ok(Buffer.byteLength(value) <= MAX_VARIABLE_BYTES);
  assert.doesNotThrow(() =>
    worker.parseConfig({
      GAS_MODE: committed.vars.GAS_MODE,
      ALLOWED_ORIGINS: '[]',
      RELAY_CONFIG: committed.vars.RELAY_CONFIG
    })
  );
  assert.ok(!JSON.stringify(rendered).includes(KEY.slice(2)));
  assert.ok(!JSON.stringify(rendered).includes(SECRET_FRAGMENT));
});

test('refuses a config whose rate limits, Sender binding or migration are missing or wrong', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const vars = {};
  const sameNamespace = committed.ratelimits.map(binding => ({ ...binding, namespace_id: '1' }));
  for (const config of [
    { ...committed, ratelimits: [] },
    { ...committed, ratelimits: committed.ratelimits.slice(1) },
    { ...committed, ratelimits: sameNamespace },
    {
      ...committed,
      ratelimits: committed.ratelimits.map(binding => ({ ...binding, simple: { limit: 1000, period: 60 } }))
    }
  ]) {
    assert.throws(() => renderRelease(config, vars), /rate limit bindings/);
  }
  for (const config of [
    { ...committed, durable_objects: { bindings: [] } },
    { ...committed, durable_objects: { bindings: [{ name: 'RELAY_SENDER', class_name: 'Other' }] } },
    {
      ...committed,
      durable_objects: { bindings: [{ name: 'RELAY_SENDER', class_name: 'RelaySenderObject', script_name: 'x' }] }
    },
    { ...committed, migrations: [] },
    { ...committed, migrations: [{ tag: 'v1', new_classes: ['RelaySenderObject'] }] }
  ]) {
    assert.throws(() => renderRelease(config, vars), /RELAY_SENDER/);
  }
});

const AUD = 'ab'.repeat(32);
const HOSTNAME_REFUSED = new RegExp(
  'EVM_RELAY_ADMIN_HOSTNAME must be a bare lower-case hostname of a zone of the account, or the host of EVM_RELAY_URL$'
);
/** The four dashboard settings, all valid. */
const adminSettings = (overrides = {}) => ({
  EVM_RELAY_ACCESS_TEAM_DOMAIN: 'https://miden.cloudflareaccess.com',
  EVM_RELAY_ACCESS_AUD: AUD,
  EVM_RELAY_ADMIN_EMAIL_DOMAIN: 'miden.team',
  EVM_RELAY_ADMIN_HOSTNAME: 'relay-admin.miden.example',
  ...overrides
});

test('keeps the dashboard off and the release as before when no dashboard setting is set', () => {
  const release = validateRelease(env(), worker);
  assert.equal(release.admin, null);
  assert.deepEqual(Object.keys(release.vars).sort(), [
    'ALLOWED_ORIGINS',
    'DEPLOYMENT_REVISION',
    'GAS_MODE',
    'RELAY_CONFIG'
  ]);
  const empty = validateRelease(env(Object.fromEntries(ADMIN_SETTINGS.map(key => [key, '']))), worker);
  assert.equal(empty.admin, null);
  assert.equal(dashboardStatus(empty.admin), 'Operator dashboard: off');
});

test('passes the four dashboard settings and adds the three Worker variables', () => {
  const release = validateRelease(env(adminSettings()), worker);
  assert.deepEqual(release.admin, { provider: 'access', hostname: 'relay-admin.miden.example', mode: 'custom-domain' });
  assert.equal(dashboardStatus(release.admin), 'Operator dashboard: on at https://relay-admin.miden.example/admin/');
  // The access provider logs one line, and adds no secret.
  assert.deepEqual(dashboardLog(release.admin), ['Operator dashboard: on at https://relay-admin.miden.example/admin/']);
  assert.deepEqual(release.secrets, { RELAYER_PRIVATE_KEY: KEY, RPC_URL_8453: RPC_URL });
  assert.equal(release.vars.ACCESS_TEAM_DOMAIN, 'https://miden.cloudflareaccess.com');
  assert.equal(release.vars.ACCESS_AUD, AUD);
  assert.equal(release.vars.ADMIN_EMAIL_DOMAIN, 'miden.team');
  assert.equal(release.vars.GAS_MODE, 'sponsor');
  // The hostname is a route, not a Worker variable.
  assert.ok(!Object.values(release.vars).includes('relay-admin.miden.example'));
});

test('refuses a partial set of dashboard settings and names the missing ones', () => {
  for (const key of ACCESS_SETTINGS) {
    refuses(adminSettings({ [key]: '' }), new RegExp(`all set or all empty\\. Missing: ${key}$`));
  }
  refuses(
    { EVM_RELAY_ACCESS_TEAM_DOMAIN: 'https://miden.cloudflareaccess.com' },
    /Missing: EVM_RELAY_ACCESS_AUD, EVM_RELAY_ADMIN_EMAIL_DOMAIN, EVM_RELAY_ADMIN_HOSTNAME$/
  );
  // Only settings of both providers: the message names the missing ones and the settings of each provider.
  refuses(
    { EVM_RELAY_ADMIN_HOSTNAME: 'relay-admin.miden.example' },
    new RegExp(
      '^The dashboard settings must be all set or all empty\\. Missing: EVM_RELAY_ADMIN_EMAIL_DOMAIN, the settings ' +
        'of one provider: EVM_RELAY_ACCESS_TEAM_DOMAIN and EVM_RELAY_ACCESS_AUD \\(Cloudflare Access\\), or ' +
        'EVM_RELAY_GOOGLE_CLIENT_ID, EVM_RELAY_GOOGLE_CLIENT_SECRET and EVM_RELAY_ADMIN_SESSION_SECRET ' +
        '\\(Google sign-in\\)$'
    )
  );
  refuses(
    { EVM_RELAY_ADMIN_HOSTNAME: 'relay-admin.miden.example', EVM_RELAY_ADMIN_EMAIL_DOMAIN: 'miden.team' },
    /Missing: the settings of one provider: EVM_RELAY_ACCESS_TEAM_DOMAIN and EVM_RELAY_ACCESS_AUD/
  );
});

test('refuses a bad dashboard value and names the setting', () => {
  for (const bad of [
    'http://127.0.0.1:8790',
    'http://localhost:8790',
    'https://miden.cloudflareaccess.com/',
    'https://miden.cloudflareaccess.com/cdn-cgi/access/certs',
    'https://Miden.cloudflareaccess.com',
    'https://miden.cloudflareaccess.com:8443',
    'https://cloudflareaccess.com',
    'https://a.b.cloudflareaccess.com',
    'https://miden.cloudflareaccess.com.evil.example',
    'miden.cloudflareaccess.com'
  ]) {
    refuses(adminSettings({ EVM_RELAY_ACCESS_TEAM_DOMAIN: bad }), /EVM_RELAY_ACCESS_TEAM_DOMAIN must be https:\/\//);
  }
  for (const bad of ['local-dev', 'AB'.repeat(32), 'ab'.repeat(31), `${AUD}0`]) {
    refuses(adminSettings({ EVM_RELAY_ACCESS_AUD: bad }), /EVM_RELAY_ACCESS_AUD must be the Application Audience tag/);
  }
  for (const bad of ['@miden.team', 'Miden.team', 'miden', 'a@miden.team', 'miden.team.', '*.miden.team']) {
    refuses(adminSettings({ EVM_RELAY_ADMIN_EMAIL_DOMAIN: bad }), /EVM_RELAY_ADMIN_EMAIL_DOMAIN must be a lower-case/);
  }
  for (const bad of [
    'https://relay-admin.miden.example',
    'relay-admin.miden.example/admin',
    'relay-admin.miden.example:443',
    '*.miden.example',
    'Relay-Admin.miden.example',
    'localhost',
    'miden-evm-relay.team.workers.dev',
    'x.cloudflareaccess.com'
  ]) {
    refuses(adminSettings({ EVM_RELAY_ADMIN_HOSTNAME: bad }), HOSTNAME_REFUSED);
  }
});

const WORKER_HOST = 'miden-evm-relay.team.workers.dev';
/** The dashboard on the wallet URL: the hostname is the host of EVM_RELAY_URL, here the Worker's workers.dev host. */
const walletUrlSettings = (overrides = {}) => ({
  EVM_RELAY_URL: `https://${WORKER_HOST}`,
  ...adminSettings({ EVM_RELAY_ADMIN_HOSTNAME: WORKER_HOST }),
  ...overrides
});

test('passes the host of EVM_RELAY_URL as the dashboard hostname: the wallet-url mode', () => {
  const release = validateRelease(env(walletUrlSettings()), worker);
  assert.deepEqual(release.admin, { provider: 'access', hostname: WORKER_HOST, mode: 'wallet-url' });
  assert.equal(release.vars.ACCESS_TEAM_DOMAIN, 'https://miden.cloudflareaccess.com');
  assert.equal(release.vars.ACCESS_AUD, AUD);
  assert.equal(release.vars.ADMIN_EMAIL_DOMAIN, 'miden.team');
  assert.equal(
    dashboardStatus(release.admin),
    `Operator dashboard: on, at the wallet URL https://${WORKER_HOST}/admin/ ` +
      '(a path-scoped Access application must protect /admin)'
  );
  // A wallet URL on a custom hostname takes the same mode.
  const custom = validateRelease(env(adminSettings({ EVM_RELAY_ADMIN_HOSTNAME: 'evm-relay.example' })), worker);
  assert.deepEqual(custom.admin, { provider: 'access', hostname: 'evm-relay.example', mode: 'wallet-url' });
});

test('refuses a workers.dev dashboard hostname that is not the host of EVM_RELAY_URL', () => {
  for (const bad of ['other-worker.team.workers.dev', 'miden-evm-relay.other.workers.dev', 'team.workers.dev']) {
    refuses(walletUrlSettings({ EVM_RELAY_ADMIN_HOSTNAME: bad }), HOSTNAME_REFUSED);
  }
  // The dashboard hostname must still be a bare lower-case hostname, also in the wallet-url mode.
  refuses(walletUrlSettings({ EVM_RELAY_ADMIN_HOSTNAME: `https://${WORKER_HOST}` }), HOSTNAME_REFUSED);
  refuses(walletUrlSettings({ EVM_RELAY_ADMIN_HOSTNAME: WORKER_HOST.toUpperCase() }), HOSTNAME_REFUSED);
});

test('the wallet-url mode keeps every other dashboard rule', () => {
  refuses(walletUrlSettings({ EVM_RELAY_ACCESS_AUD: '' }), /all set or all empty\. Missing: EVM_RELAY_ACCESS_AUD$/);
  refuses(
    walletUrlSettings({ EVM_RELAY_ACCESS_TEAM_DOMAIN: 'http://127.0.0.1:8790' }),
    /EVM_RELAY_ACCESS_TEAM_DOMAIN must be https:\/\//
  );
});

test('the Worker accepts the local emulator team domain, and the release check does not', () => {
  assert.equal(worker.teamDomainKind('http://127.0.0.1:8790'), 'local');
  assert.equal(worker.teamDomainKind('http://localhost:8790'), 'local');
  assert.equal(worker.teamDomainKind('https://miden.cloudflareaccess.com'), 'cloudflare');
  assert.equal(worker.teamDomainKind('http://127.0.0.1'), null);
  assert.equal(worker.teamDomainKind('http://10.0.0.1:8790'), null);
});

test('renders no assets and no route while the dashboard is off', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const rendered = renderRelease(committed, validateRelease(env(), worker).vars);
  assert.equal(rendered.assets, undefined);
  assert.equal(rendered.routes, undefined);
  assert.equal(rendered.workers_dev, true);
  // The committed object keeps its assets.
  assert.equal(committed.assets.binding, 'ASSETS');
});

test('renders the custom domain, an absolute assets directory and the workers.dev URL with the dashboard on', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const release = validateRelease(env(adminSettings()), worker);
  const rendered = renderRelease(committed, release.vars, { admin: release.admin });
  assert.deepEqual(rendered.routes, [{ pattern: 'relay-admin.miden.example', custom_domain: true }]);
  assert.equal(rendered.workers_dev, true);
  assert.deepEqual(rendered.assets, {
    directory: join(SERVICE, 'admin-dist'),
    binding: 'ASSETS',
    run_worker_first: true
  });
  assert.equal(rendered.main, join(SERVICE, 'src/worker.ts'));
  assert.equal(rendered.vars.ACCESS_AUD, AUD);
  // The committed assets must make the Worker run first for every request: the gate is in the Worker.
  assert.equal(committed.assets.run_worker_first, true);
  assert.equal(committed.assets.not_found_handling, undefined);
});

test('renders the assets and the Access variables but no route with the dashboard on the wallet URL', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const release = validateRelease(env(walletUrlSettings()), worker);
  const rendered = renderRelease(committed, release.vars, { admin: release.admin });
  assert.equal(rendered.routes, undefined);
  assert.equal(rendered.route, undefined);
  assert.equal(rendered.workers_dev, true);
  assert.deepEqual(rendered.assets, {
    directory: join(SERVICE, 'admin-dist'),
    binding: 'ASSETS',
    run_worker_first: true
  });
  assert.equal(rendered.vars.ACCESS_TEAM_DOMAIN, 'https://miden.cloudflareaccess.com');
  assert.equal(rendered.vars.ACCESS_AUD, AUD);
  assert.equal(rendered.vars.ADMIN_EMAIL_DOMAIN, 'miden.team');
  assert.ok(!JSON.stringify(rendered).includes(KEY.slice(2)));
  assert.ok(!JSON.stringify(rendered).includes(SECRET_FRAGMENT));
});

test('refuses a dashboard release without the build of the page', () => {
  const directory = join(SERVICE, 'admin-dist');
  const all = new Set(DASHBOARD_BUILD_FILES.map(file => join(directory, file)));
  assert.doesNotThrow(() => checkDashboardBuild(directory, path => all.has(path)));
  // A new checkout: Git keeps only the empty folder.
  assert.throws(
    () => checkDashboardBuild(directory, () => false),
    /^Error: The dashboard build has no admin\/index\.html, admin\/signin\.html, admin\/signin\.js, admin\/style\.css in .*admin-dist\. Run "yarn admin:build" in services\/evm-relay\.$/
  );
  // One missing file is named alone.
  const noSignIn = path => all.has(path) && !path.endsWith('signin.js');
  assert.throws(() => checkDashboardBuild(directory, noSignIn), /has no admin\/signin\.js in /);
  // The committed config names the folder that the build writes to, and Git keeps that folder.
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  assert.equal(committed.assets.directory, './admin-dist');
  assert.ok(readdirSync(SERVICE).includes('admin-dist'));
  const ignore = readFileSync(join(SERVICE, '.gitignore'), 'utf8').split('\n');
  assert.ok(ignore.includes('admin-dist/*'));
  assert.ok(ignore.includes('!admin-dist/.gitkeep'));
});

test('refuses an unknown dashboard mode', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  assert.throws(
    () => renderRelease(committed, {}, { admin: { hostname: WORKER_HOST, mode: 'other' } }),
    /Unknown dashboard mode: other$/
  );
  assert.throws(() => dashboardStatus({ hostname: WORKER_HOST, mode: 'other' }), /Unknown dashboard mode: other$/);
  assert.throws(
    () => dashboardStatus({ provider: 'other', hostname: WORKER_HOST, mode: 'wallet-url' }),
    /Unknown dashboard provider: other$/
  );
});

test('refuses a config whose assets can be served around the Worker, or that already has a route', () => {
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  for (const assets of [
    undefined,
    { ...committed.assets, run_worker_first: false },
    { ...committed.assets, run_worker_first: ['/admin/api/*'] },
    { directory: committed.assets.directory, binding: 'ASSETS' },
    { ...committed.assets, binding: 'FILES' },
    { ...committed.assets, directory: '' }
  ]) {
    assert.throws(() => renderRelease({ ...committed, assets }, {}), /run_worker_first: true/);
  }
  assert.throws(
    () => renderRelease({ ...committed, routes: [{ pattern: 'x.example', custom_domain: true }] }, {}),
    /must have no route/
  );
  assert.throws(() => renderRelease({ ...committed, route: 'x.example/*' }, {}), /must have no route/);
});

/** The five settings of the google provider, all valid. */
const googleSettings = (overrides = {}) => ({
  EVM_RELAY_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID,
  EVM_RELAY_GOOGLE_CLIENT_SECRET: GOOGLE_CLIENT_SECRET,
  EVM_RELAY_ADMIN_SESSION_SECRET: SESSION_SECRET,
  EVM_RELAY_ADMIN_EMAIL_DOMAIN: 'miden.team',
  EVM_RELAY_ADMIN_HOSTNAME: 'relay-admin.miden.example',
  ...overrides
});
/** The google provider on the wallet URL: the hostname is the host of EVM_RELAY_URL. */
const googleWalletUrlSettings = (overrides = {}) => ({
  EVM_RELAY_URL: `https://${WORKER_HOST}`,
  ...googleSettings({ EVM_RELAY_ADMIN_HOSTNAME: WORKER_HOST }),
  ...overrides
});
/** True when the text holds no secret of the google provider and no relayer or RPC secret. */
const DASHBOARD_ASSETS = { directory: join(SERVICE, 'admin-dist'), binding: 'ASSETS', run_worker_first: true };
const holdsNoSecret = text =>
  !text.includes(GOOGLE_CLIENT_SECRET) &&
  !text.includes(SESSION_SECRET) &&
  !text.includes(KEY.slice(2)) &&
  !text.includes(SECRET_FRAGMENT);

test('the dashboard settings are the settings of both providers', () => {
  assert.deepEqual(GOOGLE_SETTINGS, [
    'EVM_RELAY_GOOGLE_CLIENT_ID',
    'EVM_RELAY_GOOGLE_CLIENT_SECRET',
    'EVM_RELAY_ADMIN_SESSION_SECRET',
    'EVM_RELAY_ADMIN_EMAIL_DOMAIN',
    'EVM_RELAY_ADMIN_HOSTNAME'
  ]);
  assert.deepEqual([...ADMIN_SETTINGS].sort(), [...new Set([...ACCESS_SETTINGS, ...GOOGLE_SETTINGS])].sort());
  assert.equal(ADMIN_SETTINGS.length, 7);
});

test('google at a custom domain: three variables, two secrets in the secrets file only, the route and the log', () => {
  const release = validateRelease(env(googleSettings()), worker);
  assert.deepEqual(release.admin, { provider: 'google', hostname: 'relay-admin.miden.example', mode: 'custom-domain' });
  assert.deepEqual(release.vars, {
    ALLOWED_ORIGINS: env().EVM_RELAY_ALLOWED_ORIGINS,
    DEPLOYMENT_REVISION: 'a'.repeat(40),
    GAS_MODE: 'sponsor',
    RELAY_CONFIG: env().EVM_RELAY_CONFIG,
    GOOGLE_CLIENT_ID,
    ADMIN_EMAIL_DOMAIN: 'miden.team',
    ADMIN_ORIGIN: 'https://relay-admin.miden.example'
  });
  assert.deepEqual(release.secrets, {
    RELAYER_PRIVATE_KEY: KEY,
    RPC_URL_8453: RPC_URL,
    GOOGLE_CLIENT_SECRET,
    ADMIN_SESSION_SECRET: SESSION_SECRET
  });
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const rendered = renderRelease(committed, release.vars, { admin: release.admin });
  assert.deepEqual(rendered.vars, release.vars);
  assert.deepEqual(rendered.routes, [{ pattern: 'relay-admin.miden.example', custom_domain: true }]);
  assert.equal(rendered.workers_dev, true);
  assert.deepEqual(rendered.assets, DASHBOARD_ASSETS);
  // The release copy holds no secret and no GOOGLE_OIDC_BASE.
  const copy = JSON.stringify(rendered);
  assert.ok(holdsNoSecret(copy));
  assert.ok(!copy.includes('GOOGLE_OIDC_BASE'));
  assert.ok(!copy.includes('GOOGLE_CLIENT_SECRET'));
  assert.ok(!copy.includes('ADMIN_SESSION_SECRET'));
  assert.ok(!Object.keys(release.secrets).includes('GOOGLE_OIDC_BASE'));
  // The Worker reads the deployed variables and secrets as the google provider with Google's own endpoints.
  const auth = worker.parseAdminAuth({ ...rendered.vars, ...release.secrets });
  assert.equal(auth.provider, 'google');
  assert.equal(auth.redirectUri, 'https://relay-admin.miden.example/admin/auth/callback');
  assert.equal(auth.oidc.authorize, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.loopback, false);
  const log = dashboardLog(release.admin);
  assert.deepEqual(log, [
    'Operator dashboard: on, Google sign-in, at https://relay-admin.miden.example/admin/',
    'Authorized redirect URI of the Google OAuth client: https://relay-admin.miden.example/admin/auth/callback'
  ]);
  assert.equal(dashboardStatus(release.admin), log[0]);
  assert.ok(holdsNoSecret(log.join('\n')));
});

test('google at the wallet URL: no route, the assets, the wallet origin as ADMIN_ORIGIN and the log', () => {
  const release = validateRelease(env(googleWalletUrlSettings()), worker);
  assert.deepEqual(release.admin, { provider: 'google', hostname: WORKER_HOST, mode: 'wallet-url' });
  assert.equal(release.vars.GOOGLE_CLIENT_ID, GOOGLE_CLIENT_ID);
  assert.equal(release.vars.ADMIN_EMAIL_DOMAIN, 'miden.team');
  assert.equal(release.vars.ADMIN_ORIGIN, `https://${WORKER_HOST}`);
  assert.equal(release.vars.ACCESS_TEAM_DOMAIN, undefined);
  assert.equal(release.vars.ACCESS_AUD, undefined);
  assert.equal(release.secrets.GOOGLE_CLIENT_SECRET, GOOGLE_CLIENT_SECRET);
  assert.equal(release.secrets.ADMIN_SESSION_SECRET, SESSION_SECRET);
  const committed = readWranglerConfig(join(SERVICE, 'wrangler.jsonc'));
  const rendered = renderRelease(committed, release.vars, { admin: release.admin });
  assert.equal(rendered.routes, undefined);
  assert.equal(rendered.route, undefined);
  assert.equal(rendered.workers_dev, true);
  assert.deepEqual(rendered.assets, DASHBOARD_ASSETS);
  assert.ok(holdsNoSecret(JSON.stringify(rendered)));
  assert.ok(!JSON.stringify(rendered).includes('GOOGLE_OIDC_BASE'));
  assert.deepEqual(dashboardLog(release.admin), [
    `Operator dashboard: on, Google sign-in, at the wallet URL https://${WORKER_HOST}/admin/`,
    `Authorized redirect URI of the Google OAuth client: https://${WORKER_HOST}/admin/auth/callback`
  ]);
});

test('google: refuses a partial set and names the missing settings', () => {
  for (const key of GOOGLE_SETTINGS) {
    refuses(googleSettings({ [key]: '' }), new RegExp(`all set or all empty\\. Missing: ${key}$`));
  }
  refuses(
    { EVM_RELAY_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID },
    new RegExp(
      'all set or all empty\\. Missing: EVM_RELAY_GOOGLE_CLIENT_SECRET, EVM_RELAY_ADMIN_SESSION_SECRET, ' +
        'EVM_RELAY_ADMIN_EMAIL_DOMAIN, EVM_RELAY_ADMIN_HOSTNAME$'
    )
  );
  refuses(
    { EVM_RELAY_ADMIN_SESSION_SECRET: SESSION_SECRET },
    new RegExp(
      'Missing: EVM_RELAY_GOOGLE_CLIENT_ID, EVM_RELAY_GOOGLE_CLIENT_SECRET, EVM_RELAY_ADMIN_EMAIL_DOMAIN, ' +
        'EVM_RELAY_ADMIN_HOSTNAME$'
    )
  );
});

test('refuses the settings of both providers and names them', () => {
  const both = new RegExp(
    '^Set the dashboard settings of one provider only: EVM_RELAY_ACCESS_TEAM_DOMAIN and EVM_RELAY_ACCESS_AUD ' +
      '\\(Cloudflare Access\\), or EVM_RELAY_GOOGLE_CLIENT_ID, EVM_RELAY_GOOGLE_CLIENT_SECRET and ' +
      'EVM_RELAY_ADMIN_SESSION_SECRET \\(Google sign-in\\)$'
  );
  refuses(googleSettings({ EVM_RELAY_ACCESS_AUD: AUD }), both);
  refuses(googleSettings({ EVM_RELAY_ACCESS_TEAM_DOMAIN: 'https://miden.cloudflareaccess.com' }), both);
  refuses(adminSettings({ EVM_RELAY_ADMIN_SESSION_SECRET: SESSION_SECRET }), both);
  refuses(adminSettings({ EVM_RELAY_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID }), both);
  refuses({ ...adminSettings(), ...googleSettings() }, both);
});

test('google: refuses a bad client id, client secret, session secret, email domain or hostname', () => {
  for (const bad of [
    '123456789012',
    'ABC.apps.googleusercontent.com',
    '.apps.googleusercontent.com',
    'x.apps.googleusercontent.com.evil.example',
    `https://${GOOGLE_CLIENT_ID}`
  ]) {
    refuses(
      googleSettings({ EVM_RELAY_GOOGLE_CLIENT_ID: bad }),
      /^EVM_RELAY_GOOGLE_CLIENT_ID must be the client id of a Google OAuth client: <id>\.apps\.googleusercontent\.com$/
    );
  }
  for (const bad of ['cd'.repeat(31), `${SESSION_SECRET}00`, 'zz'.repeat(32), `0x${'cd'.repeat(31)}`]) {
    refuses(
      googleSettings({ EVM_RELAY_ADMIN_SESSION_SECRET: bad }),
      /^EVM_RELAY_ADMIN_SESSION_SECRET must be 64 hex characters: make it with openssl rand -hex 32$/
    );
  }
  // The Worker's own parse checks the client secret, and its message names the variable only.
  for (const bad of ['with space', 'x'.repeat(257)]) {
    refuses(
      googleSettings({ EVM_RELAY_GOOGLE_CLIENT_SECRET: bad }),
      /^The Worker refuses the dashboard config: GOOGLE_CLIENT_SECRET must be printable ASCII/
    );
  }
  refuses(googleSettings({ EVM_RELAY_ADMIN_EMAIL_DOMAIN: '@miden.team' }), /EVM_RELAY_ADMIN_EMAIL_DOMAIN must be/);
  for (const bad of ['https://relay-admin.miden.example', 'relay-admin.miden.example:443', 'other.team.workers.dev']) {
    refuses(googleSettings({ EVM_RELAY_ADMIN_HOSTNAME: bad }), HOSTNAME_REFUSED);
  }
});

test('refuses GOOGLE_OIDC_BASE: the local stand-in of Google never reaches a deploy', () => {
  for (const key of ['GOOGLE_OIDC_BASE', 'EVM_RELAY_GOOGLE_OIDC_BASE']) {
    refuses(
      googleSettings({ [key]: 'http://127.0.0.1:8791' }),
      /^GOOGLE_OIDC_BASE is for local development only: a deploy must not set it$/
    );
    refuses({ [key]: 'http://127.0.0.1:8791' }, /^GOOGLE_OIDC_BASE is for local development only/);
  }
});

test('keeps the dashboard off when every setting of both providers is empty', () => {
  const release = validateRelease(env(Object.fromEntries(ADMIN_SETTINGS.map(key => [key, '']))), worker);
  assert.equal(release.admin, null);
  assert.deepEqual(dashboardLog(release.admin), ['Operator dashboard: off']);
  assert.deepEqual(release.secrets, { RELAYER_PRIVATE_KEY: KEY, RPC_URL_8453: RPC_URL });
});

test('the pull-request workflow runs for every directory outside the service that the Worker compiles', () => {
  const repo = join(SERVICE, '..', '..');
  const workflow = readFileSync(join(repo, '.github', 'workflows', 'evm-relay.yml'), 'utf8');
  const paths = [...workflow.matchAll(/^ {6}- '([^']+)'$/gm)].map(match => match[1]);
  const covered = file => paths.some(path => path.endsWith('/**') && file.startsWith(path.slice(0, -2)));
  const sources = readdirSync(join(SERVICE, 'src'), { recursive: true }).filter(file => file.endsWith('.ts'));
  const outside = new Set();
  for (const source of sources) {
    const absolute = join(SERVICE, 'src', source);
    for (const [, specifier] of readFileSync(absolute, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
      const target = relative(repo, resolve(dirname(absolute), specifier));
      if (!target.startsWith(`services${sep}evm-relay${sep}`)) outside.add(target.split(sep).join('/'));
    }
  }
  assert.ok(outside.size > 0);
  for (const target of outside) assert.ok(covered(`${target}/`), `no paths entry covers ${target}`);
});
