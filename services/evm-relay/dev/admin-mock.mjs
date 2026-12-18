#!/usr/bin/env node
// A local stand-in for the operator dashboard routes of the Worker, for page work and screenshots. It serves the
// build of the dashboard page (admin-dist/, made by `yarn admin:build`) with the Worker's Content-Security-Policy and
// a fixture API with the wire shapes of src/admin/contract.ts. No dependency:
// `node services/evm-relay/dev/admin-mock.mjs [--port 8791]`, then open http://127.0.0.1:8791/admin/.
//
// For the dev server of the page, run this mock and `yarn admin:dev`: Vite serves the page on port 5174 and sends
// /admin/api, /admin/auth and /__mock to this mock.
// Every file has the CSP, and while the mock is signed out only the public files of the sign-in page (signin.html,
// signin.js, style.css) are served, as the gate of the Worker does (PUBLIC_FILES of src/admin/google.ts).
//
// Switches: add `?mock=<switch>` to the page URL; join more than one with commas (`?mock=sponsor,zero_gas`). A switch
// can have a value (`?mock=quote_error=no_route`). The mock reads the switches from the Referer of each API call. The
// page URL keeps its hash (`#configuration`): the browser does not send the hash.
//
// The data of the fixture (applied when a page load with a `mock` query resets the state):
//   healthy             no chain needs an operator: no unavailable chain, every gas level ok, no paused chain
//   zero_gas            Base has a gas balance of 0: critical, 0 relays left
//   gasmode_set         the gas mode starts with a dashboard value: Sponsor, set by operator-a 3 hours ago
//   gasmode_down        the gas mode starts with a dashboard value of Deduct that the deploy config cannot serve (an
//                       outage); the deploy mode is Sponsor and Deduct is not available
// The overview (each read):
//   sponsor             GAS_MODE of the deploy config is `sponsor`, and no batch ever paid a fee (no charges)
//   no_chains           the Worker serves no chain
//   all_unavailable     the Worker could not check any chain (each chain keeps its control)
//   no_stable           from the second overview read on, Base has no stablecoin (after a rebalance sold it)
//   overview_slow       the first overview read answers after 4 s (the first-load skeletons)
//   refresh_fail        the first overview answers, every later read answers 503
//   unauthorized        every API call answers 401 unauthorized
//   auth_access         the overview has `auth.provider: 'access'`: the header shows no Sign out
//   auth_absent         the overview has no `auth` field, as from a Worker older than Google sign-in (also no Sign out)
// The gas mode:
//   gasmode_old         the overview has no `gasMode` field and POST /admin/api/gas-mode answers 404, as from a Worker
//                       older than the gas mode setting
//   deduct_unavailable  the deploy mode is Sponsor and the deploy config has no value for Deduct: `deductAvailable`
//                       is false, and a write of `deduct` answers 400 invalid_request with `deductProblem`
//   gasmode_fail        every gas mode write answers 503 service_unavailable
//   gasmode_refuse      every gas mode write answers 400 invalid_request
//   gasmode_slow        every gas mode write answers after 6 s
// The transactions:
//   tx_fail             every transaction list read answers 503 service_unavailable
//   tx_slow             every transaction list read answers after 5 s
// The rebalance:
//   quote_changed       the first swap step answers 409 quote_changed
//   busy                the first POST /swap answers 409 busy with the id of a pending approve
//   price_check_failed  every quote answers 422 price_check_failed
//   quote_error=<code>  every quote fails with <code>: rate_limited (429, retryAfter 30), rpc_unavailable,
//                       price_unavailable, service_unavailable (503), internal_error (500), no_route (422),
//                       relayer_unfunded, insufficient_balance (409), any other code (400); `network` closes the
//                       connection with no answer, `shape` answers 200 with a body that the page cannot read
//   status_fail         every swap status read answers 503 service_unavailable
//   session_on_swap     every POST /swap answers 401 unauthorized
//   revert              the swap transaction reverts
//   slow                transactions take 25 s to be mined, not 6 s
// The gas bridge (ETH on Ethereum to the native coin of another chain, through NEAR Intents). Ethereum, Polygon, Base
// and Arbitrum One have `gasBridge: true`; the limit is 100 USD a bridge and NEAR Intents refuses less than 1 USD. The
// routes refuse a source chain that is not Ethereum with 400 unsupported_chain. The transfer is mined after 6 s (25 s
// with `slow`); the delivery then reads `waiting` for 6 s, `processing` for 8 s, then `delivered`. The fixture has one
// finished bridge (Ethereum to Polygon) as the newest row of Ethereum.
//   bridge_old          no `gasBridge` and no `maxBridgeUsd` fields, and the bridge routes answer 404, as from a Worker
//                       older than the gas bridge
//   bridge_off          every chain has `gasBridge: false` (NEAR Intents takes no coin)
//   bridge_no_source    Ethereum has `gasBridge: false`, so no bridge can start
//   bridge_error=<code> every bridge quote fails with <code> (the HTTP status of the Worker; any other code is 400);
//                       `network` closes the connection with no answer, `shape` answers 200 with a body that the page
//                       cannot read
//   bridge_post_error=<code>  every POST /admin/api/bridge fails with <code>; `network` closes the connection
//   bridge_quote_changed      the first POST /admin/api/bridge answers 409 quote_changed
//   bridge_revert       the transfer to the deposit address reverts
//   bridge_unknown      the first two status reads after the transfer answer `unknown`
//   bridge_refund       the delivery ends `refunded` (the ETH goes back to the relayer)
//   bridge_fail         the delivery ends `failed`
//   bridge_status_fail  every bridge status read answers 503 service_unavailable
//   session_on_swap also applies to POST /admin/api/bridge.
// The writes of the controls (pause, targets) and of the gas mode:
//   control_fail        every pause and targets write answers 503 service_unavailable
//   control_refuse      every pause and targets write answers 400 invalid_request
//   control_slow        every pause and targets write answers after 6 s
//   control_timeout     every pause, targets and gas mode write gets no answer (the page stops it after 30 s)
//   control_lost        every pause, targets and gas mode write is applied, then the connection closes with no answer
//   session_on_write    every pause, targets and gas mode write answers 401 unauthorized
//   control_null        the unavailable chain (Optimism) has `control: null`: its controls could not be read
//   control_absent      no chain has a `control` field, as from a Worker older than the controls
//   control_old         the controls have no `targets.rules`, as from a Worker older than the call rules
// The RPC endpoints (POST /admin/api/rpc; it answers after about 1.5 s, as the Worker checks the endpoint):
//   rpc_old             no chain has an `rpc` field and the route answers 404, as from a Worker older than the setting
//   rpc_fail            every endpoint write answers 503 service_unavailable
//   rpc_busy            every endpoint write answers 409 busy ("The chain has pending relays.")
//   rpc_slow            every endpoint write answers after 6 s more
//   rpc_refuse          every endpoint write answers 400 invalid_request
//   A URL whose host holds `wrongchain` answers 400 invalid_request (the endpoint answers for another chain), and a
//   host that holds `down` answers 502 rpc_unavailable. The mock keeps only the host and never sends a URL back.
//   The fixture: Base has an endpoint set here over its deploy endpoint (its reset goes back to the deploy endpoint);
//   Robinhood has only an endpoint set here (its reset removes the chain); the others use the deploy config. A chain
//   that the page adds joins the overview with no balance and no history.
// The change log (GET /admin/api/audit; about 60 seeded changes, and each write of the mock adds one):
//   audit_old           the route answers 404, as from a Worker older than the change log
//   audit_empty         the change log is empty
//   audit_fail          every change log read answers 503 service_unavailable
//   audit_more_fail     every read with a cursor ("Load more") answers 503 service_unavailable
//   audit_slow          every change log read answers after 4 s
//   not_logged          every write that the change log records answers `logged: false`
// The low-gas email alerts (the `alerts` field: alerts on, threshold 10, a sender connected 6 days ago):
//   alerts_old          no `alerts` field, and the alerts routes answer 404, as from a Worker older than the alerts
//   alerts_off          the operator starts with the alerts off
//   alerts_fail         every write of the alerts switch and of the disconnect answers 503 service_unavailable
//   alerts_unavailable  no sender is connected (`available: false`), the same as sender_none
//   sender_none         no sender is connected
//   sender_unsupported  the Worker cannot connect a sender (`senderSupported: false`, no Google sign-in)
//   sender_denied       GET /admin/auth/sender/login comes back with `?sender=denied`
//   sender_mismatch     GET /admin/auth/sender/login comes back with `?sender=mismatch`
//   test_fail           POST /admin/api/alerts/test answers 502 email_failed with the message of Gmail
//   test_limit          POST /admin/api/alerts/test answers 429 rate_limited (also after 5 test emails in an hour)
//   A connect and a disconnect add an entry to the change log. A connect while a sender exists comes back with
//   `?sender=failed`, as the Worker refuses a second sender.
//   Else GET /admin/auth/sender/login connects the operator of the mock and comes back at once with
//   `?sender=connected#configuration`. control_timeout, control_lost and session_on_write also apply to the
//   endpoint, alerts, disconnect and test email writes.
// Sign-in:
//   logout_fail         POST /admin/auth/logout answers 500
// With no switch the overview has `auth.provider: 'google'`, so the header shows Sign out, and the gas mode is Deduct
// from the deploy config. A page load with a `mock` query resets the one-time switches, the rebalance state, the
// controls and the gas mode.
//
// Google sign-in. The mock has no real session, only a signed-out flag:
// - POST /admin/auth/logout answers 204 and sets the flag. While it is set, GET /admin/ goes to /admin/signin and
//   every API call answers 401 unauthorized.
// - GET /admin/auth/login (the link of the sign-in page) clears the flag and goes to /admin/.
// - The sign-in page at /admin/signin?error=<code> shows the sentence of the code: denied, state, failed or domain.
//   Any other code shows no sentence.
// - To see a failed sign-in from the start, open /admin/signin?mock=signin_<code>: the next click on
//   "Sign in with Google" comes back to /admin/signin?error=<code>. /admin/auth/login?mock=signin_<code> does the
//   same with no click. The sign-in page sends no Referer, so this switch is a flag of the mock and not a Referer.
//
// The controls of the fixture. Every chain but Polygon has call rules (`rules: true`):
// - Ethereum, Optimism and Arbitrum One have the list of the deploy config. Optimism is unavailable but its control
//   answers (use `control_null` for the other case).
// - Base has a list set on the dashboard, with labels: 3 of its 5 contracts are allowed.
// - Arc is paused by an operator, and its stored list holds an address that no rule names now.
// - Robinhood has no call rule (an empty `deploy`), so it relays no call.
// - Polygon has `allowedTargets` (`rules: false`): its list takes the place of that list and can hold any address.
// On a rules chain the targets route refuses an address that no rule names, with the message of the Worker.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// ADMIN_OUT_DIR: another build folder than admin-dist/ (the same variable as in admin-app/vite.config.ts), so that
// two builds on one machine do not write to the same folder.
const REPO_ROOT = fileURLToPath(new URL('../admin-dist/', import.meta.url));
const ROOT = process.env.ADMIN_OUT_DIR ? join(process.env.ADMIN_OUT_DIR, sep) : REPO_ROOT;
const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8791;
/** The files under /admin/ that the Worker serves with no session. */
const PUBLIC_FILES = new Set(['signin.html', 'signin.js', 'style.css']);
const HOST = '127.0.0.1';
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

