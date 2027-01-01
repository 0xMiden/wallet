import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAppKitProvider } from '@reown/appkit/react';
import { useTranslation } from 'react-i18next';
import { useDebounce } from 'use-debounce';
import { EIP1193Provider, formatUnits, parseUnits } from 'viem';
import { useSwitchChain, useWriteContract } from 'wagmi';

import { ReceiveStep } from 'app/pages/Receive/steps';
import { useNavigator } from 'components/Navigator';
import { evmToMidenMinTokenOut, useEpochStore } from 'lib/epoch';
import { getEvmConnection } from 'lib/epoch/client';
import { initiateBridgedReceiveTransaction } from 'lib/miden/activity';
import { startBridgeReceiveSubmission } from 'lib/miden/activity/bridge-receive';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';
import { hapticMedium } from 'lib/mobile/haptics';
import { selectNativeEthFaucet } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import {
  markReownAbsenceReason,
  readRecordedBridgeSourceRoute,
  walletRaised
} from 'lib/telemetry/bridge-receive-failure';
import { classifyUiFailure } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { CIRCLE_USDC_DECIMALS, CIRCLE_USDC_SYMBOL, USDCX_DECIMALS } from 'lib/usdcx/constant';
import { getChain } from 'lib/walletconnect/config';
import { isNativeReownAvailable } from 'lib/walletconnect/native';
import { approxFiatAmount } from 'screens/send-flow/amount-format';
import { getBridgeNetworkByChainId } from 'screens/send-flow/bridge-networks';
import { UITokenWithPendingBalance } from 'screens/send-flow/types';

import { depositTokenPrice, useBridgeInBalanceCap } from './bridge-in-balance-cap';
import { EMPTY_BALANCE, shownBalance } from './deposit-balance-stamps';
import { errorMessage } from './deposit-errors';
import type { RelayFormReport } from './deposit-handover';
import {
  canQuoteUsdcxFor,
  circleBalanceHeld,
  circleFeeShortfall,
  currentFastQuoteOf,
  ETH_DECIMALS,
  ETH_SYMBOL,
  fastComparisonReadyOf,
  holdsCircleBalance,
  isValidAmount,
  outputSymbolFor,
  quotedAmountOf,
  stepForReceiveRoute,
  toBaseUnits
} from './deposit-screen-helpers';
import {
  type ConfirmResult,
  type DepositError,
  depositSourceOf,
  type EvmBridgeDepositScreenProps,
  type SlowBridgeStatus
} from './deposit-screen-types';
import type { DepositToken } from './deposit-token';
import type { RelayStep } from './relay-deposit-steps';
import { useOpenRelayJob } from './RelayDepositProgress';
import { useAgglayerDeposit } from './useAgglayerDeposit';
import { useCircleDeposit } from './useCircleDeposit';
import { useDepositBalances, useHeldCircleBalanceReread } from './useDepositBalances';
import { useDepositErrors } from './useDepositErrors';
import { useDepositForm } from './useDepositForm';
import { useEpochDeposit } from './useEpochDeposit';
import { useEpochWithdrawalGate } from './useEpochWithdrawalGate';
import { useRelayFees } from './useRelayFees';

/**
 * The shared core of the deposit screen, with no UI: the form, the relay fees, the balances, the three route handlers
 * and the confirm. The connect-wallet screen and the deposit-address screen both run it, so every hook here runs for
 * every source, in the same order as before the split.
 */
