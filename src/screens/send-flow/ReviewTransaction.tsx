import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';

import { addDays, addSeconds, format, formatDistanceToNow } from 'date-fns';
import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { parseUnits } from 'viem';

import { useAppEnv } from 'app/env';
import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { formatNetworkFeeEstimate, useNetworkFeeEstimateDetails } from 'app/hooks/useNetworkFeeEstimate';
import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { formatMoneyAmount } from 'app/templates/history/transactionUtils';
import { Button, ButtonVariant } from 'components/Button';
import { FeatureUnavailableNotice, isFeatureBlocked } from 'components/FeatureUnavailable';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { useCarryPage } from 'components/flow/useCarry';
import { NetworkLogo } from 'components/NetworkChip';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge, SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { TokenLogo } from 'components/TokenLogo';
import { TokenUsdValue } from 'components/TokenUsdValue';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { InfoHint } from 'components/ui/InfoHint';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { Popover } from 'components/ui/Popover';
import { Skeleton } from 'components/ui/Skeleton';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { TokenAmount } from 'components/ui/TokenAmount';
import { isAgglayerFaucetAllowed } from 'lib/agglayer/allowed-faucets';
import { initiateB2AggBridge } from 'lib/agglayer/b2agg';
import { usePreset } from 'lib/animation';
import { confirmSensitiveAction } from 'lib/biometric';
import { bridgeEpochSend } from 'lib/epoch';
import { assertEpochReviewedOutput, reviewedEpochMinimum } from 'lib/epoch/bridge';
import { EpochReviewChangedError } from 'lib/epoch/review-error';
import { getDateFnsLocale } from 'lib/i18n';
import { amountExceedsTokenDecimals, stringToBigInt, typedAmountExceedsBalance } from 'lib/i18n/numbers';
import { initiateSendTransaction, requestSWTransactionProcessing } from 'lib/miden/activity';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { IConsumedAssetTotal, type IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { useMidenContext } from 'lib/miden/front/client';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { CalendarRecallReviewRequiredError, MAX_RECALL_BLOCKS, parseCalendarRecallTarget } from 'lib/miden/helpers';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { formatMidenName, looksLikeMidenName, normalizeMidenNameInput } from 'lib/miden/name/encoding';
import { isMidenNameAbortedError } from 'lib/miden/name/errors';
import { resolveMidenName } from 'lib/miden/name/resolver';
import { getMidenNameScope, subscribeMidenNameScope } from 'lib/miden/name/scope';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import {
  isSpendingLimitPriceUnavailable,
  SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { NoteTypeEnum } from 'lib/miden/types';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { isValidNearIntentsAddress, normalizeNearIntentsAddress } from 'lib/one-click/address';
import { useNearIntentsConfig } from 'lib/one-click/config';
import { isOneClickDeadlineError } from 'lib/one-click/deadline';
import {
  NearIntentsSendQuoteChangedError,
  NearIntentsSendSupersededError,
  startNearIntentsSend
} from 'lib/one-click/send';
import { isExtension, isMobile } from 'lib/platform';
import type { BridgeFeature } from 'lib/remote-config/availability';
import { isNewTransferTokenHeld, isRetiredTransferToken } from 'lib/remote-config/token-availability';
import { epochOutputIsBridgeUsdc, evmUsdcLabel, midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot, useFeatureAvailability } from 'lib/remote-config/use-feature-availability';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import { classifyError } from 'lib/telemetry';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId, UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { initiateUsdcxBurn } from 'lib/usdcx/burn';
import { USDCX_DECIMALS } from 'lib/usdcx/constant';
import { isCurrentUsdcxFeeBudget } from 'lib/usdcx/sponsorship';
import { useBurnFeeReserve } from 'lib/usdcx/use-burn-fee-reserve';
import { useBurnMinimum } from 'lib/usdcx/use-burn-minimum';
import {
  isSepoliaWithdrawal,
  isUsdcxWithdrawalAvailable,
  parseUsdcxAmount,
  UsdcxBurnError,
  usdcxBurnAmountIssue,
  usdcxMinimumBurn
} from 'lib/usdcx/withdrawal';
import { createLocationState, HistoryAction, navigate, Redirect, useLocation } from 'lib/woozie';
import { useOptionalCommandDrafts } from 'screens/command/command-drafts';
import { EvmUsdValue } from 'screens/generating-transaction/EvmUsdValue';
import { detectAddressChain, isValidRecipientAddress } from 'utils/miden';
import { truncateAddress } from 'utils/string';

import {
  getBridgeNetwork,
  getSendNetwork,
  isEpochBridgeNetwork,
  isSendNetworkId,
  isUsdcxBridgeNetwork,
  SendNetworkId
} from './bridge-networks';
import { CommandSendReview } from './CommandSendReview';
import { formatNearIntentsAmount, nearIntentsArrivalText } from './near-intents-format';
import {
  combineDateAndTime,
  dateTimeToRecallBlocks,
  RecallCalendarDrawer,
  SECONDS_PER_BLOCK
} from './RecallCalendarDrawer';
import { NearIntentsQuoteMessage } from './Route';
import {
  clearSendDraft,
  type CompactSendAdmission,
  compactSendAdmissionKey,
  hasOtherCompactSendAdmission,
  readCompactSendAdmission,
  releaseSendDraftReview,
  retainSendDraftForReview,
  subscribeCompactSendAdmissions,
  writeCompactSendAdmission
} from './send-draft';
import {
  beginSendSubmitting,
  enterSendFlow,
  getSendSessionToken,
  hasOpenSendFlow,
  recordSendActionWithoutProgress,
  reportSendStep,
  restoreSendReviewIfSubmittingForSession,
  settleSendFlow,
  settleSendFlowForSession,
  transitionSendStep,
  transitionSendStepForSession
} from './send-telemetry';
import { SendStepLayout } from './SendStepLayout';
import { TransferType, TransferTypeDrawer } from './TransferTypeDrawer';
import { BridgeRoute, UIToken } from './types';
import { uiTokenFromBalance } from './ui-token';
import { SepoliaGuardianNotice, UsdcxPayoutRows } from './UsdcxPayoutRows';
import { useEpochQuote } from './useEpochQuote';
import { useIsNewRecipient } from './useIsNewRecipient';
import { nearIntentsErrorCode, useNearIntentsSendQuote } from './useNearIntentsSendQuote';
import { useSepoliaBurnReview } from './useSepoliaBurnReview';

const ReviewErrorMessage: React.FC<{ message?: string; errorId?: UserErrorId }> = ({ message, errorId }) => {
  useUserVisibleError(message ? errorId : null, 'review');
  return (
    <p role="alert" data-testid="review-error" className="text-center text-sm text-negative-ink">
      {message}
    </p>
  );
};

function isReturningToSendRoute(): boolean {
  const loc = createLocationState();
  return typeof loc.pathname === 'string' && loc.pathname === '/send';
}

function isViewingSendRoute(): boolean {
  const { pathname } = createLocationState();
  return pathname === '/send/review' || pathname === '/send';
}

interface RowAdmission {
  sessionToken: number;
  abortable: boolean;
  isScopeCurrent: () => boolean;
  departure?: 'back' | 'close' | 'leave';
  txId?: string;
  navigated?: boolean;
  compact?: { key: string; entry: string; owner: CompactSendAdmission };
}

/** The route of the review URL, or undefined for a value that is not a route. */
function parseBridgeRoute(value: string | null): BridgeRoute | undefined {
  switch (value) {
    case 'epoch':
    case 'agglayer':
    case 'usdcx':
    case 'near-intents':
      return value;
    default:
      return undefined;
  }
}

/** The message (and the user-visible error id) of a NEAR Intents send that did not start. */
export function nearIntentsSendFailureId(
  error: Error
):
  | 'nearIntentsSendQuoteChanged'
  | 'nearIntentsSendQuoteExpired'
  | 'nearIntentsSendNoLiquidity'
  | 'nearIntentsSendInvalidRecipient'
  | 'oneClickSubmitFailed' {
  if (error instanceof NearIntentsSendQuoteChangedError) return 'nearIntentsSendQuoteChanged';
  if (isOneClickDeadlineError(error)) return 'nearIntentsSendQuoteExpired';
  switch (nearIntentsErrorCode(error)) {
    case 'no_liquidity':
      return 'nearIntentsSendNoLiquidity';
    case 'invalid_recipient':
      return 'nearIntentsSendInvalidRecipient';
    default:
      return 'oneClickSubmitFailed';
  }
}

/**
 * Return the formatted Miden Name (`alice.miden`) of the `name` URL value when
 * a new lookup of it gives `to`. Return undefined while the lookup runs, when
 * the network has no Miden Name deployment, or when the name does not resolve
 * to `to`. A name that is dropped is logged.
 */
function useVerifiedMidenName(nameParam: string, to: string): string | undefined {
  const scope = useSyncExternalStore(subscribeMidenNameScope, getMidenNameScope);
  const [verified, setVerified] = useState<{
    nameParam: string;
    to: string;
    name: string;
    scope: string;
  }>();

  useEffect(() => {
    setVerified(undefined);
    if (!nameParam) return;
    if (!isMidenNameSupported() || !looksLikeMidenName(nameParam)) {
      console.warn('Review: dropped the recipient name because name lookup is not available for it');
      return;
    }
    const label = normalizeMidenNameInput(nameParam);
    const controller = new AbortController();
    const verify = async () => {
      try {
        const address = await resolveMidenName(label, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (address !== null && address === to) {
          setVerified({ nameParam, to, name: formatMidenName(label), scope });
          return;
        }
        console.warn('Review: dropped the recipient name because it does not resolve to the recipient address');
      } catch (error) {
        if (controller.signal.aborted || isMidenNameAbortedError(error)) return;
        console.warn('Review: dropped the recipient name because the name lookup failed', error);
      }
    };
    verify();
    return () => controller.abort();
  }, [nameParam, to, scope]);

  return verified?.nameParam === nameParam && verified.to === to && verified.scope === scope
    ? verified.name
    : undefined;
}

/**
 * Full-screen send review page (`/send/review?amount=…&to=…&tokenId=…`).
 *
 * Owns the whole transaction-creation pipeline: the send form at `/send` only
 * collects recipient/amount/token and hands them over via query params (plus a
 * send-draft for back-restore — see `send-draft.ts`). Rendered outside
 * TabLayout via FullScreenPage, so there is no tab bar; back is
 * SendStepLayout's (FlowLayout's) PageHeader back button (or hardware back via
 * MobileBackBridge on mobile).
 */
const USDCX_BURN_AMOUNT_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Parses a USDCx burn amount to 6-decimal base units. Accepts trailing dots (`"10."`) and
 * insignificant trailing zeros (`"10.0000000"`) that `AmountInput` and `SendManager` allow,
 * while still refusing any non-zero digit past 6 fractional places.
 */
function parseUsdcxBurnAmount(amount: string): bigint | undefined {
  if (!USDCX_BURN_AMOUNT_PATTERN.test(amount) || amountExceedsTokenDecimals(amount, USDCX_DECIMALS)) {
    return undefined;
  }
  const [intPart, fracPart = ''] = amount.split('.');
  const trimmedFrac = fracPart.replace(/0+$/, '');
  const normalized = trimmedFrac ? `${intPart || '0'}.${trimmedFrac}` : intPart || '0';
  return parseUnits(normalized, USDCX_DECIMALS);
}

export const ReviewTransaction: React.FC = () => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const backToComposer = useBackWithFallback('/send');
  const formId = useId();
  const commandDrafts = useOptionalCommandDrafts();
  const [restoredDraft] = useState(() => (command ? commandDrafts?.readDraft('send') : undefined));
  const [reviewRevision] = useState(() => (command ? commandDrafts?.readSendDraftRevision() : undefined));
  const networkFeeDetails = useNetworkFeeEstimateDetails();
  const networkFee = formatNetworkFeeEstimate(networkFeeDetails);
  const { search } = useLocation();
  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const { fullPage } = useAppEnv();
  const { publicKey } = useAccount();
  const activeAccount = useRef(publicKey);
  activeAccount.current = publicKey;
  const networkName = getEffectiveNetworkName();
  const rpcUrl = getEffectiveRpcUrl();
  const reviewEntry = command ? undefined : (searchParams.get('reviewEntry') ?? undefined);
  const compactKey =
    reviewEntry && publicKey
      ? compactSendAdmissionKey(reviewEntry, { accountId: publicKey, network: networkName, rpcUrl })
      : undefined;
  const getCompactAdmission = useCallback(() => readCompactSendAdmission(compactKey), [compactKey]);
  const compactAdmission = useSyncExternalStore(subscribeCompactSendAdmissions, getCompactAdmission);
  const pageActive = usePageActive();
  const pageActiveRef = useRef(pageActive);
  pageActiveRef.current = pageActive;
  const wasPageActiveRef = useRef(pageActive);
  const mounted = useRef(false);
  const ownedSessionRef = useRef(0);
  const hadOwnedSessionBeforeCoverRef = useRef(false);
  const departedRef = useRef(false);
  const submissionAttemptRef = useRef(0);
  // The producer owns a pending insert even if its review becomes hidden.
  const rowAdmissionRef = useRef<RowAdmission>();
  // A compact handoff that has navigated to progress keeps this review from bouncing back to
  // `/send` on the admission-deletion render that lands before the location commit.
  const compactHandoffRef = useRef<string>();
  const currentRowAdmission = useCallback(() => {
    const admission = rowAdmissionRef.current;
    return admission?.isScopeCurrent() ? admission : undefined;
  }, []);
  const compactHandoffHeld = useCallback(
    () => typeof compactKey === 'string' && compactHandoffRef.current === compactKey,
    [compactKey]
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrentSubmission = useCallback(
    (expectedAttemptId?: number) =>
      mounted.current &&
      pageActiveRef.current &&
      !departedRef.current &&
      activeAccount.current === publicKey &&
      getEffectiveNetworkName() === networkName &&
      getEffectiveRpcUrl() === rpcUrl &&
      (expectedAttemptId === undefined || submissionAttemptRef.current === expectedAttemptId),
    [publicKey, networkName, rpcUrl]
  );
  // One controller per submission. It aborts on unmount, departure, and when the account, network or RPC changes,
  // and a context change clears any in-flight loading flags from the previous submission.
  const submissionAbort = useRef<AbortController | undefined>(undefined);
  const submittingRef = useRef(false);
  const hasFailedAttemptRef = useRef(false);
  useEffect(() => {
    submissionAttemptRef.current += 1;
    if (rowAdmissionRef.current && !rowAdmissionRef.current.isScopeCurrent()) {
      rowAdmissionRef.current = undefined;
    }
    restoreSendReviewIfSubmittingForSession(ownedSessionRef.current);
    departedRef.current = false;
    hasFailedAttemptRef.current = false;
    submittingRef.current = false;
    setIsSubmitting(false);
    setRequestingDepositAddress(false);
    return () => {
      submissionAttemptRef.current += 1;
      submissionAbort.current?.abort();
      submissionAbort.current = undefined;
    };
  }, [publicKey, networkName, rpcUrl, compactKey]);

  const { signTransaction, locked } = useMidenContext();

  // A NEAR Intents network can come from the bridge config, so the id is kept as it is and read on each render.
  const { amount, to, tokenId, network, route, nameParam, commandReviewId } = useMemo<{
    amount: string;
    to: string;
    tokenId: string;
    network?: SendNetworkId;
    route?: BridgeRoute;
    nameParam: string;
    commandReviewId?: string;
  }>(() => {
    return {
      amount: searchParams.get('amount') ?? '',
      to: (searchParams.get('to') ?? '').trim(),
      tokenId: searchParams.get('tokenId') ?? '',
      commandReviewId: searchParams.get('commandReviewId') ?? undefined,
      network: searchParams.get('network') ?? undefined,
      route: parseBridgeRoute(searchParams.get('route')),
      nameParam: searchParams.get('name') ?? ''
    };
  }, [searchParams]);
  const sendIntent = JSON.stringify([commandReviewId ?? null, amount, to, tokenId, network, route]);
  const sendAdmission = command ? commandDrafts?.readSendAdmission() : undefined;
  const armCompactAdmission = useCallback(
    (admission: RowAdmission) => {
      if (!compactKey || !reviewEntry || admission.compact) return;
      const owner = { sessionToken: admission.sessionToken };
      admission.compact = { key: compactKey, entry: reviewEntry, owner };
      retainSendDraftForReview(reviewEntry, {
        amount,
        recipientAddress: to,
        tokenId,
        bridgeNetwork: network,
        bridgeRoute: route
      });
      writeCompactSendAdmission(compactKey, owner);
    },
    [amount, compactKey, network, reviewEntry, route, to, tokenId]
  );
  const beginRowAdmission = useCallback(
    (sessionToken: number, abortable: boolean): RowAdmission => {
      const admission = {
        sessionToken,
        abortable,
        isScopeCurrent: () =>
          activeAccount.current === publicKey &&
          getEffectiveNetworkName() === networkName &&
          getEffectiveRpcUrl() === rpcUrl
      };
      rowAdmissionRef.current = admission;
      if (!abortable) armCompactAdmission(admission);
      return admission;
    },
    [armCompactAdmission, networkName, publicKey, rpcUrl]
  );
  const beginSubmissionSession = useCallback(
    (isRetry: boolean): number => {
      if (hasOtherCompactSendAdmission(compactKey, getSendSessionToken())) {
        settleSendFlow(flow => flow.cancel());
      }
      beginSendSubmitting(isRetry);
      return getSendSessionToken();
    },
    [compactKey]
  );

  // The Miden Name of the recipient, for display only. The URL is not trusted:
  // the name shows only when the network has a Miden Name deployment and a new
  // lookup of the name gives the same address as `to`. Else the name is dropped. The send always signs
  // `to`, never the name.
  const verifiedName = useVerifiedMidenName(nameParam, to);

  // A recipient on another chain (EVM, Solana, Bitcoin, NEAR) leaves Miden instead of a same-chain send.
  const isBridge = !!to && detectAddressChain(to) !== 'miden';
  const isNearIntents = isBridge && route === 'near-intents';
  const isNewRecipient = useIsNewRecipient(publicKey, to);
  const bridgeNetworkObj = getBridgeNetwork(network);
  const sendNetwork = isSendNetworkId(network) ? getSendNetwork(network) : undefined;
  const nearIntentsConfig = useNearIntentsConfig();
  // The address in the form that 1Click gets (lower case for an upper-case bech32 Bitcoin address).
  const nearIntentsRecipient = sendNetwork ? normalizeNearIntentsAddress(sendNetwork.kind, to) : undefined;
  const bridgeFeature = (): BridgeFeature => {
    switch (route) {
      case 'agglayer':
        return 'bridgeOut';
      case 'usdcx':
        return 'usdcxWithdrawal';
      default:
        return 'fastBridgeOut';
    }
  };
  const selectedBridgeFeature = bridgeFeature();
  // NEAR Intents is gated by its own config (`useNearIntentsConfig`), not by the Epoch and Agglayer features.
  const usesBridgeFeature = isBridge && !isNearIntents;
  const bridgeAvailability = useFeatureAvailability(selectedBridgeFeature, {
    hold: usesBridgeFeature,
    chainId: bridgeNetworkObj?.chainId
  });
  const bridgeBlocked = usesBridgeFeature && isFeatureBlocked(bridgeAvailability);

  // Re-derive the UIToken from balances with SendManager's builder; the URL
  // only carries the token id.
  const allTokensBaseMetadata = useAllTokensBaseMetadata();
  const {
    data: balanceData,
    isLoading: balancesLoading,
    readFailed: balanceReadFailed,
    balanceRefreshFailed,
    balanceReadInFlight,
    mutate: retryBalanceRead
  } = useAllBalances(publicKey, allTokensBaseMetadata);
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  // Loaded here too: a review held for want of the document resolves only once one arrives.
  const bridgeConfig = useBridgeConfigSnapshot();
  const token = useMemo<UIToken | undefined>(() => {
    const match = balanceData?.find(b => b.tokenId === tokenId);
    return match && uiTokenFromBalance(match, tokenPrices);
  }, [balanceData, tokenId, tokenPrices]);
  const tokenLabel = token ? midenTokenLabel(bridgeConfig, token.id, token.name) : '';
  // A burn's fee and the faucet's sponsorship are paid in the native asset, whatever it is on this network.
  const nativeFaucetId = useNativeFeeFaucetId();
  // Held, not left: the review stays on screen, unconfirmable, until the document says whether it is retired.
  const tokenHeld = isNewTransferTokenHeld(bridgeConfig, tokenId, nativeFaucetId);
  const assetsMetadata = useWalletStore(s => s.assetsMetadata);
  const nativeMetadata = resolveDisplayMetadata(nativeFaucetId ?? undefined, assetsMetadata, nativeFaucetId);
  const nativeSymbol = nativeMetadata.symbol;
  const nativeScaleKnown = hasKnownScale(nativeMetadata);

  const isUsdcxBurn = isBridge && route === 'usdcx';
  const burnBalancesLoading = isUsdcxBurn && balancesLoading;
  const burnFee = useBurnFeeReserve(
    isUsdcxBurn && publicKey && bridgeNetworkObj
      ? {
          accountPublicKey: publicKey,
          destinationChainId: bridgeNetworkObj.chainId
        }
      : undefined
  );
  const measuredBurnFeeBudget = useMemo<IUsdcxNetworkFeeBudget | undefined>(() => {
    if (
      !isUsdcxBurn ||
      burnFee.status !== 'measured' ||
      burnFee.reserve === undefined ||
      !burnFee.faucetId ||
      !burnFee.scope
    )
      return undefined;
    return { faucetId: burnFee.faucetId, maxAmount: burnFee.reserve.toString(), scope: burnFee.scope };
  }, [isUsdcxBurn, burnFee]);
  const burnNetworkFeeBudget = nativeScaleKnown ? measuredBurnFeeBudget : undefined;
  const burnFeeReady = burnNetworkFeeBudget !== undefined && isCurrentUsdcxFeeBudget(burnNetworkFeeBudget);
  const waitingForBurnFeeScale =
    burnBalancesLoading && !nativeScaleKnown && isCurrentUsdcxFeeBudget(measuredBurnFeeBudget);
  useUserVisibleError(isUsdcxBurn && burnFee.status === 'failed' ? 'usdcxBurnFeeUnavailable' : null, 'review');
  const nativeBurn = isUsdcxBurn && isUsdcxWithdrawalAvailable(token?.id);
  const sepoliaBurn = nativeBurn && isSepoliaWithdrawal(bridgeNetworkObj?.chainId);
  const faucetMinimum = useBurnMinimum(nativeBurn);
  const burnMinimum = usdcxMinimumBurn(faucetMinimum, nativeBurn ? bridgeNetworkObj?.chainId : undefined);

  // A burn keeps its own 6-decimal refusal. Every other review refuses a finer amount
  // before `stringToBigInt` can truncate it into a smaller transfer.
  const amountExceedsPrecision = useMemo(
    () => !isUsdcxBurn && !!token && amountExceedsTokenDecimals(amount, token.decimals),
    [isUsdcxBurn, token, amount]
  );
  const amountBaseUnits = useMemo(() => {
    if (!token || !amount || amountExceedsPrecision) return undefined;
    try {
      if (sepoliaBurn) return parseUsdcxAmount(amount);
      if (isUsdcxBurn) {
        return parseUsdcxBurnAmount(amount);
      }
      return stringToBigInt(amount, token.decimals);
    } catch {
      return undefined;
    }
  }, [token, amount, sepoliaBurn, isUsdcxBurn, amountExceedsPrecision]);

  const burnIssue =
    isUsdcxBurn && token ? usdcxBurnAmountIssue(amountBaseUnits, burnMinimum, bridgeNetworkObj?.chainId) : undefined;
  const sepolia = useSepoliaBurnReview({
    enabled:
      sepoliaBurn &&
      !!publicKey &&
      !!token?.scaleIsKnown &&
      !burnBalancesLoading &&
      !balanceReadFailed &&
      !balanceRefreshFailed &&
      !burnIssue &&
      burnFeeReady &&
      !bridgeBlocked &&
      !tokenHeld &&
      !locked &&
      pageActive &&
      isUsdcxWithdrawalAvailable(token.id, bridgeNetworkObj?.chainId),
    midenAccount: publicKey ?? '',
    evmAddress: to,
    faucetId: tokenId,
    amount,
    units: amountBaseUnits,
    budget: burnNetworkFeeBudget,
    search
  });
  const sepoliaBlocked = sepoliaBurn && !sepolia.operation;
  const retryBurnBalance =
    (burnBalancesLoading && balanceReadFailed) ||
    (sepoliaBurn && (balanceReadFailed || balanceRefreshFailed || sepolia.funding === 'unknown'));

  // Forward-quote the EVM output for the Fast (Epoch) route on the chosen chain — drives the
  // "you receive" row.
  const epochQuote = useEpochQuote({
    amount: amountBaseUnits,
    faucetId: token?.id,
    destinationAddress: to,
    senderPublicKey: publicKey ?? undefined,
    enabled: isBridge && !isUsdcxBurn && !isNearIntents,
    destinationChainId: bridgeNetworkObj?.chainId
  });

  const epochMinimumOutput = useMemo(() => {
    if (
      epochQuote.loading ||
      epochQuote.error ||
      epochQuote.amount === undefined ||
      epochQuote.decimals === undefined ||
      epochQuote.address === undefined ||
      epochQuote.validity === undefined
    )
      return 0n;
    try {
      const minimum = reviewedEpochMinimum(epochQuote.amount, epochQuote.decimals);
      assertEpochReviewedOutput({
        minimumOutputBaseUnits: minimum.toString(),
        outputTokenAddress: epochQuote.address,
        outputTokenDecimals: epochQuote.decimals,
        validity: epochQuote.validity
      });
      return minimum;
    } catch {
      return 0n;
    }
  }, [
    epochQuote.amount,
    epochQuote.decimals,
    epochQuote.address,
    epochQuote.validity,
    epochQuote.loading,
    epochQuote.error
  ]);
  const epochQuoteUnavailable =
    isBridge && route !== 'agglayer' && route !== 'usdcx' && route !== 'near-intents' && epochMinimumOutput === 0n;

  // The NEAR Intents dry quote. It refreshes while the page is open, so the review shows the current rate.
  const nearIntentsQuote = useNearIntentsSendQuote({
    chainId: sendNetwork?.nearIntentsChainId,
    faucetId: token?.id,
    amount: amountBaseUnits,
    recipient: nearIntentsRecipient,
    enabled: isNearIntents
  });

  // Private by default. The user changes it under Advanced options (the "Transfer type" row
  // opens `TransferTypeDrawer`); the E2E hook below can also flip it.
  const [sharePrivately, setSharePrivately] = useState(restoredDraft?.privacy !== 'public');
  const transferType: TransferType = sharePrivately ? 'private' : 'public';
  const [showTransferType, setShowTransferType] = useState(false);
  const [showFullAddress, setShowFullAddress] = useState(false);
  const addressAnchorRef = useRef<HTMLButtonElement>(null);
  const transferTypeRowRef = useRef<HTMLElement>(null);
  const expirationRowRef = useRef<HTMLElement>(null);
  // Collapsed by default: the rows under it are the choices most sends never touch, and the
  // header's summary keeps the current choice in view while it is closed.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const reveal = usePreset('reveal');
  const carryRef = useRef<HTMLDivElement>(null);
  useCarryPage(carryRef);
  const fade = usePreset('fade');

  // E2E-only hook: the harness drives the transfer type without opening the
  // sheet, so expose a setter while the review page is mounted. Mirrors the
  // __TEST_STORE__ gate. Zero production impact.
  useEffect(() => {
    if (process.env.MIDEN_E2E_TEST !== 'true') return;
    (globalThis as any).__TEST_SET_SHARE_PRIVATELY__ = (v: boolean) => setSharePrivately(v);
    return () => {
      delete (globalThis as any).__TEST_SET_SHARE_PRIVATELY__;
    };
  }, []);

  const [calendarTarget, setCalendarTarget] = useState<string | undefined>(
    restoredDraft?.recall?.kind === 'calendar' ? (restoredDraft.recall.target ?? '') : undefined
  );
  const restoredCalendarDate = parseCalendarRecallTarget(calendarTarget);
  const [recallDate, setRecallDate] = useState<Date | undefined>(
    () =>
      restoredCalendarDate ??
      (restoredDraft?.recall?.kind === 'scheduled' && restoredDraft.recall.date
        ? new Date(restoredDraft.recall.date)
        : undefined)
  );
  const [recallTime, setRecallTime] = useState(
    restoredCalendarDate
      ? format(restoredCalendarDate, 'HH:mm')
      : restoredDraft?.recall?.kind === 'scheduled'
        ? restoredDraft.recall.time
        : '12:00'
  );
  const [recallBlocks, setRecallBlocks] = useState<string | undefined>(
    restoredDraft?.recall?.kind === 'scheduled' ? restoredDraft.recall.blocks : undefined
  );
  const [showCalendar, setShowCalendar] = useState(false);
  // "Never" = no reclaim height → the send goes out as a plain P2ID note. Tracked
  // separately from `recallDate` (undefined both before seeding AND when "Never" is
  // chosen) so the expiration label can tell the two apart.
  const [recallNever, setRecallNever] = useState(restoredDraft?.recall?.kind === 'never');
  // Marks the recall height as user-chosen (a date or "Never") so the async
  // default-seeding effect below never clobbers an explicit choice (race guard).
  const recallTouchedRef = useRef(!!restoredDraft?.recall);

  // Only unsigned choices join the in-memory input draft; a fee, assessment or authorization never does.
  const writeCommandDraft = commandDrafts?.writeDraft;
  const readCommandDraft = commandDrafts?.readDraft;
  useEffect(() => {
    if (!command || !writeCommandDraft || !readCommandDraft) return;
    const current = readCommandDraft('send');
    if (!current) return;
    writeCommandDraft('send', {
      ...current,
      privacy: sharePrivately ? 'private' : 'public',
      recall: recallTouchedRef.current
        ? recallNever
          ? { kind: 'never' }
          : calendarTarget !== undefined
            ? { kind: 'calendar', target: calendarTarget }
            : { kind: 'scheduled', date: recallDate?.toISOString(), time: recallTime, blocks: recallBlocks }
        : current.recall
    });
  }, [
    command,
    writeCommandDraft,
    readCommandDraft,
    sharePrivately,
    recallNever,
    recallDate,
    recallTime,
    recallBlocks,
    calendarTarget
  ]);

  // E2E-only hook: the shortest window RecallCalendarDrawer offers is 30 minutes,
  // so no click path produces a recall a test can wait out — and without one, the
  // whole reclaim half of a send (the only path where a user's funds come BACK)
  // is unreachable from any E2E run. The harness assigns
  // `globalThis.__TEST_RECALL_BLOCKS__` (a RELATIVE blocks offset, or null for
  // "Never") before entering the send flow and this page adopts it exactly as if
  // the user had picked it in the drawer. Same MIDEN_E2E_TEST gate as
  // __TEST_SET_SHARE_PRIVATELY__ above; zero production impact.
  //
  // Declared BEFORE the seeding effect below so `recallTouchedRef` is already set
  // when that effect runs on the same commit — the 7-day default cannot clobber
  // an armed value.
  useEffect(() => {
    if (process.env.MIDEN_E2E_TEST !== 'true') return;
    if (isBridge) return;
    const armed = (globalThis as unknown as { __TEST_RECALL_BLOCKS__?: number | null }).__TEST_RECALL_BLOCKS__;
    if (armed === undefined) return;
    recallTouchedRef.current = true;
    if (armed === null) {
      setRecallNever(true);
      setRecallDate(undefined);
      setRecallBlocks(undefined);
      setCalendarTarget(undefined);
      return;
    }
    const date = addSeconds(new Date(), armed * SECONDS_PER_BLOCK);
    setRecallNever(false);
    setRecallDate(date);
    setRecallTime(format(date, 'HH:mm'));
    setRecallBlocks(String(armed));
    setCalendarTarget(undefined);
  }, [isBridge]);

  // Default every same-chain send to a 7-day reclaim (expiration) offset. The
  // user can override via the "Edit" link, which opens RecallCalendarDrawer.
  // recallBlocks is a RELATIVE blocks-until-recall offset — the SDK-interface
  // layer converts it to an absolute height at send time, so no block-height
  // fetch is needed here. A bridge has no Miden-side expiration row.
  useEffect(() => {
    if (isBridge) return;
    // Don't clobber an explicit user choice (a date or "Never") if this re-runs.
    if (recallTouchedRef.current) return;
    const date = addDays(new Date(), 7);
    setRecallDate(date);
    setRecallTime(format(date, 'HH:mm'));
    setRecallBlocks(String(dateTimeToRecallBlocks(date)));
  }, [isBridge]);

  // From the press until the send settles, the choices it carries are frozen: the sheets stay
  // closed and ignore a change, so the page never shows anything but what the send carries.
  const [isSubmitting, setIsSubmitting] = useState(false);
  // True while a NEAR Intents send waits for its deposit address from 1Click.
  const [requestingDepositAddress, setRequestingDepositAddress] = useState(false);

  // Recall-height handlers. All mark the choice as user-made so the seeding
  // effect above won't overwrite it. "Never" clears the height entirely → P2ID.
  const handleRecallDateChange = useCallback(
    (date: Date | undefined) => {
      if (isSubmitting) return;
      recallTouchedRef.current = true;
      if (date) setRecallNever(false);
      setRecallDate(date);
    },
    [isSubmitting]
  );
  const handleRecallBlocksChange = useCallback(
    (blocks: string) => {
      if (isSubmitting) return;
      recallTouchedRef.current = true;
      setRecallBlocks(blocks);
      if (!showCalendar) setCalendarTarget(undefined);
    },
    [isSubmitting, showCalendar]
  );
  const handleRecallTimeChange = useCallback(
    (time: string) => {
      if (isSubmitting) return;
      setRecallTime(time);
    },
    [isSubmitting]
  );
  const handleCalendarTargetChange = useCallback(
    (date: Date, time: string) => {
      if (!command || isSubmitting || !showCalendar) return;
      const target = combineDateAndTime(date, time);
      recallTouchedRef.current = true;
      setCalendarTarget(
        /^\d{2}:\d{2}$/.test(time) &&
          Number.isFinite(target.getTime()) &&
          target.getHours() === Number(time.slice(0, 2)) &&
          target.getMinutes() === Number(time.slice(3, 5))
          ? target.toISOString()
          : ''
      );
      setSubmitError(undefined);
      setSubmitErrorId(undefined);
    },
    [command, isSubmitting, showCalendar]
  );
  const handleRecallNever = useCallback(() => {
    if (isSubmitting) return;
    recallTouchedRef.current = true;
    setRecallNever(true);
    setRecallDate(undefined);
    setRecallBlocks(undefined);
    setCalendarTarget(undefined);
    if (command) {
      setSubmitError(undefined);
      setSubmitErrorId(undefined);
    }
  }, [isSubmitting, command]);

  // Leaving review without submitting ends the `send` flow the form began.
  // Without this the handle would stay open past the send flow entirely and the
  // next send would adopt it, inheriting a duration that is not its own.
  // Already-settled flows are untouched, so a completed submit is not
  // re-reported by the navigation away from this page.
  const handleReviewDeparture = useCallback(() => {
    if (departedRef.current) return;
    const admission = currentRowAdmission();
    if (!command && (admission?.abortable === false || getCompactAdmission())) return;
    departedRef.current = true;
    submissionAttemptRef.current += 1;
    submissionAbort.current?.abort();
    submissionAbort.current = undefined;
    submittingRef.current = false;
    hasFailedAttemptRef.current = false;
    const ownedToken = ownedSessionRef.current;
    ownedSessionRef.current = 0;
    hadOwnedSessionBeforeCoverRef.current = ownedToken !== 0;
    if (admission) {
      admission.departure ??= isReturningToSendRoute() ? 'back' : 'leave';
      if (!command && (mounted.current || admission.departure === 'back')) return;
    }
    if (ownedToken === 0) return;
    if (isReturningToSendRoute()) {
      transitionSendStepForSession(ownedToken, 'back');
      return;
    }
    settleSendFlowForSession(ownedToken, flow => flow.cancel());
  }, [command, currentRowAdmission, getCompactAdmission]);
  useEffect(() => {
    // Reaching review is the most informative single fact about an abandoned
    // send: the user had chosen a recipient, a token and an amount, and stopped
    // at the last screen before committing. That is a very different problem
    // from giving up on the amount field, and only `step` distinguishes them.
    const cached = getCompactAdmission();
    if (cached) {
      ownedSessionRef.current = cached.sessionToken;
    } else if (!hasOtherCompactSendAdmission(compactKey, getSendSessionToken())) {
      reportSendStep('review');
      ownedSessionRef.current = getSendSessionToken();
    }
    return () => {
      handleReviewDeparture();
    };
  }, [compactKey, getCompactAdmission, handleReviewDeparture]);

  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  const [submitErrorId, setSubmitErrorId] = useState<UserErrorId>();
  const [spendingLimitChallenge, setSpendingLimitChallenge] = useState<
    Pick<SpendingLimitChallengeProps, 'assessment' | 'spends' | 'unpriced'> & {
      reviewedCalendarTarget?: string;
      operationId?: string;
    }
  >();
  const handleBack = useCallback(() => {
    if (departedRef.current) return;
    const admission = currentRowAdmission();
    if (!command && (admission?.abortable === false || getCompactAdmission() || compactHandoffHeld())) return;
    if (admission) admission.departure = 'back';
    submissionAttemptRef.current += 1;
    submissionAbort.current?.abort();
    submissionAbort.current = undefined;
    backToComposer();
  }, [backToComposer, command, currentRowAdmission, getCompactAdmission, compactHandoffHeld]);
  // Abandons the send: without the draft the next Send opens empty. Back keeps it to restore the form.
  const handleClose = () => {
    if (departedRef.current) return;
    const admission = currentRowAdmission();
    if (!command && (admission?.abortable === false || getCompactAdmission() || compactHandoffHeld())) return;
    departedRef.current = true;
    submissionAttemptRef.current += 1;
    submissionAbort.current?.abort();
    submissionAbort.current = undefined;
    if (admission) {
      admission.departure = 'close';
    } else if (ownedSessionRef.current !== 0) {
      transitionSendStepForSession(ownedSessionRef.current, 'close');
      settleSendFlowForSession(ownedSessionRef.current, flow => flow.cancel());
    } else {
      transitionSendStep('close');
      settleSendFlow(flow => flow.cancel());
    }
    if (!command) clearSendDraft();
    else commandDrafts?.clearDraft('send');
    navigate('/');
  };
  useSwipeDownToClose({ onClose: handleClose, enabled: !isSubmitting, returnsHome: true });
  useMobileBackHandler(() => {
    if (showTransferType || showCalendar || spendingLimitChallenge !== undefined) return false;
    handleBack();
    return true;
  }, [handleBack, showCalendar, showTransferType, spendingLimitChallenge]);
  const assessSpendingLimit = useWalletStore(state => state.assessSpendingLimit);
  const readSpendingLimit = useWalletStore(state => state.readSpendingLimit);
  // The account's spending-limit revision never crosses the intercom port - `serializeInternalError`
  // / `deserializeInternalError` (`lib/intercom/helpers.ts`) carry only `code` and, for this error, `symbol`
  // - so the unpriced challenge reads the account's current revision fresh, the same value
  // `authorizationMatches` re-reads server-side at redemption.
  const openUnpricedChallenge = useCallback(
    async (spends: readonly IConsumedAssetTotal[], expectedAttemptId?: number): Promise<boolean> => {
      if (!publicKey) return false;
      const configuration = await readSpendingLimit(publicKey);
      if (configuration === undefined || !isCurrentSubmission(expectedAttemptId)) return false;
      setSpendingLimitChallenge({
        unpriced: { accountId: publicKey, spends: [...spends], revision: configuration.revision },
        reviewedCalendarTarget: calendarTarget,
        operationId: sepolia.operation?.operationId
      });
      return true;
    },
    [publicKey, readSpendingLimit, isCurrentSubmission, calendarTarget, sepolia.operation]
  );
  // The initial USDCx balance can be a placeholder with unverified metadata.
  const scaleIsUnknown = !burnBalancesLoading && token !== undefined && !token.scaleIsKnown;

  const goToGeneratingTransaction = useCallback(
    (admission: RowAdmission) => {
      if (!mounted.current || !pageActiveRef.current || currentRowAdmission() !== admission) return;
      if (admission.txId === undefined || admission.navigated || !isViewingSendRoute()) return;
      admission.navigated = true;
      if (!command) clearSendDraft();
      else if (
        commandDrafts?.readDraft('send') &&
        commandDrafts.readSendDraftRevision() === reviewRevision &&
        commandDrafts.readSendAdmission()?.intent !== sendIntent
      )
        commandDrafts.clearDraft('send');
      navigate(
        `${fullPage ? '/generating-transaction-full' : '/generating-transaction'}/${encodeURIComponent(admission.txId)}`,
        HistoryAction.Replace
      );
    },
    [fullPage, command, commandDrafts, currentRowAdmission, reviewRevision, sendIntent]
  );

  useEffect(() => {
    if (!compactAdmission?.txId || !compactKey || !reviewEntry || !pageActive || !mounted.current) return;
    const liveLocation = createLocationState();
    if (
      liveLocation.pathname !== '/send/review' ||
      new URLSearchParams(liveLocation.search).get('reviewEntry') !== reviewEntry ||
      activeAccount.current !== publicKey ||
      useWalletStore.getState().currentAccount?.publicKey !== publicKey ||
      getEffectiveNetworkName() !== networkName ||
      getEffectiveRpcUrl() !== rpcUrl ||
      getCompactAdmission() !== compactAdmission
    )
      return;
    compactHandoffRef.current = compactKey;
    clearSendDraft(reviewEntry);
    writeCompactSendAdmission(compactKey);
    navigate(
      `${fullPage ? '/generating-transaction-full' : '/generating-transaction'}/${encodeURIComponent(compactAdmission.txId)}`,
      HistoryAction.Replace
    );
  }, [
    compactAdmission,
    compactKey,
    fullPage,
    getCompactAdmission,
    networkName,
    pageActive,
    publicKey,
    reviewEntry,
    rpcUrl
  ]);

  const recordRowAdmission = useCallback(
    (admission: RowAdmission, txId: string) => {
      if (admission.txId !== undefined) return;
      admission.txId = txId;
      const compact = admission.compact;
      if (compact) {
        if (readCompactSendAdmission(compact.key) !== compact.owner) return;
        transitionSendStepForSession(admission.sessionToken, 'continue');
        settleSendFlowForSession(admission.sessionToken, flow => flow.complete());
        writeCompactSendAdmission(compact.key, { ...compact.owner, txId });
        return;
      }
      if (currentRowAdmission() !== admission) {
        if (command) commandDrafts?.abortSendAdmission(sendIntent);
        return;
      }
      if (command) commandDrafts?.finishSendAdmission(sendIntent, txId);
      if (command && admission.departure) return;
      transitionSendStepForSession(admission.sessionToken, 'continue');
      settleSendFlowForSession(admission.sessionToken, flow => flow.complete());
      goToGeneratingTransaction(admission);
    },
    [command, commandDrafts, currentRowAdmission, goToGeneratingTransaction, sendIntent]
  );

  const releaseRowAdmission = useCallback(
    (admission: RowAdmission) => {
      const compact = admission.compact;
      if (compact && admission.txId === undefined && readCompactSendAdmission(compact.key) === compact.owner) {
        releaseSendDraftReview(compact.entry);
        writeCompactSendAdmission(compact.key);
      }
      if (currentRowAdmission() !== admission || admission.txId !== undefined) return;
      rowAdmissionRef.current = undefined;
      if (command) return;
      if (admission.departure === 'back') {
        transitionSendStepForSession(admission.sessionToken, 'back');
      } else if (admission.departure) {
        if (admission.departure === 'close') transitionSendStepForSession(admission.sessionToken, 'close');
        settleSendFlowForSession(admission.sessionToken, flow => flow.cancel());
      }
      if (admission.departure && mounted.current && pageActiveRef.current && isViewingSendRoute()) {
        departedRef.current = false;
        submittingRef.current = false;
        setIsSubmitting(false);
        setRequestingDepositAddress(false);
      }
    },
    [command, currentRowAdmission]
  );

  useLayoutEffect(() => {
    const prevActive = wasPageActiveRef.current;
    wasPageActiveRef.current = pageActive;
    if (!pageActive) {
      handleReviewDeparture();
      return;
    }
    if (prevActive) return;
    if (getCompactAdmission()) return;
    const admission = currentRowAdmission();
    if (admission) {
      goToGeneratingTransaction(admission);
      return;
    }
    departedRef.current = false;
    submittingRef.current = false;
    hasFailedAttemptRef.current = false;
    setIsSubmitting(false);
    setRequestingDepositAddress(false);
    setSpendingLimitChallenge(undefined);
    setSubmitError(undefined);
    setSubmitErrorId(undefined);
    const reopenSession = hadOwnedSessionBeforeCoverRef.current;
    hadOwnedSessionBeforeCoverRef.current = false;
    if (reopenSession && !hasOpenSendFlow()) enterSendFlow();
    reportSendStep('review');
    ownedSessionRef.current = getSendSessionToken();
  }, [currentRowAdmission, getCompactAdmission, goToGeneratingTransaction, handleReviewDeparture, pageActive]);

  const runSameChainSend = useCallback(
    async (authorization?: SpendingLimitAuthorization, reviewedCalendarTarget?: string, existingAttemptId?: number) => {
      if (!token || !publicKey || amountBaseUnits === undefined || !isCurrentSubmission(existingAttemptId)) return;
      if (currentRowAdmission() || getCompactAdmission()) return;
      const approvedCalendarTarget = authorization === undefined ? calendarTarget : reviewedCalendarTarget;
      if (authorization !== undefined && authorization.accountId !== publicKey) {
        setSpendingLimitChallenge(undefined);
        return;
      }
      const currentDraft = commandDrafts?.readDraft('send');
      const currentIntent =
        currentDraft &&
        JSON.stringify([
          currentDraft.reviewId ?? null,
          currentDraft.amount,
          currentDraft.recipientAddress,
          currentDraft.tokenId,
          currentDraft.bridgeNetwork,
          currentDraft.bridgeRoute
        ]);
      if (
        command &&
        (approvedCalendarTarget !== calendarTarget ||
          (approvedCalendarTarget !== undefined &&
            (commandDrafts?.readSendDraftRevision() !== reviewRevision ||
              currentIntent !== sendIntent ||
              currentDraft?.recall?.kind !== 'calendar' ||
              currentDraft.recall.target !== approvedCalendarTarget)))
      ) {
        setSubmitError(t('recallReviewChanged'));
        setSubmitErrorId('raw_send_submit_failed');
        setIsSubmitting(false);
        return;
      }
      let queueRecallBlocks = recallBlocks ? parseInt(recallBlocks) : undefined;
      if (command && approvedCalendarTarget !== undefined) {
        const target = parseCalendarRecallTarget(approvedCalendarTarget);
        if (!target || target <= new Date()) {
          setSubmitError(t('recallTimeInPast'));
          setSubmitErrorId('recallTimeInPast');
          setIsSubmitting(false);
          return;
        }
        queueRecallBlocks = dateTimeToRecallBlocks(target);
        if (target <= new Date()) {
          setSubmitError(t('recallTimeInPast'));
          setSubmitErrorId('recallTimeInPast');
          setIsSubmitting(false);
          return;
        }
        if (
          !Number.isSafeInteger(queueRecallBlocks) ||
          queueRecallBlocks < 1 ||
          queueRecallBlocks > MAX_RECALL_BLOCKS
        ) {
          setSubmitError(t('recallReviewChanged'));
          setSubmitErrorId('raw_send_submit_failed');
          setIsSubmitting(false);
          return;
        }
      }
      if (command && commandDrafts && !commandDrafts.beginSendAdmission(sendIntent)) return;
      const attemptId = existingAttemptId ?? ++submissionAttemptRef.current;
      setIsSubmitting(true);
      setSubmitError(undefined);
      setSubmitErrorId(undefined);
      setSpendingLimitChallenge(undefined);
      // Biometrics already passed, or this is the spending-limit authorization
      // that actually submits. Re-open a flow a previous error already settled.
      const isRetry = hasFailedAttemptRef.current;
      hasFailedAttemptRef.current = false;
      const submitSessionToken = beginSubmissionSession(isRetry);
      ownedSessionRef.current = submitSessionToken;
      const admission = beginRowAdmission(submitSessionToken, false);
      let txId: string | undefined;
      try {
        useWalletStore.getState().setLastCompletedTxHash(null);
        const commonArguments = [
          publicKey,
          to,
          token.id,
          sharePrivately ? NoteTypeEnum.Private : NoteTypeEnum.Public,
          amountBaseUnits,
          queueRecallBlocks,
          isDelegateProofEnabled()
        ] as const;
        if (command && approvedCalendarTarget !== undefined) {
          txId = verifiedName
            ? await initiateSendTransaction(
                ...commonArguments,
                authorization,
                undefined,
                approvedCalendarTarget,
                verifiedName
              )
            : await initiateSendTransaction(...commonArguments, authorization, undefined, approvedCalendarTarget);
        } else if (verifiedName) {
          txId = await initiateSendTransaction(...commonArguments, authorization, undefined, undefined, verifiedName);
        } else {
          txId =
            authorization === undefined
              ? await initiateSendTransaction(...commonArguments)
              : await initiateSendTransaction(...commonArguments, authorization);
        }
        if (isExtension()) {
          try {
            requestSWTransactionProcessing();
          } catch (error) {
            console.error(error);
          }
        }
        recordRowAdmission(admission, txId);
      } catch (error) {
        if (txId !== undefined) return;
        if (command) commandDrafts?.abortSendAdmission(sendIntent);
        if (!isCurrentSubmission(attemptId)) {
          if ((admission.compact || currentRowAdmission() === admission) && !admission.departure) {
            settleSendFlowForSession(submitSessionToken, flow => flow.fail(classifyError(error)));
          }
          return;
        }
        console.error(error);
        const spends = [{ faucetId: token.id, amount: amountBaseUnits }];
        const assessment = spendingLimitAssessmentFromError(error);
        if (assessment !== undefined) {
          transitionSendStepForSession(submitSessionToken, 'back', 'review');
          setSpendingLimitChallenge({ assessment, spends, reviewedCalendarTarget: approvedCalendarTarget });
          setIsSubmitting(false);
          return;
        }
        // `openUnpricedChallenge` reads spending-limit config and can itself throw. Caught here so
        // that failure still lands on the fallback error message and a re-enabled button below,
        // rather than skipping past both `setIsSubmitting(false)` calls and freezing the CTA.
        let opened = false;
        try {
          opened = isSpendingLimitPriceUnavailable(error) && (await openUnpricedChallenge(spends, attemptId));
        } catch (challengeError) {
          console.error(challengeError);
        }
        if (!isCurrentSubmission(attemptId)) return;
        if (opened) {
          transitionSendStepForSession(submitSessionToken, 'back', 'review');
          setIsSubmitting(false);
          return;
        }
        hasFailedAttemptRef.current = true;
        settleSendFlowForSession(submitSessionToken, flow => flow.fail(classifyError(error)));
        setSubmitError(
          error instanceof CalendarRecallReviewRequiredError
            ? t('recallReviewChanged')
            : error instanceof Error
              ? error.message
              : String(error)
        );
        setSubmitErrorId('raw_send_submit_failed');
        setIsSubmitting(false);
      } finally {
        releaseRowAdmission(admission);
      }
    },
    [
      amountBaseUnits,
      beginRowAdmission,
      beginSubmissionSession,
      calendarTarget,
      command,
      commandDrafts,
      currentRowAdmission,
      getCompactAdmission,
      openUnpricedChallenge,
      publicKey,
      recallBlocks,
      recordRowAdmission,
      releaseRowAdmission,
      reviewRevision,
      sharePrivately,
      verifiedName,
      to,
      token,
      sendIntent,
      isCurrentSubmission,
      t
    ]
  );

  const runBridgeSend = useCallback(
    async (authorization?: SpendingLimitAuthorization, existingAttemptId?: number) => {
      if (
        !token ||
        !publicKey ||
        amountBaseUnits === undefined ||
        epochQuoteUnavailable ||
        !isCurrentSubmission(existingAttemptId)
      )
        return;
      if (currentRowAdmission() || getCompactAdmission()) return;
      if (authorization !== undefined && authorization.accountId !== publicKey) {
        setSpendingLimitChallenge(undefined);
        return;
      }
      if (command && commandDrafts && !commandDrafts.beginSendAdmission(sendIntent)) return;
      const attemptId = existingAttemptId ?? ++submissionAttemptRef.current;
      setIsSubmitting(true);
      setSubmitError(undefined);
      setSubmitErrorId(undefined);
      setSpendingLimitChallenge(undefined);
      submissionAbort.current?.abort();
      const submission = new AbortController();
      submissionAbort.current = submission;
      const isRetry = hasFailedAttemptRef.current;
      hasFailedAttemptRef.current = false;
      const submitSessionToken = beginSubmissionSession(isRetry);
      ownedSessionRef.current = submitSessionToken;
      // Once the owner returns a row, a worker wake-up or receipt view failure cannot rearm Send.
      let admission: RowAdmission | undefined;
      let admittedId: string | undefined;
      const recordAdmission = (txId: string) => {
        if (admittedId !== undefined) return;
        admittedId = txId;
        if (admission) recordRowAdmission(admission, txId);
      };
      const wakeWorker = () => {
        if (isExtension()) {
          try {
            requestSWTransactionProcessing();
          } catch (error) {
            console.error(error);
          }
        }
      };
      let failureId: UserErrorId = 'raw_send_submit_failed';
      try {
        useWalletStore.getState().setLastCompletedTxHash(null);
        switch (route) {
          case 'near-intents': {
            const pair = nearIntentsQuote.pair;
            const reviewed = nearIntentsQuote.quote;
            if (!nearIntentsConfig || !pair || !reviewed || !nearIntentsRecipient) {
              failureId = 'oneClickQuoteUnavailable';
              throw new Error(t('oneClickQuoteUnavailable'));
            }
            // The deposit quote is asked for here, before the row exists, so this page names that wait. The
            // refund address and the account address are the Miden address of this account.
            setRequestingDepositAddress(true);
            const nearAdmission = beginRowAdmission(submitSessionToken, true);
            admission = nearAdmission;
            let txId: string;
            try {
              txId = await startNearIntentsSend({
                config: nearIntentsConfig,
                pair,
                amount: amountBaseUnits,
                recipient: nearIntentsRecipient,
                refundTo: publicKey,
                network: getEffectiveNetworkName(),
                accountId: publicKey,
                accountAddress: publicKey,
                // The send stops when the new quote pays less than the minimum that the user saw here.
                reviewedMinAmountOut: BigInt(reviewed.quote.minAmountOut),
                authorization,
                signal: submission.signal,
                isCurrent: () => {
                  if (!isCurrentSubmission(attemptId)) return false;
                  // NEAR checks this just before inserting the row, beyond the abortable quote request.
                  nearAdmission.abortable = false;
                  armCompactAdmission(nearAdmission);
                  return true;
                }
              });
            } finally {
              if (isCurrentSubmission(attemptId)) setRequestingDepositAddress(false);
            }
            recordAdmission(txId);
            wakeWorker();
            break;
          }
          case 'usdcx': {
            if (!bridgeNetworkObj || !isUsdcxWithdrawalAvailable(token.id)) {
              throw new UsdcxBurnError('usdcxUnsupportedFaucet');
            }
            if (!burnNetworkFeeBudget || !isCurrentUsdcxFeeBudget(burnNetworkFeeBudget)) {
              throw new UsdcxBurnError('usdcxBurnFeeUnavailable');
            }
            if (sepoliaBurn && (sepoliaBlocked || !sepolia.isCurrent())) {
              throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
            }
            admission = beginRowAdmission(submitSessionToken, false);
            const txId = await initiateUsdcxBurn({
              senderPublicKey: publicKey,
              faucetId: token.id,
              amount: amountBaseUnits,
              destinationAddress: to,
              destinationChainId: bridgeNetworkObj.chainId,
              networkFeeBudget: burnNetworkFeeBudget,
              spendingLimitAuthorization: authorization,
              ...(sepoliaBurn
                ? { operation: sepolia.operation, checks: sepolia.checks, signal: submission.signal }
                : {})
            });
            recordAdmission(txId);
            wakeWorker();
            break;
          }
          case 'agglayer': {
            // This page also opens from its URL, so it re-checks; after the route step that costs no RPC.
            if (!(await isAgglayerFaucetAllowed(token.id, getEffectiveRpcUrl(), bridgeNetworkObj?.chainId))) {
              failureId = 'agglayerTokenUnsupported';
              throw new Error(t('agglayerTokenUnsupported'));
            }
            if (!isCurrentSubmission(attemptId)) {
              if (command) commandDrafts?.abortSendAdmission(sendIntent);
              return;
            }
            admission = beginRowAdmission(submitSessionToken, false);
            const txId = await initiateB2AggBridge({
              destinationChainId: bridgeNetworkObj?.chainId,
              amount: amountBaseUnits,
              faucetId: token.id,
              destinationAddress: to as `0x${string}`,
              senderPublicKey: publicKey,
              guardianProvider: zustandProvider,
              spendingLimitAuthorization: authorization
            });
            recordAdmission(txId);
            wakeWorker();
            break;
          }
          default: {
            if (!epochQuote.address || epochQuote.decimals === undefined || !epochQuote.validity) {
              if (command) commandDrafts?.abortSendAdmission(sendIntent);
              if (!isCurrentSubmission(attemptId)) return;
              restoreSendReviewIfSubmittingForSession(submitSessionToken);
              setIsSubmitting(false);
              return;
            }
            admission = beginRowAdmission(submitSessionToken, false);
            const { txId } = await bridgeEpochSend({
              minimumOutputBaseUnits: epochMinimumOutput,
              reviewedQuote: {
                validity: epochQuote.validity,
                outputTokenAddress: epochQuote.address,
                outputTokenDecimals: epochQuote.decimals
              },
              destinationChainId: bridgeNetworkObj?.chainId,
              amount: amountBaseUnits,
              faucetId: token.id,
              destinationAddress: to as `0x${string}`,
              senderPublicKey: publicKey,
              deps: { signTransaction, guardianProvider: zustandProvider },
              onRowCreated: recordAdmission,
              spendingLimitAuthorization: authorization
            });
            if (txId !== undefined) recordAdmission(txId);
            else if (admittedId === undefined) {
              if (command) commandDrafts?.abortSendAdmission(sendIntent);
              const current = isCurrentSubmission(attemptId);
              if (admission.compact || current) restoreSendReviewIfSubmittingForSession(submitSessionToken);
              if (!current) return;
              setIsSubmitting(false);
            }
          }
        }
      } catch (error) {
        if (admittedId !== undefined) return;
        // The queue's rejection before a returned or observed row leaves nothing admitted.
        if (command) commandDrafts?.abortSendAdmission(sendIntent);
        // A send that the page or account left behind shows nothing: no error and no state update.
        if (
          !isCurrentSubmission(attemptId) ||
          error instanceof NearIntentsSendSupersededError ||
          (route === 'near-intents' && submission.signal.aborted)
        ) {
          if (
            admission &&
            !admission.departure &&
            (admission.compact || (currentRowAdmission() === admission && !submission.signal.aborted))
          ) {
            settleSendFlowForSession(submitSessionToken, flow => flow.fail(classifyError(error)));
          }
          return;
        }
        console.error(error);
        const spends = [{ faucetId: token.id, amount: amountBaseUnits }];
        const assessment = spendingLimitAssessmentFromError(error);
        if (assessment !== undefined) {
          transitionSendStepForSession(submitSessionToken, 'back', 'review');
          setSpendingLimitChallenge({ assessment, spends, operationId: sepolia.operation?.operationId });
          setIsSubmitting(false);
          return;
        }
        // See `runSameChainSend`: guard against `openUnpricedChallenge` itself throwing, or a
        // storage read failure here leaves the CTA disabled forever with no visible error.
        let opened = false;
        try {
          opened = isSpendingLimitPriceUnavailable(error) && (await openUnpricedChallenge(spends, attemptId));
        } catch (challengeError) {
          console.error(challengeError);
        }
        if (!isCurrentSubmission(attemptId)) return;
        if (opened) {
          transitionSendStepForSession(submitSessionToken, 'back', 'review');
          setIsSubmitting(false);
          return;
        }
        hasFailedAttemptRef.current = true;
        settleSendFlowForSession(submitSessionToken, flow => flow.fail(classifyError(error)));
        if (route === 'near-intents') {
          // A NEAR Intents failure has a known message; the raw text of a 1Click error is not for the user.
          const nearIntentsFailure = ((): UserErrorId => {
            if (failureId !== 'raw_send_submit_failed') return failureId;
            return error instanceof Error ? nearIntentsSendFailureId(error) : 'oneClickSubmitFailed';
          })();
          setSubmitErrorId(nearIntentsFailure);
          setSubmitError(t(nearIntentsFailure));
          setIsSubmitting(false);
          return;
        }
        if (sepoliaBurn) {
          sepolia.invalidate();
          if (!(error instanceof UsdcxBurnError) || !isUserErrorId(error.translationKey)) {
            setSubmitErrorId('bridgeReviewChanged');
            setSubmitError(t('bridgeReviewChanged'));
            setIsSubmitting(false);
            return;
          }
        }
        setSubmitErrorId(
          error instanceof EpochReviewChangedError
            ? error.translationKey
            : error instanceof UsdcxBurnError && isUserErrorId(error.translationKey)
              ? error.translationKey
              : failureId
        );
        setSubmitError(
          error instanceof EpochReviewChangedError
            ? t(error.translationKey)
            : error instanceof UsdcxBurnError
              ? t(error.translationKey, error.values)
              : error instanceof Error
                ? error.message
                : String(error)
        );
        setIsSubmitting(false);
      } finally {
        if (admission) releaseRowAdmission(admission);
      }
    },
    [
      amountBaseUnits,
      armCompactAdmission,
      beginRowAdmission,
      beginSubmissionSession,
      bridgeNetworkObj,
      burnNetworkFeeBudget,
      sepolia,
      sepoliaBurn,
      sepoliaBlocked,
      command,
      commandDrafts,
      epochMinimumOutput,
      epochQuote.address,
      epochQuote.decimals,
      epochQuote.validity,
      epochQuoteUnavailable,
      currentRowAdmission,
      getCompactAdmission,
      nearIntentsConfig,
      nearIntentsQuote.pair,
      nearIntentsQuote.quote,
      nearIntentsRecipient,
      openUnpricedChallenge,
      publicKey,
      recordRowAdmission,
      releaseRowAdmission,
      route,
      sendIntent,
      signTransaction,
      t,
      to,
      token,
      isCurrentSubmission
    ]
  );

  const selectedCalendarDate = parseCalendarRecallTarget(calendarTarget);
  const recallInvalid =
    command &&
    !isBridge &&
    !recallNever &&
    (calendarTarget !== undefined
      ? !selectedCalendarDate ||
        selectedCalendarDate <= new Date() ||
        !recallDate ||
        !/^\d{2}:\d{2}$/.test(recallTime) ||
        combineDateAndTime(recallDate, recallTime).getTime() !== selectedCalendarDate.getTime()
      : restoredDraft?.recall?.kind === 'scheduled' &&
        (!recallDate ||
          !Number.isFinite(recallDate.getTime()) ||
          !/^\d{2}:\d{2}$/.test(recallTime) ||
          combineDateAndTime(recallDate, recallTime) <= new Date() ||
          !recallBlocks ||
          !/^[1-9]\d*$/.test(recallBlocks)));
  const onSubmit = useCallback(async () => {
    if (
      submittingRef.current ||
      sepoliaBlocked ||
      currentRowAdmission() ||
      getCompactAdmission() ||
      compactHandoffHeld() ||
      bridgeBlocked ||
      tokenHeld ||
      epochQuoteUnavailable ||
      recallInvalid ||
      (command && sendAdmission?.status === 'pending')
    ) {
      recordSendActionWithoutProgress();
      return;
    }
    if (sepoliaBurn && !sepolia.isCurrent()) {
      sepolia.invalidate();
      recordSendActionWithoutProgress();
      return;
    }
    if (isSubmitting || burnBalancesLoading || !token || !publicKey || amountBaseUnits === undefined) {
      recordSendActionWithoutProgress();
      return;
    }
    if (!token.scaleIsKnown) {
      setSubmitError(t('unknownTokenScale'));
      setSubmitErrorId('unknownTokenScale');
      recordSendActionWithoutProgress();
      return;
    }
    const spends = [{ faucetId: token.id, amount: amountBaseUnits }];
    const attemptId = ++submissionAttemptRef.current;
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(undefined);
    setSubmitErrorId(undefined);
    try {
      const assessment = await assessSpendingLimit(publicKey, spends);
      if (!isCurrentSubmission(attemptId)) return;
      if (sepoliaBurn && !sepolia.isCurrent()) {
        sepolia.invalidate();
        recordSendActionWithoutProgress();
        setIsSubmitting(false);
        return;
      }
      if (assessment !== undefined && assessment.breach !== undefined) {
        setSpendingLimitChallenge({
          assessment,
          spends,
          reviewedCalendarTarget: calendarTarget,
          operationId: sepolia.operation?.operationId
        });
        setIsSubmitting(false);
        return;
      }
      const confirmed = await confirmSensitiveAction(t('confirmSendReason'), probeHardwareProtector);
      if (!isCurrentSubmission(attemptId)) return;
      if (!confirmed) {
        setIsSubmitting(false);
        return;
      }
      if (isBridge) {
        await runBridgeSend(undefined, attemptId);
      } else {
        await runSameChainSend(undefined, undefined, attemptId);
      }
    } catch (error) {
      console.error(error);
      if (!isCurrentSubmission(attemptId)) return;
      // See `runSameChainSend`: guard against `openUnpricedChallenge` itself throwing, or a
      // storage read failure here leaves the CTA disabled forever with no visible error.
      let opened = false;
      try {
        opened = isSpendingLimitPriceUnavailable(error) && (await openUnpricedChallenge(spends, attemptId));
      } catch (challengeError) {
        console.error(challengeError);
      }
      if (!isCurrentSubmission(attemptId)) return;
      if (opened) {
        setIsSubmitting(false);
        return;
      }
      recordSendActionWithoutProgress();
      setSubmitError(sepoliaBurn ? t('bridgeReviewChanged') : error instanceof Error ? error.message : String(error));
      setSubmitErrorId(sepoliaBurn ? 'bridgeReviewChanged' : 'raw_send_submit_failed');
      setIsSubmitting(false);
    } finally {
      if (isCurrentSubmission(attemptId)) submittingRef.current = false;
    }
  }, [
    bridgeBlocked,
    tokenHeld,
    epochQuoteUnavailable,
    recallInvalid,
    calendarTarget,
    command,
    currentRowAdmission,
    getCompactAdmission,
    compactHandoffHeld,
    sendAdmission,
    amountBaseUnits,
    assessSpendingLimit,
    isBridge,
    isSubmitting,
    burnBalancesLoading,
    sepolia,
    sepoliaBurn,
    sepoliaBlocked,
    openUnpricedChallenge,
    publicKey,
    runBridgeSend,
    runSameChainSend,
    t,
    token,
    isCurrentSubmission
  ]);

  const handleSpendingLimitResult = useCallback(
    (authorization: SpendingLimitAuthorization | undefined) => {
      setSpendingLimitChallenge(undefined);
      if (authorization !== undefined && spendingLimitChallenge?.operationId === sepolia.operation?.operationId) {
        if (isBridge) {
          void runBridgeSend(authorization);
        } else {
          void runSameChainSend(authorization, spendingLimitChallenge?.reviewedCalendarTarget);
        }
      }
    },
    [isBridge, runBridgeSend, runSameChainSend, spendingLimitChallenge, sepolia.operation]
  );

  // The account is the only identity both the `assessment` and `unpriced` challenge shapes carry
  // (usd/spends amounts don't survive as comparable fields on the domain types any more), so this
  // guard closes the drawer if the active account changes while it's open; a stale credential for
  // any other reason is still caught by the backend's own authorization re-check at redemption.
  useEffect(() => {
    if (spendingLimitChallenge === undefined) return;
    const accountId = spendingLimitChallenge.assessment?.accountId ?? spendingLimitChallenge.unpriced?.accountId;
    if (accountId !== publicKey || spendingLimitChallenge.operationId !== sepolia.operation?.operationId) {
      setSpendingLimitChallenge(undefined);
    }
  }, [publicKey, spendingLimitChallenge, sepolia.operation]);

  function renderReview(): React.ReactElement {
    const burnErrorId =
      burnIssue?.key ??
      sepolia.refusal?.key ??
      (sepolia.funding === 'insufficient'
        ? 'amountMustBeLessThanBalance'
        : sepolia.unavailable
          ? 'usdcxPayoutQuoteUnavailable'
          : undefined);
    const burnValidationError = burnErrorId ? t(burnErrorId, burnIssue?.values ?? sepolia.refusal?.values) : undefined;

    // Deep-link guards — after all hooks. Address/amount are checkable
    // immediately; token existence and balance only once balances load. A cross-chain
    // recipient is valid here too: it leaves Miden through the bridge or NEAR Intents. Self-sends are
    // rejected (SendManager blocks them at entry; this covers direct routing).
    const paramsInvalid =
      !tokenId ||
      !(parseFloat(amount) > 0) ||
      !isValidRecipientAddress(to) ||
      sameWalletAccountId(to, publicKey ?? '') ||
      (command &&
        !!restoredDraft &&
        (restoredDraft.tokenId !== tokenId ||
          restoredDraft.amount !== amount ||
          restoredDraft.recipientAddress !== to ||
          (isBridge && (restoredDraft.bridgeNetwork !== network || restoredDraft.bridgeRoute !== route))));
    // A cross-chain send must know its destination network, otherwise the review
    // rows and the submit path have nothing to act on.
    const bridgeParamsInvalid = (() => {
      if (!isBridge) return false;
      switch (route) {
        case undefined:
          return true;
        case 'near-intents':
          // A Solana, Bitcoin or NEAR network comes from the bridge config, so the page waits for the document.
          if (bridgeConfig.status !== 'ready') return false;
          return (
            !sendNetwork?.nearIntentsChainId ||
            !nearIntentsRecipient ||
            !isValidNearIntentsAddress(sendNetwork.kind, nearIntentsRecipient)
          );
        case 'usdcx':
          return (
            detectAddressChain(to) !== 'ethereum' ||
            !bridgeNetworkObj ||
            !isUsdcxBridgeNetwork(network) ||
            (!!token && !isUsdcxWithdrawalAvailable(token.id, bridgeNetworkObj.chainId))
          );
        default:
          return detectAddressChain(to) !== 'ethereum' || !bridgeNetworkObj || !isEpochBridgeNetwork(network);
      }
    })();
    const tokenInvalid =
      isRetiredTransferToken(bridgeConfig, tokenId, nativeFaucetId) ||
      (!burnBalancesLoading &&
        !!balanceData &&
        (!token || typedAmountExceedsBalance(amount, token.balance, token.decimals)));
    const precisionErrorId = amountExceedsPrecision ? 'amountExceedsTokenDecimals' : undefined;
    const reviewError = scaleIsUnknown
      ? t('unknownTokenScale')
      : (submitError ??
        (precisionErrorId ? t(precisionErrorId) : recallInvalid ? t('recallTimeInPast') : burnValidationError));
    const reviewErrorId = scaleIsUnknown
      ? 'unknownTokenScale'
      : submitError !== undefined
        ? submitErrorId
        : (precisionErrorId ?? (recallInvalid ? 'recallTimeInPast' : burnErrorId));
    if (
      command &&
      sendAdmission?.status === 'admitted' &&
      sendAdmission.intent === sendIntent &&
      sendAdmission.revision === reviewRevision &&
      sendAdmission.txId
    ) {
      return (
        <Redirect
          to={`${fullPage ? '/generating-transaction-full' : '/generating-transaction'}/${encodeURIComponent(sendAdmission.txId)}`}
        />
      );
    }
    // A parked admission already owns its row handoff, even if the token balance changed during lock.
    if (
      !compactAdmission &&
      !compactHandoffHeld() &&
      (paramsInvalid ||
        bridgeParamsInvalid ||
        tokenInvalid ||
        (command && commandReviewId !== undefined && (!commandReviewId || restoredDraft?.reviewId !== commandReviewId)))
    ) {
      return <Redirect to="/send" />;
    }

    // Only an explicitly authored Command calendar choice has a stable estimated instant.
    // Default, manual/E2E relative choices and Never retain their original offset labels.
    const expirationLabel = (() => {
      if (command && calendarTarget !== undefined)
        return selectedCalendarDate
          ? `${t('recallEstimated')} ${format(selectedCalendarDate, 'dd MMM yyyy, HH:mm', { locale: getDateFnsLocale() })}`
          : t('recallTimeInPast');
      if (!recallBlocks) return recallNever ? t('never') : t('none');
      const secs = parseInt(recallBlocks, 10) * SECONDS_PER_BLOCK;
      if (secs < 180) return t('expiresInSeconds', { seconds: String(Math.max(1, secs)) });
      if (secs < 1800) return t('expiresInMinutes', { minutes: String(Math.ceil(secs / 60)) });
      const rel = formatDistanceToNow(addSeconds(new Date(), secs), { addSuffix: true });
      return rel.charAt(0).toUpperCase() + rel.slice(1);
    })();

    // A same-chain send with an expiry can be taken back once it passes.
    const comesBack =
      !isBridge &&
      (command && calendarTarget !== undefined ? selectedCalendarDate !== undefined : Boolean(recallBlocks));

    // Agglayer carries the bridgeable token 1:1, so it receives what was typed; the Fast route
    // forward-quotes the USDC output, rounded down so it never promises more than arrives. Show a
    // skeleton only while the Fast quote is still loading. Circle payout rows own their quote.
    // NEAR Intents shows its dry quote: what the recipient gets, the minimum after slippage and the time estimate.
    const nearIntentsDestination = nearIntentsQuote.pair?.destination;
    const nearIntentsReady = nearIntentsQuote.status === 'ready' ? nearIntentsQuote.quote : undefined;
    const nearIntentsMinimum =
      nearIntentsReady && nearIntentsDestination
        ? formatNearIntentsAmount(nearIntentsReady.quote.minAmountOut, nearIntentsDestination.decimals)
        : undefined;
    const youReceiveLoading =
      isBridge &&
      ((route === 'epoch' && epochQuote.loading) || (isNearIntents && nearIntentsQuote.status === 'loading'));
    const youReceive = ((): { amount?: string | null; symbol: string } => {
      switch (route) {
        // AggLayer receives the sent token.
        case 'agglayer':
          return { amount: formatMoneyAmount(amount, 'typed'), symbol: token?.name ?? '' };
        case 'near-intents':
          return {
            amount:
              nearIntentsReady && nearIntentsDestination
                ? formatNearIntentsAmount(nearIntentsReady.quote.amountOut, nearIntentsDestination.decimals)
                : undefined,
            symbol: nearIntentsDestination?.symbol ?? ''
          };
        // A Fast output takes the bridge USDC label only when it is that token.
        default:
          return {
            amount: formatMoneyAmount(epochQuote.amount, 'receives', epochQuote.symbol),
            symbol: epochOutputIsBridgeUsdc(
              bridgeConfig,
              bridgeNetworkObj?.chainId,
              epochQuote.symbol,
              epochQuote.address
            )
              ? evmUsdcLabel(bridgeConfig, epochQuote.symbol)
              : epochQuote.symbol
          };
      }
    })();
    const youReceiveAmount = youReceive.amount;
    const youReceiveSymbol = youReceive.symbol;
    const youReceiveLabel =
      youReceiveAmount != null ? `≈ ${youReceiveAmount} ${youReceiveSymbol}`.trim() : youReceiveSymbol;
    const nearIntentsMinimumLabel =
      nearIntentsMinimum !== undefined ? `${nearIntentsMinimum} ${youReceiveSymbol}` : youReceiveSymbol;
    const nearIntentsArrival = nearIntentsReady ? nearIntentsArrivalText(t, nearIntentsReady.quote.timeEstimate) : '';
    const { routeLabel, arrivalLabel } = ((): { routeLabel: string; arrivalLabel: string } => {
      switch (route) {
        case 'usdcx':
          return { routeLabel: t('usdcxRouteLabel'), arrivalLabel: '' };
        case 'agglayer':
          return { routeLabel: t('slow'), arrivalLabel: t('slowArrival') };
        // NEAR Intents shows its arrival estimate in a row of its own, from the quote.
        case 'near-intents':
          return { routeLabel: t('bridgeRouteNearIntents'), arrivalLabel: '' };
        default:
          return { routeLabel: t('fast'), arrivalLabel: t('fastArrival') };
      }
    })();
    const sendNetworkName = sendNetwork?.name ?? bridgeNetworkObj?.name ?? t('ethereum');
    // The CTA names the consequence of a non-default choice, so a public send is never confirmed by a button that
    // reads like a private one. While 1Click makes the deposit address the label names that wait.
    const submitTitle = (() => {
      if (requestingDepositAddress) return t('nearIntentsSendGeneratingDepositAddress');
      return sharePrivately ? t('sendPayment') : t('sendPublicly');
    })();

    const submitDisabled =
      bridgeBlocked ||
      tokenHeld ||
      epochQuoteUnavailable ||
      isSubmitting ||
      compactAdmission !== undefined ||
      compactHandoffHeld() ||
      (command && sendAdmission?.status === 'pending') ||
      scaleIsUnknown ||
      amountExceedsPrecision ||
      sepoliaBlocked ||
      (isUsdcxBurn && (burnBalancesLoading || !token || !!burnValidationError || !burnFeeReady)) ||
      (isNearIntents && nearIntentsQuote.status !== 'ready') ||
      recallInvalid;
    const ReviewLayout = command ? CommandSendReview : SendStepLayout;
    // Short in the row; a tap pops the whole address up in a bubble for a last check before funds move.
    const recipientAddressToggle = to ? (
      <>
        <button
          ref={addressAnchorRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={showFullAddress}
          aria-label={t('showFullAddress')}
          data-testid="review-recipient-address"
          onClick={() => {
            hapticLight();
            setShowFullAddress(shown => !shown);
          }}
          className="block min-w-0 text-right"
        >
          {truncateAddress(to)}
        </button>
        <Popover
          open={showFullAddress}
          onClose={() => setShowFullAddress(false)}
          anchorRef={addressAnchorRef}
          align="end"
          pointer
          aria-label={t('showFullAddress')}
          screenKey="review-recipient-address"
          data-testid="review-recipient-address-bubble"
        >
          <p className="break-all p-3 text-left text-bubble text-ink select-text">{to}</p>
        </Popover>
      </>
    ) : null;
    return (
      <div ref={carryRef} className={command ? 'flex flex-col' : 'flex h-full min-h-0 flex-col bg-app-bg'}>
        <NetworkModeBanner />
        <ReviewLayout
          title={t('reviewDetails')}
          headerAlign="center"
          onBack={handleBack}
          formId={command ? formId : undefined}
          onFormSubmit={() => {
            if (submitDisabled) {
              recordSendActionWithoutProgress();
              return;
            }
            void onSubmit();
          }}
          onClose={handleClose}
          footer={
            <div className="flex flex-col gap-2">
              {retryBurnBalance && (
                <Notice
                  tone="negative"
                  errorId="tokenDetailBalanceUnavailable"
                  role="alert"
                  trailing={
                    <Button
                      type="button"
                      size="sm"
                      title={t('retry')}
                      variant={ButtonVariant.Secondary}
                      onClick={retryBalanceRead}
                      disabled={balanceReadInFlight}
                      data-testid="review-balance-retry"
                    />
                  }
                >
                  {t('tokenDetailBalanceUnavailable')}
                </Notice>
              )}
              {(scaleIsUnknown || submitError || amountExceedsPrecision || burnValidationError || recallInvalid) && (
                <ReviewErrorMessage message={reviewError} errorId={reviewErrorId} />
              )}
              {sepolia.unavailable && (
                <Button
                  type="button"
                  size="sm"
                  title={t('retry')}
                  variant={ButtonVariant.Secondary}
                  onClick={() => {
                    hapticLight();
                    setSubmitError(undefined);
                    setSubmitErrorId(undefined);
                    sepolia.retry();
                  }}
                  disabled={isSubmitting}
                  data-testid="review-quote-retry"
                />
              )}
              {/* On mobile a swipe sends, so a stray tap cannot move funds; desktop, extension and Command keep a button. */}
              {isMobile() && !command ? (
                <SwipeToConfirm
                  label={
                    requestingDepositAddress
                      ? t('nearIntentsSendGeneratingDepositAddress')
                      : sharePrivately
                        ? t('swipeToSend')
                        : t('swipeToSendPublicly')
                  }
                  onConfirm={() => void onSubmit()}
                  disabled={submitDisabled}
                  // While 1Click makes the deposit address keep the label visible instead of fading it out.
                  loading={isSubmitting}
                  showLabelWhileLoading={requestingDepositAddress}
                  accent="send"
                  data-testid="send-review-submit"
                />
              ) : (
                <Button
                  type={command ? 'submit' : 'button'}
                  form={command ? formId : undefined}
                  // The CTA names the consequence of a non-default choice, so a public send is never
                  // confirmed by a button that reads like a private one.
                  title={submitTitle}
                  variant={ButtonVariant.Primary}
                  accent="send"
                  onClick={command ? undefined : onSubmit}
                  // While 1Click makes the deposit address the label names that wait instead of the spinner,
                  // which would hide the label.
                  isLoading={
                    (isSubmitting && !requestingDepositAddress) || (command && sendAdmission?.status === 'pending')
                  }
                  // Disabled rather than merely rejected on press: the reason is known
                  // before the user reaches for the button, and letting them tap a live
                  // CTA only to be refused reads as a wallet fault rather than a
                  // deliberate refusal.
                  disabled={submitDisabled}
                  data-testid="send-review-submit"
                  className="w-full max-w-none"
                />
              )}
            </div>
          }
        >
          {usesBridgeFeature && (
            <FeatureUnavailableNotice feature={selectedBridgeFeature} availability={bridgeAvailability} />
          )}
          {/* A held token never reaches a rendered bridge review, so this never stacks on the notice above. */}
          {tokenHeld && (
            <Notice
              tone="warning"
              icon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}
              data-testid="review-held-notice"
            >
              {t('sendTokenAvailabilityChecking')}
            </Notice>
          )}
          {sepoliaBurn && <SepoliaGuardianNotice />}
          {/* The amount is the page's hero, in the same place as on the amount step. */}
          <Hero
            data-testid="review-amount"
            className="mt-3"
            visual={
              <span className="flex" data-carry-grow="">
                <TokenLogo faucetId={tokenId} size="2xl" />
              </span>
            }
            value={
              <TokenAmount
                amount={amount}
                symbol={tokenLabel}
                formatting="exact"
                data-carry="amount"
                data-carry-lead=""
                data-carry-value={amount}
              />
            }
            subtitle={
              token?.scaleIsKnown && (
                <span data-carry="fiat">
                  <TokenUsdValue
                    amount={amount}
                    decimals={token.decimals}
                    faucetId={token.id}
                    symbol={token.name}
                    className="font-heading text-base leading-[22px] font-bold text-muted"
                  />
                </span>
              )
            }
          />

          <DetailCard face="heading" className="mt-6" listClassName="tx-stage-list">
            {/* The full address is shown inline so the last look before funds move can verify every
              character. A first-time recipient carries a tag beside the label. */}
            <DetailRow
              label={t('to')}
              className="[&>span:first-child]:min-w-0"
              data-testid="review-row-to"
              badge={
                isNewRecipient ? (
                  <motion.span {...fade}>
                    <Pill size="tag" tone="muted" data-testid="review-new-recipient">
                      {t('newRecipient')}
                    </Pill>
                  </motion.span>
                ) : undefined
              }
            >
              {verifiedName ? (
                <div className="flex min-w-0 flex-col items-end text-right">
                  <span data-testid="review-recipient-name" className="block font-semibold text-ink">
                    {verifiedName}
                  </span>
                  {recipientAddressToggle}
                </div>
              ) : (
                recipientAddressToggle
              )}
            </DetailRow>
            {/* A plain value with the network's mark, like every other row: a chip here read as a button. */}
            <DetailRow label={t('network')}>
              <span className="flex items-center gap-1.5">
                <NetworkLogo kind={isBridge ? 'ethereum' : 'miden'} network={sendNetwork?.id ?? bridgeNetworkObj?.id} />
                {isBridge ? sendNetworkName : t('miden')}
              </span>
            </DetailRow>

            {/* The exact fee is `baseFee x (floor(log2(cycles)) + 1)` and cycles are not known until
              the transaction is proven, so this quotes the upper bound the wallet already reserves
              against — the same amount the amount step withheld from `Available`. Absent on a
              zero-fee chain and before discovery; see `useNetworkFeeEstimate`. */}
            {networkFee && !isUsdcxBurn && (
              // A Miden send has one fee, so its row says just that; a bridge send names the network's, since its
              // route takes fees of its own. The receipt shows what was paid.
              <DetailRow
                label={t(isBridge ? 'networkFeeMax' : 'sendFee')}
                token={
                  networkFeeDetails?.faucetId
                    ? { faucetId: networkFeeDetails.faucetId }
                    : nativeFaucetId
                      ? { faucetId: nativeFaucetId }
                      : undefined
                }
                sub={
                  networkFeeDetails && (
                    <TokenUsdValue {...networkFeeDetails} faucetId={networkFeeDetails.faucetId ?? undefined} />
                  )
                }
              >
                {networkFee}
              </DetailRow>
            )}

            {isBridge ? (
              <>
                <DetailRow label={t('route')}>{`${routeLabel} ${arrivalLabel}`.trim()}</DetailRow>
                {isUsdcxBurn ? (
                  <>
                    <DetailRow
                      label={t('usdcxMinimumBurn')}
                      token={{ faucetId: tokenId }}
                      sub={
                        token?.scaleIsKnown && (
                          <TokenUsdValue
                            amount={burnMinimum}
                            decimals={USDCX_DECIMALS}
                            faucetId={token.id}
                            symbol={token.name}
                          />
                        )
                      }
                    >
                      <TokenAmount amount={burnMinimum} decimals={USDCX_DECIMALS} symbol="USDCx" formatting="exact" />
                    </DetailRow>
                    <DetailRow
                      label={t('networkFeeMax')}
                      token={
                        burnFeeReady && burnNetworkFeeBudget ? { faucetId: nativeFaucetId ?? undefined } : undefined
                      }
                      sub={t('usdcxSponsorshipFee', { symbol: nativeSymbol })}
                    >
                      {burnFeeReady && burnNetworkFeeBudget ? (
                        <TokenAmount
                          amount={BigInt(burnNetworkFeeBudget.maxAmount)}
                          decimals={nativeMetadata.decimals}
                          symbol={nativeSymbol}
                          formatting="exact"
                        />
                      ) : (
                        <span role="status">
                          {t(
                            waitingForBurnFeeScale
                              ? 'loading'
                              : burnFee.status === 'pending'
                                ? 'usdcxBurnFeeMeasuring'
                                : 'usdcxBurnFeeUnavailable'
                          )}
                        </span>
                      )}
                    </DetailRow>
                    {bridgeNetworkObj && amountBaseUnits !== undefined && (
                      <UsdcxPayoutRows
                        chainId={bridgeNetworkObj.chainId}
                        quote={sepolia.operation?.review.quote}
                        loading={sepolia.loading}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <DetailRow
                      label={t('youReceive')}
                      // NEAR Intents delivers another chain's token, which has no Miden faucet to draw.
                      token={youReceiveLoading || isNearIntents ? undefined : { faucetId: tokenId }}
                      data-testid="review-row-you-receive"
                      sub={
                        !youReceiveLoading && route === 'agglayer' && token?.scaleIsKnown ? (
                          <TokenUsdValue
                            amount={amount}
                            decimals={token.decimals}
                            faucetId={token.id}
                            symbol={token.name}
                          />
                        ) : !youReceiveLoading && route === 'epoch' && epochQuote.amount !== undefined ? (
                          <EvmUsdValue
                            amount={epochQuote.amount}
                            decimals={epochQuote.decimals ?? USDCX_DECIMALS}
                            chainId={bridgeNetworkObj?.chainId}
                            address={epochQuote.address}
                          />
                        ) : undefined
                      }
                    >
                      {youReceiveLoading ? <Skeleton className="h-6 w-28" /> : youReceiveLabel}
                    </DetailRow>
                    {isNearIntents && (
                      <>
                        <DetailRow label={t('oneClickMinimumReceived')} data-testid="review-row-minimum-received">
                          {youReceiveLoading ? <Skeleton className="h-6 w-28" /> : nearIntentsMinimumLabel}
                        </DetailRow>
                        <DetailRow label={t('oneClickArrival')} data-testid="review-row-arrival">
                          {youReceiveLoading ? <Skeleton className="h-6 w-20" /> : nearIntentsArrival}
                        </DetailRow>
                      </>
                    )}
                  </>
                )}
              </>
            ) : (
              // The transfer type and the expiration are the two choices a same-chain send offers;
              // both fold under one row, whose summary names them while it is closed.
              <DetailDisclosure
                title={t('advancedOptions')}
                summary={t(transferType)}
                summarySub={expirationLabel}
                summaryPlacement="end"
                summaryEmphasis={!sharePrivately}
                travel
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
                data-testid="review-advanced-options"
              >
                <DetailRow
                  ref={transferTypeRowRef}
                  label={t('transferType')}
                  onClick={() => setShowTransferType(true)}
                  aria-haspopup="dialog"
                  disabled={isSubmitting}
                  data-testid="review-row-transfer-type"
                >
                  <span data-travel="summary">{t(transferType)}</span>
                </DetailRow>
                {/* What happens once the expiry passes waits in the (i). */}
                <DetailRow
                  ref={expirationRowRef}
                  label={t('expires')}
                  info={
                    comesBack ? (
                      <InfoHint label={t('moreInfoAbout', { label: t('expires') })} data-testid="review-recall-note">
                        {t('recallReturnsNote', { amount: `${amount} ${tokenLabel}` })}
                      </InfoHint>
                    ) : undefined
                  }
                  onClick={() => setShowCalendar(true)}
                  aria-haspopup="dialog"
                  disabled={isSubmitting}
                  data-testid="review-row-expiration"
                >
                  <span data-travel="summarySub">{expirationLabel}</span>
                </DetailRow>
              </DetailDisclosure>
            )}
          </DetailCard>
          {/* What a public note gives away stays on the page whether or not Advanced options is open:
            the choice is made in a sheet, and the consequence must survive closing both. */}
          <AnimatePresence initial={false}>
            {!isBridge && !sharePrivately && (
              <motion.div key="public-transfer-notice" className="overflow-hidden" {...reveal}>
                <Notice
                  tone="warning"
                  title={t('publicTransfer')}
                  icon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}
                  className="mt-3"
                  data-testid="review-public-notice"
                >
                  {t('publicTransferNotice')}
                </Notice>
              </motion.div>
            )}
          </AnimatePresence>
          {isNearIntents && (
            <div className="mt-3 flex flex-col gap-2 px-4">
              <NearIntentsQuoteMessage quote={nearIntentsQuote} />
              <p className="text-caption face-heading text-muted" data-testid="near-intents-refund-note">
                {t('nearIntentsSendRefundNote')}
              </p>
            </div>
          )}
          {isUsdcxBurn && (
            <p className="mt-3 px-4 text-caption face-heading text-muted" data-testid="usdcx-burn-notice">
              {t('usdcxCircleWithdrawalNotice')}
            </p>
          )}
        </ReviewLayout>

        {!isBridge && (
          <TransferTypeDrawer
            open={showTransferType && !isSubmitting}
            anchorRef={transferTypeRowRef}
            onOpenChange={setShowTransferType}
            value={transferType}
            onChange={next => {
              if (isSubmitting) return;
              setSharePrivately(next === 'private');
            }}
          />
        )}
        {!isBridge && (
          <RecallCalendarDrawer
            open={showCalendar && !isSubmitting}
            anchorRef={expirationRowRef}
            onOpenChange={setShowCalendar}
            recallDate={recallDate}
            recallTime={recallTime}
            onRecallBlocksChange={handleRecallBlocksChange}
            onRecallDateChange={handleRecallDateChange}
            onRecallTimeChange={handleRecallTimeChange}
            onCalendarTargetChange={handleCalendarTargetChange}
            skipUnchangedConfirm={command}
            onRecallNever={handleRecallNever}
          />
        )}
        {spendingLimitChallenge !== undefined && (
          <SpendingLimitChallenge
            assessment={spendingLimitChallenge.assessment}
            spends={spendingLimitChallenge.spends}
            unpriced={spendingLimitChallenge.unpriced}
            onResult={handleSpendingLimitResult}
          />
        )}
      </div>
    );
  }
  return renderReview();
};