const OPERATOR = 'ops@miden.team';
const RELAYER = '0x7a3f2c19be5d4c0a8e61f2b7d93c5e04a1b891c2';
const REVISION = 'b4c1e9a07d3f2b6e81c0a5d97f34e2b1c6a8d0f3';
const LIMITS = {
  minSwapUsd: 5,
  slippageBps: 50,
  maxPriceDeviationBps: 300,
  lowRelaysLeft: 100,
  criticalRelaysLeft: 25,
  quoteSeconds: 30,
  maxBridgeUsd: 100
};
/** The chain that pays every gas bridge (BRIDGE_SOURCE_CHAIN_ID of src/admin/contract.ts). */
const BRIDGE_SOURCE_CHAIN_ID = 1;
/** The slippage of the minimum of a bridge quote (BRIDGE_SLIPPAGE_BPS of src/admin/contract.ts). */
const BRIDGE_SLIPPAGE_BPS = 100n;
/** The fee of NEAR Intents in the mock, in hundredths of a basis point (0.6 %). */
const BRIDGE_FEE = 6_000n;
/** The gas of the native transfer to the deposit address. */
const BRIDGE_TRANSFER_GAS = 21_000n;
/** The smallest bridge that NEAR Intents takes in the mock, in USD. */
const MIN_BRIDGE_USD = 1;
/** The fee token of a relay that pays in the native coin. */
const NATIVE = '0x0000000000000000000000000000000000000000';

// ---------------------------------------------------------------------------------------------------------------
// Deterministic fixture data.
// ---------------------------------------------------------------------------------------------------------------

let seed = 20261215;
function random() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

function hex(bytes) {
  let out = '0x';
  for (let i = 0; i < bytes; i += 1)
    out += Math.floor(random() * 256)
      .toString(16)
      .padStart(2, '0');
  return out;
}

/** @param {string} decimal @param {number} decimals */
function units(decimal, decimals) {
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole + fraction.padEnd(decimals, '0').slice(0, decimals));
}

const token = (address, symbol, balance, extra = {}) => ({
  token: address.toLowerCase(),
  symbol,
  decimals: 6,
  balance: units(balance, 6),
  stable: true,
  ...extra
});

