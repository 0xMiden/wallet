/**
 * @jest-environment node
 */
import { AndroidWalletPage } from './android-wallet-page';
import type { CdpSession } from './cdp-bridge';
import type { EmulatorControl } from './emulator-control';
import { buildClickAcceptAllScript } from '../../helpers/claim-drain';
import { fakeConfirmationApp, type CreateAttemptOutcome } from '../../helpers/confirmation-app-fake';

// A create whose first sync failed sat on Confirmation's failure screen until the Ready wait ran out, as on iOS.
describe('AndroidWalletPage.waitForCreatedWalletReady', () => {
  afterEach(() => jest.useRealTimers());

  async function outcomeOf(outcomes: CreateAttemptOutcome[]): Promise<{ outcome: string; clicks: number[] }> {
    const { evalJs, clicks } = fakeConfirmationApp(outcomes);
    const page = new AndroidWalletPage({
      cdp: { eval: evalJs } as unknown as CdpSession,
      emulator: {} as EmulatorControl,
      serial: 'emulator-5554',
      packageName: 'com.miden.bread'
    });
    jest.useFakeTimers();
    let settled = false;
    const outcome = (page as unknown as { waitForCreatedWalletReady(label: string, timeoutMs: number): Promise<void> })
      .waitForCreatedWalletReady('create(guardian)', 120_000)
      .then(
        () => 'ready',
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      )
      .finally(() => (settled = true));
    await jest.advanceTimersByTimeAsync(10_000);
    return { outcome: settled ? await outcome : 'pending', clicks };
  }

  it("is the wait a create runs after pressing Confirmation's button", async () => {
    // The address read answers the account; the consent dismissal sees the home surface already up.
    const evalJs = jest.fn(async (js: string) =>
      js.includes('publicKey') ? 'mtst1qcreated' : js.includes('explore-page')
    );
    const page = new AndroidWalletPage({
      cdp: { eval: evalJs } as unknown as CdpSession,
      emulator: {} as EmulatorControl,
      serial: 'emulator-5554',
      packageName: 'com.miden.bread'
    });
    const waitForCreatedWalletReady = jest.fn(async () => undefined);
    const click = jest.fn(async () => undefined);
    Object.assign(page as unknown as Record<string, unknown>, {
      pollForSelector: jest.fn(async () => undefined),
      click,
      waitForCreatedWalletReady
    });
    jest.useFakeTimers();

    const created = page.createGuardianWallet('Password123!');
    await jest.advanceTimersByTimeAsync(3_000);

    await expect(created).resolves.toEqual({ address: 'mtst1qcreated', seedPhrase: [] });
    expect(click).toHaveBeenCalledWith('[data-testid="onboarding-confirmation-submit"]');
    expect(waitForCreatedWalletReady).toHaveBeenCalledWith(
      'AndroidWalletPage.createWalletViaBypass(guardian)',
      180_000
    );
  });

  it('waits for Ready without pressing anything when the create succeeds', async () => {
    await expect(outcomeOf(['ready'])).resolves.toEqual({ outcome: 'ready', clicks: [] });
  });

  it("presses the app's Retry once on the first failure screen and keeps waiting for Ready", async () => {
    await expect(outcomeOf(['fails', 'ready'])).resolves.toEqual({ outcome: 'ready', clicks: [0] });
  });

  it('fails at once, with the screen text, when the Retry fails too', async () => {
    await expect(outcomeOf(['fails', 'fails', 'ready'])).resolves.toEqual({
      outcome:
        'create(guardian): wallet creation failed again after one Retry: ' +
        'Something went wrong Failed to sync state: RPC deadline exceeded Retry',
      clicks: [0]
    });
  });
});

function createTestPage(evalJs: (js: string) => Promise<unknown>): AndroidWalletPage {
  return new AndroidWalletPage({
    cdp: { eval: evalJs } as unknown as CdpSession,
    emulator: {} as EmulatorControl,
    serial: 'emulator-5554',
    packageName: 'com.miden.bread'
  });
}

