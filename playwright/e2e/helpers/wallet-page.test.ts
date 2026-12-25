import type { Page } from '@playwright/test';

import { fakeConfirmationApp, type CreateAttemptOutcome } from './confirmation-app-fake';
import { BadgeEarnedSheetError, ChromeWalletPage, installBadgeEarnedHandler } from './wallet-page';

jest.mock('@playwright/test', () => ({
  expect: (locator: {
    waitFor(options: { state: string; timeout?: number }): Promise<void>;
    count(): Promise<number>;
    isEnabled(): Promise<boolean>;
  }) => ({
    toBeVisible: (options: { timeout?: number }) => locator.waitFor({ state: 'visible', ...options }),
    toHaveCount: async (expected: number) => {
      const actual = await locator.count();
      if (actual !== expected) throw new Error(`Expected ${expected} matches, got ${actual}`);
    },
    toBeEnabled: async () => {
      if (!(await locator.isEnabled())) throw new Error('Command Review is disabled');
    }
  })
}));

function makePage(): Page {
  return {
    url: () => 'chrome-extension://test/fullpage.html#/',
    waitForFunction: jest.fn(async () => undefined),
    waitForTimeout: jest.fn(async () => undefined),
    evaluate: jest.fn(async <T>(callback: (arg: T) => unknown, arg: T) => callback(arg))
  } as unknown as Page;
}

/**
 * `appearOnWait` models rows that have not committed when the drawer opens and arrive while the
 * helper waits. That is the real timing the stress driver hits, and the only way to tell a waiting
 * gate from a bare point-in-time count. `waitForError`/`countError` model the OTHER way each read
 * fails - a closed page, a destroyed execution context - which is the only way to prove the reason
 * reaches the caller instead of being swallowed into "found 0".
 */
function makeSendPage(
  tokenIds: string[],
  opts: {
    appearOnWait?: string[];
    waitForError?: string;
    countError?: string;
    requestedSymbol?: { symbol: string; tokenId: string };
    pickerTestIds?: { initial: string[]; afterWait?: string[] };
  } = {}
): { page: Page; clickedTokenIds: string[] } {
  const appearOnWait = opts.appearOnWait ?? [];
  const present = new Set(tokenIds);
  const clickedTokenIds: string[] = [];
  const pickerMounted = [...(opts.pickerTestIds?.initial ?? [])];
  let pickerWaited = false;
  const noopLocator = {
    waitFor: jest.fn(async () => undefined),
    fill: jest.fn(async () => undefined),
    click: jest.fn(async () => undefined),
    textContent: jest.fn(async () => ''),
    count: jest.fn(async () => 0),
    isEnabled: jest.fn(async () => true),
    first() {
      return this;
    },
    getByTestId() {
      return this;
    }
  };
  const pickerLocator = (selector: string) => {
    const excluded = new Set<string>();
    for (const m of selector.matchAll(/:not\(\[data-testid=([^\]]+)\]\)/g)) {
      excluded.add(JSON.parse(m[1]!) as string);
    }
    const matching = () => pickerMounted.filter(id => !excluded.has(id));
    const entryAt = (index: number) => ({
      waitFor: jest.fn(async () => {
        if (matching().length === 0 && !pickerWaited) {
          pickerWaited = true;
          pickerMounted.push(...(opts.pickerTestIds?.afterWait ?? []));
        }
        if (matching().length === 0) throw new Error('picker waitFor timed out');
      }),
      getAttribute: jest.fn(async (name: string) => (name === 'data-testid' ? (matching()[index] ?? null) : null)),
      click: jest.fn(async () => {
        const id = matching()[index];
        if (!id) throw new Error(`no picker element at index ${index}`);
        clickedTokenIds.push(id);
      })
    });
    return {
      count: jest.fn(async () => matching().length),
      nth: (i: number) => entryAt(i),
      first: () => entryAt(0)
    };
  };
  const page = {
    url: () => 'chrome-extension://test/fullpage.html#/',
    goto: jest.fn(async () => undefined),
    waitForFunction: jest.fn(async () => undefined),
    waitForURL: jest.fn(async () => undefined),
    evaluate: jest.fn(async () => undefined),
    getByTestId: jest.fn((id: string) => {
      if (id === `send-token-${opts.requestedSymbol?.symbol}`) {
        return {
          ...noopLocator,
          count: jest.fn(async () => 1),
          click: jest.fn(async () => clickedTokenIds.push(opts.requestedSymbol!.tokenId))
        };
      }
      if (
        opts.pickerTestIds &&
        id.startsWith('send-token-') &&
        id !== 'send-token-search' &&
        id !== 'send-token-selector'
      ) {
        return {
          ...noopLocator,
          first: () => ({
            ...noopLocator,
            count: jest.fn(async () => (pickerMounted.includes(id) ? 1 : 0)),
            click: jest.fn(async () => clickedTokenIds.push(id))
          }),
          count: jest.fn(async () => (pickerMounted.includes(id) ? 1 : 0)),
          click: jest.fn(async () => clickedTokenIds.push(id))
        };
      }
      return noopLocator;
    }),
    locator: jest.fn((selector: string) => {
      if (selector === 'body') return noopLocator;
      if (selector.startsWith('[data-testid^="send-token-"]')) {
        return pickerLocator(selector);
      }
      const match = selector.match(/^\[data-token-id=(.+)\]$/);
      const tokenId = JSON.parse(match?.[1] ?? '""') as string;
      return {
        count: jest.fn(async () => {
          if (opts.countError !== undefined) throw new Error(opts.countError);
          return present.has(tokenId) ? 1 : 0;
        }),
        first: () => ({
          waitFor: jest.fn(async () => {
            if (opts.waitForError !== undefined) throw new Error(opts.waitForError);
            if (appearOnWait.includes(tokenId)) present.add(tokenId);
          }),
          click: jest.fn(async () => clickedTokenIds.push(tokenId))
        }),
        // The picker row itself carries both data-token-id and its send-token-* test id, so
        // nothing matches beneath it: a nested lookup is the harness looking in the wrong place.
        locator: jest.fn((inner: string) => {
          throw new Error(`nested lookup "${inner}" under the token row finds nothing`);
        })
      };
    })
  } as unknown as Page;

  return { page, clickedTokenIds };
}

