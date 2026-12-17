/** @jest-environment node */
import { writeFileSync } from 'node:fs';
import {
  isOneClickPairUnavailableBody,
  runMainnetNearForward,
  runMainnetNearStage
} from '../playwright/e2e/helpers/mainnet-near-runtime';
import type { MainnetNearCheckpoint } from '../playwright/e2e/helpers/mainnet-near-checkpoint';
import { nativeNearNoFeeFixture } from './helpers/mainnet-near-fixture';

const mockSaved: MainnetNearCheckpoint[] = [];
const mockRequest = jest.fn();
const mockBinding = jest.fn();
const mockDelay = jest.fn();
const mockLoaded = jest.fn();
const reachedReview = new Error('reached Send review');
jest.mock('@playwright/test', () => ({ expect }));
jest.mock('../playwright/e2e/fixtures/two-wallets', () => ({}));
jest.mock('node:fs', () => ({ ...jest.requireActual('node:fs'), writeFileSync: jest.fn() }));
jest.mock('node:timers/promises', () => ({
  ...jest.requireActual('node:timers/promises'),
  setTimeout: (ms: number) => mockDelay(ms)
}));
jest.mock('../playwright/e2e/helpers/mainnet-near-checkpoint', () => {
  const actual = jest.requireActual('../playwright/e2e/helpers/mainnet-near-checkpoint');
  return {
    ...actual,
    loadMainnetNearCheckpoint: () => mockLoaded(),
    saveMainnetNearCheckpoint: (_path: string, state: MainnetNearCheckpoint) =>
      mockSaved.push(structuredClone(actual.parseMainnetNearCheckpoint(state)))
  };
});
jest.mock('viem/accounts', () => ({
  ...jest.requireActual('viem/accounts'),
  privateKeyToAddress: () => `0x${'1'.repeat(40)}`
}));
jest.mock('../playwright/e2e/helpers/mainnet-loop-wallet', () => ({ restoreMainnetLoopGuardian: async () => {} }));
jest.mock('../playwright/e2e/helpers/mainnet-one-click-config', () => ({
  loadMainnetOneClickSetup: async () => ({
    config: { serviceUrl: 'https://1click.chaindefuser.com' },
    assets: [
      { assetId: 'nep141:miden-0xe69e6ca6e39df1b10c1e5399399feb.omft.near' },
      {
        assetId: 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near',
        chainId: 42161,
        contractAddress: '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
      }
    ]
  })
}));
jest.mock('../playwright/e2e/helpers/mainnet-one-click-evm', () => ({
  readMainnetEvmHolding: async () => ({ balanceBaseUnits: 3000000n, nativeBalanceWei: 10000000000000000n })
}));
jest.mock('../playwright/e2e/helpers/mainnet-one-click-origin', () => ({
  createMainnetOneClickOriginFetcher: jest.fn()
}));
jest.mock('../playwright/e2e/helpers/balance-truth', () => ({ vaultBalanceByFaucetId: async () => 20000000n }));
jest.mock('../playwright/e2e/helpers/history', () => ({ plantQueueBlocker: async () => 'blocker' }));
jest.mock('../playwright/e2e/helpers/recall', () => ({
  armRecallBlocks: async () => {
    throw reachedReview;
  }
}));
jest.mock('../playwright/e2e/helpers/mainnet-near-plan', () => ({
  ...jest.requireActual('../playwright/e2e/helpers/mainnet-near-plan'),
  usesMainnetNearSignedEconomics: () => false
}));
jest.mock('../src/lib/one-click/client', () => ({
  ...jest.requireActual('../src/lib/one-click/client'),
  requestOneClickQuote: (...args: unknown[]) => mockRequest(...args),
  assertOneClickQuoteBinding: (...args: unknown[]) => mockBinding(...args)
}));
jest.mock('../src/lib/one-click/deadline', () => ({ assertOneClickFundingDeadline: (_r: string, d: string) => d }));
jest.mock('../src/lib/one-click/signature', () => ({ hashOneClickQuote: () => '2'.repeat(44) }));
jest.mock('../playwright/e2e/helpers/mainnet-send-authorization', () => ({}));
jest.mock('../playwright/e2e/helpers/mainnet-consume-authorization', () => ({}));
jest.mock('../playwright/e2e/helpers/mainnet-one-click-ui', () => ({}));
jest.mock('../playwright/e2e/helpers/mainnet-miden-request', () => ({}));
jest.mock('../playwright/e2e/helpers/mainnet-miden-indexer', () => ({}));
jest.mock('../playwright/e2e/helpers/swap', () => ({}));
jest.mock('../playwright/e2e/ios/helpers/wc-counterparty', () => ({}));

const start = Date.parse('2026-11-28T05:47:35.000Z');
const quote = (minAmountOut: string) => ({
  correlationId: 'fresh-quote',
  quoteRequest: { deadline: new Date(Date.now() + 300_000).toISOString() },
  quote: {
    depositAddress: 'mm1apeg8ae87qy4n52a2myu6kpk8c3y4mav',
    deadline: new Date(Date.now() + 300_000).toISOString(),
    amountIn: '1010000',
    minAmountOut,
    refundFee: '10000'
  }
});
function checkpoint(): MainnetNearCheckpoint {
  const state = nativeNearNoFeeFixture();
  state.sourceRunId = state.authorizationRunId = '46112750047';
  // Prepare priced the authority a minute before the forward step starts, as in the scheduled runs.
  state.pricedAt = state.createdAt = state.updatedAt = new Date(start - 60_000).toISOString();
  return state;
}
const forward = (state: MainnetNearCheckpoint) =>
  runMainnetNearForward(
    { getAccountAddress: async () => state.account, extensionId: 'a'.repeat(32), page: {} } as never,
    state,
    'gate',
    new AbortController().signal
  );

