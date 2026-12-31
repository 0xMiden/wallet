import useSWR from 'swr';
import { type Address, getAddress, isAddress } from 'viem';

import { usePageActive } from 'app/layouts/page-active';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRelayChain } from 'lib/remote-config/values';

import { fetchRelayAccount } from './client';
import { assertRelayAccountMatches } from './guards';
import { isRelayAccountAddress } from './source';
import type { RelayAccount } from './types';

/** The time between two reads while the page is on screen. */
export const RELAY_ACCOUNT_REFRESH_MS = 10_000;

/** The Compact contract address; used only when an older sponsor-mode relay omits `sponsorsRecovery`. */
const THE_COMPACT_ADDRESS = '0x00000000000000171ede64904551eedf3c6c9788';

export interface RelayAccountTarget {
  /** Null or undefined while the page has no chain yet: then nothing is read. */
  chainId: number | null | undefined;
  /** The account's `relayEvmAddress`. Null or undefined: nothing is read. */
  address: Address | null | undefined;
  /** The tokens to read balances of (1 to 16); the zero address is the native coin. */
  tokens?: readonly Address[];
  /**
   * A name for the reads of one use, for example the id of a pending deposit. Reads with different scopes share no
   * answer: a new scope starts with no account, never with the last answer that another scope read for the address.
   */
  scope?: string;
  /** Milliseconds between background reads while active. Defaults to `RELAY_ACCOUNT_REFRESH_MS`; `0` disables polling. */
  refreshInterval?: number;
}

export interface RelayAccountState {
  /** The last answer that passed the guards. */
  account: RelayAccount | undefined;
  error: unknown;
  isLoading: boolean;
  /** Reads now. */
  refresh(): Promise<RelayAccount | undefined>;
}

/**
 * The relay state of a deposit address (`GET /v1/account`), for a page that shows the address and waits for funds.
 * It reads every 10 seconds while the page is on screen and the relay is on for the chain. Off screen the SWR key is
 * null (never `isPaused`, see `usePageActive`), so nothing is read. Each answer must pass `assertRelayAccountMatches`.
 */
export function useRelayAccount({
  chainId,
  address,
  tokens = [],
  scope = '',
  refreshInterval = RELAY_ACCOUNT_REFRESH_MS
}: RelayAccountTarget): RelayAccountState {
  const pageActive = usePageActive();
  const snapshot = useBridgeConfigSnapshot({ load: false });
  const chain = typeof chainId === 'number' ? selectRelayChain(snapshot, chainId) : null;
  const target = pageActive && chain !== null && address ? { chain, address } : null;
  const tokenKey = tokens.map(token => token.toLowerCase()).join(',');
  const { data, error, isLoading, mutate } = useSWR(
    target ? ['relay-account', target.chain.chainId, target.address.toLowerCase(), tokenKey, scope] : null,
    target ? () => readRelayAccount(target.chain, target.address, tokens) : null,
    { refreshInterval, revalidateOnFocus: false }
  );
  return { account: data, error, isLoading, refresh: () => mutate() };
}

/**
 * True when the relay confirms it pays the network fee for recovery calls of `sponsor` on `chainId`:
 * `sponsorsRecovery` is `true`, or (on an older `sponsor`-mode service that omits `sponsorsRecovery`)
 * `allowedTargets` is null or includes The Compact. False while loading, on error, when `sponsorsRecovery` is
 * `false`, when `sponsor` is not a relay deposit address of this wallet, or when the relay does not serve the chain.
 */
export function useRelayRecoverySponsored(sponsor: string | null, chainId: number): boolean {
  const address =
    sponsor !== null && isAddress(sponsor, { strict: false }) && isRelayAccountAddress(sponsor)
      ? getAddress(sponsor)
      : null;
  const { account } = useRelayAccount({
    chainId: address === null ? null : chainId,
    address,
    scope: 'recovery-sponsorship',
    refreshInterval: 0
  });
  if (account === undefined) return false;
  if (account.sponsorsRecovery !== undefined) return account.sponsorsRecovery;
  return (
    account.mode === 'sponsor' &&
    (account.allowedTargets === null ||
      account.allowedTargets.some(allowed => allowed.toLowerCase() === THE_COMPACT_ADDRESS))
  );
}

async function readRelayAccount(
  chain: RelayChainConfig,
  address: Address,
  tokens: readonly Address[]
): Promise<RelayAccount> {
  const account = await fetchRelayAccount({ chainId: chain.chainId, address, tokens });
  assertRelayAccountMatches(account, chain, address);
  return account;
}
