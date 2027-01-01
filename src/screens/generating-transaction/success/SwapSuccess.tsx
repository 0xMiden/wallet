import React, { FC, useEffect, useRef } from 'react';

import { useTranslation } from 'react-i18next';

import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import HashChip from 'app/templates/HashChip';
import { AmountProgress } from 'app/templates/history/AmountProgress';
import { DetailSection } from 'app/templates/history/DetailSection';
import { SwapNoteRow } from 'app/templates/history/SwapDetail';
import { SwapActivitySection, SwapHero } from 'app/templates/history/SwapHero';
import { ExternalLinkValue } from 'app/templates/history/TransactionStatus';
import { formatDate } from 'app/templates/history/transactionUtils';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { SwapOrderTypeTag, swapOrderTypeOf } from 'components/SwapOrderTypeTag';
import { DetailRow } from 'components/ui/DetailCard';
import { HeaderRule } from 'components/ui/HeaderRule';
import { StatusBadge } from 'components/ui/StatusBadge';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { navigate } from 'lib/woozie';

import { TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';
import { useSwapSides } from '../../swap-flow/SwapPairHero';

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
    offeredLabel,
    offeredText,
    offeredReturnText,
    nativeFaucetId,
    requestedFaucetId,
    requestedText,
    requestedTotalText,
    requestedLabel
  } = useSwapSides(transaction);

  const placedAt = transaction?.initiatedAt !== undefined ? formatDate(transaction.initiatedAt) : undefined;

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
        {/* Drawn where the Generating page drew the pair, so it holds still as the receipt takes over. */}
        <SwapHero
          offerFaucetId={transaction?.faucetId}
          requestFaucetId={requestedFaucetId}
          badge="success"
          eyebrow={t('swapOrderCreatedHeadline')}
          paid={offeredText ?? offeredLabel}
          received={requestedText}
          caption={requestedText && t('swapEstimatedUntilFilled')}
          headingRef={titleRef}
          textClassName="tx-stage-rise"
        />

        <HeaderRule className="mt-5 w-full" />

        {/* The order's fill bar, as its Activity page draws it: nothing has filled yet when this receipt shows. */}
        {requestedTotalText !== undefined && (
          <>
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
            <HeaderRule className="mt-5 w-full" />
          </>
        )}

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
                <ExternalLinkValue
                  displayValue={<HashChip hash={txHash} trimHash className="ml-2" />}
                  href={onViewExplorer ? undefined : getExplorerTxUrl(txHash)}
                  onClick={onViewExplorer}
                  ariaLabel={t('viewOnMidenscan')}
                />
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

        {/* The order's fills, as its Activity page lists them: one open fill while the DEX matches it. */}
        <SwapActivitySection labelId="swap-success-activity-label">
          <SwapNoteRow kind="pending" />
        </SwapActivitySection>
      </FlowLayout>
    </div>
  );
};
