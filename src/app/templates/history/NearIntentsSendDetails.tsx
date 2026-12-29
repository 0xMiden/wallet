import React, { FC, ReactNode, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { TokenValue } from 'components/TokenValue';
import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { IOneClickTrackingData } from 'lib/miden/db/types';
import { getExplorerAccountUrl, getExplorerTxUrl } from 'lib/miden-chain/constants';
import { nearIntentsDepositHasKnownPayment } from 'lib/one-click/expiry';
import {
  nearIntentsDeliveredText,
  nearIntentsDeliveryOutcome,
  nearIntentsDeliveryReason,
  nearIntentsMinimumText,
  nearIntentsOutputLogoFaucetId
} from 'screens/generating-transaction/helper';

import HashChip from '../HashChip';
import { DetailSection } from './DetailSection';
import { IHistoryEntry } from './IHistoryEntry';
import {
  formatOneClickBaseUnit,
  nearIntentsRecipientHref,
  nearIntentsSendStatus,
  oneClickDestinationTxHref,
  oneClickNetworkLabel,
  oneClickOriginTxHref,
  oneClickProviderStatus
} from './one-click-details';
import { ExternalLinkValue } from './TransactionStatus';
import { formatDate } from './transactionUtils';

/** A trimmed, copyable hash with its explorer link, or the hash alone when no explorer is known for it. */
export const HashValue: FC<{ hash: string; href?: string }> = ({ hash, href }) =>
  href ? (
    <ExternalLinkValue displayValue={<HashChip hash={hash} trimHash className="ml-2" />} href={href} />
  ) : (
    <HashChip hash={hash} trimHash className="ml-2" />
  );

interface NearIntentsSendDetailsProps {
  entry: IHistoryEntry;
  tracking: IOneClickTrackingData;
  /** The status as the first row, when the hero over the rows does not show it. */
  status?: ReactNode;
  /** The faucet the network fee was paid in. */
  feeFaucetId: string | undefined;
  /** The sending account, as the page names it. */
  from?: ReactNode;
  /** More rows for the folded part: the notes of the Miden transaction. */
  children?: ReactNode;
}

/**
 * The rows of a send through NEAR Intents on its Activity page: the ones its success receipt shows, in the same
 * order, and the rest (the route, the provider's own reports, the accounts and notes behind it) folded under More
 * details. A send that did not arrive keeps its refund and its reason in view.
 */
export const NearIntentsSendDetails: FC<NearIntentsSendDetailsProps> = ({
  entry,
  tracking,
  status,
  feeFaucetId,
  from,
  children
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { originAsset, destinationAsset, request, quote, statusResponse } = tracking;
  const swap = statusResponse?.swapDetails;
  const outcome = nearIntentsDeliveryOutcome(tracking.phase);
  const failed = outcome === 'failed';
  const reason = nearIntentsDeliveryReason(tracking);
  // Only once it arrived: an amount reported earlier is not yet what the recipient got.
  const deliveredText = outcome === 'delivered' ? nearIntentsDeliveredText(tracking) : undefined;
  const minimumText = nearIntentsMinimumText(tracking);
  const outputLogoFaucetId = nearIntentsOutputLogoFaucetId(tracking);

  /** An amount of the token the send took from Miden. */
  const originAmount = (value: string | undefined) => {
    const text = formatOneClickBaseUnit(value, originAsset.decimals);
    return text === undefined ? undefined : (
      <TokenValue faucetId={tracking.faucetId}>{`${text} ${originAsset.symbol}`}</TokenValue>
    );
  };
  /** An amount of the token that arrives. */
  const outputAmount = (text: string) =>
    outputLogoFaucetId === undefined ? text : <TokenValue faucetId={outputLogoFaucetId}>{text}</TokenValue>;

  const refund = originAmount(swap?.refundedAmount);
  const refundRow = refund && <DetailRow label={t('oneClickRefundAmount')}>{refund}</DetailRow>;
  const sent = originAmount(quote.quote.amountIn);
  const deposited = originAmount(swap?.depositedAmount);
  const showsDepositAddress = !nearIntentsDepositHasKnownPayment(tracking);

  return (
    <div className="mb-4" data-testid="one-click-history-details">
      <DetailSection title={t('transferDetails')}>
        {status && <DetailRow label={t('status')}>{status}</DetailRow>}
        <DetailRow label={t('date')}>{formatDate(entry.timestamp)}</DetailRow>
        <DetailRow label={t('oneClickDestinationNetwork')}>
          {oneClickNetworkLabel(t, destinationAsset.blockchain, tracking)}
        </DetailRow>
        <DetailRow label={t('to')}>
          <span className="flex min-w-0" data-testid="near-intents-send-recipient">
            <HashValue hash={request.recipient} href={nearIntentsRecipientHref(tracking)} />
          </span>
        </DetailRow>
        {deliveredText ? (
          <DetailRow label={t('nearIntentsYouReceived')}>{outputAmount(deliveredText)}</DetailRow>
        ) : (
          minimumText &&
          !failed && <DetailRow label={t('oneClickMinimumReceived')}>{outputAmount(minimumText)}</DetailRow>
        )}
        {failed && refundRow}
        {reason !== undefined && (
          <DetailRow label={t('oneClickFailureReason')}>
            {/* An expired send got no deposit, so nothing failed: muted, not the red of a failure. */}
            <span
              className={
                tracking.phase === 'expired'
                  ? 'wrap-break-word text-muted select-text'
                  : 'wrap-break-word text-negative-ink select-text'
              }
            >
              {reason}
            </span>
          </DetailRow>
        )}
        {entry.fee && (
          <DetailRow label={t('networkFee')}>
            <TokenValue faucetId={feeFaucetId}>{entry.fee}</TokenValue>
          </DetailRow>
        )}
        {entry.externalTxId && (
          <DetailRow label={t('txIdLabel')} data-testid="history-detail-tx-id">
            <HashValue hash={entry.externalTxId} href={getExplorerTxUrl(entry.externalTxId)} />
          </DetailRow>
        )}
        {(swap?.destinationChainTxHashes ?? []).map(({ hash, explorerUrl }) => (
          <DetailRow key={`destination-${hash}`} label={t('nearIntentsDestinationTransaction')}>
            <HashValue hash={hash} href={oneClickDestinationTxHref(destinationAsset.blockchain, hash, explorerUrl)} />
          </DetailRow>
        ))}

        <DetailDisclosure
          title={t('moreDetails')}
          summaryPlacement="end"
          open={open}
          onOpenChange={setOpen}
          data-testid="history-more-details"
        >
          <DetailRow label={t('route')}>{t('bridgeRouteNearIntents')}</DetailRow>
          {from && <DetailRow label={t('from')}>{from}</DetailRow>}
          <DetailRow label={t('oneClickProviderStatus')}>
            {oneClickProviderStatus(t, tracking.providerStatus)}
          </DetailRow>
          {/* What 1Click reports now, kept current by the app-root watcher. */}
          <DetailRow label={t('nearIntentsSendDeliveryStatus')}>
            <span data-testid="near-intents-send-status">{nearIntentsSendStatus(t, tracking.phase)}</span>
          </DetailRow>
          <DetailRow label={t('oneClickOriginNetwork')}>
            {oneClickNetworkLabel(t, originAsset.blockchain, tracking)}
          </DetailRow>
          <DetailRow label={t('oneClickNetwork')}>{tracking.network}</DetailRow>
          {sent && <DetailRow label={t('oneClickAmount')}>{sent}</DetailRow>}
          {(deliveredText || failed) && minimumText && (
            <DetailRow label={t('oneClickMinimumReceived')}>{outputAmount(minimumText)}</DetailRow>
          )}
          {deposited && <DetailRow label={t('oneClickDepositAmount')}>{deposited}</DetailRow>}
          {!failed && refundRow}
          {showsDepositAddress && tracking.depositAddress && (
            <DetailRow label={t('oneClickDepositAddress')}>
              <HashValue hash={tracking.depositAddress} />
            </DetailRow>
          )}
          {showsDepositAddress && tracking.depositMemo && (
            <DetailRow label={t('oneClickDepositMemo')}>
              <span className="break-all select-text">{tracking.depositMemo}</span>
            </DetailRow>
          )}
          {entry.faucetId && (
            <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
              <HashValue hash={entry.faucetId} href={getExplorerAccountUrl(entry.faucetId)} />
            </DetailRow>
          )}
          {(swap?.originChainTxHashes ?? []).map(({ hash, explorerUrl }) => (
            <DetailRow key={`origin-${hash}`} label={t('oneClickOriginTransaction')}>
              <HashValue hash={hash} href={oneClickOriginTxHref(originAsset.blockchain, hash, explorerUrl)} />
            </DetailRow>
          ))}
          {children}
        </DetailDisclosure>
      </DetailSection>
    </div>
  );
};
