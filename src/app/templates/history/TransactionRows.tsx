import React, { FC, ReactNode, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';

import { DetailSection } from './DetailSection';
import { formatDate } from './transactionUtils';

interface TransactionRowsProps {
  /** What the section is called to a screen reader. */
  title?: string;
  status: ReactNode;
  timestamp: number | undefined;
  /** Who sent it. */
  from?: ReactNode;
  /** Who it went to. */
  to?: ReactNode;
  /** The rows only this type has, above the fee. */
  children?: ReactNode;
  fee?: ReactNode;
  feeFaucetId: string | undefined;
  /** The transaction, with its explorer link. */
  transactionId?: ReactNode;
  /** The rows only its Activity page has, folded. The success page folds nothing. */
  more?: ReactNode;
}

/** The rows of a transaction, in the same order on its success page and its Activity page. */
export const TransactionRows: FC<TransactionRowsProps> = ({
  title,
  status,
  timestamp,
  from,
  to,
  children,
  fee,
  feeFaucetId,
  transactionId,
  more
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={title ?? t('transferDetails')}>
      <DetailRow label={t('status')}>{status}</DetailRow>
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {from && <DetailRow label={t('from')}>{from}</DetailRow>}
      {to && (
        <DetailRow label={t('to')} data-testid="history-detail-to">
          {to}
        </DetailRow>
      )}
      {children}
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
