import React, { FC, ReactNode, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { TokenLogo } from 'components/TokenLogo';
import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { IEarnDepositExtraInputs, ITransactionStatus } from 'lib/miden/db/types';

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

/** The deposited token with the Earn leaf on it, or a cross once the deposit failed. */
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

interface EarnDepositDetailsProps {
  /** The status as the first row, when the hero over the rows does not show it. */
  status?: ReactNode;
  /** When the deposit was made. */
  timestamp: number | undefined;
  /** The market as its Activity row names it. */
  market?: string;
  /** The market's full id, for a name that clips. */
  marketUid?: string;
  /** The network fee, with its token's logo. */
  fee?: ReactNode;
  /** The Miden transaction, with its explorer link. */
  transactionId?: ReactNode;
  /** The rows folded under More details; the success receipt has none. */
  children?: ReactNode;
}

/** The rows of an Earn deposit, the same ones in the same order on its success receipt and its Activity page. */
export const EarnDepositDetails: FC<EarnDepositDetailsProps> = ({
  status,
  timestamp,
  market,
  marketUid,
  fee,
  transactionId,
  children
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={t('transferDetails')}>
      {status && <DetailRow label={t('status')}>{status}</DetailRow>}
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {market && (
        <DetailRow label={t('earnMarketLabel')}>
          <span className="min-w-0 select-text truncate" title={marketUid}>
            {market}
          </span>
        </DetailRow>
      )}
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
