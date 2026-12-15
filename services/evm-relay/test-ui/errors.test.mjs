// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  errorFromBody,
  readControl,
  readControlResponse,
  readOverview,
  readQuote,
  readTransactions
} from '../admin-ui/admin/api.js';
import { ApiError, SESSION_TEXT, errorText, isSessionError } from '../admin-ui/admin/errors.js';

const ID = `0x${'ab'.repeat(32)}`;

test('errorFromBody reads an ErrorBody; 401 and 403 end the session', () => {
  const busy = errorFromBody(409, { error: 'busy', message: 'pending', id: ID });
  assert.equal(busy.kind, 'api');
  assert.equal(busy.code, 'busy');
  assert.equal(busy.id, ID);
  assert.equal(errorFromBody(409, { error: 'busy', message: 'x', id: 'not-an-id' }).id, null);
  assert.equal(errorFromBody(429, { error: 'rate_limited', message: 'x', retryAfter: 2.2 }).retryAfter, 3);
  assert.equal(errorFromBody(401, { error: 'unauthorized', message: 'x' }).kind, 'session');
  assert.equal(errorFromBody(403, null).kind, 'session');
  assert.equal(errorFromBody(500, 'text').kind, 'shape');
});

test('errorText says what happened and what to do', () => {
  const api = (/** @type {string} */ code, extra = {}) => new ApiError({ kind: 'api', status: 400, code, ...extra });
  assert.equal(errorText(new ApiError({ kind: 'session' })), SESSION_TEXT);
  assert.equal(errorText(api('unauthorized')), SESSION_TEXT);
  assert.equal(errorText(api('forbidden')), SESSION_TEXT);
  assert.match(errorText(new ApiError({ kind: 'network' })), /did not answer/);
  assert.match(errorText(new ApiError({ kind: 'shape' })), /Reload the page/);
  assert.match(errorText(api('quote_changed')), /price moved/);
  assert.match(errorText(api('price_check_failed'), { maxDeviationBps: 300 }), /by more than 3%/);
  assert.match(errorText(api('amount_too_low'), { minSwapUsd: 5 }), /minimum of 5 USD/);
  assert.match(errorText(api('rate_limited', { retryAfter: 7 })), /in 7 s/);
  assert.match(errorText(api('invalid_request', { message: 'amountIn is not a decimal string' })), /amountIn/);
  assert.match(errorText(api('something_new', { message: 'detail' })), /400 something_new: detail/);
  assert.match(errorText(new Error('x')), /Reload the page/);
  for (const text of [errorText(api('busy')), errorText(api('no_route'))]) {
    assert.ok(!text.includes('!'), text);
  }
});

test('isSessionError', () => {
  assert.equal(isSessionError(new ApiError({ kind: 'session' })), true);
  assert.equal(isSessionError(new ApiError({ kind: 'api', code: 'forbidden' })), true);
  assert.equal(isSessionError(new ApiError({ kind: 'api', code: 'busy' })), false);
  assert.equal(isSessionError(new Error('x')), false);
});

const overview = () => ({
  operator: 'ops@miden.team',
  mode: 'deduct',
  relayer: `0x${'7a'.repeat(20)}`,
  revision: 'b4c1e9a',
  generatedAt: 1_800_000_000_000,
  limits: {
    minSwapUsd: 5,
    slippageBps: 50,
    maxPriceDeviationBps: 300,
    lowRelaysLeft: 100,
    criticalRelaysLeft: 25,
    quoteSeconds: 30
  },
  chains: [
    { chainId: 10, name: 'Optimism', explorerTxUrl: null, explorerAddressUrl: null, status: 'unavailable' },
    {
      chainId: 8453,
      name: 'Base',
      explorerTxUrl: 'https://basescan.org/tx/',
      explorerAddressUrl: 'https://basescan.org/address/',
      status: 'ok',
      native: { symbol: 'ETH', decimals: 18, balance: '2141000000000000', priceUsd: '3412.55' },
      tokens: [
        {
          token: `0x${'83'.repeat(20)}`,
          symbol: 'USDC',
          decimals: 6,
          balance: '412180044',
          stable: true,
          swappable: true
        }
      ],
      gas: { level: 'critical', relaysLeft: 18, costPerRelayWei: '117900000000000', costSource: 'history' },
      stats: {
        pending: 2,
        relays: { succeeded: 8412, reverted: 21, expired: 6 },
        rebalances: { succeeded: 4, reverted: 0, expired: 0 },
        relaysLast24h: 412,
        gasSpentWei: '981130000000000000',
        recentRelayCostWei: '117900000000000',
        charges: {
          relays: 8439,
          estimatedCostWei: '1100000000000000000',
          usedCostWei: '981130000000000000',
          taken: [{ token: `0x${'83'.repeat(20)}`, amount: '3900000000' }]
        }
      },
      swap: { available: true }
    }
  ]
});

