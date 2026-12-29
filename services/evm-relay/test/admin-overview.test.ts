/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionResult, erc20Abi } from 'viem';

import { adminFixture, ADMIN_NOW, OPERATOR_EMAIL, type FakeRpc } from './admin-fakes';
import { chainEntry, relayConfigOf, TARGET, TEST_EXECUTOR, TestSenders, USDC } from './harness';
import {
  minSwapUsd,
  type AdminContext,
  type AdminHandler,
  type ChainControlView,
  type RpcView
} from '../src/admin/contract';
import { overview, createOverview } from '../src/admin/routes/overview';
import { targetsOf } from '../src/call-rules';
import type { RpcOutcome } from '../src/chain';
import { DEFAULT_CALL_RULES, type Hex } from '../src/config';
import { isRecord } from '../src/http';
import type { ChainControl, HistoryPage, SenderDirectory, SenderStats } from '../src/sender';

const BASE_USDC: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ARBITRUM_USDC: Hex = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const ARC_USDC: Hex = '0x3600000000000000000000000000000000000000';
const GWEI = 1_000_000_000n;
const ETHER = 10n ** 18n;
const REVERT: RpcOutcome = { error: { code: 3, message: 'execution reverted' } };
const NODE_FAILURE: RpcOutcome = { error: { code: -32603, message: 'internal error' } };
/** `MKR` as bytes32: an old token that answers `symbol()` with bytes32, not a string. */
const BYTES32_SYMBOL: RpcOutcome = { result: `0x4d4b52${'00'.repeat(29)}` };

/** RELAY_CONFIG: Base has the test USDC as a second fee token. The other chains use the default fee tokens. */
const CONFIG = relayConfigOf({ '8453': chainEntry() }, { feeRecipient: undefined });
/** The served chains, not in chain id order. */
const CHAINS = [8453, 42161, 5042];

function stats(overrides: Partial<SenderStats> = {}): SenderStats {
  return {
    pending: 0,
    relays: { succeeded: 12, reverted: 1, expired: 0 },
    rebalances: { succeeded: 0, reverted: 0, expired: 0 },
    relaysLast24h: 4,
    gasSpentWei: '5000000000000000',
    recentRelayCostWei: null,
    charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] },
    ...overrides
  };
}

/** The control of a Sender that no operator changed. */
const DEFAULT_CONTROL: ChainControl = { paused: false, pausedChange: null, targets: null, targetsChange: null };
/** The endpoint view of a chain with only its secret: the host of TEST_RPC_URL, never its path. */
const DEPLOY_RPC: RpcView = { host: 'rpc.example', source: 'deploy', hasDeploy: true, change: null };

/**
 * The view of DEFAULT_CONTROL on a chain of CONFIG. Base has the `allowedTargets` of `chainEntry`. The other chains
 * have no entry, so they have the default call rules of the Worker.
 */
function defaultView(chainId: number): ChainControlView {
  const rules = chainId !== 8453;
  const deploy = rules ? targetsOf(DEFAULT_CALL_RULES.get(chainId) ?? []) : [TARGET, USDC];
  return {
    paused: false,
    pausedChange: null,
    targets: {
      source: 'deploy',
      rules,
      list: deploy.map(address => ({ address, label: null })),
      deploy,
      change: null
    }
  };
}

/**
 * Senders that answer `stats` and `control` from memory. An Error value makes that chain's read throw. A chain with no
 * control answer has DEFAULT_CONTROL.
 */
