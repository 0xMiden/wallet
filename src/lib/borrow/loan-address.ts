/** The addresses of the loan keys of an account, and what the chains know about them. */
import type { Address } from 'viem';

import { initBridgeConfig } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { selectBorrowMarkets } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

import { type EthLock, readEthLocks } from './eth-return';
import { BorrowReadError } from './failures';
import { borrowClientFor, readLoanPositions } from './reads';
import { loansOf } from './repo';
import type { LoanPosition } from './types';

/** A search never goes further than this. A node with wrong answers must not keep the wallet busy for ever. */
export const MOST_LOANS = 200;

export interface LoanKeyAddress {
  loanIndex: number;
  address: Address;
}

/** What one market holds for a loan address. */
export interface LoanPlaceRead {
  market: BorrowMarketConfig;
  position: LoanPosition;
  lock: EthLock;
}

export interface LoanAddressRead extends LoanKeyAddress {
  places: LoanPlaceRead[];
  /** True when the address made a transaction on a chain, or holds something there. */
  used: boolean;
}

export const loanAddressOf = async (accountId: string, loanIndex: number): Promise<LoanKeyAddress> => ({
  loanIndex,
  address: await useWalletStore.getState().getBorrowLoanAddress(accountId, loanIndex)
});

const holds = ({ position, lock }: LoanPlaceRead) =>
  position.collateralWei > 0n ||
  position.debtUnits > 0n ||
  position.idleEthWei > 0n ||
  position.idleWethWei > 0n ||
  position.idleUsdcUnits > 0n ||
  lock.balance > 0n;

/** Reads `markets` for the addresses, with one multicall per chain. A part that cannot be read is an error. */
export async function readLoanAddresses(
  keys: readonly LoanKeyAddress[],
  markets: readonly BorrowMarketConfig[]
): Promise<LoanAddressRead[]> {
  const chainIds = [...new Set(markets.map(({ chainId }) => chainId))];
  const addresses = keys.map(({ address }) => address);
  const keyOf = (address: Address, market: BorrowMarketConfig) => `${address}:${market.id}`;
  const [positions, chains] = await Promise.all([
    readLoanPositions(
      addresses.flatMap(address => markets.map(market => ({ key: keyOf(address, market), market, address })))
    ),
    Promise.all(
      chainIds.map(async chainId => {
        const client = borrowClientFor(chainId);
        const [locks, counts] = await Promise.all([
          readEthLocks(chainId, addresses),
          // The first batch of an address also signs an EIP-7702 authorization, which adds to this count. So a loan that
          // was closed and holds nothing is still known here.
          Promise.all(addresses.map(address => client.getTransactionCount({ address })))
        ]);
        return { chainId, locks, counts };
      })
    )
  ]);
  return keys.map((key, index) => {
    const places = markets.map((market): LoanPlaceRead => {
      const position = positions.get(keyOf(key.address, market));
      const lock = chains.find(({ chainId }) => chainId === market.chainId)?.locks[index];
      if (position === undefined || lock === undefined) throw new BorrowReadError('a loan address');
      return { market, position, lock };
    });
    const acted = chains.some(({ counts }) => (counts[index] ?? 0) > 0);
    return { ...key, places, used: acted || places.some(holds) };
  });
}

/** The first index after all records of the account whose address no chain knows. */
export async function nextLoanAddress(accountId: string): Promise<LoanKeyAddress> {
  const markets = selectBorrowMarkets(await initBridgeConfig());
  const loans = await loansOf(accountId);
  const first = loans.reduce((next, { loanIndex }) => Math.max(next, loanIndex + 1), 0);
  for (let loanIndex = first; loanIndex < first + MOST_LOANS; loanIndex += 1) {
    const key = await loanAddressOf(accountId, loanIndex);
    const [read] = await readLoanAddresses([key], markets);
    if (read !== undefined && !read.used) return key;
  }
  throw new BorrowReadError('a free loan address');
}
