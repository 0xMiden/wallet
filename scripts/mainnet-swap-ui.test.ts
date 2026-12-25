/** @jest-environment node */
import { db as walletDb } from 'lib/miden/repo';

import {
  quotedSwapMinimum,
  validateSwapEta,
  validateSwapReview,
  submitSwapOnce,
  resumeSwapAutoAcceptInPage,
  runPreparedSwap,
  cachedSolverRegistry,
  prepareMainnetSwapReview,
  stopsPairAmountSearch,
  swapQuoteRefusal
} from '../playwright/e2e/helpers/mainnet-swap-ui';

it('selects both tokens on the Command composer without using a second compact selector', async () => {
  const boundary = new Error('reached amount entry');
  const clicked: string[] = [];
  const locator = (path: string): any => ({
    or: () => locator(path),
    first: () => locator(`${path}.first`),
    nth: (i: number) => locator(`${path}.${i}`),
    getByTestId: (id: string) => locator(`${path}/${id}`),
    isVisible: async () => path === 'command-swap-composer',
    waitFor: async () => {},
    click: async () => {
      clicked.push(path);
    },
    fill: async () => {
      throw boundary;
    }
  });
  const wallet = {
    extensionId: 'wallet',
    page: { goto: jest.fn(), getByTestId: locator, waitForResponse: () => Promise.resolve() }
  };
  const asset = { symbol: 'USDCX', decimals: 6, hex: 'a' };
  await expect(
    Reflect.apply(prepareMainnetSwapReview, undefined, [
      wallet,
      'https://solver.example',
      asset,
      { ...asset, symbol: 'USDT', hex: 'b' },
      1_010_000n,
      1_000_000n
    ])
  ).rejects.toBe(boundary);
  expect(clicked).toEqual([
    'command-swap-composer/send-token-selector',
    'swap-token-USDCX',
    'command-swap-composer/command-swap-receive/command-swap-receive-token',
    'swap-token-USDT'
  ]);
});

const price = () => ({
  offeredFaucet: 'a',
  requestedFaucet: 'b',
  offeredDecimals: 6,
  requestedDecimals: 6,
  marketPrice: '1',
  fillPrice: '0.99995',
  feePpm: 50,
  asOf: 1_000
});
const eta = () => ({
  offeredFaucet: 'a',
  requestedFaucet: 'b',
  offeredAmount: '1010000',
  requestedAmount: '1009444',
  settlementsRunning: true,
  fillStatus: 'full',
  priceBand: 'at_market',
  reason: null,
  fillableOfferedAmount: '1010000',
  fillableRequestedAmount: '1009444',
  expectedRequestedAmount: '1009949'
});

