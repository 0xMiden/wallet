import React, { FC, ReactNode, useState } from 'react';

import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import type { Status } from 'components/ui/StatusBadge';
import type { IBridgeClaimStatus, IBridgeProvider } from 'lib/miden/db/types';
import { formatAmount } from 'lib/shared/format';
import { USDCX_DECIMALS } from 'lib/usdcx/constant';
import { isUsdcxPayoutConfirmed } from 'lib/usdcx/destination-status';
import { DEFAULT_CHAIN_ID, getChain } from 'lib/walletconnect/config';

import { BridgeTokenLogo } from './BridgeHero';
import { crossingAmounts, DepositCaption, type DepositHero, type DepositSide } from './DepositHero';
import { DetailSection } from './DetailSection';
import { HashValue } from './HashValue';
import type { IHistoryEntry } from './IHistoryEntry';
import { formatDate } from './transactionUtils';

/** The states that brought nothing to the destination chain, or that the wallet cannot vouch for. */
const ENDED: readonly Status[] = [
  'failed',
  'expired',
  'cancelled',
  'unconfirmed',
  'burnDiscarded',
  'payoutFailed',
  'awaitingReturn',
  'readyToClaim',
  'returningFunds',
  'fundsReturned'
];

/** The words for the claim of a Slow bridge on the destination chain. */
export const CLAIM_STATUS_LABEL: Record<IBridgeClaimStatus, string> = {
  'not-applicable': 'noManualClaimRequired',
  pending: 'claimPending',
  ready: 'claimable',
  claiming: 'claiming',
  claimed: 'claimed',
  failed: 'claimFailedStatus'
};

/** Where a bridge out of Miden stands: the money is on its way, it arrived, or it did not. */
export const bridgeOutStage = (status: Status): 'moving' | 'arrived' | 'ended' => {
  if (status === 'confirmed') return 'arrived';
  return ENDED.includes(status) ? 'ended' : 'moving';
};

/**
 * What arrives on the destination chain, unrounded: the solver's quote, or what Circle paid out once it did. Undefined
 * while the wallet does not know of a fee, so its page names the amount that was sent.
 */
export const bridgeOutReceived = (
  row: Pick<IHistoryEntry, 'bridgeProvider' | 'bridgeOutputAmount' | 'bridgeOutputSymbol' | 'usdcxBurn'>,
  sentSymbol: string
): DepositSide | undefined => {
  if (row.bridgeProvider === 'usdcx') {
    const paid = isUsdcxPayoutConfirmed(row.usdcxBurn) ? row.usdcxBurn?.payout?.value : undefined;
    return paid ? { amount: formatAmount(BigInt(paid), USDCX_DECIMALS), symbol: 'USDC' } : undefined;
  }
  if (row.bridgeOutputAmount === undefined) return undefined;
  return {
    amount: row.bridgeOutputAmount,
    symbol: row.bridgeOutputSymbol ?? (row.bridgeProvider === 'agglayer' ? sentSymbol : 'USDC')
  };
};

/** The chain a bridge pays out on. Agglayer stores its bridge's own network id, so its route's chain id wins. */
export const bridgeOutChain = (
  row: Pick<IHistoryEntry, 'bridgeProvider' | 'bridgeAgglayerRoute' | 'bridgeDestinationNetwork'>
): ReturnType<typeof getChain> =>
  getChain(
    row.bridgeProvider === 'agglayer'
      ? (row.bridgeAgglayerRoute?.chainId ?? DEFAULT_CHAIN_ID)
      : (row.bridgeAgglayerRoute?.chainId ?? row.bridgeDestinationNetwork ?? DEFAULT_CHAIN_ID)
  );

interface BridgeOutHeroInput {
  /** The status of its badge. */
  status: Status;
  faucetId: string | undefined;
  /** What left Miden, unrounded, with the name its token is shown under. */
  sent: DepositSide;
  /** What arrives, once the wallet knows it. */
  received?: DepositSide;
  /** The chain it goes to, when the row names one. */
  network?: string;
  /** The line over the amount of one that did not arrive. */
  endedTitle?: string;
  /** Why it did not arrive, in place of the network. */
  reason?: string;
  /** The name of a Borrow trip. It is the line over the amount in each state, and the logo takes the Borrow colour. */
  loanTitle?: string;
}

