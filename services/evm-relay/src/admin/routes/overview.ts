// GET /admin/api/overview: the funds, the relay counts and the run-time controls of every served chain. Each chain sends
// one JSON-RPC batch (overview-read.ts) and reads the stats and the control of its Sender; all chains read in parallel.
// One price request serves every chain. A chain that does not answer shows as `unavailable`, never as zero, and never
// fails the other chains. The settings (the gas mode and the RPC endpoints) are read first; when they cannot be read
// and the isolate holds no value, the overview answers `503 service_unavailable`, because it never shows the deploy
// values in place of settings that it could not read. Each chain has the host of its endpoint in effect, never a URL.
// The `alerts` field is the low-gas alerts of the operator (routes/alerts.ts), read in parallel with the chains; the
// field is absent when the alert storage does not answer.
import { RpcUnavailableError } from '../../chain';
import { routeConfig, USD_SYMBOL, type ChainConfig, type PriceSymbol } from '../../config';
import { formatDecimal, NATIVE_DECIMALS, type Decimal } from '../../fee';
import { deductProblemOf } from '../../gas-mode';
import { json } from '../../http';
import { envInEffect, rpcViewOf, type RpcSetting } from '../../rpc-settings';
import type { SenderStats } from '../../sender';
import { chainIdentity, nativeSymbol } from '../chain-info';
import {
  CRITICAL_RELAYS_LEFT,
  LOW_RELAYS_LEFT,
  MAX_BRIDGE_USD,
  MAX_PRICE_DEVIATION_BPS,
  MIN_SWAP_USD_L1,
  SWAP_QUOTE_SECONDS,
  SWAP_SLIPPAGE_BPS,
  minSwapUsd,
  type AdminContext,
  type AdminHandler,
  type ChainControlView,
  type ChainOverview,
  type ChainOverviewOk,
  type ChainOverviewUnavailable,
  type OverviewResponse,
  type RpcView,
  type SwapAvailability,
  type TokenBalance
} from '../contract';
import { nearNative } from '../near';
import { gasStatusOf, readChainFunds, type ChainFunds, type TokenFactsCache } from '../overview-read';
import { hasUniswap } from '../uniswap';
import { alertsViewOf } from './alerts';
import { controlView } from './control';
import { gasModeView } from './gas-mode';

/** A chain of the overview before the route adds its endpoint. */
type ChainRead = Omit<ChainOverviewOk, 'rpc'> | Omit<ChainOverviewUnavailable, 'rpc'>;

/** The USD price of each price symbol, as decimal text. Null when the price source did not answer. */
type PriceTexts = ReadonlyMap<PriceSymbol, string> | null;

/** Ask the USD prices of every chain's native coin in one request. A failure gives no price, and fails nothing. */
async function nativePrices(context: AdminContext): Promise<PriceTexts> {
  const symbols = new Set<PriceSymbol>();
  for (const chain of context.config.chains.values()) {
    if (chain.nativePrice !== null && chain.nativePrice !== USD_SYMBOL) symbols.add(chain.nativePrice);
  }
  if (symbols.size === 0) return new Map();
  try {
    const prices: Map<string, Decimal> = await context.prices.usdPrices([...symbols]);
    return new Map([...prices].map(([symbol, price]) => [symbol, formatDecimal(price)]));
  } catch {
    // The overview stays useful without prices: the page shows no USD value.
    return null;
  }
}

function priceUsdOf(chain: ChainConfig, prices: PriceTexts): string | null {
  switch (chain.nativePrice) {
    case null:
      return null;
    case USD_SYMBOL:
      return '1';
    default:
      return prices?.get(chain.nativePrice) ?? null;
  }
}

/**
 * True when the native coin of the chain can take part in a gas bridge, from the config only: near.ts pins its 1Click
 * asset, and the Worker has a price symbol of it that is not USD. The page tells the source (BRIDGE_SOURCE_CHAIN_ID)
 * from a destination.
 */
function gasBridgeOf(chain: ChainConfig): boolean {
  return nearNative(chain.chainId) !== null && chain.nativePrice !== null && chain.nativePrice !== USD_SYMBOL;
}

/** Why the chain has no rebalance, from the config only. */
function swapOf(chain: ChainConfig): SwapAvailability {
  switch (true) {
    case chain.nativePrice === USD_SYMBOL:
      return { available: false, reason: 'native_is_stable' };
    case !hasUniswap(chain.chainId):
      return { available: false, reason: 'no_uniswap' };
    case ![...chain.feeTokens.values()].includes(USD_SYMBOL):
      return { available: false, reason: 'no_stable_token' };
    default:
      return { available: true };
  }
}

function tokensOf(funds: ChainFunds, swap: SwapAvailability, minimumUsd: bigint): TokenBalance[] {
  return funds.tokens.map(({ token, priceSymbol, symbol, decimals, balance }) => {
    // A stable token counts as 1 USD, so the minimum in USD is also the minimum in whole tokens.
    const stable = priceSymbol === USD_SYMBOL;
    const swappable = stable && swap.available && balance >= minimumUsd * 10n ** BigInt(decimals);
    return { token, symbol, decimals, balance: balance.toString(), stable, swappable };
  });
}

/**
 * The control of the chain, read from its Sender and not from the cache, so the operator sees the stored value. The
 * read also updates the cache of the isolate. Null when the Sender does not answer; it never throws.
 */
