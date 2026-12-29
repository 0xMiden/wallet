/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionResult, erc20Abi, numberToHex } from 'viem';

import { adminFixture, ADMIN_NOW, OPERATOR_EMAIL, type AdminFixture, type FakeRpc } from './admin-fakes';
import { bodyOf, chainEntry, relayConfigOf, TARGET, TEST_EXECUTOR, TestSenders, USDC } from './harness';
import { minSwapUsd, type AdminContext } from '../src/admin/contract';
import { createOverview } from '../src/admin/routes/overview';
import { targetsOf } from '../src/call-rules';
import type { RpcOutcome } from '../src/chain';
import { DEFAULT_CALL_RULES, DEFAULT_FEE_TOKENS, type Hex } from '../src/config';
import { isRecord } from '../src/http';
import type { SenderClient, SenderStats } from '../src/sender';

const ETHEREUM_USDC: Hex = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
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

/** The answers of one token. A value encodes as the ABI result; an outcome is sent as it is. */
interface TokenAnswer {
  balance: bigint | RpcOutcome;
  symbol: string | RpcOutcome;
  decimals: number | RpcOutcome;
}

interface ChainAnswer {
  native: bigint | RpcOutcome;
  /** The base fee; the priority fee is a tenth of it. Null: the fee read fails. */
  baseFee: bigint | null;
  tokens: Record<Hex, TokenAnswer>;
}

function tokenOutcome({ balance, symbol, decimals }: TokenAnswer, selector: string): RpcOutcome | undefined {
  switch (selector) {
    // balanceOf(address)
    case '0x70a08231':
      return typeof balance === 'bigint'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: balance }) }
        : balance;
    // symbol()
    case '0x95d89b41':
      return typeof symbol === 'string'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: symbol }) }
        : symbol;
    // decimals()
    case '0x313ce567':
      return typeof decimals === 'number'
        ? { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: decimals }) }
        : decimals;
    default:
      return undefined;
  }
}

