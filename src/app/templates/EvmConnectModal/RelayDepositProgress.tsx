import React, { useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { recoverFundsLockPath } from 'app/pages/recover-funds-paths';
import { PageHeader } from 'components/PageHeader';
import { Button } from 'components/ui/Button';
import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { epochLockedDepositState } from 'lib/epoch/bridge-in-lock';
import { convertUnits } from 'lib/epoch/send-amount-search';
import type { IBridgedReceiveExtraInputs, IBridgedReceivePhase } from 'lib/miden/db/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import * as Repo from 'lib/miden/repo';
import { useWalletStore } from 'lib/store';
import { isUserErrorId, type UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import {
  DepositBadge,
  type DepositBadgeSide,
  type DepositFailureAction,
  DepositProcessingView,
  type DepositProcessingStep
} from 'screens/deposit-flow/DepositProcessingView';
import { DepositSuccessView } from 'screens/deposit-flow/DepositSuccessView';
import { DepositNotice } from 'screens/deposit-flow/parts';
import * as s from 'screens/deposit-flow/styles';
import type { DepositAmountValue } from 'screens/deposit-flow/types';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';

import { DepositClaimFailure } from './DepositClaimFailure';
import { shortenAddress } from './shared';
import { useDepositClaimFailure } from './useDepositClaimFailure';

/** What the screen shows of a tracked deposit row. */
export type RelayDepositProgressState =
  | { kind: 'processing'; step: DepositProcessingStep }
  | { kind: 'success' }
  | { kind: 'failed' };

/**
 * The view of a deposit row. No row yet: the deposit is not detected. A row exists: "Deposit detected" is done and
 * "Bridging to Miden" is in progress, until the phase says that the funds can be claimed (`ready`, then "Arrived in
 * Bread" is in progress) or are in the wallet (`received`, the success screen).
 */
export function relayDepositProgressOf(phase: IBridgedReceivePhase | undefined): RelayDepositProgressState {
  switch (phase) {
    case undefined:
      return { kind: 'processing', step: 0 };
    case 'failed':
      return { kind: 'failed' };
    case 'received':
      return { kind: 'success' };
    case 'ready':
      return { kind: 'processing', step: 2 };
    case 'submitting':
    case 'delivering':
    default:
      return { kind: 'processing', step: 1 };
  }
}

/**
 * True while the row holds a relay job and is not in a final phase: the job can still execute, so the deposit is in
 * progress and nothing may sign it again (no Retry), even when the Epoch store reads `failed`.
 */
export function hasOpenRelayJob(inputs: Pick<IBridgedReceiveExtraInputs, 'relayJob' | 'phase'>): boolean {
  if (inputs.relayJob === undefined) return false;
  switch (inputs.phase) {
    case 'received':
    case 'failed':
      return false;
    default:
      return true;
  }
}

/** True while the row `txId` holds an open relay job (`hasOpenRelayJob`). False for a null id: nothing is read. */
export function useOpenRelayJob(txId: string | null): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
    if (txId === null) return undefined;
    return subscribeToLiveQuery(() => Repo.transactions.where({ id: txId }).first(), {
      next: row => {
        const inputs: IBridgedReceiveExtraInputs | undefined = row?.extraInputs;
        setOpen(inputs !== undefined && hasOpenRelayJob(inputs));
      },
      // A failed read keeps the last answer: an open job stays open.
      error: error => console.warn('[RelayDepositProgress] the row read failed', error)
    });
  }, [txId]);
  return open;
}

/** The id that reports a failed row, by the rule of the bridge status screen (`EvmBridgeDepositStatus`). */
function failureIdOf(inputs: IBridgedReceiveExtraInputs | undefined): UserErrorId {
  if (!inputs?.error) return 'transactionErrorDescription';
  return isUserErrorId(inputs.errorId) ? inputs.errorId : 'raw_bridge_deposit_failed';
}

