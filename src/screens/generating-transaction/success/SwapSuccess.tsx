import React, { FC, useEffect, useRef } from 'react';

import { format } from 'date-fns';
import { useTranslation } from 'react-i18next';

import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import { AmountProgress } from 'app/templates/history/AmountProgress';
import { DetailSection } from 'app/templates/history/DetailSection';
import { SwapNoteRow } from 'app/templates/history/SwapDetail';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { SwapOrderTypeTag, swapOrderTypeOf } from 'components/SwapOrderTypeTag';
import { DetailRow } from 'components/ui/DetailCard';
import { StatusBadge } from 'components/ui/StatusBadge';
import { TokenAmount } from 'components/ui/TokenAmount';
import { getDateFnsLocale } from 'lib/i18n';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { navigate } from 'lib/woozie';
import { truncateHash } from 'utils/string';

import { TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';
import { SwapPairHero, useSwapSides } from '../../swap-flow/SwapPairHero';

/**
 * A swap's receipt: the pair as the hero, what was offered and roughly what comes back, then a
 * receipt of the order. A swap here is an order that fills after this screen, so its status is
 * "Filling", the amount received is an estimate, and the offered funds stay reserved until it fills.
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

  const {
    offered,
    offeredLabel,
    offeredAmount,
    offeredText,
    offeredReturnText,
    nativeFaucetId,
    requestedFaucetId,
    requestedText,
    requestedTotalText,
    requestedLabel
  } = useSwapSides(transaction);

  const placedAt =
    transaction?.initiatedAt !== undefined
      ? format(transaction.initiatedAt * 1000, 'MMM d, yyyy, h:mm a', { locale: getDateFnsLocale() })
      : undefined;

  return (
    <div className="face-heading flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg text-ink">
      <FlowLayout
        title={t('success')}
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
        <section className="flex w-full flex-col items-center pt-6 text-center">
          {/* Drawn where the Generating page drew it, so the pair holds still as the receipt takes over. */}
          {/* In a 72px band, the height of the send and receive receipts' single token, so the pair sits on the same
              line and the heading below starts where theirs does. */}
          <div className="flex h-18 items-center">
            <SwapPairHero offerFaucetId={transaction?.faucetId} requestFaucetId={requestedFaucetId} badge="success" />
          </div>
          <div className="tx-stage-rise flex w-full flex-col items-center">
            <h2
              ref={titleRef}
              tabIndex={-1}
              className="mt-2 text-center font-heading text-[20px] font-extrabold leading-tight text-muted outline-none"
            >
              {t('swapOrderCreatedHeadline')}
            </h2>
            {offeredAmount !== undefined && offered.decimals !== undefined ? (
              <p className="text-hero-value leading-tight text-ink">
                <TokenAmount amount={offeredAmount} decimals={offered.decimals} symbol={offeredLabel} rounding="up" />
              </p>
            ) : (
              <p className="text-hero-value leading-tight text-ink">{offeredLabel}</p>
            )}
            {requestedText && (
              <p className="mt-1 text-body-sm font-bold text-muted">{t('swapForAbout', { amount: requestedText })}</p>
            )}
          </div>
        </section>

        {/* The order's fill bar, as its Activity page draws it: nothing has filled yet when this receipt shows. */}
        {requestedTotalText !== undefined && (
          <AmountProgress
            className="mt-5 w-full"
            percentage={0}
            aboveZero={false}
            label={t('swapAmountProgress', {
              filled: '0',
              total: requestedTotalText,
              symbol: requestedLabel ? ` ${requestedLabel}` : ''
            })}
            percentageText={t('swapProgressPercent', { percentage: '0' })}
            labelId="swap-success-progress-label"
            fillClassName="bg-tx-swap"
            fillTestId="swap-success-progress-fill"
            labelTestId="swap-success-amount-filled"
          />
        )}

        {/* The order's Swap activity, as its Activity page lists it: one open fill while the DEX matches it. */}
        <section className="mt-6 w-full" aria-labelledby="swap-success-activity-label">
          <div
            id="swap-success-activity-label"
            className="inline-flex rounded-full bg-fill px-2.5 py-1 font-heading text-sm font-bold leading-4 text-muted"
          >
            {t('swapActivityTitle')}
          </div>
          <div className="mt-2 border-y border-rule-default">
            <SwapNoteRow kind="pending" />
          </div>
        </section>

        <div className="mt-5 h-1 w-full rounded-full bg-fill" aria-hidden="true" />

        <div className="w-full">
          <DetailSection title={t('transferDetails')}>
            <DetailRow label={t('status')} data-testid="swap-success-status">
              {/* A pill like the send and receive receipts' Status, in the order's own state. */}
              <StatusBadge status="open" size="md" live />
            </DetailRow>
            {placedAt && <DetailRow label={t('date')}>{placedAt}</DetailRow>}
            {transaction && (
              <DetailRow label={t('swapOrderType')} data-testid="swap-success-order-type">
                <SwapOrderTypeTag orderType={swapOrderTypeOf(transaction)} />
              </DetailRow>
            )}
            {/* Every token amount carries its token's logo. */}
            {offeredText && (
              <DetailRow label={t('swapPaying')} token={{ faucetId: transaction?.faucetId }}>
                {offeredText}
              </DetailRow>
            )}
            {requestedText && (
              <DetailRow label={t('swapReceivingEstimate')} token={{ faucetId: requestedFaucetId }}>
                {requestedText}
              </DetailRow>
            )}
            {feeText && (
              <DetailRow
                label={t('networkFee')}
                token={{ faucetId: transaction?.feeFaucetId ?? nativeFaucetId ?? undefined }}
              >
                {feeText}
              </DetailRow>
            )}
            {txHash && (
              <DetailRow
                label={t('sourceTx', { defaultValue: 'Transaction ID' })}
                data-testid="swap-success-transaction-id"
              >
                {/* Still opens the explorer when available, without the row's chevron. */}
                {onViewExplorer ? (
                  <button
                    type="button"
                    onClick={onViewExplorer}
                    aria-label={t('viewOnMidenscan')}
                    className="bg-transparent p-0 tabular-nums"
                  >
                    {truncateHash(txHash, 6, 4)}
                  </button>
                ) : (
                  <span className="tabular-nums">{truncateHash(txHash, 6, 4)}</span>
                )}
              </DetailRow>
            )}
          </DetailSection>
        </div>

        {offeredReturnText && (
          <p className="mt-2 flex w-full items-start gap-1.5 pb-4 text-left text-caption text-muted">
            <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
            <span>
              {t('swapOrderReservedNote', { amount: offeredReturnText })} {t('swapFillsInAbout')}
            </span>
          </p>
        )}
      </FlowLayout>
    </div>
  );
};