function installBalanceState(state: Record<string, unknown>, notes: Array<Record<string, unknown>>): void {
  Object.defineProperty(window, '__TEST_STORE__', {
    configurable: true,
    value: { getState: () => state }
  });
  (jest.spyOn(chrome.storage.local, 'get') as unknown as jest.Mock).mockImplementation(
    (_keys: unknown, callback: (items: Record<string, unknown>) => void) => {
      callback({ miden_sync_data: { notes } });
    }
  );
}

describe('ChromeWalletPage balance scoping', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__TEST_STORE__');
    Reflect.deleteProperty(window, '__TEST_BALANCE_READ_STATE__');
    jest.restoreAllMocks();
  });

  it('filters by token symbol while keeping the unscoped aggregate path', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {
        'tracked-faucet': { symbol: 'TST', decimals: 8 }
      },
      fetchBalances: jest.fn(async () => undefined),
      balances: {
        'account-a': [
          { tokenId: 'tracked-faucet', metadata: { symbol: 'TST' }, balance: 10 },
          { tokenId: 'foreign-vault-faucet', metadata: { symbol: 'FOREIGN' }, balance: 2 }
        ]
      }
    };
    installBalanceState(state, [
      {
        id: 'tracked-note',
        faucetId: 'tracked-faucet',
        amountBaseUnits: '300000000'
      },
      {
        id: 'foreign-note',
        faucetId: 'foreign-note-faucet',
        amountBaseUnits: '400000000',
        metadata: { symbol: 'FOREIGN', decimals: 8 }
      }
    ]);
    const wallet = new ChromeWalletPage(makePage(), 'test');

    await expect(wallet.getBalance('tst')).resolves.toBe(13);
    await expect(wallet.getBalance()).resolves.toBe(19);
  });

  it('uses cached metadata for consumed assets and pending notes in symbol snapshots', async () => {
    const state = {
      assetsMetadata: {
        'tracked-faucet': { symbol: 'TST', decimals: 8 },
        'foreign-faucet': { symbol: 'FOREIGN', decimals: 8 }
      },
      balances: {
        'account-a': [
          { tokenId: 'tracked-faucet', balance: 10 },
          { tokenId: 'foreign-faucet', balance: 2 }
        ]
      },
      transactions: {}
    };
    installBalanceState(state, [
      { id: 'tracked-note', faucetId: 'tracked-faucet', amountBaseUnits: '300000000' },
      { id: 'foreign-note', faucetId: 'foreign-faucet', amountBaseUnits: '400000000' }
    ]);
    const wallet = new ChromeWalletPage(makePage(), 'test');

    const snapshot = await wallet.quickBalanceSnapshot({ symbol: 'tst' });

    expect(snapshot.balance).toBe(10);
    expect(snapshot.pendingSum).toBe(3);
    expect(snapshot.totalReportable).toBe(13);
    expect(snapshot).not.toHaveProperty('unidentified');
  });

  it('refreshes before delegating getBalance to the shared snapshot path', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: { 'tracked-faucet': { symbol: 'TST', decimals: 8 } },
      balances: { 'account-a': [{ tokenId: 'tracked-faucet', balance: 1 }] },
      transactions: {},
      fetchBalances: jest.fn(async () => {
        state.balances['account-a'] = [{ tokenId: 'tracked-faucet', balance: 10 }];
      })
    };
    installBalanceState(state, [{ id: 'tracked-note', faucetId: 'tracked-faucet', amountBaseUnits: '300000000' }]);
    const wallet = new ChromeWalletPage(makePage(), 'test');
    const snapshotSpy = jest.spyOn(wallet, 'quickBalanceSnapshot');

    await expect(wallet.getBalance('tst')).resolves.toBe(13);

    expect(state.fetchBalances).toHaveBeenCalledWith('account-a', state.assetsMetadata);
    expect(snapshotSpy).toHaveBeenCalledWith({ symbol: 'tst' });
    expect(state.fetchBalances.mock.invocationCallOrder[0]!).toBeLessThan(snapshotSpy.mock.invocationCallOrder[0]!);
  });

  it('does not treat a skipped in-flight refresh as a landed post-claim vault', async () => {
    const readState = { inFlight: true };
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(async () => {
        if (readState.inFlight) return;
        state.balances['account-a'] = [{ tokenId: 'native-faucet', balance: 10 }];
        state.balancesLastFetched['account-a'] = 2;
      })
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? readState : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');
    setTimeout(() => {
      readState.inFlight = false;
    }, 0);

    await wallet.refreshBalances();

    expect(state.balances['account-a'][0]?.balance).toBe(10);
  });

  it('rejects when an idle-started refresh returns without landing', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(async () => undefined)
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? { inFlight: false } : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');

    await expect(wallet.refreshBalances()).rejects.toThrow();
  });

  it('retries waitForBalanceAbove when a skipped refresh does not land', async () => {
    const wallet = new ChromeWalletPage(makePage(), 'test');
    jest.spyOn(wallet, 'triggerSync').mockResolvedValue(undefined);
    jest
      .spyOn(wallet, 'getBalance')
      .mockRejectedValueOnce(new Error('refreshBalances did not land for account-a'))
      .mockResolvedValueOnce(5);

    await expect(wallet.waitForBalanceAbove(1, 10_000)).resolves.toBe(5);
  });

  it('retries refreshBalancesLanded when an idle-started refresh does not land', async () => {
    let fetches = 0;
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(async () => {
        fetches += 1;
        if (fetches === 1) return;
        state.balances['account-a'] = [{ tokenId: 'native-faucet', balance: 10 }];
        state.balancesLastFetched['account-a'] = 2;
      })
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? { inFlight: false } : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');

    await wallet.refreshBalancesLanded(10_000);

    expect(state.balances['account-a'][0]?.balance).toBe(10);
  });

  it('rejects when a refresh stays in flight past the timeout', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(async () => undefined)
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? { inFlight: true } : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');
    const started = Date.now();

    await expect(wallet.refreshBalancesLanded(1_000)).rejects.toThrow('refreshBalances did not land');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(state.fetchBalances).not.toHaveBeenCalled();
  });

  it('rejects waitForBalanceAbove when a refresh stays in flight past the timeout', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(async () => undefined)
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? { inFlight: true } : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');
    jest.spyOn(wallet, 'triggerSync').mockResolvedValue(undefined);
    const started = Date.now();

    await expect(wallet.waitForBalanceAbove(1, 1_000)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('rejects when an idle-started fetch never settles past the timeout', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(() => new Promise(() => undefined))
    };
    installBalanceState(state, []);
    Object.defineProperty(window, '__TEST_BALANCE_READ_STATE__', {
      configurable: true,
      value: (account: string) => (account === 'account-a' ? { inFlight: false } : { inFlight: false })
    });
    const wallet = new ChromeWalletPage(makePage(), 'test');
    const started = Date.now();

    await expect(wallet.refreshBalancesLanded(1_000)).rejects.toThrow('refreshBalances did not land');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('rejects when a fetch with no idle hook never settles past the timeout', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balancesLastFetched: { 'account-a': 1 },
      balances: { 'account-a': [{ tokenId: 'native-faucet', balance: 100 }] },
      fetchBalances: jest.fn(() => new Promise(() => undefined))
    };
    installBalanceState(state, []);
    const wallet = new ChromeWalletPage(makePage(), 'test');
    const started = Date.now();

    await expect(wallet.refreshBalancesLanded(1_000)).rejects.toThrow('refreshBalances did not land');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('caps waitForBalanceAbove retry sleep to remaining time', async () => {
    const page = makePage();
    (page.waitForTimeout as jest.Mock).mockImplementation(
      (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    );
    const wallet = new ChromeWalletPage(page, 'test');
    jest.spyOn(wallet, 'triggerSync').mockResolvedValue(undefined);
    jest.spyOn(wallet, 'getBalance').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      throw new Error('refreshBalances did not land for account-a');
    });

    await expect(wallet.waitForBalanceAbove(1, 6_000)).rejects.toThrow();
    expect((page.waitForTimeout as jest.Mock).mock.calls[0]?.[0]).toBeLessThan(5_000);
  }, 15_000);

  it('delegates an unscoped getBalance call without inventing a filter', async () => {
    const state = {
      currentAccount: { publicKey: 'account-a' },
      assetsMetadata: {},
      balances: { 'account-a': [] },
      transactions: {},
      fetchBalances: jest.fn(async () => undefined)
    };
    installBalanceState(state, []);
    const wallet = new ChromeWalletPage(makePage(), 'test');
    const snapshotSpy = jest.spyOn(wallet, 'quickBalanceSnapshot');

    await wallet.getBalance();

    expect(snapshotSpy).toHaveBeenCalledWith(undefined);
  });

  it('isolates an exact faucet when another faucet uses the same symbol', async () => {
    const state = {
      balances: {
        'account-a': [
          { tokenId: 'tracked-faucet', metadata: { symbol: 'TST' }, balance: 10 },
          { tokenId: 'same-symbol-foreign-faucet', metadata: { symbol: 'TST' }, balance: 2 }
        ]
      },
      transactions: {}
    };
    installBalanceState(state, [
      {
        id: 'tracked-note',
        faucetId: 'tracked-faucet',
        amountBaseUnits: '300000000',
        metadata: { symbol: 'TST', decimals: 8 }
      },
      {
        id: 'same-symbol-foreign-note',
        faucetId: 'same-symbol-foreign-faucet',
        amountBaseUnits: '400000000',
        metadata: { symbol: 'TST', decimals: 8 }
      }
    ]);
    const wallet = new ChromeWalletPage(makePage(), 'test');

    const snapshot = await wallet.quickBalanceSnapshot({ faucetId: 'tracked-faucet' });
    const allAssets = await wallet.quickBalanceSnapshot();

    expect(snapshot.balance).toBe(10);
    expect(snapshot.pendingSum).toBe(3);
    expect(snapshot.totalReportable).toBe(13);
    expect(allAssets.totalReportable).toBe(19);
  });
});