function fakeSenders(
  answers: Map<number, SenderStats | Error>,
  controls = new Map<number, ChainControl | Error>()
): SenderDirectory {
  return chainId => ({
    get: async () => null,
    submit: async () => {
      throw new Error('The overview must not submit.');
    },
    history: async (): Promise<HistoryPage> => {
      throw new Error('The overview must not read the history.');
    },
    stats: async () => {
      const answer = answers.get(chainId) ?? stats();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    control: async () => {
      const answer = controls.get(chainId) ?? DEFAULT_CONTROL;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    setPaused: async () => {
      throw new Error('The overview must not change the control.');
    },
    setTargets: async () => {
      throw new Error('The overview must not change the control.');
    }
  });
}

/** The answers of one token. A value encodes as the ABI result; an outcome is sent as it is. */
interface TokenAnswer {
  balance: bigint | RpcOutcome;
  symbol: string | RpcOutcome;
  decimals: number | RpcOutcome;
}

interface ChainAnswer {
  native: bigint | RpcOutcome;
  /** Null: the fee read fails. */
  fees: { baseFee: bigint; priorityFee: bigint } | null;
  tokens: Record<Hex, TokenAnswer>;
}

function hexOf(value: bigint): Hex {
  return `0x${value.toString(16)}`;
}

function tokenOutcome(answer: TokenAnswer, selector: string): RpcOutcome | undefined {
  switch (selector) {
    // balanceOf(address)
    case '0x70a08231':
      return typeof answer.balance === 'bigint'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: answer.balance }) }
        : answer.balance;
    // symbol()
    case '0x95d89b41':
      return typeof answer.symbol === 'string'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: answer.symbol }) }
        : answer.symbol;
    // decimals()
    case '0x313ce567':
      return typeof answer.decimals === 'number'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: answer.decimals }) }
        : answer.decimals;
    default:
      return undefined;
  }
}

/** Answer every call of one chain's overview batch. */
function answerChain(rpc: FakeRpc, chainId: number, answer: ChainAnswer): void {
  rpc.on((target, call) => {
    if (target !== chainId) return undefined;
    switch (call.method) {
      case 'eth_getBalance':
        return typeof answer.native === 'bigint' ? { result: hexOf(answer.native) } : answer.native;
      case 'eth_feeHistory':
        return answer.fees === null
          ? NODE_FAILURE
          : { result: { baseFeePerGas: ['0x1', hexOf(answer.fees.baseFee)], gasUsedRatio: [0.5] } };
      case 'eth_maxPriorityFeePerGas':
        return answer.fees === null ? NODE_FAILURE : { result: hexOf(answer.fees.priorityFee) };
      case 'eth_call': {
        const [transaction] = call.params;
        if (!isRecord(transaction) || typeof transaction.to !== 'string' || typeof transaction.data !== 'string') {
          return undefined;
        }
        const token = Object.entries(answer.tokens).find(([address]) => address === transaction.to);
        return token === undefined ? undefined : tokenOutcome(token[1], transaction.data.slice(0, 10));
      }
      default:
        return undefined;
    }
  });
}

function usdc(balance: bigint | RpcOutcome): TokenAnswer {
  return { balance, symbol: 'USDC', decimals: 6 };
}

/** The three chains: Base with 0.05 ETH, Arbitrum One with 1 ETH, Arc with nothing and no fee read. */
function answerAll(rpc: FakeRpc): void {
  answerChain(rpc, 8453, {
    native: 5n * 10n ** 16n,
    fees: { baseFee: GWEI, priorityFee: GWEI / 10n },
    tokens: { [BASE_USDC]: usdc(7_000_000n), [USDC]: { balance: 0n, symbol: 'tUSDC', decimals: 18 } }
  });
  answerChain(rpc, 42161, {
    native: ETHER,
    fees: { baseFee: GWEI, priorityFee: GWEI / 10n },
    tokens: { [ARBITRUM_USDC]: usdc(4_000_000n) }
  });
  answerChain(rpc, 5042, { native: 0n, fees: null, tokens: { [ARC_USDC]: usdc(0n) } });
}

interface Setup {
  context: AdminContext;
  rpc: FakeRpc;
  prices: ReturnType<typeof adminFixture>['prices'];
  controls: ReturnType<typeof adminFixture>['controls'];
}

function setup(
  answers = new Map<number, SenderStats | Error>(),
  relayConfig = CONFIG,
  chains = CHAINS,
  controls = new Map<number, ChainControl | Error>()
): Setup {
  const fixture = adminFixture({ chains, relayConfig });
  const context: AdminContext = { ...fixture.context, senders: fakeSenders(answers, controls) };
  return { context, rpc: fixture.rpc, prices: fixture.prices, controls: fixture.controls };
}

