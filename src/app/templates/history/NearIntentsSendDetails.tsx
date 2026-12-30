import React, { FC, ReactNode } from 'react';

import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { DetailRow } from 'components/ui/DetailCard';
import type { Status } from 'components/ui/StatusBadge';
import { IOneClickTrackingData } from 'lib/miden/db/types';
import { getExplorerAccountUrl } from 'lib/miden-chain/constants';
import { isNearIntentsDepositWaitingPhase } from 'lib/one-click/expiry';
import { depositExactText } from 'screens/deposit-flow/parts';
import {
  nearIntentsDeliveredText,
  nearIntentsDeliveryFailureKeys,
  nearIntentsDeliveryOutcome,
  nearIntentsDeliveryReason,
  nearIntentsMinimumText,
  nearIntentsOutputLogoFaucetId,
  nearIntentsQuotedText
} from 'screens/generating-transaction/helper';
import { nearIntentsSentValue, quoteAmountValue } from 'screens/near-intents-flow/deposit-display';

import { BridgeOutDetails, bridgeOutHero, bridgeRoute, type BridgeOutTransaction } from './BridgeOutDetails';
import type { DepositHero } from './DepositHero';
import { HashValue } from './HashValue';
import {
  formatOneClickBaseUnit,
  nearIntentsRecipientHref,
  nearIntentsSendStatus,
  oneClickDestinationTxHref,
  oneClickNetworkLabel,
  oneClickOriginTxHref,
  oneClickProviderStatus
} from './one-click-details';

/**
 * The hero of a send through NEAR Intents, on its success page and its Activity page, from the row's own quote: the
 * wallet can have no metadata for the faucet yet. One that 1Click refunded or could not deliver says so, with its
 * reason under what was sent.
 */
export const nearIntentsSendHero = (t: TFunction, tracking: IOneClickTrackingData, status: Status): DepositHero => {
  const { originAsset, destinationAsset, quote, phase, statusResponse } = tracking;
  const undelivered = nearIntentsDeliveryOutcome(phase) === 'failed';
  return bridgeOutHero(t, {
    status,
    faucetId: tracking.faucetId,
    sent: { amount: depositExactText(nearIntentsSentValue(tracking)), symbol: originAsset.symbol },
    received: {
      amount: depositExactText(
        quoteAmountValue(
          statusResponse?.swapDetails.amountOut ?? quote.quote.amountOut,
          destinationAsset.decimals,
          quote.quote.amountOutFormatted
        )
      ),
      symbol: destinationAsset.symbol
    },
    network: oneClickNetworkLabel(t, destinationAsset.blockchain, tracking),
    endedTitle: undelivered ? t(nearIntentsDeliveryFailureKeys(phase).title) : undefined,
    reason: undelivered ? nearIntentsDeliveryReason(tracking) : undefined
  });
};

interface NearIntentsSendDetailsProps {
  tracking: IOneClickTrackingData;
  /** The status as the first row, when the hero over the rows does not show it. */
  status?: ReactNode;
  timestamp: number | undefined;
  fee?: ReactNode;
  /** The faucet the network fee was paid in. */
  feeFaucetId: string | undefined;
  /** The transaction on Miden. */
  transaction?: BridgeOutTransaction;
  /** The hero shows both sides, as a Perps deposit does, so the rows name the network, the output and the reason. */
  pairHero?: boolean;
  /** What only its Activity page has. The success page folds nothing and leaves out the destination transaction. */
  activity?: {
    faucetId: string | undefined;
    /** The sending account, as the page names it. */
    from?: ReactNode;
    /** What it is worth. */
    value?: string;
    /** The notes of the Miden transaction. */
    notes?: ReactNode;
  };
}

/**
 * The rows of a send through NEAR Intents, in the same order on its success page and its Activity page, with the rest
 * (the provider's own reports, the accounts and notes behind it) folded under More details on the Activity page. A
 * send that did not arrive keeps its refund in view.
 */
