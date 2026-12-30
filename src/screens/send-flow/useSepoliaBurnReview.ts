import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { v4 as uuid } from 'uuid';
import { isAddress } from 'viem';

import { deriveBridgeRoutes } from 'lib/bridge/catalog';
import { assertReviewedBridge } from 'lib/bridge/core/review';
import type { BridgeOperationInput } from 'lib/bridge/operation';
import { quoteBridgeTransfer } from 'lib/bridge/wallet-transport';
import { readBalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { hasSepoliaFunds, sepoliaFundingStatus } from 'lib/usdcx/funding';
import { isCurrentUsdcxFeeBudget } from 'lib/usdcx/sponsorship';
import { isSepoliaRoute, UsdcxBurnError } from 'lib/usdcx/withdrawal';
import { createLocationState } from 'lib/woozie';

interface BurnReviewInput {
  enabled: boolean;
  midenAccount: string;
  evmAddress: string;
  faucetId: string;
  amount: string;
  units?: bigint;
  budget?: IUsdcxNetworkFeeBudget;
  search: string;
}

/** A review belongs only to this visit and these terms. No signed intent is reconstructed from a URL or draft. */
export function useSepoliaBurnReview({
  enabled,
  midenAccount,
  evmAddress,
  faucetId,
  amount,
  units,
  budget,
  search
}: BurnReviewInput) {
  const ready = useWalletStore(state => state.status === WalletStatus.Ready);
  const unlockId = useWalletStore(state => state.unlockId);
  const rpcUrl = getEffectiveRpcUrl();
  const snapshot = getBridgeConfigSnapshot();
  const [revision, retry] = useState(0);
  const balanceRows = useWalletStore(state => (enabled ? state.balances[midenAccount] : undefined));
  const funding = enabled && budget && units ? sepoliaFundingStatus(midenAccount, units, budget) : undefined;
  const funded = funding === 'funded';
  const snapshotCapturedAt =
    enabled && budget && units && (funding === 'funded' || funding === 'insufficient') && balanceRows
      ? readBalanceSnapshot(balanceRows, {
          accountId: midenAccount,
          network: getEffectiveNetworkName(),
          rpcUrl
        })?.capturedAt
      : undefined;
  const snapshotExpiresAt = snapshotCapturedAt !== undefined ? snapshotCapturedAt + 60_000 : undefined;
  const budgetFaucetId = budget?.faucetId;
  const budgetMaxAmount = budget?.maxAmount;
  const budgetScope = budget?.scope;
  const terms = useMemo(() => {
    if (
      !funded ||
      !ready ||
      budgetFaucetId === undefined ||
      budgetMaxAmount === undefined ||
      budgetScope === undefined ||
      !units ||
      !isAddress(evmAddress)
    )
      return;
    const route = deriveBridgeRoutes(snapshot).find(
      item =>
        isSepoliaRoute(item) && item.source.kind === 'miden' && sameWalletAccountId(item.source.faucetId, faucetId)
    );
    if (!route) return;
    return {
      context: {
        route,
        amount,
        accounts: { midenAccount, evmAddress },
        networkFeeBudget: { faucetId: budgetFaucetId, maxAmount: budgetMaxAmount, scope: budgetScope }
      },
      rpcUrl,
      search,
      revision,
      units,
      unlockId
    };
  }, [
    amount,
    budgetFaucetId,
    budgetMaxAmount,
    budgetScope,
    evmAddress,
    faucetId,
    funded,
    midenAccount,
    ready,
    revision,
    rpcUrl,
    search,
    snapshot,
    units,
    unlockId
  ]);
  const [answer, setAnswer] = useState<{
    terms: NonNullable<typeof terms>;
    operation?: BridgeOperationInput;
    refusal?: {
      key:
        | 'usdcxBelowMinimumBurn'
        | 'usdcxBurnMinimumUnavailable'
        | 'usdcxInvalidAmount'
        | 'usdcxInvalidDestination'
        | 'usdcxUnsupportedFaucet';
      values?: Record<string, string>;
    };
  }>();
  useEffect(() => {
    if (!terms) return;
    const controller = new AbortController();
    const { context } = terms;
    const request = { route: context.route, amount: context.amount, ...context.accounts };
    void quoteBridgeTransfer(request, controller.signal)
      .then(quote => {
        if (controller.signal.aborted) return;
        const review = { ...context, quote: quote ?? undefined };
        assertReviewedBridge(review, context, Date.now());
        setAnswer({ terms, operation: { operationId: uuid(), review } });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (
          error instanceof UsdcxBurnError &&
          (error.translationKey === 'usdcxBelowMinimumBurn' ||
            error.translationKey === 'usdcxBurnMinimumUnavailable' ||
            error.translationKey === 'usdcxInvalidAmount' ||
            error.translationKey === 'usdcxInvalidDestination' ||
            error.translationKey === 'usdcxUnsupportedFaucet')
        ) {
          setAnswer({ terms, refusal: { key: error.translationKey, values: error.values } });
        } else {
          setAnswer({ terms });
        }
      });
    return () => controller.abort();
  }, [terms]);

  const result = answer?.terms === terms ? answer : undefined;
  const validity = result?.operation?.review.quote?.validity;
  const deadline = validity?.kind === 'time' ? validity.expiresAt : undefined;
  const clockDeadline =
    deadline !== undefined && snapshotExpiresAt !== undefined
      ? Math.min(deadline, snapshotExpiresAt)
      : (deadline ?? snapshotExpiresAt);
  useQuoteClock(clockDeadline);
  const operation = deadline !== undefined && deadline > Date.now() ? result?.operation : undefined;
  const current = useRef<BridgeOperationInput>();
  useLayoutEffect(() => {
    current.current = operation;
    return () => {
      current.current = undefined;
    };
  }, [operation]);

  // The submit closure can outlive a render, a spending challenge or a wallet lock. Check the actual store and
  // location as well as the operation identity, including synchronously inside the spending transaction.
  const isCurrent = () => {
    if (!terms || !operation || current.current !== operation || deadline === undefined || deadline <= Date.now())
      return false;
    const state = useWalletStore.getState();
    const location = createLocationState();
    return (
      state.status === WalletStatus.Ready &&
      state.unlockId === terms.unlockId &&
      state.currentAccount?.publicKey === midenAccount &&
      location.pathname === '/send/review' &&
      location.search === terms.search &&
      getEffectiveNetworkName() === terms.context.route.recovery.network &&
      getEffectiveRpcUrl() === terms.rpcUrl &&
      isCurrentUsdcxFeeBudget(terms.context.networkFeeBudget) &&
      hasSepoliaFunds(midenAccount, terms.units, terms.context.networkFeeBudget)
    );
  };
  const assertSessionCurrent = () => {
    if (!isCurrent()) throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  };
  const readCurrent = async () => {
    assertSessionCurrent();
    const route = deriveBridgeRoutes(getBridgeConfigSnapshot()).find(item => item.id === terms?.context.route.id);
    if (!terms || !route) throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
    return { ...terms.context, route };
  };
  return {
    operation,
    checks: { readCurrent, assertSessionCurrent, now: Date.now },
    isCurrent,
    funding,
    refusal: result?.refusal,
    loading: !!terms && !result,
    unavailable: funded && ready && (!terms || (!!result && !operation)),
    invalidate: () => {
      if (current.current !== operation) return;
      current.current = undefined;
      if (terms) setAnswer({ terms });
    },
    retry: () => retry(previous => previous + 1)
  };
}