test('readOverview accepts the contract shape and refuses a wrong amount', () => {
  const read = readOverview(overview());
  assert.equal(read.chains.length, 2);
  assert.equal(read.chains[0].status, 'unavailable');
  assert.equal(read.chains[1].stats.charges?.relays, 8439);

  const withoutCharges = overview();
  delete withoutCharges.chains[1].stats.charges;
  assert.equal(readOverview(withoutCharges).chains[1].stats.charges, null);

  const bad = overview();
  bad.chains[1].native.balance = '1.5';
  assert.throws(() => readOverview(bad));
  const badLevel = overview();
  badLevel.chains[1].gas.level = 'fine';
  assert.throws(() => readOverview(badLevel));
});

const TARGET = `0x${'09'.repeat(20)}`;
const control = () => ({
  paused: true,
  pausedChange: { operator: 'operator-a@miden.team', at: 1_800_000_000_000 },
  targets: {
    source: 'dashboard',
    rules: true,
    list: [{ address: TARGET.toUpperCase().replace('0X', '0x'), label: 'Agglayer bridge' }],
    deploy: [TARGET],
    change: { operator: 'ops@miden.team', at: 1_799_000_000_000 }
  }
});

test('readControl reads ChainControlView and refuses a broken one', () => {
  const read = readControl(control());
  assert.equal(read.paused, true);
  assert.equal(read.targets.rules, true);
  assert.equal(read.targets.list[0].address, TARGET);
  assert.equal(read.targets.change?.operator, 'ops@miden.team');
  const listChain = { source: 'deploy', rules: false, list: [{ address: TARGET, label: null }], deploy: [TARGET] };
  const listRead = readControl({ paused: false, pausedChange: null, targets: { ...listChain, change: null } });
  assert.equal(listRead.targets.rules, false);
  // A chain with no call rule: no target, and the list is empty.
  const noRule = { source: 'deploy', rules: true, list: [], deploy: [], change: null };
  assert.deepEqual(readControl({ paused: false, pausedChange: null, targets: noRule }).targets.list, []);

  const broken = [
    { ...control(), paused: 'yes' },
    { ...control(), pausedChange: { operator: 'x' } },
    { ...control(), targets: { ...control().targets, source: 'operator' } },
    { ...control(), targets: { ...control().targets, rules: 'yes' } },
    { ...control(), targets: { ...control().targets, rules: null } },
    // The list is never null: "any contract" is not a state of the new Worker.
    { ...control(), targets: { ...control().targets, list: null } },
    { ...control(), targets: { ...control().targets, list: [] } },
    { ...control(), targets: { ...control().targets, source: 'deploy', list: [] } },
    { ...control(), targets: { ...control().targets, list: [{ address: '0x12', label: null }] } },
    { ...control(), targets: { ...control().targets, list: [{ address: TARGET, label: '' }] } },
    { ...control(), targets: { ...control().targets, list: [{ address: TARGET }] } },
    { ...control(), targets: { ...control().targets, deploy: null } },
    { ...control(), targets: { ...control().targets, deploy: 'any' } },
    { ...control(), targets: undefined }
  ];
  for (const value of broken) assert.throws(() => readControl(value), JSON.stringify(value));
  const tooMany = control();
  tooMany.targets.list = Array.from({ length: 33 }, (_, i) => ({
    address: `0x${(i + 1).toString(16).padStart(40, '0')}`,
    label: null
  }));
  assert.throws(() => readControl(tooMany));

  assert.equal(readControlResponse({ chainId: 8453, control: control() }).chainId, 8453);
  assert.throws(() => readControlResponse({ chainId: '8453', control: control() }));
  assert.throws(() => readControlResponse({ chainId: 8453 }));
});

