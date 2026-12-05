import React, { useCallback, useMemo } from 'react';

import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk';
import { formatUnits } from 'viem';

import { ReceiveStep } from 'app/pages/Receive/steps';
import { formatMoneyAmount } from 'app/templates/history/transactionUtils';
import { Navigator, Route } from 'components/Navigator';
import { NetworkModeBanner, NetworkNamedByShell } from 'components/NetworkModeBanner';
import { PageHeader } from 'components/PageHeader';
import { evmToMidenMinTokenOut } from 'lib/epoch';
import { priceSymbolFor } from 'lib/miden/swap/tokens';
import { hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { quotedPrice } from 'lib/prices/binance';
import { evmQuote } from 'lib/prices/evm';
import { evmUsdcLabel } from 'lib/remote-config/token-labels';
import { selectNativeEthFaucet } from 'lib/remote-config/values';
import { CIRCLE_USDC_SYMBOL } from 'lib/usdcx/constant';
import { chromeExtensionWalletConnectId } from 'lib/walletconnect/identity';
import { Route as RouteStep } from 'screens/send-flow/Route';

import { EMPTY_BALANCE } from './deposit-balance-stamps';
import type { DepositError, EvmBridgeDepositScreenProps } from './deposit-screen-types';
import { EvmBridgeDepositForm } from './EvmBridgeDepositForm';
import { EvmBridgeDepositReview } from './EvmBridgeDepositReview';
import { EvmBridgeDepositStatus } from './EvmBridgeDepositStatus';
import { EvmBridgeNetworkDrawer } from './EvmBridgeNetworkDrawer';
import { type DepositEpochRow, type DepositErc20Row, EvmBridgeTokenDrawer } from './EvmBridgeTokenDrawer';
import { EvmBridgeUsdcxRoute } from './EvmBridgeUsdcxRoute';
import { EvmSwitchWalletDrawer } from './EvmSwitchWalletDrawer';
import { useDepositCore, useDepositFormReport } from './useDepositCore';

/**
 * The connect-wallet deposit screen: an external wallet (native Reown or wagmi) is the source, and the Navigator steps
 * form, route, review and status run the deposit.
 */
export const WalletDepositScreen: React.FC<EvmBridgeDepositScreenProps> = props => {
  const {
    evmAddress,
    relaySource,
    midenAccount,
    onConnectAnother,
    onOtherChain,
    onClose,
    onExit = onClose,
    onFormChange
  } = props;
  const core = useDepositCore(props);
  const {
    t,
    navigateTo,
    goBack,
    cardStack,
    activeRoute,
    epochStatus,
    epochFlow,
    epochQuote,
    epochError,
    confirming,
    relayStep,
    slowStatus,
    slowError,
    bridgeTxId,
    creatingBridgeRow,
    usdcxSubmissionPending,
    awaitingNextConfirmation,
    token,
    route,
    amount,
    bridgeConfig,
    sourceNetworks,
    sourceChainId,
    usdcxSource,
    usdPrices,
    nativeUsdFaucetId,
    agglayerChain,
    agglayerChainId,
    agglayerRecovery,
    epochTokens,
    circleOffered,
    sharedFastToken,
    fastKey,
    fastNative,
    depositTokens,
    holdings,
    offeredErc20s,
    erc20Label,
    tokenSymbol,
    tokenLabel,
    epochArrivingName,
    arrivingName,
    usdcDecimals,
    evmUsdc,
    midenUsdc,
    ownRowCarries,
    configuredFastAvailability,
    slowAvailability,
    fastAvailability,
    tokenDrawerOpen,
    setTokenDrawerOpen,
    networkDrawerOpen,
    setNetworkDrawerOpen,
    switchDrawerOpen,
    setSwitchDrawerOpen,
    handleAmountChange,
    handleTokenSelect,
    handleOpenSwitchDrawer,
    handleOpenTokenDrawer,
    handleOpenNetworkDrawer,
    handleNetworkSelect,
    handleRouteChange,
    sourceTokenAddress,
    epochBalances,
    usdcBalance,
    circleUsdcBalance,
    ethBalance,
    erc20Balances,
    selectedBalance,
    balanceUnreadable,
    quotedTokenIn,
    usdcxQuotedFee,
    setupToken,
    amountExceedsBalance,
    capHold,
    capHoldNotice,
    capHoldErrorId,
    setupReady,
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
  } = core;

  // The drawer may have been open since before the tap.
  const handleConnectAnother = useCallback(() => {
    if (confirming.current) return;
    onConnectAnother?.();
  }, [confirming, onConnectAnother]);

  // The same guard as the wallet switch: a deposit that is in confirmation keeps the screen.
  const handleOtherChain = useCallback(() => {
    if (confirming.current) return;
    onOtherChain?.();
  }, [confirming, onOtherChain]);

  // What the Review hero prints; its fiat prices this figure, not the exact quote.
  const reviewAmount = quotedDeposit
    ? formatMoneyAmount(quotedDeposit, 'pays', tokenSymbol)
    : formatMoneyAmount(amount, 'typed');
  // The Fast fee in US dollars: what goes in less what comes out. USDC in and USDCx out are both at par; any other
  // token is valued at the feed's price on each side, and the fee is not shown while either side has none.
  const fastInputPrice =
    fastKey === 'USDC' ? 1 : evmQuote(usdPrices, evmUsdc?.chainId, evmUsdc?.address, bridgeConfig)?.price;
  const fastOutputPrice =
    fastKey === 'USDC' || !midenUsdc
      ? 1
      : quotedPrice(usdPrices, priceSymbolFor(midenUsdc.faucetId, midenUsdc.symbol))?.price;
  const fastFeeUsd = useMemo(() => {
    const rawIn = epochQuote?.quoteResult.tokenIn;
    const rawOut = epochQuote?.quoteResult.tokenOut;
    if (!rawIn || !rawOut || !midenUsdc || fastInputPrice === undefined || fastOutputPrice === undefined) {
      return undefined;
    }
    try {
      const input = parseFloat(formatUnits(BigInt(String(rawIn)), usdcDecimals)) * fastInputPrice;
      const output = parseFloat(formatUnits(BigInt(String(rawOut)), midenUsdc.decimals)) * fastOutputPrice;
      if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
      return Math.max(0, input - output);
    } catch {
      return undefined;
    }
  }, [
    epochQuote?.quoteResult.tokenIn,
    epochQuote?.quoteResult.tokenOut,
    midenUsdc,
    usdcDecimals,
    fastInputPrice,
    fastOutputPrice
  ]);
  const displayedError: DepositError | null =
    route === 'epoch' && epochFlow === 'evm-to-miden'
      ? epochError == null
        ? null
        : { text: epochError, id: 'raw_bridge_deposit_failed' }
      : slowError;
  const error = displayedError?.text;
  const errorId = displayedError?.id;

  // Every route step holds Confirm on the selected balance, which can be re-read while the step is up: picking Slow
  // moves it to the AggLayer chain's, and another wallet or chain re-reads it. While that read is pending or failed, or
  // short of the typed amount, the step says so as the amount step would. One value for every step, so none drifts.
  const balanceHoldNotice = (() => {
    if (selectedBalance.loading) return t('loading');
    return selectedBalance.error ?? (amountExceedsBalance ? t('amountMustBeLessThanBalance') : capHoldNotice);
  })();

  // Fast/Slow hint below the cards. A typed amount the balance covers can still quote a Fast deposit, fee included,
  // above it; fastReady then holds Confirm, and this says why.
  const routeNotice = (() => {
    if (balanceHoldNotice) return balanceHoldNotice;
    const balance = usdcBalance.value;
    const quoteForAmount =
      route === 'epoch' &&
      epochFlow === 'evm-to-miden' &&
      epochStatus === 'quoted' &&
      !!epochQuote &&
      !!midenUsdc &&
      epochQuote.params.minTokenOut === evmToMidenMinTokenOut(amount, midenUsdc.decimals);
    if (!quoteForAmount || quotedTokenIn === null || balance === null || quotedTokenIn <= balance) return undefined;
    // The deposit as the Review shows it, rounded up, and the balance rounded down, so the two never read as equal.
    return t('fastQuoteAboveBalanceNotice', {
      deposit: reviewAmount,
      balance: formatMoneyAmount(formatUnits(balance, usdcDecimals), 'receives', tokenSymbol),
      token: tokenLabel
    });
  })();

  // Review-step confirm state: spin while the submit is signing, and block
  // re-submits once it's in flight / done.
  const submitting = creatingBridgeRow || (route === 'epoch' ? epochStatus === 'signing' : slowStatus === 'signing');
  const submitted =
    route === 'epoch' ? epochStatus === 'pending' || epochStatus === 'done' : slowStatus === 'submitted';
  // Allow a retry tap after a failed Fast attempt (wrong chain / reject / intent
  // error) so the Review isn't a dead-end — handleConfirm re-quotes to recover.
  const fastRetryable =
    route === 'epoch' && fastKey !== null && epochFlow === 'evm-to-miden' && epochStatus === 'failed' && !relayJobOpen;
  const reviewCanConfirm = (canConfirmRoute || (fastRetryable && !capHold)) && !submitting && !submitted;
  // Relabel Confirm → Retry after a failed Fast attempt (the tap re-quotes).
  const reviewConfirmLabel = fastRetryable ? t('retry') : undefined;

  const handleContinue = useCallback(() => {
    if (!setupReady) return;
    hapticMedium();
    navigateTo(ReceiveStep.ShowBridgePageRoute);
  }, [navigateTo, setupReady]);

  const handleHeaderBack = useCallback(() => {
    if (usdcxSubmissionPending) return;
    if (cardStack.length > 1) {
      goBack();
      return;
    }
    onClose();
  }, [cardStack.length, goBack, onClose, usdcxSubmissionPending]);

  // From the Route step: proceed to Review (once the route is confirmable) rather
  // than submitting directly. The Review step's Confirm runs handleConfirm.
  const handleContinueToReview = useCallback(() => {
    if (!canConfirmRoute) return;
    hapticMedium();
    navigateTo(ReceiveStep.ShowBridgePageReview);
  }, [canConfirmRoute, navigateTo]);

  const renderDepositStep = useCallback(
    (activeRoute: Route) => {
      switch (activeRoute.name) {
        case ReceiveStep.ShowBridgePageStatus:
          return bridgeTxId ? (
            <EvmBridgeDepositStatus
              txId={bridgeTxId}
              newSubmissionTxId={bridgeTxId}
              onDone={onClose}
              submissionPending={usdcxSubmissionPending}
              awaitingNextConfirmation={awaitingNextConfirmation}
            />
          ) : null;
        case ReceiveStep.ShowBridgePageReview:
          return (
            <EvmBridgeDepositReview
              amount={reviewAmount}
              symbol={tokenSymbol}
              label={tokenLabel}
              sourceQuote={evmQuote(usdPrices, sourceChainId, sourceTokenAddress, bridgeConfig)}
              outputFaucetId={outputFaucetId}
              deliveredSymbol={route === 'epoch' ? epochArrivingName : undefined}
              route={route}
              outputAmount={formatMoneyAmount(outputAmount, 'typed')}
              fee={usdcxQuotedFee}
              networkName={networkName}
              networkId={bridgeNetwork?.id}
              destinationName={midenAccount.name}
              sourceChainId={sourceChainId}
              extensionId={typeof window !== 'undefined' ? chromeExtensionWalletConnectId(window.location) : undefined}
              promptAmount={depositAmount.trim()}
              nativeSource={(route === 'agglayer' && token === 'ETH') || (route === 'epoch' && fastNative)}
              epochResourceLockRequired={epochQuote?.quoteResult.resourceLockRequired}
              epochQuoteTransactions={epochQuote?.quoteResult.transactions}
              promptContract={
                route === 'epoch'
                  ? COMPACT_ADDRESS[sourceChainId]
                  : route === 'agglayer'
                    ? agglayerRecovery?.contractAddress
                    : usdcxSource?.route === 'xreserve'
                      ? usdcxSource.xReserve
                      : usdcxSource?.tokenMessengerWithFees
              }
              usdcxExecutor={usdcxSource?.route === 'cctp-executor'}
              // The guide describes the prompts of an external wallet: a relay source signs with no prompt.
              walletPromptGuide={relaySource === undefined}
              youReceiveLoading={route === 'epoch' && epochStatus === 'quoting'}
              isSubmitting={submitting}
              canConfirm={reviewCanConfirm}
              confirmLabel={reviewConfirmLabel}
              error={error ?? usdcxFeeHoldNotice ?? capHoldNotice}
              errorId={
                error != null ? errorId : usdcxFeeHoldNotice ? 'usdcxDepositFeeAboveBalance' : (capHoldErrorId ?? null)
              }
              onConfirm={handleConfirm}
              onBack={handleHeaderBack}
            />
          );
        case ReceiveStep.ShowBridgePageRoute:
          // Circle's USDC takes Circle, or Fast where an Epoch token names the same contract; any other token picks
          // between Fast and Slow.
          if (token === 'CIRCLE_USDC') {
            return (
              <EvmBridgeUsdcxRoute
                confirmDisabled={!canConfirmRoute}
                onConfirm={handleContinueToReview}
                onSelectCircle={() => handleRouteChange('usdcx')}
                fast={
                  sharedFastToken
                    ? {
                        selected: route === 'epoch',
                        onSelect: () => handleRouteChange('epoch'),
                        availability: configuredFastAvailability,
                        feeUsd: fastFeeUsd,
                        loading: route === 'epoch' && epochStatus === 'quoting',
                        notice: route === 'epoch' ? routeNotice : undefined
                      }
                    : undefined
                }
                sourceChainId={sourceChainId}
                fee={usdcxQuotedFee === undefined ? undefined : t('usdcxForwardFee', { fee: usdcxQuotedFee })}
                notice={
                  balanceHoldNotice ??
                  usdcxFeeHoldNotice ??
                  (usdcxSource?.route === 'cctp-executor'
                    ? t('usdcxExecutorRouteNotice', {
                        source: usdcxSource.chain.name,
                        target: usdcxSource.target.chain.name
                      })
                    : undefined)
                }
              />
            );
          }
          return (
            <RouteStep
              accent="receive"
              route={route}
              onRouteChange={handleRouteChange}
              fastFeeUsd={fastFeeUsd}
              fastQuoteLoading={route === 'epoch' && epochStatus === 'quoting'}
              notice={routeNotice}
              confirmDisabled={!canConfirmRoute}
              onConfirm={handleContinueToReview}
              fastFeature="fastBridgeIn"
              fastAvailability={fastAvailability}
              slowFeature="bridgeIn"
              slowAvailability={slowAvailability}
            />
          );
        case ReceiveStep.ShowBridgePageTakeAmount:
        default:
          return (
            <EvmBridgeDepositForm
              token={setupToken}
              balanceUnreadable={balanceUnreadable}
              logoFaucetId={outputFaucetId}
              network={bridgeNetwork}
              tokenLabel={tokenLabel}
              arrivingName={arrivingName}
              destinationName={midenAccount.name}
              amount={amount}
              isValidAmount={setupReady}
              error={
                amountExceedsBalance
                  ? 'amountMustBeLessThanBalance'
                  : (error ?? selectedBalance.error ?? capHoldNotice ?? undefined)
              }
              errorId={
                amountExceedsBalance
                  ? 'amountMustBeLessThanBalance'
                  : error != null
                    ? errorId
                    : selectedBalance.error != null
                      ? selectedBalance.errorId
                      : capHoldErrorId
              }
              errorDiagnostics={
                !amountExceedsBalance && error == null && selectedBalance.error != null
                  ? selectedBalance.errorDiagnostics
                  : undefined
              }
              evmAddress={evmAddress}
              onAmountChange={handleAmountChange}
              onSelectToken={handleOpenTokenDrawer}
              onSelectNetwork={handleOpenNetworkDrawer}
              // The wallet pill names an external wallet: a relay source has none to show or switch.
              onSwitch={relaySource ? undefined : handleOpenSwitchDrawer}
              onContinue={handleContinue}
            />
          );
      }
    },
    [
      amount,
      amountExceedsBalance,
      usdPrices,
      sourceTokenAddress,
      outputFaucetId,
      epochArrivingName,
      fastNative,
      token,
      bridgeConfig,
      agglayerRecovery?.contractAddress,
      depositAmount,
      epochQuote?.quoteResult.resourceLockRequired,
      epochQuote?.quoteResult.transactions,
      awaitingNextConfirmation,
      balanceHoldNotice,
      capHoldNotice,
      capHoldErrorId,
      bridgeTxId,
      reviewAmount,
      error,
      errorId,
      evmAddress,
      midenAccount.name,
      epochStatus,
      fastAvailability,
      sharedFastToken,
      configuredFastAvailability,
      fastFeeUsd,
      handleAmountChange,
      handleConfirm,
      handleContinue,
      handleContinueToReview,
      handleOpenNetworkDrawer,
      handleOpenSwitchDrawer,
      handleOpenTokenDrawer,
      bridgeNetwork,
      relaySource,
      usdcxSource,
      t,
      handleRouteChange,
      route,
      routeNotice,
      usdcxFeeHoldNotice,
      usdcxQuotedFee,
      canConfirmRoute,
      outputAmount,
      networkName,
      sourceChainId,
      submitting,
      usdcxSubmissionPending,
      handleHeaderBack,
      reviewCanConfirm,
      reviewConfirmLabel,
      onClose,
      setupToken,
      balanceUnreadable,
      selectedBalance.error,
      selectedBalance.errorId,
      selectedBalance.errorDiagnostics,
      setupReady,
      slowAvailability,
      tokenSymbol,
      tokenLabel,
      arrivingName
    ]
  );

  const renderStep = useCallback(
    (step: Route) => {
      const content = renderDepositStep(step);
      const checksWithdrawal =
        step.name === ReceiveStep.ShowBridgePageRoute || step.name === ReceiveStep.ShowBridgePageReview;
      return checksWithdrawal ? gateEpochWithdrawal(content) : content;
    },
    [gateEpochWithdrawal, renderDepositStep]
  );

  useDepositFormReport(onFormChange, sourceChainId, token, amount, relayStep);

  // `onExit` is in the list because the single screen before the split listed the relay back handler, which changes
  // with it: the handler registers again at the same times as before.
  useMobileBackHandler(() => {
    if (usdcxSubmissionPending) return true;
    if (activeRoute?.name === ReceiveStep.ShowBridgePageStatus) {
      onClose();
      return true;
    }
    if (cardStack.length > 1) {
      goBack();
      return true;
    }
    onClose();
    return true;
  }, [activeRoute?.name, cardStack.length, goBack, onClose, onExit, usdcxSubmissionPending]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-app-bg text-ink">
      {/* This flow commits value, so it names the network once, here, for every step. The review
          step renders through `ReviewLayout`, which carries a banner of its own; wrapping the
          steps below tells it to stand down, so the pair cannot both be up.
          Suppressing it with a step condition instead is what shipped first, and it is wrong:
          `activeRoute` is live state read outside `AnimatePresence`, so on the way back from
          review this banner mounted while the exiting card still had ReviewLayout's, and on the
          way forward neither was up for the length of the transition. */}
      <NetworkModeBanner />
      {activeRoute?.name !== ReceiveStep.ShowBridgePageStatus && (
        <div className="shrink-0 px-4">
          <PageHeader title={t('bridgeInTitle')} onBack={usdcxSubmissionPending ? undefined : handleHeaderBack} />
        </div>
      )}
      <NetworkNamedByShell>
        <Navigator renderRoute={renderStep} />
      </NetworkNamedByShell>
      <EvmBridgeTokenDrawer
        open={tokenDrawerOpen}
        onOpenChange={setTokenDrawerOpen}
        selected={token}
        chainId={sourceChainId}
        circleUsdcAddress={usdcxSource?.usdc}
        // The picked chain's tokens: Circle USDC where it is Circle's source, ETH and the registered ERC-20s where it is
        // the AggLayer chain, and every token its Epoch route takes. An Epoch token that names the same contract as
        // Circle's USDC or AggLayer's native ETH is that row, and Epoch is its other route.
        ethBalance={agglayerChain ? ethBalance.formatted : undefined}
        ethBalanceValue={ethBalance.value}
        ethLoading={ethBalance.loading}
        ethFaucetId={selectNativeEthFaucet(bridgeConfig, agglayerChainId) ?? undefined}
        circleUsdcBalance={circleOffered ? circleUsdcBalance.formatted : undefined}
        circleUsdcBalanceValue={circleUsdcBalance.value}
        circleUsdcFaucetId={nativeUsdFaucetId ?? undefined}
        epochRows={epochTokens.flatMap((candidate): DepositEpochRow[] => {
          if (ownRowCarries(candidate)) return [];
          const balance = epochBalances[candidate.key] ?? EMPTY_BALANCE;
          return [
            {
              key: candidate.key,
              address: candidate.address,
              midenFaucetId: candidate.midenFaucetId,
              name: candidate.key === 'USDC' ? evmUsdcLabel(bridgeConfig, candidate.symbol) : candidate.symbol,
              balance: balance.formatted,
              value: balance.value,
              loading: balance.loading
            }
          ];
        })}
        circleUsdcLabel={CIRCLE_USDC_SYMBOL}
        circleUsdcLoading={circleUsdcBalance.loading}
        erc20Rows={
          agglayerChain
            ? offeredErc20s.map((candidate): DepositErc20Row => {
                const balance = erc20Balances[candidate.contractAddress] ?? EMPTY_BALANCE;
                return {
                  token: candidate,
                  name: erc20Label(candidate),
                  balance: balance.formatted,
                  value: balance.value,
                  loading: balance.loading
                };
              })
            : undefined
        }
        // A failed list read, of the document's tokens or of the wallet's holdings, is said, not shown as a shorter
        // list; while the snapshot loads it is only pending.
        erc20Unavailable={
          agglayerChain !== null &&
          ((depositTokens === null && bridgeConfig.status !== 'loading') || holdings.status === 'error')
        }
        erc20ListLoading={agglayerChain !== null && holdings.status === 'loading'}
        onSelect={handleTokenSelect}
      />
      <EvmBridgeNetworkDrawer
        open={networkDrawerOpen}
        onOpenChange={setNetworkDrawerOpen}
        networks={sourceNetworks}
        selected={bridgeNetwork}
        onSelect={handleNetworkSelect}
      />
      {relaySource === undefined && (
        <EvmSwitchWalletDrawer
          open={switchDrawerOpen}
          onOpenChange={setSwitchDrawerOpen}
          address={evmAddress}
          ethBalance={ethBalance.formatted}
          ethLoading={ethBalance.loading}
          onConnectAnother={handleConnectAnother}
          onOtherChain={onOtherChain === undefined ? undefined : handleOtherChain}
        />
      )}
    </div>
  );
};