async function flushFakeTimersUntilSettled<T>(promise: Promise<T>, stepMs = 500, maxMs = 150_000): Promise<T> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += stepMs) {
    await jest.advanceTimersByTimeAsync(stepMs);
  }
  return promise;
}

describe('AndroidWalletPage.claimAllNotes', () => {
  afterEach(() => jest.useRealTimers());

  it.each(['setAssetsMetadata', 'setState'])(
    'writes metadata through %s before the first Accept All attempt',
    async path => {
      const existing = { name: 'Existing Token', symbol: 'OLD', decimals: 6, thumbnailUri: 'existing.png' };
      const faucet = 'mtst1faucet';
      type MetadataByFaucet = Record<string, typeof existing>;
      const state: { assetsMetadata: MetadataByFaucet; setAssetsMetadata?: (metadata: MetadataByFaucet) => void } = {
        assetsMetadata: { existing }
      };
      if (path === 'setAssetsMetadata') {
        state.setAssetsMetadata = metadata => {
          state.assetsMetadata = { ...state.assetsMetadata, ...metadata };
        };
      }
      const win = {
        location: { hash: '#/' },
        __TEST_HEX_TO_BECH32_FAUCET__: jest.fn(() => faucet),
        __TEST_STORE__: {
          getState: () => state,
          setState: (next: Pick<typeof state, 'assetsMetadata'>) => Object.assign(state, next)
        }
      };
      let claimed = false;
      const acceptAll = {
        getAttribute: () => null,
        click: jest.fn(() => {
          claimed = true;
        })
      };
      const activityPane = {
        querySelector: (selector: string) =>
          selector === '[data-testid="pending-row-accept-all"]' &&
          !claimed &&
          state.assetsMetadata[faucet]?.symbol === 'TST'
            ? acceptAll
            : null,
        querySelectorAll: () => (claimed ? [] : [{}])
      };
      const document = {
        querySelector: (selector: string) =>
          selector === '[data-tab-pane="activity"]:not([inert])' ? activityPane : null
      };
      let metadataAtFirstAttempt: MetadataByFaucet | undefined;
      const clickScript = buildClickAcceptAllScript();
      const page = createTestPage(async js => {
        if (js === clickScript) metadataAtFirstAttempt ??= { ...state.assetsMetadata };
        // eslint-disable-next-line no-new-func
        return new Function('window', 'location', 'document', js)(win, win.location, document);
      });

      jest.useFakeTimers();
      const outcome = await flushFakeTimersUntilSettled(
        page.claimAllNotes(180_000, ['0xdeadbeef']).then(
          () => 'claimed',
          (error: unknown) => error
        )
      );

      expect(win.__TEST_HEX_TO_BECH32_FAUCET__).toHaveBeenCalledWith('0xdeadbeef');
      expect(metadataAtFirstAttempt).toEqual({
        existing,
        [faucet]: { name: 'Test Token', symbol: 'TST', decimals: 8, thumbnailUri: '' }
      });
      expect(outcome).toBe('claimed');
      expect(acceptAll.click).toHaveBeenCalledTimes(1);
      expect(win.location.hash).toBe('#/');
    }
  );
});