async function overviewBody(context: AdminContext, handler = createOverview(new Map())): Promise<unknown> {
  const response = await handler(context);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  return response.json();
}

/** The chain of the body with the chain id. Fail the test when the body has none. */
function chainOf(body: unknown, chainId: number): Record<string, unknown> {
  if (!isRecord(body) || !Array.isArray(body.chains)) throw new Error('The body has no chains.');
  const chain: unknown = body.chains.find(item => isRecord(item) && item.chainId === chainId);
  if (!isRecord(chain)) throw new Error(`The body has no chain ${chainId}.`);
  return chain;
}

/** The `eth_call` selectors that the batch sent to a token, in call order. */
function tokenSelectors(rpc: FakeRpc, token: Hex): string[] {
  return rpc.calls.flatMap(({ call }) => {
    const [transaction] = call.params;
    if (call.method !== 'eth_call' || !isRecord(transaction) || transaction.to !== token) return [];
    return typeof transaction.data === 'string' ? [transaction.data.slice(0, 10)] : [];
  });
}

/**
 * An overview handler whose Uniswap table knows the chains. The real table (uniswap.ts) knows none yet, so the handler
 * loads in its own module registry with a stub table.
 */
async function overviewWithUniswap(chains: readonly number[]): Promise<AdminHandler> {
  const loaded: { handler: AdminHandler | null } = { handler: null };
  await jest.isolateModulesAsync(async () => {
    jest.doMock('../src/admin/uniswap', () => ({ hasUniswap: (chainId: number) => chains.includes(chainId) }));
    loaded.handler = (await import('../src/admin/routes/overview')).createOverview(new Map());
  });
  if (loaded.handler === null) throw new Error('The overview did not load.');
  return loaded.handler;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /admin/api/overview', () => {
  it('reads every served chain in chain id order, with one batch per chain and one price request', async () => {
    const answers = new Map([[8453, stats({ recentRelayCostWei: '1000000000000000' })]]);
    const { context, rpc, prices } = setup(answers);
    answerAll(rpc);

    // No Uniswap table: the result stays the same when the swap work fills the real table.
    const body = await overviewBody(context, await overviewWithUniswap([]));

    expect(rpc.batches).toBe(3);
    expect(prices.requests).toEqual([['ETHUSDT']]);
    expect(body).toEqual({
      operator: OPERATOR_EMAIL,
      auth: { provider: 'access' },
      mode: 'deduct',
      gasMode: {
        effective: 'deduct',
        deploy: 'deduct',
        source: 'deploy',
        change: null,
        deductAvailable: true,
        deductProblem: null
      },
      relayer: TEST_EXECUTOR,
      revision: 'test-revision',
      generatedAt: ADMIN_NOW,
      limits: {
        minSwapUsd: 5,
        maxBridgeUsd: 100,
        slippageBps: 50,
        maxPriceDeviationBps: 300,
        lowRelaysLeft: 100,
        criticalRelaysLeft: 25,
        quoteSeconds: 30
      },
      // The `access` provider: no sender can be connected, and the operator gets the default choice.
      alerts: {
        available: false,
        enabled: true,
        thresholdRelays: 10,
        email: OPERATOR_EMAIL,
        sender: null,
        senderSupported: false
      },
      chains: [
        {
          chainId: 5042,
          name: 'Arc',
          explorerTxUrl: null,
          explorerAddressUrl: null,
          status: 'ok',
          native: { symbol: 'USDC', decimals: 18, balance: '0', priceUsd: '1' },
          tokens: [{ token: ARC_USDC, symbol: 'USDC', decimals: 6, balance: '0', stable: true, swappable: false }],
          // No history, no fee read and an empty balance.
          gas: { level: 'critical', relaysLeft: null, costPerRelayWei: null, costSource: null },
          stats: stats(),
          swap: { available: false, reason: 'native_is_stable' },
          minSwapUsd: 2,
          // NEAR Intents does not list Arc, and its native coin is USDC.
          gasBridge: false,
          control: defaultView(5042),
          rpc: DEPLOY_RPC
        },
        {
          chainId: 8453,
          name: 'Base',
          explorerTxUrl: 'https://basescan.org/tx/',
          explorerAddressUrl: 'https://basescan.org/address/',
          status: 'ok',
          native: { symbol: 'ETH', decimals: 18, balance: '50000000000000000', priceUsd: '2000' },
          tokens: [
            { token: BASE_USDC, symbol: 'USDC', decimals: 6, balance: '7000000', stable: true, swappable: false },
            { token: USDC, symbol: 'tUSDC', decimals: 18, balance: '0', stable: true, swappable: false }
          ],
          // 0.05 ETH at 0.001 ETH a relay.
          gas: { level: 'low', relaysLeft: 50, costPerRelayWei: '1000000000000000', costSource: 'history' },
          stats: stats({ recentRelayCostWei: '1000000000000000' }),
          swap: { available: false, reason: 'no_uniswap' },
          minSwapUsd: 2,
          gasBridge: true,
          control: defaultView(8453),
          rpc: DEPLOY_RPC
        },
        {
          chainId: 42161,
          name: 'Arbitrum One',
          explorerTxUrl: 'https://arbiscan.io/tx/',
          explorerAddressUrl: 'https://arbiscan.io/address/',
          status: 'ok',
          native: { symbol: 'ETH', decimals: 18, balance: '1000000000000000000', priceUsd: '2000' },
          tokens: [
            { token: ARBITRUM_USDC, symbol: 'USDC', decimals: 6, balance: '4000000', stable: true, swappable: false }
          ],
          // 250000 gas at 1.1 gwei (the base fee plus the priority fee, not the maxFeePerGas ceiling).
          gas: { level: 'ok', relaysLeft: 3636, costPerRelayWei: '275000000000000', costSource: 'estimate' },
          stats: stats(),
          swap: { available: false, reason: 'no_uniswap' },
          minSwapUsd: 2,
          gasBridge: true,
          control: defaultView(42161),
          rpc: DEPLOY_RPC
        }
      ]
    });
  });

  it('asks the symbol and the decimals of a token only on a cold read', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);
    const handler = createOverview(new Map());

    const cold = await overviewBody(context, handler);
    expect(tokenSelectors(rpc, BASE_USDC)).toEqual(['0x70a08231', '0x95d89b41', '0x313ce567']);
    rpc.calls.length = 0;

    const warm = await overviewBody(context, handler);
    expect(tokenSelectors(rpc, BASE_USDC)).toEqual(['0x70a08231']);
    expect(chainOf(warm, 8453).tokens).toEqual(chainOf(cold, 8453).tokens);
  });

  it('keeps a chain when a token does not answer as an ERC-20, and leaves that token out', async () => {
    const third: Hex = `0x${'33'.repeat(20)}`;
    const fourth: Hex = `0x${'44'.repeat(20)}`;
    const config = relayConfigOf(
      {
        '42161': {
          nativePrice: 'ETHUSDT',
          feeTokens: { [USDC]: 'usd', [TARGET]: 'usd', [third]: 'usd', [fourth]: 'usd' }
        }
      },
      { feeRecipient: undefined }
    );
    const { context, rpc } = setup(new Map(), config, [42161]);
    answerChain(rpc, 42161, {
      native: ETHER,
      fees: { baseFee: GWEI, priorityFee: 0n },
      tokens: {
        [ARBITRUM_USDC]: { balance: 1n, symbol: REVERT, decimals: 6 },
        [USDC]: { balance: 2n, symbol: BYTES32_SYMBOL, decimals: 6 },
        // The decimals revert: the overview cannot scale the balance.
        [TARGET]: { balance: 3n, symbol: 'BAD', decimals: REVERT },
        // The balance reverts.
        [third]: { balance: REVERT, symbol: 'GONE', decimals: 6 },
        // The node fails on the symbol: the short form shows now, and the next read asks again.
        [fourth]: { balance: 4n, symbol: NODE_FAILURE, decimals: 6 }
      }
    });
    const handler = createOverview(new Map());

    const body = await overviewBody(context, handler);

    const chain = chainOf(body, 42161);
    expect(chain.status).toBe('ok');
    expect(chain.tokens).toEqual([
      { token: ARBITRUM_USDC, symbol: '0xaf88…5831', decimals: 6, balance: '1', stable: true, swappable: false },
      { token: USDC, symbol: '0xaaaa…aaaa', decimals: 6, balance: '2', stable: true, swappable: false },
      { token: fourth, symbol: '0x4444…4444', decimals: 6, balance: '4', stable: true, swappable: false }
    ]);
    rpc.calls.length = 0;
    await overviewBody(context, handler);
    // A token fault stays known. A node failure and the missing decimals are asked again.
    expect(tokenSelectors(rpc, ARBITRUM_USDC)).toEqual(['0x70a08231']);
    expect(tokenSelectors(rpc, USDC)).toEqual(['0x70a08231']);
    expect(tokenSelectors(rpc, TARGET)).toEqual(['0x70a08231', '0x313ce567']);
    expect(tokenSelectors(rpc, fourth)).toEqual(['0x70a08231', '0x95d89b41']);
  });

  it('shows a chain as unavailable when its RPC or its Sender fails, and keeps the other chains', async () => {
    const { context, rpc } = setup(new Map([[5042, new Error('The stats are not built yet.')]]));
    // Base: the node fails on a token balance. Arbitrum One: the node fails on the native balance.
    answerChain(rpc, 8453, {
      native: ETHER,
      fees: { baseFee: GWEI, priorityFee: 0n },
      tokens: { [BASE_USDC]: usdc(NODE_FAILURE), [USDC]: usdc(1n) }
    });
    answerChain(rpc, 42161, { native: NODE_FAILURE, fees: null, tokens: { [ARBITRUM_USDC]: usdc(1n) } });
    answerChain(rpc, 5042, { native: ETHER, fees: null, tokens: { [ARC_USDC]: usdc(1n) } });

    const body = await overviewBody(context);

    for (const chainId of CHAINS) expect(chainOf(body, chainId).status).toBe('unavailable');
    // The Sender answered the control, so the operator can still pause the chain.
    expect(chainOf(body, 8453)).toEqual({
      chainId: 8453,
      name: 'Base',
      explorerTxUrl: 'https://basescan.org/tx/',
      explorerAddressUrl: 'https://basescan.org/address/',
      status: 'unavailable',
      control: defaultView(8453),
      rpc: DEPLOY_RPC
    });
    expect(jest.mocked(console.warn).mock.calls).toEqual([
      ['The overview could not read chain 8453: The chain RPC does not answer.'],
      ['The overview could not read chain 42161: The chain RPC does not answer.'],
      ['The overview could not read chain 5042: Sender or decode failure']
    ]);
  });

  it('shows a chain as unavailable when its batch fails', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);
    rpc.error = new Error('RPC request timed out');

    const body = await overviewBody(context);

    for (const chainId of CHAINS) expect(chainOf(body, chainId).status).toBe('unavailable');
  });

  it('gives no market price when the price request fails, and fails nothing', async () => {
    const { context, rpc, prices } = setup();
    answerAll(rpc);
    prices.error = new Error('No price source answers.');

    const body = await overviewBody(context);

    expect(chainOf(body, 8453).native).toEqual({
      symbol: 'ETH',
      decimals: 18,
      balance: '50000000000000000',
      priceUsd: null
    });
    // A stable native coin needs no price source.
    expect(chainOf(body, 5042).native).toMatchObject({ priceUsd: '1' });
    expect(chainOf(body, 42161).status).toBe('ok');
  });

  it('shows the revision as unknown when the deployment has none', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);
    Reflect.deleteProperty(context.env, 'DEPLOYMENT_REVISION');

    await expect(overviewBody(context)).resolves.toMatchObject({ revision: 'unknown' });
  });

  it('gives the sign-in provider of the context, so the page shows Sign out only for google', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);
    context.auth = { provider: 'google' };

    await expect(overviewBody(context)).resolves.toMatchObject({ auth: { provider: 'google' } });
  });
});

