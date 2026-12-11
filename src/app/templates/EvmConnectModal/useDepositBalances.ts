import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react';

import PQueue from 'p-queue';

import type { EpochDepositToken } from 'lib/remote-config/values';
import { CIRCLE_USDC_DECIMALS, type UsdcxSourceChain } from 'lib/usdcx/constant';

import {
  type BridgeBalance,
  type CircleBalanceIdentity,
  circleBalanceIdentity,
  commitStampedBalance,
  commitStampedBalanceMap,
  EMPTY_BALANCE,
  type EpochBalancesIdentity,
  epochBalancesIdentity,
  type Erc20BalanceIdentity,
  erc20BalanceIdentity,
  ERC20_BALANCE_READS,
  type EthBalanceIdentity,
  ethBalanceIdentity,
  formatBalance,
  HELD_BALANCE_REREAD_MS,
  sameCircleBalanceIdentity,
  sameEpochBalancesIdentity,
  sameErc20BalanceIdentity,
  sameEthBalanceIdentity,
  type StampedBalance,
  type StampedBalanceMap,
  visibleStampedBalance,
  visibleStampedBalanceMap
} from './deposit-balance-stamps';
import { errorMessage } from './deposit-errors';
import {
  createBalanceEvidence,
  readCircleUsdcBalance,
  readEpochUsdcBalance,
  readErc20Balance,
  readEthBalance
} from './deposit-rpc';
import { NATIVE_TOKEN_ADDRESS } from './deposit-screen-helpers';
import type { DepositToken, OfferedErc20 } from './deposit-token';

interface DepositBalancesInput {
  relay: boolean;
  evmAddress: string;
  epochTokens: EpochDepositToken[];
  epochTokensKey: string;
  usdcxSource: UsdcxSourceChain | undefined;
  usdcxAvailable: boolean;
  usdcxPending: boolean;
  agglayerChainId: number | undefined;
  agglayerPending: boolean;
  offeredErc20s: OfferedErc20[];
  fastKey: string | null;
  token: DepositToken;
}

/**
 * The balances of the source wallet on the source chain: every Epoch token, Circle's USDC, native ETH and each offered
 * ERC-20. A relay source reads none of them (its funds arrive after the review). Both screens run it.
 */