/** The chains of the fixture, in chain id order. `swap` is null when a rebalance is possible. */
function freshChains() {
  return [
    {
      chainId: 1,
      name: 'Ethereum',
      explorer: 'https://etherscan.io',
      native: { symbol: 'ETH', decimals: 18, balance: units('0.31846', 18), price: 3412.55 },
      gasPriceWei: 3_440_000_000n,
      costSource: 'history',
      tokens: [
        token('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC', '1842.316512'),
        token('0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT', '3.204118', { resetAllowance: true })
      ],
      // Two stablecoin fee tokens.
      fees: ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0xdac17f958d2ee523a2206206994597c13d831ec7'],
      swap: null,
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      history: { count: 38, succeeded: 1204, reverted: 3, expired: 1, last24h: 86, spent: '0.77124' },
      // The source of every gas bridge.
      gasBridge: true
    },
    {
      chainId: 10,
      name: 'Optimism',
      explorer: 'https://optimistic.etherscan.io',
      unavailable: true
    },
    {
      chainId: 137,
      name: 'Polygon',
      explorer: 'https://polygonscan.com',
      native: { symbol: 'POL', decimals: 18, balance: units('0.7904', 18), price: 0.2184 },
      gasPriceWei: 64_500_000_000n,
      costSource: 'history',
      tokens: [token('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 'USDC', '268.410000')],
      fees: [NATIVE],
      swap: null,
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      history: { count: 30, succeeded: 2381, reverted: 9, expired: 2, last24h: 154, spent: '27.611' },
      gasBridge: true
    },
    {
      chainId: 4663,
      name: 'Robinhood',
      explorer: null,
      native: { symbol: 'ETH', decimals: 18, balance: units('0.04122', 18), price: 3412.55 },
      gasPriceWei: 101_000_000n,
      costSource: 'history',
      tokens: [token('0x9e6b10bfa3c62d10b1d7c2c1f6f1a9a50c2e7d41', 'USDC', '54.120000')],
      // The sponsor style: the relays of this chain charge no fee.
      fees: null,
      swap: 'no_uniswap',
      history: { count: 14, succeeded: 207, reverted: 0, expired: 0, last24h: 11, spent: '0.00381' }
    },
    {
      chainId: 5042,
      name: 'Arc',
      explorer: null,
      native: { symbol: 'USDC', decimals: 18, balance: units('412.551', 18), price: 1 },
      gasPriceWei: 50_500_000_000n,
      costSource: 'history',
      tokens: [],
      fees: [NATIVE],
      swap: 'native_is_stable',
      history: { count: 9, succeeded: 96, reverted: 1, expired: 0, last24h: 7, spent: '0.874' }
    },
    {
      chainId: 8453,
      name: 'Base',
      explorer: 'https://basescan.org',
      native: { symbol: 'ETH', decimals: 18, balance: units('0.002141', 18), price: 3412.55 },
      gasPriceWei: 655_000_000n,
      costSource: 'history',
      tokens: [token('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', '412.180044')],
      fees: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', NATIVE],
      swap: null,
      router: '0x2626664c2603336e57b271c5c0b26f421741e481',
      history: { count: 62, succeeded: 8412, reverted: 21, expired: 6, last24h: 412, spent: '0.98113' },
      pending: 2,
      gasBridge: true
    },
    {
      chainId: 42161,
      name: 'Arbitrum One',
      explorer: 'https://arbiscan.io',
      native: { symbol: 'ETH', decimals: 18, balance: units('0.09614', 18), price: 3412.55 },
      gasPriceWei: 16_480_000n,
      costSource: 'estimate',
      tokens: [token('0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'USDC', '96.400000')],
      fees: ['0xaf88d065e77c8cc2239327c5edb3a432268e5831'],
      swap: null,
      router: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
      history: { count: 0, succeeded: 0, reverted: 0, expired: 0, last24h: 0, spent: '0' },
      gasBridge: true
    }
  ];
}

/** The most targets that the dashboard can set, and the most characters of a label. src/admin/contract.ts. */
const MAX_TARGETS = 32;
const MAX_TARGET_LABEL = 40;
const TARGET_RE = /^0x[0-9a-f]{40}$/;
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}]/u;

/** Fixture contract addresses: generic values, not the real deployments. */
const AGGLAYER = '0x2a3dd3eb832af982ec71669e178424b10dca2ede';
const CIRCLE = '0x28b5a0e9c621a5badaa536219b3a228c8168cf5d';
const COMPACT = '0x00000000000000171ede64904551eedf3c6c9788';
const SPOKE = '0x09aea4b2242abc8bb4bb78d537a67a245a7bec64';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const USDC_MINTER = '0x1682ae6375c4e4a97e4b583bc394c861a46d8962';

/**
 * The deploy config of each chain. `rules`: the chain has call rules, and `deploy` is the distinct targets of its
 * rules. Else `deploy` is its `allowedTargets`.
 */
const DEPLOY = {
  1: { rules: true, deploy: [AGGLAYER, CIRCLE, COMPACT, SPOKE] },
  10: { rules: true, deploy: [CIRCLE, COMPACT, SPOKE] },
  137: {
    rules: false,
    deploy: ['0x5c7bcd6e7de5423a257d81b442095a1a6ced35c5', '0x9d39fc627a6d9d9f8c831c16995b209548cc3401']
  },
  4663: { rules: true, deploy: [] },
  5042: { rules: true, deploy: [CIRCLE, COMPACT, USDC_MINTER] },
  8453: { rules: true, deploy: [AGGLAYER, CIRCLE, COMPACT, SPOKE, PERMIT2] },
  42161: { rules: true, deploy: [AGGLAYER, CIRCLE, COMPACT, SPOKE, PERMIT2, USDC_MINTER] }
};

function freshControls(now) {
  const controls = new Map();
  for (const [key, config] of Object.entries(DEPLOY)) {
    controls.set(Number(key), {
      paused: false,
      pausedChange: null,
      source: 'deploy',
      list: null,
      change: null,
      rules: config.rules,
      deploy: config.deploy
    });
  }
  // Arc: paused by an operator 18 minutes ago. Its list was set before a deploy removed the rule of an address.
  Object.assign(controls.get(5042), {
    paused: true,
    pausedChange: { operator: 'operator-a@miden.team', at: now - 18 * 60_000 },
    source: 'dashboard',
    list: [
      { address: CIRCLE, label: 'Circle token messenger' },
      { address: COMPACT, label: null },
      { address: '0x3154cf16ccdb4c6d922629664174b904d80f2c35', label: 'Old bridge' }
    ],
    change: { operator: 'ops@miden.team', at: now - 9 * 86_400_000 }
  });
  // Base: a list set on the dashboard 2 hours ago, with labels. Two contracts of the rules are off. It was resumed
  // after a pause yesterday.
  Object.assign(controls.get(8453), {
    pausedChange: { operator: 'ops@miden.team', at: now - 26 * 3_600_000 },
    source: 'dashboard',
    list: [
      { address: AGGLAYER, label: 'Agglayer bridge' },
      { address: CIRCLE, label: 'Circle token messenger' },
      { address: COMPACT, label: 'The Compact' }
    ],
    change: { operator: 'ops@miden.team', at: now - 2 * 3_600_000 }
  });
  return controls;
}

/** The ChainControlView of a chain, as controlView of src/admin/routes/control.ts makes it. */
function controlView(control, context = switchesOf(null)) {
  const list = control.source === 'deploy' ? control.deploy.map(address => ({ address, label: null })) : control.list;
  const { source, rules, deploy, change } = control;
  const targets = { source, rules, list, deploy, change };
  // A Worker older than the call rules: no `rules`, and a null list for "any contract".
  if (context.on('control_old')) {
    return { paused: control.paused, pausedChange: control.pausedChange, targets: { source, list, deploy, change } };
  }
  return { paused: control.paused, pausedChange: control.pausedChange, targets };
}

const RELAY_GAS = 180_000n;
const FALLBACK_RELAY_GAS = 250_000n;
const OPERATORS = ['ops@miden.team', 'operator-a@miden.team', 'operator-b@miden.team'];

function buildHistory(chain, now) {
  const rows = [];
  let at = now - 4 * 60_000;
  let nonce = 4100 + Math.floor(random() * 900);
  let seq = 100_000;
  for (let i = 0; i < chain.history.count; i += 1) {
    at -= Math.floor((2 + random() * 38) * 60_000);
    const roll = random();
    // Every fourteenth row is a rebalance pair: an approve, then the swap a minute later.
    if (i % 14 === 6 && chain.tokens.length > 0 && chain.swap === null) {
      const stable = chain.tokens[0];
      const amountIn = units(String(150 + Math.floor(random() * 600)), stable.decimals);
      const operator = OPERATORS[Math.floor(random() * OPERATORS.length)];
      const minOut = quoteFor(chain, stable, amountIn).minAmountOut;
      const swapGas = 151_204n + BigInt(Math.floor(random() * 9000));
      const swapDetail = { token: stable.token, amountIn: amountIn.toString(), minAmountOut: minOut.toString() };
      rows.push(row(chain, 'swap', 'succeeded', chain.router, at, swapGas, nonce--, seq--, operator, swapDetail));
      at -= 70_000;
      const approveDetail = { token: stable.token, amountIn: amountIn.toString(), minAmountOut: null };
      rows.push(row(chain, 'approve', 'succeeded', stable.token, at, 46_120n, nonce--, seq--, operator, approveDetail));
      continue;
    }
    let state = 'succeeded';
    if (roll < 0.05) state = 'reverted';
    else if (roll < 0.07) state = 'expired';
    const gas = state === 'expired' ? 21_000n : 98_000n + BigInt(Math.floor(random() * 140_000));
    const relay = row(chain, 'relay', state, hex(20), at, gas, nonce--, seq--, null, null);
    // On Base, the fourth relay took less than its gas cost: the fee quote was too low for a fee spike.
    relay.charge = chargeFor(chain, gas, rows.length, chain.chainId === 8453 && rows.length === 3);
    rows.push(relay);
  }
  const pending = [];
  for (let i = 0; i < (chain.pending ?? 0); i += 1) {
    const created = now - (18 + i * 34) * 1000;
    const pendingRow = row(chain, 'relay', 'pending', hex(20), created, null, nonce + 2 - i, 200_000 + i, null, null);
    pendingRow.attempts = i + 1;
    pendingRow.charge = chargeFor(chain, 160_000n, i, false);
    pending.push(pendingRow);
  }
  return { rows, pending };
}

/**
 * The fee terms of a relay in deduct mode, or null for a chain that charges no fee (the sponsor style).
 * @param {bigint} gasUsed the gas of the mined transaction; an expired relay used only its cancel
 * @param {number} index picks the fee token, so a chain with two fee tokens has both
 * @param {boolean} underpaid the fee covers only a part of the gas
 */
function chargeFor(chain, gasUsed, index, underpaid) {
  if (!chain.fees) return null;
  const base = gasUsed < 50_000n ? 150_000n : gasUsed;
  const quotedGas = (base * BigInt(120 + Math.floor(random() * 15))) / 100n;
  const estimatedGas = (base * BigInt(105 + Math.floor(random() * 20))) / 100n;
  const estimatedCostWei = (estimatedGas * chain.gasPriceWei * 110n) / 100n;
  const markup = underpaid ? 55n : 115n;
  const feeWei = (quotedGas * chain.gasPriceWei * markup) / 100n;
  const token = chain.fees[index % chain.fees.length];
  let amount = feeWei;
  if (token !== NATIVE) {
    const priceMicros = BigInt(Math.round(chain.native.price * 1_000_000));
    amount = (feeWei * priceMicros) / 10n ** 18n;
  }
  return {
    token,
    amount: amount.toString(),
    quotedGas: quotedGas.toString(),
    estimatedGas: estimatedGas.toString(),
    estimatedCostWei: estimatedCostWei.toString()
  };
}

/**
 * The fee totals of a chain since its Sender started to count. The fixture holds a few dozen rows of thousands of
 * relays, so the totals scale the sums of the rows up to the relay counts.
 */
function chargeTotals(chain, history) {
  const final = history.rows.filter(item => item.charge !== null && item.finishedAt !== null);
  if (!chain.fees || final.length === 0) return { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] };
  const total = chain.history.succeeded + chain.history.reverted + chain.history.expired;
  const scale = (/** @type {bigint} */ value) => (value * BigInt(total)) / BigInt(final.length);
  let estimated = 0n;
  let used = 0n;
  const taken = new Map();
  for (const item of final) {
    estimated += BigInt(item.charge.estimatedCostWei);
    used += BigInt(item.feeWei ?? '0');
    if (item.state === 'succeeded') {
      taken.set(item.charge.token, (taken.get(item.charge.token) ?? 0n) + BigInt(item.charge.amount));
    }
  }
  return {
    relays: total,
    estimatedCostWei: scale(estimated).toString(),
    usedCostWei: scale(used).toString(),
    taken: [...taken].map(([token, amount]) => ({ token, amount: scale(amount).toString() }))
  };
}

function row(chain, kind, state, to, finishedAt, gasUsed, nonce, seq, operator, detail) {
  const createdAt = finishedAt - Math.floor((4 + random() * 20) * 1000);
  const pending = state === 'pending';
  // A fee replacement raises the price a little; the mean stays near the chain's gas price.
  const price = (chain.gasPriceWei * BigInt(90 + Math.floor(random() * 25))) / 100n;
  return {
    seq,
    id: hex(32),
    kind,
    state,
    evmAddress: to.toLowerCase(),
    txHash: hex(32),
    nonce,
    attempts: state === 'expired' ? 2 : random() < 0.08 ? 2 : 1,
    createdAt: pending ? finishedAt : createdAt,
    finishedAt: pending ? null : finishedAt,
    gasUsed: gasUsed === null ? null : gasUsed.toString(),
    feeWei: gasUsed === null ? null : (gasUsed * price).toString(),
    operator,
    detail,
    charge: null
  };
}

// ---------------------------------------------------------------------------------------------------------------
// State.
// ---------------------------------------------------------------------------------------------------------------

let chains;
/** @typedef {ReturnType<typeof row>} Row */
/** @type {Map<number, { rows: Row[], pending: Row[] }>} */
let histories;
/** @type {Map<string, bigint>} allowance per chain and token */
let allowances;
/** @type {Map<string, any>} the operator jobs, by id */
let jobs;
/**
 * The gas bridges of the mock, by deposit address. `minedAt` is the time the transfer was mined (null before). The
 * delivery moves from `waiting` to `processing` to its end state on the clock from `minedAt`.
 * @type {Map<string, any>}
 */
let bridges;
/** @type {Map<number, any>} the run-time controls of each chain */
let controls;
const consumed = new Set();
let overviewReads = 0;
/** True after a sign-out, until the next sign-in. */
let signedOut = false;
/** The `error` code that the next GET /admin/auth/login sends back to the sign-in page, or null for a sign-in. */
let nextLoginError = null;

/** The gas mode that an operator set on the dashboard: `mode` null is no value (GAS_MODE applies). */
let gasMode = { mode: null, change: null };

// ---------------------------------------------------------------------------------------------------------------
// RPC endpoints, the change log and the email alerts.
// ---------------------------------------------------------------------------------------------------------------

/**
 * The endpoint of each served chain: `deploy`, the host of the deploy config (null: none); `dashboard`, the endpoint
 * that an operator set here (null: none). The mock keeps only hosts: like the Worker, it never sends a URL back, and
 * it does not keep the URLs that the page sends.
 * @type {Map<number, { deploy: string | null, dashboard: { host: string, change: { by: string, at: number } } | null }>}
 */
let rpcs;
/** The change log, newest first. @type {any[]} */
let audit;
let auditCounter = 0;
/** The alerts: the choice of the operator of the mock, and the sender. */
let alerts;
/** The times of the test emails of the last hour. */
let testEmails = [];

/** The names of chains that the page can add, as the chain table of the Worker has them. */
const KNOWN_CHAINS = { 59144: 'Linea', 324: 'zkSync Era', 534352: 'Scroll', 81457: 'Blast', 130: 'Unichain' };

function freshRpcs(now) {
  const map = new Map([
    [1, { deploy: 'eth-mainnet.g.alchemy.com', dashboard: null }],
    [10, { deploy: 'opt-mainnet.g.alchemy.com', dashboard: null }],
    [137, { deploy: 'polygon-rpc.com', dashboard: null }],
    // Robinhood: only the dashboard serves it, so its reset removes the chain.
    [
      4663,
      {
        deploy: null,
        dashboard: {
          host: 'rpc.mainnet.chain.robinhood.com',
          change: { by: 'operator-b@miden.team', at: now - 5 * 86_400_000 }
        }
      }
    ],
    [5042, { deploy: 'rpc.arc.network', dashboard: null }],
    // Base: an endpoint set here over the endpoint of the deploy config.
    [
      8453,
      {
        deploy: 'mainnet.base.org',
        dashboard: {
          host: 'base-mainnet.g.alchemy.com',
          change: { by: 'operator-a@miden.team', at: now - 2 * 86_400_000 }
        }
      }
    ],
    [42161, { deploy: 'arb1.arbitrum.io', dashboard: null }]
  ]);
  return map;
}

/** The RpcView of a chain, as the Worker makes it. */
function rpcView(chainId) {
  const entry = rpcs.get(chainId);
  if (!entry) return null;
  if (entry.dashboard !== null) {
    return {
      host: entry.dashboard.host,
      source: 'dashboard',
      hasDeploy: entry.deploy !== null,
      change: entry.dashboard.change
    };
  }
  if (entry.deploy === null) return null;
  return { host: entry.deploy, source: 'deploy', hasDeploy: true, change: null };
}

/** Add one entry to the change log, newest first. The Worker keeps the newest 1000. */
function logChange(entry, at = Date.now()) {
  auditCounter += 1;
  audit.unshift({
    id: `audit-${String(auditCounter).padStart(5, '0')}`,
    at,
    by: OPERATOR,
    chainId: null,
    chainName: null,
    before: null,
    after: null,
    details: [],
    ...entry
  });
  if (audit.length > 1000) audit.length = 1000;
}

/** `logged` of a write answer: false with `not_logged`. */
function loggedOf(context) {
  return !context.on('not_logged');
}

/** About 60 changes over 12 days, of every action, by three operators. */
function freshAudit(now) {
  audit = [];
  auditCounter = 0;
  const names = {
    1: 'Ethereum',
    10: 'Optimism',
    137: 'Polygon',
    4663: 'Robinhood',
    5042: 'Arc',
    8453: 'Base',
    42161: 'Arbitrum One'
  };
  const ids = Object.keys(names).map(Number);
  const hosts = ['mainnet.base.org', 'base-mainnet.g.alchemy.com', 'base.llamarpc.com', 'rpc.ankr.com'];
  const seeded = [];
  // From about 12 days ago to 20 minutes ago, in order.
  const times = [];
  let back = now - 20 * 60_000;
  for (let i = 0; i < 60; i += 1) {
    times.unshift(back);
    back -= Math.floor((2.5 + random() * 4.5) * 3_600_000);
  }
  for (let i = 0; i < 60; i += 1) {
    const at = times[i];
    const chainId = ids[i % ids.length];
    const chainName = names[chainId];
    const by = OPERATORS[(i * 7) % OPERATORS.length];
    const base = { at, by, chainId, chainName };
    switch (i % 9) {
      case 0:
        seeded.push({ ...base, action: 'chain_paused', before: 'running', after: 'paused' });
        break;
      case 1:
        seeded.push({ ...base, action: 'chain_resumed', before: 'paused', after: 'running' });
        break;
      case 2:
        seeded.push({
          ...base,
          action: 'targets_set',
          before: '5 contracts',
          after: '3 contracts',
          details: [`+ ${AGGLAYER} Agglayer bridge`, `+ ${CIRCLE} Circle token messenger`, `- ${SPOKE}`, `- ${PERMIT2}`]
        });
        break;
      case 3:
        seeded.push({ ...base, action: 'targets_reset', before: '3 contracts', after: '5 contracts' });
        break;
      case 4:
        seeded.push({
          ...base,
          chainId: null,
          chainName: null,
          action: 'gas_mode_set',
          before: i % 2 === 0 ? 'deduct' : 'sponsor',
          after: i % 2 === 0 ? 'sponsor' : 'deduct'
        });
        break;
      case 5:
        seeded.push({
          ...base,
          chainId: null,
          chainName: null,
          action: 'gas_mode_reset',
          before: 'sponsor',
          after: 'deduct'
        });
        break;
      case 6:
        seeded.push({
          ...base,
          action: 'rpc_set',
          before: hosts[i % hosts.length],
          after: hosts[(i + 1) % hosts.length],
          details: [`eth_chainId answered ${chainId}`, 'Checked in 412 ms']
        });
        break;
      case 7:
        seeded.push({
          ...base,
          chainId: 59144,
          chainName: 'Linea',
          action: 'rpc_removed',
          before: 'linea-mainnet.infura.io'
        });
        break;
      default:
        seeded.push({
          ...base,
          action: 'rebalance_started',
          after: `${150 + i * 7} USDC`,
          details: ['Step: approve', 'Pool fee: 0.05 %']
        });
    }
  }
  // One action of a newer Worker: the page shows its raw name.
  seeded.splice(20, 0, {
    at: seeded[20].at - 60_000,
    by: 'operator-b@miden.team',
    chainId: 8453,
    chainName: 'Base',
    action: 'fee_cap_set',
    before: '0.50',
    after: '0.75'
  });
  // The alert sender: the Worker removed a sender that Google refused, then operator-a connected an account.
  seeded.push(
    {
      at: now - 8 * 86_400_000,
      by: 'relay',
      chainId: null,
      chainName: null,
      action: 'alert_sender_disconnected',
      before: 'operator-b@miden.team',
      details: ['Google refused the permission.']
    },
    {
      at: now - 6 * 86_400_000,
      by: 'operator-a@miden.team',
      chainId: null,
      chainName: null,
      action: 'alert_sender_connected',
      after: 'operator-a@miden.team'
    }
  );
  seeded.sort((a, b) => a.at - b.at);
  for (const entry of seeded) logChange(entry, entry.at);
}

function freshAlerts(context, now) {
  const supported = !context.on('sender_unsupported');
  const connected = supported && !context.on('sender_none') && !context.on('alerts_unavailable');
  return {
    enabled: !context.on('alerts_off'),
    supported,
    sender: connected ? { email: 'operator-a@miden.team', at: now - 6 * 86_400_000 } : null
  };
}

/** The AlertsView of the operator of the mock. */
function alertsView() {
  return {
    available: alerts.sender !== null,
    enabled: alerts.enabled,
    thresholdRelays: 10,
    email: OPERATOR,
    sender: alerts.sender,
    senderSupported: alerts.supported
  };
}

/** A new served chain: no balance, no history, no tokens, the controls of the deploy config (none). */
function newChain(chainId) {
  const chain = {
    chainId,
    name: KNOWN_CHAINS[chainId] ?? `Chain ${chainId}`,
    explorer: null,
    native: { symbol: 'ETH', decimals: 18, balance: 0n, price: 3412.55 },
    gasPriceWei: 40_000_000n,
    costSource: 'estimate',
    tokens: [],
    fees: [NATIVE],
    swap: 'no_uniswap',
    history: { count: 0, succeeded: 0, reverted: 0, expired: 0, last24h: 0, spent: '0' }
  };
  chains.push(chain);
  histories.set(chainId, { rows: [], pending: [] });
  controls.set(chainId, {
    paused: false,
    pausedChange: null,
    source: 'deploy',
    list: null,
    change: null,
    rules: true,
    deploy: []
  });
  return chain;
}

/** The host of a URL that the page sent, with the checks of the Worker. Each message names no part of the URL. */
function checkedHost(value) {
  if (typeof value !== 'string' || value.length === 0)
    throw apiError(400, 'invalid_request', 'url must be a string or null.');
  if (value.length > 2048) throw apiError(400, 'invalid_request', 'The URL is longer than 2048 characters.');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw apiError(400, 'invalid_request', 'The URL is not valid.');
  }
  if (url.protocol !== 'https:') throw apiError(400, 'invalid_request', 'The endpoint must use https.');
  if (url.username !== '' || url.password !== '') {
    throw apiError(400, 'invalid_request', 'The URL must not hold a user name or a password.');
  }
  const host = url.hostname.toLowerCase();
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^[\d.]+$/.test(host) ||
    host.startsWith('[')
  ) {
    throw apiError(400, 'invalid_request', 'The endpoint must have a public host name.');
  }
  return host;
}