function fundedDifference(
  sent: DepositAmountValue | undefined,
  credited: DepositAmountValue | undefined
): DepositAmountValue | undefined {
  if (sent?.decimals === undefined || credited?.decimals === undefined) return undefined;

  try {
    const decimals = Math.max(sent.decimals, credited.decimals);
    const amount =
      convertUnits(sent.amount, sent.decimals, decimals, 'down') -
      convertUnits(credited.amount, credited.decimals, decimals, 'down');
    return amount > 0n ? { amount, decimals } : undefined;
  } catch {
    return undefined;
  }
}

export interface RelayDepositProgressProps {
  /** The `bridged-receive` row of the deposit. */
  txId: string;
  sent: DepositBadgeSide;
  received: DepositBadgeSide;
  networkName: string;
  routeName: string;
  onSettled?: () => void;
  /** The route takes about 30 minutes (Agglayer). */
  slow: boolean;
  onDone: () => void;
  onDepositAgain: () => void;
  /**
   * Starts the relay of the deposit again. The failure shows the "Relay again" button only for a row that recorded no
   * source effect (`canRelayAgain`): the funds of such a row did not leave the relay address by this row.
   */
  onRelayAgain?: () => void;
}

/**
 * True for a failed row whose funds did not leave the relay address by this row. It recorded none of the marks of a
 * source effect: a deposit hash (`evmTxHash`), a deposit that is in The Compact with no allocation
 * (`epochLockedDeposit`, which a row can hold with no hash; the lock has its own recovery), or an allocated Epoch
 * deposit (`intentNonce`).
 */
export function canRelayAgain(
  inputs: Pick<IBridgedReceiveExtraInputs, 'phase' | 'evmTxHash' | 'epochLockedDeposit' | 'intentNonce'> | undefined
): boolean {
  return inputs?.phase === 'failed' && !inputs.evmTxHash && !inputs.epochLockedDeposit && !inputs.intentNonce;
}

/**
 * Processing and success of a relay deposit, driven by its tracked row: the processing steps while it bridges, the
 * failure with the row's message when it fails, and the success screen when the funds are in the wallet. When the
 * deposit's note is on Miden and its claim failed, it shows `DepositClaimFailure` in place of the steps. A failed
 * deposit that is in a lock of The Compact says so in place of the row's message and opens the recovery of its lock.
 */