/** Answer every call of one chain's overview batch. */
function answerChain(rpc: FakeRpc, chainId: number, { native, baseFee, tokens }: ChainAnswer): void {
  rpc.on((target, call) => {
    if (target !== chainId) return undefined;
    switch (call.method) {
      case 'eth_getBalance':
        return typeof native === 'bigint' ? { result: numberToHex(native) } : native;
      case 'eth_feeHistory':
        return baseFee === null
          ? NODE_FAILURE
          : { result: { baseFeePerGas: ['0x1', numberToHex(baseFee)], gasUsedRatio: [0.5] } };
      case 'eth_maxPriorityFeePerGas':
        return baseFee === null ? NODE_FAILURE : { result: numberToHex(baseFee / 10n) };
      case 'eth_call': {
        const [transaction] = call.params;
        if (!isRecord(transaction) || typeof transaction.data !== 'string') return undefined;
        const token = Object.entries(tokens).find(([address]) => address === transaction.to);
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
    baseFee: GWEI,
    tokens: { [BASE_USDC]: usdc(7_000_000n), [USDC]: { balance: 0n, symbol: 'tUSDC', decimals: 18 } }
  });
  answerChain(rpc, 42161, { native: ETHER, baseFee: GWEI, tokens: { [ARBITRUM_USDC]: usdc(4_000_000n) } });
  answerChain(rpc, 5042, { native: 0n, baseFee: null, tokens: { [ARC_USDC]: usdc(0n) } });
}

/** Ethereum with 1 ETH and 4.999999 of each default fee token. */
function answerEthereum(rpc: FakeRpc): void {
  const tokens = [...(DEFAULT_FEE_TOKENS.get(1) ?? [])].map(([token]) => [token, usdc(4_999_999n)]);
  answerChain(rpc, 1, { native: ETHER, baseFee: GWEI, tokens: Object.fromEntries(tokens) });
}

const setup = (chains = CHAINS, relayConfig = CONFIG): AdminFixture => adminFixture({ chains, relayConfig });

/** The context with other answers of the Sender of one chain. */
function withSender(context: AdminContext, chainId: number, answers: Partial<SenderClient>): AdminContext {
  const { senders } = context;
  return { ...context, senders: id => (id === chainId ? { ...senders(id), ...answers } : senders(id)) };
}

/** The context with a mean relay cost of Base in the history of its Sender. */
function withRelayCost(context: AdminContext, recentRelayCostWei: string | null): AdminContext {
  const stats = async (): Promise<SenderStats> => ({ ...(await context.senders(8453).stats()), recentRelayCostWei });
  return withSender(context, 8453, { stats });
}

const overviewBody = async (context: AdminContext, handler = createOverview(new Map())) =>
  bodyOf(await handler(context));

/** The chain of the body with the chain id. Fail the test when the body has none. */
function chainOf(body: Record<string, unknown>, chainId: number): Record<string, unknown> {
  if (!Array.isArray(body.chains)) throw new Error('The body has no chains.');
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

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /admin/api/overview: the funds and the counts', () => {
  it('reads every served chain in chain id order, with one batch per chain and one price request', async () => {
    const { context, rpc, prices } = setup();
    answerAll(rpc);

    const response = await createOverview(new Map())(withRelayCost(context, '1000000000000000'));

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(rpc.batches).toBe(3);
    expect(prices.requests).toEqual([['ETHUSDT']]);
    await expect(bodyOf(response)).resolves.toMatchObject({
      operator: OPERATOR_EMAIL,
      auth: { provider: 'google' },
      mode: 'deduct',
      relayer: TEST_EXECUTOR,
      revision: 'test-revision',
      generatedAt: ADMIN_NOW,
      limits: {
        minSwapUsd: 5,
        slippageBps: 50,
        maxPriceDeviationBps: 300,
        lowRelaysLeft: 100,
        criticalRelaysLeft: 25,
        quoteSeconds: 30
      },
      chains: [
        {
          chainId: 5042,
          name: 'Arc',
          explorerTxUrl: null,
          explorerAddressUrl: null,
          status: 'ok',
          native: { symbol: 'USDC', decimals: 18, balance: '0', priceUsd: '1' },
          tokens: [{ token: ARC_USDC, symbol: 'USDC', decimals: 6, balance: '0', stable: true }],
          // No history, no fee read and an empty balance.
          gas: { level: 'critical', relaysLeft: null, costPerRelayWei: null, costSource: null }
        },
        {
          chainId: 8453,
          name: 'Base',
          explorerTxUrl: 'https://basescan.org/tx/',
          explorerAddressUrl: 'https://basescan.org/address/',
          status: 'ok',
          native: { symbol: 'ETH', decimals: 18, balance: '50000000000000000', priceUsd: '2000' },
          tokens: [
            { token: BASE_USDC, symbol: 'USDC', decimals: 6, balance: '7000000', stable: true },
            { token: USDC, symbol: 'tUSDC', decimals: 18, balance: '0', stable: true }
          ],
          // 0.05 ETH at 0.001 ETH a relay.
          gas: { level: 'low', relaysLeft: 50, costPerRelayWei: '1000000000000000', costSource: 'history' },
          stats: { pending: 0, relays: { succeeded: 0, reverted: 0, expired: 0 }, gasSpentWei: '0' }
        },
        {
          chainId: 42161,
          name: 'Arbitrum One',
          status: 'ok',
          native: { symbol: 'ETH', balance: '1000000000000000000', priceUsd: '2000' },
          tokens: [{ token: ARBITRUM_USDC, symbol: 'USDC', decimals: 6, balance: '4000000', stable: true }],
          // 250000 gas at 1.1 gwei (the base fee plus the priority fee, not the maxFeePerGas ceiling).
          gas: { level: 'ok', relaysLeft: 3636, costPerRelayWei: '275000000000000', costSource: 'estimate' }
        }
      ]
    });
  });

  it('keeps a chain when a token does not answer as an ERC-20, and leaves that token out', async () => {
    const third: Hex = `0x${'33'.repeat(20)}`;
    const fourth: Hex = `0x${'44'.repeat(20)}`;
    const feeTokens = { [USDC]: 'usd', [TARGET]: 'usd', [third]: 'usd', [fourth]: 'usd' };
    const { context, rpc } = setup(
      [42161],
      relayConfigOf({ '42161': { nativePrice: 'ETHUSDT', feeTokens } }, { feeRecipient: undefined })
    );
    answerChain(rpc, 42161, {
      native: ETHER,
      baseFee: GWEI,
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

    expect(chainOf(await overviewBody(context, handler), 42161)).toMatchObject({
      status: 'ok',
      tokens: [
        { token: ARBITRUM_USDC, symbol: '0xaf88…5831', decimals: 6, balance: '1' },
        { token: USDC, symbol: '0xaaaa…aaaa', decimals: 6, balance: '2' },
        { token: fourth, symbol: '0x4444…4444', decimals: 6, balance: '4' }
      ]
    });
    rpc.calls.length = 0;
    await overviewBody(context, handler);
    // A token fault stays known. A node failure and the missing decimals are asked again.
    expect(tokenSelectors(rpc, ARBITRUM_USDC)).toEqual(['0x70a08231']);
    expect(tokenSelectors(rpc, TARGET)).toEqual(['0x70a08231', '0x313ce567']);
    expect(tokenSelectors(rpc, fourth)).toEqual(['0x70a08231', '0x95d89b41']);
  });

  it('shows a chain as unavailable when its RPC or its Sender fails, and keeps the other chains', async () => {
    const { context, rpc } = setup([1, ...CHAINS]);
    // Base: the node fails on a token balance. Arbitrum One: it fails on the native balance. Ethereum: all is well.
    answerChain(rpc, 8453, {
      native: ETHER,
      baseFee: GWEI,
      tokens: { [BASE_USDC]: usdc(NODE_FAILURE), [USDC]: usdc(1n) }
    });
    answerChain(rpc, 42161, { native: NODE_FAILURE, baseFee: null, tokens: { [ARBITRUM_USDC]: usdc(1n) } });
    answerChain(rpc, 5042, { native: ETHER, baseFee: null, tokens: { [ARC_USDC]: usdc(1n) } });
    answerEthereum(rpc);
    const stats = async () => {
      throw new Error('The Sender at https://rpc.example/secret-key does not answer.');
    };

    const body = await overviewBody(withSender(context, 5042, { stats }));

    expect(chainOf(body, 1).status).toBe('ok');
    for (const chainId of CHAINS) {
      const chain = chainOf(body, chainId);
      expect(chain.status).toBe('unavailable');
      // The page shows "could not check", never a balance of zero.
      expect(chain).not.toHaveProperty('native');
      expect(chain).not.toHaveProperty('tokens');
    }
    // The log has the chain id and a fixed text only.
    expect(jest.mocked(console.warn).mock.calls.flat().sort()).toEqual([
      'The overview could not read chain 42161: The chain RPC does not answer.',
      'The overview could not read chain 5042: Sender or decode failure',
      'The overview could not read chain 8453: The chain RPC does not answer.'
    ]);
  });

  it('gives no market price when the price request fails, and fails nothing', async () => {
    const { context, rpc, prices } = setup();
    answerAll(rpc);
    prices.error = new Error('No price source answers.');

    const body = await overviewBody(context);

    expect(chainOf(body, 8453)).toMatchObject({
      status: 'ok',
      native: { balance: '50000000000000000', priceUsd: null }
    });
    // A stable native coin needs no price source.
    expect(chainOf(body, 5042).native).toMatchObject({ priceUsd: '1' });
  });

  /** The gas status of Base with the balance and a history cost, and no fee read. */
  async function gasOf(native: bigint, recentRelayCostWei: string | null): Promise<unknown> {
    const { context, rpc } = setup([8453]);
    answerChain(rpc, 8453, { native, baseFee: null, tokens: { [BASE_USDC]: usdc(0n), [USDC]: usdc(0n) } });
    return chainOf(await overviewBody(withRelayCost(context, recentRelayCostWei)), 8453).gas;
  }

  it('is critical under 25 relays, low under 100 and ok from 100', async () => {
    await expect(gasOf(24n, '1')).resolves.toMatchObject({ level: 'critical', relaysLeft: 24 });
    await expect(gasOf(25n, '1')).resolves.toMatchObject({ level: 'low', relaysLeft: 25 });
    // 199 / 2 rounds down.
    await expect(gasOf(199n, '2')).resolves.toMatchObject({ level: 'low', relaysLeft: 99 });
    await expect(gasOf(100n, '1')).resolves.toMatchObject({ level: 'ok', relaysLeft: 100 });
  });

  it('uses the balance alone when the cost is not known or is 0', async () => {
    const unknown = { relaysLeft: null, costPerRelayWei: null, costSource: null };
    await expect(gasOf(1n, null)).resolves.toEqual({ level: 'ok', ...unknown });
    const zero = { relaysLeft: null, costPerRelayWei: '0', costSource: 'history' };
    await expect(gasOf(0n, '0')).resolves.toEqual({ level: 'critical', ...zero });
  });
});

describe('GET /admin/api/overview: the controls, the settings and the alerts', () => {
  /** The endpoint view of a chain with only its secret: the host of TEST_RPC_URL, never its path. */
  const DEPLOY_RPC = { host: 'rpc.example', source: 'deploy', hasDeploy: true, change: null };
  const LISTED: Hex = `0x${'4b'.repeat(20)}`;

  const down = async () => {
    throw new Error('The Sender does not answer.');
  };

  it('gives the gas mode, the alerts and the endpoint host of each chain, and never an RPC URL', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);

    const body = await overviewBody(withSender(context, 5042, { stats: down }));

    expect(body).toMatchObject({
      gasMode: {
        effective: 'deduct',
        deploy: 'deduct',
        source: 'deploy',
        change: null,
        deductAvailable: true,
        deductProblem: null
      },
      alerts: { enabled: true, thresholdRelays: 10, email: OPERATOR_EMAIL, sender: null }
    });
    expect(chainOf(body, 8453)).toMatchObject({ status: 'ok', rpc: DEPLOY_RPC });
    // The Sender of Arc answered the control, so the operator can still pause the chain.
    expect(chainOf(body, 5042)).toMatchObject({
      status: 'unavailable',
      control: { paused: false },
      rpc: DEPLOY_RPC
    });
    expect(JSON.stringify(body)).not.toContain('secret-key');
  });

  it('gives the deploy list as entries without a label, and the operator list in its place when one is set', async () => {
    const config = relayConfigOf(
      {
        '8453': chainEntry({ allowedTargets: [TARGET] }),
        '42161': { nativePrice: 'ETHUSDT', allowedTargets: [TARGET] }
      },
      { feeRecipient: undefined }
    );
    const { context, rpc, controls, senders } = setup(CHAINS, config);
    answerAll(rpc);
    await senders.directory(42161).setPaused(true, OPERATOR_EMAIL);
    await senders.directory(42161).setTargets([{ address: LISTED, label: 'Bridge' }], OPERATOR_EMAIL);
    const change = { operator: OPERATOR_EMAIL, at: ADMIN_NOW };

    const body = await overviewBody(context);

    const deploy = [TARGET];
    expect(chainOf(body, 8453).control).toEqual({
      paused: false,
      pausedChange: null,
      targets: { source: 'deploy', rules: false, list: [{ address: TARGET, label: null }], deploy, change: null }
    });
    expect(chainOf(body, 42161).control).toEqual({
      paused: true,
      pausedChange: change,
      targets: { source: 'dashboard', rules: false, list: [{ address: LISTED, label: 'Bridge' }], deploy, change }
    });
    // A chain with no entry: the targets of its default call rules.
    const ruled = targetsOf(DEFAULT_CALL_RULES.get(5042) ?? []);
    expect(ruled.length).toBeGreaterThan(0);
    expect(chainOf(body, 5042).control).toMatchObject({ targets: { source: 'deploy', rules: true, deploy: ruled } });
    // The read updates the cache of the isolate, so the public routes need no read now.
    senders.controlError = new Error('No read expected.');
    await expect(controls.read(senders.directory, 42161)).resolves.toMatchObject({ paused: true });
  });

  it('shows a chain as unavailable with no control when the Sender does not answer the control', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);

    const body = await overviewBody(withSender(context, 8453, { control: down }));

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
  });

  it('leaves out the alerts view, and keeps the rest, when the alert storage does not answer', async () => {
    const { context, rpc } = setup();
    answerAll(rpc);
    const failing = new TestSenders();
    failing.alertsError = new Error('The settings instance does not answer.');

    const body = await overviewBody({ ...context, alerts: failing.alerts });

    expect(body).not.toHaveProperty('alerts');
    expect(chainOf(body, 8453).status).toBe('ok');
  });
});

