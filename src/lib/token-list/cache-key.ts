// A leaf, so the wallet reset can keep the cached list without bundling the token-list runtime and its snapshot.
/** `token_list_cache_v2:<network>`, holding `{ fetchedAt, body }` with the document as fetched. */
export function tokenListCacheKey(network: string): string {
  return `token_list_cache_v2:${network}`;
}
