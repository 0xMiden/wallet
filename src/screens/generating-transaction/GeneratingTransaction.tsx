/* eslint-disable @typescript-eslint/no-unused-expressions */

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useGuardianHoldUntil } from 'app/hooks/useGuardianHoldUntil';
import { useNetworkFeeEstimate } from 'app/hooks/useNetworkFeeEstimate';
import { IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { GuardianHoldNotice } from 'components/GuardianHoldNotice';
import { RecoverySeedPrompt } from 'components/RecoverySeedPrompt';
import { SwapOrderTypeTag } from 'components/SwapOrderTypeTag';
import { EmptyState } from 'components/ui/EmptyState';
import { ErrorDetails } from 'components/ui/ErrorDetails';
import { outlineSurfaceClassName } from 'components/ui/surfaces';
import { durations, easings, springs, useMotion } from 'lib/animation';
import { borrowLinkOf } from 'lib/borrow/link';
import {
  acknowledgementOf,
  bridgeProviderOf,
  isRequeueableTransaction,
  notConfirmedHintKey,
  requestSWTransactionProcessing,
  requeueFailedTransaction,
  safeGenerateTransactionsLoop as dbTransactionsLoop
} from 'lib/miden/activity';
import { ITransactionStatus } from 'lib/miden/db/types';
import { useMidenContext } from 'lib/miden/front';
import { reconcileUnconfirmedInApp, zustandProvider } from 'lib/miden/front/guardian-sync';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { isPrivateSwapOrder } from 'lib/miden/swap/order-note-type';
import { ClaimFeeRefusedError } from 'lib/miden/transaction/claim-fee';
import { retryRefusalText } from 'lib/miden/transaction/retry-refusal';
import { readsAsNotConfirmed, shownSubmissionFeedback } from 'lib/miden/transaction/submission-feedback';
import {
  displayTransactionError,
  isDefinitivelyUnretryableSepoliaBurn,
  needsWithdrawalRecoveryNotice
} from 'lib/miden/transaction/uncertain-burn';
import { awaitingVerdict } from 'lib/miden/transaction/verdict-rules';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { hapticError, hapticSuccess } from 'lib/mobile/haptics';
import { isOneClickDeadlineError } from 'lib/one-click/deadline';
import { isExtension } from 'lib/platform';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { snapshotPendingRetry, type UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate, Redirect } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';
import { SwapPairBadge, SwapPairHero, useSwapSides } from 'screens/swap-flow/SwapPairHero';

import { TransactionHeroIcon, TransactionStepRow } from './components';
import {
  EXPLORER_TITLE,
  MARKET_DEPOSIT_BRIDGING_STEP,
  MARKET_DEPOSIT_CREDITING_STEP,
  NEAR_INTENTS_DEPOSIT_ADDRESS_STEP,
  NEAR_INTENTS_SEND_STEP,
  stepsForFlow,
  SUCCESS_RECEIPT_DELAY_MS,
  TRANSACTION_LOOP_INTERVAL_MS
} from './constants';
import {
  getActiveStepIndex,
  getFailedStepLabelKey,
  getMarketDepositStepStates,
  getProcessingTitleKey,
  getStageDescriptionKey,
  getStageTitleKey,
  formatStepSeconds,
  getStepDurationsMs,
  getTransactionStepState,
  isDirectGuardianSwitch,
  isUnconfirmedGuardianSwitch,
  getNearIntentsSendStepState,
  marketDepositOf,
  nearIntentsSendTracking,
  resolveMarketDepositReturnPath,
  waitsToDeliverNote
} from './helper';
import { waitCopyKeys } from './transaction-ahead';
import { TransactionSuccess } from './TransactionSuccess';
import { TransactionSummaryBadge, useTransactionSummaryBadgeContent } from './TransactionSummaryBadge';
import { TransactionHeroSlot } from './TransactionWaitScene';
import type {
  GeneratingTransactionPageProps,
  GeneratingTransactionProps,
  TransactionHeroState,
  TransactionStepState
} from './types';
import { useMarketDepositTracking } from './useMarketDepositTracking';
import { useTransactionRow } from './useTransactionRow';
import { useTransactionWait } from './useTransactionWait';

export type { GeneratingTransactionPageProps, GeneratingTransactionProps } from './types';

/** The swap pair's badge for each state of the page's hero. */
const SWAP_BADGE: Record<TransactionHeroState, SwapPairBadge> = {
  processing: 'pending',
  success: 'success',
  failed: 'failed',
  unconfirmed: 'unconfirmed'
};

export const GeneratingTransactionPage: FC<GeneratingTransactionPageProps> = ({ txId, keepOpen = false }) => {
  const { t } = useTranslation();
  const { signTransaction } = useMidenContext();
  const intervalIdRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [retryError, setRetryError] = useState<{
    text: string;
    id: UserErrorId;
    transactionId: string;
    diagnostics?: Extract<UiEvidenceInput, { kind: 'transaction_retry' }>;
  } | null>(null);
  const [acknowledgement, setAcknowledgement] = useState<{ attemptId: string | null } | null>(null);

  // Single source of truth: the tracked row, watched by id. It advances
  // Queued → GeneratingTransaction → Completed | Failed and never disappears,
  // so status alone drives the whole screen — no queue-guessing, no shadow copy.
  const { row: active, loaded, readFailed } = useTransactionRow(txId);
  const {
    marketDeposit,
    transfer: marketDepositTransfer,
    transferLoaded: marketDepositTransferLoaded,
    balanceSynced: rawMarketDepositBalanceSynced
  } = useMarketDepositTracking(active);
  // What the row says about its hold is read at render, so this also turns the page when the hold ends.
  const guardianHoldUntil = useGuardianHoldUntil(active);

  const closeTarget = marketDeposit ? resolveMarketDepositReturnPath(marketDeposit) : '/';
  const onClose = useCallback(() => {
    const { hash } = window.location;
    if (!hash.includes('generating-transaction')) {
      return;
    }

    navigate(closeTarget);
  }, [closeTarget]);

  // Driver — unchanged from the queue-observer era. On extension the service
  // worker owns the loop and this is a no-op; on mobile/desktop the page kicks
  // the FIFO loop (the in-flight generateTransaction promise survives unmount,
  // so Hide doesn't stall a tx that has started). The loop drains the whole
  // queue by design; the row subscription above only decides what we render.
  const generateTransaction = useCallback(async () => {
    if (isExtension()) {
      return;
    }
    try {
      await dbTransactionsLoop(signTransaction, false, zustandProvider);
    } catch (e) {
      console.error('[GeneratingTransaction] Error in transaction loop:', e);
    }
  }, [signTransaction]);

  useEffect(() => {
    generateTransaction();
    intervalIdRef.current = setInterval(() => {
      generateTransaction();
    }, TRANSACTION_LOOP_INTERVAL_MS);
    return () => {
      if (intervalIdRef.current) clearInterval(intervalIdRef.current);
      intervalIdRef.current = null;
    };
  }, [generateTransaction]);

  const status = active?.status;
  // Loading is not a nonfailed row: the first database result may already be a persisted failure.
  const firstLoadedRow = useRef<{ txId: string; failed: boolean }>();
  if (loaded && active?.id === txId && firstLoadedRow.current?.txId !== txId) {
    firstLoadedRow.current = { txId, failed: status === ITransactionStatus.Failed };
  }
  useUserVisibleError(
    loaded &&
      !readFailed &&
      active?.id === txId &&
      status === ITransactionStatus.Failed &&
      firstLoadedRow.current?.txId === txId &&
      !firstLoadedRow.current.failed &&
      !readsAsNotConfirmed(active)
      ? 'raw_transaction_failed'
      : null,
    'status_screen'
  );
  const submissionMessage =
    active !== undefined && (status === ITransactionStatus.Failed || status === ITransactionStatus.Unconfirmed)
      ? shownSubmissionFeedback(active)
      : undefined;
  useUserVisibleError(
    submissionMessage !== undefined && submissionMessage.rowCopy === undefined ? submissionMessage.messageKey : null,
    'status_screen',
    undefined,
    submissionMessage?.submissionFeedbackBranch === undefined
      ? undefined
      : {
          kind: 'submission_feedback',
          submissionFeedbackBranch: submissionMessage.submissionFeedbackBranch
        }
  );
  // On mobile and desktop the reconciler follows the sync tick, which skips this page, so the page's own tick fires
  // it while the row waits for a verdict, a Failed one included (#2060); its judging takes no WASM lock (#1081).
  const verdictPending =
    !readFailed && (status === ITransactionStatus.Unconfirmed || (active !== undefined && awaitingVerdict(active)));
  useEffect(() => {
    if (isExtension() || !verdictPending) return;
    void reconcileUnconfirmedInApp();
    const timer = setInterval(() => void reconcileUnconfirmedInApp(), TRANSACTION_LOOP_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [verdictPending]);

  // An Unconfirmed row stops the spinner and shows the not-confirmed header and Retry; a landing later flips the live
  // row to the receipt (#1081). A NEAR Intents send is done here when its Miden transaction completes: its delivery
  // on the destination chain continues in Activity, EXCEPT when tagged as a market deposit (which waits for
  // Hyperliquid credit and balance sync).
  const midenTerminalComplete =
    status === ITransactionStatus.Completed ||
    status === ITransactionStatus.Failed ||
    status === ITransactionStatus.Unconfirmed;
  const midenHasErrors = status === ITransactionStatus.Failed || status === ITransactionStatus.Unconfirmed;
  // Select the step set from the *tracked tx's* account, not just the current
  // one: this screen can outlive an account switch (desktop `keepOpen`, or
  // re-opening an earlier tx), and the FIFO queue spans accounts. Match the
  // row's `accountId` against the account list with the same canonicalization
  // the backend uses (guardian composite id vs bech32); fall back to the current
  // account when the row hasn't loaded or its account isn't found.
  const accounts = useWalletStore(s => s.accounts);
  const currentAccountType = useWalletStore(s => s.currentAccount?.type);
  const currentAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey);
  const walletStatus = useWalletStore(s => s.status);
  const txAccountType = active
    ? (accounts.find(a => sameWalletAccountId(a.publicKey, active.accountId))?.type ?? currentAccountType)
    : currentAccountType;
  const isGuardian = txAccountType === WalletType.Guardian;
  // On extension the SW runs `vaultGuardianProvider`, and off-extension `in-process-request-handler.ts` starts the
  // same vault processor for unlocks and signature switches, so queued `switch-signature-scheme` rows count everywhere.
  const transactionWait = useTransactionWait(active, isGuardian);
  const marketDepositForOtherAccount = Boolean(
    marketDeposit &&
    active?.accountId &&
    currentAccountPublicKey &&
    !sameWalletAccountId(currentAccountPublicKey, active.accountId) &&
    (walletStatus === undefined || walletStatus === WalletStatus.Ready)
  );
  const marketDepositBalanceSynced = rawMarketDepositBalanceSynced || marketDepositForOtherAccount;
  const marketBridgeStatus = marketDepositTransfer?.status;
  const marketBridgeFailed = marketBridgeStatus === 'failed' || marketBridgeStatus === 'refunded';
  const transactionComplete = marketDeposit
    ? midenHasErrors
      ? true
      : status === ITransactionStatus.Completed &&
        (marketBridgeFailed ||
          (marketDepositTransferLoaded &&
            (marketDepositTransfer === undefined ||
              ((marketBridgeStatus === 'completed' || marketBridgeStatus === 'restored') &&
                marketDepositBalanceSynced))))
    : midenTerminalComplete;
  const hasErrors = marketDeposit ? midenHasErrors || marketBridgeFailed : midenHasErrors;
  const activeStage = active?.stage;
  const activeType = active?.type;

  // #483 — a failed tx can retry from the failure footer. Only FIFO-loop txs
  // reach this screen (send/consume/swap/…); isRequeueableTransaction already
  // requires status===Failed and excludes the non-requeueable cases (structural
  // guardian ops, earn-deposit). earn-withdraw never routes here — it's born
  // Completed with its failure in extraInputs.phase and has its own
  // withdraw-status screen — so there is no earn branch to handle.
  // Spread the row rather than rebuilding it field-by-field, which would silently
  // drop `restoredFromBackup` and re-offer Retry on an imported row. The one field
  // added on top is `bridgeProvider`: a bare row does not carry it (it lives on the
  // UI history entry), so without it the Epoch (Fast) guard never fires.
  const canRetry =
    !!active &&
    !readFailed &&
    !isDefinitivelyUnretryableSepoliaBurn(active) &&
    isRequeueableTransaction({ ...active, bridgeProvider: bridgeProviderOf(active) });

  const handleRetry = useCallback(
    async (acknowledged?: { attemptId: string | null }) => {
      if (!active || readFailed) return;
      setIsRetrying(true);
      setRetryError(null);
      setAcknowledgement(null);
      try {
        // Requeue flips this row back to Queued; the page (subscribed via
        // useTransactionRow) re-renders as processing — no navigation needed.
        await requeueFailedTransaction(active.id, acknowledged === undefined ? {} : { acknowledged });
        requestSWTransactionProcessing();
      } catch (error) {
        if (error instanceof ClaimFeeRefusedError) {
          setRetryError({ text: t('insufficientFeeAsset'), id: 'insufficientFeeAsset', transactionId: active.id });
        } else {
          console.error('[GeneratingTransaction] Failed to retry transaction:', error);
          setRetryError(
            error instanceof Error
              ? {
                  text: retryRefusalText(error, t),
                  id: 'raw_transaction_retry_failed',
                  transactionId: active.id,
                  diagnostics: {
                    kind: 'transaction_retry',
                    retryNoticeOrigin: 'status_screen',
                    pendingRetryReason: snapshotPendingRetry(error) ?? 'unexpected'
                  }
                }
              : { text: t('smthWentWrong'), id: 'smthWentWrong', transactionId: active.id }
          );
        }
        // Not a dead end: the wallet cannot tell whether this send landed, but the
        // user can see it in their balance. Offer that as an explicit second step
        // rather than leaving a Retry button that throws the same error forever.
        // The acknowledgement answers exactly the attempt the refusal named, never
        // re-read from the live row, which may already name a newer attempt (#1081).
        setAcknowledgement(acknowledgementOf(error));
      } finally {
        setIsRetrying(false);
      }
    },
    [active, readFailed, t]
  );

  const onRetry = useCallback(() => handleRetry(), [handleRetry]);
  const onRetryAnyway = useCallback(() => {
    if (acknowledgement !== null) void handleRetry(acknowledgement);
  }, [acknowledgement, handleRetry]);
  // A refusal describes the hold it met, and Retry anyway only ever follows its refusal.
  useEffect(() => {
    if (guardianHoldUntil !== undefined) return;
    setRetryError(null);
    setAcknowledgement(null);
  }, [guardianHoldUntil]);
  const shownRefusal = retryError?.transactionId === active?.id ? retryError : null;

  // Drop any hash left over from an EARLIER receipt as soon as this screen
  // starts tracking a different row. `lastCompletedTxHash` is module-global and
  // survives a receipt dismissed with Done (`onClose` navigates home without
  // calling `closeTransactionModal`); it is cleared otherwise only on entering
  // /send or the swap flow, so a claim opened straight from the pending list
  // would otherwise inherit the previous send's hash. Declared BEFORE the
  // recorder below so both run in one effect flush, in this order, on mount.
  useEffect(() => {
    const store = useWalletStore.getState();
    if (store.lastCompletedTxHash !== null) store.setLastCompletedTxHash(null);
  }, [txId]);

  // Record the on-chain hash once the row reaches Completed with one set.
  useEffect(() => {
    if (!readFailed && status === ITransactionStatus.Completed && active?.transactionId) {
      useWalletStore.getState().setLastCompletedTxHash(active.transactionId);
    }
  }, [readFailed, status, active?.transactionId]);

  // No auto-close: once the tx reaches a terminal state the receipt stays up
  // until the user dismisses it via Done/Hide.
  //
  // The TRACKED ROW WINS. Several completion paths finish a row without a
  // `TransactionResult` to stamp an id from (`tryCompleteKilledConsume`, the
  // stuck-transaction node verifier, the generic apply-after-submit branch), so
  // the row can be Completed with `transactionId` undefined — and the store slot
  // is only ever written for a row that HAS one. Reading the store first
  // therefore showed the PREVIOUS transaction's hash, with a "View on
  // Midenscan" link to it, on this row's success receipt.
  const lastCompletedTxHash = useWalletStore(state => state.lastCompletedTxHash);
  const receiptTxHash = active?.transactionId ?? lastCompletedTxHash ?? null;
  const explorerUrl = receiptTxHash ? getExplorerTxUrl(receiptTxHash) : undefined;
  const onViewExplorer = useCallback(() => {
    if (!explorerUrl) return;
    openExternalUrl({ url: explorerUrl, title: EXPLORER_TITLE });
  }, [explorerUrl]);

  if (readFailed) {
    return <EmptyState icon={IconName.Warning} title={t('historyDetailsLoadError')} role="status" />;
  }

  if (active?.awaitingRecoverySeed && active.status === ITransactionStatus.Queued) {
    return <RecoverySeedPrompt transaction={active} onClose={onClose} />;
  }

  // Unknown id (never existed, or already pruned) — nothing to show.
  if (loaded && !active) {
    return <Redirect to="/" />;
  }

  return (
    <div
      className={classNames(
        'w-full',
        'mx-auto overflow-hidden',
        'flex flex-1',
        'flex-col bg-transparent',
        'overflow-hidden relative'
      )}
    >
      {/*
        #602 — `min-h-0` is load-bearing, not cosmetic. This wrapper is a
        `flex-1` child with the default `overflow: visible`, so its flexbox
        automatic minimum size is its content height. Without `min-h-0` it
        refuses to shrink below that content and stays taller than its slot on a
        short (safe-area-inset) phone; the parent's `overflow-hidden` then clips
        the overflow and the inner `overflow-y-auto` region inherits a height ==
        its content (zero scroll range), so the pinned footer "Hide" CTA on
        two-line-title flows (Earn, guardian, …) spills below the viewport,
        clipped and unreachable. `min-h-0` lets it shrink to its slot so the
        overflow scrolls instead of being cut. (The sibling parent above already
        clears this via `overflow-hidden` → auto-min 0; the scroll region below
        via `overflow-y-auto` → auto-min 0; this visible wrapper is the gap.)
        #463 hit the same clipping on the completion layout, whose footer CTAs
        were unreachable for the same reason.
      */}
      <div className={classNames('flex min-h-0 flex-1 flex-col w-full')}>
        <GeneratingTransaction
          onDoneClick={onClose}
          transactionComplete={transactionComplete}
          hasErrors={hasErrors}
          keepOpen={keepOpen}
          activeStage={activeStage}
          activeType={activeType}
          isGuardian={isGuardian}
          activeTransaction={active}
          completedTransaction={active}
          completedTxHash={receiptTxHash}
          onViewExplorer={explorerUrl ? onViewExplorer : undefined}
          onRetry={onRetry}
          onRetryAnyway={shownRefusal !== null && acknowledgement !== null ? onRetryAnyway : undefined}
          canRetry={canRetry}
          guardianHoldUntil={guardianHoldUntil}
          isRetrying={isRetrying}
          retryError={shownRefusal?.text}
          retryErrorId={shownRefusal?.id ?? null}
          retryErrorDiagnostics={shownRefusal?.diagnostics}
          marketDepositTransfer={marketDepositTransfer}
          marketDepositBalanceSynced={marketDepositBalanceSynced}
          transactionWait={transactionWait}
        />
      </div>
    </div>
  );
};

/**
 * Whether the transaction settled in front of the user: this screen showed it processing first. Gives one success or
 * error tap when it does. A transaction opened after it settled is only shown.
 */
function useWatchedSettle(txId: string | undefined, state: TransactionHeroState): boolean {
  const watchedId = useRef<string | undefined>(undefined);
  const watched = txId !== undefined && watchedId.current === txId && state !== 'processing';
  useEffect(() => {
    if (state === 'processing') watchedId.current = txId;
  }, [state, txId]);
  useEffect(() => {
    if (!watched) return;
    if (state === 'success') hapticSuccess();
    if (state === 'failed') hapticError();
  }, [state, watched]);
  return watched;
}

export const GeneratingTransaction: React.FC<GeneratingTransactionProps> = ({
  onDoneClick,
  transactionComplete,
  hasErrors = false,
  keepOpen,
  activeStage,
  activeType,
  activeTransaction,
  completedTransaction,
  completedTxHash,
  onViewExplorer,
  isGuardian,
  onRetry,
  onRetryAnyway,
  canRetry = false,
  guardianHoldUntil,
  isRetrying = false,
  retryError,
  retryErrorId,
  retryErrorDiagnostics,
  marketDepositTransfer,
  marketDepositBalanceSynced = false,
  transactionWait
}) => {
  const [showSuccessReceipt, setShowSuccessReceipt] = useState(false);
  const titleOut = useMotion({ duration: 0.12, ease: easings.easeInCubic });
  // The new title starts as the old one is nearly gone, so the two are never read on top of each other.
  const titleIn = useMotion({
    y: { ...springs.standard, delay: 0.08 },
    opacity: { duration: durations.fast, delay: 0.08, ease: easings.easeOutCubic }
  });
  useUserVisibleError(
    !showSuccessReceipt && retryError ? retryErrorId : null,
    'inline',
    undefined,
    retryErrorDiagnostics
  );
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const maxNetworkFee = useNetworkFeeEstimate();
  const transactionSummaryBadgeContent = useTransactionSummaryBadgeContent(activeTransaction);
  const swapSides = useSwapSides(activeTransaction ?? completedTransaction);
  // The step set and per-step durations derive only from the account flow and
  // the persisted per-stage timestamps — never from live `stage` observation
  // (a Dexie liveQuery coalesces rapid stage writes, dropping a step's timing).
  const signedLocally = isDirectGuardianSwitch(activeTransaction) || isDirectGuardianSwitch(completedTransaction);
  // The completed row may be one the pipeline submitted without confirming. The
  // generic success description asserts the transaction was "confirmed on the
  // network", which is the single fact that state means the wallet does not
  // have — and this screen holds it in an announced live region for 1.5s before
  // the careful receipt replaces it.
  const commitUnconfirmed =
    isUnconfirmedGuardianSwitch(activeTransaction) || isUnconfirmedGuardianSwitch(completedTransaction);
  const deliversNote = waitsToDeliverNote(activeTransaction ?? completedTransaction);
  const steps = useMemo(
    () => stepsForFlow(isGuardian, signedLocally, deliversNote),
    [isGuardian, signedLocally, deliversNote]
  );
  // A NEAR Intents send shows two steps: the deposit address (asked for on the review page, before the row
  // existed, so always complete here) and the send to it, whose sub-steps are the Miden steps above.
  const trackingRow = activeTransaction ?? completedTransaction;
  const nearIntentsTracking = nearIntentsSendTracking(trackingRow);
  const isNearIntentsSend = nearIntentsTracking !== undefined;
  const marketDeposit = marketDepositOf(trackingRow);
  const bridgeTerminalStatus =
    marketDeposit !== undefined &&
    trackingRow?.status === ITransactionStatus.Completed &&
    (marketDepositTransfer?.status === 'failed' || marketDepositTransfer?.status === 'refunded')
      ? marketDepositTransfer.status
      : undefined;
  const stepTransactionComplete =
    marketDeposit !== undefined && trackingRow !== undefined
      ? trackingRow.status === ITransactionStatus.Completed ||
        trackingRow.status === ITransactionStatus.Failed ||
        trackingRow.status === ITransactionStatus.Unconfirmed
      : transactionComplete;
  const stepHasErrors =
    marketDeposit !== undefined && trackingRow !== undefined
      ? trackingRow.status === ITransactionStatus.Failed || trackingRow.status === ITransactionStatus.Unconfirmed
      : hasErrors;
  const stepUnconfirmed =
    stepTransactionComplete && stepHasErrors && trackingRow !== undefined && readsAsNotConfirmed(trackingRow);
  const marketStepStates = useMemo(
    () =>
      marketDeposit
        ? getMarketDepositStepStates(
            trackingRow?.status,
            marketDepositTransfer,
            marketDepositBalanceSynced,
            nearIntentsTracking?.phase
          )
        : { bridgingState: 'pending' as const, creditingState: 'pending' as const },
    [marketDeposit, trackingRow?.status, marketDepositTransfer, marketDepositBalanceSynced, nearIntentsTracking?.phase]
  );
  // A row whose outcome is unknown reads as not confirmed here too, by the rule Activity reads (#1250, #1081): no
  // failed title, and no classifier copy that claims the send did not land.
  const failedRow = activeTransaction ?? completedTransaction;
  const submission = failedRow !== undefined ? shownSubmissionFeedback(failedRow) : undefined;
  const unconfirmed = transactionComplete && hasErrors && failedRow !== undefined && readsAsNotConfirmed(failedRow);
  const stageTimestamps = activeTransaction?.stageTimestamps ?? completedTransaction?.stageTimestamps;
  // The row waits its turn behind another transaction of its account (#2509); `useTransactionWait` owns busy attribution.
  const wait = transactionComplete ? undefined : transactionWait;
  const waitCopy = wait && waitCopyKeys(wait);
  const waitDescriptionKey = waitCopy?.description;

  useEffect(() => {
    if (!transactionComplete || hasErrors) {
      setShowSuccessReceipt(false);
      return;
    }

    const timeoutId = setTimeout(() => {
      setShowSuccessReceipt(true);
    }, SUCCESS_RECEIPT_DELAY_MS);

    return () => {
      clearTimeout(timeoutId);
    };
  }, [hasErrors, transactionComplete]);

  // A NEAR Intents send is not requeueable: its deposit quote and funding deadline belong to the first attempt, and
  // a replay could pay the old deposit address. When its Miden transaction failed for certain (the outcome is
  // known), no funds moved; the page says so and offers a new send, which gets a new quote. An outcome that is not
  // known gets the usual not-confirmed copy and no new send, because the first one can still land.
  const nearIntentsFailureKey = (() => {
    if (!isNearIntentsSend || !transactionComplete || !hasErrors || unconfirmed || failedRow === undefined) {
      return undefined;
    }
    // The pipeline stores the message of the `OneClickDeadlineError` it throws when the deadline passed before submit.
    if (isOneClickDeadlineError(failedRow.error) || isOneClickDeadlineError(failedRow.rawError)) {
      return 'nearIntentsSendQuoteExpired';
    }
    // A refusal the submission feedback names keeps its own copy.
    if (submission !== undefined) return undefined;
    return 'nearIntentsSendNotSentDescription';
  })();
  const offerNewMarketDeposit =
    marketDeposit !== undefined && transactionComplete && hasErrors && !unconfirmed && !canRetry;
  const offerNewSend =
    !offerNewMarketDeposit && isNearIntentsSend && transactionComplete && hasErrors && !unconfirmed && !canRetry;
  const onStartNewSend = useCallback(() => navigate('/send'), []);
  const onStartNewMarketDeposit = useCallback(() => {
    if (!marketDeposit) return;
    navigate(marketDeposit.venue === 'predictions' ? '/predictions/deposit' : '/perps/deposit');
  }, [marketDeposit]);

  const stepDurationLabels = useMemo(
    () =>
      getStepDurationsMs(steps, stageTimestamps).map(ms =>
        ms === undefined ? undefined : t('transactionStepDurationSec', { seconds: formatStepSeconds(ms) })
      ),
    [steps, stageTimestamps, t]
  );

  const headerText = useCallback(() => {
    if (transactionComplete && hasErrors && bridgeTerminalStatus !== undefined) {
      return bridgeTerminalStatus === 'refunded'
        ? t('nearIntentsSendRefundedTitle')
        : t('marketDepositFailedTitle', { defaultValue: 'Deposit Failed' });
    }
    if (transactionComplete && hasErrors) {
      return t(unconfirmed ? 'notConfirmed' : 'transactionFailed');
    }
    if (transactionComplete) {
      return t('transactionCompleted');
    }
    if (marketDeposit && stepTransactionComplete && !stepHasErrors) {
      return t(
        marketStepStates.creditingState === 'active'
          ? MARKET_DEPOSIT_CREDITING_STEP.labelKey
          : MARKET_DEPOSIT_BRIDGING_STEP.labelKey
      );
    }
    return t(getStageTitleKey(activeStage, activeType));
  }, [
    bridgeTerminalStatus,
    transactionComplete,
    hasErrors,
    unconfirmed,
    t,
    marketDeposit,
    stepTransactionComplete,
    stepHasErrors,
    marketStepStates.creditingState,
    activeStage,
    activeType
  ]);

  const descriptionText = useCallback(() => {
    if (transactionComplete && hasErrors && bridgeTerminalStatus !== undefined) {
      if (bridgeTerminalStatus === 'refunded') return t('nearIntentsSendRefundedDescription');
      const bridgeError = marketDepositTransfer?.errorMessage?.trim();
      return bridgeError && bridgeError.length > 0 ? bridgeError : t('transactionErrorDescription');
    }
    if (nearIntentsFailureKey !== undefined) return t(nearIntentsFailureKey);
    if (transactionComplete && hasErrors) {
      if (submission !== undefined) return submission.rowCopy ?? t(submission.messageKey);
      if (unconfirmed && failedRow !== undefined) return t(notConfirmedHintKey(failedRow));
      // Prefer the row's own error. The pipeline writes prose here for the failures it
      // can name -- `TRANSACTION_VAULT_SHORTFALL_ERROR` tells the user the shortfall may
      // be the MIDEN for the network fee rather than the amount sent, which the generic
      // string cannot. `HistoryDetails` already renders these verbatim. Falls back when
      // the row carries no message, or carries a raw one from a lower layer.
      const row = activeTransaction ?? completedTransaction;
      const rowError = row ? displayTransactionError(row) : undefined;
      return rowError && rowError.trim().length > 0 ? rowError : t('transactionErrorDescription');
    }
    if (transactionComplete) {
      if (marketDeposit) {
        return t('marketDepositAvailableDescription', {
          defaultValue: 'Your funds are now available on Hyperliquid.'
        });
      }
      return t(commitUnconfirmed ? 'transactionSubmittedUnconfirmedDescription' : 'transactionSuccessDescription');
    }
    if (marketDeposit && stepTransactionComplete && !stepHasErrors) {
      return marketStepStates.creditingState === 'active'
        ? t('transactionStageMarketDepositCreditingDescription', {
            defaultValue: 'Crediting your Hyperliquid balance.'
          })
        : t('transactionStageMarketDepositBridgingDescription', {
            defaultValue: 'Bridging your deposit to Hyperliquid.'
          });
    }
    if (waitDescriptionKey !== undefined) return t(waitDescriptionKey);
    return t(getStageDescriptionKey(activeStage));
  }, [
    bridgeTerminalStatus,
    marketDepositTransfer?.errorMessage,
    nearIntentsFailureKey,
    transactionComplete,
    hasErrors,
    unconfirmed,
    failedRow,
    t,
    activeStage,
    commitUnconfirmed,
    activeTransaction,
    completedTransaction,
    marketDeposit,
    stepTransactionComplete,
    stepHasErrors,
    marketStepStates.creditingState,
    waitDescriptionKey,
    submission
  ]);

  const dismissalDescription = useMemo(() => {
    if (keepOpen) {
      return t('doNotCloseWindowNavigateHome');
    }

    return t('doNotCloseWindowAutoClose');
  }, [keepOpen, t]);

  // During processing the title is type-based ("Sending Payment") rather than
  // stage-based, matching the redesign. `send` and `swap` have bespoke titles;
  // other types fall back to the generic label.
  const processingTitleKey = getProcessingTitleKey(activeType, activeTransaction ?? completedTransaction);
  const visibleTitle = transactionComplete ? headerText() : t(processingTitleKey);
  const processingTitle = t('transactionProcessingHeader', { defaultValue: 'Processing' });
  const footerDescription =
    transactionComplete || wait || (marketDeposit !== undefined && stepTransactionComplete && !stepHasErrors)
      ? descriptionText()
      : t('generatingTransactionDescription');
  // On failure the row's stage freezes at the failing phase (setTransactionStage
  // never writes past a terminal status), so it pins the cross to the right step.
  const activeStepIndex = stepHasErrors
    ? Math.min(getActiveStepIndex(steps, activeStage, false, stageTimestamps), steps.length - 1)
    : getActiveStepIndex(steps, activeStage, stepTransactionComplete, stageTimestamps);
  // A successful tx still renders here for SUCCESS_RECEIPT_DELAY_MS before the
  // receipt takes over, so the hero has to show a settled success state — not
  // the spinner — while the title already reads "Transaction completed".
  const failedHeroState: TransactionHeroState = unconfirmed ? 'unconfirmed' : 'failed';
  const heroState: TransactionHeroState = !transactionComplete ? 'processing' : hasErrors ? failedHeroState : 'success';
  const settledHere = useWatchedSettle(trackingRow?.id, heroState);
  // While the row waits its turn, the Guardian's step waits rather than spinning (#312).
  const waitState: TransactionStepState = 'pending';
  const actionTitle = transactionComplete ? t('done') : t('hide');
  const offersRetry = transactionComplete && hasErrors && canRetry && onRetry !== undefined;
  const heldByGuardian = guardianHoldUntil !== undefined;

  if (showSuccessReceipt) {
    return (
      <TransactionSuccess
        transaction={completedTransaction}
        txHash={completedTxHash}
        onDoneClick={onDoneClick}
        onViewExplorer={onViewExplorer}
        marketDepositTransfer={marketDepositTransfer}
      />
    );
  }

  // Processing wears the flow's accent: blue for a send, the swap/earn/receive colors for theirs.
  const typeAccent = borrowLinkOf(trackingRow)
    ? 'borrow'
    : accentForTransactionType(activeType ?? completedTransaction?.type);
  const accent = marketDeposit ? marketDeposit.venue : typeAccent;
  // A swap keeps the review's frame: no header, the pair as the hero with its status on the token
  // received, and its two sides in a line, so the receipt can take over around the same pair.
  const isSwap = (activeType ?? completedTransaction?.type) === 'swap';
  // A private order shows its lock tag under the title, so the user sees that the order is private while it is made.
  const swapRow = activeTransaction ?? completedTransaction;
  const privateSwapOrder = isSwap && swapRow !== undefined && isPrivateSwapOrder(swapRow);

  const withdrawalRecoveryUnavailable =
    transactionComplete && hasErrors && !unconfirmed && !canRetry && needsWithdrawalRecoveryNotice(failedRow);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg text-ink">
      <FlowLayout
        title={processingTitle}
        hideHeader={isSwap}
        onClose={onDoneClick}
        commandFooter={command}
        footer={
          <div className="flex w-full flex-col items-center gap-3">
            {/* #483 — a failed, retryable tx gets a one-tap Retry (requeue / earn
                  resubmit) as the primary action; Done demotes to secondary so the
                  recovery path is the obvious one. */}
            {offersRetry && heldByGuardian && <GuardianHoldNotice clearsAtSec={guardianHoldUntil} />}
            {offersRetry && !heldByGuardian && maxNetworkFee && (
              // Retry requeues as a fresh transaction paying a fresh fee. This is the screen
              // every claim, send and swap lands on when it fails, so it is where the cost
              // of trying again has to be stated.
              <div className="-mb-2 text-center text-xs text-ink">
                {t('networkFeeMax')} · {maxNetworkFee}
              </div>
            )}
            {offersRetry && (
              <Button
                type="button"
                variant={ButtonVariant.Primary}
                accent={accent}
                isLoading={isRetrying}
                disabled={isRetrying || heldByGuardian}
                onClick={onRetry}
                className="w-full max-w-none"
              >
                {t('retry')}
              </Button>
            )}
            {/* A NEAR Intents send has no Retry; a new send asks 1Click for a new deposit address. */}
            {offerNewSend && (
              <Button
                type="button"
                variant={ButtonVariant.Primary}
                accent={accent}
                onClick={onStartNewSend}
                className="w-full max-w-none"
                data-testid="near-intents-start-new-send"
              >
                {t('nearIntentsSendStartNew')}
              </Button>
            )}
            {offerNewMarketDeposit && (
              <Button
                type="button"
                variant={ButtonVariant.Primary}
                accent={accent}
                onClick={onStartNewMarketDeposit}
                className="w-full max-w-none"
                data-testid="market-deposit-start-new"
              >
                {t('marketDepositStartNew', { defaultValue: 'Start a new deposit' })}
              </Button>
            )}
            {withdrawalRecoveryUnavailable && (
              <p data-testid="withdrawal-recovery-unavailable" className="text-center text-sm text-ink">
                {t('withdrawalRecoveryUnavailable')}
              </p>
            )}
            <Button
              type="button"
              variant={
                transactionComplete && hasErrors && (canRetry || offerNewSend || offerNewMarketDeposit)
                  ? ButtonVariant.Secondary
                  : ButtonVariant.Primary
              }
              accent={accent}
              onClick={onDoneClick}
              className="w-full max-w-none"
            >
              {actionTitle}
            </Button>
            {/* #483 — a failed tx needs a direct route to its Activity detail, like
                  SwapSuccess / GuardianSwitchSuccess (which link to the per-tx
                  detail; the other success views only open the history list). Only on
                  failure — success routes through TransactionSuccess, which renders
                  its own link. */}
            {transactionComplete && hasErrors && (
              <Button
                type="button"
                variant={ButtonVariant.Secondary}
                onClick={() =>
                  navigate(completedTransaction ? `/history-details/${completedTransaction.id}` : '/history')
                }
                className="w-full max-w-none"
              >
                {t('viewInActivities')}
              </Button>
            )}
            {retryError && (
              <p role="alert" className="text-center text-sm text-negative-ink">
                {retryError}
              </p>
            )}
            {/* The wallet cannot confirm whether this send landed; the user's own
                balance can. Deliberately a separate, secondary tap AFTER the warning
                rather than a smarter first Retry. */}
            {onRetryAnyway && (
              <Button
                type="button"
                data-testid="retry-anyway-button"
                variant={ButtonVariant.Secondary}
                isLoading={isRetrying}
                disabled={isRetrying || heldByGuardian}
                onClick={onRetryAnyway}
                className="w-full max-w-none"
              >
                {t('retryAnyway')}
              </Button>
            )}
          </div>
        }
      >
        <section className={classNames('flex w-full flex-col items-center', isSwap ? 'pt-10' : 'pt-6')}>
          {isSwap ? (
            <>
              <SwapPairHero
                offerFaucetId={swapSides.offerFaucetId}
                requestFaucetId={swapSides.requestedFaucetId}
                badge={SWAP_BADGE[heroState]}
                fromReview
              />
              {/* Settled, a swap keeps its title for the moment before the receipt replaces it. */}
              <h2 className="mt-4 w-full px-1 text-center text-hero-name text-ink">
                {transactionComplete && !hasErrors ? t(processingTitleKey) : visibleTitle}
              </h2>
              {privateSwapOrder && <SwapOrderTypeTag orderType="private" size="sm" className="mt-2" />}
              <TransactionHeroSlot wait={wait} className={wait ? 'pt-6' : undefined} />
            </>
          ) : (
            <>
              <TransactionHeroSlot wait={wait}>
                <div className="tx-stage-hero">
                  <TransactionHeroIcon state={heroState} accent={accent} />
                </div>
              </TransactionHeroSlot>

              <h2 className="relative mt-5 w-full px-1 text-center font-heading text-[1.75rem] font-bold leading-none text-ink">
                {/* Keyed by the outcome, not the words, so only a transaction settling here moves the title. */}
                <AnimatePresence initial={false} mode="popLayout">
                  <motion.span
                    key={settledHere ? heroState : 'shown'}
                    className="block"
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -10, transition: titleOut }}
                    transition={titleIn}
                  >
                    {visibleTitle}
                  </motion.span>
                </AnimatePresence>
              </h2>

              {transactionSummaryBadgeContent && (
                <TransactionSummaryBadge {...transactionSummaryBadgeContent} className="mt-4" />
              )}
            </>
          )}

          {/* Earn's steps sit on the outline surface, in Nunito throughout, like the rest of its flow. */}
          <div
            className={classNames(
              'tx-stage-list mt-6 w-full overflow-hidden rounded-2xl',
              accent === 'earn' ? classNames(outlineSurfaceClassName, 'face-heading') : 'bg-fill'
            )}
          >
            {isNearIntentsSend && (
              <>
                <TransactionStepRow
                  step={NEAR_INTENTS_DEPOSIT_ADDRESS_STEP}
                  state="complete"
                  accent={accent}
                  isLast={false}
                />
                <TransactionStepRow
                  step={NEAR_INTENTS_SEND_STEP}
                  state={getNearIntentsSendStepState(stepTransactionComplete, stepHasErrors, stepUnconfirmed)}
                  accent={accent}
                  isLast={false}
                />
              </>
            )}
            {/* For a NEAR Intents send these are the sub-steps of "Sending to deposit address". */}
            {steps.map((step, index) => {
              const stepWaitCopy = index === 0 ? waitCopy : undefined;
              const state = stepWaitCopy
                ? waitState
                : getTransactionStepState(
                    index,
                    activeStepIndex,
                    stepTransactionComplete,
                    stepHasErrors,
                    stepUnconfirmed
                  );
              const failedStepLabelKey =
                state === 'failed'
                  ? getFailedStepLabelKey(step.id, activeStage, failedRow?.error, activeType, failedRow?.rawError)
                  : undefined;
              const stepLabel = stepWaitCopy
                ? t(stepWaitCopy.step)
                : failedStepLabelKey
                  ? t(failedStepLabelKey)
                  : undefined;
              return (
                <TransactionStepRow
                  key={step.id}
                  step={step}
                  state={state}
                  label={stepLabel}
                  accent={accent}
                  isLast={index === steps.length - 1 && marketDeposit === undefined}
                  meta={state === 'complete' ? stepDurationLabels[index] : undefined}
                  nested={isNearIntentsSend}
                />
              );
            })}
            {marketDeposit && (
              <>
                <TransactionStepRow
                  step={MARKET_DEPOSIT_BRIDGING_STEP}
                  state={marketStepStates.bridgingState}
                  accent={accent}
                  isLast={false}
                />
                <TransactionStepRow
                  step={MARKET_DEPOSIT_CREDITING_STEP}
                  state={marketStepStates.creditingState}
                  accent={accent}
                  isLast={true}
                />
              </>
            )}
          </div>
          {footerDescription && (
            <p className="w-full pt-4 text-center font-heading text-sm font-bold text-ink">{footerDescription}</p>
          )}
          {/* The row's own text stays one tap away, as on its Activity card. */}
          {(unconfirmed || submission?.details !== undefined) && (
            <ErrorDetails
              details={submission?.details ?? failedRow?.rawError ?? failedRow?.error}
              className="mt-2 w-full items-center"
            />
          )}
          {/* The NEAR Intents copy takes the place of the row's own error, so that error stays one tap away. */}
          {nearIntentsFailureKey === 'nearIntentsSendNotSentDescription' && (
            <ErrorDetails details={failedRow?.error ?? failedRow?.rawError} className="mt-2 w-full items-center" />
          )}
          {bridgeTerminalStatus === 'refunded' && marketDepositTransfer?.errorMessage && (
            <ErrorDetails details={marketDepositTransfer.errorMessage} className="mt-2 w-full items-center" />
          )}
          <div className="sr-only" aria-live="polite">
            <p>{headerText()}</p>
            <p>{descriptionText()}</p>
            {!transactionComplete && <p>{dismissalDescription}</p>}
          </div>
        </section>
      </FlowLayout>
    </div>
  );
};
