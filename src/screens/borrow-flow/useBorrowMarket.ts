import { useMemo } from 'react';

import { base } from 'viem/chains';

import { useBorrowMarkets } from 'lib/borrow/hooks';
import type { BorrowMarketState } from 'lib/borrow/types';
import { useAccount } from 'lib/miden/front';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectOpenBorrowMarkets } from 'lib/remote-config/values';

import { useBorrowDraft, useBorrowDraftStore } from './draft';

/** A market as the picker shows it. */
export interface MarketOption {
  market: BorrowMarketConfig;
  /** Undefined while its live values are not read. */
  state: BorrowMarketState | undefined;
}

/** The markets that take a new loan now, Base first and then in the order of the document. */
export function useOpenMarkets(): readonly BorrowMarketConfig[] {
  const snapshot = useBridgeConfigSnapshot({ load: false });
  return useMemo(() => {
    const open = selectOpenBorrowMarkets(snapshot);
    return [...open.filter(market => market.chainId === base.id), ...open.filter(market => market.chainId !== base.id)];
  }, [snapshot]);
}

/** Aave lends in this market now. */
export const marketLends = (state: BorrowMarketState | undefined): boolean =>
  state !== undefined && state.takesLoans && state.availableUsdc > 0n;

export interface BorrowMarketChoice {
  options: MarketOption[];
  /** The market of the new loan: the choice of the user, else the first one that lends. */
  selected: MarketOption | undefined;
  select: (marketId: string) => void;
  /** The first read still runs, so no value is known yet. */
  isLoading: boolean;
  /** The newest read failed, so the values that are here are old. */
  stale: boolean;
  refetch: () => void;
}

export function useBorrowMarket(): BorrowMarketChoice {
  const markets = useOpenMarkets();
  const { states, isLoading, error, refetch } = useBorrowMarkets();
  const { publicKey } = useAccount();
  const { marketId } = useBorrowDraft(publicKey);
  const write = useBorrowDraftStore(store => store.write);
  const options = markets.map(market => ({ market, state: states.find(state => state.market.id === market.id) }));
  const selected =
    options.find(option => option.market.id === marketId) ??
    options.find(option => marketLends(option.state)) ??
    options[0];
  return {
    options,
    selected,
    select: id => write(publicKey, { marketId: id }),
    isLoading,
    stale: Boolean(error) && selected?.state !== undefined,
    refetch
  };
}