export function useDepositBalances({
  relay,
  evmAddress,
  epochTokens,
  epochTokensKey,
  usdcxSource,
  usdcxAvailable,
  usdcxPending,
  agglayerChainId,
  agglayerPending,
  offeredErc20s,
  fastKey,
  token
}: DepositBalancesInput) {
  const [epochBalanceSlot, setEpochBalanceSlot] = useState<StampedBalanceMap<EpochBalancesIdentity> | null>(null);
  const [circleBalanceSlot, setCircleBalanceSlot] = useState<StampedBalance<CircleBalanceIdentity> | null>(null);
  const [ethBalanceSlot, setEthBalanceSlot] = useState<StampedBalance<EthBalanceIdentity> | null>(null);
  const [erc20BalanceSlot, setErc20BalanceSlot] = useState<StampedBalanceMap<Erc20BalanceIdentity> | null>(null);
  const epochIdentity = epochBalancesIdentity(evmAddress, epochTokensKey);
  const epochBalances = visibleStampedBalanceMap(
    epochBalanceSlot,
    epochIdentity,
    setEpochBalanceSlot,
    sameEpochBalancesIdentity
  );
  const usdcBalance = fastKey === null ? EMPTY_BALANCE : (epochBalances[fastKey] ?? EMPTY_BALANCE);

  // The connected wallet's balance of each registered ERC-20, by its lowercase address, read together.
  // Keyed on the token set, not the array a config publish rebuilds.
  const offeredKey = offeredErc20s.map(({ contractAddress, decimals }) => `${contractAddress}:${decimals}`).join(',');
  // Visible only for the read that produced them. A new account, chain, token or availability is unread in this
  // render, before the effect that starts the next read, so Continue and Confirm cannot spend the previous balance.
  const circleIdentity = circleBalanceIdentity(
    evmAddress,
    usdcxSource?.chain.id,
    usdcxSource?.usdc,
    usdcxAvailable,
    usdcxPending
  );
  const ethIdentity = ethBalanceIdentity(evmAddress, agglayerChainId, agglayerPending);
  const erc20Identity = erc20BalanceIdentity(evmAddress, agglayerChainId, offeredKey);
  const circleUsdcBalance = visibleStampedBalance(
    circleBalanceSlot,
    circleIdentity,
    setCircleBalanceSlot,
    sameCircleBalanceIdentity
  );
  const ethBalance = visibleStampedBalance(ethBalanceSlot, ethIdentity, setEthBalanceSlot, sameEthBalanceIdentity);
  const erc20Balances = visibleStampedBalanceMap(
    erc20BalanceSlot,
    erc20Identity,
    setErc20BalanceSlot,
    sameErc20BalanceIdentity
  );
  const selectedBalance = (() => {
    if (fastKey !== null) return usdcBalance;
    if (typeof token !== 'string' && token.kind === 'erc20') {
      return erc20Balances[token.contractAddress] ?? EMPTY_BALANCE;
    }
    switch (token) {
      case 'ETH':
        return ethBalance;
      case 'CIRCLE_USDC':
      default:
        return circleUsdcBalance;
    }
  })();
  const balanceUnreadable = !selectedBalance.loading && selectedBalance.value === null;

  // Every Epoch token's balance on the source chain, each row settling on its own: the native coin is the account's own
  // balance, any other token its ERC-20 balance. Keyed on the chain and token set, not the array a config publish
  // rebuilds: two chains can list the same entry, native ETH at the zero address above all. A relay source reads none of
  // these balances here (its funds arrive after the review): this and the three reads below stay unread for it, and a
  // handler reads the balance when it signs.
  const epochTokensRef = useRef(epochTokens);
  epochTokensRef.current = epochTokens;
  useEffect(() => {
    const identity = epochBalancesIdentity(evmAddress, epochTokensKey);
    commitStampedBalanceMap(setEpochBalanceSlot, identity, () => ({}), sameEpochBalancesIdentity);
    const tokens = epochTokensRef.current;
    if (relay || tokens.length === 0) return;
    let cancelled = false;
    const settle = (key: string, balance: BridgeBalance) => {
      if (cancelled) return;
      commitStampedBalanceMap(
        setEpochBalanceSlot,
        identity,
        current => ({ ...current, [key]: balance }),
        sameEpochBalancesIdentity
      );
    };
    for (const { key, address, chainId, decimals } of tokens) {
      const native = address.toLowerCase() === NATIVE_TOKEN_ADDRESS;
      const evidence = createBalanceEvidence(native ? 'native' : 'fast_usdc');
      const read = native
        ? readEthBalance(evmAddress, chainId, evidence.observe)
        : readEpochUsdcBalance(evmAddress, address, chainId, evidence.observe);
      read
        .then(value => settle(key, { value, formatted: formatBalance(value, decimals), loading: false, error: null }))
        .catch(err =>
          settle(key, {
            value: null,
            formatted: '0',
            loading: false,
            error: errorMessage(err),
            errorId: 'raw_bridge_balance_failed',
            errorDiagnostics: evidence.snapshot()
          })
        );
    }
    return () => {
      cancelled = true;
    };
  }, [relay, evmAddress, epochTokensKey]);

  // Circle's USDC on the source chain, the token xReserve takes; the config's Fast USDC pair is not it.
  useEffect(() => {
    const identity = circleBalanceIdentity(
      evmAddress,
      usdcxSource?.chain.id,
      usdcxSource?.usdc,
      usdcxAvailable,
      usdcxPending
    );
    commitStampedBalance(setCircleBalanceSlot, identity, EMPTY_BALANCE, sameCircleBalanceIdentity);
    if (relay || usdcxPending) return;
    let cancelled = false;
    const evidence = createBalanceEvidence('circle_usdc');

    const circleRead =
      usdcxAvailable && usdcxSource
        ? readCircleUsdcBalance(evmAddress, usdcxSource, evidence.observe)
        : Promise.reject(new Error('The bridge config names no USDCx source.'));
    circleRead
      .then(value => {
        if (cancelled) return;
        commitStampedBalance(
          setCircleBalanceSlot,
          identity,
          { value, formatted: formatBalance(value, CIRCLE_USDC_DECIMALS), loading: false, error: null },
          sameCircleBalanceIdentity
        );
      })
      .catch(err => {
        if (cancelled) return;
        commitStampedBalance(
          setCircleBalanceSlot,
          identity,
          {
            value: null,
            formatted: '0',
            loading: false,
            error: errorMessage(err),
            errorId: 'raw_bridge_balance_failed',
            errorDiagnostics: evidence.snapshot()
          },
          sameCircleBalanceIdentity
        );
      });

    return () => {
      cancelled = true;
    };
  }, [relay, evmAddress, usdcxAvailable, usdcxPending, usdcxSource]);

  useEffect(() => {
    const identity = ethBalanceIdentity(evmAddress, agglayerChainId, agglayerPending);
    let cancelled = false;
    commitStampedBalance(setEthBalanceSlot, identity, EMPTY_BALANCE, sameEthBalanceIdentity);
    if (relay || agglayerPending) return;
    const evidence = createBalanceEvidence('native');

    const ethRead =
      agglayerChainId === undefined
        ? Promise.reject(new Error('The bridge config names no AggLayer chain.'))
        : readEthBalance(evmAddress, agglayerChainId, evidence.observe);
    ethRead
      .then(value => {
        if (cancelled) return;
        commitStampedBalance(
          setEthBalanceSlot,
          identity,
          { value, formatted: formatBalance(value, 18), loading: false, error: null },
          sameEthBalanceIdentity
        );
      })
      .catch(err => {
        if (cancelled) return;
        commitStampedBalance(
          setEthBalanceSlot,
          identity,
          {
            value: null,
            formatted: '0',
            loading: false,
            error: errorMessage(err),
            errorId: 'raw_bridge_balance_failed',
            errorDiagnostics: evidence.snapshot()
          },
          sameEthBalanceIdentity
        );
      });

    return () => {
      cancelled = true;
    };
  }, [relay, evmAddress, agglayerChainId, agglayerPending]);

  // Every registered ERC-20's balance on the AggLayer chain, each row settling on its own: one failed read marks only
  // its token, which the amount step then shows when that token is picked.
  // Keyed on the token set, not the array a config publish rebuilds, and read a few at a time so a long holdings list
  // cannot flood the chain's RPC.
  const offeredRef = useRef(offeredErc20s);
  offeredRef.current = offeredErc20s;
  useEffect(() => {
    const identity = erc20BalanceIdentity(evmAddress, agglayerChainId, offeredKey);
    const chainId = agglayerChainId;
    commitStampedBalanceMap(setErc20BalanceSlot, identity, () => ({}), sameErc20BalanceIdentity);
    const offered = offeredRef.current;
    if (relay || chainId === undefined || offered.length === 0) return;
    let cancelled = false;
    // Ends the reads in flight when the identity changes, so a stale answer never costs a request to settle.
    const abort = new AbortController();
    const settle = (address: string, balance: BridgeBalance) => {
      if (cancelled) return;
      commitStampedBalanceMap(
        setErc20BalanceSlot,
        identity,
        current => ({ ...current, [address]: balance }),
        sameErc20BalanceIdentity
      );
    };
    const reads = new PQueue({ concurrency: ERC20_BALANCE_READS });
    for (const { contractAddress, decimals } of offered) {
      const evidence = createBalanceEvidence('registered_erc20');
      void reads.add(() =>
        readErc20Balance(evmAddress, contractAddress, chainId, evidence.observe, abort.signal)
          .then(value =>
            settle(contractAddress, { value, formatted: formatBalance(value, decimals), loading: false, error: null })
          )
          .catch(err =>
            settle(contractAddress, {
              value: null,
              formatted: '0',
              loading: false,
              error: errorMessage(err),
              errorDiagnostics: evidence.snapshot()
            })
          )
      );
    }
    return () => {
      cancelled = true;
      reads.clear();
      abort.abort();
    };
  }, [relay, evmAddress, agglayerChainId, offeredKey]);

  return {
    epochBalances,
    usdcBalance,
    circleUsdcBalance,
    ethBalance,
    erc20Balances,
    selectedBalance,
    balanceUnreadable,
    setCircleBalanceSlot
  };
}