async function controlOf(context: AdminContext, chain: ChainConfig): Promise<ChainControlView | null> {
  try {
    const control = await context.senders(chain.chainId).control();
    context.controls.store(chain.chainId, control);
    return controlView(chain, control);
  } catch {
    console.warn(`The overview could not read the control of chain ${chain.chainId}.`);
    return null;
  }
}

/** The funds, the counts and the rebalance of a chain: every field of an `ok` chain but its control. */
async function chainDetailsOf(
  context: AdminContext,
  chain: ChainConfig,
  prices: Promise<PriceTexts>,
  cache: TokenFactsCache
): Promise<Omit<ChainOverviewOk, 'control' | 'rpc'>> {
  const statsOf = async (): Promise<SenderStats> => context.senders(chain.chainId).stats();
  const [funds, stats] = await Promise.all([readChainFunds(context.rpc, chain, context.relayer, cache), statsOf()]);
  const swap = swapOf(chain);
  const minimumUsd = minSwapUsd(chain.chainId);
  return {
    ...chainIdentity(chain.chainId),
    status: 'ok',
    native: {
      symbol: nativeSymbol(chain.chainId),
      decimals: NATIVE_DECIMALS,
      balance: funds.nativeBalance.toString(),
      priceUsd: priceUsdOf(chain, await prices)
    },
    tokens: tokensOf(funds, swap, minimumUsd),
    gas: gasStatusOf(stats, funds),
    stats,
    swap,
    minSwapUsd: Number(minimumUsd),
    gasBridge: gasBridgeOf(chain)
  };
}

/**
 * A chain is `ok` only when its funds, its counts and its control all answered. Else it is `unavailable`, with its
 * control when the Sender answered it, so the operator can still pause or resume the chain.
 */
async function chainOverviewOf(
  context: AdminContext,
  chain: ChainConfig,
  prices: Promise<PriceTexts>,
  cache: TokenFactsCache
): Promise<ChainRead> {
  const control = controlOf(context, chain);
  let details: Omit<ChainOverviewOk, 'control' | 'rpc'>;
  try {
    details = await chainDetailsOf(context, chain, prices, cache);
  } catch (error) {
    return unavailableChain(chain.chainId, error, await control);
  }
  const view = await control;
  if (view === null) return { ...chainIdentity(chain.chainId), status: 'unavailable', control: null };
  return { ...details, control: view };
}

/** The chain as `unavailable`. The log has the chain id and the kind of failure only: never a URL or a node message. */
function unavailableChain(chainId: number, error: unknown, control: ChainControlView | null): ChainRead {
  const cause = error instanceof RpcUnavailableError ? error.message : 'Sender or decode failure';
  console.warn(`The overview could not read chain ${chainId}: ${cause}`);
  return { ...chainIdentity(chainId), status: 'unavailable', control };
}

/** The endpoint view of a served chain. A served chain always has an endpoint; `unknown` only guards the type. */
function rpcOf(context: AdminContext, rpc: readonly RpcSetting[], chainId: number): RpcView {
  return (
    rpcViewOf(context.deployEnv, rpc, chainId) ?? { host: 'unknown', source: 'deploy', hasDeploy: true, change: null }
  );
}

/**
 * The overview handler over a token facts cache. The tests give each test its own cache. The route reads the settings
 * first and not from the cache (`freshSettings`): the gas mode, the served chains and the endpoint of each chain all
 * come from that one read. When it fails, the last value of the isolate applies; with none, `503`.
 */
export function createOverview(cache: TokenFactsCache): AdminHandler {
  return async request => {
    const record = await request.controls.freshSettings(request.settings);
    const env = envInEffect(request.deployEnv, record.rpc);
    const context: AdminContext = { ...request, env, config: routeConfig(env) };
    const gasMode = gasModeView(context.config.gasMode, record.gasMode, deductProblemOf(env));
    const prices = nativePrices(context);
    const alerts = alertsViewOf(context);
    const read = await Promise.all(
      [...context.config.chains.values()]
        .sort((a, b) => a.chainId - b.chainId)
        .map(chain => chainOverviewOf(context, chain, prices, cache))
    );
    const chains: ChainOverview[] = read.map(chain => ({ ...chain, rpc: rpcOf(context, record.rpc, chain.chainId) }));
    const body: OverviewResponse = {
      operator: context.operator.email,
      auth: { provider: context.google.provider },
      mode: gasMode.effective,
      gasMode,
      relayer: context.relayer,
      revision: context.env.DEPLOYMENT_REVISION ?? 'unknown',
      generatedAt: context.now(),
      limits: {
        minSwapUsd: Number(MIN_SWAP_USD_L1),
        maxBridgeUsd: Number(MAX_BRIDGE_USD),
        slippageBps: Number(SWAP_SLIPPAGE_BPS),
        maxPriceDeviationBps: Number(MAX_PRICE_DEVIATION_BPS),
        lowRelaysLeft: LOW_RELAYS_LEFT,
        criticalRelaysLeft: CRITICAL_RELAYS_LEFT,
        quoteSeconds: SWAP_QUOTE_SECONDS
      },
      chains
    };
    const alertsView = await alerts;
    if (alertsView !== null) body.alerts = alertsView;
    return json(body);
  };
}

/** The token facts of every overview read of the isolate. A token's symbol and decimals do not change. */
const TOKEN_FACTS: TokenFactsCache = new Map();

export const overview: AdminHandler = createOverview(TOKEN_FACTS);
