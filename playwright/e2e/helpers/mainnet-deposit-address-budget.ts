/**
 * The loss allowance of the mainnet deposit-address job. It is separate from the shared allowance of the swap, Epoch
 * and NEAR loops (`mainnet-loop-budget.ts`), and it is charged the same way: the realized loss of a leg is the USD
 * value of the portfolio before the leg less the value after it (`realizedMainnetLoopLoss`). Money that reaches the
 * Miden account is not a loss; fees, gas and value that leaves the samples are.
 */
import { relayFeeCapMicros, type DepositAddressRoute, type RelayMode } from './mainnet-deposit-address-plan';
import { realizedMainnetLoopLoss, type PortfolioSample } from './mainnet-loop-budget';

/** The highest allowance that a dispatch can give, in micro-USD. */
export const DEPOSIT_ADDRESS_LOSS_CAP = 2_000_000n;
/**
 * The scheduled allowance, in micro-USD: the three legs at their worst case on their cheapest chains (0.37 + 0.37 +
 * 0.60 = 1.34 USD) and a margin.
 */
export const DEPOSIT_ADDRESS_DEFAULT_ALLOWANCE = 1_500_000n;

/** The route fee that a leg can pay above the relay fee, micro-USD: Circle's forward fee, Epoch's quote. */
const ROUTE_FEE_ALLOWANCE: Readonly<Record<DepositAddressRoute, bigint>> = {
  usdcx: 300_000n,
  epoch: 300_000n,
  agglayer: 0n
};

/** The gas of the funding transfer from the job's EVM key, micro-USD: Ethereum, then every other chain. */
const FUNDING_GAS_ALLOWANCE = { l1: 100_000n, l2: 20_000n };

/** The allowance of this run from the configured value (decimal micro-USD), or an error. */
export function depositAddressAllowance(configured: string | undefined): bigint {
  const value = configured ?? DEPOSIT_ADDRESS_DEFAULT_ALLOWANCE.toString();
  if (!/^[1-9]\d{0,6}$/.test(value) || BigInt(value) > DEPOSIT_ADDRESS_LOSS_CAP) {
    throw new Error('Invalid deposit-address loss allowance');
  }
  return BigInt(value);
}

/**
 * The most that one leg can lose, micro-USD: the relay fee limit of its chain (in `deduct` mode only; the relay pays
 * in `sponsor` mode), the route fee and the funding gas.
 */
export function worstCaseLegLoss(route: DepositAddressRoute, chainId: number, mode: RelayMode): bigint {
  const relayFee = mode === 'deduct' ? relayFeeCapMicros(chainId) : 0n;
  const gas = chainId === 1 ? FUNDING_GAS_ALLOWANCE.l1 : FUNDING_GAS_ALLOWANCE.l2;
  return relayFee + ROUTE_FEE_ALLOWANCE[route] + gas;
}

/** True when a leg whose worst case is `worstCase` fits in `remaining`. */
export function admitsLeg(remaining: bigint, worstCase: bigint): boolean {
  return worstCase >= 0n && worstCase <= remaining;
}

/**
 * The allowance left after a leg with these samples: `remaining` less the realized loss. An error when the loss is
 * above `remaining`: the job then spends nothing more.
 */
export function chargeLeg(remaining: bigint, samples: readonly PortfolioSample[]): { loss: bigint; remaining: bigint } {
  const loss = realizedMainnetLoopLoss(samples);
  if (loss > remaining) throw new Error(`The deposit-address loss ${loss} is above the allowance left ${remaining}`);
  return { loss, remaining: remaining - loss };
}