describe('native NEAR forward quote floor', () => {
  const env = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    mockSaved.length = 0;
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    jest.setSystemTime(start);
    mockDelay.mockImplementation(async (ms: number) => jest.setSystemTime(Date.now() + ms));
    process.env.GITHUB_RUN_ID = '46112750047';
  });
  afterEach(() => {
    process.env = { ...env };
    jest.useRealTimers();
  });

  it('re-requests a quote one unit below the prepared floor and continues with the first one at it', async () => {
    const state = checkpoint();
    mockRequest.mockResolvedValueOnce(quote('999999')).mockResolvedValueOnce(quote('1000000'));
    await expect(forward(state)).rejects.toBe(reachedReview);
    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(mockSaved).toHaveLength(1);
    expect(mockSaved[0]).toMatchObject({ phase: 'forward-authorized', forwardMinimum: '1000000' });
    expect(mockSaved[0].forwardQuote?.minimumOutput).toBe('1000000');
  });

  it('closes the untouched authority as unspent when no quote reaches the floor inside its window', async () => {
    const state = checkpoint();
    mockRequest.mockImplementation(async () => quote('999999'));
    await expect(forward(state)).rejects.toMatchObject({
      name: 'MainnetNearForwardUnspent',
      message: expect.stringMatching(/below the prepared floor/)
    });
    // Every request starts by pricedAt + 300 s, leaving the rest of the 600 s authority for review, arm and the ACK.
    for (const [ms] of mockDelay.mock.calls) expect(ms).toBeGreaterThan(0);
    expect(Date.now()).toBeLessThanOrEqual(Date.parse(state.pricedAt) + 300_000);
    expect(mockRequest.mock.calls.length).toBeGreaterThan(2);
    expect(mockSaved).toHaveLength(1);
    expect(mockSaved[0].phase).toBe('unspent');
    expect(mockSaved[0].forwardQuote).toBeUndefined();
    expect(mockSaved[0].forwardMinimum).toBe('1000000');
    // The workflow reads this marker to report the leg as skipped instead of failed.
    expect(writeFileSync).toHaveBeenCalledWith('gate.unspent.ready', expect.stringContaining(state.sourceRunId));
  });

  describe('forward stage verdict', () => {
    const skipSignal = new Error('test skipped');
    const stage = (state: MainnetNearCheckpoint, info: { skip: jest.Mock }) => {
      mockLoaded.mockReturnValue(state);
      Object.assign(process.env, {
        E2E_NETWORK: 'mainnet',
        GITHUB_RUN_ATTEMPT: '1',
        MAINNET_LOOP_RECOVERY_CLEARED: 'true',
        E2E_MAINNET_GUARDIAN_KEY_PAIR: 'guardian',
        E2E_MAINNET_EVM_KEY: 'a'.repeat(64)
      });
      return runMainnetNearStage(
        { getAccountAddress: async () => state.account, extensionId: 'a'.repeat(32), page: {} } as never,
        'forward',
        { ...info, annotations: [] } as never
      );
    };

    it('skips the leg when no quote reached the floor and the authority closed unspent', async () => {
      const state = checkpoint();
      mockRequest.mockImplementation(async () => quote('999999'));
      const info = {
        skip: jest.fn(() => {
          throw skipSignal;
        })
      };
      await expect(stage(state, info)).rejects.toBe(skipSignal);
      expect(info.skip).toHaveBeenCalledWith(true, expect.stringMatching(/no quote reached the prepared minimum/));
      expect(mockSaved.at(-1)?.phase).toBe('unspent');
    });

    it('keeps every other forward failure red', async () => {
      const state = checkpoint();
      mockRequest.mockResolvedValue(quote('1000000'));
      mockBinding.mockImplementation(() => {
        throw new Error('binding differs');
      });
      const info = { skip: jest.fn() };
      await expect(stage(state, info)).rejects.toThrow('Native NEAR stage blocked');
      expect(info.skip).not.toHaveBeenCalled();
    });
  });

  it('never re-requests after any other quote rejection', async () => {
    const state = checkpoint();
    mockRequest.mockResolvedValue(quote('1000000'));
    mockBinding.mockImplementation(() => {
      throw new Error('binding differs');
    });
    await expect(forward(state)).rejects.toThrow('binding differs');
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockSaved).toHaveLength(0);
  });
});

describe('1Click pair-unavailable HTTP 400 body classifier', () => {
  it.each([
    ['{"message":"Quoting for this pair is not available"}', true],
    ['{"message":"Failed to get quote"}', false],
    ['{}', false],
    ['not json', false]
  ])('classifies %s as pair unavailable: %s', (body, expected) => {
    expect(isOneClickPairUnavailableBody(body)).toBe(expected);
  });
});
