import React, { FC, useEffect, useRef } from 'react';

import { format } from 'date-fns';
import { useTranslation } from 'react-i18next';

import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import { swapSettlementOf } from 'app/templates/history/transactionUtils';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { DetailRow } from 'components/ui/DetailCard';
import { TokenAmount } from 'components/ui/TokenAmount';
import { getDateFnsLocale } from 'lib/i18n';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { navigate } from 'lib/woozie';
import { truncateHash } from 'utils/string';

import { TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';
import { SwapPairHero, useSwapSides } from '../../swap-flow/SwapPairHero';

/** A receipt value led by its token's small logo, as the review's amounts are. */
const TokenValue: FC<{ faucetId: string | undefined; children: React.ReactNode }> = ({ faucetId, children }) => (
  <span className="inline-flex items-center gap-1.5">
    <TokenLogo faucetId={faucetId} size="sm" className="size-5!" />
    {children}
  </span>
);

/**
 * A swap order receipt. The live row can settle or be reclaimed while this screen is open.
 */
export const SwapSuccess: FC<TransactionSuccessProps> = ({ transaction, txHash, onDoneClick, onViewExplorer }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const feeText = useReceiptFeeText(transaction);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useHideNavbarWhileOpen();
  // The heading takes focus, so the receipt is announced as it replaces the progress page.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const { nativeFaucetId, offered, offeredLabel, offeredAmount, offeredText, requestedFaucetId, requestedText } =
    useSwapSides(transaction);

  const settlement = transaction && swapSettlementOf(transaction);
  const pending = settlement === 'pending';
  const status = pending
    ? 'swapStatusFilling'
    : (settlement ??
      (transaction?.type === 'swap' && transaction.extraInputs?.settledAt != null ? 'confirmed' : 'created'));

  const placedAt =
    transaction?.initiatedAt !== undefined
      ? format(transaction.initiatedAt * 1000, 'MMM d, yyyy, h:mm a', { locale: getDateFnsLocale() })
      : undefined;

  return (
    <div className="face-heading flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg text-ink">
      <FlowLayout
        title={t('success')}
        hideHeader
        onClose={onDoneClick}
        commandFooter={command}
        footer={
          <div className="flex w-full flex-col items-center gap-3">
            <Button
              type="button"
              variant={ButtonVariant.Primary}
              accent={accentForTransactionType(transaction?.type)}
              title={t('done')}
              onClick={onDoneClick}
              className="w-full max-w-none"
            />
            <Button
              type="button"
              variant={ButtonVariant.Secondary}
              title={t('viewInActivities')}
              onClick={() => navigate(transaction ? `/history-details/${transaction.id}` : '/history')}
              className="w-full max-w-none"
            />
          </div>
        }
      >
        <section className="flex w-full flex-col items-center pt-10 text-center">
          {/* Drawn where the Generating page drew it, so the pair holds still as the receipt takes over. */}
          <SwapPairHero offerFaucetId={transaction?.faucetId} requestFaucetId={requestedFaucetId} badge="success" />
          <div className="tx-stage-rise flex w-full flex-col items-center">
            <h2 ref={titleRef} tabIndex={-1} className="mt-4 text-hero-name text-muted outline-none">
              {t('swapOrderCreatedHeadline')}
            </h2>
            {offeredAmount !== undefined && offered.decimals !== undefined ? (
              <p className="mt-1 text-hero-value text-ink">
                <TokenAmount amount={offeredAmount} decimals={offered.decimals} symbol={offeredLabel} rounding="up" />
              </p>
            ) : (
              <p className="mt-1 text-hero-value text-ink">{offeredLabel}</p>
            )}
            {requestedText && (
              <p className="mt-1 text-body-sm font-bold text-muted">{t('swapForAbout', { amount: requestedText })}</p>
            )}
          </div>
        </section>

        <div className="mt-5 h-1 w-full rounded-full bg-fill" aria-hidden="true" />

        {/* Extra-bold labels and black values, so the receipt reads as a list of facts. */}
        <div className="tx-stage-list mt-1 flex w-full flex-col divide-y divide-hairline [&_[data-slot=label]]:font-extrabold [&_.text-value]:font-black">
          <DetailRow label={t('status')} className="px-0 py-3.5" data-testid="swap-success-status">
            {pending || settlement === 'reclaiming' ? (
              <span className="inline-flex items-center gap-1.5 text-pending-ink">
                <span className="size-2 rounded-full bg-status-pending" aria-hidden="true" />
                {t(status)}
              </span>
            ) : (
              t(status)
            )}
          </DetailRow>
          {placedAt && (
            <DetailRow label={t('date')} className="px-0 py-3.5">
              {placedAt}
            </DetailRow>
          )}
          {offeredText && (
            <DetailRow label={t('swapPaying')} className="px-0 py-3.5">
              <TokenValue faucetId={transaction?.faucetId}>{offeredText}</TokenValue>
            </DetailRow>
          )}
          {requestedText && (
            <DetailRow label={t('swapReceivingEstimate')} className="px-0 py-3.5">
              <TokenValue faucetId={requestedFaucetId}>{requestedText}</TokenValue>
            </DetailRow>
          )}
          {feeText && (
            <DetailRow label={t('networkFee')} className="px-0 py-3.5">
              <TokenValue faucetId={transaction?.feeFaucetId ?? nativeFaucetId ?? undefined}>{feeText}</TokenValue>
            </DetailRow>
          )}
          {txHash && (
            <DetailRow
              label={t('sourceTx', { defaultValue: 'Transaction ID' })}
              className="px-0 py-3.5"
              onClick={onViewExplorer}
              data-testid="swap-success-transaction-id"
            >
              <span className="tabular-nums">{truncateHash(txHash, 6, 4)}</span>
            </DetailRow>
          )}
        </div>

        {pending && offeredText && (
          <p className="mt-2 flex w-full items-start gap-1.5 pb-4 text-left text-caption text-muted">
            <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
            <span>
              {t('swapOrderReservedNote', { amount: offeredText })} {t('swapFillsInAbout')}
            </span>
          </p>
        )}
      </FlowLayout>
    </div>
  );
};