export function useDepositCore(props: EvmBridgeDepositScreenProps) {
  const {
    evmAddress,
    relaySource,
    relayServedChains,
    midenAccount,
    relayGasMode,
    pendingDepositId,
    reportDeposit,
    initialForm,
    fundFlow,
    retainDepositAttempt
  } = props;
  const { t } = useTranslation();
  const { navigateTo, goBack, cardStack, activeRoute } = useNavigator();
  const { walletProvider } = useAppKitProvider<EIP1193Provider>('eip155');
  const nativeReownAvailable = isNativeReownAvailable();
  const depositSource = useMemo(
    () => depositSourceOf(relaySource, nativeReownAvailable),
    [relaySource, nativeReownAvailable]
  );
  const writeContract = useWriteContract();
  const { switchChainAsync } = useSwitchChain();
  // The external wallet that a deposit was reviewed with must still be the connected one. A relay source has no
  // external wallet: the relay signs for its own address, so there is nothing to compare.
  const assertReviewedEvmWallet = useCallback(
    async (allowDisconnected = false) => {
      if (relaySource !== undefined) return;
      const { address } = await getEvmConnection();
      if (allowDisconnected && !address) return;
      if (address?.toLowerCase() !== evmAddress.toLowerCase()) {
        throw markReownAbsenceReason(walletRaised(new Error('Bridge operation terms changed')), 'terms_changed');
      }
    },
    [evmAddress, relaySource]
  );

  const epochStatus = useEpochStore(s => s.status);
  const epochFlow = useEpochStore(s => s.flow);
  const epochQuote = useEpochStore(s => s.quote);
  const epochError = useEpochStore(s => s.error);
  const epochWalletReply = useEpochStore(s => {
    if (s.status !== 'failed' || s.intent?.nativeFailure?.nativeOrigin !== 'request_expired') return undefined;
    return s.intent.strandedDeposit ? 'locked' : 'unconfirmed';
  });
  const compactWatchClosed = useEpochStore(s => s.compactWatchClosed);
  const quoteEVMToMiden = useEpochStore(s => s.quoteEVMToMiden);
  const quoteEVMToMidenSend = useEpochStore(s => s.quoteEVMToMidenSend);
  const executeEVMToMiden = useEpochStore(s => s.executeEVMToMiden);
  const poll = useEpochStore(s => s.poll);
  const resetEpoch = useEpochStore(s => s.reset);
  // Set at the Confirm tap and released only by a confirm that ends without a row: nothing may quote over or reset the
  // deposit, nor change the amount, token or wallet it was confirmed with. Once the row exists the screen stays on the
  // status page until it closes, so the lock holds for the rest of the screen.
  const confirming = useRef(false);
  const mountedRef = useRef(true);
  const releaseDepositRef = useRef<(() => void) | undefined>(undefined);
  const releaseDepositAttempt = useCallback(() => {
    releaseDepositRef.current?.();
    releaseDepositRef.current = undefined;
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releaseDepositAttempt();
    };
  }, [releaseDepositAttempt]);
  // Bumped by a confirm that ends without a row, so the quote effect runs over whatever it skipped during the confirm.
  const [confirmSettled, setConfirmSettled] = useState(0);
  // A relay source runs the deposit-address flow in the place of the Navigator steps.
  const relay = relaySource !== undefined;
  const [relayStep, setRelayStep] = useState<RelayStep>(pendingDepositId === undefined ? 'amount' : 'restoring');

  const [slowStatus, setSlowStatus] = useState<SlowBridgeStatus>('idle');
  const [slowError, setSlowError] = useState<DepositError | null>(null);
  // Reached only through handleTokenSelect, which refuses under the confirm lock first.
  const clearTokenState = useCallback(() => {
    resetEpoch();
    setSlowStatus('idle');
    setSlowError(null);
  }, [resetEpoch]);
  const form = useDepositForm({
    t,
    evmAddress,
    relaySource,
    relayServedChains,
    initialForm,
    relay,
    relayStep,
    activeRoute,
    confirming,
    clearTokenState,
    setSlowStatus,
    setSlowError
  });
  const {
    token,
    route,
    setRoute,
    routeChosen,
    amount,
    bridgeConfig,
    sourceChainId,
    usdcxSource,
    usdcxExecutorRoute,
    usdcxAvailable,
    usdcxPending,
    allocatorUrl,
    nativeUsdFaucetId,
    agglayerChainId,
    agglayerRecovery,
    sharedFastToken,
    fastKey,
    fastToken,
    usdcSymbol,
    fastNative,
    erc20,
    erc20Picked,
    tokenSymbol,
    tokenLabel,
    deliveredSymbol,
    usdcDecimals,
    slowSourceDecimals,
    evmUsdc,
    midenUsdcFaucetId,
    midenUsdc,
    slowAvailability,
    fastAvailability,
    setTokenDrawerOpen,
    setSwitchDrawerOpen,
    handleRouteChange
  } = form;
  const [bridgeTxId, setBridgeTxId] = useState<string | null>(null);
  const [creatingBridgeRow, setCreatingBridgeRow] = useState(false);
  // Only the live USDCx source-wallet sequence holds dismissal. Always release on settlement of the
  // local attempt, including errors whose phase could not be saved; background delivery remains dismissible.
  const [usdcxSubmissionPending, setUsdcxSubmissionPending] = useState(false);
  // True between the approval being signed and the bridge prompt being answered — the gap in
  // which the wallet is silent and the user would otherwise read the flow as finished.
  const [awaitingNextConfirmation, setAwaitingNextConfirmation] = useState(false);

  const fees = useRelayFees({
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
    circleOffered: form.circleOffered,
    fastKey,
    evmUsdc,
    usdcDecimals,
    erc20,
    usdcxSource,
    allocatorUrl,
    agglayerRecovery
  });
  const { relayRoute, relayReserves, bridgeAmounts, relayFeeHooksOf, arrivalCircleBurn, pendingDeposit } = fees;

  // Circle's display quote follows the amount the user settled on, not every keystroke. It is quoted on every route
  // of Circle's USDC, so the route sheet can show the fee of both routes. A relay source in `deduct` mode quotes the
  // amount that the Circle route bridges.
  const canQuoteUsdcx = canQuoteUsdcxFor(token, usdcxAvailable, usdcxSource);
  const [debouncedUsdcxAmount] = useDebounce(canQuoteUsdcx ? quotedAmountOf(bridgeAmounts.usdcx) : '', 500);
  const onRouteStep = activeRoute?.name === ReceiveStep.ShowBridgePageRoute;
  const canPreselectFast = onRouteStep && !routeChosen && route !== 'epoch' && !!sharedFastToken;
  const quoteToken = fastToken ?? (onRouteStep ? sharedFastToken : undefined);
  const canQuoteEpoch = !!quoteToken && fastAvailability.state === 'available';
  const [debouncedAmount] = useDebounce(canQuoteEpoch && isValidAmount(amount) ? amount.trim() : '', 500);

  useEffect(() => {
    const step = stepForReceiveRoute(activeRoute?.name);
    if (step) fundFlow?.enterStep(step);
  }, [activeRoute?.name, fundFlow]);

  useEffect(() => {
    resetEpoch();
  }, [resetEpoch]);

  const balances = useDepositBalances({
    relay,
    evmAddress,
    epochTokens: form.epochTokens,
    epochTokensKey: form.epochTokensKey,
    usdcxSource,
    usdcxAvailable,
    usdcxPending,
    agglayerChainId,
    agglayerPending: form.agglayerPending,
    offeredErc20s: form.offeredErc20s,
    fastKey,
    token
  });
  const { usdcBalance, circleUsdcBalance, ethBalance, erc20Balances, selectedBalance, epochBalances } = balances;

  const { readBalanceOrFail, ensureBalanceCovers, depositError, settleFailedSend } = useDepositErrors({
    t,
    tokenLabel,
    relayFeeTexts: fees.relayFeeTexts,
    depositSource,
    setSlowStatus,
    setSlowError
  });

  const epoch = useEpochDeposit({
    depositSource,
    relay,
    evmAddress,
    midenAccount,
    fastNative,
    evmUsdc,
    quoteToken,
    canQuoteEpoch,
    allocatorUrl,
    debouncedAmount,
    confirming,
    confirmSettled,
    epochStatus,
    epochFlow,
    epochQuote,
    compactWatchClosed,
    quoteEVMToMiden,
    quoteEVMToMidenSend,
    executeEVMToMiden,
    poll,
    resetEpoch,
    relayReserves,
    relayFeeHooksOf,
    ensureBalanceCovers,
    depositError,
    assertReviewedEvmWallet
  });
  const { epochSend, requote, quotedTokenIn, handleFastBridge } = epoch;

  const circle = useCircleDeposit({
    t,
    depositSource,
    relay,
    nativeReownAvailable,
    walletProvider,
    writeContract,
    switchChainAsync,
    evmAddress,
    midenAccount,
    route,
    relayRoute,
    tokenLabel,
    usdcxSource,
    usdcxExecutorRoute,
    canQuoteUsdcx,
    debouncedUsdcxAmount,
    confirming,
    confirmSettled,
    assertReviewedEvmWallet,
    bridgeAmounts,
    arrivalCircleBurn,
    relayFeeHooksOf,
    ensureBalanceCovers,
    readBalanceOrFail,
    depositError,
    settleFailedSend,
    setSlowStatus,
    setSlowError,
    setAwaitingNextConfirmation
  });
  const { usdcxQuotedFeeUnits, usdcxFeeAboveBalanceMessage, usdcxDepositAmount, handleUsdcxDeposit } = circle;

  const { agglayerAmount, handleSlowBridge } = useAgglayerDeposit({
    depositSource,
    walletProvider,
    writeContract,
    switchChainAsync,
    evmAddress,
    midenAccount,
    token,
    fastKey,
    evmUsdc,
    erc20,
    erc20Picked,
    agglayerChainId,
    agglayerRecovery,
    slowSourceDecimals,
    bridgeAmounts,
    relayReserves,
    relayFeeHooksOf,
    ensureBalanceCovers,
    depositError,
    settleFailedSend,
    setSlowStatus,
    setSlowError,
    setAwaitingNextConfirmation,
    assertReviewedEvmWallet
  });

  const setupToken: UITokenWithPendingBalance = useMemo(() => {
    if (fastKey !== null) {
      return {
        id: evmUsdc?.address ?? '',
        name: usdcSymbol,
        decimals: usdcDecimals,
        balance: shownBalance(usdcBalance, usdcDecimals),
        // Only the route's USDC is at par; any other Epoch token has no price here, so no bogus ≈USD shows.
        fiatPrice: fastKey === 'USDC' ? 1 : 0,
        scaleIsKnown: evmUsdc !== null
      };
    }
    if (typeof token !== 'string' && token.kind === 'erc20') {
      const decimals = erc20?.decimals ?? 0;
      return {
        id: token.contractAddress,
        name: erc20?.symbol ?? '',
        decimals,
        balance: shownBalance(erc20Balances[token.contractAddress] ?? EMPTY_BALANCE, decimals),
        // No price feed for a registered token; fiatPrice 0 keeps the review from showing a bogus ≈USD.
        fiatPrice: 0,
        scaleIsKnown: erc20 !== null
      };
    }
    switch (token) {
      case 'ETH':
        return {
          id: ETH_SYMBOL,
          name: ETH_SYMBOL,
          decimals: ETH_DECIMALS,
          balance: shownBalance(ethBalance, ETH_DECIMALS),
          // No reliable testnet ETH price; fiatPrice 0 keeps the review from showing a bogus ≈USD.
          fiatPrice: 0,
          // A compile-time constant for a fixed token, not a guess about an
          // unresolved faucet.
          scaleIsKnown: true
        };
      case 'CIRCLE_USDC':
      default:
        return {
          id: usdcxSource?.usdc ?? '',
          name: CIRCLE_USDC_SYMBOL,
          decimals: CIRCLE_USDC_DECIMALS,
          balance: shownBalance(circleUsdcBalance, CIRCLE_USDC_DECIMALS),
          fiatPrice: 1,
          scaleIsKnown: true
        };
    }
  }, [
    fastKey,
    token,
    erc20,
    erc20Balances,
    ethBalance,
    usdcBalance,
    circleUsdcBalance,
    evmUsdc,
    usdcSymbol,
    usdcDecimals,
    usdcxSource?.usdc
  ]);

  // Compared in base units: a float can round an amount at the balance either way.
  const typedUnits = isValidAmount(amount) ? toBaseUnits(amount, setupToken.decimals) : null;
  // Null while the balance loads or after its read failed, which the form shows: either way Continue waits.
  const heldUnits = selectedBalance.value;
  const amountExceedsBalance = typedUnits !== null && heldUnits !== null && typedUnits > heldUnits;

  // The document's bridge-in ceiling (`limits.bridgeInMaxBalanceUsd`) is a gate on this screen only: it weighs the
  // receiving account's valued holdings plus this deposit, at its own token's price (`depositTokenPrice`), and holds
  // every step while they pass it. A note that lands by any other way is not this screen's to refuse.
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const depositPrice = depositTokenPrice(
    token,
    fastToken ? { symbol: fastToken.midenSymbol, delivery: { midenFaucetId: fastToken.midenFaucetId } } : erc20,
    tokenPrices
  );
  const capVerdict = useBridgeInBalanceCap({
    accountPublicKey: midenAccount.publicKey,
    depositAmount: typedUnits === null ? null : Number(amount),
    depositPriceUsd: depositPrice.priceUsd,
    depositPricePending: depositPrice.pending,
    depositQuoteExpiresAt: depositPrice.expiresAt
  });
  const capHold = capVerdict.state !== 'none' && capVerdict.state !== 'clear';
  const capHoldError = ((): { id: UserErrorId; text: string } | undefined => {
    switch (capVerdict.state) {
      case 'exceeded':
        return {
          id: 'bridgeDepositBalanceCapExceeded',
          text: t('bridgeDepositBalanceCapExceeded', {
            cap: approxFiatAmount(capVerdict.capUsd),
            held: approxFiatAmount(capVerdict.heldUsd),
            deposit: approxFiatAmount(capVerdict.depositUsd)
          })
        };
      case 'unpriced':
        return {
          id: 'bridgeDepositBalanceCapUnpriced',
          text: t('bridgeDepositBalanceCapUnpriced', { cap: approxFiatAmount(capVerdict.capUsd), token: tokenLabel })
        };
      default:
        return undefined;
    }
  })();
  const capHoldNotice = capHoldError?.text;
  const capHoldErrorId = capHoldError?.id;
  // A relay source deposits funds that arrive after the review, so its amount is not held to a balance here: the start
  // waits for the funds at the address, and each handler reads the balance again before it signs.
  const setupReady = typedUnits !== null && (relay || (heldUnits !== null && !amountExceedsBalance)) && !capHold;

  const minTokenOut = quoteToken && evmToMidenMinTokenOut(amount, quoteToken.midenDecimals);
  const currentFastQuote = currentFastQuoteOf({
    canQuote: canQuoteEpoch,
    flow: epochFlow,
    status: epochStatus,
    quote: epochQuote,
    token: quoteToken ?? undefined,
    evmAddress,
    midenAccountId: midenAccount.publicKey,
    relay,
    send: epochSend,
    amount
  });

  // Fast (Epoch) bridges the picked Epoch token. The quote must be for the amount on screen: it lags the input by the
  // debounce, and an amount that rounds to zero faucet units is never quoted. Its deposit, not the typed amount, is
  // what the balance has to cover.
  const fastReady =
    route === 'epoch' &&
    !!currentFastQuote &&
    quotedTokenIn !== null &&
    (relay || (usdcBalance.value !== null && quotedTokenIn <= usdcBalance.value));
  const fastComparisonBalance = sharedFastToken ? epochBalances[sharedFastToken.key]?.value : undefined;
  const fastComparisonReady = fastComparisonReadyOf(
    canPreselectFast,
    currentFastQuote,
    quotedTokenIn,
    fastComparisonBalance
  );
  useEffect(() => {
    if (fastComparisonReady && !confirming.current) setRoute('epoch');
  }, [confirming, fastComparisonReady, setRoute]);
  const fallbackRoute = token === 'CIRCLE_USDC' ? 'usdcx' : 'agglayer';
  const slowAvailable = agglayerChainId !== undefined && slowAvailability.state === 'available';
  useEffect(() => {
    const fallbackAvailable = fallbackRoute === 'usdcx' ? usdcxAvailable : slowAvailable;
    if (
      onRouteStep &&
      !routeChosen &&
      route === 'epoch' &&
      !confirming.current &&
      epochStatus !== 'quoting' &&
      fastAvailability.state === 'unavailable' &&
      fastAvailability.reason !== 'pending' &&
      fallbackAvailable
    ) {
      setRoute(fallbackRoute);
    }
  }, [
    confirming,
    epochStatus,
    fallbackRoute,
    fastAvailability,
    onRouteStep,
    route,
    routeChosen,
    setRoute,
    slowAvailable,
    usdcxAvailable
  ]);
  // Picking Slow can move the USDC to the AggLayer chain's, so the amount is held to that balance here as well.
  const slowReady =
    route === 'agglayer' &&
    agglayerChainId !== undefined &&
    slowAvailability.state === 'available' &&
    setupReady &&
    slowStatus !== 'signing';
  // The deposit is 1:1, but an executor-route burn pulls Circle's fee on top of the amount, so once the fee is on
  // screen Confirm holds an amount it takes past the balance. The deposit checks the fee it signs before any prompt,
  // and again after an approval, before the burn prompt. A relay source's funds arrive after the review, and Circle's
  // fee comes out of the typed amount, so no connected balance holds Confirm here.
  const circleBalanceHolds = holdsCircleBalance(relay, route, token);
  const usdcxFeeShortfall = circleFeeShortfall(circleBalanceHolds, typedUnits, heldUnits, usdcxQuotedFeeUnits);
  const usdcxFeeHoldNotice = usdcxFeeShortfall ? usdcxFeeAboveBalanceMessage(usdcxFeeShortfall) : undefined;
  // A user clears either hold by adding USDC, so the balance is re-read in place until it covers; a failed read keeps it.
  const usdcxBalanceHeld = circleBalanceHeld(usdcxFeeShortfall, circleBalanceHolds, amountExceedsBalance);
  useHeldCircleBalanceReread(
    usdcxBalanceHeld,
    evmAddress,
    usdcxAvailable,
    usdcxPending,
    usdcxSource,
    balances.setCircleBalanceSlot
  );
  const usdcxReady =
    route === 'usdcx' &&
    token === 'CIRCLE_USDC' &&
    usdcxAvailable &&
    setupReady &&
    !usdcxFeeShortfall &&
    slowStatus !== 'signing';
  // Fast does not read setupReady, so the ceiling is applied here as well, to every route.
  const canConfirmRoute =
    !capHold &&
    (() => {
      switch (route) {
        case 'epoch':
          return fastReady;
        case 'agglayer':
          return slowReady;
        case 'usdcx':
          return usdcxReady;
        default:
          return false;
      }
    })();
  // Fast (Epoch): the EVM amount the sponsor deposits, from the quote's
  // `tokenIn` (EVM token base units). This is what the wallet signs for, so it
  // is the amount shown as "depositing". It stays exact because the tracking row
  // stores it; every screen that shows it rounds it up. Falls back to the typed
  // amount for the Slow route and while no quote is present.
  const quotedDeposit = useMemo(
    () => (route === 'epoch' && quotedTokenIn ? formatUnits(quotedTokenIn, usdcDecimals) : undefined),
    [route, quotedTokenIn, usdcDecimals]
  );
  // A relay source's Circle burn is less than the typed amount (Circle's fee comes out of it); every other source
  // amount is the typed one.
  const depositAmount = quotedDeposit ?? usdcxDepositAmount;

  // Output the recipient receives on Miden, exact, as the tracking row stores it. Fast receives the
  // `minTokenOut` of its quote (`fastReady` holds the quote to the amount on screen), Slow (Agglayer) and
  // USDCx deliver what is deposited or burned 1:1 (xReserve has maxFee 0).
  const outputAmount = useMemo(() => {
    if (route !== 'epoch') return isValidAmount(usdcxDepositAmount) ? usdcxDepositAmount : undefined;
    const minTokenOut = epochQuote?.params.minTokenOut;
    if (minTokenOut === undefined || !midenUsdc) return undefined;
    try {
      return formatUnits(BigInt(minTokenOut), midenUsdc.decimals);
    } catch {
      return undefined;
    }
  }, [route, usdcxDepositAmount, epochQuote?.params.minTokenOut, midenUsdc]);

  // Undefined while no chain is listed: the form then asks for a network instead of naming a compiled default.
  const bridgeNetwork = getBridgeNetworkByChainId(sourceChainId);
  // The Miden faucet the deposit arrives in, as the Review values it.
  const outputFaucetId = (() => {
    switch (route) {
      case 'usdcx':
        return nativeUsdFaucetId ?? undefined;
      case 'epoch':
        return midenUsdcFaucetId;
      case 'agglayer':
      default:
        if (erc20Picked) return erc20?.delivery?.midenFaucetId;
        return token === 'ETH' ? (selectNativeEthFaucet(bridgeConfig, sourceChainId) ?? undefined) : undefined;
    }
  })();
  const networkName = getChain(sourceChainId)?.name ?? '';

  // A relay row whose job can still execute is in progress, whatever the store says: nothing may sign a second deposit.
  const relayJobOpen = useOpenRelayJob(relay ? bridgeTxId : null);

  const handleConfirm = useCallback(async (): Promise<ConfirmResult> => {
    const pendingRelayDepositId = relaySource === undefined ? undefined : pendingDeposit?.id;
    // A tap that lands once a row exists (Review is still on screen while the Navigator leaves it) changes nothing.
    if (confirming.current || relayJobOpen) {
      fundFlow?.recordActionWithoutProgress();
      return { kind: 'refused' };
    }
    // Fast (Epoch): after a failed attempt the store is 'failed' and
    // executeEVMToMiden requires 'quoted', so re-quote to recover instead of
    // dead-ending until the amount changes. Once re-quoted, the next tap submits.
    if (route === 'epoch' && epochStatus === 'failed') {
      hapticMedium();
      fundFlow?.recordRetry();
      void requote();
      return { kind: 'refused' };
    }
    if (!canConfirmRoute || creatingBridgeRow) {
      fundFlow?.recordActionWithoutProgress();
      return { kind: 'refused' };
    }
    confirming.current = true;
    releaseDepositRef.current = retainDepositAttempt?.();
    setUsdcxSubmissionPending(route === 'usdcx');
    setTokenDrawerOpen(false);
    setSwitchDrawerOpen(false);
    setCreatingBridgeRow(true);
    try {
      hapticMedium();
      // The Miden-side amount in faucet base units: Epoch quotes it, the other
      // two routes deliver what they deposit or burn 1:1 in their own token's scale.
      const expectedAmount = (() => {
        switch (route) {
          case 'agglayer':
            return parseUnits(agglayerAmount.trim(), slowSourceDecimals);
          case 'usdcx':
            return parseUnits(usdcxDepositAmount.trim(), USDCX_DECIMALS);
          case 'epoch':
          default:
            return BigInt(String(epochQuote?.quoteResult.tokenOut ?? '0'));
        }
      })();
      // USDCx is the chain's native asset, so its faucet id is the discovered one.
      const usdcxFaucetId = route === 'usdcx' ? await getNativeAssetId() : '';
      const faucetId = (() => {
        switch (route) {
          case 'epoch':
            return midenUsdc?.faucetId ?? '';
          case 'usdcx':
            return usdcxFaucetId;
          case 'agglayer':
          default:
            return '';
        }
      })();
      const drive = (id: string) => {
        switch (route) {
          case 'agglayer':
            return handleSlowBridge(id);
          case 'usdcx':
            return handleUsdcxDeposit(id).finally(() => setUsdcxSubmissionPending(false));
          case 'epoch':
          default:
            return handleFastBridge(id);
        }
      };
      // The row is born `submitting`; the submission keeps the app-root watcher
      // from resuming it as an orphan while this flow still signs and writes it.
      // Reported around the tracked-transfer creation: that is the point the
      // deposit is accepted, and the catch below absorbs its failure, so a
      // wrapper any further out would read every failure as a success.
      const createTransfer = () =>
        initiateBridgedReceiveTransaction({
          accountId: midenAccount.publicKey,
          amount: expectedAmount,
          faucetId,
          provider: route,
          sourceAddress: evmAddress,
          sourceChainId,
          agglayerRoute: agglayerRecovery,
          // The ERC-20 and, once the registry holds it, its faucet, saved with the row: its delivery is matched by
          // that faucet at its scale, read from the registry later when the testnet bridge registers it on deposit.
          agglayerDelivery:
            route === 'agglayer' && erc20
              ? {
                  originToken: erc20.contractAddress,
                  ...(erc20.delivery ? { faucetId: erc20.delivery.midenFaucetId, scale: erc20.delivery.scale } : {})
                }
              : undefined,
          usdcxSource,
          epochAllocatorUrl: allocatorUrl,
          sourceAmount: depositAmount.trim(),
          sourceSymbol: tokenSymbol,
          outputAmount,
          outputSymbol: outputSymbolFor(route, tokenSymbol, deliveredSymbol ?? ''),
          ...(pendingRelayDepositId === undefined ? {} : { pendingRelayDepositId })
        });
      await assertReviewedEvmWallet(true);
      const txId = await startBridgeReceiveSubmission(
        () => (reportDeposit ? reportDeposit(createTransfer) : createTransfer()),
        drive
      );
      if (!mountedRef.current) return { kind: 'started', txId };
      setBridgeTxId(txId);
      // A relay source follows the row on its own processing step.
      if (relaySource === undefined) navigateTo(ReceiveStep.ShowBridgePageStatus);
      return { kind: 'started', txId };
    } catch (err) {
      console.error('[EvmBridgeDepositScreen] bridge row creation failed', err);
      const failure: DepositError = {
        text: errorMessage(err),
        id: 'raw_bridge_deposit_submit_failed',
        diagnostics: {
          kind: 'bridge_deposit_submit',
          bridgeDepositSubmitProducer: 'handle_confirm_catch',
          bridgeSourceRoute:
            route === 'usdcx' ? (readRecordedBridgeSourceRoute(usdcxSource?.route) ?? 'unrecorded') : 'unrecorded',
          uiFailureKind: classifyUiFailure(err)
        }
      };
      confirming.current = false;
      releaseDepositAttempt();
      if (!mountedRef.current) return { kind: 'failed', error: failure };
      setSlowError(failure);
      setUsdcxSubmissionPending(false);
      setConfirmSettled(count => count + 1);
      return { kind: 'failed', error: failure };
    } finally {
      if (mountedRef.current) setCreatingBridgeRow(false);
    }
    // The drawer setters keep one identity for the life of the screen, so they never make a new callback.
  }, [
    agglayerRecovery,
    agglayerAmount,
    allocatorUrl,
    usdcxSource,
    assertReviewedEvmWallet,
    canConfirmRoute,
    creatingBridgeRow,
    deliveredSymbol,
    depositAmount,
    epochQuote?.quoteResult.tokenOut,
    epochStatus,
    evmAddress,
    handleFastBridge,
    handleSlowBridge,
    handleUsdcxDeposit,
    midenAccount.publicKey,
    midenUsdc,
    navigateTo,
    outputAmount,
    pendingDeposit,
    relayJobOpen,
    relaySource,
    fundFlow,
    reportDeposit,
    releaseDepositAttempt,
    retainDepositAttempt,
    requote,
    route,
    setSwitchDrawerOpen,
    setTokenDrawerOpen,
    sourceChainId,
    erc20,
    slowSourceDecimals,
    tokenSymbol,
    usdcxDepositAmount
  ]);

  const gateEpochWithdrawal = useEpochWithdrawalGate({
    t,
    route,
    token,
    tokenLabel,
    evmAddress,
    evmUsdc,
    allocatorUrl,
    usdcxAvailable,
    fastAvailability,
    slowAvailability,
    handleRouteChange,
    requote
  });

  return {
    ...form,
    ...fees,
    ...balances,
    ...epoch,
    ...circle,
    t,
    navigateTo,
    goBack,
    cardStack,
    activeRoute,
    epochStatus,
    epochFlow,
    epochQuote,
    epochError,
    epochWalletReply,
    resetEpoch,
    confirming,
    mountedRef,
    releaseDepositAttempt,
    assertReviewedEvmWallet,
    setConfirmSettled,
    relay,
    relayStep,
    setRelayStep,
    slowStatus,
    setSlowStatus,
    slowError,
    setSlowError,
    bridgeTxId,
    setBridgeTxId,
    creatingBridgeRow,
    usdcxSubmissionPending,
    awaitingNextConfirmation,
    debouncedAmount,
    onRouteStep,
    quoteToken,
    canQuoteEpoch,
    minTokenOut,
    currentFastQuote,
    setupToken,
    typedUnits,
    amountExceedsBalance,
    depositPrice,
    capVerdict,
    capHold,
    capHoldError,
    capHoldNotice,
    capHoldErrorId,
    setupReady,
    fastReady,
    usdcxFeeHoldNotice,
    canConfirmRoute,
    quotedDeposit,
    depositAmount,
    outputAmount,
    bridgeNetwork,
    outputFaucetId,
    networkName,
    relayJobOpen,
    handleConfirm,
    gateEpochWithdrawal
  };
}

/**
 * Tells the flow that holds the screen the chain, token, amount and step each time one of them changes. Both screens
 * run it, at the place where the screen ran it before the split.
 */
export function useDepositFormReport(
  onFormChange: ((form: RelayFormReport) => void) | undefined,
  sourceChainId: number,
  token: DepositToken,
  amount: string,
  relayStep: RelayStep
): void {
  // The selection, for the flow that holds this screen: it quotes the other routes of the pair, and hands the
  // selection over with a pick of one of them.
  useEffect(() => {
    onFormChange?.({ chainId: sourceChainId, token, amount, step: relayStep });
  }, [amount, onFormChange, relayStep, sourceChainId, token]);
}