describe('restoring one recovered swap automation setting', () => {
  const identity = {
    id: 'resume-tx',
    orderId: '123',
    account: 'mm1account',
    offeredFaucet: 'mm1a',
    requestedFaucet: 'mm1b',
    offer: '1010000',
    minimumReceive: '1009000',
    initiatedAt: 1_000
  };
  let db: IDBDatabase;
  beforeEach(async () => {
    await walletDb.open();
    db = walletDb.backendDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('transactions', 'readwrite');
      tx.objectStore('transactions').put({
        id: identity.id,
        type: 'swap',
        status: 2,
        accountId: identity.account,
        faucetId: identity.offeredFaucet,
        amount: 1010000n,
        extraInputs: {
          orderId: 123n,
          requestedFaucetId: identity.requestedFaucet,
          requestedAmount: 1009000n,
          autoConsume: false
        }
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
  async function setting(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const request = db.transaction('transactions', 'readonly').objectStore('transactions').get(identity.id);
      request.onsuccess = () => resolve(request.result.extraInputs.autoConsume);
      request.onerror = () => reject(request.error);
    });
  }
  it('resumes auto-accept only for the exact identified order', async () => {
    await resumeSwapAutoAcceptInPage(identity);
    expect(await setting()).toBe(true);
  });
  it.each([{ account: 'foreign' }, { offeredFaucet: 'foreign' }, { minimumReceive: '999999' }])(
    'does not restore automation after identity changes: %p',
    async change => {
      await expect(resumeSwapAutoAcceptInPage({ ...identity, ...change })).rejects.toThrow(/identity/);
      expect(await setting()).toBe(false);
    }
  );
});

describe('accepted cached solver registry', () => {
  const pairs = {
    tokens: [
      { faucetId: `0x${'1'.repeat(30)}`, ticker: 'USDCX', decimals: 6, binanceAsset: 'USDC' },
      { faucetId: `0x${'2'.repeat(30)}`, ticker: 'ETH', decimals: 8, binanceAsset: 'ETH' }
    ],
    pairs: [{ faucetIds: [`0x${'1'.repeat(30)}`, `0x${'2'.repeat(30)}`] }]
  };
  const config = { body: { network: 'mainnet', version: 18, swap: { etaUrl: 'https://solver.example/base/' } } };
  const derived = { network: 'mainnet', version: 18, swap: { pairs: { state: 'ok', value: pairs } } };
  it('uses the accepted registry even when hydration made no new HTTP request', () => {
    expect(cachedSolverRegistry(config, derived)).toEqual({
      service: 'https://solver.example/base',
      pairs,
      priceAssets: new Map(),
      tokenListLoaded: false
    });
  });
  it('retains verified stablecoin price assets omitted by the solver registry parser', () => {
    const tokenList = {
      fetchedAt: Date.now(),
      body: {
        tokens: [
          { network: 'mainnet', faucetId: 'mm1verified-stable', symbol: 'USDT' },
          { network: 'testnet', faucetId: 'mtst1other', symbol: 'ETH' }
        ]
      }
    };
    expect(cachedSolverRegistry(config, derived, [tokenList])).toMatchObject({
      priceAssets: new Map([['mm1verified-stable', 'USDT']])
    });
  });
  it('falls back to a valid legacy price list, but never prices from malformed cache data', () => {
    const valid = {
      fetchedAt: Date.now(),
      body: { tokens: [{ network: 'mainnet', faucetId: 'mm1verified-btc', symbol: 'WBTC', binanceAsset: 'BTC' }] }
    };
    const bad = { fetchedAt: Date.now(), body: { tokens: [{ symbol: 'USDT' }] } };
    expect(cachedSolverRegistry(config, derived, [bad, valid])).toMatchObject({
      priceAssets: new Map([['mm1verified-btc', 'BTC']])
    });
    expect(cachedSolverRegistry(config, derived, [bad])).toMatchObject({
      priceAssets: new Map()
    });
  });
  it('refuses mismatched versions, networks, failed registry reads and insecure endpoints', () => {
    expect(() => cachedSolverRegistry(config, { ...derived, version: 17 })).toThrow();
    expect(() => cachedSolverRegistry(config, { ...derived, network: 'testnet' })).toThrow();
    expect(() => cachedSolverRegistry(config, { ...derived, swap: { pairs: { state: 'error' } } })).toThrow();
    expect(() =>
      cachedSolverRegistry({ body: { ...config.body, swap: { etaUrl: 'http://solver.example' } } }, derived)
    ).toThrow();
  });
});

describe('read-only preparation versus possibly submitted swaps', () => {
  it('records proven non-submission when preparation fails, but not when submitting fails', async () => {
    let unspent = 0;
    await expect(
      runPreparedSwap(
        async () => {
          throw new Error('quote outage');
        },
        () => {
          unspent++;
        }
      )
    ).rejects.toThrow('quote outage');
    expect(unspent).toBe(1);
    await expect(
      runPreparedSwap(
        async () => async () => {
          throw new Error('submission response lost');
        },
        () => {
          unspent++;
        }
      )
    ).rejects.toThrow('submission response lost');
    expect(unspent).toBe(1);
  });
});

describe('fresh forward swap review retry', () => {
  const authorizedOffer = 1_010_000n;
  const authorizedMinimum = 1_009_000n;
  const expiresAt = 12_000;
  const belowFloor = { offer: authorizedOffer, minimum: authorizedMinimum - 1n };
  const runForwardSwap: (
    prepare: () => Promise<() => Promise<void>>,
    unspent: () => void,
    reviewRetryDeadline: number
  ) => Promise<void> = runPreparedSwap;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(expiresAt - 1);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function fixture(...reviews: ({ offer: bigint; minimum: bigint } | Error)[]) {
    const arm = jest.fn();
    const submit = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const unspent = jest.fn();
    const prepare = jest.fn(async () => {
      const review = reviews.shift();
      if (review instanceof Error) throw review;
      const { offer, minimum } = review ?? { offer: authorizedOffer, minimum: authorizedMinimum };
      validateSwapReview(offer, minimum, authorizedOffer, authorizedMinimum);
      arm();
      return submit;
    });
    return { arm, submit, unspent, prepare };
  }

  it('refreshes a same-offer quote below the original floor once before arming', async () => {
    const { arm, submit, unspent, prepare } = fixture(belowFloor);

    await expect(runForwardSwap(prepare, unspent, expiresAt)).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(unspent).not.toHaveBeenCalled();
  });

  it('reports persistent verified floor drift only after the fresh review is also too low', async () => {
    const { arm, submit, unspent, prepare } = fixture(belowFloor, belowFloor);

    const result = runForwardSwap(prepare, unspent, expiresAt);
    await expect(result).rejects.toThrow();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(arm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toMatchObject({ name: 'MainnetSwapFloorUnavailable' });
  });

  it('keeps a failed refresh as its original preparation error', async () => {
    const failure = new Error('quote transport lost');
    const { arm, submit, unspent, prepare } = fixture(belowFloor, failure);

    await expect(runForwardSwap(prepare, unspent, expiresAt)).rejects.toBe(failure);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(arm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
  });

  it('does not declare persistent floor drift when expiry elapses during the refresh', async () => {
    const { arm, submit, unspent, prepare } = fixture(belowFloor, belowFloor);
    const readReview = jest.fn(async () => {
      if (prepare.mock.calls.length === 1) jest.spyOn(Date, 'now').mockReturnValue(expiresAt);
      return prepare();
    });

    await expect(runForwardSwap(readReview, unspent, expiresAt)).rejects.not.toMatchObject({
      name: 'MainnetSwapFloorUnavailable'
    });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(arm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'a mismatched offer', review: { ...belowFloor, offer: authorizedOffer + 1n }, deadline: expiresAt },
    { name: 'a zero minimum', review: { ...belowFloor, minimum: 0n }, deadline: expiresAt },
    { name: 'an expired authorization', review: belowFloor, deadline: expiresAt - 1 }
  ])('does not refresh $name', async ({ review, deadline }) => {
    const { arm, submit, unspent, prepare } = fixture(review);

    await expect(runForwardSwap(prepare, unspent, deadline)).rejects.not.toMatchObject({
      name: 'MainnetSwapFloorUnavailable'
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(arm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
  });

  it('leaves the refresh disabled for callers without an explicit deadline', async () => {
    const { arm, submit, unspent, prepare } = fixture(belowFloor);

    await expect(runPreparedSwap(prepare, unspent)).rejects.not.toMatchObject({ name: 'MainnetSwapFloorUnavailable' });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(arm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
  });

  it('never prepares or submits again after an ambiguous submission error', async () => {
    const { arm, submit, unspent, prepare } = fixture();
    const failure = new Error('submission response lost');
    submit.mockRejectedValue(failure);

    await expect(runForwardSwap(prepare, unspent, expiresAt)).rejects.toBe(failure);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(unspent).not.toHaveBeenCalled();
  });
});

describe('live nightly swap pre-sign boundary', () => {
  it('uses the wallet fill price and 5 bps slippage, rounding down in token base units', () => {
    expect(quotedSwapMinimum(price(), 'a', 'b', 6, 6, 1_010_000n, 1_000_000)).toBe(1_009_444n);
  });
  it.each(['stale', 'future', 'scale', 'pair', 'zero price'])('rejects %s price', mode => {
    const p = price();
    if (mode === 'stale') p.asOf = 900;
    if (mode === 'future') p.asOf = 1_031;
    if (mode === 'scale') p.offeredDecimals = 8;
    if (mode === 'pair') p.requestedFaucet = 'other';
    if (mode === 'zero price') p.fillPrice = '0';
    expect(() => quotedSwapMinimum(p, 'a', 'b', 6, 6, 1_010_000n, 1_000_000)).toThrow();
  });
  it('requires an exact fully fillable live order, not a partial or stale-pair response', () => {
    expect(() => validateSwapEta(eta(), 'a', 'b', 1_010_000n, 1_009_444n)).not.toThrow();
    for (const change of [
      { settlementsRunning: false },
      { fillStatus: 'partial' },
      { offeredAmount: '2' },
      { priceBand: 'tolerated' },
      { fillableOfferedAmount: '1000000' },
      { requestedFaucet: 'foreign' }
    ]) {
      expect(() => validateSwapEta({ ...eta(), ...change }, 'a', 'b', 1_010_000n, 1_009_444n)).toThrow();
    }
  });
  it('rejects drift below the uploaded minimum or a larger offer before signing', () => {
    expect(() => validateSwapReview(1_010_000n, 1_009_444n, 1_010_000n, 1_009_000n)).not.toThrow();
    expect(() => validateSwapReview(1_010_000n, 1_008_999n, 1_010_000n, 1_009_000n)).toThrow();
    expect(() => validateSwapReview(1_010_001n, 1_009_444n, 1_010_000n, 1_009_000n)).toThrow();
  });
  it('cannot submit twice even after the first submit loses its response', async () => {
    let submissions = 0;
    const submit = submitSwapOnce(async () => {
      submissions++;
      throw new Error('transport lost');
    });
    await expect(submit()).rejects.toThrow('transport lost');
    await expect(submit()).rejects.toThrow(/already attempted/);
    expect(submissions).toBe(1);
  });
});

describe('prepareMainnetSwapReview order type and readiness gate', () => {
  const originalDocument = Reflect.get(globalThis, 'document');
  const fetchMock = jest.fn();
  const assetA = {
    faucetId: 'mm1a',
    hex: 'a',
    symbol: 'USDCX',
    decimals: 6,
    balance: '10000000',
    usdMicros: '1000000'
  };
  const assetB = {
    faucetId: 'mm1b',
    hex: 'b',
    symbol: 'USDT',
    decimals: 6,
    balance: '0',
    usdMicros: '1000000'
  };

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalDocument === undefined) {
      Reflect.deleteProperty(globalThis, 'document');
    } else {
      Reflect.set(globalThis, 'document', originalDocument);
    }
  });

  function createReviewFixture({ allowPublicEnable }: { allowPublicEnable: boolean }) {
    const clicked: string[] = [];
    let orderType: 'private' | 'public' = 'private';
    let drawerOpen = false;
    let autoConsumeOn = true;
    let expiry: '2m' | '1h' | '1d' | '7d' = '2m';
    let expiryExpanded = false;
    let submitEnabled = false;
    const etaBody = eta();

    jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => etaBody
    });

    Reflect.set(globalThis, 'document', {
      querySelector: (selector: string) => {
        if (selector === '[data-testid="command-swap-receive-amount"]') {
          return { textContent: '1.009444' };
        }
        if (selector === '[data-testid="swap-order-type-row"] [data-testid="swap-order-type-tag"]') {
          return { textContent: orderType === 'public' ? 'Public' : 'Private' };
        }
        if (selector === '[data-testid="swap-auto-consume"]') {
          return {
            getAttribute: (name: string) => {
              if (name === 'aria-checked') return autoConsumeOn ? 'true' : 'false';
              if (name === 'data-state') return autoConsumeOn ? 'checked' : 'unchecked';
              return null;
            }
          };
        }
        const presetMatch = selector.match(/^\[data-testid="swap-expiry-preset-(2m|1h|1d|7d)"\]$/);
        if (presetMatch) {
          if (!expiryExpanded) return null;
          return {
            getAttribute: (attr: string) => (attr === 'aria-checked' ? String(expiry === presetMatch[1]) : null)
          };
        }
        if (selector === '[data-testid="swap-submit"]') {
          return {
            disabled: !submitEnabled,
            getAttribute: () => null
          };
        }
        return null;
      }
    });

    const locator = (path: string): any => ({
      or: () => locator(path),
      first: () => locator(path),
      locator: (sub: string) => locator(`${path}/${sub}`),
      getByTestId: (id: string) => locator(`${path}/${id}`),
      isVisible: async () => path === 'command-swap-composer' || path === 'swap-order-type-row',
      isEnabled: async () => path === 'swap-submit' && submitEnabled,
      waitFor: async ({ state }: { state?: string } = {}) => {
        if (path === 'transfer-type-drawer' && state === 'visible' && !drawerOpen) {
          throw new Error('drawer did not open');
        }
        if (path === 'transfer-type-drawer' && state === 'hidden' && drawerOpen) {
          throw new Error('drawer did not close');
        }
      },
      inputValue: async () => '1.01',
      textContent: async () => '1.009444',
      evaluate: async (fn: (node: { getAttribute: (name: string) => string | null }) => boolean) =>
        fn({
          getAttribute: (name: string) => {
            if (name === 'aria-checked') return autoConsumeOn ? 'true' : 'false';
            if (name === 'data-state') return autoConsumeOn ? 'checked' : 'unchecked';
            return null;
          }
        }),
      click: async () => {
        clicked.push(path);
        if (path === 'swap-order-type-row') drawerOpen = true;
        if (path === 'transfer-type-drawer/transfer-type-public') {
          orderType = 'public';
          submitEnabled = allowPublicEnable;
        }
        if (path === 'transfer-type-drawer/transfer-type-done') drawerOpen = false;
        if (path === 'swap-auto-consume') autoConsumeOn = false;
        if (path === 'swap-expiry-row/button[aria-expanded]') expiryExpanded = !expiryExpanded;
        const presetMatch = path.match(/^swap-expiry-preset-(2m|1h|1d|7d)$/);
        if (presetMatch) {
          if (!expiryExpanded) throw new Error('swap-expiry-row must be expanded before clicking preset');
          expiry = presetMatch[1] as '2m' | '1h' | '1d' | '7d';
        }
      },
      fill: async () => {}
    });

    const wallet = {
      extensionId: 'wallet',
      page: {
        goto: jest.fn(),
        getByTestId: locator,
        waitForResponse: async () => ({
          ok: () => true,
          status: () => 200,
          url: () =>
            'https://solver.example/v2/swap-eta?offered_faucet=a&requested_faucet=b&offered_amount=1010000&requested_amount=1009444',
          json: async () => etaBody
        }),
        waitForFunction: async (fn: (arg?: unknown) => boolean, arg?: unknown) => {
          if (!fn(arg)) throw new Error('waitForFunction condition stayed false');
        },
        waitForURL: jest.fn()
      }
    };

    return {
      wallet,
      clicked,
      setSubmitEnabled: (enabled: boolean) => {
        submitEnabled = enabled;
      },
      getOrderType: () => orderType,
      getAutoConsume: () => autoConsumeOn,
      getExpiry: () => expiry,
      isExpiryExpanded: () => expiryExpanded
    };
  }

  it('switches Private default to Public, turns off auto-consume, selects 7d expiry, and enables swap-submit before arming', async () => {
    const { wallet, clicked, getOrderType, getAutoConsume, getExpiry } = createReviewFixture({
      allowPublicEnable: true
    });
    const prepared = await Reflect.apply(prepareMainnetSwapReview, undefined, [
      wallet,
      'https://solver.example',
      assetA,
      assetB,
      1_010_000n,
      1_009_000n
    ]);
    expect(getOrderType()).toBe('public');
    expect(getAutoConsume()).toBe(false);
    expect(getExpiry()).toBe('7d');
    expect(prepared.minimumReceive).toBe('1009444');
    expect(clicked).toEqual([
      'command-swap-composer/send-token-selector',
      'swap-token-USDCX',
      'command-swap-composer/command-swap-receive/command-swap-receive-token',
      'swap-token-USDT',
      'swap-review-submit',
      'swap-advanced-options-toggle',
      'swap-order-type-row',
      'transfer-type-drawer/transfer-type-public',
      'transfer-type-drawer/transfer-type-done',
      'swap-auto-consume',
      'swap-expiry-row/button[aria-expanded]',
      'swap-expiry-preset-7d'
    ]);
    await prepared.submit();
    expect(clicked.at(-1)).toBe('swap-submit');
  });

  it('leaves swap expiry untouched when 2m is passed explicitly', async () => {
    const { wallet, clicked, getExpiry, isExpiryExpanded } = createReviewFixture({ allowPublicEnable: true });
    await Reflect.apply(prepareMainnetSwapReview, undefined, [
      wallet,
      'https://solver.example',
      assetA,
      assetB,
      1_010_000n,
      1_009_000n,
      () => {},
      '2m'
    ]);
    expect(getExpiry()).toBe('2m');
    expect(isExpiryExpanded()).toBe(false);
    expect(clicked).not.toContain('swap-expiry-row/button[aria-expanded]');
    expect(clicked).not.toContain('swap-expiry-preset-2m');
  });

  it('throws during preparation so runPreparedSwap marks the attempt unspent when swap-submit stays disabled', async () => {
    const { wallet } = createReviewFixture({ allowPublicEnable: false });
    const unspent = jest.fn();
    const onBeforeSubmit = jest.fn();
    await expect(
      runPreparedSwap(async () => {
        const prepared = await Reflect.apply(prepareMainnetSwapReview, undefined, [
          wallet,
          'https://solver.example',
          assetA,
          assetB,
          1_010_000n,
          1_009_000n,
          () => {},
          '7d',
          onBeforeSubmit
        ]);
        return prepared.submit;
      }, unspent)
    ).rejects.toThrow('The wallet refused the live swap review');
    expect(onBeforeSubmit).not.toHaveBeenCalled();
    expect(unspent).toHaveBeenCalledTimes(1);
  });

  it('calls onBeforeSubmit with the reviewed minimum only after submitButton stays enabled inside submit()', async () => {
    const { wallet, clicked } = createReviewFixture({ allowPublicEnable: true });
    const onBeforeSubmit = jest.fn((minimumReceive: string) => {
      expect(minimumReceive).toBe('1009444');
      expect(clicked.at(-1)).not.toBe('swap-submit');
    });
    const prepared = await Reflect.apply(prepareMainnetSwapReview, undefined, [
      wallet,
      'https://solver.example',
      assetA,
      assetB,
      1_010_000n,
      1_009_000n,
      () => {},
      '7d',
      onBeforeSubmit
    ]);
    expect(onBeforeSubmit).not.toHaveBeenCalled();
    await prepared.submit();
    expect(onBeforeSubmit).toHaveBeenCalledTimes(1);
    expect(onBeforeSubmit).toHaveBeenCalledWith('1009444');
    expect(clicked.at(-1)).toBe('swap-submit');

    const disabledFixture = createReviewFixture({ allowPublicEnable: true });
    const disabledCallback = jest.fn();
    const disabledPrepared = await Reflect.apply(prepareMainnetSwapReview, undefined, [
      disabledFixture.wallet,
      'https://solver.example',
      assetA,
      assetB,
      1_010_000n,
      1_009_000n,
      () => {},
      '7d',
      disabledCallback
    ]);
    disabledFixture.setSubmitEnabled(false);
    await expect(disabledPrepared.submit()).rejects.toThrow('The wallet refused the live swap review');
    expect(disabledCallback).not.toHaveBeenCalled();
    expect(disabledFixture.clicked).not.toContain('swap-submit');
  });
});

describe('stopsPairAmountSearch', () => {
  const refusalFor = (body: object) => {
    try {
      validateSwapEta({ ...eta(), ...body }, 'a', 'b', 1_010_000n, 1_009_444n);
    } catch (error) {
      return swapQuoteRefusal(error);
    }
    throw new Error('Expected quote refusal');
  };

  it('stops probing larger amounts on illiquid, paused, or unavailable pairs', () => {
    const illiquid = refusalFor({
      fillStatus: 'none',
      reason: 'liquidity',
      fillableOfferedAmount: '0',
      fillableRequestedAmount: '0'
    });
    const paused = refusalFor({ settlementsRunning: false });
    const unavailable = refusalFor({
      priceBand: null,
      fillStatus: 'none',
      reason: 'no_market',
      fillableOfferedAmount: '0',
      fillableRequestedAmount: '0'
    });
    expect(stopsPairAmountSearch(illiquid)).toBe(true);
    expect(stopsPairAmountSearch(paused)).toBe(true);
    expect(stopsPairAmountSearch(unavailable)).toBe(true);
  });

  it('keeps searching when a pair is only off-market or has no refusal', () => {
    const offMarket = refusalFor({
      priceBand: 'off_market',
      fillStatus: 'none',
      reason: 'price',
      fillableOfferedAmount: '0',
      fillableRequestedAmount: '0'
    });
    expect(stopsPairAmountSearch(offMarket)).toBe(false);
    expect(stopsPairAmountSearch({ errorCode: 'quote_price_stale', endpoint: 'inicio_pair_price' })).toBe(false);
    expect(stopsPairAmountSearch({ errorCode: 'quote_price_clock_skew', endpoint: 'inicio_pair_price' })).toBe(false);
    expect(stopsPairAmountSearch(undefined)).toBe(false);
  });
});