/** POST /admin/api/rpc. Set, add, reset or remove the endpoint of a chain. */
async function rpcRoute(request, response, context) {
  if (context.on('rpc_old')) throw apiError(404, 'not_found', 'No such route.');
  const body = await readBody(request);
  await writeSwitches(context, 'rpc');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError(400, 'invalid_request', 'The body must be a JSON object.');
  }
  const extra = Object.keys(body).filter(key => key !== 'chainId' && key !== 'url');
  if (extra.length > 0) throw apiError(400, 'invalid_request', `Unknown field: ${extra[0]}.`);
  if (!Number.isSafeInteger(body.chainId) || body.chainId <= 0) {
    throw apiError(400, 'invalid_request', 'chainId must be a positive integer.');
  }
  if (!('url' in body)) throw apiError(400, 'invalid_request', 'url is missing.');
  const chainId = body.chainId;
  const chain = chainById(chainId);
  // The Worker checks the endpoint with eth_chainId: about 1.5 s.
  await new Promise(resolve => setTimeout(resolve, 1500));
  if (context.on('rpc_busy')) throw apiError(409, 'busy', 'The chain has pending relays.');
  if (body.url === null) {
    const entry = rpcs.get(chainId);
    if (!chain || !entry || entry.dashboard === null) {
      throw apiError(400, 'invalid_request', 'The chain has no endpoint set on the dashboard.');
    }
    const before = entry.dashboard.host;
    entry.dashboard = null;
    let rpc = rpcView(chainId);
    if (rpc === null) {
      // No deploy endpoint: the Worker stops serving the chain.
      chains = chains.filter(item => item.chainId !== chainId);
      histories.delete(chainId);
      rpcs.delete(chainId);
      rpc = null;
    }
    logChange({ chainId, chainName: chain.name, action: 'rpc_removed', before, after: rpc === null ? null : rpc.host });
    return answerWrite(response, context, { chainId, rpc, logged: loggedOf(context) });
  }
  const host = checkedHost(body.url);
  if (host.includes('wrongchain')) {
    throw apiError(400, 'invalid_request', `The endpoint answers for chain 1, not chain ${chainId}.`);
  }
  if (host.includes('down')) throw apiError(502, 'rpc_unavailable', 'The endpoint did not answer eth_chainId.');
  const served = chain ?? newChain(chainId);
  const entry = rpcs.get(chainId) ?? { deploy: null, dashboard: null };
  const before = rpcView(chainId)?.host ?? null;
  entry.dashboard = { host, change: { by: OPERATOR, at: Date.now() } };
  rpcs.set(chainId, entry);
  logChange({
    chainId,
    chainName: served.name,
    action: 'rpc_set',
    before,
    after: host,
    details: [`eth_chainId answered ${chainId}`, ...(chain ? [] : ['The Worker serves this chain now.'])]
  });
  return answerWrite(response, context, { chainId, rpc: rpcView(chainId), logged: loggedOf(context) });
}

/** GET /admin/api/audit: the newest entries first, `limit` at a time, after the opaque `cursor`. */
async function auditRoute(url, context) {
  if (context.on('audit_old')) throw apiError(404, 'not_found', 'No such route.');
  if (context.on('audit_slow')) await new Promise(resolve => setTimeout(resolve, 4000));
  const cursor = url.searchParams.get('cursor');
  if (context.on('audit_fail') || (context.on('audit_more_fail') && cursor !== null)) {
    throw apiError(503, 'service_unavailable', 'The Worker could not read the change log.');
  }
  const limit = Number(url.searchParams.get('limit') ?? '25');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw apiError(400, 'invalid_request', 'limit must be an integer from 1 to 100.');
  }
  const entries = context.on('audit_empty') ? [] : audit;
  let start = 0;
  if (cursor !== null) {
    const id = Buffer.from(cursor, 'base64url').toString('utf8');
    const index = entries.findIndex(entry => entry.id === id);
    if (index === -1) throw apiError(400, 'invalid_request', 'The cursor is not valid.');
    start = index + 1;
  }
  const page = entries.slice(start, start + limit);
  const last = page[page.length - 1];
  const more = start + limit < entries.length && last !== undefined;
  return { entries: page, nextCursor: more ? Buffer.from(last.id, 'utf8').toString('base64url') : null };
}

/** The checks of an alerts route: an old Worker, the body keys. */
async function alertsBodyOf(request, context, keys, kind) {
  if (context.on('alerts_old')) throw apiError(404, 'not_found', 'No such route.');
  const body = await readBody(request);
  await writeSwitches(context, kind);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError(400, 'invalid_request', 'The body must be a JSON object.');
  }
  const extra = Object.keys(body).filter(key => !keys.includes(key));
  if (extra.length > 0) throw apiError(400, 'invalid_request', `Unknown field: ${extra[0]}.`);
  return body;
}

/** POST /admin/api/alerts: the choice of the signed-in operator. Not in the change log. */
async function alertsRoute(request, response, context) {
  const body = await alertsBodyOf(request, context, ['enabled'], 'alerts');
  if (typeof body.enabled !== 'boolean') throw apiError(400, 'invalid_request', 'enabled must be true or false.');
  alerts.enabled = body.enabled;
  return answerWrite(response, context, { alerts: alertsView() });
}

/** POST /admin/api/alerts/sender: disconnect the sender. */
async function senderRoute(request, response, context) {
  const body = await alertsBodyOf(request, context, ['connected'], 'alerts');
  if (body.connected !== false) throw apiError(400, 'invalid_request', 'connected must be false.');
  if (alerts.sender !== null) {
    logChange({ action: 'alert_sender_disconnected', before: alerts.sender.email });
  }
  alerts.sender = null;
  return answerWrite(response, context, { alerts: alertsView() });
}

/** POST /admin/api/alerts/test: one test email from the sender to the signed-in operator. */
async function testEmailRoute(request, response, context) {
  const body = await alertsBodyOf(request, context, [], 'email');
  if (Object.keys(body).length > 0) throw apiError(400, 'invalid_request', 'The body must be {}.');
  await new Promise(resolve => setTimeout(resolve, 1200));
  if (alerts.sender === null) throw apiError(400, 'invalid_request', 'No sender is connected.');
  // At most 5 test emails per operator per hour.
  const hourAgo = Date.now() - 3_600_000;
  testEmails = testEmails.filter(at => at > hourAgo);
  if (context.on('test_limit') || testEmails.length >= 5) {
    throw apiError(429, 'rate_limited', 'At most 5 test emails per operator per hour.');
  }
  testEmails.push(Date.now());
  if (context.on('test_fail')) {
    throw apiError(502, 'email_failed', 'Gmail answered 403: the permission to send was taken back.');
  }
  return sendJson(response, 200, { sent: true });
}

/** The gas mode at the start: no dashboard value, or the value of `gasmode_set` or `gasmode_down`. */
function freshGasMode(context, now) {
  const by = 'operator-a@miden.team';
  if (context.on('gasmode_down')) return { mode: 'deduct', change: { by, at: now - 40 * 60_000 } };
  if (context.on('gasmode_set')) return { mode: 'sponsor', change: { by, at: now - 3 * 3_600_000 } };
  return { mode: null, change: null };
}

/** The fixture with the data switches of the page load: `healthy` and `zero_gas`. */
function shapeFixture(context) {
  if (context.on('healthy')) {
    chains = chains.filter(chain => !chain.unavailable);
    for (const chain of chains) {
      const enough = costPerRelay(chain) * 600n;
      if (chain.native.balance < enough) chain.native.balance = enough;
    }
    for (const control of controls.values()) control.paused = false;
  }
  if (context.on('zero_gas')) {
    const base = chainById(8453);
    if (base) base.native.balance = 0n;
  }
}

/** @param {ReturnType<typeof switchesOf>} context the switches of the page load */
function reset(context = switchesOf(null)) {
  signedOut = false;
  seed = 20261215;
  const now = Date.now();
  controls = freshControls(now);
  chains = freshChains();
  histories = new Map();
  for (const chain of chains) {
    if (!chain.unavailable) histories.set(chain.chainId, buildHistory(chain, now));
  }
  allowances = new Map();
  // USDT on Ethereum keeps a small old allowance, so its rebalance needs a reset first.
  allowances.set('1:0xdac17f958d2ee523a2206206994597c13d831ec7', 1_000_000n);
  jobs = new Map();
  bridges = new Map();
  consumed.clear();
  overviewReads = 0;
  gasMode = freshGasMode(context, now);
  rpcs = freshRpcs(now);
  alerts = freshAlerts(context, now);
  shapeFixture(context);
  // After the histories, so the seeded change log does not change the other fixture data.
  freshAudit(now);
  // Last, with no random value, so the other fixture data stays the same.
  seedBridgeRow(now);
}

