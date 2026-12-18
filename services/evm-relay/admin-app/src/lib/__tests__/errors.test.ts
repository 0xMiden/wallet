// The error reader, the error sentences and the readers of the API answers.
// Run: yarn admin:test (in services/evm-relay).
import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { controlBody, overviewBody, TARGET } from '../__fixtures__/overview';
import { errorFromBody, readControl, readControlResponse, readOverview, readQuote, readTransactions } from '../api';
import { ApiError, errorText, isSessionError, SESSION_TEXT } from '../errors';

const ID = `0x${'ab'.repeat(32)}`;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('errors', () => {
  test('errorFromBody reads an ErrorBody; 401 and 403 end the session', () => {
    const busy = errorFromBody(409, { error: 'busy', message: 'pending', id: ID });
    expect(busy.kind).toBe('api');
    expect(busy.code).toBe('busy');
    expect(busy.id).toBe(ID);
    expect(errorFromBody(409, { error: 'busy', message: 'x', id: 'not-an-id' }).id).toBeNull();
    expect(errorFromBody(429, { error: 'rate_limited', message: 'x', retryAfter: 2.2 }).retryAfter).toBe(3);
    expect(errorFromBody(401, { error: 'unauthorized', message: 'x' }).kind).toBe('session');
    expect(errorFromBody(403, null).kind).toBe('session');
    expect(errorFromBody(500, 'text').kind).toBe('shape');
  });

  test('errorText says what happened and what to do', () => {
    const api = (code: string, extra: { message?: string; retryAfter?: number } = {}) =>
      new ApiError({ kind: 'api', status: 400, code, ...extra });
    expect(errorText(new ApiError({ kind: 'session' }))).toBe(SESSION_TEXT);
    expect(errorText(api('unauthorized'))).toBe(SESSION_TEXT);
    expect(errorText(api('forbidden'))).toBe(SESSION_TEXT);
    expect(errorText(new ApiError({ kind: 'network' }))).toMatch(/did not answer/);
    expect(errorText(new ApiError({ kind: 'shape' }))).toMatch(/Reload the page/);
    expect(errorText(api('quote_changed'))).toMatch(/price moved/);
    expect(errorText(api('price_check_failed'), { maxDeviationBps: 300 })).toMatch(/by more than 3%/);
    expect(errorText(api('amount_too_low'), { minSwapUsd: 5 })).toMatch(/minimum of 5 USD/);
    expect(errorText(api('rate_limited', { retryAfter: 7 }))).toMatch(/in 7 s/);
    expect(errorText(api('invalid_request', { message: 'amountIn is not a decimal string' }))).toMatch(/amountIn/);
    expect(errorText(api('something_new', { message: 'detail' }))).toMatch(/400 something_new: detail/);
    expect(errorText(new Error('x'))).toMatch(/Reload the page/);
    for (const text of [errorText(api('busy')), errorText(api('no_route'))]) {
      expect(text).not.toContain('!');
    }
  });

  test('isSessionError', () => {
    expect(isSessionError(new ApiError({ kind: 'session' }))).toBe(true);
    expect(isSessionError(new ApiError({ kind: 'api', code: 'forbidden' }))).toBe(true);
    expect(isSessionError(new ApiError({ kind: 'api', code: 'busy' }))).toBe(false);
    expect(isSessionError(new Error('x'))).toBe(false);
  });
});

