import type { FlowAccent } from 'components/flow/accent';
import type { ITransaction, ITransactionStage, ITransactionType } from 'lib/miden/db/types';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';

import type { TransactionStepDef } from './constants';
import type { MarketDepositTransferLike } from './helper';
import type { TransactionWait } from './transaction-ahead';

export interface GeneratingTransactionPageProps {
  /** Id of the transaction this page tracks; comes from the `/:txId` route param. */
  txId: string;
  keepOpen?: boolean;
}

export interface GeneratingTransactionProps {
  onDoneClick: () => void;
  transactionComplete: boolean;
  hasErrors?: boolean;
  keepOpen?: boolean;
  /** Stage of the tx currently being processed (or head of queue). */
  activeStage?: ITransactionStage;
  /** Type of the tx currently being processed (for type-specific labels). */
  activeType?: ITransactionType;
  /**
   * Whether the sending account is a Guardian account. Selects the step set:
   * Guardian sends show co-sign → prove → submit → guardian-sync, and a private
   * send its delivery after that; standard sends show prove → submit (the
   * guardian-only steps are omitted).
   */
  isGuardian: boolean;
  /** The in-flight tx, used by the summary badge under the title. */
  activeTransaction?: ITransaction;
  /** Last transaction shown before the queue completed, used by the success receipt. */
  completedTransaction?: ITransaction;
  /** On-chain hash for the completed transaction receipt. */
  completedTxHash?: string | null;
  /**
   * When provided and the tx completed successfully, lets the success receipt
   * open the source transaction in Midenscan.
   */
  onViewExplorer?: () => void;
  /** Retry a FAILED tx from the failure footer (#483). Shown only when `canRetry`. */
  onRetry?: () => void;
  /**
   * Retry a send the wallet cannot verify either way, on the user's word that it
   * did not arrive. Provided only after a plain Retry has been refused for that
   * reason, so the warning is always read before this can be tapped.
   */
  onRetryAnyway?: () => void;
  /** Whether the failed tx can be retried (requeueable / resubmittable). */
  canRetry?: boolean;
  /** When the Guardian hold on this row clears, while one applies: Retry stays off until then (#2060). */
  guardianHoldUntil?: number;
  /** True while a retry is in flight — drives the Retry button spinner. */
  isRetrying?: boolean;
  /** Error message from a failed retry attempt, shown under the buttons. */
  retryError?: string | null;
  /** Closed identity for the displayed retry error; null marks a non-error display. */
  retryErrorId?: UserErrorId | null;
  retryErrorDiagnostics?: Extract<UiEvidenceInput, { kind: 'transaction_retry' }>;
  /** Paired Perps / Predictions transfer row when tracking a market deposit through Hyperliquid credit. */
  marketDepositTransfer?: MarketDepositTransferLike;
  /** True once the target burner snapshot on Hyperliquid has refreshed after deposit completion. */
  marketDepositBalanceSynced?: boolean;
  /** Set while this row waits its turn behind another transaction of its account (#2509). */
  transactionWait?: TransactionWait;
}

export type TransactionStepState = 'complete' | 'active' | 'pending' | 'failed';
export type TransactionStep = TransactionStepDef;
export type TransactionHeroState = 'processing' | 'success' | 'failed' | 'unconfirmed';

/** Circle diameter in px. 64 is the spec's status-circle size (Hero's `visual` slot); 96 is kept for a caller that needs a bigger hero. */
export type TransactionHeroIconSize = 64 | 96;

export interface TransactionHeroIconProps {
  state: TransactionHeroState;
  /** The flow's highlight color, used while processing. Defaults to brand. */
  accent?: FlowAccent;
  /** Defaults to 64 — the spec's status-circle size, shared by Processing and the receipt. */
  size?: TransactionHeroIconSize;
}

export interface StatusIndicatorProps {
  state: TransactionStepState;
  accent?: FlowAccent;
}

export interface TransactionStepRowProps {
  /** The row reads only the id and the label; a step list with no stage timings passes just those. */
  step: Pick<TransactionStep, 'id' | 'labelKey' | 'defaultLabel'>;
  state: TransactionStepState;
  isLast: boolean;
  label?: string;
  /** Right-aligned muted text, e.g. the step's duration ("2 sec"). */
  meta?: string;
  accent?: FlowAccent;
  /** A sub-step of the step above it: drawn indented and in a smaller face. */
  nested?: boolean;
  /** Drawn on the page itself, not in a card, so it keeps no side padding. */
  flush?: boolean;
}
