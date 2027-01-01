import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk';
import { formatUnits, getAddress, isAddress } from 'viem';

import { NetworkModeBanner, NetworkNamedByShell } from 'components/NetworkModeBanner';
import { PageHeader } from 'components/PageHeader';
import { Spinner } from 'components/ui/Spinner';
import { evmPaymentLinks } from 'lib/evm/payment-links';
import {
  createPendingRelayDepositId,
  type PendingRelayDeposit,
  readPendingRelayDeposits,
  removePendingRelayDeposit,
  savePendingRelayDeposit
} from 'lib/evm-relay/pending-deposit';
import { createRelayRetrySeries, relayServiceErrorOf } from 'lib/evm-relay/retry';
import type { RelaySource } from 'lib/evm-relay/source';
import { hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { openWalletPayment } from 'lib/mobile/wallet-payments';
import { isExtension } from 'lib/platform';
import { readRecordedBridgeSourceRoute } from 'lib/telemetry/bridge-receive-failure';
import {
  classifyUiFailure,
  type BridgeDepositNoticeReason,
  type BridgeDepositNoticeRoute,
  type BridgeDepositNoticeStep,
  type BridgeDepositReserveCause,
  type UiEvidenceInput
} from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { USDCX_DECIMALS } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { quoteExecutorBurnForBudget } from 'lib/usdcx/executor';
import { type DepositAddressStatus, DepositAddressView } from 'screens/deposit-flow/DepositAddressView';
import { DepositAmountView } from 'screens/deposit-flow/DepositAmountView';
import { DepositQrSheet } from 'screens/deposit-flow/DepositQrSheet';
import { DepositReviewView } from 'screens/deposit-flow/DepositReviewView';
import { DepositTokenSheet } from 'screens/deposit-flow/DepositTokenSheet';
import { OPEN_WALLET_ACTION_ENABLED, OpenWalletSheet } from 'screens/deposit-flow/OpenWalletSheet';
import { DepositNotice } from 'screens/deposit-flow/parts';
import type { DepositFee, DepositLayout } from 'screens/deposit-flow/types';

import { errorMessage } from './deposit-errors';
import { depositSheetOf } from './deposit-handover';
import { arrivalKeyOf, mergeRouteOptions, routeUnavailableKey } from './deposit-routes';
import {
  arrivalBurnStale,
  lowerHexAddress,
  midenUsdcDecimalsOf,
  quoteFailedFor,
  relayFeeEstimateOf,
  relayFeeLimitLabelOf,
  sendReady,
  shownRelayEstimateOf
} from './deposit-screen-helpers';
import type { ConfirmResult, DepositError, EvmBridgeDepositScreenProps } from './deposit-screen-types';
import {
  amountValueText,
  amountValueUsd,
  epochReceiveOf,
  type EpochSendQuote,
  isEpochQuoteRefused,
  type RelayAmountsInput,
  relayReviewReceive,
  relayRouteRows,
  relayRouteView,
  unitsValue
} from './relay-amounts';
import {
  ARRIVAL_PRICING_MAX_ATTEMPTS,
  ARRIVAL_PRICING_MAX_REPRICES,
  ARRIVAL_PRICING_RETRY_MS,
  arrivalPricingDue,
  arrivalPricingStale,
  DepositFundsShortError,
  isFinalPricingError,
  pricedFeesOf,
  priceRelayArrival,
  reserveMissingForDeduct
} from './relay-arrival-fee';
import { arrivalTermsHold, reviewedReceiveUnits } from './relay-arrival-terms';
import {
  decodeRelayDepositForm,
  encodeRelayDepositForm,
  type PendingDepositStart,
  pendingRelayDepositOf,
  relayRouteOf,
  type RelayRoute,
  startPendingRelayDeposit,
  trackedRelayDeposit
} from './relay-deposit-record';
import {
  arrivalReceiveFloor,
  pendingChainServed,
  pendingDepositFee,
  pendingDepositReceived,
  relayArrivalEffects,
  type RelayStartPhase,
  startUnderWay,
  ZERO_AMOUNT
} from './relay-deposit-steps';
import { feeReserveFieldOf, relayBridgeUnitsOrNull } from './relay-fee-reserve';
import { relayTokenChoiceId, relayTokenChoices } from './relay-token-choices';
import { RelayDepositProgress } from './RelayDepositProgress';
import { useDepositCore, useDepositFormReport } from './useDepositCore';
import { useRelayRoutePreviews } from './useRelayRoutePreviews';

type RelayNoticeError = DepositError & { diagnostics?: UiEvidenceInput };

function bridgeDepositNotice(
  step: BridgeDepositNoticeStep,
  route: BridgeDepositNoticeRoute,
  reason: BridgeDepositNoticeReason
): UiEvidenceInput {
  return {
    kind: 'bridge_deposit_notice',
    bridgeDepositNoticeStep: step,
    bridgeDepositNoticeRoute: route,
    bridgeDepositNoticeReason: reason
  };
}

function bridgeDepositReserveUnavailableNotice(
  route: BridgeDepositNoticeRoute,
  cause: BridgeDepositReserveCause
): UiEvidenceInput {
  return {
    kind: 'bridge_deposit_reserve_unavailable',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: route,
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: cause
  };
}

/**
 * The deposit-address screen of a relay source: the amount, the review, the address that waits for the funds, then the
 * bridge from that address with no further tap (the `RelayStep` machine).
 */
export const AddressDepositScreen: React.FC<EvmBridgeDepositScreenProps> = props => {
  const {
    evmAddress,
    relaySource,
    relayServedChains,
    midenAccount,
    onClose,
    onExit = onClose,
    pendingDepositId,
    tokenSheet,
    onOtherToken,
    otherRoutes,
    onOtherRoute,
    onFormChange,
    initialForm
  } = props;
  const core = useDepositCore(props);
  const {
    t,
    goBack,
    cardStack,
    activeRoute,
    epochStatus,
    epochFlow,
    epochError,
    resetEpoch,
    confirming,
    setConfirmSettled,
    relay,
    relayStep,
    setRelayStep,
    setSlowStatus,
    setSlowError,
    bridgeTxId,
    setBridgeTxId,
    usdcxSubmissionPending,
    debouncedAmount,
    token,
    selectToken,
    tokenDrawerOpen,
    setTokenDrawerOpen,
    setRoute,
    setPickedChainId,
    bridgeConfig,
    sourceNetworks,
    sourceChainId,
    usdcxSource,
    usdcxExecutorRoute,
    amount,
    setAmount,
    nativeUsdFaucetId,
    agglayerRecovery,
    allocatorUrl,
    fastToken,
    sharedFastToken,
    tokenLabel,
    arrivingName,
    midenUsdc,
    handleAmountChange,
    handleTokenSelect,
    handleOpenTokenDrawer,
    handleRouteChange,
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
    epochSend,
    requote,
    quotedTokenIn,
    arrivalBurn,
    setArrivalBurn,
    usdcxQuoteFailedFor,
    usdcxQuotedFeeUnits,
    setupToken,
    typedUnits,
    depositPrice,
    capVerdict,
    capHold,
    capHoldError,
    fastReady,
    canConfirmRoute,
    bridgeNetwork,
    outputFaucetId,
    networkName,
    handleConfirm,
    gateEpochWithdrawal
  } = core;

  const layout: DepositLayout = isExtension() ? 'extension' : 'mobile';
  const sourceDecimals = setupToken.decimals;
  // The record keeps its route as an id; a record with an id that this screen does not know is not shown.
  const pendingRoute = relayRouteOf(pendingDeposit);
  const [relayStartError, setRelayStartError] = useState<RelayNoticeError | null>(null);
  const [startPhase, setStartPhase] = useState<RelayStartPhase>('idle');
  const [qrSheetOpen, setQrSheetOpen] = useState(false);
  const [walletSheetOpen, setWalletSheetOpen] = useState(false);
  const [slideResetKey, setSlideResetKey] = useState(0);
  // The pending deposits whose start this mounted screen runs. The start turn in storage guards every other page and
  // mount.
  const startedIds = useRef(new Set<string>());
  // True while a "Try again" of a failed deposit saves its new pending record (`handleRelayAgain`).
  const relayAgainRunning = useRef(false);
  // False after the screen is gone: a backoff series of the arrival pricing then stops before its next try.
  const screenMounted = useRef(true);
  useEffect(() => {
    screenMounted.current = true;
    return () => {
      screenMounted.current = false;
    };
  }, []);
  // The Epoch quote answer when the start asked for a new one: only a newer answer can start the deposit.
  const sendAtRequest = useRef<EpochSendQuote | null>(null);
  // The pending deposit whose start asked for that quote.
  const quoteRequestedFor = useRef<string | null>(null);
  // How many times each pending deposit was priced again because its exact fees were too old for the start.
  const repricings = useRef(new Map<string, number>());

  // The state setters and `confirming` that the shared core gives keep one identity for the life of the screen, so
  // they are in the lists below only for the lint rule: they never run a hook again.

  // `?pending=<id>`: open on the address step of that deposit with its form state. An unknown id opens the amount step.
  const selectTokenRef = useRef(selectToken);
  selectTokenRef.current = selectToken;
  const relayAccountKey = relaySource?.accountPublicKey;
  const relayAddress = relaySource?.address;
  useEffect(() => {
    if (relayAccountKey === undefined || relayAddress === undefined || pendingDepositId === undefined) return undefined;
    let cancelled = false;
    setRelayStep('restoring');
    readPendingRelayDeposits(relayAccountKey)
      .then(async deposits => {
        if (cancelled) return;
        const deposit = deposits.find(entry => entry.id === pendingDepositId);
        const form = deposit?.address === relayAddress ? decodeRelayDepositForm(deposit.form) : null;
        if (deposit === undefined || form === null) {
          setRelayStep('amount');
          return;
        }
        const tracked = await trackedRelayDeposit(deposit);
        if (cancelled) return;
        setPickedChainId(form.chainId);
        selectTokenRef.current(form.token);
        setRoute(form.route);
        setAmount(form.amount);
        setRelayStartError(null);
        setStartPhase('idle');
        setPendingDeposit(deposit);
        if (tracked === undefined) {
          setRelayStep('address');
          return;
        }
        setBridgeTxId(tracked.id);
        setRelayStep('processing');
      })
      .catch(err => {
        console.warn('[EvmBridgeDepositScreen] the pending deposit read failed', err);
        if (!cancelled) setRelayStep('amount');
      });
    return () => {
      cancelled = true;
    };
  }, [
    pendingDepositId,
    relayAccountKey,
    relayAddress,
    setAmount,
    setBridgeTxId,
    setPendingDeposit,
    setPickedChainId,
    setRelayStep,
    setRoute
  ]);

  // The relay serves the chain of the pending deposit: by the service list, and by the arrival read's answer.
  const pendingServed = pendingChainServed(pendingDeposit, relayServedChains, relayArrival.error);

  // What the address must hold: the amount that the user was asked to send (the typed amount).
  const neededUnits = pendingDeposit === null ? null : BigInt(pendingDeposit.amountBaseUnits);

  const routeNameOf = (value: RelayRoute): string => {
    switch (value) {
      case 'agglayer':
        return t('depositFlowRouteAgglayer');
      case 'epoch':
        return t('depositFlowRouteEpoch');
      case 'usdcx':
        return t('depositFlowRouteCircle');
    }
  };
  const arrivesInOf = (value: RelayRoute, chainId: number): string => t(arrivalKeyOf(value, chainId));

  // The typed amount is what the user sends (the mock-up's `fees()`): each route's fee comes out of it, and "You receive"
  // is the rest (`relay-amounts.ts`). Circle refused the display quote of this amount: its fee has no value to show.
  const usdcxQuoteFailed = quoteFailedFor(usdcxExecutorRoute, usdcxQuoteFailedFor, bridgeAmounts.usdcx);
  const relayAmountsInput: RelayAmountsInput = {
    typedUnits,
    typedText: amount.trim(),
    sourceDecimals,
    circleExecutor: usdcxExecutorRoute,
    circleFee: usdcxQuotedFeeUnits,
    circleQuoteFailed: usdcxQuoteFailed,
    epochQuoteFailed: epochFlow === 'evm-to-miden' && epochStatus === 'failed',
    epochQuoteRefused: epochFlow === 'evm-to-miden' && epochStatus === 'failed' && isEpochQuoteRefused(epochError),
    epochReceive: epochReceiveOf(relayRoute, fastReady, epochSend, midenUsdcDecimalsOf(midenUsdc)),
    loadingText: t('loading'),
    relayReserve: relayReserves,
    relayReserveUnavailable
  };
  const relayView = relayRouteView(relayRoute, relayAmountsInput);
  // The routes that are not chosen, priced for the list of routes only.
  const previews = useRelayRoutePreviews({
    active: relay && relayStep === 'amount',
    routes: availableRelayRoutes,
    selected: relayRoute,
    gasMode,
    relaySource,
    chainId: sourceChainId,
    tokenAddress: sourceTokenAddress,
    tokenDecimals: feeTokenDecimals,
    midenAccountId: midenAccount.publicKey,
    amount,
    agglayer: agglayerRecovery,
    usdcxSource,
    executor: bridgeConfig.config?.relay?.executor,
    allocatorUrl,
    epochToken: fastToken ?? sharedFastToken
  });
  const [relayRoutePicked, setRelayRoutePicked] = useState(initialForm?.route !== undefined);
  useEffect(() => {
    if (relayRoutePicked) setRelayRoutePicked(false);
  }, [relayRoutePicked]);
  const previewAmounts: RelayAmountsInput = {
    ...relayAmountsInput,
    epochReceive: previews.epochReceive,
    epochQuoteFailed: previews.epochFailed,
    epochQuoteRefused: previews.epochRefused,
    relayReserve: previews.reserves,
    relayReserveUnavailable: relayReserveUnavailable || previews.reserveUnavailable
  };
  // A route that was just picked keeps the numbers of its row until its own quote is in. The amount step only shows
  // them: Review waits for the quote (`relaySendUnits`).
  const pickedView = relayView.waiting ? relayRouteView(relayRoute, previewAmounts) : relayView;
  const amountView = pickedView.received === undefined ? relayView : pickedView;
  // What the user sends: the typed amount, once the route's numbers are known (Review waits until then).
  const relaySendUnits = relayView.sendUnits;
  const relaySent = unitsValue(relaySendUnits, sourceDecimals);
  // What arrives at the full relay fee reserve. The pending deposit records this amount.
  const relayReceived = relayView.received;
  // Two rows: the fee of the route, and the relay fee (`deduct` gas mode only; undefined in `sponsor` mode).
  const relayBridgeFee = relayView.bridgeFee;
  const relayGasFee = relayView.relayFee;
  const relayEstimate = shownRelayEstimateOf(relayRoute, feeReserve, relayReserves[relayRoute]);
  const relayFeeLabel = relayFeeLimitLabelOf(relayRoute, relayEstimate, t('depositFlowRelayFeeLimit'));
  const relayFeeEstimate = relayFeeEstimateOf(relayEstimate, feeTokenDecimals);
  // The estimate has its row from the start of the wait, so the total does not move down when it lands.
  const loadingCircleEstimate: DepositFee | undefined =
    relayRoute === 'usdcx' && usdcxExecutorRoute && gasMode === 'deduct'
      ? { kind: 'rate', text: t('loading') }
      : undefined;
  const amountRelayFeeEstimate =
    relayFeeEstimate ??
    (relayView.waiting
      ? (relayFeeEstimateOf(relayRoute === 'usdcx' ? previews.circleEstimate : undefined, feeTokenDecimals) ??
        loadingCircleEstimate)
      : undefined);
  // The amount step and the review show these values. The record and `canConfirm` do not use them.
  const shownReceive = relayReviewReceive(relayRoute, relayAmountsInput, relayEstimate);
  const displayedReceived =
    shownReceive.received ??
    (relayView.waiting
      ? (pickedView.received ??
        (initialForm?.chainId === sourceChainId &&
        initialForm.token === token &&
        initialForm.route === relayRoute &&
        initialForm.amount === amount
          ? initialForm.received
          : undefined))
      : undefined);
  const relayUsd = amountValueUsd(unitsValue(typedUnits, sourceDecimals), depositPrice.priceUsd);
  const shownReceivedUsd = amountValueUsd(shownReceive.received, depositPrice.priceUsd);
  // The typed amount is in the source token, so it takes the source token's decimals on every route.
  const relayInputDecimals = sourceDecimals;
  const relaySourceToken = { symbol: tokenLabel, logoFaucetId: outputFaucetId };
  const relayReceivedToken = { symbol: arrivingName, logoFaucetId: outputFaucetId };
  // The name of what a pending deposit arrives as. The pending deposit opens with its own token, chain and route, so
  // the name of that selection is its name, from the same source as its logo. The name that the record keeps is only
  // for the time before the selection is read: a record from an earlier build can name the EVM token there.
  const pendingArrivingName = arrivingName || (pendingDeposit?.outputSymbol ?? '');
  const relayNetwork = { id: bridgeNetwork?.id ?? '', name: networkName };
  // Each row receives what its route gives for the typed send amount, most first.
  const relayRouteOptions = relayRouteRows({
    routes: availableRelayRoutes,
    selected: relayRoute,
    chainId: sourceChainId,
    amounts: relayAmountsInput,
    otherAmounts: previewAmounts,
    nameOf: routeNameOf,
    arrivesInOf
  });
  // The relay routes and the routes of another flow (NEAR Intents) for this pair, in one list.
  const routeOptions = mergeRouteOptions(relayRouteOptions, otherRoutes);

  // A quote that failed on the amount step is said under the receipt: Epoch's, or Circle's fee quote of the executor
  // route.
  const relayQuoteError = ((): RelayNoticeError | null => {
    if (!relay || relayStep !== 'amount') return null;
    const notice = (text: string, reason: BridgeDepositNoticeReason): RelayNoticeError => ({
      text,
      id: 'raw_bridge_deposit_failed',
      diagnostics: bridgeDepositNotice('amount', relayRoute, reason)
    });
    // No quote fits the typed amount: the fee takes all of it. The receipt shows no number for it.
    if (relayView.noFit) return notice(t('depositFlowAmountBelowFee'), 'amount_below_fee');
    // The fee estimate shows that the relay cannot run a deposit now. The step says so before it shows an address.
    switch (relayBlockCause) {
      case 'relayer-unfunded':
        return notice(t('depositFlowRelayerUnfunded'), 'relayer_unfunded');
      case 'config-mismatch':
        return notice(t('depositFlowRelayMismatch'), 'config_mismatch');
      case undefined:
        break;
    }
    // `deduct` mode: the wallet has no price of the token, so it cannot reserve the relay fee.
    if (relayReserveUnavailable) {
      return {
        text: t('depositFlowRelayFeeUnavailable'),
        id: 'raw_bridge_deposit_failed',
        diagnostics: bridgeDepositReserveUnavailableNotice(relayRoute, relayReserveCause)
      };
    }
    switch (relayRoute) {
      case 'epoch': {
        if (epochFlow !== 'evm-to-miden' || !epochError) return null;
        const text = isEpochQuoteRefused(epochError)
          ? t(routeUnavailableKey(routeOptions), { route: routeNameOf(relayRoute) })
          : epochError;
        return notice(text, 'epoch_quote_failed');
      }
      case 'usdcx':
        return usdcxQuoteFailed
          ? { text: t('usdcxForwardQuoteUnavailable'), id: 'usdcxForwardQuoteUnavailable' }
          : null;
      case 'agglayer':
        return null;
    }
  })();
  useUserVisibleError(
    relayQuoteError === null ? null : relayQuoteError.id,
    'notice',
    undefined,
    relayQuoteError?.id === 'raw_bridge_deposit_failed' ? relayQuoteError.diagnostics : undefined
  );

  const relayChoices = useMemo(
    () => (relay ? relayTokenChoices(bridgeConfig, sourceNetworks, nativeUsdFaucetId ?? undefined) : []),
    [relay, bridgeConfig, sourceNetworks, nativeUsdFaucetId]
  );
  const relaySheetNetworks = sourceNetworks
    .filter(network => relayChoices.some(choice => choice.chainId === network.chainId))
    .map(network => ({ id: network.id, name: network.name }));
  const relaySheet = depositSheetOf(tokenSheet, relaySheetNetworks, relayChoices);
  const handleRelayTokenPick = useCallback(
    (id: string) => {
      if (confirming.current) return;
      const choice = relayChoices.find(candidate => candidate.option.id === id);
      if (choice === undefined) {
        // A row that the relay does not serve belongs to another flow.
        setTokenDrawerOpen(false);
        onOtherToken?.(id);
        return;
      }
      setPickedChainId(choice.chainId);
      handleTokenSelect(choice.token);
    },
    [confirming, handleTokenSelect, onOtherToken, relayChoices, setPickedChainId, setTokenDrawerOpen]
  );
  useDepositFormReport(onFormChange, sourceChainId, token, amount, relayStep);

  // Review needs the route's numbers for the typed amount: Epoch's quote, or Circle's fee on its executor route. In
  // `sponsor` mode it also waits for the first check that the relayer can pay the gas.
  const relayReviewReady = sendReady(canConfirmRoute, relaySendUnits) && !relayCheckPending;
  const handleRelayReview = useCallback(() => {
    if (!relayReviewReady) return;
    hapticMedium();
    setSlideResetKey(count => count + 1);
    setRelayStep('review');
  }, [relayReviewReady, setRelayStep]);

  // The slide on Review: the pending deposit is saved, then the address shows. The record keeps the typed amount as
  // what the user sends (`amount`), what the review said arrives (`outputAmount`) and, in `deduct` mode, the relay fee
  // reserve of the review (`feeReserveBaseUnits`).
  const handleRelaySlide = useCallback(async () => {
    const resetSlide = () => setSlideResetKey(count => count + 1);
    if (relaySource === undefined || relaySendUnits === null || relayReceived === undefined || !canConfirmRoute) {
      resetSlide();
      return;
    }
    if (sourceTokenAddress === undefined || !isAddress(sourceTokenAddress)) {
      resetSlide();
      return;
    }
    const output = amountValueText(relayReceived);
    const deposit = pendingRelayDepositOf({
      id: createPendingRelayDepositId(),
      accountPublicKey: relaySource.accountPublicKey,
      address: relaySource.address,
      chainId: sourceChainId,
      route: relayRoute,
      token: { address: lowerHexAddress(sourceTokenAddress), symbol: tokenLabel, decimals: sourceDecimals },
      amount: formatUnits(relaySendUnits, sourceDecimals),
      amountBaseUnits: relaySendUnits.toString(),
      ...feeReserveFieldOf(relayReserves[relayRoute]),
      outputAmount: output,
      outputSymbol: arrivingName,
      createdAt: Date.now(),
      form: encodeRelayDepositForm({
        token,
        chainId: sourceChainId,
        route: relayRoute,
        amount: formatUnits(relaySendUnits, sourceDecimals)
      })
    });
    // The record holds only what its parser takes, the route included.
    if (deposit === null) {
      console.error('[EvmBridgeDepositScreen] the pending deposit record cannot hold this deposit', relayRoute);
      resetSlide();
      return;
    }
    try {
      await savePendingRelayDeposit(deposit);
    } catch (err) {
      console.error('[EvmBridgeDepositScreen] the pending deposit save failed', err);
      resetSlide();
      return;
    }
    setRelayStartError(null);
    setArrivalBurn(null);
    setStartPhase('idle');
    setPendingDeposit(deposit);
    setRelayStep('address');
  }, [
    arrivingName,
    canConfirmRoute,
    relayReceived,
    relayReserves,
    relayRoute,
    relaySendUnits,
    relaySource,
    setArrivalBurn,
    setPendingDeposit,
    setRelayStep,
    sourceChainId,
    sourceDecimals,
    sourceTokenAddress,
    token,
    tokenLabel
  ]);

  // Back on the address step: Review again, and the pending deposit is removed (the mock-up's `back`). Not while the
  // bridge starts.
  const leaveAddressStep = useCallback(() => {
    if (startUnderWay(startPhase)) return;
    if (pendingDeposit !== null) {
      removePendingRelayDeposit(pendingDeposit.accountPublicKey, pendingDeposit.id).catch(err =>
        console.error('[EvmBridgeDepositScreen] the pending deposit removal failed', err)
      );
    }
    setPendingDeposit(null);
    setRelayStartError(null);
    setArrivalBurn(null);
    quoteRequestedFor.current = null;
    setStartPhase('idle');
    setSlideResetKey(count => count + 1);
    setRelayStep('review');
  }, [pendingDeposit, setArrivalBurn, setPendingDeposit, setRelayStep, startPhase]);

  // "Deposit X instead": Review again with what arrived as the typed amount. The typed amount is what the user sends on
  // every route, so what arrived is the new amount with no route-specific rule; the review quotes it again.
  const handleDepositReceived = useCallback(() => {
    if (relayArrival.state !== 'partial' || pendingDeposit === null) return;
    const next = formatUnits(relayArrival.balance, pendingDeposit.token.decimals);
    leaveAddressStep();
    setAmount(next);
  }, [leaveAddressStep, pendingDeposit, relayArrival, setAmount]);

  // The start of the bridge for a pending deposit, as one storage turn of that deposit (`startPendingRelayDeposit`), so
  // only one page or mount runs it. The record stays stored until the row exists: a page that ends before that leaves
  // the record. No row: the record is still there, the failure shows, and the deposit can start again.
  const startRelayDeposit = useCallback(
    async (deposit: PendingRelayDeposit) => {
      let startResult: PendingDepositStart;
      let result: ConfirmResult | undefined;
      let trackedId: string | undefined;
      try {
        startResult = await startPendingRelayDeposit(deposit.accountPublicKey, deposit.id, async pending => {
          const tracked = await trackedRelayDeposit(pending);
          if (tracked !== undefined) {
            trackedId = tracked.id;
            return false;
          }
          result = await handleConfirm();
          return result.kind === 'started';
        });
      } catch (err) {
        console.error('[EvmBridgeDepositScreen] the pending deposit start failed', err);
        startedIds.current.delete(deposit.id);
        setStartPhase('idle');
        setRelayStartError({
          text: errorMessage(err),
          id: 'raw_bridge_deposit_submit_failed',
          diagnostics: {
            kind: 'bridge_deposit_submit',
            bridgeDepositSubmitProducer: 'relay_start_catch',
            bridgeSourceRoute:
              relayRouteOf(deposit) === 'usdcx'
                ? (readRecordedBridgeSourceRoute(usdcxSource?.route) ?? 'unrecorded')
                : 'unrecorded',
            uiFailureKind: classifyUiFailure(err)
          }
        });
        return;
      }
      // Another page or mount started this deposit, or the user removed it: nothing starts here.
      if (startResult === 'gone') {
        onExit();
        return;
      }
      if (startResult === 'started' || trackedId !== undefined) {
        if (trackedId !== undefined) setBridgeTxId(trackedId);
        setRelayStep('processing');
        return;
      }
      startedIds.current.delete(deposit.id);
      quoteRequestedFor.current = null;
      setStartPhase('idle');
      setRelayStartError(
        result?.kind === 'failed'
          ? result.error
          : {
              text: t('depositFlowStartFailedBody'),
              id: 'raw_bridge_deposit_submit_failed',
              diagnostics: {
                kind: 'bridge_deposit_submit',
                bridgeDepositSubmitProducer: 'relay_start_fallback',
                bridgeSourceRoute:
                  relayRouteOf(deposit) === 'usdcx'
                    ? (readRecordedBridgeSourceRoute(usdcxSource?.route) ?? 'unrecorded')
                    : 'unrecorded',
                uiFailureKind: 'unavailable'
              }
            }
      );
    },
    [handleConfirm, onExit, setBridgeTxId, setRelayStep, t, usdcxSource?.route]
  );

  // The exact relay fee of a pending deposit whose funds are at the address (`priceRelayArrival`, `deduct` gas mode).
  // The pricing reads and quotes only: nothing is sent and no fee is paid before the deposit starts. A failure shows
  // on the address step, and nothing starts. The answer goes to `arrivalPricing`, and the start continues from `idle`.
  // A refusal is final (`isFinalPricingError`). A failure of the relay service follows the backoff series of a relay
  // submit alone: one that cannot pass with time, or a wait that the series refuses, shows at once. Any other read or
  // transport failure is tried again (`ARRIVAL_PRICING_MAX_ATTEMPTS` tries).
  const priceArrival = useCallback(
    async (deposit: PendingRelayDeposit, source: RelaySource) => {
      // The pricing sends nothing, so a failure that can pass with time gets the backoff series of a relay submit
      // (`lib/evm-relay/retry`). The step shows that the bridge starts during the series, and the failure after it.
      const series = createRelayRetrySeries();
      let attempt = 0;
      let priced = false;
      while (!priced && screenMounted.current) {
        attempt += 1;
        try {
          const fees = await priceRelayArrival({
            deposit,
            route: relayRoute,
            source,
            chainId: sourceChainId,
            token: { address: sourceTokenAddress, decimals: feeTokenDecimals },
            midenAccountId: midenAccount.publicKey,
            agglayer: agglayerRecovery,
            epochLock: epochLock.config,
            knownCompact: COMPACT_ADDRESS[sourceChainId],
            usdcxSource,
            texts: relayFeeTexts,
            effects: relayArrivalEffects(source, sourceChainId, sourceTokenAddress)
          });
          // Null: the deposit keeps the reserve of the review. It is an answer too, so the pricing is not asked again.
          setArrivalPricing({ depositId: deposit.id, fees, pricedAt: Date.now() });
          priced = true;
        } catch (err) {
          let wait: number | null;
          if (isFinalPricingError(err)) wait = null;
          else if (relayServiceErrorOf(err) !== undefined) wait = series.next(err);
          else wait = attempt < ARRIVAL_PRICING_MAX_ATTEMPTS ? ARRIVAL_PRICING_RETRY_MS : null;
          if (wait === null) {
            console.error('[EvmBridgeDepositScreen] the relay fees of the deposit cannot be fixed', err);
            // An address that holds too little is not a fee problem: the step says what is true about the funds.
            const text = err instanceof DepositFundsShortError ? t('depositFlowFundsShort') : errorMessage(err);
            const reason: BridgeDepositNoticeReason =
              err instanceof DepositFundsShortError ? 'arrival_funds_short' : 'arrival_pricing_failed';
            setRelayStartError({
              text,
              id: 'raw_bridge_deposit_failed',
              diagnostics: bridgeDepositNotice('address', relayRoute, reason)
            });
            break;
          }
          console.warn(
            '[EvmBridgeDepositScreen] the relay fees of the deposit failed, and the wallet tries again',
            err
          );
          await new Promise<void>(resolve => setTimeout(resolve, wait));
        }
      }
      quoteRequestedFor.current = null;
      setStartPhase('idle');
    },
    [
      agglayerRecovery,
      epochLock.config,
      feeTokenDecimals,
      midenAccount.publicKey,
      relayFeeTexts,
      relayRoute,
      setArrivalPricing,
      sourceChainId,
      sourceTokenAddress,
      t,
      usdcxSource
    ]
  );

  // Starts the bridge once when the funds are at the address: the balance of the token there is at least the amount
  // that the user was asked to send. Epoch's and Circle's fees can move after the review, so those routes quote again
  // for the amount that is there (the reviewed send amount) and start only when the user receives at least the
  // reviewed amount less `RELAY_ARRIVAL_TOLERANCE_BPS` (`arrivalTermsHold`). Else the address step fails with its own
  // text, the pending deposit stays, and nothing is signed for worse terms than the review.
  //
  // In `deduct` gas mode the deposit first gets its exact relay fee (`priceArrival`), which takes the place of the
  // reserve of the review. The pricing sends nothing. The Epoch route then quotes for the larger amount, against a
  // reviewed amount that grows by the same ratio (`arrivalReceiveFloor`). Circle uses the signed forwarding quote
  // for the amount left after the relay fee.
  useEffect(() => {
    if (relaySource === undefined || relayStep !== 'address' || pendingDeposit === null || !pendingServed) return;
    if (relayStartError !== null || startedIds.current.has(pendingDeposit.id)) return;
    if (relayArrival.state !== 'arrived' || bridgeConfig.status === 'loading' || bridgeConfig.config === null) return;
    const termsChanged = (reason: 'terms_missing_reserve' | 'terms_epoch_changed' | 'terms_circle_changed') => {
      quoteRequestedFor.current = null;
      setStartPhase('idle');
      setRelayStartError({
        text: t('depositFlowTermsChanged'),
        id: 'raw_bridge_deposit_failed',
        diagnostics: bridgeDepositNotice('address', relayRoute, reason)
      });
    };
    // The record was reviewed with no relay fee and the relay now deducts one: every fee of the send would be refused
    // after the row exists. Nothing is claimed; the user reviews the deposit again.
    if (reserveMissingForDeduct(gasMode, pendingDeposit)) {
      termsChanged('terms_missing_reserve');
      return;
    }
    // The exact relay fee first: the amounts of the deposit come from it. The answer sets the phase to `idle` again.
    // Exact fees that are too old for the start are priced again (their signed quote would be past its time at the
    // send), at most `ARRIVAL_PRICING_MAX_REPRICES` times for one deposit.
    const repriced = repricings.current.get(pendingDeposit.id) ?? 0;
    const pricingStale =
      pricedFeesOf(pendingDeposit, arrivalPricing) !== null &&
      arrivalPricingStale(arrivalPricing, Date.now()) &&
      repriced < ARRIVAL_PRICING_MAX_REPRICES;
    if (pricingStale || arrivalPricingDue(gasMode, pendingDeposit, arrivalPricing)) {
      // The quote of the route was asked for the old fees: it is asked again after the new pricing.
      if (startPhase === 'quoting') {
        quoteRequestedFor.current = null;
        setStartPhase('idle');
        return;
      }
      if (startPhase !== 'idle' || capHold || (relayRoute === 'usdcx' && usdcxSource === undefined)) return;
      // The pricing of an Epoch deposit reads the lock settings of the allocator: it waits while their first read is
      // in flight. A read that failed gives none, and the deposit then keeps the reserve of the review.
      if (relayRoute === 'epoch' && epochLock.pendingRoutes.includes('epoch')) return;
      if (pricingStale) repricings.current.set(pendingDeposit.id, repriced + 1);
      setStartPhase('pricing');
      priceArrival(pendingDeposit, relaySource);
      return;
    }
    if (relayRoute === 'epoch') {
      switch (startPhase) {
        case 'idle':
          // A restored amount settles before its quote, or the quote asks for no amount.
          if (debouncedAmount !== amount.trim()) return;
          // The store can render again inside `requote`, before the phase changes: the ref blocks a second request.
          if (quoteRequestedFor.current === pendingDeposit.id) return;
          quoteRequestedFor.current = pendingDeposit.id;
          sendAtRequest.current = epochSend;
          setStartPhase('quoting');
          if (requote() === undefined) {
            quoteRequestedFor.current = null;
            setStartPhase('idle');
            setRelayStartError({
              text: t('depositFlowStartFailedBody'),
              id: 'raw_bridge_deposit_failed',
              diagnostics: bridgeDepositNotice('address', 'epoch', 'epoch_requote_unavailable')
            });
          }
          return;
        case 'quoting': {
          if (epochStatus === 'failed') {
            quoteRequestedFor.current = null;
            setStartPhase('idle');
            setRelayStartError({
              text: epochError ?? t('depositFlowStartFailedBody'),
              id: 'raw_bridge_deposit_failed',
              diagnostics: bridgeDepositNotice('address', 'epoch', 'epoch_requote_failed')
            });
            return;
          }
          // The quote for the amount at the address has not answered yet.
          if (epochSend === null || epochSend === sendAtRequest.current || midenUsdc === null) return;
          const reviewed = arrivalReceiveFloor(pendingDeposit, midenUsdc.decimals, relayReserves.epoch);
          if (reviewed === null || !arrivalTermsHold(epochSend.receiveUnits, reviewed)) {
            termsChanged('terms_epoch_changed');
            return;
          }
          // The quote deposits exactly the bridged amount: the send amount less the relay fee, which the address holds.
          if (!fastReady || quotedTokenIn === null || relayArrival.balance < quotedTokenIn) return;
          break;
        }
        case 'pricing':
        case 'starting':
          return;
      }
    } else if (relayRoute === 'usdcx' && usdcxSource !== undefined && usdcxSource.route === 'cctp-executor') {
      // A deduct deposit has a prepared burn. A sponsored deposit asks Circle for its burn when the funds arrive: one
      // signed quote for the amount at the address, which the terms check reads and the send signs.
      switch (startPhase) {
        case 'idle': {
          if (arrivalCircleBurn !== undefined) {
            const reviewed = reviewedReceiveUnits(pendingDeposit, USDCX_DECIMALS);
            if (reviewed === null || !arrivalTermsHold(arrivalCircleBurn.intent.value, reviewed)) {
              termsChanged('terms_circle_changed');
              return;
            }
            break;
          }
          if (quoteRequestedFor.current === pendingDeposit.id) return;
          const bridgedUnits = relayBridgeUnitsOrNull(typedUnits, relayReserves.usdcx);
          if (bridgedUnits === null) return;
          const id = pendingDeposit.id;
          const source = usdcxSource;
          quoteRequestedFor.current = id;
          setArrivalBurn(null);
          setStartPhase('quoting');
          (async () => {
            if (!isAddress(evmAddress)) throw new Error(`Invalid EVM address: ${evmAddress}`);
            const recipient = usdcxRemoteRecipientFor(midenAccount.publicKey);
            return quoteExecutorBurnForBudget(bridgedUnits, source, recipient, evmAddress);
          })()
            .then(plan => {
              if (quoteRequestedFor.current === id) setArrivalBurn({ id, plan, quotedAt: Date.now() });
            })
            .catch(err => {
              if (quoteRequestedFor.current !== id) return;
              console.warn('[EvmBridgeDepositScreen] the USDCx fee quote at arrival failed', err);
              quoteRequestedFor.current = null;
              setStartPhase('idle');
              setRelayStartError({ text: t('usdcxForwardQuoteUnavailable'), id: 'usdcxForwardQuoteUnavailable' });
            });
          return;
        }
        case 'quoting': {
          if (arrivalBurn === null || arrivalBurn.id !== pendingDeposit.id) return;
          // A start that waited (a cap hold) asks again for a plan that is too old: the send would refuse its quote.
          if (arrivalBurnStale(arrivalBurn, Date.now())) {
            quoteRequestedFor.current = null;
            setArrivalBurn(null);
            setStartPhase('idle');
            return;
          }
          const reviewed = reviewedReceiveUnits(pendingDeposit, USDCX_DECIMALS);
          if (reviewed === null || !arrivalTermsHold(arrivalBurn.plan.intent.value, reviewed)) {
            setArrivalBurn(null);
            termsChanged('terms_circle_changed');
            return;
          }
          break;
        }
        // A pricing that is in flight answers first: the start then goes on from `idle` with its fees.
        case 'pricing':
        case 'starting':
          return;
      }
    } else if (startPhase !== 'idle') {
      return;
    }
    if (!canConfirmRoute) return;
    startedIds.current.add(pendingDeposit.id);
    setStartPhase('starting');
    startRelayDeposit(pendingDeposit);
  }, [
    amount,
    arrivalBurn,
    arrivalCircleBurn,
    arrivalPricing,
    bridgeConfig.config,
    bridgeConfig.status,
    canConfirmRoute,
    capHold,
    debouncedAmount,
    epochError,
    epochSend,
    epochLock.pendingRoutes,
    epochStatus,
    evmAddress,
    fastReady,
    gasMode,
    midenAccount.publicKey,
    midenUsdc,
    pendingDeposit,
    pendingServed,
    priceArrival,
    quotedTokenIn,
    relayArrival.balance,
    relayArrival.state,
    relayReserves.epoch,
    relayReserves.usdcx,
    relayRoute,
    relaySource,
    relayStartError,
    relayStep,
    requote,
    setArrivalBurn,
    startPhase,
    startRelayDeposit,
    t,
    typedUnits,
    usdcxSource
  ]);

  const relayAddressStatus = ((): DepositAddressStatus => {
    const failed = (
      reason: string,
      errorId: UserErrorId,
      errorDiagnostics?: UiEvidenceInput
    ): DepositAddressStatus => ({
      kind: 'failed',
      title: t('depositFlowStartFailedTitle'),
      reason,
      errorId,
      ...(errorDiagnostics === undefined ? {} : { errorDiagnostics })
    });
    if (relayStartError !== null) {
      return failed(
        relayStartError.text,
        relayStartError.id,
        relayStartError.id === 'raw_bridge_deposit_failed' || relayStartError.id === 'raw_bridge_deposit_submit_failed'
          ? relayStartError.diagnostics
          : undefined
      );
    }
    if (startUnderWay(startPhase)) return { kind: 'starting' };
    // The relay service no longer serves the deposit's chain: the deposit cannot start, so the step does not wait.
    if (!pendingServed) {
      return failed(
        t('depositFlowChainNotServed', { network: relayNetwork.name }),
        'raw_bridge_deposit_failed',
        pendingRoute === null ? undefined : bridgeDepositNotice('address', pendingRoute, 'chain_not_served')
      );
    }
    switch (relayArrival.state) {
      case 'partial':
        return {
          kind: 'partial',
          received: { amount: relayArrival.balance, decimals: pendingDeposit?.token.decimals ?? sourceDecimals }
        };
      case 'arrived':
        // The cap can hold a deposit whose funds arrived (the wallet's holdings moved since the review).
        return capHoldError === undefined ? { kind: 'starting' } : failed(capHoldError.text, capHoldError.id);
      case 'waiting':
      default:
        return { kind: 'waiting' };
    }
  })();

  // A new deposit on the amount step, from the success screen.
  const handleDepositAgain = useCallback(() => {
    confirming.current = false;
    setBridgeTxId(null);
    setPendingDeposit(null);
    setRelayStartError(null);
    setArrivalBurn(null);
    setStartPhase('idle');
    setSlowStatus('idle');
    setSlowError(null);
    resetEpoch();
    setAmount('');
    setSlideResetKey(count => count + 1);
    setConfirmSettled(count => count + 1);
    setRelayStep('amount');
  }, [
    confirming,
    resetEpoch,
    setAmount,
    setArrivalBurn,
    setBridgeTxId,
    setConfirmSettled,
    setPendingDeposit,
    setRelayStep,
    setSlowError,
    setSlowStatus
  ]);

  // "Relay again" on a failed deposit: the pending deposit goes back to storage under a new id and the screen goes back
  // to the address step, so the start runs again from its first step (the arrival check, the fees and quotes at
  // arrival, the start) and makes a new row with a new backoff series. The row of a pending deposit takes its id, so
  // the new id gives the new row its own: the failed row stays failed. Nothing starts while the funds are not at the
  // address. One call runs at a time: a second tap while the storage write is out would save a second record under
  // another id.
  const handleRelayAgain = useCallback(async () => {
    if (pendingDeposit === null || relayAgainRunning.current) return;
    relayAgainRunning.current = true;
    try {
      const again: PendingRelayDeposit = { ...pendingDeposit, id: createPendingRelayDepositId() };
      try {
        await savePendingRelayDeposit(again);
      } catch (err) {
        console.error('[EvmBridgeDepositScreen] the pending deposit could not be saved again', err);
        return;
      }
      startedIds.current.delete(pendingDeposit.id);
      setPendingDeposit(again);
      quoteRequestedFor.current = null;
      confirming.current = false;
      setBridgeTxId(null);
      setRelayStartError(null);
      setArrivalBurn(null);
      setArrivalPricing(null);
      setStartPhase('idle');
      setSlowStatus('idle');
      setSlowError(null);
      resetEpoch();
      setConfirmSettled(count => count + 1);
      setRelayStep('address');
    } finally {
      // Also after a write that failed: a later tap can try again.
      relayAgainRunning.current = false;
    }
  }, [
    confirming,
    pendingDeposit,
    resetEpoch,
    setArrivalBurn,
    setArrivalPricing,
    setBridgeTxId,
    setConfirmSettled,
    setPendingDeposit,
    setRelayStep,
    setSlowError,
    setSlowStatus
  ]);

  // Back, from the header arrow or the hardware back: the step before, as the mock-up's `back` does.
  const handleRelayBack = useCallback(() => {
    switch (relayStep) {
      case 'restoring':
      case 'amount':
        onClose();
        return;
      case 'review':
        setRelayStep('amount');
        return;
      case 'address':
        leaveAddressStep();
        return;
      case 'processing':
        onExit();
        return;
    }
  }, [leaveAddressStep, onClose, onExit, relayStep, setRelayStep]);

  // The list is the one of the single screen before the split, so the handler registers again at the same times.
  useMobileBackHandler(() => {
    handleRelayBack();
    return true;
  }, [activeRoute?.name, cardStack.length, goBack, handleRelayBack, onClose, relay, usdcxSubmissionPending]);

  const walletLinks = useMemo(
    () =>
      pendingDeposit === null || neededUnits === null
        ? []
        : evmPaymentLinks({
            chainId: pendingDeposit.chainId,
            token: pendingDeposit.token.address,
            to: pendingDeposit.address,
            amountBaseUnits: neededUnits,
            decimals: pendingDeposit.token.decimals
          }),
    [neededUnits, pendingDeposit]
  );

  const relayHeader = ((): React.ReactNode => {
    switch (relayStep) {
      case 'restoring':
      case 'amount':
        return <PageHeader title={t('depositFlowTitle')} onBack={handleRelayBack} />;
      case 'review':
        return <PageHeader title={t('depositFlowReviewTitle')} onClose={handleRelayBack} />;
      case 'address':
        return (
          <PageHeader
            title={t('depositFlowDetailsTitle')}
            onBack={startUnderWay(startPhase) ? undefined : handleRelayBack}
            onClose={onExit}
          />
        );
      case 'processing':
        // The processing view draws its own header; the success view has none.
        return null;
    }
  })();

  const relayBody = ((): React.ReactNode => {
    switch (relayStep) {
      case 'restoring':
        return (
          <div className="flex justify-center pt-5" data-testid="deposit-restoring">
            <Spinner />
          </div>
        );
      case 'amount':
        return (
          <DepositAmountView
            layout={layout}
            amount={amount}
            onAmountChange={handleAmountChange}
            decimals={relayInputDecimals}
            amountUsd={relayUsd}
            sourceToken={relaySourceToken}
            receivedToken={relayReceivedToken}
            network={relayNetwork}
            onSelectToken={handleOpenTokenDrawer}
            // Every relay route takes its fee out of the amount sent, so the fee reads with a minus sign.
            bridgeFee={amountView.bridgeFee}
            // `deduct` mode: the relayer takes its gas out of the deposit, and the gas row shows that relay fee.
            relayFee={amountView.relayFee}
            relayFeeLabel={relayFeeLabel}
            relayFeeEstimate={amountRelayFeeEstimate}
            routeName={routeNameOf(relayRoute)}
            routes={routeOptions}
            routePicked={relayRoutePicked}
            onSelectRoute={id => {
              const picked = availableRelayRoutes.find(candidate => candidate === id);
              if (picked !== undefined) handleRouteChange(picked);
              else onOtherRoute?.(id, relayRouteOptions);
            }}
            arrivesIn={arrivesInOf(relayRoute, sourceChainId)}
            received={displayedReceived}
            receivedUsd={amountValueUsd(displayedReceived, depositPrice.priceUsd)}
            receivedMinimum={shownReceive.minimum}
            depositCapUsd={capVerdict.state === 'exceeded' ? capVerdict.capUsd : undefined}
            depositCapUnpriced={capVerdict.state === 'unpriced' ? capHoldError?.text : undefined}
            notice={
              relayQuoteError ? (
                <DepositNotice kind="negative" role="alert" data-testid="deposit-quote-failed">
                  {relayQuoteError.text}
                </DepositNotice>
              ) : undefined
            }
            isValidAmount={relayReviewReady}
            onReview={handleRelayReview}
          />
        );
      case 'review':
        return gateEpochWithdrawal(
          <DepositReviewView
            layout={layout}
            received={shownReceive.received ?? ZERO_AMOUNT}
            receivedUsd={shownReceivedUsd}
            receivedMinimum={shownReceive.minimum}
            receivedToken={relayReceivedToken}
            amount={relaySent ?? ZERO_AMOUNT}
            sourceToken={relaySourceToken}
            network={relayNetwork}
            bridgeFee={relayBridgeFee}
            relayFee={relayGasFee}
            relayFeeLabel={relayFeeLabel}
            relayFeeEstimate={relayFeeEstimate}
            routeName={routeNameOf(relayRoute)}
            arrivesIn={arrivesInOf(relayRoute, sourceChainId)}
            feeShare={shownReceive.feeShare}
            onConfirm={handleRelaySlide}
            confirmDisabled={relaySendUnits === null || !canConfirmRoute}
            confirmResetKey={slideResetKey}
          />
        );
      case 'address':
        return pendingDeposit === null || pendingRoute === null || neededUnits === null ? null : (
          <DepositAddressView
            layout={layout}
            address={getAddress(pendingDeposit.address)}
            amount={{ amount: neededUnits, decimals: pendingDeposit.token.decimals }}
            sourceToken={{ symbol: pendingDeposit.token.symbol, logoFaucetId: outputFaucetId }}
            network={relayNetwork}
            received={pendingDepositReceived(pendingDeposit)}
            receivedToken={{ symbol: pendingArrivingName, logoFaucetId: outputFaucetId }}
            bridgeFee={pendingDepositFee(pendingDeposit)}
            routeName={routeNameOf(pendingRoute)}
            arrivesIn={arrivesInOf(pendingRoute, pendingDeposit.chainId)}
            status={relayAddressStatus}
            onShowQr={() => setQrSheetOpen(true)}
            onOpenWallet={
              OPEN_WALLET_ACTION_ENABLED && walletLinks.length > 0 ? () => setWalletSheetOpen(true) : undefined
            }
            onDepositReceived={handleDepositReceived}
          />
        );
      case 'processing':
        return bridgeTxId === null || pendingDeposit === null || pendingRoute === null ? null : (
          <RelayDepositProgress
            txId={bridgeTxId}
            sent={{
              value: { amount: neededUnits ?? 0n, decimals: pendingDeposit.token.decimals },
              symbol: pendingDeposit.token.symbol,
              rounding: 'exact',
              logoFaucetId: outputFaucetId
            }}
            received={{
              value: pendingDeposit.outputAmount === undefined ? undefined : { amount: pendingDeposit.outputAmount },
              symbol: pendingArrivingName,
              rounding: 'down',
              logoFaucetId: outputFaucetId
            }}
            networkName={relayNetwork.name}
            routeName={routeNameOf(pendingRoute)}
            onSettled={() => {
              if (bridgeTxId !== pendingDeposit.id) return;
              void removePendingRelayDeposit(pendingDeposit.accountPublicKey, pendingDeposit.id).catch(err =>
                console.warn(
                  '[EvmBridgeDepositScreen] the settled deposit could not be removed from the pending list',
                  err
                )
              );
            }}
            slow={pendingRoute === 'agglayer'}
            onDone={onExit}
            onDepositAgain={handleDepositAgain}
            onRelayAgain={handleRelayAgain}
          />
        );
    }
  })();

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-app-bg text-ink">
      <NetworkModeBanner />
      {relayHeader && <div className="shrink-0 px-4">{relayHeader}</div>}
      <NetworkNamedByShell>
        <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden" data-testid="deposit-relay-flow">
          {relayBody}
        </div>
      </NetworkNamedByShell>
      <DepositTokenSheet
        open={tokenDrawerOpen}
        onOpenChange={setTokenDrawerOpen}
        networks={relaySheet.networks}
        networkId={relayNetwork.id}
        tokens={relaySheet.tokens}
        selectedId={relayTokenChoiceId(sourceChainId, token)}
        onSelect={handleRelayTokenPick}
      />
      {pendingDeposit !== null && (
        <DepositQrSheet open={qrSheetOpen} onOpenChange={setQrSheetOpen} value={getAddress(pendingDeposit.address)} />
      )}
      <OpenWalletSheet
        open={walletSheetOpen}
        onOpenChange={setWalletSheetOpen}
        links={walletLinks}
        onOpenWallet={link => openWalletPayment(link)}
      />
    </div>
  );
};