describe('the gas level', () => {
  /** Base with the balance and a history cost, and no fee read. */
  async function baseWith(balance: bigint, recentRelayCostWei: string | null): Promise<Record<string, unknown>> {
    const { context, rpc } = setup(new Map([[8453, stats({ recentRelayCostWei })]]), CONFIG, [8453]);
    answerChain(rpc, 8453, {
      native: balance,
      fees: null,
      tokens: { [BASE_USDC]: usdc(0n), [USDC]: usdc(0n) }
    });
    return chainOf(await overviewBody(context), 8453);
  }

  async function gasOf(balance: bigint, recentRelayCostWei: string | null): Promise<unknown> {
    return (await baseWith(balance, recentRelayCostWei)).gas;
  }

  it('is critical under 25 relays, low under 100 and ok from 100', async () => {
    await expect(gasOf(24n, '1')).resolves.toMatchObject({ level: 'critical', relaysLeft: 24 });
    await expect(gasOf(25n, '1')).resolves.toMatchObject({ level: 'low', relaysLeft: 25 });
    await expect(gasOf(99n, '1')).resolves.toMatchObject({ level: 'low', relaysLeft: 99 });
    await expect(gasOf(100n, '1')).resolves.toMatchObject({ level: 'ok', relaysLeft: 100 });
    // 199 / 2 rounds down.
    await expect(gasOf(199n, '2')).resolves.toMatchObject({ level: 'low', relaysLeft: 99 });
  });

  it('caps the relay count at the largest safe integer', async () => {
    await expect(gasOf(2n ** 80n, '1')).resolves.toEqual({
      level: 'ok',
      relaysLeft: Number.MAX_SAFE_INTEGER,
      costPerRelayWei: '1',
      costSource: 'history'
    });
  });

  it('uses the balance alone when the cost is not known or is 0', async () => {
    await expect(gasOf(1n, null)).resolves.toEqual({
      level: 'ok',
      relaysLeft: null,
      costPerRelayWei: null,
      costSource: null
    });
    await expect(gasOf(0n, '0')).resolves.toEqual({
      level: 'critical',
      relaysLeft: null,
      costPerRelayWei: '0',
      costSource: 'history'
    });
  });

  it('shows the chain as unavailable when the Sender gives a cost that is not a decimal integer', async () => {
    await expect(baseWith(1n, '1.5')).resolves.toMatchObject({ status: 'unavailable' });
  });
});

