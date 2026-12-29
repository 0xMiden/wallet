import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import HashChip from 'app/templates/HashChip';
import { BridgeTokenLogo } from 'app/templates/history/BridgeHero';
import { DetailSection } from 'app/templates/history/DetailSection';
import { nearIntentsRecipientHref } from 'app/templates/history/one-click-details';
import { ExternalLinkValue } from 'app/templates/history/TransactionStatus';
import { formatDate } from 'app/templates/history/transactionUtils';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { DetailRow } from 'components/ui/DetailCard';
import { ErrorDetails } from 'components/ui/ErrorDetails';
import { PairAmounts } from 'components/ui/PairAmounts';
import { Status, StatusBadge } from 'components/ui/StatusBadge';
import { IOneClickTrackingData } from 'lib/miden/db/types';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { navigate } from 'lib/woozie';

import { TransactionHeroIcon } from '../components';
import {
  nearIntentsDeliveredText,
  nearIntentsDeliveryFailureKeys,
  nearIntentsDeliveryOutcome,
  nearIntentsDeliveryReason,
  nearIntentsDestinationName,
  nearIntentsMinimumText,
  nearIntentsOutputLogoFaucetId,
  nearIntentsOutputText,
  nearIntentsSentText
} from '../helper';
import { TransactionSuccessLayout, TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';

export interface NearIntentsSendSuccessProps extends TransactionSuccessProps {
  /** The 1Click tracking of the send, narrowed by the dispatcher. */
  tracking: IOneClickTrackingData;
}

/** An explorer link that 1Click gives. Only an https link opens; any other value gives no link. */
const httpsUrl = (url: string): string | undefined => (/^https:\/\/[^\s]+$/.test(url) ? url : undefined);

/** The status row, in the words of the row's Activity badge (`bridgeBadgeStatusOf`). */
const statusOf = (tracking: IOneClickTrackingData): Status => {
  switch (nearIntentsDeliveryOutcome(tracking.phase)) {
    case 'delivered':
      return 'confirmed';
    case 'failed':
      return tracking.phase === 'expired' ? 'expired' : 'failed';
    case 'pending':
      return 'inProgress';
  }
};

/**
 * Receipt of a send through NEAR Intents, shown when the Miden transaction to the deposit address completes, in the
 * layout of the other bridge receipt: the token with the bridge's mark, "You bridged", both sides, the network, then
 * the rows its Activity page also leads with. The funds are then sent; the delivery on the destination chain
 * continues and Activity follows it. What the recipient got and the destination transaction show only when 1Click
 * has reported them; before that the row gives the quote's minimum. A row that 1Click already refunded or failed
 * says so in its hero, with the reason.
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
  // From the row's own quote, never from `assetsMetadata`: the wallet can have no metadata for the faucet yet.
  const sentText = nearIntentsSentText(tracking);
  const minimumText = nearIntentsMinimumText(tracking);
  const outputLogoFaucetId = nearIntentsOutputLogoFaucetId(tracking);
  const outputToken = outputLogoFaucetId === undefined ? undefined : { faucetId: outputLogoFaucetId };
  const networkName = nearIntentsDestinationName(tracking);
  const recipient = tracking.request.recipient;
  const recipientUrl = nearIntentsRecipientHref(tracking);
  const destinationTx = tracking.statusResponse?.swapDetails.destinationChainTxHashes[0];
  const destinationUrl = destinationTx ? httpsUrl(destinationTx.explorerUrl) : undefined;
  const outcome = nearIntentsDeliveryOutcome(tracking.phase);
  // Only once it arrived: an amount reported earlier is not yet what the recipient got.
  const deliveredText = outcome === 'delivered' ? nearIntentsDeliveredText(tracking) : undefined;
  const failure = outcome === 'failed' ? nearIntentsDeliveryFailureKeys(tracking.phase) : undefined;
  const reason = failure ? nearIntentsDeliveryReason(tracking) : undefined;
  const timestamp = transaction?.completedAt ?? transaction?.initiatedAt;

  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent={accentForTransactionType(transaction?.type)}
      hero={failure ? <TransactionHeroIcon state="failed" /> : undefined}
      title={failure ? t(failure.title) : t('youBridged')}
      summary={
        !failure && sentText
          ? {
              visual: <BridgeTokenLogo faucetId={transaction?.faucetId ?? tracking.faucetId} />,
              eyebrow: t('youBridged'),
              amount: <PairAmounts from={sentText} to={nearIntentsOutputText(tracking)} />,
              caption: (
                <p className="text-sm font-medium text-muted">{t('bridgedToNetwork', { network: networkName })}</p>
              )
            }
          : undefined
      }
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
      {reason !== undefined && <ErrorDetails details={reason} className="mt-2 w-full items-center" />}
      <div className="w-full">
        <DetailSection title={t('transferDetails')}>
          <DetailRow label={t('status')}>
            <StatusBadge status={statusOf(tracking)} size="md" live />
          </DetailRow>
          {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
          <DetailRow label={t('destinationNetwork')}>{networkName}</DetailRow>
          <DetailRow label={t('to')}>
            <ExternalLinkValue
              displayValue={<HashChip hash={recipient} trimHash className="ml-2" />}
              onClick={recipientUrl ? () => openExternalUrl({ url: recipientUrl, title: networkName }) : undefined}
              ariaLabel={t('viewOnBlockExplorer')}
            />
          </DetailRow>
          {deliveredText ? (
            <DetailRow label={t('nearIntentsYouReceived')} token={outputToken}>
              {deliveredText}
            </DetailRow>
          ) : (
            minimumText &&
            !failure && (
              <DetailRow label={t('oneClickMinimumReceived')} token={outputToken}>
                {minimumText}
              </DetailRow>
            )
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
            <DetailRow label={t('txIdLabel')}>
              <ExternalLinkValue
                displayValue={<HashChip hash={txHash} trimHash className="ml-2" />}
                href={onViewExplorer ? undefined : getExplorerTxUrl(txHash)}
                onClick={onViewExplorer}
                ariaLabel={t('viewOnMidenscan')}
              />
            </DetailRow>
          )}
          {destinationTx && (
            <DetailRow label={t('nearIntentsDestinationTransaction')}>
              <ExternalLinkValue
                displayValue={<HashChip hash={destinationTx.hash} trimHash className="ml-2" />}
                onClick={
                  destinationUrl ? () => openExternalUrl({ url: destinationUrl, title: networkName }) : undefined
                }
                ariaLabel={t('nearIntentsViewOnExplorer', { network: networkName })}
              />
            </DetailRow>
          )}
        </DetailSection>
        {!failure && (
          <p className="mt-2 flex w-full items-start gap-1.5 pb-4 text-left text-caption text-muted">
            <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
            <span>
              {t(outcome === 'delivered' ? 'nearIntentsSendDeliveredDescription' : 'bridgeTrackedInActivity', {
                network: networkName
              })}
            </span>
          </p>
        )}
      </div>
    </TransactionSuccessLayout>
  );
};
