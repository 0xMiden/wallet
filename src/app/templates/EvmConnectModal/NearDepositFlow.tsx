import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Clipboard } from '@capacitor/clipboard';
import { useTranslation } from 'react-i18next';

import type { ReportDeposit } from 'app/hooks/useFundTelemetry';
import { usePageActive } from 'app/layouts/page-active';
import { NetworkModeBanner, NetworkNamedByShell } from 'components/NetworkModeBanner';
import { PageHeader } from 'components/PageHeader';
import { useAccount } from 'lib/miden/front';
import { tokenQuote, priceSymbolFor } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { requestOneClickQuote } from 'lib/one-click/client';
import { persistNearIntentsDeposit } from 'lib/one-click/tracking';
import type {
  NearIntentsCatalog,
  NearIntentsConfig,
  OneClickQuoteRequest,
  OneClickQuoteResponse
} from 'lib/one-click/types';
import { isExtension, isMobile } from 'lib/platform';
import { quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import type { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { navigate } from 'lib/woozie';
import { DepositAmountView } from 'screens/deposit-flow/DepositAmountView';
import { DepositReviewView } from 'screens/deposit-flow/DepositReviewView';
import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';
import { DepositTokenSheet } from 'screens/deposit-flow/DepositTokenSheet';
import { DepositField, DepositNotice } from 'screens/deposit-flow/parts';
import type { DepositAmountValue, DepositLayout } from 'screens/deposit-flow/types';
import { resolveSelection } from 'screens/near-intents-flow/chains';
import { isPreviewRefundAddress } from 'screens/near-intents-flow/preview-refund';
import { nearIntentsQuoteExpired, quoteFailureCategory } from 'screens/near-intents-flow/useNearIntentsQuote';
import { approxFiatAmount } from 'screens/send-flow/amount-format';

import { useBridgeInBalanceCap } from './bridge-in-balance-cap';
import type { RelayHandover } from './deposit-handover';
import { type DepositPair, type DepositPairs, firstNearPair, nearPairId } from './deposit-pairs';
import {
  arrivalKeyOf,
  rankRouteOptions,
  relayRouteNameKey,
  relayRouteOfId,
  routeUnavailableKey
} from './deposit-routes';
import {
  isNearNoLiquidity,
  isUsableRefundAddress,
  nearCapInput,
  nearFeeOf,
  nearQuoteDeadline,
  nearQuoteFee,
  nearQuoteReceived,
  nearQuoteRouteKey,
  nearRouteOption,
  quoteUsdOf
} from './near-deposit';
import { useNearDepositQuote } from './useNearDepositQuote';

/** The amount a review shows while its quote refreshes. */
const ZERO_AMOUNT: DepositAmountValue = { amount: '0' };

/** What the relay screen knew when NEAR Intents was picked in its list of routes, for the amount it had typed. */
export interface NearRoutePick {
  relayRoutes: readonly DepositRouteOption[];
  quote: OneClickQuoteResponse | undefined;
}

export interface NearDepositFlowProps {
  config: NearIntentsConfig;
  catalog: NearIntentsCatalog;
  /** The Miden account that receives the deposit. */
  midenAccount: WalletAccount;
  /** The token sheet: the union of the relay and the NEAR Intents pairs (`depositPairs`). */
  pairs: DepositPairs;
  /** The pair to open on: a pair that NEAR Intents serves. Absent or unknown: the first such pair. */
  initialPairId?: string;
  /** The typed amount to open on, decimal text. */
  initialAmount: string;
  /** The flow opens from a pick in the list of routes: it shows the numbers of that list until it has its own. */
  picked?: NearRoutePick;
  reportDeposit?: ReportDeposit;
  /**
   * Hands the flow to the relay screen: a pick of a relay route in the list of routes, or of a pair that the relay serves
   * in the token sheet.
   */
  onRelay: (handover: RelayHandover) => void;
  /** Back from the amount step: leaves the flow. */
  onClose: () => void;
}

/** The pair that the flow shows: the pair with this id when NEAR Intents serves it, else the first such pair. */
function nearPairOf(pairs: DepositPairs, id: string | undefined): DepositPair | undefined {
  return (
    pairs.pairs.find(pair => pair.near !== undefined && (pair.option.id === id || nearPairId(pair.near) === id)) ??
    firstNearPair(pairs)
  );
}

/**
 * The relay rows of the list of routes, for a pair that the relay also serves. This flow prices only NEAR Intents, so
 * it knows what a relay route gives only for the amount that the relay screen handed over (`known`).
 */
function relayRouteRows(
  pair: DepositPair,
  known: readonly DepositRouteOption[] | undefined,
  t: (key: string) => string
): DepositRouteOption[] {
  const relay = pair.relay;
  if (relay === undefined) return [];
  return relay.routes.map(route => {
    const row = known?.find(candidate => candidate.id === route);
    return {
      id: route,
      name: t(relayRouteNameKey(route)),
      arrivesIn: t(arrivalKeyOf(route, relay.chainId)),
      received: row?.received,
      unavailable: row?.unavailable,
      selected: false
    };
  });
}

/**
 * The NEAR Intents route of the Deposit flow (the mock-up's route `N`): the amount step and the review with the views
 * of the relay routes, from the real 1Click quote. The slide asks for the deposit quote, saves the tracking row and opens
 * the deposit address page of that row (`/receive/near-intents/<rowId>`).
 */
export const NearDepositFlow: React.FC<NearDepositFlowProps> = ({
  config,
  catalog,
  midenAccount,
  pairs,
  initialPairId,
  initialAmount,
  picked,
  reportDeposit,
  onRelay,
  onClose
}) => {
  const { t } = useTranslation();
  const { publicKey } = useAccount();
  const pageActive = usePageActive();
  const layout: DepositLayout = isExtension() ? 'extension' : 'mobile';

  const [pairId, setPairId] = useState(() => {
    const selection = nearPairOf(pairs, initialPairId)?.near;
    return selection && nearPairId(selection);
  });
  const [amount, setAmount] = useState(initialAmount);
  const [refundInput, setRefundInput] = useState('');
  const [step, setStep] = useState<'amount' | 'review'>('amount');
  const [routePickedConsumed, setRoutePickedConsumed] = useState(false);
  const [tokenSheetOpen, setTokenSheetOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [submittedPreview, setSubmittedPreview] = useState<{
    quote: OneClickQuoteResponse;
    routeKey: string;
    isCurrent: () => boolean;
  }>();
  const [slideResetKey, setSlideResetKey] = useState(0);

  const pair = nearPairOf(pairs, pairId);
  const route = useMemo(
    () => (pair?.near === undefined ? undefined : resolveSelection(catalog, pair.near)),
    [catalog, pair?.near]
  );
  const addressKind = route?.chain.addressKind;

  // The refund address is always the one the user types, on an EVM chain too. The wallet never fills in an address
  // of the account.
  const typedRefundUsable = addressKind !== undefined && isUsableRefundAddress(addressKind, refundInput);
  const refundTo = typedRefundUsable ? refundInput.trim() : undefined;
  const refundError = refundInput.trim() !== '' && !typedRefundUsable;
  useUserVisibleError(refundError ? 'invalidAddress' : null, 'field');

  const quoteState = useNearDepositQuote({
    config,
    route,
    amount,
    refundTo,
    recipient: publicKey,
    active: pageActive && !submitting
  });
  const { quote, request, amountUnits } = quoteState;
  const tokenPrices = useWalletStore(state => state.tokenPrices);
  const requestRef = useRef<OneClickQuoteRequest | undefined>(request);
  requestRef.current = request;

  const capInput = nearCapInput(quote);
  const capVerdict = useBridgeInBalanceCap({
    accountPublicKey: midenAccount.publicKey,
    depositAmount: capInput.depositAmount,
    depositPriceUsd: capInput.depositPriceUsd,
    depositPricePending: false
  });
  const capHold = capVerdict.state !== 'none' && capVerdict.state !== 'clear';
  const quoteFailed = request !== undefined && quoteState.error !== undefined && !quoteState.loading;
  const quoteNoticeError = quoteFailed && step === 'amount' ? quoteState.error : undefined;
  useUserVisibleError(
    quoteNoticeError !== undefined ? 'oneClickQuoteUnavailable' : null,
    'notice',
    undefined,
    quoteNoticeError !== undefined
      ? { kind: 'one_click_quote', oneClickQuoteFailure: quoteFailureCategory(quoteNoticeError) }
      : undefined
  );
  useUserVisibleError(submitFailed ? 'oneClickSubmitFailed' : null, 'notice');

  const quoteUsable = quote !== undefined && !nearIntentsQuoteExpired(quote);
  const canReview = quoteUsable && refundTo !== undefined && !capHold;
  const canSubmit = canReview && !submitting;

  // A submit runs for the account, network and RPC of its start, and only while the flow is the page on screen.
  const activeAccount = useRef(publicKey);
  activeAccount.current = publicKey;
  const activePage = useRef(pageActive);
  activePage.current = pageActive;
  const networkName = getEffectiveNetworkName();
  const rpcUrl = getEffectiveRpcUrl();
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const submissionGenRef = useRef(0);
  const submissionAbort = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submissionGenRef.current += 1;
      submissionAbort.current?.abort();
    };
  }, []);
  const beginSubmission = useCallback(() => {
    const gen = ++submissionGenRef.current;
    submissionAbort.current?.abort();
    const controller = new AbortController();
    submissionAbort.current = controller;
    return {
      signal: controller.signal,
      networkName,
      isCurrent: () =>
        mountedRef.current &&
        activePage.current &&
        submissionGenRef.current === gen &&
        !controller.signal.aborted &&
        activeAccount.current === publicKey &&
        getEffectiveNetworkName() === networkName &&
        getEffectiveRpcUrl() === rpcUrl
    };
  }, [publicKey, networkName, rpcUrl]);
  // A change of the account, the network, the RPC or the page on screen ends the submit that is out: its request is
  // aborted, a late answer saves and opens nothing, and the flow leaves its submitting state and puts the slide back
  // (a completed slide takes no second confirmation until its reset key changes), so the review can be used or left.
  // The Receive form this flow replaces reset the same way.
  useEffect(() => {
    submittingRef.current = false;
    setSubmitting(false);
    setSlideResetKey(count => count + 1);
    return () => {
      submissionGenRef.current += 1;
      submissionAbort.current?.abort();
      submissionAbort.current = undefined;
    };
  }, [publicKey, networkName, rpcUrl, pageActive]);

  // The slide on Review: the deposit quote, the tracking row, then the deposit address page of that row. This is the
  // submit of the NEAR Intents Receive form: the quote and the row are checked by `requestOneClickQuote` and
  // `persistNearIntentsDeposit`.
  const submit = useCallback(async () => {
    const resetSlide = () => setSlideResetKey(count => count + 1);
    const current = requestRef.current;
    // A deposit quote must carry the refund address of the user, never a preview placeholder.
    if (
      !activePage.current ||
      !current ||
      !route ||
      !publicKey ||
      submittingRef.current ||
      isPreviewRefundAddress(current.refundTo)
    ) {
      resetSlide();
      return;
    }
    const { token, output } = route;
    const faucetId = output.faucetId;
    const submission = beginSubmission();
    setSubmittedPreview(quote && { quote, routeKey: nearQuoteRouteKey(current), isCurrent: submission.isCurrent });
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitFailed(false);
    const depositRequest: OneClickQuoteRequest = { ...current, deadline: nearQuoteDeadline() };
    const isCurrent = () => {
      const latest = requestRef.current;
      return submission.isCurrent() && !!latest && nearQuoteRouteKey(latest) === nearQuoteRouteKey(depositRequest);
    };
    const prepareDeposit = async () => {
      if (!faucetId) throw new Error('The Miden output token has no faucet id');
      const depositQuote = await requestOneClickQuote(config, depositRequest, false, undefined, submission.signal);
      // The route, the account, the network or the RPC changed while the quote was on its way: no orphan row.
      if (!isCurrent()) return;
      return persistNearIntentsDeposit({
        request: depositRequest,
        quote: depositQuote,
        config,
        network: submission.networkName,
        accountId: publicKey,
        accountAddress: publicKey,
        originAsset: token.asset,
        destinationAsset: output,
        faucetId
      });
    };
    try {
      const rowId = await (reportDeposit ? reportDeposit(prepareDeposit, isCurrent) : prepareDeposit());
      if (!submission.isCurrent()) return;
      if (!isCurrent() || rowId === undefined) {
        resetSlide();
        return;
      }
      navigate(`/receive/near-intents/${encodeURIComponent(rowId)}`);
    } catch (error) {
      if (!submission.isCurrent()) return;
      if (isCurrent()) {
        console.warn('[NearDepositFlow] the deposit address request failed', error);
        setSubmitFailed(true);
      }
      resetSlide();
    } finally {
      if (submission.isCurrent()) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [beginSubmission, config, publicKey, quote, reportDeposit, route]);

  const back = useCallback(() => {
    if (submittingRef.current) return;
    if (step === 'review') {
      setStep('amount');
      setSubmitFailed(false);
      return;
    }
    onClose();
  }, [onClose, step]);
  useMobileBackHandler(() => {
    back();
    return true;
  }, [back]);

  const handleReview = useCallback(() => {
    if (!canReview) return;
    hapticMedium();
    setRoutePickedConsumed(true);
    setSubmitFailed(false);
    setSlideResetKey(count => count + 1);
    setStep('review');
  }, [canReview]);

  const handleTokenPick = useCallback(
    (id: string) => {
      setTokenSheetOpen(false);
      if (id === pair?.option.id) return;
      const next = pairs.pairs.find(candidate => candidate.option.id === id);
      if (next === undefined) return;
      // A pair that the relay serves takes a relay route first (the mock-up's `pick(…, 'AEN')`).
      if (next.relay !== undefined) {
        onRelay({ pairId: id, amount });
        return;
      }
      if (next.near === undefined) return;
      const nextKind = resolveSelection(catalog, next.near)?.chain.addressKind;
      // A refund address of one address kind is never valid on a chain of another kind.
      if (nextKind !== addressKind) setRefundInput('');
      setRoutePickedConsumed(true);
      setPairId(nearPairId(next.near));
      setSubmitFailed(false);
    },
    [addressKind, amount, catalog, onRelay, pair?.option.id, pairs]
  );

  const handleRoutePick = useCallback(
    (id: string) => {
      const relayRoute = relayRouteOfId(id);
      if (relayRoute === undefined || pair === undefined) return;
      const received =
        amount === initialAmount && pair.option.id === nearPairOf(pairs, initialPairId)?.option.id
          ? picked?.relayRoutes.find(row => row.id === id)?.received
          : undefined;
      onRelay({ pairId: pair.option.id, amount, route: relayRoute, received });
    },
    [amount, initialAmount, initialPairId, onRelay, pair, pairs, picked]
  );

  // Paste reads the native clipboard on mobile only, as the Receive form did: in a WebView the web clipboard read shows
  // the platform callout, and the extension has no clipboard read permission.
  const handlePaste = useCallback(async () => {
    try {
      const { value, type } = await Clipboard.read();
      const text = type?.startsWith('text') ? value.trim() : '';
      if (text) setRefundInput(text);
    } catch {
      // An empty clipboard or a refused system prompt keeps the field as it is.
    }
  }, []);

  // Only reuse the destination token's price feed when the origin token shares its verified price asset
  // (e.g. BTC -> wBTC, USDC -> USDCx), and reject nominal or stale quotes.
  const canonicalPriceAsset = (symbol: string) => {
    const upper = symbol.toUpperCase();
    return upper === 'USDCX' ? 'USDC' : upper;
  };
  const outputPriceSymbol =
    route?.output.faucetId === undefined ? undefined : priceSymbolFor(route.output.faucetId, route.output.symbol);
  const feedQuote =
    route !== undefined &&
    outputPriceSymbol !== undefined &&
    canonicalPriceAsset(route.token.symbol) === canonicalPriceAsset(outputPriceSymbol)
      ? tokenQuote(tokenPrices, route.output.faucetId, route.output.symbol)
      : undefined;
  useQuoteClock(quoteExpiryMs(feedQuote));

  if (pair === undefined || route === undefined) return null;

  const { chain, token, output } = route;
  const network = pair.option.network;
  const sourceToken = { symbol: token.symbol, logoFaucetId: output.faucetId };
  // The name of the token sheet's row: the catalogue writes some symbols in another case (USDCX).
  const receivedToken = { symbol: pair.option.receivedSymbol, logoFaucetId: output.faucetId };
  const routeName = t('depositFlowNearRoute');
  const arrivesIn = t('depositFlowNearArrives');
  const networkGas = t('depositFlowNearGasIncluded');
  const waiting = amountUnits !== undefined && quoteState.loading;
  // Pausing the preview for a submit hides its quote while the review is still on screen.
  const savedPreview =
    step === 'review' &&
    pageActive &&
    (submitting || submitFailed) &&
    request &&
    submittedPreview?.routeKey === nearQuoteRouteKey(request) &&
    submittedPreview.isCurrent() &&
    !nearIntentsQuoteExpired(submittedPreview.quote)
      ? submittedPreview.quote
      : undefined;
  // The quote that the list of routes showed for this pair and amount, until the first one of this flow is in.
  const pickedCurrent =
    !routePickedConsumed &&
    picked !== undefined &&
    amount === initialAmount &&
    pair.option.id === nearPairOf(pairs, initialPairId)?.option.id;
  const pickedQuote =
    pickedCurrent && step === 'amount' && quoteState.error === undefined && picked.quote !== undefined
      ? picked.quote
      : undefined;
  const displayedQuote = quote ?? savedPreview ?? pickedQuote;
  const bridgeFee = nearFeeOf(displayedQuote, token.asset.decimals, waiting, t('loading'));
  const received = displayedQuote === undefined ? undefined : nearQuoteReceived(displayedQuote, output.decimals);
  const receivedUsd = quoteUsdOf(displayedQuote?.quote.amountOutUsd);
  const feedPrice = feedQuote && usdQuoteStatus(feedQuote) === 'ready' ? feedQuote.price : undefined;
  const computedFallbackUsd =
    amountUnits === undefined || amountUnits === 0n || feedPrice === undefined
      ? undefined
      : (Number(amountUnits) / 10 ** token.asset.decimals) * feedPrice;
  const amountUsd =
    quoteUsdOf(quote?.quote.amountInUsd) ??
    (computedFallbackUsd !== undefined && Number.isFinite(computedFallbackUsd) ? computedFallbackUsd : undefined);
  const feeShare = displayedQuote === undefined ? undefined : nearQuoteFee(displayedQuote, token.asset.decimals)?.share;

  const routes = rankRouteOptions([
    ...relayRouteRows(pair, pickedCurrent ? picked.relayRoutes : undefined, t),
    nearRouteOption({
      name: routeName,
      arrivesIn,
      quote: displayedQuote,
      waiting,
      error: quoteFailed ? quoteState.error : undefined,
      outputDecimals: output.decimals,
      selected: true
    })
  ]);

  const refundField = (
    <DepositField
      label={t('nearIntentsRefundAddress')}
      value={refundInput}
      onChange={value => {
        setRefundInput(value);
        setSubmitFailed(false);
      }}
      placeholder={t('depositFlowRefundPlaceholder', { chain: chain.name })}
      hint={t('nearIntentsRefundHint', { symbol: token.symbol })}
      error={refundError ? t('nearIntentsRefundInvalid', { chain: chain.name }) : undefined}
      onPaste={isMobile() ? () => void handlePaste() : undefined}
      data-testid="near-deposit-refund"
    />
  );

  const quoteNotice = quoteFailed ? (
    <DepositNotice kind="negative" role="alert" data-testid="near-deposit-quote-failed">
      {isNearNoLiquidity(quoteState.error)
        ? t(routeUnavailableKey(routes), { route: routeName })
        : t('oneClickQuoteUnavailable')}
    </DepositNotice>
  ) : undefined;

  const body =
    step === 'amount' ? (
      <DepositAmountView
        layout={layout}
        amount={amount}
        onAmountChange={value => {
          if (value !== initialAmount) setRoutePickedConsumed(true);
          setAmount(value);
          setSubmitFailed(false);
        }}
        decimals={token.asset.decimals}
        amountUsd={amountUsd}
        sourceToken={sourceToken}
        receivedToken={receivedToken}
        network={network}
        onSelectToken={() => setTokenSheetOpen(true)}
        bridgeFee={bridgeFee}
        routeName={routeName}
        routes={routes}
        routePicked={picked !== undefined && !routePickedConsumed}
        onSelectRoute={handleRoutePick}
        arrivesIn={arrivesIn}
        networkGas={networkGas}
        received={received}
        receivedUsd={receivedUsd}
        depositCapUsd={capVerdict.state === 'exceeded' ? capVerdict.capUsd : undefined}
        depositCapUnpriced={
          capVerdict.state === 'unpriced'
            ? t('bridgeDepositBalanceCapUnpriced', { cap: approxFiatAmount(capVerdict.capUsd), token: token.symbol })
            : undefined
        }
        field={refundField}
        notice={quoteNotice}
        isValidAmount={canReview}
        onReview={handleReview}
      />
    ) : (
      <DepositReviewView
        layout={layout}
        received={received ?? ZERO_AMOUNT}
        receivedUsd={receivedUsd}
        receivedToken={receivedToken}
        amount={amountUnits === undefined ? ZERO_AMOUNT : { amount: amountUnits, decimals: token.asset.decimals }}
        sourceToken={sourceToken}
        network={network}
        bridgeFee={bridgeFee}
        routeName={routeName}
        arrivesIn={arrivesIn}
        networkGas={networkGas}
        feeShare={feeShare}
        notice={
          submitFailed ? (
            <DepositNotice
              kind="negative"
              role="alert"
              title={t('nearIntentsDepositAddressFailedTitle')}
              data-testid="near-deposit-submit-failed"
            >
              {t('nearIntentsDepositAddressFailed')}
            </DepositNotice>
          ) : undefined
        }
        onConfirm={submit}
        confirmDisabled={!canSubmit}
        confirmResetKey={slideResetKey}
      />
    );

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-app-bg text-ink">
      <NetworkModeBanner />
      <div className="shrink-0 px-4">
        {step === 'amount' ? (
          <PageHeader title={t('depositFlowTitle')} onBack={back} />
        ) : (
          <PageHeader title={t('depositFlowReviewTitle')} onClose={submitting ? undefined : back} />
        )}
      </div>
      <NetworkNamedByShell>
        <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden" data-testid="deposit-near-flow">
          {body}
        </div>
      </NetworkNamedByShell>
      <DepositTokenSheet
        open={tokenSheetOpen}
        onOpenChange={setTokenSheetOpen}
        networks={pairs.networks}
        networkId={network.id}
        tokens={pairs.pairs.map(candidate => candidate.option)}
        selectedId={pair.option.id}
        onSelect={handleTokenPick}
      />
    </div>
  );
};