describe('GET /admin/api/overview: the rebalance and the gas bridge', () => {
  it('has a minimum of 5 USD on Ethereum and Sepolia and 2 USD on every other chain', () => {
    expect([1, 11155111, 137, 4663, 8453, 42161].map(minSwapUsd)).toEqual([5n, 5n, 2n, 2n, 2n, 2n]);
  });

  it('can sell a stable token of at least the minimum of the chain, in whole tokens, on a chain with Uniswap', async () => {
    const { context, rpc } = setup([1, 8453, 5042]);
    answerEthereum(rpc);
    const tokens = { [BASE_USDC]: usdc(2_000_000n), [USDC]: usdc(1_999_999n) };
    answerChain(rpc, 8453, { native: ETHER, baseFee: GWEI, tokens });
    answerChain(rpc, 5042, { native: 0n, baseFee: null, tokens: { [ARC_USDC]: usdc(9_000_000n) } });

    const body = await overviewBody(context);

    expect(body.limits).toMatchObject({ minSwapUsd: 5, maxBridgeUsd: 100 });
    expect(chainOf(body, 8453)).toMatchObject({
      swap: { available: true },
      minSwapUsd: 2,
      gasBridge: true,
      tokens: [
        { token: BASE_USDC, swappable: true },
        { token: USDC, swappable: false }
      ]
    });
    const ethereum = chainOf(body, 1);
    expect(ethereum).toMatchObject({ swap: { available: true }, minSwapUsd: 5, gasBridge: true });
    expect(ethereum.tokens).toContainEqual(expect.objectContaining({ token: ETHEREUM_USDC, swappable: false }));
    // The native coin of Arc is USDC, and NEAR Intents does not list it.
    expect(chainOf(body, 5042)).toMatchObject({
      swap: { available: false, reason: 'native_is_stable' },
      gasBridge: false,
      tokens: [{ token: ARC_USDC, swappable: false }]
    });
  });
});
