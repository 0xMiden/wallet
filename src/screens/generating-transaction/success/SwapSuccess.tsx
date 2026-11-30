import React, { FC, useEffect, useRef } from 'react';

import { format } from 'date-fns';
import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { DetailRow } from 'components/ui/DetailCard';
import { TokenAmount } from 'components/ui/TokenAmount';
import { getDateFnsLocale } from 'lib/i18n';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { truncateHash } from 'utils/string';

import { resolveSwapAsset } from '../TransactionSummaryBadge';
import { TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';

/** The received token's logo with the success check on its corner: the pair is the hero. */
const CheckedLogo: FC<{ faucetId: string | undefined }> = ({ faucetId }) => (
  <span className="relative">
    <TokenLogo faucetId={faucetId} size="xl" className="size-14!" />
    <span className="absolute -right-1 -bottom-1 flex size-6 items-center justify-center rounded-full bg-status-positive ring-[3px] ring-page">
      <svg width="12" height="12" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <path
          d="M2.25 5.1L4.1 6.9L7.75 3.1"
          stroke="white"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  </span>
);

/**
 * A swap's receipt: the pair as the hero, what was offered and roughly what comes back, then a
 * receipt of the order. A swap here is an order that fills after this screen, so its status is
 * "Filling", the amount received is an estimate, and the offered funds stay reserved until it fills.
 */
export const SwapSuccess: FC<TransactionSuccessProps> = ({ transaction, txHash, onDoneClick, onViewExplorer }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const feeText = useReceiptFeeText(transaction);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useHideNavbarWhileOpen();
  // The heading takes focus, so the receipt is announced as it replaces the progress page.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const offered = resolveSwapAsset(transaction?.faucetId, assetsMetadata, nativeFaucetId);
  const offeredLabel = midenTokenLabel(bridgeConfig, transaction?.faucetId, offered.symbol);
  const requestedFaucetId = transaction?.extraInputs?.requestedFaucetId;
  const requested = resolveSwapAsset(requestedFaucetId, assetsMetadata, nativeFaucetId);
  const requestedLabel = midenTokenLabel(bridgeConfig, requestedFaucetId, requested.symbol);
  const offeredAmount = offered.scaleIsKnown ? transaction?.amount : undefined;
  const requestedAmount = requested.scaleIsKnown ? transaction?.extraInputs?.requestedAmount : undefined;

  // Payments round up and receipts down (CLAUDE.md, "Amount displays").
  const offeredText =
    offeredAmount !== undefined && offered.decimals !== undefined
      ? `${formatAmountDisplay(offeredAmount, { decimals: offered.decimals, rounding: 'up' })} ${offeredLabel}`
      : undefined;
  const requestedText =
    requestedAmount !== undefined && requested.decimals !== undefined
      ? `${formatAmountDisplay(requestedAmount, { decimals: requested.decimals, rounding: 'down' })} ${requestedLabel}`
      : undefined;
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
        <section className="tx-stage-rise flex w-full flex-col items-center pt-10 text-center">
          <div className="flex items-center justify-center gap-2.5" aria-hidden="true">
            <TokenLogo faucetId={transaction?.faucetId} size="xl" className="size-14!" />
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" className="text-muted">
              <path
                d="M5 12h13M13.5 7l5 5-5 5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <CheckedLogo faucetId={requestedFaucetId} />
          </div>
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
        </section>

        <div className="mt-5 h-1 w-full rounded-full bg-fill" aria-hidden="true" />

        {/* Extra-bold labels and black values, so the receipt reads as a list of facts. */}
        <div className="tx-stage-list mt-1 flex w-full flex-col divide-y divide-hairline [&_[data-slot=label]]:font-extrabold [&_.text-value]:font-black">
          <DetailRow label={t('status')} className="px-0 py-3.5" data-testid="swap-success-status">
            <span className="inline-flex items-center gap-1.5 text-pending-ink">
              <span className="size-2 rounded-full bg-status-pending" aria-hidden="true" />
              {t('swapStatusFilling')}
            </span>
          </DetailRow>
          {placedAt && (
            <DetailRow label={t('date')} className="px-0 py-3.5">
              {placedAt}
            </DetailRow>
          )}
          {offeredText && (
            <DetailRow label={t('swapPaying')} className="px-0 py-3.5">
              {offeredText}
            </DetailRow>
          )}
          {requestedText && (
            <DetailRow label={t('swapReceivingEstimate')} className="px-0 py-3.5">
              {requestedText}
            </DetailRow>
          )}
          {feeText && (
            <DetailRow label={t('networkFee')} className="px-0 py-3.5">
              {feeText}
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

        {offeredText && (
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