describe('ChromeWalletPage exact token selection', () => {
  it('selects the requested token id when two rows share a symbol', async () => {
    const { page, clickedTokenIds } = makeSendPage(['faucet-a', 'faucet-b']);
    const wallet = new ChromeWalletPage(page, 'test');

    await wallet.sendTokens({
      recipientAddress: 'account-b',
      amount: '1',
      isPrivate: false,
      tokenId: 'faucet-b'
    });

    expect(clickedTokenIds).toEqual(['faucet-b']);
  });

  it('reports the row from the processing route as the send receipt', async () => {
    const { page } = makeSendPage(['faucet-a']);
    const route = { jsonValue: jest.fn(async () => 'wallet-row'), dispose: jest.fn(async () => {}) };
    (page.waitForFunction as jest.Mock).mockResolvedValueOnce(undefined).mockResolvedValueOnce(route);
    const onRow = jest.fn();
    const wallet = new ChromeWalletPage(page, 'test');

    await wallet.sendTokens(
      { recipientAddress: 'account-b', amount: '1', isPrivate: false, tokenId: 'faucet-a' },
      onRow
    );

    expect(onRow).toHaveBeenCalledWith('wallet-row');
    expect(route.dispose).toHaveBeenCalledTimes(1);
  });

  it('waits for a row that commits after the drawer opens', async () => {
    const { page, clickedTokenIds } = makeSendPage([], { appearOnWait: ['faucet-late'] });
    const wallet = new ChromeWalletPage(page, 'test');

    await wallet.sendTokens({
      recipientAddress: 'account-b',
      amount: '1',
      isPrivate: false,
      tokenId: 'faucet-late'
    });

    expect(clickedTokenIds).toEqual(['faucet-late']);
  });

  it('names why the wait failed instead of reporting an empty row set', async () => {
    const closed = 'Target page, context or browser has been closed';
    const { page, clickedTokenIds } = makeSendPage([], { waitForError: closed });
    const wallet = new ChromeWalletPage(page, 'test');

    await expect(
      wallet.sendTokens({ recipientAddress: 'account-b', amount: '1', isPrivate: false, tokenId: 'faucet-a' })
    ).rejects.toThrow(closed);
    expect(clickedTokenIds).toEqual([]);
  });

  it('names why the count failed even when the row attached', async () => {
    const destroyed = 'Execution context was destroyed';
    const { page } = makeSendPage(['faucet-a'], { countError: destroyed });
    const wallet = new ChromeWalletPage(page, 'test');

    await expect(
      wallet.sendTokens({ recipientAddress: 'account-b', amount: '1', isPrivate: false, tokenId: 'faucet-a' })
    ).rejects.toThrow(destroyed);
  });

  it('selects the requested symbol when its row is available', async () => {
    const { page, clickedTokenIds } = makeSendPage(['faucet-b'], {
      requestedSymbol: { symbol: 'TST', tokenId: 'faucet-b' }
    });
    const wallet = new ChromeWalletPage(page, 'test');

    await wallet.prepareSendReview({
      recipientAddress: 'account-b',
      amount: '1',
      isPrivate: false,
      tokenSymbol: 'TST'
    });
    expect(clickedTokenIds).toEqual(['faucet-b']);
  });

  it('refuses a missing requested symbol rather than selecting a different funded token', async () => {
    const { page, clickedTokenIds } = makeSendPage(['other-faucet']);
    const wallet = new ChromeWalletPage(page, 'test');

    await expect(
      wallet.prepareSendReview({ recipientAddress: 'account-b', amount: '1', isPrivate: false, tokenSymbol: 'MISSING' })
    ).rejects.toThrow('MISSING');
    expect(clickedTokenIds).toEqual([]);
  });

  it('fails instead of falling back when the requested token id is absent', async () => {
    const { page, clickedTokenIds } = makeSendPage(['faucet-a']);
    const wallet = new ChromeWalletPage(page, 'test');

    await expect(
      wallet.sendTokens({
        recipientAddress: 'account-b',
        amount: '1',
        isPrivate: false,
        tokenId: 'missing-faucet'
      })
    ).rejects.toThrow('missing-faucet');
    expect(clickedTokenIds).toEqual([]);
  });

  it('waits past picker chrome and skeletons when token is omitted, prefers non-USDCX, falls back to USDCX only, and throws when empty', async () => {
    const usdcxOnly = makeSendPage([], {
      pickerTestIds: {
        initial: ['send-token-selector', 'send-token-search', 'send-token-skeleton'],
        afterWait: ['send-token-USDCX']
      }
    });
    await new ChromeWalletPage(usdcxOnly.page, 'test').prepareSendReview({
      recipientAddress: 'account-b',
      amount: '1',
      isPrivate: false
    });
    expect(usdcxOnly.clickedTokenIds).toEqual(['send-token-USDCX']);

    const withToken = makeSendPage([], {
      pickerTestIds: {
        initial: ['send-token-selector', 'send-token-search', 'send-token-skeleton'],
        afterWait: ['send-token-USDCX', 'send-token-TST']
      }
    });
    await new ChromeWalletPage(withToken.page, 'test').prepareSendReview({
      recipientAddress: 'account-b',
      amount: '1',
      isPrivate: false
    });
    expect(withToken.clickedTokenIds).toEqual(['send-token-TST']);

    const chromeOnly = makeSendPage([], {
      pickerTestIds: {
        initial: ['send-token-selector', 'send-token-search', 'send-token-skeleton'],
        afterWait: []
      }
    });
    await expect(
      new ChromeWalletPage(chromeOnly.page, 'test').prepareSendReview({
        recipientAddress: 'account-b',
        amount: '1',
        isPrivate: false
      })
    ).rejects.toThrow('no token row to select');
    expect(chromeOnly.clickedTokenIds).toEqual([]);
  });
});

