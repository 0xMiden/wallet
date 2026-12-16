import React, { useCallback, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { useClaimFloorBaseFee } from 'app/hooks/useVerificationBaseFee';
import { TransactionFailureCard } from 'app/templates/history/TransactionFailureCard';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Notice } from 'components/ui/Notice';
import { getCurrentLocale } from 'lib/i18n/core';
import { formatHoldDeadline } from 'lib/i18n/hold-deadline';
import {
  adoptableNotesOf,
  getTransactionById,
  initiateConsumeTransaction,
  requestSWTransactionProcessing,
  startBackgroundTransactionProcessing
} from 'lib/miden/activity';
import { getDepositClaimFailure } from 'lib/miden/activity/bridge-in-claim';
import { compareAccountIds } from 'lib/miden/activity/utils';
import type { ITransaction } from 'lib/miden/db/types';
import { useMidenContext } from 'lib/miden/front';
import { autoConsumedNoteIds } from 'lib/miden/front/auto-managed-notes';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { ClaimFeeRefusedError } from 'lib/miden/transaction/claim-fee';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { retryRefusalText } from 'lib/miden/transaction/retry-refusal';
import type { ConsumableNote } from 'lib/miden/types';
import { isExtension } from 'lib/platform';
import { isAutoConsumeEnabled, isDelegateProofEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import { snapshotPendingRetry, type UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { formatErrorReport } from 'lib/ui/error-report';
import { cn } from 'lib/ui/util';

interface RetryRefusal {
  /** The claim that the refusal answers, so a refusal never shows on another claim. */
  claimId: string;
  title?: string;
  message: string;
  errorId: UserErrorId;
  diagnostics?: Extract<UiEvidenceInput, { kind: 'pending_retry' }>;
}

/**
 * The deposit's note as the claim queue takes it, with the pairing facts that its failed claim recorded (sender,
 * faucet, amount). The USDCx mint pairing (`takeUsdcxBridgeInInfo`) reads these facts from the new claim when it
 * completes, so a claim queued by note id alone, which records no facts, could never mark the deposit received.
 */
function carriesMoreAssetsOf(claim: ITransaction, noteId: string): Pick<ConsumableNote, 'carriesMoreAssets'> {
  const carriesMoreAssets = claim.consumedNotes?.find(note => note.id === noteId)?.carriesMoreAssets;
  return carriesMoreAssets === undefined ? {} : { carriesMoreAssets };
}

async function depositNoteOf(failure: FailedNoteClaim): Promise<ConsumableNote> {
  const claim = await getTransactionById(failure.claimId);
  const facts = adoptableNotesOf(claim)?.find(note => note.id === failure.noteId);
  if (facts === undefined || facts.amount === undefined || !facts.senderAddress || !facts.faucetId) {
    throw new Error(`The claim ${failure.claimId} keeps no facts for the note ${failure.noteId}`);
  }
  return {
    id: facts.id,
    faucetId: facts.faucetId,
    senderAddress: facts.senderAddress,
    amount: facts.amount.toString(),
    // What the failed claim knew of the note's other assets: the queue's fee check reads it, and absence reads unknown.
    ...carriesMoreAssetsOf(claim, facts.id),
    isBeingClaimed: false,
    type: claim.noteType ?? 'unknown'
  };
}

/**
 * Retry of a deposit's failed claim. It reads the claim state again first, so a claim that the queue already started
 * is not raced, and then queues a new claim of the deposit's note alone, as the Activity card's Retry does
 * (`initiateConsumeTransaction` with a manual retry). The queue checks every other claim of the note in the same write
 * (`queueConsumeRows`), so a claim that auto-consume queued in the meantime answers the Retry. It never replays the
 * failed row: that row can be a batch whose other notes were claimed since.
 */
function useDepositClaimRetry(deposit: ITransaction) {
  const { t } = useTranslation();
  const { signTransaction } = useMidenContext();
  const [isRetrying, setIsRetrying] = useState(false);
  const [refusal, setRefusal] = useState<RetryRefusal | null>(null);

  const retry = useCallback(async () => {
    setIsRetrying(true);
    setRefusal(null);
    let claimId: string | undefined;
    try {
      const fresh = await getDepositClaimFailure(deposit);
      // No failure now: the live read removes the block.
      if (fresh === undefined) return;
      claimId = fresh.claimId;
      // A manual retry: it does not wait for the backoff of the unattended claims.
      await initiateConsumeTransaction(
        deposit.accountId,
        await depositNoteOf(fresh),
        isDelegateProofEnabled(),
        true,
        'claim'
      );
    } catch (error) {
      const shownClaimId = claimId ?? '';
      if (error instanceof ClaimFeeRefusedError) {
        setRefusal({ claimId: shownClaimId, message: t('insufficientFeeAsset'), errorId: 'insufficientFeeAsset' });
      } else {
        console.error('[deposit] could not retry the claim of the deposit note', error);
        setRefusal({
          claimId: shownClaimId,
          title: t('depositClaimRetryFailed'),
          message: retryRefusalText(error, t),
          errorId: 'raw_pending_activity_retry_failed',
          diagnostics: { kind: 'pending_retry', pendingRetryReason: snapshotPendingRetry(error) ?? 'unexpected' }
        });
      }
      return;
    } finally {
      setIsRetrying(false);
    }
    try {
      if (isExtension()) requestSWTransactionProcessing();
      else startBackgroundTransactionProcessing(signTransaction, false, zustandProvider);
    } catch (error) {
      console.warn('[deposit] could not start the claim processing', error);
    }
  }, [deposit, signTransaction, t]);

  return { isRetrying, refusal, retry };
}

/** The next-attempt line: the time of the next unattended claim, or "soon" once that time has passed. */
function nextAttemptText(nextAttemptAt: number, t: (key: string, substitutions?: Record<string, string>) => string) {
  if (nextAttemptAt * 1000 <= Date.now()) return t('claimFailedNextAttemptSoon');
  return t('claimFailedNextAttempt', { time: formatHoldDeadline(nextAttemptAt, { locale: getCurrentLocale() }) });
}

/**
 * Whether the auto-consumers will claim the deposit's note again, by the Activity card's rule (`useActivityClaims`):
 * auto-consume on, the account not waiting for its hot-key rotation, and the note one that `autoConsumedNoteIds`
 * takes at the claim floor. The deposit's note is a standard payment of the native asset, which the mint pairing
 * requires; judged alone, it can under-promise beside other notes but never promises an attempt the queue refuses.
 */
function useUnattendedClaim(deposit: ITransaction, failure: FailedNoteClaim): boolean {
  const nativeFaucetId = useNativeFeeFaucetId();
  const claimFloorBaseFee = useClaimFloorBaseFee();
  const rotationPending = useWalletStore(state =>
    state.accounts.some(
      account => compareAccountIds(account.publicKey, deposit.accountId) && account.requiresHotKeyRotation === true
    )
  );
  const autoConsumeEnabled = isAutoConsumeEnabled() && !rotationPending;
  return useMemo(() => {
    if (nativeFaucetId === null || deposit.amount === undefined) return false;
    const note = {
      id: failure.noteId,
      faucetId: nativeFaucetId,
      amount: deposit.amount.toString(),
      isBeingClaimed: false,
      standardPayment: true
    };
    return autoConsumedNoteIds([note], nativeFaucetId, autoConsumeEnabled, claimFloorBaseFee).has(failure.noteId);
  }, [nativeFaucetId, deposit.amount, failure.noteId, autoConsumeEnabled, claimFloorBaseFee]);
}

export interface DepositClaimFailureProps {
  /** The `bridged-receive` row of the deposit. */
  deposit: ITransaction;
  /** The failed claim of the deposit's note (`useDepositClaimFailure`). */
  failure: FailedNoteClaim;
  /** The symbol of the token that the deposit minted on Miden. */
  symbol: string;
  className?: string;
}

/**
 * A deposit whose bridge completed and whose note claim failed: the funds are on Miden and safe, but not in the
 * balance yet. It shows the claim's own error as a failed transaction does, the time of the next unattended claim and
 * a Retry. The deposit status screen, the deposit-address progress and the Activity detail page share it.
 */
export const DepositClaimFailure: React.FC<DepositClaimFailureProps> = ({ deposit, failure, symbol, className }) => {
  const { t } = useTranslation();
  const { isRetrying, refusal, retry } = useDepositClaimRetry(deposit);
  const shownRefusal = refusal !== null && (refusal.claimId === '' || refusal.claimId === failure.claimId);
  const nextAttemptAt = useUnattendedClaim(deposit, failure) ? failure.nextAttemptAt : undefined;

  return (
    <div className={cn('flex w-full flex-col gap-3 text-left', className)} data-testid="deposit-claim-failure">
      <Notice tone="warning" role="status" title={t('depositClaimFailedTitle')}>
        {t('depositClaimFailedDescription', { symbol })}
      </Notice>
      <TransactionFailureCard
        errorMessage={failure.error || t('transactionErrorDescription')}
        rawErrorMessage={failure.rawError}
        report={formatErrorReport({
          context: 'Deposit claim',
          error: failure.error,
          rawError: failure.rawError,
          rowId: failure.claimId,
          noteIds: [failure.noteId],
          failedAt: failure.failedAt,
          nextAttemptAt
        })}
      />
      {nextAttemptAt !== undefined && (
        <p className="text-caption text-muted" data-testid="deposit-claim-next-attempt">
          {nextAttemptText(nextAttemptAt, t)}
        </p>
      )}
      {shownRefusal && (
        <Notice
          tone="negative"
          role="alert"
          title={refusal.title}
          errorId={refusal.errorId}
          errorDiagnostics={refusal.diagnostics}
          data-testid="deposit-claim-retry-error"
        >
          {refusal.message}
        </Notice>
      )}
      <Button
        type="button"
        variant={ButtonVariant.Secondary}
        title={t('retry')}
        isLoading={isRetrying}
        disabled={isRetrying}
        onClick={() => {
          retry();
        }}
        className="max-w-none"
        data-testid="deposit-claim-retry"
      />
    </div>
  );
};