/** A finished gas bridge from Ethereum to Polygon, 3 minutes ago: the newest row of Ethereum. */
function seedBridgeRow(now) {
  const history = histories.get(BRIDGE_SOURCE_CHAIN_ID);
  const ethereum = chainById(BRIDGE_SOURCE_CHAIN_ID);
  if (!history || !ethereum) return;
  const depositAddress = '0x4b1d9c0e5a7f2386d1e0b4c9a8f7e6d5c4b3a291';
  const finishedAt = now - 3 * 60_000;
  history.rows.unshift({
    seq: 100_001,
    id: `0x${'b1'.repeat(32)}`,
    kind: 'bridge',
    state: 'succeeded',
    evmAddress: depositAddress,
    txHash: `0x${'e7'.repeat(32)}`,
    nonce: 5100,
    attempts: 1,
    createdAt: finishedAt - 14_000,
    finishedAt,
    gasUsed: BRIDGE_TRANSFER_GAS.toString(),
    feeWei: (BRIDGE_TRANSFER_GAS * ethereum.gasPriceWei).toString(),
    operator: 'operator-a@miden.team',
    detail: {
      toChainId: 137,
      amountIn: units('0.02', 18).toString(),
      minAmountOut: units('306.21', 18).toString(),
      depositAddress
    },
    charge: null
  });
}
reset();

function chainById(chainId) {
  return chains.find(chain => chain.chainId === chainId) ?? null;
}

/** The native price, with a slow drift so that quotes move a little between reads. */
function livePrice(chain) {
  return chain.native.price * (1 + Math.sin(Date.now() / 47_000) * 0.0004);
}

function spentWeiOf(chain) {
  return chain.spentWei ?? units(chain.history.spent, 18);
}

function costPerRelay(chain) {
  return chain.gasPriceWei * (chain.costSource === 'history' ? RELAY_GAS : FALLBACK_RELAY_GAS);
}

function quoteFor(chain, stable, amountIn) {
  const priceMicros = BigInt(Math.round(livePrice(chain) * 1_000_000));
  // amountIn is in 6-decimal USD; the reference output is amountIn / price, in wei.
  const referenceOut = (amountIn * 10n ** BigInt(18 - stable.decimals) * 1_000_000n) / priceMicros;
  const poolFee = 500;
  // The pool fee and a little price impact for a large sale.
  const impactBps = amountIn > 1_000_000_000n ? 6n : 2n;
  const amountOut = (referenceOut * (1_000_000n - BigInt(poolFee) - impactBps * 100n)) / 1_000_000n;
  const minAmountOut = (amountOut * (10_000n - BigInt(LIMITS.slippageBps))) / 10_000n;
  const deviationBps = Number(((amountOut - referenceOut) * 10_000n) / referenceOut);
  return { referenceOut, amountOut, minAmountOut, poolFee, deviationBps };
}

function stepsFor(chain, stable, amountIn) {
  const allowance = allowances.get(`${chain.chainId}:${stable.token}`) ?? 0n;
  if (allowance >= amountIn) return ['swap'];
  if (allowance > 0n && stable.resetAllowance) return ['reset', 'approve', 'swap'];
  return ['approve', 'swap'];
}

function jobSeconds(context) {
  return context.on('slow') ? 25 : 6;
}

/** Move the operator jobs that are due to their final state, and apply their effect. */
function settleJobs() {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.state !== 'pending' || now < job.doneAt) continue;
    job.state = job.finalState;
    const chain = chainById(job.chainId);
    const history = histories.get(job.chainId);
    let gasUsed = 46_120n;
    if (job.kind === 'swap') gasUsed = 153_880n;
    if (job.kind === 'bridge') gasUsed = BRIDGE_TRANSFER_GAS;
    const fee = gasUsed * chain.gasPriceWei;
    chain.native.balance -= fee;
    if (job.state === 'succeeded' && job.kind === 'bridge') {
      // The deposit left the relayer; NEAR Intents delivers on the clock of bridgeStatus.
      chain.native.balance -= job.amountIn;
      const bridge = bridges.get(job.depositAddress);
      if (bridge) bridge.minedAt = now;
    } else if (job.state === 'succeeded') {
      const stable = chain.tokens.find(item => item.token === job.token);
      const key = `${job.chainId}:${job.token}`;
      if (job.step === 'reset') allowances.set(key, 0n);
      if (job.step === 'approve') allowances.set(key, job.amountIn);
      if (job.step === 'swap' && stable) {
        stable.balance -= job.amountIn;
        chain.native.balance += job.amountOut;
        allowances.set(key, 0n);
      }
    }
    const index = history.pending.findIndex(item => item.id === job.id);
    const pendingRow = index === -1 ? null : history.pending.splice(index, 1)[0];
    if (pendingRow) {
      pendingRow.state = job.state;
      pendingRow.finishedAt = now;
      pendingRow.gasUsed = gasUsed.toString();
      pendingRow.feeWei = fee.toString();
      pendingRow.seq = 300_000 + jobs.size;
      history.rows.unshift(pendingRow);
    }
    chain.spentWei = spentWeiOf(chain) + fee;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------------------------------------------

/** The `control` field of an overview chain, with the switches applied; undefined leaves the field out. */
function controlField(chain, context) {
  if (context.on('control_absent')) return undefined;
  if (chain.unavailable && context.on('control_null')) return null;
  return controlView(controls.get(chain.chainId), context);
}

/** The `auth` field of the overview; undefined leaves the field out, as an older Worker does. */
function authField(context) {
  if (context.on('auth_access')) return { provider: 'access' };
  if (context.on('auth_absent')) return undefined;
  return { provider: 'google' };
}

/** GAS_MODE of the deploy config. A deploy config with no value for `deduct` has `sponsor`. */
function deployGasMode(context) {
  return context.on('sponsor') || context.on('deduct_unavailable') || context.on('gasmode_down') ? 'sponsor' : 'deduct';
}

/** The sentence of a deploy config that cannot serve `deduct`, or null. */
function deductProblem(context) {
  if (!context.on('deduct_unavailable') && !context.on('gasmode_down')) return null;
  return (
    'The deploy config does not have the values that deduct mode needs: RELAY_CONFIG has no feeRecipient. ' +
    '(Mock switch deduct_unavailable.)'
  );
}

/** The GasModeView of the Worker, as gasModeView of src/admin/routes/gas-mode.ts makes it. */
function gasModeView(context) {
  const deploy = deployGasMode(context);
  const problem = deductProblem(context);
  return {
    effective: gasMode.mode ?? deploy,
    deploy,
    source: gasMode.mode === null ? 'deploy' : 'dashboard',
    change: gasMode.change,
    deductAvailable: problem === null,
    deductProblem: problem
  };
}

/** POST /admin/api/gas-mode. The rules of setGasMode of src/admin/routes/gas-mode.ts. */
async function gasModeRoute(request, response, context) {
  if (context.on('gasmode_old')) throw apiError(404, 'not_found', 'No such route.');
  const body = await readBody(request);
  await writeSwitches(context, 'gasmode');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError(400, 'invalid_request', 'The body must be a JSON object.');
  }
  const extra = Object.keys(body).filter(key => key !== 'mode');
  if (extra.length > 0) throw apiError(400, 'invalid_request', `Unknown field: ${extra[0]}.`);
  if (!('mode' in body) || ![null, 'sponsor', 'deduct'].includes(body.mode)) {
    throw apiError(400, 'invalid_request', 'mode must be "sponsor", "deduct" or null');
  }
  const problem = deductProblem(context);
  if (body.mode === 'deduct' && problem !== null) throw apiError(400, 'invalid_request', problem);
  const before = gasModeView(context).effective;
  gasMode = { mode: body.mode, change: { by: OPERATOR, at: Date.now() } };
  const after = gasModeView(context).effective;
  logChange({ action: body.mode === null ? 'gas_mode_reset' : 'gas_mode_set', before, after });
  return answerWrite(response, context, { gasMode: gasModeView(context), logged: loggedOf(context) });
}

/**
 * The switches that every write of the page shares: no answer, a lost answer, a session end; and the switches of one
 * kind of write (`control` or `gasmode`): a slow answer, a failure, a refusal. Call it before the write changes
 * anything; `control_lost` acts in answerWrite, after the change.
 * @param {'control' | 'gasmode'} kind
 */
async function writeSwitches(context, kind) {
  if (context.on('session_on_write')) throw apiError(401, 'unauthorized', 'The session is not valid.');
  if (context.on('control_timeout')) await new Promise(() => {});
  if (context.on(`${kind}_slow`)) await new Promise(resolve => setTimeout(resolve, 6000));
  if (context.on(`${kind}_fail`)) {
    throw apiError(503, 'service_unavailable', 'The Sender of this chain did not answer.');
  }
  if (context.on(`${kind}_refuse`)) {
    throw apiError(400, 'invalid_request', `The mock refuses every write of this kind (${kind}_refuse).`);
  }
}

/** Send the answer of a write that changed the state, or close the connection with no answer (`control_lost`). */
function answerWrite(response, context, value) {
  if (context.on('control_lost')) {
    response.socket?.destroy();
    return undefined;
  }
  return sendJson(response, 200, value);
}

/** The data of a chain that the switches change at each read. */
function chainOf(chain, context) {
  if (context.on('no_stable') && chain.chainId === 8453 && overviewReads > 1) return { ...chain, tokens: [] };
  return chain;
}

function overview(context) {
  const view = gasModeView(context);
  const served = context.on('no_chains') ? [] : chains.map(chain => chainOf(chain, context));
  return {
    auth: authField(context),
    operator: OPERATOR,
    mode: view.effective,
    ...(context.on('gasmode_old') ? {} : { gasMode: view }),
    relayer: RELAYER,
    revision: REVISION,
    generatedAt: Date.now(),
    limits: context.on('bridge_old') ? withoutBridgeLimit(LIMITS) : LIMITS,
    ...(context.on('alerts_old') ? {} : { alerts: alertsView() }),
    chains: served.map(chain => {
      const identity = {
        chainId: chain.chainId,
        name: chain.name,
        explorerTxUrl: chain.explorer ? `${chain.explorer}/tx/` : null,
        explorerAddressUrl: chain.explorer ? `${chain.explorer}/address/` : null,
        control: controlField(chain, context),
        ...(context.on('rpc_old') ? {} : { rpc: rpcView(chain.chainId) })
      };
      if (chain.unavailable || context.on('all_unavailable')) return { ...identity, status: 'unavailable' };
      const cost = costPerRelay(chain);
      const relaysLeft = Number(chain.native.balance / cost);
      let level = 'ok';
      if (relaysLeft < LIMITS.criticalRelaysLeft) level = 'critical';
      else if (relaysLeft < LIMITS.lowRelaysLeft) level = 'low';
      const history = histories.get(chain.chainId);
      const minimum = BigInt(LIMITS.minSwapUsd) * 1_000_000n;
      const spentWei = spentWeiOf(chain);
      return {
        ...identity,
        status: 'ok',
        native: {
          symbol: chain.native.symbol,
          decimals: chain.native.decimals,
          balance: chain.native.balance.toString(),
          priceUsd: chain.native.price.toFixed(chain.native.price < 1 ? 4 : 2)
        },
        tokens: chain.tokens.map(item => ({
          token: item.token,
          symbol: item.symbol,
          decimals: item.decimals,
          balance: item.balance.toString(),
          stable: item.stable,
          swappable: chain.swap === null && item.stable && item.balance >= minimum
        })),
        gas: {
          level,
          relaysLeft,
          costPerRelayWei: cost.toString(),
          costSource: chain.costSource
        },
        stats: {
          pending: history.pending.length,
          relays: {
            succeeded: chain.history.succeeded,
            reverted: chain.history.reverted,
            expired: chain.history.expired
          },
          rebalances: { succeeded: 4, reverted: 0, expired: 0 },
          relaysLast24h: chain.history.last24h,
          gasSpentWei: spentWei.toString(),
          recentRelayCostWei: chain.costSource === 'history' ? cost.toString() : null,
          charges: context.on('sponsor')
            ? { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }
            : chargeTotals(chain, history)
        },
        swap: chain.swap === null ? { available: true } : { available: false, reason: chain.swap },
        ...(context.on('bridge_old') ? {} : { gasBridge: gasBridgeOf(chain, context) })
      };
    })
  };
}

