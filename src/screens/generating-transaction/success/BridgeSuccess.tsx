import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import HashChip from 'app/templates/HashChip';
import { DetailSection } from 'app/templates/history/DetailSection';
import { ExternalLinkValue } from 'app/templates/history/TransactionStatus';
import { formatDate, TRANSACTION_COLORS } from 'app/templates/history/transactionUtils';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { TokenLogo } from 'components/TokenLogo';
import { DetailRow } from 'components/ui/DetailCard';
import { Status, StatusBadge } from 'components/ui/StatusBadge';
import { TokenAmount } from 'components/ui/TokenAmount';
import { IBridgedSendExtraInputs } from 'lib/miden/db/types';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { privateBridgeOf } from 'lib/private-bridge/row';
import { isUsdcxPayoutConfirmed, isUsdcxPayoutDelayed, isUsdcxPayoutFailed } from 'lib/usdcx/destination-status';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { DEFAULT_CHAIN_ID, evmExplorerUrl, getChain } from 'lib/walletconnect/config';
import { navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { bridgeRouteValue, bridgeSpeedLabel } from './receipt';
import { TransactionSuccessLayout, TransactionSuccessProps, useReceiptAmount } from './TransactionSuccessLayout';

export interface BridgeSuccessProps extends TransactionSuccessProps {
  /** Typed bridged-send payload, narrowed by the dispatcher. */
  bridgedInputs: IBridgedSendExtraInputs;
}

/** The one label of a Circle route. The other routes show a speed and a provider. */
const bridgeRouteKey = (provider: IBridgedSendExtraInputs['provider']): string | undefined => {
  switch (provider) {
    case 'usdcx':
      return 'usdcxRouteLabel';
    case 'private-usdcx':
      return 'privateBridgeTitle';
    default:
      return undefined;
  }
};

/** A USDCx burn's state as the Activity page's badge reads it; any other bridge is still on its way. */
const bridgeStatusOf = (
  bridgedInputs: IBridgedSendExtraInputs,
  settledAtMs: number | undefined,
  restoredFromBackup: boolean
): Status => {
  if (bridgedInputs.provider !== 'usdcx') return 'inProgress';
  switch (bridgedInputs.usdcxBurn?.phase) {
    case 'confirmed':
      if (isUsdcxPayoutFailed(bridgedInputs.usdcxBurn)) return 'payoutFailed';
      if (isUsdcxPayoutConfirmed(bridgedInputs.usdcxBurn)) return 'confirmed';
      return isUsdcxPayoutDelayed(bridgedInputs.usdcxBurn, settledAtMs, Date.now(), restoredFromBackup)
        ? 'payoutDelayed'
        : 'burnConfirmed';
    case 'discarded':
      return 'burnDiscarded';
    case 'consuming':
      return 'burnConsuming';
    default:
      return 'burnPending';
  }
};

/**
 * Success receipt for a send routed out of Miden through a bridge, in the Activity layout the send,
 * receive and swap receipts share: the token with the bridge's slate mark, "You bridged", the amount,
 * the destination network under it, then the bridge's rows side by side.
 */
export const BridgeSuccess: FC<BridgeSuccessProps> = ({
  transaction,
  txHash,
  onDoneClick,
  onViewExplorer,
  bridgedInputs
}) => {
  const { t } = useTranslation();
  const { amountText, feeText } = useReceiptAmount(transaction);
  const nativeFaucetId = useMidenFaucetId();
  const isUsdcx = bridgedInputs.provider === 'usdcx';
  const payoutFailed = isUsdcxPayoutFailed(bridgedInputs.usdcxBurn);
  const destinationAddress = bridgedInputs.destinationAddress ?? transaction?.secondaryAccountId;
  // The same chain the Activity page names: Agglayer stores its bridge's network id, so its route's chain id wins.
  const destinationChain = getChain(
    bridgedInputs.agglayerRoute?.chainId ?? bridgedInputs.destinationNetwork ?? DEFAULT_CHAIN_ID
  );
  const networkName = bridgedInputs.destinationChain?.name ?? destinationChain?.name;
  const destinationExplorerUrl = destinationAddress
    ? evmExplorerUrl(destinationChain, 'address', destinationAddress)
    : undefined;
  const privateBridge = transaction && privateBridgeOf(transaction);
  const routeKey = bridgeRouteKey(bridgedInputs.provider);
  const route = routeKey
    ? t(routeKey)
    : `${bridgeSpeedLabel(t, bridgedInputs.provider)} · ${bridgeRouteValue(t, bridgedInputs.provider)}`;
  const timestamp = transaction?.completedAt ?? transaction?.initiatedAt;
  const bridgeStatus = bridgeStatusOf(
    bridgedInputs,
    timestamp !== undefined ? timestamp * 1000 : undefined,
    transaction?.restoredFromBackup === true
  );

  // A bridged send is drawn in the bridge slate everywhere it is listed, so its mark is too.
  const bridgeMark = (
    <span
      className="grid size-full place-items-center rounded-full"
      style={{ backgroundColor: TRANSACTION_COLORS.bridge }}
    >
      <SendIcon className="size-3 [&_path]:fill-pure-white" />
    </span>
  );

  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent={accentForTransactionType(transaction?.type)}
      title={t('youBridged')}
      summary={
        amountText
          ? {
              visual: <TokenLogo faucetId={transaction?.faucetId} size="2xl" className="size-18!" badge={bridgeMark} />,
              eyebrow: t('youBridged'),
              // The amount of a private bridge row is all that left the account. The user bridged less than that.
              amount: privateBridge ? (
                <TokenAmount
                  amount={BigInt(privateBridge.amount)}
                  decimals={USDCX_DECIMALS}
                  symbol="USDCx"
                  rounding="up"
                />
              ) : (
                amountText
              ),
              caption: networkName ? (
                <p className="text-sm font-medium text-muted">{t('bridgedToNetwork', { network: networkName })}</p>
              ) : undefined
            }
          : undefined
      }
      primaryAction={{ label: t('done'), onClick: onDoneClick, variant: ButtonVariant.Primary }}
      secondaryAction={{
        label: t('viewInActivities'),
        onClick: () => navigate('/history'),
        variant: ButtonVariant.Secondary
      }}
      onClose={onDoneClick}
    >
      <div className="w-full">
        <DetailSection title={t('transferDetails')}>
          <DetailRow label={t('status')}>
            <StatusBadge status={bridgeStatus} size="md" live />
          </DetailRow>
          {isUsdcx && bridgedInputs.usdcxBurn?.phase === 'confirmed' && bridgeStatus !== 'burnConfirmed' && (
            <DetailRow label={t('usdcxBurnTitle')}>{t('usdcxBurnConfirmed')}</DetailRow>
          )}
          {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
          {networkName && <DetailRow label={t('destinationNetwork')}>{networkName}</DetailRow>}
          {destinationAddress && (
            <DetailRow label={t('to')}>
              <ExternalLinkValue
                displayValue={<span className="font-extrabold">{truncateAddress(destinationAddress, false)}</span>}
                href={undefined}
                onClick={
                  destinationExplorerUrl
                    ? () =>
                        openExternalUrl({
                          url: destinationExplorerUrl,
                          title: networkName ?? t('viewOnBlockExplorer')
                        })
                    : undefined
                }
                ariaLabel={t('viewOnBlockExplorer')}
              />
            </DetailRow>
          )}
          <DetailRow label={t('route')}>{route}</DetailRow>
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
        </DetailSection>
        {/* The same note line as the swap receipt's. */}
        <p className="mt-2 flex w-full items-start gap-1.5 pb-4 text-left text-caption text-muted">
          <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
          <span>
            {isUsdcx
              ? t(payoutFailed ? 'usdcxPayoutFailed' : 'usdcxCircleWithdrawalNotice')
              : networkName
                ? t('bridgeTrackedInActivity', { network: networkName })
                : t('bridgeTrackedInActivityNoNetwork')}
          </span>
        </p>
        {isUsdcx && bridgeStatus === 'payoutDelayed' && (
          <p className="flex w-full items-start gap-1.5 pb-4 text-left text-caption text-muted">
            <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
            <span>{t('usdcxPayoutVerificationDelayedNotice')}</span>
          </p>
        )}
      </div>
    </TransactionSuccessLayout>
  );
};