/**
 * The hero of a bridge out of Miden, on its success page and its Activity page: what arrives on the other chain, with
 * what was sent for it under it when a fee made the two differ. It says "You bridged" only once it arrived, and one
 * that did not shows what was sent.
 */
export const bridgeOutHero = (
  t: TFunction,
  { status, faucetId, sent, received, network, endedTitle, reason, loanTitle }: BridgeOutHeroInput
): DepositHero => {
  const stage = bridgeOutStage(status);
  const amounts = crossingAmounts(sent, stage === 'ended' ? undefined : received);
  const bridgeTitle =
    stage === 'ended' ? (endedTitle ?? t('commandBridge')) : t(stage === 'arrived' ? 'youBridged' : 'bridging');

  return {
    visual: (
      <BridgeTokenLogo
        faucetId={faucetId}
        mark={stage === 'ended' && status !== 'unconfirmed' ? 'failed' : 'send'}
        borrow={loanTitle !== undefined}
      />
    ),
    eyebrow: loanTitle ?? bridgeTitle,
    amount: amounts.shown,
    caption:
      stage === 'ended' && reason !== undefined ? (
        <span className="block px-5 text-center text-body font-semibold wrap-break-word text-muted select-text">
          {reason}
        </span>
      ) : (
        network && <DepositCaption network={network} sent={amounts.sent} direction="to" />
      )
  };
};

/** The route a bridge took, as its Route row names it. */
export const bridgeRoute = (t: TFunction, provider: IBridgeProvider | undefined): string => {
  switch (provider) {
    case 'usdcx':
      return `${t('usdcxRouteName')} · ${t('bridgeRouteViaCircle')}`;
    case 'epoch':
      return `${t('fast')} · ${t('bridgeRouteViaEpoch')}`;
    case 'near-intents':
      return t('bridgeRouteNearIntents');
    default:
      return `${t('slow')} · ${t('bridgeRouteViaAgglayer')}`;
  }
};

/** A transaction with its explorer: a link, or a handler where the page opens it itself. */
export interface BridgeOutTransaction {
  hash: string;
  href?: string;
  onOpen?: () => void;
  label?: string;
}

interface BridgeOutDetailsProps {
  status?: ReactNode;
  timestamp: number | undefined;
  /** The destination chain, when the hero over the rows does not name it. */
  network?: string;
  to?: string;
  toHref?: string;
  /** Left out, the page names the route elsewhere. */
  route?: string;
  fee?: ReactNode;
  feeFaucetId: string | undefined;
  /** The transaction on Miden. */
  transaction?: BridgeOutTransaction;
  /** The transactions on the destination chain, on its Activity page. */
  destinationTransactions?: BridgeOutTransaction[];
  /** The state of one step of the route, right under the status. */
  step?: ReactNode;
  /** The rows its route adds, over the fee. */
  children?: ReactNode;
  /** The rows only its Activity page has, folded. The success page folds nothing. */
  more?: ReactNode;
}

/** The rows of a bridge out of Miden, in the same order on its success page and its Activity page, on every route. */
export const BridgeOutDetails: FC<BridgeOutDetailsProps> = ({
  status,
  timestamp,
  network,
  to,
  toHref,
  route,
  fee,
  feeFaucetId,
  transaction,
  destinationTransactions = [],
  step,
  children,
  more
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={t('transferDetails')}>
      {status && <DetailRow label={t('status')}>{status}</DetailRow>}
      {step}
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {network && <DetailRow label={t('destinationNetwork')}>{network}</DetailRow>}
      {to && (
        <DetailRow label={t('to')} data-testid="bridge-out-recipient">
          <HashValue hash={to} href={toHref} label={t('viewOnBlockExplorer')} />
        </DetailRow>
      )}
      {route && <DetailRow label={t('route')}>{route}</DetailRow>}
      {children}
      {fee && (
        <DetailRow label={t('networkFee')} token={{ faucetId: feeFaucetId }}>
          {fee}
        </DetailRow>
      )}
      {transaction && (
        <DetailRow label={t('txIdLabel')} data-testid="history-detail-tx-id">
          <HashValue {...transaction} />
        </DetailRow>
      )}
      {destinationTransactions.map(destination => (
        <DetailRow key={destination.hash} label={t('nearIntentsDestinationTransaction')}>
          <HashValue {...destination} />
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
        </DetailDisclosure>
      )}
    </DetailSection>
  );
};
