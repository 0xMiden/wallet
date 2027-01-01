import { useCallback, useMemo, useRef, useState } from 'react';

import type { TFunction } from 'i18next';

import { usePageActive } from 'app/layouts/page-active';
import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';
import { useDepositArrival } from 'lib/evm-relay/use-deposit-arrival';
import type { FeatureAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import type { EvmUsdc } from 'lib/remote-config/values';
import type { WalletAccount } from 'lib/shared/types';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';
import { BridgeRoute } from 'screens/send-flow/types';

import { RELAY_ROUTES_BY_COST } from './deposit-routes';
import { NATIVE_TOKEN_ADDRESS, pendingEstimateRoutesOf, sourceTokenDecimalsOf } from './deposit-screen-helpers';
import type { DepositToken, OfferedErc20 } from './deposit-token';
import { pricedFeesOf, type RelayArrivalPricing } from './relay-arrival-fee';
import type { RelayRoute } from './relay-deposit-record';
import { arrivalTargetOf, relayStepAsksEstimate, type RelayStep } from './relay-deposit-steps';
import { relayEstimateCallsOf } from './relay-fee-estimate';
import {
  relayBlockCauseOf,
  relayCheckPendingOf,
  relayBridgeAmountsOf,
  relayCountOf,
  relayFeeHooks,
  type RelayFeeTexts,
  relayGasModeOf,
  relayReserveCauseOf,
  relayReservesOf,
  relayReserveUnavailableOf
} from './relay-fee-reserve';
import { useCircleRelayEstimateCalls } from './useCircleRelayEstimateCalls';
import { useEpochLockConfig } from './useEpochLockConfig';
import { useRelayFeeReserve } from './useRelayFeeReserve';

interface RelayFeesInput {
  t: TFunction;
  relay: boolean;
  relaySource: RelaySource | undefined;
  relayServedChains: readonly number[] | undefined;
  relayGasMode: RelayGasMode | undefined;
  relayStep: RelayStep;
  midenAccount: WalletAccount;
  bridgeConfig: BridgeConfigSnapshot;
  route: BridgeRoute;
  token: DepositToken;
  amount: string;
  sourceChainId: number;
  slowAvailability: FeatureAvailability;
  fastAvailability: FeatureAvailability;
  circleOffered: boolean;
  fastKey: string | null;
  evmUsdc: EvmUsdc | null;
  usdcDecimals: number;
  erc20: OfferedErc20 | null;
  usdcxSource: UsdcxSourceChain | undefined;
  allocatorUrl: string | undefined;
  agglayerRecovery: AgglayerRecoveryConfig | undefined;
}

/**
 * The relay route, the pending deposit and the relay fees of the deposit (`relay-fee-reserve.ts`). Both screens run it:
 * the route handlers read the reserves and the fee hooks for every source, and they are empty out of `deduct` mode.
 */
export function useRelayFees({
  t,
  relay,
  relaySource,
  relayServedChains,
  relayGasMode,
  relayStep,
  midenAccount,
  bridgeConfig,
  route,
  token,
  amount,
  sourceChainId,
  slowAvailability,
  fastAvailability,
  circleOffered,
  fastKey,
  evmUsdc,
  usdcDecimals,
  erc20,
  usdcxSource,
  allocatorUrl,
  agglayerRecovery
}: RelayFeesInput) {
  // The deposit-address flow of a relay source (mock-up bread-deposit-R.html, its default state "Relay built"): amount,
  // review, the address that waits for the funds, then the bridge from that address with no further tap.
  const relayRoute = ((): RelayRoute => {
    switch (route) {
      case 'epoch':
        return 'epoch';
      case 'usdcx':
        return 'usdcx';
      case 'agglayer':
      case 'near-intents':
      default:
        return 'agglayer';
    }
  })();
  const [pendingDeposit, setPendingDeposit] = useState<PendingRelayDeposit | null>(null);
  // The exact relay fees of the pending deposit, which the start gets when the funds are at the address (`deduct` gas
  // mode, `relay-arrival-fee.ts`). They take the place of the reserve of the record, so the route bridges all of the
  // rest. The entry names its deposit: an entry of another deposit is not read.
  const [arrivalPricing, setArrivalPricing] = useState<RelayArrivalPricing | null>(null);
  // The balance at the address, read only while the address step is on screen (`GET /v1/account`), and not for a
  // deposit on a chain that the relay service does not serve. Before the address step nothing reads a balance of the
  // address: the flow that holds this screen read the served chains and the gas mode from the service
  // (`GET /v1/chains`), and in `sponsor` mode the amount step asks the account with no token, to learn if the relayer
  // can pay (`useRelayFeeReserve`).
  const relayArrival = useDepositArrival(arrivalTargetOf(relayStep, pendingDeposit, relayServedChains));
  // `deduct` gas mode: each relay pays the relayer a fee in the source token, out of the typed amount
  // (`relay-fee-reserve.ts`). The review keeps a reserve for each relay of the route: the relay estimate of the route
  // with a margin when the relay gives one, else the fee limit. The route bridges the rest. A pending deposit uses the
  // reserve of its record. In `sponsor` mode the reserve is 0.
  const gasMode = relayGasModeOf(relay, relayArrival.mode, relayGasMode);
  // Circle's USDC takes Circle xReserve, and Epoch where an Epoch token names the same contract; every other token takes
  // Agglayer and Epoch.
  const routeAvailable = (candidate: RelayRoute): boolean => {
    switch (candidate) {
      case 'agglayer':
        return token !== 'CIRCLE_USDC' && slowAvailability.state === 'available';
      case 'epoch':
        return fastAvailability.state === 'available';
      case 'usdcx':
        return token === 'CIRCLE_USDC' && circleOffered;
    }
  };
  const availableRelayRoutes = RELAY_ROUTES_BY_COST.filter(routeAvailable);
  const pageActive = usePageActive();
  // The deposited token's address on the source chain, which prices it and pays the relay fee.
  const sourceTokenAddress = (() => {
    if (fastKey !== null) return evmUsdc?.address;
    if (typeof token !== 'string' && token.kind === 'erc20') return token.contractAddress;
    switch (token) {
      case 'ETH':
        return NATIVE_TOKEN_ADDRESS;
      case 'CIRCLE_USDC':
        return usdcxSource?.usdc;
      default:
        return undefined;
    }
  })();
  const feeTokenDecimals = sourceTokenDecimalsOf(fastKey, usdcDecimals, token, erc20);
  // The relay estimate of the selected route with a tiny amount (`relay-fee-estimate.ts`): it does not change with the
  // typed amount, so the hook asks for it one time for each chain, token and route, and only after the user typed an
  // amount. A route that is not selected keeps the fee limit until the user selects it.
  const estimateRoute = availableRelayRoutes.includes(relayRoute) ? relayRoute : undefined;
  const typedScope = `${sourceChainId}:${sourceTokenAddress ?? ''}`;
  const positiveAmount = Number(amount) > 0;
  // True from the first amount above zero. It stays true when the user clears the field, so the estimate that was
  // read stays on screen while the user types another amount, and resets synchronously when returning from
  // `'processing'` to `'amount'` (`handleDepositAgain`) or when the chain/token changes with an empty amount.
  const [typingState, setTypingState] = useState<{
    typed: boolean;
    resetKey: number;
    scope: string;
    lastStep: RelayStep;
  }>({
    typed: positiveAmount,
    resetKey: 0,
    scope: typedScope,
    lastStep: relayStep
  });
  const directDepositAgain = typingState.lastStep === 'processing' && relayStep === 'amount';
  const scopeChangedEmpty = typingState.scope !== typedScope && !positiveAmount;
  const resetTyping = directDepositAgain || (scopeChangedEmpty && typingState.typed);
  const amountTyped = resetTyping ? positiveAmount : typingState.typed || positiveAmount;
  const estimateResetKey = directDepositAgain || resetTyping ? typingState.resetKey + 1 : typingState.resetKey;
  if (
    amountTyped !== typingState.typed ||
    estimateResetKey !== typingState.resetKey ||
    typedScope !== typingState.scope ||
    relayStep !== typingState.lastStep
  ) {
    setTypingState({
      typed: amountTyped,
      resetKey: estimateResetKey,
      scope: typedScope,
      lastStep: relayStep
    });
  }
  const relayExecutor = bridgeConfig.config?.relay?.executor?.toLowerCase() ?? '';
  const usdcxRouteScope =
    usdcxSource == null
      ? ''
      : usdcxSource.route === 'xreserve'
        ? `xreserve:${usdcxSource.xReserve.toLowerCase()}`
        : `cctp-executor:${usdcxSource.tokenMessengerWithFees.toLowerCase()}:${usdcxSource.target.domain}:${usdcxSource.target.xReserve.toLowerCase()}`;
  const usdcxExtraScope = `${relayExecutor}:${midenAccount.publicKey}:${usdcxRouteScope}`;
  const agglayerExtraScope =
    agglayerRecovery == null ? '' : `${agglayerRecovery.contractAddress.toLowerCase()}:${agglayerRecovery.rollupId}`;
  const usdcxScopeKey =
    relaySource?.address !== undefined && sourceTokenAddress !== undefined && relayExecutor !== ''
      ? `${estimateResetKey}:${relaySource.address.toLowerCase()}:${sourceChainId}:${sourceTokenAddress.toLowerCase()}:${feeTokenDecimals}:${usdcxExtraScope}`
      : null;
  const usdcxScopeKeyRef = useRef(usdcxScopeKey);
  usdcxScopeKeyRef.current = usdcxScopeKey;

  const [settledUsdcxScopes, setSettledUsdcxScopes] = useState<ReadonlySet<string>>(() => new Set());
  const [blockedUsdcxScopes, setBlockedUsdcxScopes] = useState<ReadonlySet<string>>(() => new Set());
  const [circleRetryByScope, setCircleRetryByScope] = useState<Readonly<Record<string, number>>>({});
  if (resetTyping) {
    if (settledUsdcxScopes.size > 0) setSettledUsdcxScopes(new Set());
    if (blockedUsdcxScopes.size > 0) setBlockedUsdcxScopes(new Set());
    if (Object.keys(circleRetryByScope).length > 0) setCircleRetryByScope({});
  }
  const usdcxSettled = usdcxScopeKey !== null && settledUsdcxScopes.has(usdcxScopeKey);
  const circleRefreshKey = usdcxScopeKey === null ? 0 : (circleRetryByScope[usdcxScopeKey] ?? 0);
  const circleRetryOnError = circleRefreshKey > 0 || (usdcxScopeKey !== null && blockedUsdcxScopes.has(usdcxScopeKey));

  const estimateActive = pageActive && relayStepAsksEstimate(relayStep);
  // The Epoch estimate calls need the lock settings of the allocator: one read, only in `deduct` mode for Epoch.
  const epochLock = useEpochLockConfig(
    allocatorUrl,
    sourceChainId,
    gasMode === 'deduct' &&
      relayRoute === 'epoch' &&
      ((estimateActive && amountTyped && availableRelayRoutes.includes('epoch')) || relayStep === 'address')
  );
  const circleEstimate = useCircleRelayEstimateCalls(
    usdcxSource,
    bridgeConfig.config?.relay?.executor,
    midenAccount.publicKey,
    estimateActive && amountTyped && gasMode === 'deduct' && estimateRoute === 'usdcx' && !usdcxSettled,
    estimateResetKey,
    circleRefreshKey,
    circleRetryOnError
  );
  const relayEstimateCalls = useMemo(
    () =>
      relayEstimateCallsOf({
        gasMode,
        routes: estimateRoute === undefined ? [] : [estimateRoute],
        token: sourceTokenAddress,
        midenAccountId: midenAccount.publicKey,
        agglayer: agglayerRecovery,
        usdcxSource,
        executorEstimateCalls: circleEstimate.calls,
        epochLock: epochLock.config
      }),
    [
      agglayerRecovery,
      estimateRoute,
      circleEstimate.calls,
      epochLock.config,
      gasMode,
      midenAccount.publicKey,
      sourceTokenAddress,
      usdcxSource
    ]
  );
  const selectedPendingRoutes = pendingEstimateRoutesOf(circleEstimate.pending, epochLock.pendingRoutes).filter(
    candidate => candidate === estimateRoute
  );
  const pendingRoutes =
    estimateActive &&
    !amountTyped &&
    gasMode === 'deduct' &&
    estimateRoute !== undefined &&
    !selectedPendingRoutes.includes(estimateRoute)
      ? [...selectedPendingRoutes, estimateRoute]
      : selectedPendingRoutes;
  const handleEstimateRetry = useCallback((retriedRoute: RelayRoute) => {
    if (retriedRoute !== 'usdcx') return;
    const activeScope = usdcxScopeKeyRef.current;
    if (activeScope === null) return;
    setCircleRetryByScope(current => ({ ...current, [activeScope]: (current[activeScope] ?? 0) + 1 }));
  }, []);
  const routeScopes = useMemo(
    () => ({ usdcx: usdcxExtraScope, agglayer: agglayerExtraScope }),
    [agglayerExtraScope, usdcxExtraScope]
  );
  const feeReserve = useRelayFeeReserve({
    gasMode,
    chainId: sourceChainId,
    token: sourceTokenAddress,
    decimals: feeTokenDecimals,
    source: relaySource?.address,
    active: estimateActive,
    amountTyped,
    resetKey: estimateResetKey,
    selectedRoute: estimateRoute,
    routeScopes,
    onRetry: handleEstimateRetry,
    estimateCalls: relayEstimateCalls,
    // Only the selected route waits for an estimate.
    pendingRoutes
  });
  if (usdcxScopeKey !== null && !resetTyping) {
    if (feeReserve.circleEstimate !== undefined) {
      if (!settledUsdcxScopes.has(usdcxScopeKey)) {
        setSettledUsdcxScopes(current => {
          const next = new Set(current);
          next.add(usdcxScopeKey);
          return next;
        });
      }
      if (blockedUsdcxScopes.has(usdcxScopeKey)) {
        setBlockedUsdcxScopes(current => {
          const next = new Set(current);
          next.delete(usdcxScopeKey);
          return next;
        });
      }
    } else if (
      estimateRoute === 'usdcx' &&
      feeReserve.status === 'unavailable' &&
      !blockedUsdcxScopes.has(usdcxScopeKey)
    ) {
      setBlockedUsdcxScopes(current => {
        const next = new Set(current);
        next.add(usdcxScopeKey);
        return next;
      });
    }
  }
  const arrivalFees = pricedFeesOf(pendingDeposit, arrivalPricing);
  const arrivalCircleBurn = arrivalFees?.circleBurn;
  const relayReserves = useMemo(
    () => relayReservesOf(feeReserve, sourceTokenAddress, pendingDeposit, arrivalFees),
    [arrivalFees, feeReserve, sourceTokenAddress, pendingDeposit]
  );
  const relayReserveUnavailable = relayReserveUnavailableOf(feeReserve, pendingDeposit);
  const relayReserveCause = relayReserveCauseOf(feeReserve, pendingDeposit);
  // The estimate (`deduct` mode) or the account read (`sponsor` mode) shows that the relay cannot run a deposit now:
  // the amount step says why and offers no address.
  const relayBlockCause = relayBlockCauseOf(feeReserve, pendingDeposit);
  // `sponsor` mode: the first check of the relayer is in flight, so the amount step does not go to the review yet.
  const relayCheckPending = relayCheckPendingOf(feeReserve, pendingDeposit);
  // What each route bridges: the typed amount less its reserve (the typed text itself in `sponsor` mode).
  const bridgeAmounts = relayBridgeAmountsOf(amount, feeTokenDecimals, relayReserves);
  const relayFeeTexts = useMemo<RelayFeeTexts>(
    () => ({
      'above-reserve': t('depositFlowRelayFeeAboveReserve'),
      'price-unavailable': t('depositFlowRelayFeeUnavailable'),
      'token-not-accepted': t('depositFlowRelayFeeTokenNotAccepted')
    }),
    [t]
  );
  // The fee hook of the relay sends of a route (`relayFeeHooks`): nothing in `sponsor` mode. With the exact fees of the
  // pending deposit, the send of their route pays the prepared fee.
  const relayFeeHooksOf = useCallback(
    (source: RelaySource, feeRoute: RelayRoute, chainId: number) =>
      relayFeeHooks({
        gasMode,
        source,
        chainId,
        feeToken: { address: sourceTokenAddress, decimals: feeTokenDecimals },
        reserveUnits: relayReserves[feeRoute],
        relays: relayCountOf(feeRoute, sourceTokenAddress),
        texts: relayFeeTexts,
        prepared: arrivalFees?.route === feeRoute ? arrivalFees.fee : undefined
      }),
    [arrivalFees, feeTokenDecimals, gasMode, relayFeeTexts, relayReserves, sourceTokenAddress]
  );

  return {
    relayRoute,
    pendingDeposit,
    setPendingDeposit,
    arrivalPricing,
    setArrivalPricing,
    relayArrival,
    gasMode,
    availableRelayRoutes,
    sourceTokenAddress,
    feeTokenDecimals,
    epochLock,
    feeReserve,
    arrivalCircleBurn,
    relayReserves,
    relayReserveUnavailable,
    relayReserveCause,
    relayBlockCause,
    relayCheckPending,
    bridgeAmounts,
    relayFeeTexts,
    relayFeeHooksOf
  };
}
