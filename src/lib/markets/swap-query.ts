import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getSwapPartners, getSwapTokens, isSwapPair, type SwapPair, type SwapToken } from 'lib/miden/swap/tokens';

/**
 * Parses `/swap?to=<faucetId>&from=<faucetId>` safely against live swap tokens and solver pairs.
 * Returns null if no valid query override applies so the caller keeps default/current selection.
 */
export function resolveSwapQueryPair(
  search: string | undefined,
  tokens: readonly SwapToken[] = getSwapTokens(),
  getPartners: (faucetId: string) => SwapToken[] = getSwapPartners,
  pairExists: (a: string, b: string) => boolean = isSwapPair
): SwapPair | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawFrom = params.get('from')?.trim();
  const rawTo = params.get('to')?.trim();
  if (!rawFrom && !rawTo) return null;

  const findToken = (id: string | undefined): SwapToken | undefined => {
    if (!id) return undefined;
    const norm = normalizedFaucetId(id);
    return tokens.find(t => normalizedFaucetId(t.faucetId) === norm);
  };

  const fromToken = findToken(rawFrom);
  const toToken = findToken(rawTo);

  if (fromToken && toToken) {
    if (normalizedFaucetId(fromToken.faucetId) === normalizedFaucetId(toToken.faucetId)) return null;
    return pairExists(fromToken.faucetId, toToken.faucetId) ? { offer: fromToken, request: toToken } : null;
  }

  if (toToken) {
    const offer = getPartners(toToken.faucetId)[0];
    return offer ? { offer, request: toToken } : null;
  }

  if (fromToken) {
    const request = getPartners(fromToken.faucetId)[0];
    return request ? { offer: fromToken, request } : null;
  }

  return null;
}
