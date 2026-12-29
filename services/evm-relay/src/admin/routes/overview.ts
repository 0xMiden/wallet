// GET /admin/api/overview: the funds and the relay counts of every served chain. Each chain sends one JSON-RPC batch
// (overview-read.ts) and reads the stats of its Sender; all chains read in parallel. One price request serves every
// chain. A chain that does not answer shows as `unavailable`, never as zero, and never fails the other chains.
import { RpcUnavailableError } from '../../chain';
import { USD_SYMBOL, type ChainConfig, type PriceSymbol } from '../../config';
import { formatDecimal, NATIVE_DECIMALS, type Decimal } from '../../fee';
import { json } from '../../http';
import type { SenderStats } from '../../sender';
import { chainIdentity, nativeSymbol } from '../chain-info';
import {
  CRITICAL_RELAYS_LEFT,
  LOW_RELAYS_LEFT,
  MAX_PRICE_DEVIATION_BPS,
  MIN_SWAP_USD_L1,
  SWAP_QUOTE_SECONDS,
  SWAP_SLIPPAGE_BPS,
  type AdminContext,
  type AdminHandler,
  type ChainOverview,
  type ChainOverviewOk,
  type OverviewResponse,
  type TokenBalance
} from '../contract';
import { gasStatusOf, readChainFunds, type ChainFunds, type TokenFactsCache } from '../overview-read';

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

function tokensOf(funds: ChainFunds): TokenBalance[] {
  return funds.tokens.map(({ token, priceSymbol, symbol, decimals, balance }) => {
    const stable = priceSymbol === USD_SYMBOL;
    return { token, symbol, decimals, balance: balance.toString(), stable };
  });
}

/** The funds and the counts of a chain: every field of an `ok` chain. */
async function chainDetailsOf(
  context: AdminContext,
  chain: ChainConfig,
  prices: Promise<PriceTexts>,
  cache: TokenFactsCache
): Promise<ChainOverviewOk> {
  const statsOf = async (): Promise<SenderStats> => context.senders(chain.chainId).stats();
  const [funds, stats] = await Promise.all([readChainFunds(context.rpc, chain, context.relayer, cache), statsOf()]);
  return {
    ...chainIdentity(chain.chainId),
    status: 'ok',
    native: {
      symbol: nativeSymbol(chain.chainId),
      decimals: NATIVE_DECIMALS,
      balance: funds.nativeBalance.toString(),
      priceUsd: priceUsdOf(chain, await prices)
    },
    tokens: tokensOf(funds),
    gas: gasStatusOf(stats, funds),
    stats,
    swap: { available: false, reason: 'no_uniswap' }
  };
}

/** A chain is `ok` only when its funds and its counts both answered. Else it is `unavailable`. */
async function chainOverviewOf(
  context: AdminContext,
  chain: ChainConfig,
  prices: Promise<PriceTexts>,
  cache: TokenFactsCache
): Promise<ChainOverview> {
  try {
    return await chainDetailsOf(context, chain, prices, cache);
  } catch (error) {
    return unavailableChain(chain.chainId, error);
  }
}

/** The chain as `unavailable`. The log has the chain id and the kind of failure only: never a URL or a node message. */
function unavailableChain(chainId: number, error: unknown): ChainOverview {
  const cause = error instanceof RpcUnavailableError ? error.message : 'Sender or decode failure';
  console.warn(`The overview could not read chain ${chainId}: ${cause}`);
  return { ...chainIdentity(chainId), status: 'unavailable' };
}

/** The overview handler over a token facts cache. The tests give each test its own cache. */
export function createOverview(cache: TokenFactsCache): AdminHandler {
  return async context => {
    const prices = nativePrices(context);
    const chains = await Promise.all(
      [...context.config.chains.values()]
        .sort((a, b) => a.chainId - b.chainId)
        .map(chain => chainOverviewOf(context, chain, prices, cache))
    );
    const body: OverviewResponse = {
      operator: context.operator.email,
      auth: { provider: context.google.provider },
      mode: context.config.gasMode,
      relayer: context.relayer,
      revision: context.env.DEPLOYMENT_REVISION ?? 'unknown',
      generatedAt: context.now(),
      limits: {
        minSwapUsd: Number(MIN_SWAP_USD_L1),
        slippageBps: Number(SWAP_SLIPPAGE_BPS),
        maxPriceDeviationBps: Number(MAX_PRICE_DEVIATION_BPS),
        lowRelaysLeft: LOW_RELAYS_LEFT,
        criticalRelaysLeft: CRITICAL_RELAYS_LEFT,
        quoteSeconds: SWAP_QUOTE_SECONDS
      },
      chains
    };
    return json(body);
  };
}

/** The token facts of every overview read of the isolate. A token's symbol and decimals do not change. */
const TOKEN_FACTS: TokenFactsCache = new Map();

export const overview: AdminHandler = createOverview(TOKEN_FACTS);
