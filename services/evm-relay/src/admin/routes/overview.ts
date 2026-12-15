// GET /admin/api/overview: the funds, the relay counts and the run-time controls of every served chain. Each chain sends
// one JSON-RPC batch (overview-read.ts) and reads the stats and the control of its Sender; all chains read in parallel.
// One price request serves every chain. A chain that does not answer shows as `unavailable`, never as zero, and never
// fails the other chains. The gas mode is read from the settings in parallel (routes/gas-mode.ts); when it cannot be
// read and the isolate holds no value, the overview answers `503 service_unavailable`, because it never shows GAS_MODE
// in place of a setting that it could not read.
import { RpcUnavailableError } from '../../chain';
import { USD_SYMBOL, type ChainConfig, type PriceSymbol } from '../../config';
import { formatDecimal, NATIVE_DECIMALS, type Decimal } from '../../fee';
import { json } from '../../http';
import type { SenderStats } from '../../sender';
import { chainIdentity, nativeSymbol } from '../chain-info';
import {
  CRITICAL_RELAYS_LEFT,
  FALLBACK_RELAY_GAS,
  LOW_RELAYS_LEFT,
  MAX_PRICE_DEVIATION_BPS,
  MIN_SWAP_USD,
  SWAP_QUOTE_SECONDS,
  SWAP_SLIPPAGE_BPS,
  type AdminContext,
  type AdminHandler,
  type ChainControlView,
  type ChainOverview,
  type ChainOverviewOk,
  type FundsLevel,
  type GasStatus,
  type OverviewResponse,
  type SwapAvailability,
  type TokenBalance
} from '../contract';
import { readChainFunds, type ChainFunds, type TokenFactsCache } from '../overview-read';
import { hasUniswap } from '../uniswap';
import { controlView } from './control';
import { readGasModeView } from './gas-mode';

const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/;
const MAX_RELAYS_LEFT = BigInt(Number.MAX_SAFE_INTEGER);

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

/** The cost of one relay, in wei: the history's mean cost, else FALLBACK_RELAY_GAS at the expected gas price. */
function relayCostOf(stats: SenderStats, funds: ChainFunds): { wei: bigint; source: 'history' | 'estimate' } | null {
  const recent = stats.recentRelayCostWei;
  if (recent !== null) {
    if (!DECIMAL_INTEGER.test(recent)) throw new Error('The Sender gave a relay cost that is not a decimal integer.');
    return { wei: BigInt(recent), source: 'history' };
  }
  if (funds.fees === null) return null;
  // The expected price, not the `maxFeePerGas` ceiling: a relay pays the base fee plus the priority fee.
  return { wei: FALLBACK_RELAY_GAS * (funds.fees.baseFee + funds.fees.priorityFee), source: 'estimate' };
}

function levelOf(relaysLeft: number): FundsLevel {
  switch (true) {
    case relaysLeft < CRITICAL_RELAYS_LEFT:
      return 'critical';
    case relaysLeft < LOW_RELAYS_LEFT:
      return 'low';
    default:
      return 'ok';
  }
}

/** The level when no relay count is known: an empty balance cannot pay any relay. */
function balanceLevelOf(funds: ChainFunds): FundsLevel {
  return funds.nativeBalance === 0n ? 'critical' : 'ok';
}

function gasOf(stats: SenderStats, funds: ChainFunds): GasStatus {
  const cost = relayCostOf(stats, funds);
  if (cost === null) return { level: balanceLevelOf(funds), relaysLeft: null, costPerRelayWei: null, costSource: null };
  const costPerRelayWei = cost.wei.toString();
  // A cost of 0 gives no relay count: the division has no result.
  if (cost.wei === 0n) {
    return { level: balanceLevelOf(funds), relaysLeft: null, costPerRelayWei, costSource: cost.source };
  }
  const quotient = funds.nativeBalance / cost.wei;
  const relaysLeft = Number(quotient > MAX_RELAYS_LEFT ? MAX_RELAYS_LEFT : quotient);
  return { level: levelOf(relaysLeft), relaysLeft, costPerRelayWei, costSource: cost.source };
}

function tokensOf(funds: ChainFunds, swap: SwapAvailability): TokenBalance[] {
  return funds.tokens.map(({ token, priceSymbol, symbol, decimals, balance }) => {
    // A stable token counts as 1 USD, so MIN_SWAP_USD whole tokens are worth MIN_SWAP_USD.
    const stable = priceSymbol === USD_SYMBOL;
    const swappable = stable && swap.available && balance >= MIN_SWAP_USD * 10n ** BigInt(decimals);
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
): Promise<Omit<ChainOverviewOk, 'control'>> {
  const statsOf = async (): Promise<SenderStats> => context.senders(chain.chainId).stats();
  const [funds, stats] = await Promise.all([readChainFunds(context.rpc, chain, context.relayer, cache), statsOf()]);
  const swap = swapOf(chain);
  return {
    ...chainIdentity(chain.chainId),
    status: 'ok',
    native: {
      symbol: nativeSymbol(chain.chainId),
      decimals: NATIVE_DECIMALS,
      balance: funds.nativeBalance.toString(),
      priceUsd: priceUsdOf(chain, await prices)
    },
    tokens: tokensOf(funds, swap),
    gas: gasOf(stats, funds),
    stats,
    swap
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
): Promise<ChainOverview> {
  const control = controlOf(context, chain);
  let details: Omit<ChainOverviewOk, 'control'>;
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
function unavailableChain(chainId: number, error: unknown, control: ChainControlView | null): ChainOverview {
  const cause = error instanceof RpcUnavailableError ? error.message : 'Sender or decode failure';
  console.warn(`The overview could not read chain ${chainId}: ${cause}`);
  return { ...chainIdentity(chainId), status: 'unavailable', control };
}

/** The overview handler over a token facts cache. The tests give each test its own cache. */
export function createOverview(cache: TokenFactsCache): AdminHandler {
  return async context => {
    const prices = nativePrices(context);
    // One Promise.all, so a failed gas mode read never waits unhandled while the chains read.
    const [gasMode, chains] = await Promise.all([
      readGasModeView(context),
      Promise.all(
        [...context.config.chains.values()]
          .sort((a, b) => a.chainId - b.chainId)
          .map(chain => chainOverviewOf(context, chain, prices, cache))
      )
    ]);
    const body: OverviewResponse = {
      operator: context.operator.email,
      auth: { provider: context.auth.provider },
      mode: gasMode.effective,
      gasMode,
      relayer: context.relayer,
      revision: context.env.DEPLOYMENT_REVISION ?? 'unknown',
      generatedAt: context.now(),
      limits: {
        minSwapUsd: Number(MIN_SWAP_USD),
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
