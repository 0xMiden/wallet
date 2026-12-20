import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { ButtonVariant } from 'components/Button';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import type { IMarketDepositExtraInputs } from 'lib/miden/db/types';
import { navigate } from 'lib/woozie';
import { truncateAddress, truncateHash } from 'utils/string';

import { formatMarketDepositUsdcx } from '../helper';
import {
  ReceiptRow,
  ReceiptRows,
  SuccessSummaryPill,
  TransactionSuccessLayout,
  TransactionSuccessProps,
  useReceiptFeeText
} from './TransactionSuccessLayout';

export interface MarketDepositSuccessProps extends TransactionSuccessProps {
  marketDeposit: IMarketDepositExtraInputs;
}

/**
 * Confirmation receipt shown once a Perps or Predictions deposit has completed on Miden,
 * settled through NEAR Intents or Circle USDCx CCTP, and credited on Hyperliquid.
 */
export const MarketDepositSuccess: FC<MarketDepositSuccessProps> = ({
  transaction,
  txHash,
  onDoneClick,
  onViewExplorer,
  marketDeposit,
  marketDepositTransfer
}) => {
  const { t } = useTranslation();
  const feeText = useReceiptFeeText(transaction);
  const venueLabel =
    marketDeposit.venue === 'predictions'
      ? t('predictions', { defaultValue: 'Predictions' })
      : t('perps', { defaultValue: 'Perps' });
  const arrowFill = marketDeposit.venue === 'predictions' ? 'var(--accent-predictions)' : 'var(--accent-perps)';
  const creditedUsd = marketDepositTransfer?.expectedNetUsd ?? marketDeposit.expectedNetUsd;

  const rows = useMemo(() => {
    const list: ReceiptRow[] = [
      {
        label: t('marketDepositDestinationLabel', { defaultValue: 'Destination' }),
        value: `${venueLabel} (${truncateAddress(marketDeposit.burnerAddress, false, 6, 4)})`
      },
      {
        label: t('transactionRoute', { defaultValue: 'Route' }),
        value: marketDeposit.rail === 'near-intents' ? t('bridgeRouteNearIntents') : t('usdcxRouteLabel')
      },
      {
        label: t('marketDepositDepositedLabel', { defaultValue: 'Deposited' }),
        value: formatUsdDisplay(marketDeposit.amountUsd)
      }
    ];
    if (creditedUsd) {
      list.push({
        label: t('marketDepositEstimatedCreditLabel', { defaultValue: 'Credited to Hyperliquid' }),
        value: formatUsdDisplay(creditedUsd)
      });
    }
    if (feeText) {
      list.push({ label: t('networkFee'), value: feeText });
    }
    if (txHash) {
      list.push({
        label: t('sourceTx', { defaultValue: 'Transaction ID' }),
        value: truncateHash(txHash, 6, 4),
        onClick: onViewExplorer,
        actionLabel: t('viewOnMidenscan')
      });
    }
    return list;
  }, [
    creditedUsd,
    feeText,
    marketDeposit.amountUsd,
    marketDeposit.burnerAddress,
    marketDeposit.rail,
    onViewExplorer,
    t,
    txHash,
    venueLabel
  ]);

  return (
    <TransactionSuccessLayout
      testId="market-deposit-success"
      headerTitle=""
      accent={marketDeposit.venue}
      title={t('marketDepositSuccessTitle', { defaultValue: 'Deposit Complete!' })}
      footerDescription={t('marketDepositAvailableDescription', {
        defaultValue: 'Your funds are now available on Hyperliquid.'
      })}
      primaryAction={{
        label: t('done'),
        onClick: onDoneClick,
        variant: ButtonVariant.Primary,
        testId: 'market-deposit-done'
      }}
      secondaryAction={{
        label: t('viewInActivities'),
        onClick: () => navigate(marketDeposit.venue === 'predictions' ? '/predictions/history' : '/perps/history'),
        variant: ButtonVariant.Secondary
      }}
      onClose={onDoneClick}
    >
      <SuccessSummaryPill
        lhs={formatMarketDepositUsdcx(marketDeposit.amountUsd)}
        rhs={<span className="min-w-0 truncate">{venueLabel}</span>}
        fillForArrow={arrowFill}
      />
      <ReceiptRows rows={rows} className="mt-6" />
    </TransactionSuccessLayout>
  );
};
