import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import {
  BridgeOutDetails,
  bridgeOutChain,
  bridgeOutHero,
  bridgeOutReceived,
  bridgeOutStage,
  bridgeRoute
} from 'app/templates/history/BridgeOutDetails';
import { bridgeOutBadgeStatusOf } from 'app/templates/history/transactionUtils';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { DetailRow } from 'components/ui/DetailCard';
import { PairAmounts } from 'components/ui/PairAmounts';
import { StatusBadge } from 'components/ui/StatusBadge';
import { borrowLoanPath, borrowTripTitleKey } from 'lib/borrow/link';
import type { IBorrowLink } from 'lib/borrow/types';
import { IBridgedSendExtraInputs, ITransactionStatus } from 'lib/miden/db/types';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { formatAmount } from 'lib/shared/format';
import { evmExplorerUrl } from 'lib/walletconnect/config';
import { navigate } from 'lib/woozie';

import { ReceiptNote } from './ReceiptNote';
import { TransactionSuccessLayout, TransactionSuccessProps, useReceiptAmount } from './TransactionSuccessLayout';

export interface BridgeSuccessProps extends TransactionSuccessProps {
  /** Typed bridged-send payload, narrowed by the dispatcher. */
  bridgedInputs: IBridgedSendExtraInputs;
  /** The loan that the send is for. The receipt then names the trip, and its main action opens the loan. */
  borrow?: IBorrowLink;
}

/**
 * Success receipt for a send routed out of Miden through a bridge, in the hero and rows of its Activity page: the
 * amount that arrives, what was sent for it, then the bridge's rows. It opens when the Miden side completes, so it
 * says "Bridging" and where to follow it until the other chain has the money.
 *
 * For a loan it says what the money is for, never that the loan is open: the loan page follows the rest.
 */
export const BridgeSuccess: FC<BridgeSuccessProps> = ({
  transaction,
  txHash,
  onDoneClick,
  onViewExplorer,
  bridgedInputs,
  borrow
}) => {
  const { t } = useTranslation();
  const { tokenMetadata, tokenSymbol, feeText } = useReceiptAmount(transaction);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const nativeFaucetId = useMidenFaucetId();
  const isUsdcx = bridgedInputs.provider === 'usdcx';
  const timestamp = transaction?.completedAt ?? transaction?.initiatedAt;
  const row = {
    status: ITransactionStatus.Completed,
    bridgeProvider: bridgedInputs.provider,
    bridgeClaimStatus: bridgedInputs.claimStatus,
    bridgeEpochStatus: bridgedInputs.epochStatus,
    bridgeAgglayerRoute: bridgedInputs.agglayerRoute,
    bridgeDestinationNetwork: bridgedInputs.destinationNetwork,
    bridgeOutputAmount: bridgedInputs.outputAmount,
    bridgeOutputSymbol: bridgedInputs.outputSymbol,
    bridgeSettledAt: timestamp !== undefined ? timestamp * 1000 : undefined,
    oneClickTracking: bridgedInputs.oneClick,
    usdcxBurn: bridgedInputs.usdcxBurn,
    restoredFromBackup: transaction?.restoredFromBackup
  };
  const status = bridgeOutBadgeStatusOf(row);
  const stage = bridgeOutStage(status);
  const chain = bridgeOutChain(row);
  const networkName = bridgedInputs.destinationChain?.name ?? chain?.name;
  const destinationAddress = bridgedInputs.destinationAddress ?? transaction?.secondaryAccountId;
  const hero = bridgeOutHero(t, {
    status,
    faucetId: transaction?.faucetId,
    sent: {
      amount:
        transaction?.amount !== undefined && hasKnownScale(tokenMetadata)
          ? formatAmount(transaction.amount, tokenMetadata.decimals)
          : undefined,
      symbol: midenTokenLabel(bridgeConfig, transaction?.faucetId, tokenSymbol)
    },
    received: borrow ? undefined : bridgeOutReceived(row, tokenSymbol),
    network: networkName,
    loanTitle: borrow && t(borrowTripTitleKey(borrow.kind, { incoming: false, provider: bridgedInputs.provider }))
  });
  const done = { label: t('done'), onClick: onDoneClick };
  // The row's own page: Activity follows the bridge while it is on its way.
  const activity = {
    label: t('viewInActivities'),
    onClick: () => navigate(transaction ? `/history-details/${transaction.id}` : '/history')
  };
  const primary = borrow
    ? { label: t('borrowViewLoan'), onClick: () => navigate(borrowLoanPath(borrow.loanId)) }
    : done;
  const activityNote = networkName
    ? t('bridgeTrackedInActivity', { network: networkName })
    : t('bridgeTrackedInActivityNoNetwork');

  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent={borrow ? 'borrow' : accentForTransactionType(transaction?.type)}
      title={hero.eyebrow}
      summary={{ ...hero, amount: <PairAmounts from={hero.amount} /> }}
      footerDescription={status === 'payoutDelayed' ? t('usdcxPayoutVerificationDelayedNotice') : undefined}
      primaryAction={{ ...primary, variant: ButtonVariant.Primary }}
      secondaryAction={{ ...(borrow ? done : activity), variant: ButtonVariant.Secondary }}
      onClose={onDoneClick}
    >
      <div className="w-full">
        <BridgeOutDetails
          status={<StatusBadge status={status} size="md" live />}
          step={
            isUsdcx &&
            status !== 'burnConfirmed' &&
            bridgedInputs.usdcxBurn?.phase === 'confirmed' && (
              <DetailRow label={t('usdcxBurnTitle')}>{t('usdcxBurnConfirmed')}</DetailRow>
            )
          }
          timestamp={timestamp}
          network={
            networkName || bridgedInputs.provider === 'near-intents'
              ? undefined
              : bridgedInputs.destinationNetwork?.toString()
          }
          // The Activity page of a loan's trip has its address and its route.
          to={borrow ? undefined : destinationAddress}
          toHref={destinationAddress ? evmExplorerUrl(chain, 'address', destinationAddress) : undefined}
          route={borrow ? undefined : bridgeRoute(t, bridgedInputs.provider)}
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
        {stage === 'moving' && status !== 'payoutDelayed' && (
          <ReceiptNote>{borrow ? t('borrowTripNext') : activityNote}</ReceiptNote>
        )}
      </div>
    </TransactionSuccessLayout>
  );
};
