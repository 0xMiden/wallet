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
  initiateConsumeTransaction,
  requestSWTransactionProcessing,
  startBackgroundTransactionProcessing
} from 'lib/miden/activity';
import { getDepositClaimFailure } from 'lib/miden/activity/bridge-in-claim';
import { compareAccountIds } from 'lib/miden/activity/utils';
import type { ITransaction } from 'lib/miden/db/types';
import { useMidenContext } from 'lib/miden/front';
import { autoConsumedNoteIds } from 'lib/miden/front/auto-managed-notes';
import { useClaimableNotes } from 'lib/miden/front/claimable-notes';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { ClaimFeeRefusedError } from 'lib/miden/transaction/claim-fee';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { retryRefusalText } from 'lib/miden/transaction/retry-refusal';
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
 * Retry of a deposit's failed claim. It reads the claim state again first, so a claim that the queue already started
 * is not raced, and then queues a new claim of the deposit's note alone, as the Activity card's Retry does
 * (`initiateConsumeTransaction` with a manual retry). The queue checks every other claim of the note in the same write
 * (`queueConsumeRows`), so a claim that auto-consume queued in the meantime answers the Retry. It never replays the
 * failed row: that row can be a batch whose other notes were claimed since.
 *
 * The note is the one the account's claim list holds, read live: it carries the ownership that the queue requires of
 * a claim (`isOwnClaimableNote`) and the facts that the USDCx pairing reads, which the failed row does not keep. A
 * note the list holds only from its persisted cache can be spent or recalled already, so it is not claimed, as on the
 * Activity card.
 */
function useDepositClaimRetry(deposit: ITransaction) {
  const { t } = useTranslation();
  const { signTransaction } = useMidenContext();
  const { data: claimableNotes } = useClaimableNotes(deposit.accountId);
  const liveNoteOf = useCallback(
    (noteId: string) => claimableNotes?.find(note => note.id === noteId && note.fromCache !== true),
    [claimableNotes]
  );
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
      const note = liveNoteOf(fresh.noteId);
      if (note === undefined) {
        setRefusal({
          claimId: fresh.claimId,
          title: t('depositClaimRetryFailed'),
          message: t('noteUnavailable'),
          errorId: 'raw_pending_activity_retry_failed'
        });
        return;
      }
      // A manual retry: it does not wait for the backoff of the unattended claims.
      await initiateConsumeTransaction(deposit.accountId, note, isDelegateProofEnabled(), true, 'claim');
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
  }, [deposit, liveNoteOf, signTransaction, t]);

  return { isRetrying, refusal, retry, liveNoteOf };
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
  const { isRetrying, refusal, retry, liveNoteOf } = useDepositClaimRetry(deposit);
  // Retry waits until the claim list holds the note from a live read.
  const canRetry = liveNoteOf(failure.noteId) !== undefined;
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
        disabled={isRetrying || !canRetry}
        onClick={() => {
          retry();
        }}
        className="max-w-none"
        data-testid="deposit-claim-retry"
      />
    </div>
  );
};