describe('AndroidWalletPage.sendTokens', () => {
  afterEach(() => jest.useRealTimers());

  function buildSendEval(options: { submitDetaches: boolean; bodyText?: string }) {
    const scripts: string[] = [];
    const evalJs = jest.fn(async (js: string) => {
      scripts.push(js);
      if (js.includes('!document.querySelector(\'[data-testid="send-review-submit"]\')')) {
        return options.submitDetaches;
      }
      if (js.includes('var el = document.querySelector("body")')) {
        return options.bodyText ?? '';
      }
      if (js.includes("return 'clicked'")) return 'clicked';
      if (js.includes('return true') || js.includes('return !!document') || js.includes('return typeof')) {
        return true;
      }
      return null;
    });
    return { evalJs, scripts };
  }

  it.each([false, true])('scopes send selectors and passes isPrivate=%s before submitting', async isPrivate => {
    const { evalJs, scripts } = buildSendEval({ submitDetaches: true });
    const page = createTestPage(evalJs);

    jest.useFakeTimers();
    await flushFakeTimersUntilSettled(
      page.sendTokens({ recipientAddress: 'mtst1recipient', amount: '500', isPrivate, tokenSymbol: 'TST' })
    );

    expect(
      scripts.some(s => s.includes(JSON.stringify('[data-testid="send-flow"] [data-testid="send-recipient-input"]')))
    ).toBe(true);
    expect(
      scripts.some(s => s.includes(JSON.stringify('[data-testid="send-flow"] [data-testid="send-amount-input"]')))
    ).toBe(true);
    const setter = `window.__TEST_SET_SHARE_PRIVATELY__(${isPrivate}); return null;`;
    const submit = scripts.findIndex(s => s.includes('send-review-submit') && s.includes('el.click();'));
    expect(scripts.filter(s => s.includes('window.__TEST_SET_SHARE_PRIVATELY__('))).toEqual([setter]);
    expect(scripts.indexOf(setter)).toBeLessThan(submit);
  });

  it('throws loudly when the page renders an error surface and submit stays attached', async () => {
    const { evalJs } = buildSendEval({ submitDetaches: false, bodyText: 'Error: Insufficient funds' });
    const page = createTestPage(evalJs);

    jest.useFakeTimers();
    const rejected = page
      .sendTokens({ recipientAddress: 'mtst1recipient', amount: '500', isPrivate: true, tokenSymbol: 'TST' })
      .catch((error: unknown) => error);
    const error = await flushFakeTimersUntilSettled(rejected);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('AndroidWalletPage.sendTokens: the wallet rendered an error surface');
    expect((error as Error).message).toContain('Error: Insufficient funds');
  });

  it('throws a stuck-submit error when submit stays attached without error copy', async () => {
    const { evalJs } = buildSendEval({ submitDetaches: false, bodyText: 'Generating proof...' });
    const page = createTestPage(evalJs);

    jest.useFakeTimers();
    const rejected = page
      .sendTokens({ recipientAddress: 'mtst1recipient', amount: '250', isPrivate: false, tokenSymbol: 'TST' })
      .catch((error: unknown) => error);
    const error = await flushFakeTimersUntilSettled(rejected);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('submit button was still attached 120s after clicking it');
    expect((error as Error).message).toContain('Generating proof...');
  });

  it('waits past picker chrome and skeletons when tokenSymbol is omitted and clicks the mounted token row', async () => {
    const clickedTokenIds: string[] = [];
    let pollCalls = 0;

    function makeNode(testId: string) {
      return {
        getAttribute: (name: string) => (name === 'data-testid' ? testId : null),
        click: () => {
          clickedTokenIds.push(testId);
        }
      };
    }

    const base = buildSendEval({ submitDetaches: true });
    const page = createTestPage(async (js: string) => {
      if (js.includes('[data-testid^="send-token-"]')) {
        const isPoll = !js.includes('.click(');
        if (isPoll) pollCalls += 1;
        const mounted = ['send-token-selector', 'send-token-search', 'send-token-skeleton'];
        if (pollCalls >= 2) mounted.push('send-token-TST');
        const nodes = mounted.map(makeNode);
        const fakeDocument = {
          querySelector: (sel: string) => {
            if (sel === '[data-testid^="send-token-"]') return nodes[0] ?? null;
            const exact = /^\[data-testid="([^"]+)"\]$/.exec(sel);
            return exact ? (nodes.find(n => n.getAttribute('data-testid') === exact[1]) ?? null) : null;
          },
          querySelectorAll: (sel: string) => (sel === '[data-testid^="send-token-"]' ? nodes : [])
        };
        const body = js.trimStart().startsWith('(function') ? `return ${js}` : js;
        // eslint-disable-next-line no-new-func
        return (new Function('document', body) as (doc: typeof fakeDocument) => unknown)(fakeDocument);
      }
      return base.evalJs(js);
    });

    jest.useFakeTimers();
    await flushFakeTimersUntilSettled(
      page.sendTokens({ recipientAddress: 'mtst1recipient', amount: '10', isPrivate: false })
    );

    expect(pollCalls).toBeGreaterThanOrEqual(2);
    expect(clickedTokenIds).toEqual(['send-token-TST']);
  });

  it('never falls back to rows[0] when no real token option exists, and falls back to USDCX only when mounted', async () => {
    const runWithMounted = async (mounted: string[], bypassPoll = false) => {
      const clickedTokenIds: string[] = [];
      function makeNode(testId: string) {
        return {
          getAttribute: (name: string) => (name === 'data-testid' ? testId : null),
          click: () => {
            clickedTokenIds.push(testId);
          }
        };
      }

      const base = buildSendEval({ submitDetaches: true });
      const page = createTestPage(async (js: string) => {
        if (js.includes('[data-testid^="send-token-"]')) {
          const nodes = mounted.map(makeNode);
          const fakeDocument = {
            querySelector: (sel: string) => {
              const exact = /^\[data-testid="([^"]+)"\]$/.exec(sel);
              return exact ? (nodes.find(n => n.getAttribute('data-testid') === exact[1]) ?? null) : null;
            },
            querySelectorAll: (sel: string) => (sel === '[data-testid^="send-token-"]' ? nodes : [])
          };
          // eslint-disable-next-line no-new-func
          return (new Function('document', js) as (doc: typeof fakeDocument) => unknown)(fakeDocument);
        }
        return base.evalJs(js);
      });
      if (bypassPoll) {
        Object.assign(page as unknown as Record<string, unknown>, {
          pollForCondition: jest.fn(async () => undefined)
        });
      }
      await flushFakeTimersUntilSettled(
        page.sendTokens({ recipientAddress: 'mtst1recipient', amount: '10', isPrivate: false })
      );
      return clickedTokenIds;
    };

    jest.useFakeTimers();
    await expect(
      runWithMounted(['send-token-selector', 'send-token-search', 'send-token-skeleton'], true)
    ).rejects.toThrow('AndroidWalletPage.sendTokens: no token row to select');
    await expect(
      runWithMounted(['send-token-selector', 'send-token-search', 'send-token-skeleton', 'send-token-USDCX'])
    ).resolves.toEqual(['send-token-USDCX']);
    await expect(runWithMounted(['send-token-selector', 'send-token-USDCX', 'send-token-TST'])).resolves.toEqual([
      'send-token-TST'
    ]);
  });
});