/** The limits of a Worker older than the gas bridge: no `maxBridgeUsd`. */
function withoutBridgeLimit(limits) {
  const { maxBridgeUsd, ...rest } = limits;
  return rest;
}

/** `gasBridge` of an overview chain: false for every chain with `bridge_off`, and for Ethereum with `bridge_no_source`. */
function gasBridgeOf(chain, context) {
  if (context.on('bridge_off')) return false;
  if (context.on('bridge_no_source') && chain.chainId === BRIDGE_SOURCE_CHAIN_ID) return false;
  return chain.gasBridge === true;
}

/** A row on the wire: no `seq`, and no charge with the `sponsor` switch (no batch paid a fee). */
function strip(item, context) {
  const { seq, ...rest } = item;
  return context.on('sponsor') ? { ...rest, charge: null } : rest;
}

function transactions(url, context) {
  const chainId = Number(url.searchParams.get('chainId'));
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 25));
  const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
  const history = histories.get(chainId);
  if (!history) {
    const chain = chainById(chainId);
    if (chain?.unavailable) throw apiError(503, 'rpc_unavailable', 'The Sender of this chain did not answer.');
    throw apiError(400, 'unsupported_chain', 'The chain is not served.');
  }
  const older = history.rows.filter(item => before === null || item.seq < before);
  const page = older.slice(0, limit);
  const more = older.length > limit;
  return {
    chainId,
    pending: before === null ? history.pending.map(item => strip(item, context)) : [],
    rows: page.map(item => strip(item, context)),
    nextBefore: more ? page[page.length - 1].seq : null
  };
}

function readSwapBody(body) {
  const chain = chainById(body?.chainId);
  if (!chain || chain.unavailable) throw apiError(400, 'unsupported_chain', 'The chain is not served.');
  if (chain.swap !== null) throw apiError(400, 'swap_unavailable', 'This chain has no rebalance.');
  const stable = chain.tokens.find(item => item.token === String(body.token).toLowerCase());
  if (!stable) throw apiError(400, 'invalid_request', 'The token is not a fee token of this chain.');
  if (typeof body.amountIn !== 'string' || !/^\d+$/.test(body.amountIn)) {
    throw apiError(400, 'invalid_request', 'amountIn must be a decimal string.');
  }
  const amountIn = BigInt(body.amountIn);
  if (amountIn < BigInt(LIMITS.minSwapUsd) * 10n ** BigInt(stable.decimals)) {
    throw apiError(400, 'amount_too_low', 'The amount is under the minimum.');
  }
  if (amountIn > stable.balance) throw apiError(409, 'insufficient_balance', 'The relayer holds less.');
  return { chain, stable, amountIn };
}

/** The HTTP status of each error code of `quote_error=<code>`; any other code is 400. */
const QUOTE_ERROR_STATUS = {
  rate_limited: 429,
  rpc_unavailable: 503,
  price_unavailable: 503,
  service_unavailable: 503,
  internal_error: 500,
  no_route: 422,
  price_check_failed: 422,
  relayer_unfunded: 409,
  insufficient_balance: 409
};

/** The failure of `quote_error=<code>`; `network` and `shape` are handled by the route. */
function quoteError(code) {
  const status = QUOTE_ERROR_STATUS[code] ?? 400;
  const extra = code === 'rate_limited' ? { retryAfter: 30 } : {};
  return apiError(status, code, `The mock fails every quote (quote_error=${code}).`, extra);
}

function swapQuote(body, context) {
  const { chain, stable, amountIn } = readSwapBody(body);
  if (context.on('price_check_failed')) {
    throw apiError(422, 'price_check_failed', 'The pool output is 4.2 % under the reference price.');
  }
  const code = context.value('quote_error');
  if (code !== null && code !== '') throw quoteError(code);
  const quote = quoteFor(chain, stable, amountIn);
  const gasUnits = 152_400n;
  return {
    chainId: chain.chainId,
    token: stable.token,
    tokenSymbol: stable.symbol,
    tokenDecimals: stable.decimals,
    nativeSymbol: chain.native.symbol,
    amountIn: amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    minAmountOut: quote.minAmountOut.toString(),
    poolFee: quote.poolFee,
    referenceOut: quote.referenceOut.toString(),
    deviationBps: quote.deviationBps,
    gas: { units: gasUnits.toString(), feeWei: (gasUnits * chain.gasPriceWei).toString() },
    steps: stepsFor(chain, stable, amountIn),
    validUntil: Math.floor(Date.now() / 1000) + LIMITS.quoteSeconds
  };
}

function newJob(chain, stable, step, amountIn, minAmountOut, amountOut, context) {
  const job = {
    id: hex(32),
    state: 'pending',
    txHash: hex(32),
    chainId: chain.chainId,
    token: stable.token,
    step,
    kind: step === 'swap' ? 'swap' : 'approve',
    amountIn,
    amountOut,
    doneAt: Date.now() + jobSeconds(context) * 1000,
    finalState: step === 'swap' && context.on('revert') ? 'reverted' : 'succeeded'
  };
  jobs.set(job.id, job);
  const history = histories.get(chain.chainId);
  history.pending.unshift({
    seq: 0,
    id: job.id,
    kind: job.kind,
    state: 'pending',
    evmAddress: step === 'swap' ? chain.router : stable.token,
    txHash: job.txHash,
    nonce: 5200 + jobs.size,
    attempts: 1,
    createdAt: Date.now(),
    finishedAt: null,
    gasUsed: null,
    feeWei: null,
    operator: OPERATOR,
    detail: {
      token: stable.token,
      amountIn: amountIn.toString(),
      minAmountOut: step === 'swap' ? minAmountOut.toString() : null
    },
    charge: null
  });
  return job;
}

function swap(body, context) {
  const { chain, stable, amountIn } = readSwapBody(body);
  if (typeof body.minAmountOut !== 'string' || !/^\d+$/.test(body.minAmountOut)) {
    throw apiError(400, 'invalid_request', 'minAmountOut must be a decimal string.');
  }
  const minAmountOut = BigInt(body.minAmountOut);
  const open = [...jobs.values()].find(
    job => job.chainId === chain.chainId && job.token === stable.token && job.state === 'pending'
  );
  if (open) throw apiError(409, 'busy', 'A transaction of this rebalance is pending.', { id: open.id });
  if (context.on('busy') && !consumed.has('busy')) {
    consumed.add('busy');
    const step = stepsFor(chain, stable, amountIn)[0];
    const job = newJob(chain, stable, step === 'swap' ? 'approve' : step, amountIn, minAmountOut, 0n, context);
    throw apiError(409, 'busy', 'A transaction of this rebalance is pending.', { id: job.id });
  }
  const step = stepsFor(chain, stable, amountIn)[0];
  const quote = quoteFor(chain, stable, amountIn);
  if (step === 'swap') {
    if (context.on('quote_changed') && !consumed.has('quote_changed')) {
      consumed.add('quote_changed');
      throw apiError(409, 'quote_changed', 'The pool output is now under minAmountOut.');
    }
    if (quote.amountOut < minAmountOut) {
      throw apiError(409, 'quote_changed', 'The pool output is now under minAmountOut.');
    }
  }
  const job = newJob(chain, stable, step, amountIn, minAmountOut, quote.amountOut, context);
  logChange({
    chainId: chain.chainId,
    chainName: chain.name,
    action: 'rebalance_started',
    after: `${Number(amountIn) / 10 ** stable.decimals} ${stable.symbol}`,
    details: [`Step: ${step}`, `Transaction: ${job.txHash}`]
  });
  return { chainId: chain.chainId, step, job: publicJob(job), logged: loggedOf(context) };
}

function publicJob(job) {
  return { id: job.id, state: job.state, txHash: job.txHash };
}

function swapStatus(url) {
  const chainId = Number(url.searchParams.get('chainId'));
  const job = jobs.get(String(url.searchParams.get('id')));
  if (!job || job.chainId !== chainId) throw apiError(404, 'not_found', 'No job with this id.');
  return { chainId, job: publicJob(job) };
}

// ---------------------------------------------------------------------------------------------------------------
// The gas bridge (POST /admin/api/bridge/quote, POST /admin/api/bridge, GET /admin/api/bridge/status).
// ---------------------------------------------------------------------------------------------------------------

/** The HTTP status of each error code of `bridge_error=<code>`; any other code is 400. */
const BRIDGE_ERROR_STATUS = {
  insufficient_balance: 409,
  no_liquidity: 409,
  bridge_unavailable: 502,
  price_unavailable: 503,
  price_check_failed: 409,
  quote_changed: 409,
  bridge_in_progress: 409,
  busy: 409,
  simulation_failed: 409,
  relayer_unfunded: 503,
  rpc_unavailable: 502,
  rate_limited: 429,
  internal_error: 500
};

function bridgeError(code, kind) {
  const status = BRIDGE_ERROR_STATUS[code] ?? 400;
  const extra = code === 'rate_limited' ? { retryAfter: 30 } : {};
  return apiError(status, code, `The mock fails every bridge ${kind} (bridge_error=${code}).`, extra);
}

/** The USD price of the native coin of a chain, in micro-dollars. */
function priceMicros(chain) {
  return BigInt(Math.round(livePrice(chain) * 1_000_000));
}

/** The two chains and the amount of a bridge request, with the checks of the Worker. */
function readBridgeBody(body, context) {
  if (context.on('bridge_old')) throw apiError(404, 'not_found', 'No such route.');
  if (body === null || typeof body !== 'object') throw apiError(400, 'invalid_request', 'The body must be an object.');
  if (body.fromChainId !== BRIDGE_SOURCE_CHAIN_ID) {
    throw apiError(400, 'unsupported_chain', 'A gas bridge starts from Ethereum (chain 1) only.');
  }
  const from = chainById(body.fromChainId);
  const to = chainById(body.toChainId);
  const served = chain => chain && !chain.unavailable && gasBridgeOf(chain, context);
  if (!served(from) || !served(to) || to.chainId === from.chainId) {
    throw apiError(400, 'unsupported_chain', 'NEAR Intents does not serve this route now.');
  }
  if (typeof body.amountIn !== 'string' || !/^\d+$/.test(body.amountIn) || BigInt(body.amountIn) === 0n) {
    throw apiError(400, 'invalid_request', 'amountIn must be a decimal string above 0.');
  }
  const amountIn = BigInt(body.amountIn);
  const usdMicros = (amountIn * priceMicros(from)) / 10n ** BigInt(from.native.decimals);
  if (usdMicros > BigInt(LIMITS.maxBridgeUsd) * 1_000_000n) {
    throw apiError(400, 'amount_too_high', `The amount is above ${LIMITS.maxBridgeUsd} USD.`);
  }
  if (usdMicros < BigInt(MIN_BRIDGE_USD) * 1_000_000n) {
    throw apiError(400, 'amount_too_low', 'NEAR Intents does not take this amount.');
  }
  const gasFee = BRIDGE_TRANSFER_GAS * from.gasPriceWei;
  if (amountIn + gasFee > from.native.balance) {
    throw apiError(409, 'insufficient_balance', 'The relayer holds less than the amount and the gas.');
  }
  return { from, to, amountIn, usdMicros, gasFee };
}

