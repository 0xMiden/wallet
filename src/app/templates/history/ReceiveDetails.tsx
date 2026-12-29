import React, { FC, ReactNode, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';

import { DetailSection } from './DetailSection';
import { formatDate } from './transactionUtils';

interface ReceiveDetailsProps {
  status: ReactNode;
  /** When it was received. */
  timestamp: number | undefined;
  /** Who sent it. */
  from?: ReactNode;
  fee?: ReactNode;
  feeFaucetId: string | undefined;
  /** The transaction, with its explorer link. */
  transactionId?: ReactNode;
  /** The rows only its Activity page has, folded. The success page folds nothing. */
  more?: ReactNode;
}

/** The rows of a received transfer, in the same order on its success page and its Activity page. */
export const ReceiveDetails: FC<ReceiveDetailsProps> = ({
  status,
  timestamp,
  from,
  fee,
  feeFaucetId,
  transactionId,
  more
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={t('transferDetails')}>
      <DetailRow label={t('status')}>{status}</DetailRow>
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {from && <DetailRow label={t('from')}>{from}</DetailRow>}
      {fee && (
        <DetailRow label={t('networkFee')} token={{ faucetId: feeFaucetId }}>
          {fee}
        </DetailRow>
      )}
      {transactionId && (
        <DetailRow label={t('txIdLabel')} data-testid="history-detail-tx-id">
          {transactionId}
        </DetailRow>
      )}
      {more && (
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
