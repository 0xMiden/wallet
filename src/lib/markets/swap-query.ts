import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getSwapPartners, getSwapTokens, isSwapPair, type SwapPair, type SwapToken } from 'lib/miden/swap/tokens';

/**
 * Parses `/swap?to=<faucetId>&from=<faucetId>` safely against live swap tokens and solver pairs.
 * Returns null if no valid query override applies so the caller keeps default/current selection.
 */
export function resolveSwapQueryPair(
  search: string | undefined,
  tokens: readonly SwapToken[] = getSwapTokens()
): SwapPair | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const hasFrom = params.has('from');
  const hasTo = params.has('to');
  if (!hasFrom && !hasTo) return null;
  const rawFrom = hasFrom ? params.get('from')!.trim() : undefined;
  const rawTo = hasTo ? params.get('to')!.trim() : undefined;

  const findToken = (id: string | undefined): SwapToken | undefined => {
    if (!id) return undefined;
    const norm = normalizedFaucetId(id);
    return tokens.find(t => normalizedFaucetId(t.faucetId) === norm);
  };

  const fromToken = findToken(rawFrom);
  const toToken = findToken(rawTo);

  // An explicitly supplied side is an intent to select that token. Never turn an invalid
  // two-sided link (including a blank value) into a one-sided default pair.
  if ((hasFrom && !fromToken) || (hasTo && !toToken)) return null;

  if (fromToken && toToken) {
    if (normalizedFaucetId(fromToken.faucetId) === normalizedFaucetId(toToken.faucetId)) return null;
    return isSwapPair(fromToken.faucetId, toToken.faucetId) ? { offer: fromToken, request: toToken } : null;
  }

  if (toToken) {
    const offer = getSwapPartners(toToken.faucetId)[0];
    return offer ? { offer, request: toToken } : null;
  }

  if (fromToken) {
    const request = getSwapPartners(fromToken.faucetId)[0];
    return request ? { offer: fromToken, request } : null;
  }

  return null;
}
