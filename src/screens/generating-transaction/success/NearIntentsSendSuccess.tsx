import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { bridgeOutStage } from 'app/templates/history/BridgeOutDetails';
import { NearIntentsSendDetails, nearIntentsSendHero } from 'app/templates/history/NearIntentsSendDetails';
import { bridgeOutBadgeStatusOf } from 'app/templates/history/transactionUtils';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { PairAmounts } from 'components/ui/PairAmounts';
import { StatusBadge } from 'components/ui/StatusBadge';
import { IOneClickTrackingData, ITransactionStatus } from 'lib/miden/db/types';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { navigate } from 'lib/woozie';

import { nearIntentsDeliveryFailureKeys, nearIntentsDeliveryOutcome, nearIntentsDestinationName } from '../helper';
import { ReceiptNote } from './ReceiptNote';
import { TransactionSuccessLayout, TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';

export interface NearIntentsSendSuccessProps extends TransactionSuccessProps {
  /** The 1Click tracking of the send, narrowed by the dispatcher. */
  tracking: IOneClickTrackingData;
}

/**
 * Receipt of a send through NEAR Intents, shown when the Miden transaction to the deposit address completes, in the
 * hero and rows of its Activity page. The delivery on the destination chain continues and Activity follows it, so it
 * says "Bridging" until 1Click has delivered. A row that 1Click already refunded or failed says so, with the reason.
 */
export const NearIntentsSendSuccess: FC<NearIntentsSendSuccessProps> = ({
  transaction,
  txHash,
  onDoneClick,
  onViewExplorer,
  tracking
}) => {
  const { t } = useTranslation();
  const feeText = useReceiptFeeText(transaction);
  const nativeFaucetId = useMidenFaucetId();
  const status = bridgeOutBadgeStatusOf({
    status: ITransactionStatus.Completed,
    bridgeProvider: 'near-intents',
    oneClickTracking: tracking
  });
  const hero = nearIntentsSendHero(t, tracking, status);
  const failure =
    nearIntentsDeliveryOutcome(tracking.phase) === 'failed'
      ? nearIntentsDeliveryFailureKeys(tracking.phase)
      : undefined;

  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent={accentForTransactionType(transaction?.type)}
      title={hero.eyebrow}
      summary={{ ...hero, amount: <PairAmounts from={hero.amount} /> }}
      footerDescription={failure ? t(failure.description) : undefined}
      primaryAction={{ label: t('done'), onClick: onDoneClick, variant: ButtonVariant.Primary }}
      // The row's own page: Activity follows the delivery (the app-root `BridgeIntentWatcher` keeps it current).
      secondaryAction={{
        label: t('viewInActivities'),
        onClick: () => navigate(transaction ? `/history-details/${transaction.id}` : '/history'),
        variant: ButtonVariant.Secondary
      }}
      onClose={onDoneClick}
    >
      <div className="w-full">
        <NearIntentsSendDetails
          tracking={tracking}
          status={<StatusBadge status={status} size="md" live />}
          timestamp={transaction?.completedAt ?? transaction?.initiatedAt}
          fee={feeText}
          feeFaucetId={transaction?.feeFaucetId ?? nativeFaucetId ?? undefined}
          transaction={
            txHash
              ? {
                  hash: txHash,
                  href: getExplorerTxUrl(txHash),
                  onOpen: onViewExplorer,
                  label: t('viewOnMidenscan')
                }
              : undefined
          }
        />
        {bridgeOutStage(status) === 'moving' && (
          <ReceiptNote>{t('bridgeTrackedInActivity', { network: nearIntentsDestinationName(tracking) })}</ReceiptNote>
        )}
      </div>
    </TransactionSuccessLayout>
  );
};