/** The output of a bridge: the USD value at the destination price, less the fee of NEAR Intents. */
function bridgeOutputs(from, to, usdMicros) {
  const referenceOut = (usdMicros * 10n ** BigInt(to.native.decimals)) / priceMicros(to);
  const amountOut = (referenceOut * (1_000_000n - BRIDGE_FEE)) / 1_000_000n;
  const minAmountOut = (amountOut * (10_000n - BRIDGE_SLIPPAGE_BPS)) / 10_000n;
  const deviationBps = Number(((amountOut - referenceOut) * 10_000n) / referenceOut);
  return { referenceOut, amountOut, minAmountOut, deviationBps };
}

function bridgeQuote(body, context) {
  const { from, to, amountIn, usdMicros, gasFee } = readBridgeBody(body, context);
  const code = context.value('bridge_error');
  if (code !== null && code !== '') throw bridgeError(code, 'quote');
  const out = bridgeOutputs(from, to, usdMicros);
  return {
    fromChainId: from.chainId,
    toChainId: to.chainId,
    fromSymbol: from.native.symbol,
    toSymbol: to.native.symbol,
    amountIn: amountIn.toString(),
    amountOut: out.amountOut.toString(),
    minAmountOut: out.minAmountOut.toString(),
    referenceOut: out.referenceOut.toString(),
    deviationBps: out.deviationBps,
    timeEstimateSeconds: 20,
    gas: { units: BRIDGE_TRANSFER_GAS.toString(), feeWei: gasFee.toString() },
    validUntil: Math.floor(Date.now() / 1000) + LIMITS.quoteSeconds
  };
}

function bridge(body, context) {
  const { from, to, amountIn, usdMicros } = readBridgeBody(body, context);
  if (typeof body.minAmountOut !== 'string' || !/^\d+$/.test(body.minAmountOut)) {
    throw apiError(400, 'invalid_request', 'minAmountOut must be a decimal string.');
  }
  const code = context.value('bridge_post_error');
  if (code !== null && code !== '') throw bridgeError(code, 'request');
  const open = [...jobs.values()].find(job => job.chainId === from.chainId && job.state === 'pending');
  if (open)
    throw apiError(409, 'busy', 'An operator transaction of the relayer on Ethereum is pending.', { id: open.id });
  const out = bridgeOutputs(from, to, usdMicros);
  const minAmountOut = BigInt(body.minAmountOut);
  // The new quote must still deliver the minimum of the quote that the operator confirmed.
  if ((context.on('bridge_quote_changed') && !consumed.has('bridge_quote_changed')) || out.amountOut < minAmountOut) {
    consumed.add('bridge_quote_changed');
    throw apiError(409, 'quote_changed', 'NEAR Intents now gives less than minAmountOut.');
  }
  const depositAddress = hex(20);
  const detail = {
    toChainId: to.chainId,
    amountIn: amountIn.toString(),
    minAmountOut: minAmountOut.toString(),
    depositAddress
  };
  const job = {
    id: hex(32),
    state: 'pending',
    txHash: hex(32),
    chainId: from.chainId,
    kind: 'bridge',
    depositAddress,
    amountIn,
    doneAt: Date.now() + jobSeconds(context) * 1000,
    finalState: context.on('bridge_revert') ? 'reverted' : 'succeeded'
  };
  jobs.set(job.id, job);
  bridges.set(depositAddress, {
    toChainId: to.chainId,
    fromChainId: from.chainId,
    amountIn,
    amountOut: out.amountOut,
    minedAt: null,
    statusReads: 0,
    credited: false
  });
  histories.get(from.chainId).pending.unshift({
    seq: 0,
    id: job.id,
    kind: 'bridge',
    state: 'pending',
    evmAddress: depositAddress,
    txHash: job.txHash,
    nonce: 5200 + jobs.size,
    attempts: 1,
    createdAt: Date.now(),
    finishedAt: null,
    gasUsed: null,
    feeWei: null,
    operator: OPERATOR,
    detail,
    charge: null
  });
  logChange({
    chainId: from.chainId,
    chainName: from.name,
    action: 'gas_bridge_started',
    after: `${Number(amountIn) / 10 ** from.native.decimals} ${from.native.symbol} on ${from.name} to ${to.native.symbol} on ${to.name}`,
    details: [
      `Minimum output ${Number(minAmountOut) / 10 ** to.native.decimals} ${to.native.symbol}`,
      `Deposit address ${depositAddress}`
    ]
  });
  return {
    fromChainId: from.chainId,
    toChainId: to.chainId,
    depositAddress,
    minAmountOut: minAmountOut.toString(),
    job: publicJob(job),
    logged: loggedOf(context)
  };
}

/** The end state of a delivery: `refunded` with `bridge_refund`, `failed` with `bridge_fail`, else `delivered`. */
function bridgeEnd(context) {
  if (context.on('bridge_refund')) return 'refunded';
  if (context.on('bridge_fail')) return 'failed';
  return 'delivered';
}

/**
 * GET /admin/api/bridge/status. Before the transfer is mined and for 6 s after it: `waiting`; then `processing` for
 * 8 s; then the end state. `bridge_unknown` answers `unknown` to the first two reads after the transfer is mined.
 */
function bridgeStatus(url, context) {
  if (context.on('bridge_old')) throw apiError(404, 'not_found', 'No such route.');
  if (context.on('bridge_status_fail')) throw apiError(503, 'service_unavailable', 'NEAR Intents did not answer.');
  const depositAddress = String(url.searchParams.get('depositAddress')).toLowerCase();
  const entry = bridges.get(depositAddress);
  if (!entry) throw apiError(404, 'not_found', 'No bridge with this deposit address.');
  const answer = { depositAddress, state: 'waiting', amountOut: null, destinationTxHash: null };
  if (entry.minedAt === null) return answer;
  entry.statusReads += 1;
  if (context.on('bridge_unknown') && entry.statusReads <= 2) return { ...answer, state: 'unknown' };
  const since = Date.now() - entry.minedAt;
  if (since < 6000) return answer;
  if (since < 14_000) return { ...answer, state: 'processing' };
  const state = bridgeEnd(context);
  if (!entry.credited) {
    entry.credited = true;
    entry.txHash = hex(32);
    if (state === 'delivered') chainById(entry.toChainId).native.balance += entry.amountOut;
    if (state === 'refunded') chainById(entry.fromChainId).native.balance += entry.amountIn;
  }
  switch (state) {
    case 'delivered':
      return { ...answer, state, amountOut: entry.amountOut.toString(), destinationTxHash: entry.txHash };
    case 'refunded':
      return { ...answer, state, destinationTxHash: entry.txHash };
    default:
      return { ...answer, state };
  }
}

/** The checks that both control routes share: the switches, the body shape, and a served chain with a control. */
async function controlTarget(body, keys, context) {
  await writeSwitches(context, 'control');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw apiError(400, 'invalid_request', 'The body must be a JSON object.');
  }
  const extra = Object.keys(body).filter(key => !keys.includes(key));
  if (extra.length > 0) throw apiError(400, 'invalid_request', `Unknown field: ${extra[0]}.`);
  if (!Number.isSafeInteger(body.chainId)) throw apiError(400, 'invalid_request', 'chainId must be an integer.');
  const chain = chainById(body.chainId);
  if (!chain) throw apiError(400, 'unsupported_chain', 'The chain is not served.');
  if (chain.unavailable && context.on('control_null')) {
    throw apiError(503, 'service_unavailable', 'The Sender of this chain did not answer.');
  }
  return controls.get(chain.chainId);
}

async function pauseRoute(request, response, context) {
  const body = await readBody(request);
  const control = await controlTarget(body, ['chainId', 'paused'], context);
  if (typeof body.paused !== 'boolean') throw apiError(400, 'invalid_request', 'paused must be true or false.');
  if (control.paused !== body.paused) {
    control.paused = body.paused;
    control.pausedChange = { operator: OPERATOR, at: Date.now() };
    logChange({
      chainId: body.chainId,
      chainName: chainById(body.chainId)?.name ?? null,
      action: body.paused ? 'chain_paused' : 'chain_resumed',
      before: body.paused ? 'running' : 'paused',
      after: body.paused ? 'paused' : 'running'
    });
  }
  return answerWrite(response, context, {
    chainId: body.chainId,
    control: controlView(control, context),
    logged: loggedOf(context)
  });
}

/** The checks of `targets` of the Worker: 1 to MAX_TARGETS distinct lowercase addresses, none zero, short labels. */
function readTargets(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TARGETS) {
    throw apiError(400, 'invalid_request', `targets must be null or a list of 1 to ${MAX_TARGETS} entries.`);
  }
  const seen = new Set();
  return value.map((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw apiError(400, 'invalid_request', `targets[${i}] must be an object.`);
    }
    const extra = Object.keys(entry).filter(key => key !== 'address' && key !== 'label');
    if (extra.length > 0) throw apiError(400, 'invalid_request', `targets[${i}] has an unknown field: ${extra[0]}.`);
    const { address, label } = entry;
    if (typeof address !== 'string' || !TARGET_RE.test(address)) {
      throw apiError(400, 'invalid_request', `targets[${i}].address must be a lowercase 0x address.`);
    }
    if (/^0x0{40}$/.test(address)) throw apiError(400, 'invalid_request', `targets[${i}].address is the zero address.`);
    if (seen.has(address)) throw apiError(400, 'invalid_request', `targets[${i}].address repeats an address.`);
    seen.add(address);
    if (label !== null) {
      const bad =
        typeof label !== 'string' || label.length === 0 || label.length > MAX_TARGET_LABEL || HIDDEN_CHAR.test(label);
      if (bad) {
        throw apiError(400, 'invalid_request', `targets[${i}].label must be null or 1 to 40 printable characters.`);
      }
    }
    return { address, label };
  });
}

async function targetsRoute(request, response, context) {
  const body = await readBody(request);
  const control = await controlTarget(body, ['chainId', 'targets'], context);
  if (!('targets' in body)) throw apiError(400, 'invalid_request', 'targets is missing.');
  const list = readTargets(body.targets);
  // On a chain with call rules the list can only narrow the rules (checkRuleTargets of the Worker).
  if (list !== null && control.rules) {
    list.forEach((entry, index) => {
      if (!control.deploy.includes(entry.address)) {
        const message = `targets.${index}.address must be a target of the call rules of the chain.`;
        throw apiError(400, 'invalid_request', message);
      }
    });
  }
  const count = items => `${items.length} ${items.length === 1 ? 'contract' : 'contracts'}`;
  const beforeList = control.source === 'deploy' ? control.deploy : control.list.map(entry => entry.address);
  const afterList = list === null ? control.deploy : list.map(entry => entry.address);
  control.source = list === null ? 'deploy' : 'dashboard';
  control.list = list;
  control.change = { operator: OPERATOR, at: Date.now() };
  logChange({
    chainId: body.chainId,
    chainName: chainById(body.chainId)?.name ?? null,
    action: list === null ? 'targets_reset' : 'targets_set',
    before: count(beforeList),
    after: count(afterList),
    details: [
      ...afterList.filter(address => !beforeList.includes(address)).map(address => `+ ${address}`),
      ...beforeList.filter(address => !afterList.includes(address)).map(address => `- ${address}`)
    ]
  });
  return answerWrite(response, context, {
    chainId: body.chainId,
    control: controlView(control, context),
    logged: loggedOf(context)
  });
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP.
// ---------------------------------------------------------------------------------------------------------------

function apiError(status, error, message, extra = {}) {
  const failure = new Error(message);
  failure.status = status;
  failure.body = { error, message, ...extra };
  return failure;
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...headers
  });
  response.end(body);
}