// A create whose first sync failed sat on Confirmation's failure screen until the 120 s Ready wait ran out, as on iOS.
describe('ChromeWalletPage.waitForCreatedWalletReady', () => {
  afterEach(() => jest.useRealTimers());

  /** A Playwright page over the shared Confirmation fake: `evaluate` runs the page function in its WebView. */
  function confirmationPage(
    outcomes: CreateAttemptOutcome[],
    failRead: () => string | undefined = () => undefined
  ): { page: Page; clicks: number[] } {
    const { evalJs, clicks } = fakeConfirmationApp(outcomes);
    const page = {
      evaluate: jest.fn(async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        const failure = failRead();
        if (failure !== undefined) throw new Error(failure);
        return evalJs(`return (${fn.toString()})(${JSON.stringify(arg) ?? ''});`);
      }),
      locator: jest.fn((selector: string) => ({
        click: jest.fn(async () => {
          await evalJs(`document.querySelector(${JSON.stringify(selector)}).click();`);
        })
      })),
      waitForTimeout: jest.fn((ms: number) => new Promise(resolve => setTimeout(resolve, ms)))
    } as unknown as Page;
    return { page, clicks };
  }

  async function outcomeOf(page: Page, timeoutMs = 120_000): Promise<{ settled: boolean; outcome: string }> {
    const wallet = new ChromeWalletPage(page, 'test');
    jest.useFakeTimers();
    let settled = false;
    const outcome = (
      wallet as unknown as { waitForCreatedWalletReady(label: string, timeoutMs: number): Promise<void> }
    )
      .waitForCreatedWalletReady('create(offchain)', timeoutMs)
      .then(
        () => 'ready',
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      )
      .finally(() => (settled = true));
    await jest.advanceTimersByTimeAsync(10_000);
    return { settled, outcome: settled ? await outcome : 'pending' };
  }

  it('waits for the home surface without pressing anything when the create succeeds', async () => {
    const { page, clicks } = confirmationPage(['ready']);

    await expect(outcomeOf(page)).resolves.toEqual({ settled: true, outcome: 'ready' });
    expect(clicks).toEqual([]);
  });

  it("presses the app's Retry once on the first failure screen and keeps waiting for the home surface", async () => {
    const { page, clicks } = confirmationPage(['fails', 'ready']);

    await expect(outcomeOf(page)).resolves.toEqual({ settled: true, outcome: 'ready' });
    expect(clicks).toEqual([0]);
  });

  it('fails at once, with the screen text, when the Retry fails too', async () => {
    const { page, clicks } = confirmationPage(['fails', 'fails', 'ready']);

    await expect(outcomeOf(page)).resolves.toEqual({
      settled: true,
      outcome:
        'create(offchain): wallet creation failed again after one Retry: ' +
        'Something went wrong Failed to sync state: RPC deadline exceeded Retry'
    });
    expect(clicks).toEqual([0]);
  });

  it('counts a read that failed as not yet', async () => {
    let failures = 2;
    const { page, clicks } = confirmationPage(['ready'], () =>
      failures-- > 0 ? 'Execution context was destroyed' : undefined
    );

    await expect(outcomeOf(page)).resolves.toEqual({ settled: true, outcome: 'ready' });
    expect(clicks).toEqual([]);
  });

  it('names the last read when it failed and the wait runs out', async () => {
    const { page } = confirmationPage(['ready'], () => 'Target page, context or browser has been closed');

    await expect(outcomeOf(page, 5_000)).resolves.toEqual({
      settled: true,
      outcome:
        'create(offchain): the created wallet was not ready within 5000ms ' +
        '(last read failed: Target page, context or browser has been closed)'
    });
  });

  it('keeps the plain timeout when only an earlier read failed', async () => {
    let failures = 2;
    const { page } = confirmationPage(['creating'], () =>
      failures-- > 0 ? 'Execution context was destroyed' : undefined
    );

    await expect(outcomeOf(page, 5_000)).resolves.toEqual({
      settled: true,
      outcome: 'create(offchain): the created wallet was not ready within 5000ms'
    });
  });
});

