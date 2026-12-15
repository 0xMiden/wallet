// The token that a Rebalance sells first. The attention list and the chain card both use this rule, so it is in lib:
// a feature must not import another feature.
import type { ChainOk, TokenBalance } from './api';
import { toBigInt } from './format';

/**
 * The largest swappable stablecoin of a chain. Null when the chain has no rebalance or no token can start one now.
 */
export function rebalanceToken(chain: ChainOk): TokenBalance | null {
  if (!chain.swap.available) return null;
  let best: TokenBalance | null = null;
  let bestBalance = 0n;
  for (const token of chain.tokens) {
    const balance = toBigInt(token.balance);
    if (!token.stable || !token.swappable || balance === null) continue;
    // Compare in whole units: every candidate is a USD stablecoin, so the largest balance is the most gas.
    if (best === null || balance * 10n ** BigInt(best.decimals) > bestBalance * 10n ** BigInt(token.decimals)) {
      best = token;
      bestBalance = balance;
    }
  }
  return best;
}