describe('the rebalance', () => {
  it('has a minimum of 5 USD on Ethereum and Sepolia and 2 USD on every other chain', () => {
    expect([1, 11155111, 137, 4663, 8453, 42161].map(minSwapUsd)).toEqual([5n, 5n, 2n, 2n, 2n, 2n]);
  });

  it('can sell a stable token of at least 2 whole tokens on an L2 chain with Uniswap', async () => {
    const { context, rpc } = setup(new Map(), CONFIG, [8453]);
    answerChain(rpc, 8453, {
      native: ETHER,
      fees: { baseFee: GWEI, priorityFee: 0n },
      tokens: { [BASE_USDC]: usdc(2_000_000n), [USDC]: usdc(1_999_999n) }
    });

    const chain = chainOf(await overviewBody(context, await overviewWithUniswap([8453])), 8453);

    expect(chain.swap).toEqual({ available: true });
    expect(chain.tokens).toEqual([
      { token: BASE_USDC, symbol: 'USDC', decimals: 6, balance: '2000000', stable: true, swappable: true },
      { token: USDC, symbol: 'USDC', decimals: 6, balance: '1999999', stable: true, swappable: false }
    ]);
  });

  it('has no rebalance on a chain without a stable fee token', async () => {
    const config = relayConfigOf(
      { '999': { nativePrice: 'ETHUSDT', feeTokens: { [TARGET]: 'BTCUSDT' } } },
      { feeRecipient: undefined }
    );
    const { context, rpc } = setup(new Map(), config, [999]);
    answerChain(rpc, 999, {
      native: ETHER,
      fees: { baseFee: GWEI, priorityFee: 0n },
      tokens: { [TARGET]: { balance: 10n ** 9n, symbol: 'WBTC', decimals: 8 } }
    });

    const chain = chainOf(await overviewBody(context, await overviewWithUniswap([999])), 999);

    expect(chain).toMatchObject({ name: 'Chain 999', explorerTxUrl: null, native: { symbol: 'ETH' } });
    expect(chain.swap).toEqual({ available: false, reason: 'no_stable_token' });
    expect(chain.tokens).toEqual([
      { token: TARGET, symbol: 'WBTC', decimals: 8, balance: '1000000000', stable: false, swappable: false }
    ]);
  });
});

