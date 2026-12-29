import React, { FC, ReactNode, useState } from 'react';

import { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';

import { TokenValue } from 'components/TokenValue';
import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import type { IOneClickTrackingData } from 'lib/miden/db/types';
import { getExplorerAccountUrl } from 'lib/miden-chain/constants';
import { isNearIntentsDepositWaitingPhase, nearIntentsDepositHasKnownPayment } from 'lib/one-click/expiry';
import { depositAmountText } from 'screens/deposit-flow/parts';
import { nearIntentsReceivedValue, nearIntentsSentValue } from 'screens/near-intents-flow/deposit-display';

import { BridgeTokenLogo } from './BridgeHero';
import { DetailSection } from './DetailSection';
import { HashValue } from './NearIntentsSendDetails';
import {
  formatOneClickBaseUnit,
  oneClickDestinationTxHref,
  oneClickNetworkLabel,
  oneClickOriginTxHref,
  oneClickProviderStatus
} from './one-click-details';
import { formatDate } from './transactionUtils';

/** Where a deposit stands: its address waits for money, the money is on its way, it arrived, or nothing arrived. */
type DepositStage = 'waiting' | 'moving' | 'arrived' | 'ended';

const depositStage = (tracking: IOneClickTrackingData, expired: boolean): DepositStage => {
  if (expired) return 'ended';
  switch (tracking.phase) {
    case 'delivered':
      return 'arrived';
    case 'refunded':
    case 'failed':
    case 'expired':
      return 'ended';
    case 'incomplete-deposit':
      return 'waiting';
    default:
      return isNearIntentsDepositWaitingPhase(tracking.phase) && !nearIntentsDepositHasKnownPayment(tracking)
        ? 'waiting'
        : 'moving';
  }
};

export interface NearIntentsDepositHero {
  visual: ReactNode;
  eyebrow: string;
  amount: string;
  caption: ReactNode;
}

/**
 * The hero of a deposit through NEAR Intents, on its success page and its Activity page: the token and amount that
 * arrive in the wallet, with what was sent for them under it. It says "You deposited" only once they arrived. One that
 * brought nothing shows what it was for.
 */
export const nearIntentsDepositHero = (
  t: TFunction,
  tracking: IOneClickTrackingData,
  expired = false
): NearIntentsDepositHero => {
  const { originAsset, destinationAsset, phase, faucetId } = tracking;
  const stage = depositStage(tracking, expired);
  const network = oneClickNetworkLabel(t, originAsset.blockchain, tracking);
  // An address that still waits must be paid in full, so its amount is never rounded.
  const sent = `${depositAmountText(nearIntentsSentValue(tracking), stage === 'waiting' ? 'exact' : 'up')} ${originAsset.symbol}`;
  const received = `${depositAmountText(nearIntentsReceivedValue(tracking), 'down')} ${destinationAsset.symbol}`;

  return {
    visual: (
      <BridgeTokenLogo
        faucetId={faucetId}
        mark={!expired && (phase === 'refunded' || phase === 'failed') ? 'failed' : 'receive'}
      />
    ),
    eyebrow: t(stage === 'arrived' ? 'youDeposited' : 'nearIntentsDepositTitle'),
    amount: stage === 'ended' ? sent : received,
    caption: (
      <span className="block text-body font-semibold text-muted">
        {stage === 'ended' ? (
          t('crossChainFromNetwork', { network })
        ) : (
          <Trans
            i18nKey={stage === 'waiting' ? 'depositSendFrom' : 'depositYouSentFrom'}
            values={{ amount: sent, network }}
            components={{ b: <b className="font-extrabold text-ink" /> }}
          />
        )}
      </span>
    )
  };
};

interface NearIntentsDepositDetailsProps {
  tracking: IOneClickTrackingData;
  status: ReactNode;
  timestamp: number | undefined;
  /** Its address stopped taking money with none seen. */
  expired?: boolean;
  /** The rows only its Activity page has, first in the folded part. The success page folds nothing. */
  more?: ReactNode;
}

/**
 * The rows of a deposit through NEAR Intents, in the same order on its success page and its Activity page. One that
 * waits keeps its address in view, and one that did not arrive keeps its refund and its reason.
 */
export const NearIntentsDepositDetails: FC<NearIntentsDepositDetailsProps> = ({
  tracking,
  status,
  timestamp,
  expired = false,
  more
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { originAsset, destinationAsset, quote, phase, request } = tracking;
  const swap = tracking.statusResponse?.swapDetails;
  const stage = depositStage(tracking, expired);
  const reason = tracking.error ?? swap?.refundReason;
  // Payment instructions could prompt a duplicate or late deposit, so a payment on its way or an expired one shows none.
  const foldsAddress =
    stage !== 'waiting' && !expired && phase !== 'expired' && !nearIntentsDepositHasKnownPayment(tracking);

  const amountRow = (
    label: string,
    value: string | undefined,
    asset: IOneClickTrackingData['originAsset'],
    exact = false
  ) => {
    const text = formatOneClickBaseUnit(value, asset.decimals, exact ? 'exact' : 'adaptive');
    return (
      text !== undefined && (
        <DetailRow label={label}>
          {/* The wallet's logos key on the Miden faucet the token arrives in, for both sides. */}
          <TokenValue faucetId={tracking.faucetId}>{`${text} ${asset.symbol}`}</TokenValue>
        </DetailRow>
      )
    );
  };
  const refundRow = amountRow(t('oneClickRefundAmount'), swap?.refundedAmount, originAsset);

  return (
    <DetailSection title={t('transferDetails')}>
      <DetailRow label={t('status')}>{status}</DetailRow>
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      <DetailRow label={t('oneClickOriginNetwork')}>
        {oneClickNetworkLabel(t, originAsset.blockchain, tracking)}
      </DetailRow>
      <DetailRow label={t('route')}>{t('bridgeRouteNearIntents')}</DetailRow>
      {stage === 'ended' && refundRow}
      {reason && (
        <DetailRow label={t('oneClickFailureReason')}>
          {/* An expired deposit got no funds, so nothing failed: muted, not the red of a failure. */}
          <span
            className={
              phase === 'expired'
                ? 'wrap-break-word text-muted select-text'
                : 'wrap-break-word text-negative-ink select-text'
            }
          >
            {reason}
          </span>
        </DetailRow>
      )}
      {stage === 'waiting' && (
        <DetailRow label={t('oneClickDepositAddress')}>
          <span className="break-all select-text">{tracking.depositAddress}</span>
        </DetailRow>
      )}
      {stage === 'waiting' && tracking.depositMemo && (
        <DetailRow label={t('oneClickDepositMemo')}>
          <span className="break-all select-text">{tracking.depositMemo}</span>
        </DetailRow>
      )}
      {(swap?.originChainTxHashes ?? []).map(({ hash, explorerUrl }) => (
        <DetailRow key={`origin-${hash}`} label={t('oneClickOriginTransaction')}>
          <HashValue hash={hash} href={oneClickOriginTxHref(originAsset.blockchain, hash, explorerUrl)} />
        </DetailRow>
      ))}

      {more !== undefined && (
        <DetailDisclosure
          title={t('moreDetails')}
          summaryPlacement="end"
          open={open}
          onOpenChange={setOpen}
          data-testid="history-more-details"
        >
          {more}
          {(swap?.destinationChainTxHashes ?? []).map(({ hash, explorerUrl }) => (
            <DetailRow key={`destination-${hash}`} label={t('nearIntentsDestinationTransaction')}>
              <HashValue hash={hash} href={oneClickDestinationTxHref(destinationAsset.blockchain, hash, explorerUrl)} />
            </DetailRow>
          ))}
          {/* An expired deposit no longer waits: 1Click refunds a late deposit. */}
          <DetailRow label={t('oneClickProviderStatus')}>
            {expired ? t('statusExpired') : oneClickProviderStatus(t, tracking.providerStatus)}
          </DetailRow>
          {(phase === 'arriving' || phase === 'delivered') && (
            <DetailRow label={t('oneClickDeliveryStatus')}>
              {t(phase === 'delivered' ? 'completed' : 'oneClickDeliveryArriving')}
            </DetailRow>
          )}
          <DetailRow label={t('oneClickNetwork')}>{tracking.network}</DetailRow>
          <DetailRow label={t('oneClickDestinationNetwork')}>
            {oneClickNetworkLabel(t, destinationAsset.blockchain, tracking)}
          </DetailRow>
          {!expired && amountRow(t('oneClickMinimumOutput'), quote.quote.minAmountOut, destinationAsset)}
          {!expired && amountRow(t('oneClickOutputAmount'), swap?.amountOut ?? quote.quote.amountOut, destinationAsset)}
          {/* In full here: the hero rounds it. */}
          {amountRow(
            t('oneClickDepositAmount'),
            swap?.depositedAmount ?? (stage === 'arrived' || stage === 'moving' ? quote.quote.amountIn : undefined),
            originAsset,
            true
          )}
          {stage !== 'ended' && refundRow}
          <DetailRow label={t('nearIntentsRefundTo')}>
            <HashValue hash={request.refundTo} />
          </DetailRow>
          {foldsAddress && tracking.depositAddress && (
            <DetailRow label={t('oneClickDepositAddress')}>
              <HashValue hash={tracking.depositAddress} />
            </DetailRow>
          )}
          {foldsAddress && tracking.depositMemo && (
            <DetailRow label={t('oneClickDepositMemo')}>
              <span className="break-all select-text">{tracking.depositMemo}</span>
            </DetailRow>
          )}
          <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
            <HashValue hash={tracking.faucetId} href={getExplorerAccountUrl(tracking.faucetId)} />
          </DetailRow>
        </DetailDisclosure>
      )}
    </DetailSection>
  );
};