describe('readers', () => {
  test('readOverview accepts the contract shape and refuses a wrong amount', () => {
    const read = readOverview(overviewBody());
    expect(read.chains).toHaveLength(2);
    expect(read.chains[0]?.status).toBe('unavailable');
    const base = read.chains[1];
    expect(base?.status === 'ok' ? base.stats.charges?.relays : null).toBe(8439);

    const withoutCharges = overviewBody({ charges: false });
    const noCharges = readOverview(withoutCharges).chains[1];
    expect(noCharges?.status === 'ok' ? noCharges.stats.charges : 'unread').toBeNull();

    expect(() => readOverview(overviewBody({ nativeBalance: '1.5' }))).toThrow();
    expect(() => readOverview(overviewBody({ gasLevel: 'fine' }))).toThrow();
  });

  test('readControl reads ChainControlView and refuses a broken one', () => {
    const read = readControl(controlBody());
    expect(read.paused).toBe(true);
    expect(read.targets.rules).toBe(true);
    expect(read.targets.list[0]?.address).toBe(TARGET);
    expect(read.targets.change?.operator).toBe('ops@miden.team');
    const listChain = { source: 'deploy', rules: false, list: [{ address: TARGET, label: null }], deploy: [TARGET] };
    const listRead = readControl({ paused: false, pausedChange: null, targets: { ...listChain, change: null } });
    expect(listRead.targets.rules).toBe(false);
    // A chain with no call rule: no target, and the list is empty.
    const noRule = { source: 'deploy', rules: true, list: [], deploy: [], change: null };
    expect(readControl({ paused: false, pausedChange: null, targets: noRule }).targets.list).toEqual([]);

    const targets = controlBody().targets;
    const broken = [
      { ...controlBody(), paused: 'yes' },
      { ...controlBody(), pausedChange: { operator: 'x' } },
      { ...controlBody(), targets: { ...targets, source: 'operator' } },
      { ...controlBody(), targets: { ...targets, rules: 'yes' } },
      { ...controlBody(), targets: { ...targets, rules: null } },
      // The list is never null: "any contract" is not a state of the new Worker.
      { ...controlBody(), targets: { ...targets, list: null } },
      { ...controlBody(), targets: { ...targets, list: [] } },
      { ...controlBody(), targets: { ...targets, source: 'deploy', list: [] } },
      { ...controlBody(), targets: { ...targets, list: [{ address: '0x12', label: null }] } },
      { ...controlBody(), targets: { ...targets, list: [{ address: TARGET, label: '' }] } },
      { ...controlBody(), targets: { ...targets, list: [{ address: TARGET }] } },
      { ...controlBody(), targets: { ...targets, deploy: null } },
      { ...controlBody(), targets: { ...targets, deploy: 'any' } },
      { ...controlBody(), targets: undefined }
    ];
    for (const value of broken) expect(() => readControl(value)).toThrow();
    const tooMany = {
      ...controlBody(),
      targets: {
        ...targets,
        list: Array.from({ length: 33 }, (_, i) => ({
          address: `0x${(i + 1).toString(16).padStart(40, '0')}`,
          label: null
        }))
      }
    };
    expect(() => readControl(tooMany)).toThrow();

    expect(readControlResponse({ chainId: 8453, control: controlBody() }).chainId).toBe(8453);
    expect(() => readControlResponse({ chainId: '8453', control: controlBody() })).toThrow();
    expect(() => readControlResponse({ chainId: 8453 })).toThrow();
  });

  test('readOverview: a missing control hides the controls; a null control could not be read', () => {
    const absent = readOverview(overviewBody());
    for (const chain of absent.chains) {
      expect(chain.control).toBeNull();
      expect(chain.controlAbsent).toBe(true);
    }
    const read = readOverview(overviewBody({ controls: [null, controlBody()] }));
    expect(read.chains[0]?.control).toBeNull();
    expect(read.chains[0]?.controlAbsent).toBe(false);
    expect(read.chains[1]?.control?.paused).toBe(true);
    expect(() => readOverview(overviewBody({ controls: [undefined, { ...controlBody(), paused: 1 }] }))).toThrow();
  });

  test('readOverview: a control of a Worker older than the call rules could not be read; the page stays', () => {
    const { rules, ...oldTargets } = controlBody().targets;
    expect(rules).toBe(true);
    const old = overviewBody({
      controls: [
        { ...controlBody(), targets: oldTargets },
        { ...controlBody(), targets: { ...oldTargets, list: null } }
      ]
    });
    const logged: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((text: string) => {
      logged.push(text);
    });
    const read = readOverview(old);
    for (const chain of read.chains) {
      expect(chain.control).toBeNull();
      expect(chain.controlAbsent).toBe(false);
    }
    readOverview(old);
    // The console gets the message one time only, also after a second read.
    expect(logged).toHaveLength(1);
    // The answer of a write of an older Worker is a shape error: the page cannot tell what the Worker did.
    expect(() => readControlResponse({ chainId: 8453, control: { ...controlBody(), targets: oldTargets } })).toThrow();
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
    expect(page.rows[0]?.charge?.estimatedGas).toBe('180000');
    const badRow = { ...row, txHash: '0x12' };
    expect(() => readTransactions({ chainId: 8453, pending: [], rows: [badRow], nextBefore: null })).toThrow();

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
    expect(readQuote(quote).steps).toEqual(['approve', 'swap']);
    expect(() => readQuote({ ...quote, steps: ['swap', 'approve'] })).toThrow();
    expect(() => readQuote({ ...quote, minAmountOut: 120106450000000000 })).toThrow();
  });
});