describe('ChromeWalletPage create paths', () => {
  const SUBMIT_CLICK = 'click [data-testid="onboarding-confirmation-submit"]';
  const ACCOUNT = { publicKey: 'mtst1qcreated' };
  const KEY_PAIR = `${'1'.padStart(64, '0')}:${'2'.padStart(64, '0')}`;

  /** What a Ready check reads: the store's state, and whether the home page is in the document. */
  type ReadyFixture = { store?: Record<string, unknown>; home?: 'command' | 'explore' };

  afterEach(() => {
    Reflect.deleteProperty(window, '__TEST_STORE__');
    document.body.innerHTML = '';
  });

  /** Every step before Confirmation passes; the log keeps each click and the poll, in order. */
  function createPathPage(log: string[]): Page {
    const locator = (selector: string): Record<string, unknown> => {
      const self: Record<string, unknown> = {
        waitFor: jest.fn(async () => undefined),
        fill: jest.fn(async () => undefined),
        setInputFiles: jest.fn(async () => undefined),
        textContent: jest.fn(async () => ''),
        click: jest.fn(async () => {
          log.push(`click ${selector}`);
        }),
        isVisible: jest.fn(async () => document.querySelector(selector) !== null),
        or: () => self,
        first: () => self
      };
      return self;
    };
    return {
      url: () => 'chrome-extension://test/fullpage.html#/',
      isClosed: () => false,
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async <T>(callback: (arg: T) => unknown, arg: T) => callback(arg)),
      getByTestId: jest.fn((id: string) => locator(`[data-testid="${id}"]`)),
      getByRole: jest.fn((role: string) => locator(role)),
      locator: jest.fn((selector: string) => locator(selector))
    } as unknown as Page;
  }

  async function readsReady(isReady: () => Promise<boolean>, fixture: ReadyFixture): Promise<boolean> {
    if (fixture.store) {
      const state = fixture.store;
      Object.defineProperty(window, '__TEST_STORE__', { configurable: true, value: { getState: () => state } });
    }
    document.body.innerHTML = fixture.home
      ? `<div data-testid="${fixture.home === 'command' ? 'command-shell' : 'explore-page'}"></div>`
      : '';
    try {
      return await isReady();
    } finally {
      Reflect.deleteProperty(window, '__TEST_STORE__');
      document.body.innerHTML = '';
    }
  }

  it.each([
    {
      path: 'createWalletViaBypass',
      run: (wallet: ChromeWalletPage) => wallet.createNewWallet('Test1234!Wallet'),
      label: 'ChromeWalletPage.createWalletViaBypass(offchain)',
      ready: [{ store: { currentAccount: ACCOUNT } }, { home: 'command' }],
      notReady: [
        {},
        { store: { currentAccount: null } },
        { home: 'explore' },
        { store: { currentAccount: ACCOUNT }, home: 'explore' }
      ]
    },
    {
      path: 'recoverGuardianFromHotKey',
      run: (wallet: ChromeWalletPage) => wallet.recoverGuardianFromHotKey(KEY_PAIR),
      label: 'ChromeWalletPage.recoverGuardianFromHotKey',
      ready: [{ store: { currentAccount: ACCOUNT } }, { home: 'command' }],
      notReady: [
        {},
        { store: { currentAccount: null } },
        { home: 'explore' },
        { store: { currentAccount: ACCOUNT }, home: 'explore' }
      ]
    },
    {
      path: 'createGuardianWalletViaUi',
      run: (wallet: ChromeWalletPage) => wallet.createGuardianWalletViaUi('Test1234!Wallet', 'http://guardian.test'),
      label: 'ChromeWalletPage.createGuardianWalletViaUi',
      ready: [{ home: 'command' }],
      notReady: [{}, { home: 'explore' }, { store: { currentAccount: ACCOUNT, accounts: [ACCOUNT] } }]
    },
    {
      path: 'restoreEncryptedWalletFile',
      run: (wallet: ChromeWalletPage) =>
        wallet.restoreEncryptedWalletFile({
          backupPath: 'backup.json',
          filePassword: 'file',
          newWalletPassword: 'new'
        }),
      label: 'ChromeWalletPage.restoreEncryptedWalletFile',
      ready: [{ store: { currentAccount: ACCOUNT, accounts: [ACCOUNT] } }],
      notReady: [{}, { store: { currentAccount: ACCOUNT, accounts: [] } }, { home: 'command' }]
    }
  ])(
    "$path runs the Retry-aware wait after Confirmation's button, with its own Ready check",
    async ({ run, label, ready, notReady }) => {
      const log: string[] = [];
      const wallet = new ChromeWalletPage(createPathPage(log), 'test');
      const waitForCreatedWalletReady = jest.spyOn(
        wallet as unknown as { waitForCreatedWalletReady(label: string, timeoutMs: number): Promise<void> },
        'waitForCreatedWalletReady'
      );
      const pollCreatedWalletState = jest.fn(async (..._args: unknown[]) => {
        log.push('poll');
        throw new Error('stopped at the poll');
      });
      Object.assign(wallet as unknown as Record<string, unknown>, { pollCreatedWalletState });

      await expect(run(wallet)).rejects.toThrow('stopped at the poll');

      expect(log.slice(-2)).toEqual([SUBMIT_CLICK, 'poll']);
      expect(waitForCreatedWalletReady).toHaveBeenCalledTimes(1);
      expect(waitForCreatedWalletReady.mock.calls[0]?.slice(0, 2)).toEqual([label, 120_000]);
      const [polledLabel, isReady, timeoutMs] = pollCreatedWalletState.mock.calls[0] as [
        string,
        () => Promise<boolean>,
        number
      ];
      expect([polledLabel, timeoutMs]).toEqual([label, 120_000]);
      for (const fixture of ready as ReadyFixture[]) {
        await expect(readsReady(isReady, fixture)).resolves.toBe(true);
      }
      for (const fixture of notReady as ReadyFixture[]) {
        await expect(readsReady(isReady, fixture)).resolves.toBe(false);
      }
    }
  );
});