describe('AndroidWalletPage.getAccountAddress', () => {
  function pageWithDom(elements: Record<string, { textContent: string } | null>): AndroidWalletPage {
    const fakeDocument = {
      querySelector: (selector: string) => elements[selector] ?? null
    };
    const page = createTestPage(async (js: string) => {
      // eslint-disable-next-line no-new-func
      const fn = new Function('document', js) as (doc: typeof fakeDocument) => string;
      return fn(fakeDocument);
    });
    Object.assign(page as unknown as Record<string, unknown>, {
      navigateTo: jest.fn(async () => undefined),
      pollForSelector: jest.fn(async () => undefined),
      navigateHome: jest.fn(async () => undefined)
    });
    return page;
  }

  it('reads receive-address-full without concatenating adjacent network labels', async () => {
    const page = pageWithDom({
      '[data-testid="receive-address-full"]': { textContent: 'mtst1ap78adhhj7lrgstcgqlhmfvk0cyzexfz_qr7qqq9wr6w' },
      '[data-testid="receive-page"]': { textContent: 'mtst1ap78adhhj7lrgstcgqlhmfvk0cyzexfz_qr7qqq9wr6wtestnet' }
    });

    await expect(page.getAccountAddress()).resolves.toBe('mtst1ap78adhhj7lrgstcgqlhmfvk0cyzexfz_qr7qqq9wr6w');
  });

  it('ignores trailing uppercase text in receive-page when falling back', async () => {
    const page = pageWithDom({
      '[data-testid="receive-address-full"]': null,
      '[data-testid="receive-page"]': { textContent: 'mtst1ap78adhhj7lrgstcgqlhmfvk0cyzexfz_qr7qqq9wr6wMiden' }
    });

    await expect(page.getAccountAddress()).resolves.toBe('mtst1ap78adhhj7lrgstcgqlhmfvk0cyzexfz_qr7qqq9wr6w');
  });
});