function sendJson(response, status, value) {
  send(response, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8' });
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  // 32 targets with labels of 40 characters need about 4 KiB, and more with non-ASCII labels.
  if (text.length > 16384) throw apiError(413, 'payload_too_large', 'The body is too large.');
  try {
    return JSON.parse(text);
  } catch {
    throw apiError(400, 'invalid_request', 'The body is not JSON.');
  }
}

/**
 * The switches of a `mock` query: `a,b,c=value`. `on(name)` is true for a switch; `value(name)` is the value of a
 * `name=value` switch, or null.
 * @param {string | null} query
 */
function switchesOf(query) {
  const values = new Map();
  for (const part of (query ?? '').split(',')) {
    const item = part.trim();
    if (item === '') continue;
    const at = item.indexOf('=');
    if (at === -1) values.set(item, '');
    else values.set(item.slice(0, at), item.slice(at + 1));
  }
  return {
    on: (/** @type {string} */ name) => values.has(name),
    value: (/** @type {string} */ name) => values.get(name) ?? null
  };
}

/** The switches of an API call, from the `mock` query of the page (the Referer). */
function contextOf(request) {
  let query = null;
  try {
    query = new URL(request.headers.referer ?? '').searchParams.get('mock');
  } catch {
    query = null;
  }
  return switchesOf(query);
}

/** The checks of the Worker on every POST: the Origin of the page and a JSON body. */
function checkPost(request) {
  if (request.method !== 'POST') return;
  const origin = request.headers.origin;
  if (origin !== `http://${request.headers.host}`) throw apiError(403, 'origin_not_allowed', 'Bad origin.');
  if (!String(request.headers['content-type']).startsWith('application/json')) {
    throw apiError(400, 'invalid_request', 'Send application/json.');
  }
}

/** The `signin_<code>` switch of a URL, or null. */
function signInSwitch(url) {
  const mock = url.searchParams.get('mock') ?? '';
  return mock.startsWith('signin_') && mock.length > 'signin_'.length ? mock.slice('signin_'.length) : null;
}

/** The sign-in routes of the Worker: /admin/signin, /admin/auth/login and /admin/auth/logout. Null: not one. */
async function auth(request, response, url) {
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case 'GET /admin/signin': {
      const code = signInSwitch(url);
      if (code !== null) nextLoginError = code;
      return asset(response, new URL('/admin/signin.html', url));
    }
    case 'GET /admin/auth/login': {
      const code = signInSwitch(url) ?? nextLoginError;
      nextLoginError = null;
      if (code !== null) {
        return send(response, 302, '', { Location: `/admin/signin?${new URLSearchParams({ error: code })}` });
      }
      signedOut = false;
      return send(response, 302, '', { Location: '/admin/' });
    }
    case 'GET /admin/auth/sender/login': {
      // The Worker sends the operator to Google for the permission "Send email on your behalf", then back to the page.
      // The mock comes back at once. It keeps the `mock` query of the page, and a page load with `sender` does not
      // reset the state.
      const context = contextOf(request);
      let code = 'connected';
      if (context.on('sender_denied')) code = 'denied';
      else if (context.on('sender_mismatch')) code = 'mismatch';
      else if (!alerts.supported || signedOut) code = 'failed';
      // The Worker refuses a second sender: another operator must disconnect first.
      else if (alerts.sender !== null) code = 'failed';
      if (code === 'connected') {
        alerts.sender = { email: OPERATOR, at: Date.now() };
        logChange({ action: 'alert_sender_connected', after: OPERATOR });
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      const back = new URLSearchParams();
      let mock = null;
      try {
        mock = new URL(request.headers.referer ?? '').searchParams.get('mock');
      } catch {
        mock = null;
      }
      if (mock !== null) back.set('mock', mock);
      back.set('sender', code);
      return send(response, 302, '', { Location: `/admin/?${back}#configuration` });
    }
    case 'POST /admin/auth/logout': {
      await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 200));
      checkPost(request);
      const body = await readBody(request);
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
        throw apiError(400, 'invalid_request', 'The body must be {}.');
      }
      if (contextOf(request).on('logout_fail')) {
        throw apiError(500, 'internal_error', 'The mock refuses the sign-out (logout_fail).');
      }
      signedOut = true;
      return send(response, 204, '');
    }
    default:
      return null;
  }
}

async function api(request, response, url) {
  const context = contextOf(request);
  // Small delays, so the page shows its loading states as on a real network.
  await new Promise(resolve => setTimeout(resolve, 120 + Math.random() * 180));
  settleJobs();
  if (context.on('unauthorized') || signedOut) {
    throw apiError(401, 'unauthorized', 'The session is not valid.');
  }
  checkPost(request);
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case 'GET /admin/api/overview':
      overviewReads += 1;
      if (context.on('overview_slow') && overviewReads === 1) await new Promise(resolve => setTimeout(resolve, 4000));
      if (context.on('refresh_fail') && overviewReads > 1) {
        throw apiError(503, 'service_unavailable', 'The Worker could not read the chains.');
      }
      return sendJson(response, 200, overview(context));
    case 'GET /admin/api/transactions':
      if (context.on('tx_slow')) await new Promise(resolve => setTimeout(resolve, 5000));
      if (context.on('tx_fail') || (context.on('refresh_fail') && overviewReads > 1)) {
        throw apiError(503, 'service_unavailable', 'The Worker could not read the history.');
      }
      return sendJson(response, 200, transactions(url, context));
    case 'POST /admin/api/swap/quote': {
      const body = await readBody(request);
      switch (context.value('quote_error')) {
        case 'network':
          response.socket?.destroy();
          return undefined;
        case 'shape':
          return sendJson(response, 200, { chainId: 'x' });
        default:
          return sendJson(response, 200, swapQuote(body, context));
      }
    }
    case 'POST /admin/api/swap':
      if (context.on('session_on_swap')) throw apiError(401, 'unauthorized', 'The session is not valid.');
      return sendJson(response, 200, swap(await readBody(request), context));
    case 'GET /admin/api/swap/status':
      if (context.on('status_fail')) throw apiError(503, 'service_unavailable', 'The Sender did not answer.');
      return sendJson(response, 200, swapStatus(url));
    case 'POST /admin/api/bridge/quote': {
      const body = await readBody(request);
      switch (context.value('bridge_error')) {
        case 'network':
          response.socket?.destroy();
          return undefined;
        case 'shape':
          return sendJson(response, 200, { fromChainId: 'x' });
        default:
          return sendJson(response, 200, bridgeQuote(body, context));
      }
    }
    case 'POST /admin/api/bridge': {
      const body = await readBody(request);
      if (context.on('session_on_swap')) throw apiError(401, 'unauthorized', 'The session is not valid.');
      if (context.value('bridge_post_error') === 'network') {
        response.socket?.destroy();
        return undefined;
      }
      return sendJson(response, 200, bridge(body, context));
    }
    case 'GET /admin/api/bridge/status':
      return sendJson(response, 200, bridgeStatus(url, context));
    case 'POST /admin/api/chains/pause':
      return pauseRoute(request, response, context);
    case 'POST /admin/api/chains/targets':
      return targetsRoute(request, response, context);
    case 'POST /admin/api/gas-mode':
      return gasModeRoute(request, response, context);
    case 'POST /admin/api/rpc':
      return rpcRoute(request, response, context);
    case 'GET /admin/api/audit':
      return sendJson(response, 200, await auditRoute(url, context));
    case 'POST /admin/api/alerts':
      return alertsRoute(request, response, context);
    case 'POST /admin/api/alerts/sender':
      return senderRoute(request, response, context);
    case 'POST /admin/api/alerts/test':
      return testEmailRoute(request, response, context);
    default:
      throw apiError(404, 'not_found', 'No such route.');
  }
}

async function asset(response, url) {
  let path = url.pathname;
  if (path === '/admin/') path = '/admin/index.html';
  const file = normalize(join(ROOT, decodeURIComponent(path)));
  if (!file.startsWith(ROOT + 'admin' + sep)) return send(response, 404, 'Not found', { 'Content-Type': 'text/plain' });
  try {
    const body = await readFile(file);
    send(response, 200, body, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
  } catch {
    send(response, 404, 'Not found', { 'Content-Type': 'text/plain' });
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
  try {
    if (url.pathname === '/' || url.pathname === '/admin') {
      return send(response, 302, '', { Location: `/admin/${url.search}` });
    }
    if (url.pathname.startsWith('/admin/api/')) return await api(request, response, url);
    if ((await auth(request, response, url)) !== null) return;
    // A page load that comes back from the sender connection (`sender`) keeps the state, so the connected sender stays.
    if (url.pathname === '/admin/' && url.searchParams.has('mock') && !url.searchParams.has('sender')) {
      reset(switchesOf(url.searchParams.get('mock')));
    }
    // The Worker sends a request with no Google session to the sign-in page.
    if (url.pathname === '/admin/' && signedOut) return send(response, 302, '', { Location: '/admin/signin' });
    if (url.pathname === '/__mock/reset') {
      reset();
      return sendJson(response, 200, { ok: true });
    }
    // With no session, only the public files of the sign-in page: every other page file answers 401.
    if (signedOut && !PUBLIC_FILES.has(url.pathname.slice('/admin/'.length))) {
      throw apiError(401, 'unauthorized', 'The session is not valid.');
    }
    return await asset(response, url);
  } catch (error) {
    if (error && error.body) return sendJson(response, error.status, error.body);
    console.error(error);
    return sendJson(response, 500, { error: 'internal_error', message: 'The mock failed.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Admin mock on http://${HOST}:${PORT}/admin/ (files of ${ROOT})`);
  console.log('Switches (join with commas): see the comment at the top of this file. Examples:');
  console.log('  ?mock=healthy|zero_gas|sponsor|no_chains|all_unavailable|no_stable|overview_slow|refresh_fail');
  console.log('  ?mock=gasmode_old|gasmode_set|gasmode_down|deduct_unavailable');
  console.log('  ?mock=gasmode_fail|gasmode_refuse|gasmode_slow');
  console.log('  ?mock=tx_fail|tx_slow|quote_error=<code>|status_fail|session_on_swap|quote_changed|busy|revert|slow');
  console.log('  ?mock=bridge_old|bridge_off|bridge_no_source|bridge_error=<code>|bridge_post_error=<code>');
  console.log('  ?mock=bridge_quote_changed|bridge_revert|bridge_unknown|bridge_refund|bridge_fail|bridge_status_fail');
  console.log('  ?mock=control_fail|control_refuse|control_slow|control_timeout|control_lost|session_on_write');
  console.log('  ?mock=control_null|control_absent|control_old|unauthorized|price_check_failed');
  console.log('  ?mock=rpc_old|rpc_fail|rpc_busy|rpc_slow|rpc_refuse|not_logged');
  console.log('  ?mock=audit_old|audit_empty|audit_fail|audit_more_fail|audit_slow');
  console.log('  ?mock=alerts_old|alerts_off|alerts_fail|alerts_unavailable|test_fail|test_limit');
  console.log('  ?mock=sender_none|sender_unsupported|sender_denied|sender_mismatch');
  console.log('Sign-in switches: ?mock=auth_access|auth_absent|logout_fail on /admin/');
  console.log(`Sign-in page: http://${HOST}:${PORT}/admin/signin?error=denied|state|failed|domain`);
});