test('readOverview: a missing control hides the controls; a null control could not be read', () => {
  const absent = readOverview(overview());
  for (const chain of absent.chains) {
    assert.equal(chain.control, null);
    assert.equal(chain.controlAbsent, true);
  }
  const withControl = overview();
  withControl.chains[0].control = null;
  withControl.chains[1].control = control();
  const read = readOverview(withControl);
  assert.equal(read.chains[0].control, null);
  assert.equal(read.chains[0].controlAbsent, false);
  assert.equal(read.chains[1].control?.paused, true);
  const broken = overview();
  broken.chains[1].control = { ...control(), paused: 1 };
  assert.throws(() => readOverview(broken));
});

test('readOverview: a control of a Worker older than the call rules could not be read; the page stays', () => {
  const old = overview();
  const { rules, ...oldTargets } = control().targets;
  assert.equal(rules, true);
  old.chains[1].control = { ...control(), targets: { ...oldTargets, list: null } };
  old.chains[0].control = { ...control(), targets: oldTargets };
  const errors = console.error;
  /** @type {unknown[]} */
  const logged = [];
  console.error = (/** @type {unknown} */ text) => logged.push(text);
  try {
    const read = readOverview(old);
    for (const chain of read.chains) {
      assert.equal(chain.control, null);
      assert.equal(chain.controlAbsent, false);
    }
    readOverview(old);
  } finally {
    console.error = errors;
  }
  // The console gets the message one time only, also after a second read.
  assert.equal(logged.length, 1);
  // The answer of a write of an older Worker is a shape error: the page cannot tell what the Worker did.
  assert.throws(() => readControlResponse({ chainId: 8453, control: old.chains[0].control }));
});

test('readTransactions and readQuote check every field', () => {
  const row = {
    id: ID,
    kind: 'relay',
    state: 'succeeded',
    evmAddress: `0x${'12'.repeat(20)}`,
    txHash: ID,
    nonce: 4,
    attempts: 1,
    createdAt: 1,
    finishedAt: 2,
    gasUsed: '161708',
    feeWei: '105000000000000',
    operator: null,
    detail: null,
    charge: {
      token: '0x0000000000000000000000000000000000000000',
      amount: '120000000000000',
      quotedGas: '200000',
      estimatedGas: '180000',
      estimatedCostWei: '118000000000000'
    }
  };
  const page = readTransactions({ chainId: 8453, pending: [], rows: [row], nextBefore: 5 });
  assert.equal(page.rows[0].charge?.estimatedGas, '180000');
  const badRow = { ...row, txHash: '0x12' };
  assert.throws(() => readTransactions({ chainId: 8453, pending: [], rows: [badRow], nextBefore: null }));

  const quote = {
    chainId: 8453,
    token: `0x${'83'.repeat(20)}`,
    tokenSymbol: 'USDC',
    tokenDecimals: 6,
    nativeSymbol: 'ETH',
    amountIn: '412180044',
    amountOut: '120710000000000000',
    minAmountOut: '120106450000000000',
    poolFee: 500,
    referenceOut: '120790000000000000',
    deviationBps: -7,
    gas: { units: '152400', feeWei: '99822000000000' },
    steps: ['approve', 'swap'],
    validUntil: 1_800_000_030
  };
  assert.deepEqual(readQuote(quote).steps, ['approve', 'swap']);
  assert.throws(() => readQuote({ ...quote, steps: ['swap', 'approve'] }));
  assert.throws(() => readQuote({ ...quote, minAmountOut: 120106450000000000 }));
});
