import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_SETTINGS,
  checkGasMode,
  configChainIds,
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
  // Deduct mode needs a fee recipient and at least one fee on each served chain.
  refuses({ EVM_RELAY_GAS_MODE: 'deduct' }, /Worker refuses the release config: .*feeRecipient is required/);
  refuses(
    { EVM_RELAY_GAS_MODE: 'deduct', EVM_RELAY_CONFIG: relayConfig({ 8453: chain() }, { feeRecipient: FEE_RECIPIENT }) },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.8453\.fees must name a token when GAS_MODE is deduct/
  );
  const deduct = chain({ fees: { [`0x${'00'.repeat(20)}`]: '10' } });
  const deductConfig = relayConfig({ 8453: deduct }, { feeRecipient: FEE_RECIPIENT });
  refuses(
    {
      EVM_RELAY_GAS_MODE: 'deduct',
      EVM_RELAY_CONFIG: deductConfig,
      EVM_RELAY_RPC_URLS: JSON.stringify({ 1: 'https://one.example', 8453: RPC_URL })
    },
    /Worker refuses the release config: RELAY_CONFIG\.chains\.1\.fees must name a token when GAS_MODE is deduct/
  );
  const release = validateRelease(env({ EVM_RELAY_GAS_MODE: 'deduct', EVM_RELAY_CONFIG: deductConfig }), worker);
  assert.equal(release.vars.GAS_MODE, 'deduct');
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
  assert.deepEqual(JSON.parse(committed.vars.RELAY_CONFIG), {
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    }
  });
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

test('the pull-request workflow runs for every directory outside the service that the Worker compiles', () => {
  const repo = join(SERVICE, '..', '..');
  const workflow = readFileSync(join(repo, '.github', 'workflows', 'evm-relay.yml'), 'utf8');
  const paths = [...workflow.matchAll(/^ {6}- '([^']+)'$/gm)].map(match => match[1]);
  assert.ok(paths.includes('package.json'), 'the root manifest must trigger relay checks');
  assert.ok(paths.includes('yarn.lock'), 'the root lockfile must trigger relay checks');
  assert.ok(paths.includes('.github/actions/yarn-install/**'), 'the install action must trigger relay checks');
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

test('the production relay deployment requires a main-branch preflight before entering its environment', () => {
  const repo = join(SERVICE, '..', '..');
  const workflow = readFileSync(join(repo, '.github', 'workflows', 'deploy-evm-relay.yml'), 'utf8');
  const deploy = workflow.match(/^  deploy:\n((?:^ {4}[^\n]*\n|^\n)*)/m)?.[1] ?? '';
  assert.ok(/^    needs: provenance$/m.test(deploy), 'deploy must depend on provenance');
  const provenance = workflow.match(/^  provenance:\n((?:^ {4}[^\n]*\n|^\n)*)/m)?.[1] ?? '';
  const trustedMain =
    "    if: github.repository == '0xMiden/wallet' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.event.repository.fork == false";
  assert.ok(provenance.split('\n').includes(trustedMain), 'provenance must run only for upstream main dispatch');
  assert.ok(deploy.split('\n').includes(trustedMain), 'deployment must run only for upstream main dispatch');
  assert.ok(!/^    environment:/m.test(provenance), 'provenance must run outside the deployment environment');
  assert.ok(!/\bsecrets\s*[.[]/.test(provenance), 'provenance must not read credentials');
  assert.ok(/^    environment: evm-relay-production$/m.test(deploy), 'deployment must keep its environment');
});

const mainBranch = { name: 'main', type: 'branch' };
const mainOnly = { total_count: 1, branch_policies: [mainBranch] };
const customBranchPolicy = { protected_branches: false, custom_branch_policies: true };
const productionEnvironment = {
  name: 'evm-relay-production',
  protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'Team', reviewer: { id: 1 } }] }],
  deployment_branch_policy: customBranchPolicy
};

test('the relay environment check accepts required reviewers and a single main branch policy', async () => {
  const { assertRelayEnvironment } = await import('./check-environment.mjs');
  assert.doesNotThrow(() => assertRelayEnvironment(productionEnvironment, mainOnly));
});

for (const [description, environment] of [
  ['a missing environment', null],
  ['a different environment name', { ...productionEnvironment, name: 'other' }],
  ['no protection rules', { ...productionEnvironment, protection_rules: [] }],
  [
    'an empty reviewer list',
    { ...productionEnvironment, protection_rules: [{ type: 'required_reviewers', reviewers: [] }] }
  ],
  ['a wait timer alone', { ...productionEnvironment, protection_rules: [{ type: 'wait_timer', wait_timer: 5 }] }],
  ['no deployment branch policy', { ...productionEnvironment, deployment_branch_policy: null }]
]) {
  test(`the relay environment check refuses ${description}`, async () => {
    const { assertRelayEnvironment } = await import('./check-environment.mjs');
    assert.throws(() => assertRelayEnvironment(environment, mainOnly), {
      message: 'The evm-relay-production environment is not protected for main.'
    });
  });
}

for (const [description, deploymentBranchPolicy] of [
  ['protected branches mode', { protected_branches: true, custom_branch_policies: false }],
  ['both branch policy flags enabled', { ...customBranchPolicy, protected_branches: true }],
  ['neither branch policy flag enabled', { ...customBranchPolicy, custom_branch_policies: false }],
  ['a non-boolean branch policy flag', { ...customBranchPolicy, protected_branches: 'false' }]
]) {
  test(`the relay environment check refuses ${description}`, async () => {
    const { assertRelayEnvironment } = await import('./check-environment.mjs');
    assert.throws(
      () =>
        assertRelayEnvironment({ ...productionEnvironment, deployment_branch_policy: deploymentBranchPolicy }, mainOnly),
      { message: 'The evm-relay-production environment is not protected for main.' }
    );
  });
}

for (const [description, policies] of [
  ['an additional branch', { total_count: 2, branch_policies: [mainBranch, { name: 'other', type: 'branch' }] }],
  ['a partial list of branch policies', { ...mainOnly, total_count: 2 }],
  ['a non-numeric policy count', { ...mainOnly, total_count: '1' }],
  ['a branch other than main', { ...mainOnly, branch_policies: [{ name: 'other', type: 'branch' }] }],
  ['a main tag', { ...mainOnly, branch_policies: [{ name: 'main', type: 'tag' }] }],
  ['a non-string policy type', { ...mainOnly, branch_policies: [{ name: 'main', type: 1 }] }],
  ['a policy with no type', { ...mainOnly, branch_policies: [{ name: 'main' }] }]
]) {
  test(`the relay environment check refuses ${description}`, async () => {
    const { assertRelayEnvironment } = await import('./check-environment.mjs');
    assert.throws(() => assertRelayEnvironment(productionEnvironment, policies), {
      message: 'The evm-relay-production environment is not protected for main.'
    });
  });
}
