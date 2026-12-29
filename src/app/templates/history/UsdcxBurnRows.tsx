import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { DetailRow } from 'components/ui/DetailCard';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import type { IUsdcxBurn } from 'lib/miden/db/types';
import { USDCX_DECIMALS } from 'lib/usdcx/constant';
import { isUsdcxPayoutConfirmed } from 'lib/usdcx/destination-status';

import HashChip from '../HashChip';

/** What went wrong on the last try to burn a USDCx send, for as long as its burn is not confirmed. */
export const UsdcxBurnErrorRow: FC<{ burn: IUsdcxBurn }> = ({ burn }) => {
  const { t } = useTranslation();
  // The node keeps the error of a failed attempt after a later attempt consumes the note.
  if (!burn.lastError || burn.phase === 'confirmed') return null;
  return (
    <DetailRow label={t('usdcxLastProcessingError')} stacked>
      <span className="break-all text-body-sm text-muted">{burn.lastError}</span>
    </DetailRow>
  );
};

interface UsdcxBurnRowsProps {
  burn: IUsdcxBurn;
  faucetId: string | undefined;
  /** What was sent in base units, which Circle's fee is measured against. */
  sentAmount?: bigint;
}

/** The technical rows of a USDCx send through Circle: what it paid out and kept, and the note it burned. */
export const UsdcxBurnRows: FC<UsdcxBurnRowsProps> = ({ burn, faucetId, sentAmount }) => {
  const { t } = useTranslation();
  const paid = isUsdcxPayoutConfirmed(burn) && burn.payout?.value ? BigInt(burn.payout.value) : undefined;
  const amount = (value: bigint, rounding: 'up' | 'down') =>
    t('usdcxPayoutAmount', { amount: formatAmountDisplay(value, { decimals: USDCX_DECIMALS, rounding }) });
  const received = paid !== undefined && amount(paid, 'down');
  const kept = paid !== undefined && sentAmount !== undefined && sentAmount > paid && amount(sentAmount - paid, 'up');

  return (
    <>
      {received && (
        <DetailRow label={t('usdcxPayoutReceived')} token={{ faucetId }}>
          {received}
        </DetailRow>
      )}
      {kept && (
        <DetailRow label={t('usdcxCircleFee')} token={{ faucetId }}>
          {kept}
        </DetailRow>
      )}
      <DetailRow label={t('usdcxBurnNoteId')}>
        <HashChip hash={burn.noteId} trimHash />
      </DetailRow>
      <DetailRow label={t('usdcxDestinationDomain')}>{burn.destinationDomain}</DetailRow>
      {burn.attemptCount !== undefined && (
        <DetailRow label={t('usdcxProcessingAttempts')}>{burn.attemptCount}</DetailRow>
      )}
    </>
  );
};