describe('ChromeWalletPage.recoverGuardianFromSeed', () => {
  it('reports a failed recovery input without the entered word', async () => {
    const word = 'private-word-sentinel';
    const fill = jest.fn(async (value: string) => {
      throw new Error(`locator.fill: timed out after fill("${value}")`);
    });
    const page = makePage();
    page.locator = jest.fn(() => ({ fill })) as unknown as Page['locator'];
    const wallet = new ChromeWalletPage(page, 'test');
    jest.spyOn(wallet, 'openImportSeedPhraseScreen').mockResolvedValue();

    const result = wallet.recoverGuardianFromSeed(word, { viaUI: true });
    await expect(result).rejects.toThrow('Could not enter recovery phrase word 1');
    await expect(result).rejects.not.toThrow(word);
    expect(fill).toHaveBeenCalledWith(word);
  });
});

describe('ChromeWalletPage.openImportSeedPhraseScreen', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  interface RecordedControl {
    waitFor: jest.Mock;
    click: jest.Mock;
    isVisible: jest.Mock;
    or(other: { isVisible(): Promise<boolean> }): RecordedUnion;
  }

  interface RecordedUnion extends RecordedControl {
    first(): RecordedUnion;
  }

  /**
   * Records clicks. A control that is not in the document cannot be waited on or clicked, and
   * `or` is visible when either side is. A mainnet Welcome has no `#import-link`, so a helper
   * that only waits for that link fails here. Selectors in `hang` append themselves to `pending`
   * and never settle their own `waitFor`; `isVisible` still reports the document. `or().first()`
   * is that same combined locator, and its `waitFor` resolves when either side is visible without
   * calling either side's `waitFor`.
   */
  function pageRecording(log: string[], hang: ReadonlySet<string> = new Set(), pending: string[] = []): Page {
    const locator = (selector: string): RecordedControl => {
      const present = () => document.querySelector(selector) !== null;
      const api: RecordedControl = {
        waitFor: jest.fn(async () => {
          if (hang.has(selector)) {
            pending.push(selector);
            await new Promise<void>(() => undefined);
            return;
          }
          if (!present()) throw new Error(`not visible: ${selector}`);
        }),
        click: jest.fn(async () => {
          if (!present()) throw new Error(`not clickable: ${selector}`);
          log.push(`click ${selector}`);
        }),
        isVisible: jest.fn(async () => present()),
        or(other) {
          const combined: RecordedUnion = {
            waitFor: jest.fn(async () => {
              if (present() || (await other.isVisible())) return;
              throw new Error(`not visible: ${selector}`);
            }),
            isVisible: jest.fn(async () => present() || (await other.isVisible())),
            click: api.click,
            or(otherControl) {
              return api.or(otherControl);
            },
            first() {
              return this;
            }
          };
          return combined;
        }
      };
      return api;
    };
    return {
      goto: jest.fn(async () => undefined),
      getByTestId: jest.fn((id: string) => locator(`[data-testid="${id}"]`)),
      locator: jest.fn((selector: string) => locator(selector))
    } as unknown as Page;
  }

  it('recovers from the test-network Welcome and acknowledges the network notice', async () => {
    document.body.innerHTML = [
      '<div data-testid="onboarding-welcome"></div>',
      '<a id="import-link"></a>',
      '<button data-testid="onboarding-network-notice-acknowledge"></button>',
      '<div data-testid="import-select-type"></div>',
      '<button data-testid="import-type-seed-phrase"></button>',
      '<div data-testid="import-seed-phrase"></div>'
    ].join('');
    const log: string[] = [];
    await new ChromeWalletPage(pageRecording(log), 'test').openImportSeedPhraseScreen();
    expect(log).toEqual([
      'click #import-link',
      'click [data-testid="onboarding-network-notice-acknowledge"]',
      'click [data-testid="import-type-seed-phrase"]'
    ]);
  });

  it('recovers a mainnet account from Welcome, with no network notice', async () => {
    document.body.innerHTML = [
      '<div data-testid="onboarding-welcome"></div>',
      '<button data-testid="onboarding-no-code"></button>',
      '<button id="import-link"></button>',
      '<div data-testid="import-select-type"></div>',
      '<button data-testid="import-type-seed-phrase"></button>',
      '<div data-testid="import-seed-phrase"></div>'
    ].join('');
    const log: string[] = [];
    await new ChromeWalletPage(pageRecording(log), 'test').openImportSeedPhraseScreen();
    expect(log).toEqual(['click #import-link', 'click [data-testid="import-type-seed-phrase"]']);
  });

  it('does not leave the unselected import control waiting', async () => {
    document.body.innerHTML = [
      '<div data-testid="onboarding-welcome"></div>',
      '<button data-testid="onboarding-no-code"></button>',
      '<button id="import-link"></button>',
      '<div data-testid="import-select-type"></div>',
      '<button data-testid="import-type-seed-phrase"></button>',
      '<div data-testid="import-seed-phrase"></div>'
    ].join('');
    const log: string[] = [];
    const pending: string[] = [];
    await new ChromeWalletPage(
      pageRecording(
        log,
        new Set(['[data-testid="onboarding-no-code"]', '[data-testid="onboarding-network-notice-acknowledge"]']),
        pending
      ),
      'test'
    ).openImportSeedPhraseScreen();
    expect(pending).toEqual([]);
    expect(log).toEqual(['click #import-link', 'click [data-testid="import-type-seed-phrase"]']);
  });
});

