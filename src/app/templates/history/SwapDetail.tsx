import React, { FC, memo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { Button, ButtonVariant } from 'components/Button';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { SwapOrderType, SwapOrderTypeTag } from 'components/SwapOrderTypeTag';
import { SwapTokenInfoButton } from 'components/SwapTokenInfoSheet';
import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { ErrorDetails } from 'components/ui/ErrorDetails';
import { HeaderRule } from 'components/ui/HeaderRule';
import { Notice } from 'components/ui/Notice';
import { Status, StatusBadge } from 'components/ui/StatusBadge';
import { SwapOrderState, SwapSettlementTransaction } from 'lib/miden/activity';
import { ISwapSolverPost, ITransactionStatus } from 'lib/miden/db/types';
import type { PaybackClaimStuckReason } from 'lib/miden/swap/payback-claim';
import { getExplorerAccountUrl, getExplorerTxUrl } from 'lib/miden-chain/constants';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { formatErrorReport } from 'lib/ui/error-report';
import { swapReceiptAmount } from 'screens/swap-flow/amount-display';
import type { SwapPairBadge } from 'screens/swap-flow/SwapPairHero';

import HashChip from '../HashChip';
import { AmountProgress } from './AmountProgress';
import { DetailSection } from './DetailSection';
import { IHistoryEntry } from './IHistoryEntry';
import { swapFillProgress } from './swapFillProgress';
import { SwapActivitySection, SwapHero } from './SwapHero';
import { deliveredRequestedToken, isPartialSwapFill } from './swapReceipt';
import { swapSolverPostLabelKey } from './swapSolverPost';
import { TransactionFailureCard } from './TransactionFailureCard';
import { ExternalLinkValue, transactionStatusOf } from './TransactionStatus';
import { formatDate } from './transactionUtils';

interface SwapDetailProps {
  entry: IHistoryEntry;
  /** Undefined = unknown, which is not the same statement as zero. */
  requestedAmount?: bigint;
  requestedDecimals?: number;
  /**
   * False when the requested faucet never resolved, so `requestedDecimals` is
   * the unknown-token placeholder's guess.
   *
   * Every quantity on this screen - the order's requested size, how much of it
   * filled, and each settlement note's payout - is scaled by those same
   * decimals, so one unresolved faucet makes the entire fill history wrong
   * together. The token is still named throughout; only the numbers are
   * withheld.
   */
  requestedScaleIsKnown: boolean;
  requestedSymbol?: string;
  requestedFaucetId?: string;
  /** Undefined = unknown, which is not the same statement as zero. */
  filledAmount?: bigint;
  /** The slippage the ask was built with: a fill that reached its target is not partial. */
  slippageBps?: number;
  orderState: SwapOrderState | null;
  trackingLoading: boolean;
  /**
   * The consumes that claimed this order's notes. `getSwapSettlementNotes`
   * fills these in the same pass that collects the note ids, so a note is never
   * known without its owning consume - the receipt has no id-only fallback to
   * render and needs none.
   */
  settledTransactions: SwapSettlementTransaction[];
  reclaimedTransactions: SwapSettlementTransaction[];
  approximateUsdAmount?: string;
  /** The faucet the network fee was paid in. Absent: the network's native asset. */
  feeFaucetId?: string;
  fromAccount: React.ReactNode;
  showActions: boolean;
  /**
   * Route to the unclaimed notes, shown only when supplied. Presence *is* the
   * flag: a separate `showPendingNotesAction` boolean alongside a mandatory
   * callback let a caller ask for a button with nothing behind it, or hand over
   * a navigation the receipt would never call.
   */
  onOpenPendingNotes?: () => void;
  /**
   * Whether "Cancel swap" can succeed - `deriveSwapReceipt.offerCancel`. Derived
   * there rather than here for the same reason `isPartialFill` is: it is a
   * statement about the order, and a prop this component computed from a subset
   * of what the receipt knows could contradict the status line above it.
   */
  offerCancelOrder: boolean;
  isCancellingOrder: boolean;
  cancelOrderError: string | null;
  cancelOrderErrorId?: UserErrorId | null;
  onCancelOrder: () => void;
  /** Retry for a stuck payout claim (`entry.paybackClaimStuck`); the notice shows without it, the button does not. */
  isRetryingPayback?: boolean;
  paybackRetryError?: string | null;
  paybackRetryErrorId?: UserErrorId | null;
  paybackRetryErrorDiagnostics?: Extract<UiEvidenceInput, { kind: 'history_payback_retry' }>;
  onRetryPayback?: () => void;
  /** Retry for the payout notes' verification (`entry.paybackVerification`) once its automatic retry stopped. */
  isRetryingPaybackVerification?: boolean;
  paybackVerificationRetryError?: string | null;
  paybackVerificationRetryErrorId?: UserErrorId | null;
  onRetryPaybackVerification?: () => void;
  /** The type of the order note. Absent: the receipt shows no order type (a caller that does not know it). */
  orderType?: SwapOrderType;
  /** The order's post to the solver (`extraInputs.solverPost`). Absent: the receipt shows no solver line. */
  solverPost?: ISwapSolverPost;
  /**
   * True when the wallet cancels the order after the solver refuses it (`swapSolverRefusalReturnsFunds`). Default
   * false: a refused order then reads as staying open.
   */
  solverRefusalReturnsFunds?: boolean;
  /** The id of the swap's wallet row. The error reports name it. Absent: the reports name no row. */
  rowId?: string;
}

interface SwapNoteRowProps {
  number?: number;
  kind: 'settled' | 'reclaimed' | 'pending';
  transaction?: SwapSettlementTransaction;
  requestedDecimals?: number;
  /** Only the `settled` row quotes a payout; the others pass neither. */
  requestedScaleIsKnown?: boolean;
  requestedSymbol?: string;
  requestedFaucetId?: string;
}

const PAYBACK_STUCK_REASON_KEYS: Record<PaybackClaimStuckReason, string> = {
  fee: 'swapPaybackStuckFee',
  guardian: 'swapPaybackStuckGuardian',
  network: 'swapPaybackStuckNetwork',
  other: 'swapPaybackStuckOther'
};

type PaybackRecovery = NonNullable<IHistoryEntry['paybackVerification']>;

const PAYBACK_RECOVERY_TEST_IDS: Record<PaybackRecovery['kind'], string> = {
  verify: 'swap-payback-unverified',
  restore: 'swap-payback-restore',
  search: 'swap-payback-search'
};

const PAYBACK_RECOVERY_STOPPED_ERROR_IDS: Record<PaybackRecovery['kind'], UserErrorId> = {
  verify: 'swapPaybackUnverifiedStopped',
  restore: 'swapPaybackRestoreStopped',
  search: 'swapPaybackSearchStopped'
};

/** The notice text for the payout this install does not hold yet. */
function paybackRecoveryKey({ kind, exhausted }: PaybackRecovery): string {
  switch (kind) {
    case 'verify':
      return exhausted ? 'swapPaybackUnverifiedStopped' : 'swapPaybackUnverifiedRetrying';
    case 'restore':
      return exhausted ? 'swapPaybackRestoreStopped' : 'swapPaybackRestoreSearching';
    case 'search':
      return exhausted ? 'swapPaybackSearchStopped' : 'swapPaybackSearchSearching';
  }
}

// Constructing an Intl formatter is the expensive part; a receipt with many
// fills was building one per row per render.
let timeFormatter: Intl.DateTimeFormat | undefined;

const settlementTime = (completedAt: number | undefined): string | undefined => {
  // Falsy, not just undefined: a zero stamp is an unwritten one, and formatting
  // it dates the fill to 1970.
  if (!completedAt) return undefined;

  timeFormatter ??= new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  return timeFormatter.format(new Date(completedAt * 1000));
};

export const SwapNoteRow = memo(function SwapNoteRow({
  number,
  kind,
  transaction,
  requestedDecimals,
  requestedScaleIsKnown,
  requestedSymbol,
  requestedFaucetId
}: SwapNoteRowProps) {
  const { t } = useTranslation();
  const displayNoteIds = transaction?.noteIds ?? [];
  const consumedAt = settlementTime(transaction?.completedAt);
  // A consume's `amount` covers only the assets sharing its first input note's
  // faucet, and an expiry settlement bundles the requested-token paybacks with
  // the offered-token tip. Labelling that sum with the requested token's symbol
  // and decimals would misreport the offered remainder as funds received, so
  // show it only once the consume's own faucet confirms which side it is. An
  // unrecorded faucet is not a mismatch, but it is not a confirmation either.
  const deliveredRequested = transaction ? deliveredRequestedToken(transaction, requestedFaucetId) : false;
  const receivedAmount =
    transaction?.amount === undefined || deliveredRequested !== true || !requestedScaleIsKnown
      ? undefined
      : swapReceiptAmount(transaction.amount, requestedDecimals, 'down');

  switch (kind) {
    case 'settled':
      return (
        <div className="grid min-h-20 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 border-b border-rule-default py-4 last:border-b-0">
          <div className="min-w-0">
            <p className="font-heading text-base font-semibold text-text-primary-token">
              {t('swapFillNote', { number })}
            </p>
            {consumedAt && (
              <p className="mt-1 text-sm font-semibold text-muted">{t('swapConsumedAt', { time: consumedAt })}</p>
            )}
          </div>
          <div className="flex min-w-0 flex-col items-end text-right">
            {receivedAmount && (
              <p className="font-heading text-lg font-semibold text-positive-tint-ink">
                {t('swapReceivedAmount', {
                  amount: receivedAmount,
                  symbol: requestedSymbol ? ` ${requestedSymbol}` : ''
                })}
              </p>
            )}
            {displayNoteIds.map(displayNoteId => (
              <HashChip
                key={displayNoteId}
                hash={displayNoteId}
                trimHash
                compactHitArea={displayNoteIds.length > 1}
                className="mt-1 max-w-full text-muted"
              />
            ))}
          </div>
        </div>
      );
    case 'reclaimed':
      return (
        <div className="grid min-h-20 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 border-b border-rule-default py-4 last:border-b-0">
          <div className="min-w-0">
            <p className="font-heading text-base font-semibold text-text-primary-token">{t('reclaimed')}</p>
            {consumedAt && (
              <p className="mt-1 text-sm font-semibold text-muted">{t('swapReturnedAt', { time: consumedAt })}</p>
            )}
          </div>
          <div className="min-w-0 text-right">
            {displayNoteIds.map(displayNoteId => (
              <HashChip
                key={displayNoteId}
                hash={displayNoteId}
                trimHash
                compactHitArea={displayNoteIds.length > 1}
                className="max-w-full text-muted"
              />
            ))}
          </div>
        </div>
      );
    case 'pending':
      return (
        <div className="flex min-h-20 items-center justify-between gap-4 py-4" role="status">
          <div className="min-w-0">
            <p className="font-heading text-base font-semibold text-muted">{t('swapOpenFill')}</p>
            <p className="text-sm font-medium text-muted">{t('swapMatchingDex')}</p>
          </div>
          <StatusBadge status="pending" className="shrink-0" />
        </div>
      );
  }
});

/**
 * Transaction hash, linked to the explorer for the network this build actually
 * targets. `getExplorerTxUrl` returns undefined where no explorer exists
 * (localnet, mainnet), so those builds show the hash without a dead link.
 */
/**
 * `onChain` says whether this id is a chain transaction id at all. A consume
 * that the reaper marked Completed never received one, and falling back to the
 * local row's UUID published a Dexie id under "Consume tx ID" with a live
 * explorer link behind it - an on-chain identity the receipt does not have, and
 * a dead link. Degrade to a plain hash, the way an unknown network already does.
 */
const ExplorerTxValue: FC<{ txId: string; onChain?: boolean }> = ({ txId, onChain = true }) => {
  const explorerUrl = onChain ? getExplorerTxUrl(txId) : undefined;
  const hash = <HashChip hash={txId} trimHash />;

  return explorerUrl ? <ExternalLinkValue displayValue={hash} href={explorerUrl} /> : hash;
};

// `isPartialFill` qualifies every state: an order can be open with some of the
// request already matched, and a terminal one can have delivered part of the
// request and returned the rest. Announcing either as a flat "Filled" overstates
// what the user got.
const orderStatusOf = (state: SwapOrderState | null, trackingLoading: boolean, isPartialFill: boolean): Status => {
  switch (state) {
    case 'filled':
      return isPartialFill ? 'partiallyFilled' : 'filled';
    case 'reclaimed':
      return isPartialFill ? 'partiallyFilledReclaimed' : 'orderReclaimed';
    case 'active':
      return isPartialFill ? 'partiallyFilled' : 'open';
    case null:
      return trackingLoading ? 'loading' : 'unavailable';
  }
};

/** The states of the swap's own transaction, or of its payout claim, that say more than the order's fill does. */
const OUTRANKS_ORDER: ReadonlySet<Status> = new Set<Status>([
  'unconfirmed',
  'cancelled',
  'failed',
  'paybackStuck',
  'inProgress'
]);

const pairBadgeOf = (status: Status, live: boolean, arrived: boolean): SwapPairBadge => {
  if (live) return 'pending';
  switch (status) {
    case 'filled':
      return arrived ? 'success' : 'pending';
    case 'failed':
    case 'cancelled':
      return 'failed';
    case 'reclaiming':
      return 'pending';
    default:
      return 'unconfirmed';
  }
};

interface SwapWording {
  eyebrow: string;
  paid: string;
  received: string;
  /** The amount received is the one that arrived, not the one the order asked for. */
  arrived: boolean;
  estimated: boolean;
}

/** What the receipt calls both sides. Only an order whose payout this account holds says it paid and received. */
const swapWordingOf = (status: Status, live: boolean, arrived: boolean): SwapWording => {
  if (live) {
    return {
      eyebrow: 'swapOrder',
      paid: 'swapPaying',
      received: 'swapReceivingEstimate',
      arrived: false,
      estimated: true
    };
  }
  const filled = status === 'filled';
  return {
    eyebrow: filled && arrived ? 'youSwapped' : 'swapOrder',
    paid: filled && arrived ? 'swapPaid' : 'swapOffered',
    received: arrived ? 'received' : 'swapRequested',
    arrived,
    estimated: false
  };
};

export const SwapDetail: FC<SwapDetailProps> = ({
  entry,
  requestedAmount,
  requestedDecimals,
  requestedScaleIsKnown,
  requestedSymbol,
  requestedFaucetId,
  filledAmount,
  slippageBps,
  orderState,
  trackingLoading,
  settledTransactions,
  reclaimedTransactions,
  approximateUsdAmount,
  feeFaucetId,
  fromAccount,
  showActions,
  onOpenPendingNotes,
  offerCancelOrder,
  isCancellingOrder,
  cancelOrderError,
  cancelOrderErrorId,
  onCancelOrder,
  isRetryingPayback = false,
  paybackRetryError = null,
  paybackRetryErrorId = null,
  paybackRetryErrorDiagnostics,
  onRetryPayback,
  isRetryingPaybackVerification = false,
  paybackVerificationRetryError = null,
  paybackVerificationRetryErrorId = null,
  onRetryPaybackVerification,
  orderType,
  solverPost,
  solverRefusalReturnsFunds = false,
  rowId
}) => {
  const { t } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const solverPostKey = swapSolverPostLabelKey(solverPost, Math.floor(Date.now() / 1000), solverRefusalReturnsFunds);
  const nativeFaucetId = useMidenFaucetId();
  const command = useFlowPresentation() === 'command';
  // An unknown fill (no lineage and no settlement consume in the requested
  // token) is not a zero fill, and neither is an unknown requested total.
  // Printing "0 of 1000" - or drawing an empty bar and "0%" beside a "-" -
  // asserts that nothing arrived, which is a different and possibly false
  // statement about a restored wallet whose order may long since have settled.
  // Unknown progress is therefore rendered with no bar, no percentage and no
  // `aria-valuenow`, which is what the ARIA indeterminate state is for.
  const progress = swapFillProgress(filledAmount, requestedAmount);
  const percentage = progress?.value;
  const progressKnown = percentage !== undefined;
  // Derived here rather than passed in: it is a statement about these two props,
  // and as a third prop a caller could contradict them - asserting a partial
  // fill on a receipt whose progress line reads "- of 1000". It is the receipt's
  // rule, so an order that reached its slippage target reads Filled here too.
  const isPartialFill = isPartialSwapFill(requestedAmount, filledAmount, slippageBps);
  const formattedRequested =
    requestedAmount === undefined || !requestedScaleIsKnown
      ? '-'
      : swapReceiptAmount(requestedAmount, requestedDecimals, 'down');
  const formattedFilled =
    filledAmount === undefined || !requestedScaleIsKnown
      ? '-'
      : swapReceiptAmount(filledAmount, requestedDecimals, 'down');
  const requestedSuffix = requestedSymbol ? ` ${requestedSymbol}` : '';
  // The settlement stamp the Activity list reads (`swapSettlementOf`), never the expiry clock, so one order cannot
  // read Pending there and Returning funds here.
  const reclaiming = entry.swapSettlement === 'reclaiming';
  const showPendingRow = !reclaiming && (orderState === 'active' || (orderState === null && trackingLoading));
  const showClaimRoute = showActions && onOpenPendingNotes !== undefined;
  // The footer is drawn only when it has something in it. The three order-side
  // states are mutually exclusive with the page's own Cancel/Retry footer
  // (`HistoryDetails`), which needs a Queued or a Failed row: an order can only
  // be open once its place-order transaction has COMPLETED, so the two bars are
  // never both filled.
  const paybackStuck = entry.paybackClaimStuck;
  const paybackVerification = entry.paybackVerification;
  const showFooter =
    showClaimRoute ||
    offerCancelOrder ||
    reclaiming ||
    cancelOrderError !== null ||
    paybackRetryError !== null ||
    paybackVerificationRetryError !== null ||
    paybackStuck !== undefined ||
    paybackVerification !== undefined;
  const transactionStatus = transactionStatusOf({
    status: entry.status,
    isCancelled: entry.isCancelled,
    isUnconfirmed: entry.isUnconfirmed,
    paybackClaimStuck: paybackStuck !== undefined
  });
  // One status for the page: the order's, unless its transaction or its payout has something to say first.
  const ownStatus = OUTRANKS_ORDER.has(transactionStatus);
  const status = ownStatus
    ? transactionStatus
    : reclaiming
      ? 'reclaiming'
      : orderStatusOf(orderState, trackingLoading, isPartialFill);
  const live =
    transactionStatus === 'inProgress' || (!ownStatus && !reclaiming && (orderState === 'active' || trackingLoading));
  const arrived =
    !ownStatus &&
    !reclaiming &&
    (orderState === 'filled' || orderState === 'reclaimed') &&
    filledAmount !== 0n &&
    filledAmount !== undefined &&
    paybackVerification === undefined &&
    onOpenPendingNotes === undefined;
  const wording = swapWordingOf(status, live, arrived);
  const offeredText = [
    entry.amount === undefined ? undefined : swapReceiptAmount(entry.amount.toString(), undefined, 'up'),
    entry.token
  ]
    .filter(Boolean)
    .join(' ');
  const withSymbol = (amount: string) => (amount === '-' ? requestedSymbol : `${amount}${requestedSuffix}`);
  const requestedText = withSymbol(formattedRequested);
  const receivedText = wording.arrived && filledAmount !== undefined ? withSymbol(formattedFilled) : requestedText;
  const consumeTransactions = [...settledTransactions, ...reclaimedTransactions];
  const hasSettlementRows = settledTransactions.length > 0 || reclaimedTransactions.length > 0;

  return (
    <div data-testid="swap-order-card" className="flex min-h-0 flex-1 flex-col">
      <div className={command ? 'flex-1 pb-4' : 'flex-1 overflow-y-auto pb-4'}>
        <SwapHero
          offerFaucetId={entry.faucetId}
          requestFaucetId={requestedFaucetId}
          badge={pairBadgeOf(status, live, arrived)}
          eyebrow={t(wording.eyebrow)}
          paid={offeredText}
          received={wording.arrived ? receivedText : requestedText}
          caption={wording.estimated ? t('swapEstimatedUntilFilled') : undefined}
          carryValue={rowId}
          data-testid="swap-order-hero"
        />

        <HeaderRule className="mt-5" />

        <AmountProgress
          className="mt-5"
          percentage={percentage}
          aboveZero={filledAmount !== undefined && filledAmount > 0n}
          label={t('swapAmountProgress', {
            filled: formattedFilled,
            total: formattedRequested,
            symbol: requestedSuffix
          })}
          percentageText={progress && t('swapProgressPercent', { percentage: progress.text })}
          labelId="swap-amount-progress-label"
          fillClassName="bg-tx-swap"
          fillTestId="swap-amount-progress-fill"
          labelTestId="swap-order-amount-filled"
        />

        <HeaderRule className="mt-5" />

        {(entry.status === ITransactionStatus.Failed || entry.status === ITransactionStatus.Unconfirmed) &&
          entry.errorMessage && (
            <section className="pt-4">
              <TransactionFailureCard
                errorMessage={entry.errorMessage}
                rawErrorMessage={entry.rawErrorMessage}
                isCancelled={entry.isCancelled}
                isUnconfirmed={entry.isUnconfirmed}
                hintKey={entry.notConfirmedHint}
                report={formatErrorReport({
                  context: 'swap',
                  error: entry.errorMessage,
                  rawError: entry.rawErrorMessage,
                  rowId,
                  transactionId: entry.externalTxId,
                  failedAt: entry.timestamp
                })}
              />
              <HeaderRule />
            </section>
          )}

        <DetailSection title={t('transferDetails')}>
          <DetailRow label={t('status')}>
            <span className="flex" data-testid="history-status-pill">
              <StatusBadge status={status} size="md" live data-testid="swap-order-status" />
            </span>
          </DetailRow>
          <DetailRow label={t('date')}>{formatDate(entry.timestamp)}</DetailRow>
          {orderType !== undefined && (
            <DetailRow label={t('swapOrderType')} data-testid="swap-detail-order-type">
              <SwapOrderTypeTag orderType={orderType} />
            </DetailRow>
          )}
          {solverPostKey !== undefined && (
            <DetailRow label={t('swapSolverStatus')} data-testid="swap-detail-solver-post">
              {t(solverPostKey)}
            </DetailRow>
          )}
          {offeredText && (
            <DetailRow
              label={t(wording.paid)}
              token={{ faucetId: entry.faucetId }}
              sub={approximateUsdAmount}
              data-testid="swap-detail-paid"
            >
              {offeredText}
              {entry.token && <SwapTokenInfoButton faucetId={entry.faucetId} label={entry.token} />}
            </DetailRow>
          )}
          {receivedText && (
            <DetailRow
              label={t(wording.received)}
              token={{ faucetId: requestedFaucetId }}
              data-testid="swap-detail-received"
            >
              {receivedText}
              {requestedSymbol && <SwapTokenInfoButton faucetId={requestedFaucetId} label={requestedSymbol} />}
            </DetailRow>
          )}
          {/* `entry.fee` is already resolved by the caller. */}
          {entry.fee && (
            <DetailRow label={t('networkFee')} token={{ faucetId: feeFaucetId ?? nativeFaucetId ?? undefined }}>
              {entry.fee}
            </DetailRow>
          )}
          {entry.externalTxId && (
            <DetailRow label={t('txIdLabel')}>
              <ExplorerTxValue txId={entry.externalTxId} />
            </DetailRow>
          )}
          <DetailDisclosure
            title={t('moreDetails')}
            summaryPlacement="end"
            open={moreOpen}
            onOpenChange={setMoreOpen}
            data-testid="history-more-details"
          >
            <DetailRow label={t('from')}>{fromAccount}</DetailRow>
            {/*
                A swap touches two faucets, so neither can be labelled "Faucet ID" on
                its own: the offered side is `entry.faucetId` (the order's own field)
                and the requested side arrives as a prop. Same chip-over-account-explorer
                treatment as the transaction id above and as every other faucet row.
              */}
            {entry.faucetId && (
              <DetailRow label={t('faucetIdOffered')} data-testid="swap-detail-offered-faucet-id">
                <ExternalLinkValue
                  displayValue={<HashChip hash={entry.faucetId} trimHash />}
                  href={getExplorerAccountUrl(entry.faucetId)}
                />
              </DetailRow>
            )}
            {requestedFaucetId && (
              <DetailRow label={t('faucetIdRequested')} data-testid="swap-detail-requested-faucet-id">
                <ExternalLinkValue
                  displayValue={<HashChip hash={requestedFaucetId} trimHash />}
                  href={getExplorerAccountUrl(requestedFaucetId)}
                />
              </DetailRow>
            )}
            {consumeTransactions.map((transaction, index) => {
              const label =
                consumeTransactions.length === 1 ? t('consumeTxId') : t('consumeTxIdNumber', { number: index + 1 });

              return (
                <DetailRow key={transaction.id} label={label}>
                  <ExplorerTxValue
                    txId={transaction.transactionId ?? transaction.id}
                    onChain={transaction.transactionId !== undefined}
                  />
                </DetailRow>
              );
            })}
          </DetailDisclosure>
        </DetailSection>

        {(!reclaiming || hasSettlementRows) && (
          <SwapActivitySection labelId="swap-notes-label">
            {settledTransactions.length > 0 && (
              <div data-testid="swap-settled-notes">
                {settledTransactions.map((transaction, index) => (
                  <SwapNoteRow
                    key={transaction.id}
                    number={index + 1}
                    kind="settled"
                    transaction={transaction}
                    requestedDecimals={requestedDecimals}
                    requestedScaleIsKnown={requestedScaleIsKnown}
                    requestedSymbol={requestedSymbol}
                    requestedFaucetId={requestedFaucetId}
                  />
                ))}
              </div>
            )}
            {reclaimedTransactions.length > 0 && (
              <div data-testid="swap-reclaimed-notes">
                {reclaimedTransactions.map(transaction => (
                  <SwapNoteRow key={transaction.id} kind="reclaimed" transaction={transaction} />
                ))}
              </div>
            )}
            {showPendingRow && <SwapNoteRow kind="pending" />}
            {/* Only claimable while the fill is actually known. With no lineage
                and no settlement rows - a restored wallet, or consumes that
                predate settlement tagging - "nothing has been bundled yet" is
                an assertion the receipt cannot support, and is plainly false
                for an order that settled before the wallet was restored. The
                status line above already reads "Not available"; adding a
                confident denial underneath it is worse than saying nothing. */}
            {!showPendingRow && !hasSettlementRows && progressKnown && (
              <p className="py-6 text-center text-sm font-medium text-muted">{t('swapNoBundledNotes')}</p>
            )}
          </SwapActivitySection>
        )}
      </div>

      {/* The receipt is left via the page's own back button, not a dismiss
          control here - this bar carries only what can be DONE to the order:
          the claim route, and taking the offer back. */}
      {showFooter && (
        <div className="shrink-0 space-y-3 pb-4 pt-3">
          {cancelOrderError && (
            <Notice tone="negative" errorId={cancelOrderErrorId} role="alert" data-testid="swap-cancel-order-error">
              {cancelOrderError}
            </Notice>
          )}
          {/* Not an error and not a button: the wallet owes this account its tip
              back and settlement has started taking it, so the honest thing to
              show is what is happening, with nothing to tap. */}
          {reclaiming && (
            <Notice tone="warning" role="status" data-testid="swap-cancel-order-pending">
              {t('swapCancelOrderPending')}
            </Notice>
          )}
          {/* A warning, not an error: the claim keeps being retried once a day (#313), and Retry runs it now. */}
          {paybackStuck && (
            <Notice tone="warning" role="status" data-testid="swap-payback-stuck">
              {t(PAYBACK_STUCK_REASON_KEYS[paybackStuck.reason])}
            </Notice>
          )}
          {/* The failed claim's own error. The claim row is not in Activity, so this is the only place it shows. */}
          {paybackStuck && (
            <div data-testid="swap-payback-stuck-error">
              {paybackStuck.error && (
                <Notice variant="inline" tone="warning" data-testid="swap-payback-stuck-error-message">
                  {paybackStuck.error}
                </Notice>
              )}
              <ErrorDetails
                details={paybackStuck.rawError}
                report={formatErrorReport({
                  context: 'Swap payout claim',
                  error: paybackStuck.error,
                  rawError: paybackStuck.rawError,
                  rowId: paybackStuck.failedClaimId,
                  noteIds: paybackStuck.noteIds,
                  failedAt: paybackStuck.failedAt
                })}
                className="mt-1 px-1"
              />
            </div>
          )}
          {/* This install does not hold the payout yet: a stored payout note is not verified, or the payouts of a
              restored private order are not found yet. A warning while the automatic retry runs; an error with Retry
              once it stopped. */}
          {paybackVerification && (
            <Notice
              tone={paybackVerification.exhausted ? 'negative' : 'warning'}
              errorId={
                paybackVerification.exhausted ? PAYBACK_RECOVERY_STOPPED_ERROR_IDS[paybackVerification.kind] : null
              }
              role={paybackVerification.exhausted ? 'alert' : 'status'}
              data-testid={PAYBACK_RECOVERY_TEST_IDS[paybackVerification.kind]}
            >
              {t(paybackRecoveryKey(paybackVerification))}
            </Notice>
          )}
          {paybackVerificationRetryError && (
            <Notice
              tone="negative"
              errorId={paybackVerificationRetryErrorId}
              role="alert"
              data-testid="swap-retry-payback-verification-error"
            >
              {paybackVerificationRetryError}
            </Notice>
          )}
          {paybackRetryError && (
            <Notice
              tone="negative"
              errorId={paybackRetryErrorId}
              errorDiagnostics={paybackRetryErrorDiagnostics}
              role="alert"
              data-testid="swap-retry-payback-error"
            >
              {paybackRetryError}
            </Notice>
          )}
          {paybackStuck && onRetryPayback && (
            <Button
              data-testid="swap-retry-payback-button"
              variant={ButtonVariant.Primary}
              title={t('swapRetryPayback')}
              isLoading={isRetryingPayback}
              disabled={isRetryingPayback}
              onClick={onRetryPayback}
              className="max-w-none"
            />
          )}
          {paybackVerification?.exhausted && onRetryPaybackVerification && (
            <Button
              data-testid="swap-retry-payback-verification-button"
              variant={ButtonVariant.Primary}
              title={paybackStuck && onRetryPayback ? t('retry') : t('swapRetryPayback')}
              isLoading={isRetryingPaybackVerification}
              disabled={isRetryingPaybackVerification}
              onClick={onRetryPaybackVerification}
              className="max-w-none"
            />
          )}
          {showClaimRoute && (
            <Button
              variant={ButtonVariant.Primary}
              title={t('swapOpenPendingNotes')}
              onClick={onOpenPendingNotes}
              className="max-w-none"
            />
          )}
          {offerCancelOrder && (
            <Button
              data-testid="swap-cancel-order-button"
              variant={ButtonVariant.Destructive}
              title={t('swapCancelOrder')}
              isLoading={isCancellingOrder}
              disabled={isCancellingOrder}
              onClick={onCancelOrder}
              className="max-w-none"
            />
          )}
        </div>
      )}
    </div>
  );
};
