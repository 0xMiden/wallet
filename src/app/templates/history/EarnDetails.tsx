import React, { FC, ReactNode, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { TokenLogo } from 'components/TokenLogo';
import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { marketUidChainId } from 'lib/epoch/market-uid';
import { IEarnDepositExtraInputs, IEarnWithdrawPhase, ITransactionStatus } from 'lib/miden/db/types';
import { networkName } from 'screens/earn-flow/earn-mapping';

import { DetailSection } from './DetailSection';
import { formatDate } from './transactionUtils';

/**
 * The grey line over an Earn deposit's amount, on its success receipt and its Activity page. The Miden transaction
 * completes before the market takes the deposit, so it says the money earns only once that leg is confirmed.
 */
export const earnDepositEyebrowKey = (
  status: ITransactionStatus | undefined,
  epochStatus: IEarnDepositExtraInputs['epochStatus']
): string => {
  if (status !== ITransactionStatus.Completed || epochStatus === 'failed') return 'guardianHistoryEarnDeposit';
  return epochStatus === 'confirmed' ? 'youreEarningOn' : 'youDeposited';
};

/**
 * The same line for a withdrawal, on its status page and its Activity page. The market redeems it before the money
 * reaches Miden, so it reads as withdrawn only once received; a failed or unconfirmed one says neither.
 */
export const earnWithdrawEyebrowKey = (phase: IEarnWithdrawPhase, unconfirmed = false): string => {
  if (unconfirmed || phase === 'failed') return 'earnWithdrawalLabel';
  return phase === 'received' ? 'youWithdrew' : 'earnWithdrawing';
};

/** The route of a withdrawal, from the network of its market. A market id with no chain gives none. */
export const earnWithdrawRoute = (marketUid: unknown): string | undefined => {
  const chainId = typeof marketUid === 'string' ? marketUidChainId(marketUid) : undefined;
  return chainId === undefined ? undefined : `${networkName(String(chainId))} → Miden`;
};

/** The token an Earn row moved with the Earn leaf on it, or a cross once it failed. */
export const EarnTokenLogo: FC<{ faucetId: string | undefined; failed?: boolean }> = ({ faucetId, failed }) => (
  <TokenLogo
    faucetId={faucetId}
    size="2xl"
    className="size-18!"
    badge={
      <span
        className={`grid size-full place-items-center rounded-full ${failed ? 'bg-status-negative' : 'bg-tx-earn'}`}
      >
        <Icon
          name={failed ? IconName.Close : IconName.Earn}
          size="xs"
          className="[&_path]:fill-pure-white [&_path]:stroke-pure-white"
          aria-hidden="true"
        />
      </span>
    }
  />
);

interface EarnDetailsProps {
  /** The status as the first row, when the hero over the rows does not show it. */
  status?: ReactNode;
  /** Why it failed, right under the status. */
  error?: string;
  /** When it was made. */
  timestamp: number | undefined;
  /** The market as its Activity row names it. */
  market?: string;
  /** The market's full id, for a name that clips. */
  marketUid?: string;
  /** What left the market, when the hero shows what arrived. */
  withdrawn?: ReactNode;
  /** The networks a withdrawal crosses. */
  route?: string;
  /** The network fee, with its token's logo. */
  fee?: ReactNode;
  /** The transaction, with its explorer link. */
  transactionId?: ReactNode;
  /** The rows folded under More details; the success receipt has none. */
  children?: ReactNode;
}

/** The rows of an Earn deposit or withdrawal, in the same order on its success page and its Activity page. */
export const EarnDetails: FC<EarnDetailsProps> = ({
  status,
  error,
  timestamp,
  market,
  marketUid,
  withdrawn,
  route,
  fee,
  transactionId,
  children
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={t('transferDetails')}>
      {status && <DetailRow label={t('status')}>{status}</DetailRow>}
      {error && (
        <DetailRow label={t('error')}>
          <span className="text-negative-ink wrap-break-word select-text">{error}</span>
        </DetailRow>
      )}
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {market && (
        <DetailRow label={t('earnMarketLabel')}>
          <span className="min-w-0 select-text truncate" title={marketUid}>
            {market}
          </span>
        </DetailRow>
      )}
      {withdrawn && <DetailRow label={t('earnWithdrawn')}>{withdrawn}</DetailRow>}
      {route && <DetailRow label={t('route')}>{route}</DetailRow>}
      {fee && <DetailRow label={t('networkFee')}>{fee}</DetailRow>}
      {transactionId && (
        <DetailRow label={t('txIdLabel')} data-testid="history-detail-tx-id">
          {transactionId}
        </DetailRow>
      )}
      {children && (
        <DetailDisclosure
          title={t('moreDetails')}
          summaryPlacement="end"
          open={open}
          onOpenChange={setOpen}
          data-testid="history-more-details"
        >
          {children}
        </DetailDisclosure>
      )}
    </DetailSection>
  );
};