describe('installBadgeEarnedHandler', () => {
  const OPEN_SHEET_SELECTOR = '[data-testid="badge-earned-sheet"][data-state="open"]';
  const makeOverlayPage = (opts: { doneCount: number; clickError?: Error; sheetVisibleAfter: boolean }) => {
    let registered: (() => Promise<void>) | undefined;
    const sheetWaitFor = jest.fn(async () => undefined);
    const doneClick = jest.fn(async () => {
      if (opts.clickError) throw opts.clickError;
    });
    const done = {
      count: jest.fn(async () => opts.doneCount),
      first: () => ({ click: doneClick })
    };
    const sheet = {
      waitFor: sheetWaitFor,
      isVisible: jest.fn(async () => opts.sheetVisibleAfter),
      getByTestId: jest.fn((id: string) => {
        expect(id).toBe('badge-earned-done');
        return done;
      })
    };
    const locator = jest.fn((selector: string) => {
      expect(selector).toBe(OPEN_SHEET_SELECTOR);
      return sheet;
    });
    const addLocatorHandler = jest.fn(async (_locator: unknown, handler: () => Promise<void>) => {
      registered = handler;
    });
    const page = {
      locator,
      addLocatorHandler
    } as unknown as Page;
    return {
      page,
      locator,
      addLocatorHandler,
      sheetWaitFor,
      doneClick,
      run: async () => {
        if (!registered) throw new Error('handler was not registered');
        await registered();
      }
    };
  };

  it('scopes to open sheets, clicks badge-earned-done with noWaitAfter, and is idempotent per page', async () => {
    const mock = makeOverlayPage({ doneCount: 1, sheetVisibleAfter: false });
    await installBadgeEarnedHandler(mock.page);
    await installBadgeEarnedHandler(mock.page);
    expect(mock.locator).toHaveBeenCalledWith(OPEN_SHEET_SELECTOR);
    expect(mock.addLocatorHandler).toHaveBeenCalledTimes(1);
    expect(mock.addLocatorHandler).toHaveBeenCalledWith(expect.anything(), expect.any(Function), { noWaitAfter: true });
    await mock.run();
    expect(mock.doneClick).toHaveBeenCalledTimes(1);
    expect(mock.sheetWaitFor).not.toHaveBeenCalled();
  });

  it('clears prior badge errors when the button is missing, click fails while hiding, or click succeeds', async () => {
    for (const mode of ['missing-hides', 'click-error-hides', 'click-succeeds'] as const) {
      let doneCount = 0;
      let clickError: Error | undefined;
      let sheetVisibleAfter = true;
      let registered: (() => Promise<void>) | undefined;
      const sheetWaitFor = jest.fn(async () => undefined);
      const doneClick = jest.fn(async () => {
        if (clickError) throw clickError;
      });
      const done = {
        count: jest.fn(async () => doneCount),
        first: () => ({ click: doneClick })
      };
      const sheet = {
        waitFor: sheetWaitFor,
        isVisible: jest.fn(async () => sheetVisibleAfter),
        getByTestId: jest.fn(() => done)
      };
      let pending = 1;
      let ran = false;
      const acceptAllIdle = {
        waitFor: jest.fn(async () => {
          if (ran || !registered) return;
          ran = true;
          // Seed a prior BadgeEarnedSheetError before exercising the clearing branch.
          doneCount = 0;
          sheetVisibleAfter = true;
          await registered();
          sheetWaitFor.mockClear();

          if (mode === 'missing-hides') {
            sheetVisibleAfter = false;
          } else if (mode === 'click-error-hides') {
            doneCount = 1;
            clickError = new Error('detached');
            sheetVisibleAfter = false;
          } else {
            doneCount = 1;
            clickError = undefined;
            sheetVisibleAfter = true;
          }
          await registered();
          // Flip back to visible so throwIfBadgeSheetStuck() rejects if the branch failed to delete the error.
          sheetVisibleAfter = true;
        }),
        isVisible: jest.fn(async () => true),
        click: jest.fn(async () => {
          pending = 0;
        })
      };
      const page = {
        url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
        reload: jest.fn(async () => undefined),
        waitForSelector: jest.fn(async () => undefined),
        waitForFunction: jest.fn(async () => undefined),
        goto: jest.fn(async () => undefined),
        evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
          typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : pending
        ),
        getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
        locator: jest.fn((selector: string) => (selector === OPEN_SHEET_SELECTOR ? sheet : acceptAllIdle)),
        addLocatorHandler: jest.fn(async (_locator: unknown, handler: () => Promise<void>) => {
          registered = handler;
        }),
        waitForTimeout: jest.fn(async () => undefined)
      } as unknown as Page;
      await installBadgeEarnedHandler(page);

      await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).resolves.toBeUndefined();
      expect(sheetWaitFor.mock.calls).toEqual(mode === 'click-succeeds' ? [] : [[{ state: 'hidden', timeout: 1_000 }]]);
      expect(acceptAllIdle.click).toHaveBeenCalledTimes(1);
    }
  });

  it('deletes a transient badge error inside throwIfBadgeSheetStuck without an intervening reload', async () => {
    let sheetVisible = true;
    let registered: (() => Promise<void>) | undefined;
    const sheet = {
      waitFor: jest.fn(async () => undefined),
      isVisible: jest.fn(async () => sheetVisible),
      getByTestId: jest.fn(() => ({ count: jest.fn(async () => 0), first: () => ({ click: jest.fn() }) }))
    };
    let pending = 1;
    let lap = 0;
    const acceptAllIdle = {
      waitFor: jest.fn(async () => {
        lap += 1;
        if (lap === 1 && registered) {
          sheetVisible = true;
          await registered();
          // Hide before lap 1's throwIfBadgeSheetStuck() reads visibility, then re-expose on lap 2.
          sheetVisible = false;
        } else if (lap === 2) {
          sheetVisible = true;
        }
      }),
      isVisible: jest.fn(async () => lap >= 2),
      click: jest.fn(async () => {
        pending = 0;
      })
    };
    const page = {
      url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
      reload: jest.fn(async () => undefined),
      waitForSelector: jest.fn(async () => undefined),
      waitForFunction: jest.fn(async () => undefined),
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
        typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : pending
      ),
      getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
      locator: jest.fn((selector: string) => (selector === OPEN_SHEET_SELECTOR ? sheet : acceptAllIdle)),
      addLocatorHandler: jest.fn(async (_locator: unknown, handler: () => Promise<void>) => {
        registered = handler;
      }),
      waitForTimeout: jest.fn(async () => undefined)
    } as unknown as Page;
    await installBadgeEarnedHandler(page);

    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).resolves.toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(acceptAllIdle.click).toHaveBeenCalledTimes(1);
  });

  it('records BadgeEarnedSheetError without throwing an unhandled rejection and drains it in claimAllNotes', async () => {
    const mock = makeOverlayPage({ doneCount: 0, sheetVisibleAfter: true });
    await installBadgeEarnedHandler(mock.page);

    let triggerDuringWait = true;
    let pending = 1;
    const acceptAllIdle = {
      waitFor: jest.fn(async () => {
        if (triggerDuringWait) {
          triggerDuringWait = false;
          // Mirrors Playwright's fire-and-forget locatorHandlerTriggered: handler resolves without throwing.
          await mock.run();
        }
      }),
      isVisible: jest.fn(async () => true),
      click: jest.fn(async () => {
        pending = 0;
      })
    };
    const page = Object.assign(mock.page, {
      url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
      reload: jest.fn(async () => undefined),
      waitForSelector: jest.fn(async () => undefined),
      waitForFunction: jest.fn(async () => undefined),
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
        typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : pending
      ),
      getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
      locator: jest.fn((selector: string) =>
        selector === OPEN_SHEET_SELECTOR ? mock.locator(selector) : acceptAllIdle
      ),
      waitForTimeout: jest.fn(async () => undefined)
    });

    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).rejects.toThrow(BadgeEarnedSheetError);
    expect(acceptAllIdle.click).not.toHaveBeenCalled();

    pending = 1;
    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).resolves.toBeUndefined();
    expect(acceptAllIdle.click).toHaveBeenCalledTimes(1);
  });

  it('records click failure details in BadgeEarnedSheetError when the active claim click fails with an open sheet', async () => {
    const failing = makeOverlayPage({ doneCount: 1, clickError: new Error('blocked'), sheetVisibleAfter: true });
    await installBadgeEarnedHandler(failing.page);

    let pending = 1;
    const acceptAllIdle = {
      waitFor: jest.fn(async () => undefined),
      isVisible: jest.fn(async () => true),
      click: jest.fn(async () => {
        await failing.run();
        throw new Error('click timed out behind overlay');
      })
    };
    const page = Object.assign(failing.page, {
      url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
      reload: jest.fn(async () => undefined),
      waitForSelector: jest.fn(async () => undefined),
      waitForFunction: jest.fn(async () => undefined),
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
        typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : pending
      ),
      getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
      locator: jest.fn((selector: string) =>
        selector === OPEN_SHEET_SELECTOR ? failing.locator(selector) : acceptAllIdle
      ),
      waitForTimeout: jest.fn(async () => undefined)
    });
    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).rejects.toThrow(/blocked/);
    expect(acceptAllIdle.click).toHaveBeenCalledTimes(1);
  });

  it('clears pre-reload badge errors in reloadAndPreparePending instead of aborting claimAllNotes', async () => {
    const stale = makeOverlayPage({ doneCount: 1, clickError: new Error('stale'), sheetVisibleAfter: true });
    await installBadgeEarnedHandler(stale.page);
    await expect(stale.run()).resolves.toBeUndefined();

    const page = Object.assign(stale.page, {
      url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
      reload: jest.fn(async () => undefined),
      waitForSelector: jest.fn(async () => undefined),
      waitForFunction: jest.fn(async () => undefined),
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
        typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : 0
      ),
      getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
      waitForTimeout: jest.fn(async () => undefined)
    });
    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).resolves.toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('does not abort claimAllNotes when acceptAllIdle.click succeeds after a transient badge error', async () => {
    const transient = makeOverlayPage({ doneCount: 0, sheetVisibleAfter: true });
    await installBadgeEarnedHandler(transient.page);

    let pending = 1;
    let clicks = 0;
    const acceptAllIdle = {
      waitFor: jest.fn(async () => undefined),
      isVisible: jest.fn(async () => true),
      click: jest.fn(async () => {
        clicks += 1;
        if (clicks === 1) {
          await transient.run();
          // Keep pending = 1 so lap 2 reaches throwIfBadgeSheetStuck() and fails if the error was not cleared.
          return;
        }
        pending = 0;
      })
    };
    const page = Object.assign(transient.page, {
      url: () => 'chrome-extension://test/fullpage.html#/history?filter=pending',
      reload: jest.fn(async () => undefined),
      waitForSelector: jest.fn(async () => undefined),
      waitForFunction: jest.fn(async () => undefined),
      goto: jest.fn(async () => undefined),
      evaluate: jest.fn(async (fn: (...args: unknown[]) => unknown) =>
        typeof fn === 'function' && fn.name === 'readTransactionRowsInPage' ? [] : pending
      ),
      getByTestId: jest.fn(() => ({ isVisible: jest.fn(async () => false) })),
      locator: jest.fn((selector: string) =>
        selector === OPEN_SHEET_SELECTOR ? transient.locator(selector) : acceptAllIdle
      ),
      waitForTimeout: jest.fn(async () => undefined)
    });
    await expect(new ChromeWalletPage(page, 'test').claimAllNotes(5_000)).resolves.toBeUndefined();
    expect(acceptAllIdle.click).toHaveBeenCalledTimes(2);
  });
});