/**
 * Reads the Circle USDC balance again in place while it holds Confirm, so a user who adds USDC can go on. A failed read
 * keeps the balance that is on screen.
 */
export function useHeldCircleBalanceReread(
  usdcxBalanceHeld: boolean,
  evmAddress: string,
  usdcxAvailable: boolean,
  usdcxPending: boolean,
  usdcxSource: UsdcxSourceChain | undefined,
  setCircleBalanceSlot: Dispatch<SetStateAction<StampedBalance<CircleBalanceIdentity> | null>>
): void {
  useEffect(() => {
    if (!usdcxBalanceHeld || !usdcxSource) return;
    // Availability is part of the stamp. A change replaces the interval and drops any prior in-flight read.
    const identity = circleBalanceIdentity(
      evmAddress,
      usdcxSource.chain.id,
      usdcxSource.usdc,
      usdcxAvailable,
      usdcxPending
    );
    let cancelled = false;
    let reading = false;
    const id = setInterval(() => {
      if (reading) return;
      reading = true;
      readCircleUsdcBalance(evmAddress, usdcxSource)
        .then(value => {
          if (cancelled) return;
          commitStampedBalance(
            setCircleBalanceSlot,
            identity,
            { value, formatted: formatBalance(value, CIRCLE_USDC_DECIMALS), loading: false, error: null },
            sameCircleBalanceIdentity
          );
        })
        .catch(err => console.warn('[EvmBridgeDepositScreen] Circle USDC balance re-read failed', err))
        .finally(() => {
          reading = false;
        });
    }, HELD_BALANCE_REREAD_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // The setter keeps one identity for the life of the screen, so it never runs this effect again.
  }, [usdcxBalanceHeld, evmAddress, usdcxAvailable, usdcxPending, usdcxSource, setCircleBalanceSlot]);
}