export const RelayDepositProgress: React.FC<RelayDepositProgressProps> = ({
  txId,
  sent,
  received,
  networkName,
  routeName,
  onSettled,
  slow,
  onDone,
  onDepositAgain,
  onRelayAgain
}) => {
  const { t } = useTranslation();
  const { row } = useTransactionRow(txId);
  const nativeFaucetId = useMidenFaucetId();
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const matchingRow = row?.id === txId ? row : undefined;
  const inputs: IBridgedReceiveExtraInputs | undefined = matchingRow?.extraInputs;
  const settled = inputs?.phase === 'ready' || inputs?.phase === 'received';
  const reportedSettlement = useRef<string | null>(null);
  useEffect(() => {
    if (settled && onSettled && reportedSettlement.current !== txId) {
      reportedSettlement.current = txId;
      onSettled();
    }
  }, [settled, txId, onSettled]);

  // The note of the deposit is on Miden and its claim failed. A row the reconciler timed out after attestation can
  // hold such a claim too, so it waits on the claim read as an attested deposit and never shows as failed first.
  const claimFailure = useDepositClaimFailure(matchingRow);
  const progress: RelayDepositProgressState =
    inputs?.phase === 'failed' && claimFailure === undefined
      ? { kind: 'processing', step: 2 }
      : relayDepositProgressOf(inputs?.phase);
  const trackedReceived =
    inputs?.outputAmount === undefined ? received : { ...received, value: { amount: inputs.outputAmount } };

  const lock = inputs?.epochLockedDeposit;
  const lockState =
    lock === undefined
      ? undefined
      : epochLockedDepositState(lock, inputs?.phase, matchingRow?.restoredFromBackup === true);

  const failed = ((): { message: string; action?: DepositFailureAction } => {
    const rowFailure = { message: inputs?.error || t('transactionErrorDescription') };
    if (lock === undefined || lockState !== 'locked') return rowFailure;
    // The lock page has Retry bridge and Withdraw deposit.
    return {
      message: t('depositFlowRelayLocked', { network: networkName }),
      action: { label: t('depositFlowRecoverDeposit'), onSelect: () => navigate(recoverFundsLockPath(lock)) }
    };
  })();

  if (matchingRow && claimFailure) {
    return (
      <>
        <div className="shrink-0 px-4">
          <PageHeader title={t('transactionProcessingHeader')} onClose={onDone} />
        </div>
        <HomeGroupPaneBody top="header">
          <div className={cn(s.BASE, s.STATUS_STACK, s.TOP_AFTER_HEADER.processing)} data-testid="relay-deposit-claim">
            <DepositBadge sent={sent} received={trackedReceived} />
            <DepositClaimFailure deposit={matchingRow} failure={claimFailure} symbol={received.symbol} />
          </div>
        </HomeGroupPaneBody>
      </>
    );
  }

  // This page stays mounted below the lock page, so a withdrawn lock returns here as a neutral outcome with no error.
  if (lock !== undefined && lockState === 'withdrawn') {
    return (
      <>
        <div className="shrink-0 px-4">
          <PageHeader title={t('transactionProcessingHeader')} onClose={onDone} />
        </div>
        <HomeGroupPaneBody
          top="header"
          footer={
            <Button
              title={t('depositFlowDepositAgain')}
              accent="send"
              onClick={onDepositAgain}
              className="w-full max-w-none"
              data-testid="deposit-processing-failure-action"
            />
          }
        >
          <div className={cn(s.BASE, s.STATUS_STACK, s.TOP_AFTER_HEADER.processing)} data-testid="deposit-processing">
            <DepositBadge sent={sent} received={trackedReceived} />
            <DepositNotice kind="inline" role="status" data-testid="deposit-processing-withdrawn">
              <span className="select-text [overflow-wrap:anywhere]">
                {t('epochDepositRelayWithdrawnBody', { address: shortenAddress(lock.sponsorAddress) })}
              </span>
            </DepositNotice>
          </div>
        </HomeGroupPaneBody>
      </>
    );
  }

  switch (progress.kind) {
    case 'success': {
      const metadata = resolveDisplayMetadata(matchingRow?.faucetId, assetsMetadata, nativeFaucetId);
      const credited =
        matchingRow?.amount !== undefined && hasKnownScale(metadata)
          ? { amount: matchingRow.amount, decimals: metadata.decimals }
          : undefined;
      return (
        <DepositSuccessView
          sent={sent}
          received={{ ...received, value: credited }}
          networkName={networkName}
          routeName={routeName}
          difference={fundedDifference(sent.value, credited)}
          onDone={onDone}
          onDepositAgain={onDepositAgain}
        />
      );
    }
    case 'failed':
    case 'processing':
      return (
        <>
          {/* `head('Processing', false, true, 'home')`: no back, a close that goes Home. */}
          <div className="shrink-0 px-4">
            <PageHeader title={t('transactionProcessingHeader')} onClose={onDone} />
          </div>
          {progress.kind === 'failed' ? (
            <DepositProcessingView
              sent={sent}
              received={trackedReceived}
              activeStep={1}
              slow={slow}
              failure={{ message: failed.message, errorId: failureIdOf(inputs) }}
              onRelayAgain={canRelayAgain(inputs) ? onRelayAgain : undefined}
              failureAction={failed.action}
            />
          ) : (
            <DepositProcessingView sent={sent} received={trackedReceived} activeStep={progress.step} slow={slow} />
          )}
        </>
      );
  }
};
