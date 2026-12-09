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
    if (pairExists(fromToken.faucetId, toToken.faucetId)) {
      return { offer: fromToken, request: toToken };
    }
  }

  if (toToken) {
    const partners = getPartners(toToken.faucetId);
    const offer =
      partners[0] ?? tokens.find(t => normalizedFaucetId(t.faucetId) !== normalizedFaucetId(toToken.faucetId));
    return offer ? { offer, request: toToken } : null;
  }

  if (fromToken) {
    const partners = getPartners(fromToken.faucetId);
    const request =
      partners[0] ?? tokens.find(t => normalizedFaucetId(t.faucetId) !== normalizedFaucetId(fromToken.faucetId));
    return request ? { offer: fromToken, request } : null;
  }

  return null;
}