describe('the control of a chain', () => {
  const CHANGE = { operator: OPERATOR_EMAIL, at: ADMIN_NOW - 1000 };
  const LISTED: Hex = `0x${'4b'.repeat(20)}`;

  it('gives the deploy list as entries without a label, and the operator list in its place when one is set', async () => {
    const config = relayConfigOf(
      {
        '8453': chainEntry({ allowedTargets: [TARGET] }),
        '42161': { nativePrice: 'ETHUSDT', allowedTargets: [TARGET] }
      },
      { feeRecipient: undefined }
    );
    const operatorList: ChainControl = {
      paused: true,
      pausedChange: CHANGE,
      targets: [{ address: LISTED, label: 'Bridge' }],
      targetsChange: CHANGE
    };
    const { context, rpc, controls } = setup(new Map(), config, [8453, 42161, 5042], new Map([[42161, operatorList]]));
    answerAll(rpc);

    const body = await overviewBody(context);

    expect(chainOf(body, 8453).control).toEqual({
      paused: false,
      pausedChange: null,
      targets: {
        source: 'deploy',
        rules: false,
        list: [{ address: TARGET, label: null }],
        deploy: [TARGET],
        change: null
      }
    });
    expect(chainOf(body, 42161).control).toEqual({
      paused: true,
      pausedChange: CHANGE,
      targets: {
        source: 'dashboard',
        rules: false,
        list: [{ address: LISTED, label: 'Bridge' }],
        deploy: [TARGET],
        change: CHANGE
      }
    });
    // A chain with no entry: the targets of its default call rules.
    expect(chainOf(body, 5042).control).toEqual(defaultView(5042));
    expect(defaultView(5042).targets.deploy.length).toBeGreaterThan(0);
    // The read updates the cache of the isolate, so the public routes need no read now.
    const senders = fakeSenders(new Map(), new Map([[42161, new Error('No read expected.')]]));
    await expect(controls.read(senders, 42161)).resolves.toEqual(operatorList);
  });

  it('shows a chain as unavailable with no control when the Sender does not answer the control', async () => {
    const { context, rpc } = setup(new Map(), CONFIG, CHAINS, new Map([[8453, new Error('down')]]));
    answerAll(rpc);

    const body = await overviewBody(context);

    expect(chainOf(body, 8453)).toEqual({
      chainId: 8453,
      name: 'Base',
      explorerTxUrl: 'https://basescan.org/tx/',
      explorerAddressUrl: 'https://basescan.org/address/',
      status: 'unavailable',
      control: null,
      rpc: DEPLOY_RPC
    });
    expect(chainOf(body, 42161).status).toBe('ok');
    expect(jest.mocked(console.warn).mock.calls).toEqual([['The overview could not read the control of chain 8453.']]);
  });

  it('gives no control when both the chain read and the control read fail', async () => {
    const { context, rpc } = setup(
      new Map([[8453, new Error('no stats')]]),
      CONFIG,
      [8453],
      new Map([[8453, new Error('down')]])
    );
    answerAll(rpc);

    const body = await overviewBody(context);

    expect(chainOf(body, 8453)).toMatchObject({ status: 'unavailable', control: null });
  });
});

describe('the exported handler', () => {
  it('serves the overview with the isolate cache', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);

    const body = await overviewBody(context, overview);

    expect(chainOf(body, 8453).status).toBe('ok');
  });
});

describe('the alerts view of the overview', () => {
  it('leaves out the alerts view, and keeps the rest, when the alert storage does not answer', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { context, rpc } = setup();
    answerAll(rpc);
    const failing = new TestSenders();
    failing.alertsError = new Error('The settings instance does not answer.');

    const body = await overviewBody({ ...context, alerts: failing.alerts });

    expect(isRecord(body) && 'alerts' in body).toBe(false);
    expect(chainOf(body, 8453).status).toBe('ok');
  });
});