export const NearIntentsSendDetails: FC<NearIntentsSendDetailsProps> = ({
  tracking,
  status,
  timestamp,
  fee,
  feeFaucetId,
  transaction,
  pairHero = false,
  activity
}) => {
  const { t } = useTranslation();
  const { originAsset, destinationAsset, request, quote, statusResponse } = tracking;
  const swap = statusResponse?.swapDetails;
  const outcome = nearIntentsDeliveryOutcome(tracking.phase);
  const failed = outcome === 'failed';
  const reason = nearIntentsDeliveryReason(tracking);
  // Only once it arrived: an amount reported earlier is not yet what the recipient got.
  const deliveredText = outcome === 'delivered' ? nearIntentsDeliveredText(tracking) : undefined;
  const minimumText = nearIntentsMinimumText(tracking);
  const quotedText = nearIntentsQuotedText(tracking);
  const outputLogoFaucetId = nearIntentsOutputLogoFaucetId(tracking);
  const outputToken = outputLogoFaucetId === undefined ? undefined : { faucetId: outputLogoFaucetId };
  const route = bridgeRoute(t, 'near-intents');
  // The minimum or the refund has its place in the rows until it arrived, so a receipt's note stays in view.
  const routeInRows = !pairHero && deliveredText !== undefined;
  const showsDepositAddress = isNearIntentsDepositWaitingPhase(tracking.phase) && !tracking.originTransactionHash;

  /** A row of an amount of the token the send took from Miden. */
  const originRow = (label: string, value: string | undefined, formatting?: 'exact') => {
    const text = formatOneClickBaseUnit(value, originAsset.decimals, formatting);
    return (
      text !== undefined && (
        <DetailRow label={label} token={{ faucetId: tracking.faucetId }}>{`${text} ${originAsset.symbol}`}</DetailRow>
      )
    );
  };
  const refundRow = originRow(t('oneClickRefundAmount'), swap?.refundedAmount);
  const minimumRow = minimumText && (
    <DetailRow label={t('oneClickMinimumReceived')} token={outputToken}>
      {minimumText}
    </DetailRow>
  );

  return (
    <BridgeOutDetails
      status={status}
      timestamp={timestamp}
      // The reason takes the network's place in the hero of a send that did not arrive.
      network={
        pairHero || (failed && reason !== undefined)
          ? oneClickNetworkLabel(t, destinationAsset.blockchain, tracking)
          : undefined
      }
      to={request.recipient}
      toHref={nearIntentsRecipientHref(tracking)}
      route={routeInRows ? route : undefined}
      fee={fee}
      feeFaucetId={feeFaucetId}
      transaction={transaction}
      destinationTransactions={
        activity &&
        (swap?.destinationChainTxHashes ?? []).map(({ hash, explorerUrl }) => ({
          hash,
          href: oneClickDestinationTxHref(destinationAsset.blockchain, hash, explorerUrl)
        }))
      }
      more={
        activity && (
          <>
            {!routeInRows && <DetailRow label={t('route')}>{route}</DetailRow>}
            {!pairHero && (
              <>
                {activity.value && <DetailRow label={t('tokenDetailValue')}>{activity.value}</DetailRow>}
                {/* In full here: the hero rounds it. */}
                {originRow(t('amountSent'), quote.quote.amountIn, 'exact')}
              </>
            )}
            {activity.from && <DetailRow label={t('from')}>{activity.from}</DetailRow>}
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
            {pairHero && originRow(t('oneClickAmount'), quote.quote.amountIn, 'exact')}
            {!pairHero && failed && quotedText && (
              <DetailRow label={t('oneClickOutputAmount')} token={outputToken}>
                {quotedText}
              </DetailRow>
            )}
            {(deliveredText || failed) && minimumRow}
            {originRow(t('oneClickDepositAmount'), swap?.depositedAmount, 'exact')}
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
            {activity.faucetId && (
              <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                <HashValue hash={activity.faucetId} href={getExplorerAccountUrl(activity.faucetId)} />
              </DetailRow>
            )}
            {(swap?.originChainTxHashes ?? []).map(({ hash, explorerUrl }) => (
              <DetailRow key={`origin-${hash}`} label={t('oneClickOriginTransaction')}>
                <HashValue hash={hash} href={oneClickOriginTxHref(originAsset.blockchain, hash, explorerUrl)} />
              </DetailRow>
            ))}
            {activity.notes}
          </>
        )
      }
    >
      {pairHero && deliveredText && (
        <DetailRow label={t('nearIntentsYouReceived')} token={outputToken}>
          {deliveredText}
        </DetailRow>
      )}
      {!deliveredText && !failed && minimumRow}
      {failed && refundRow}
      {pairHero && reason !== undefined && (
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
    </BridgeOutDetails>
  );
};
