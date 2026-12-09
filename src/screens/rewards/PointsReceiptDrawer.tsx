import React from 'react';

import { useTranslation } from 'react-i18next';

import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import type { IRewardsReceipt } from 'lib/rewards/types';
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { PRIVACY_MASK, formatRewardsPoints, receiptReasonKey, verticalTitleKey } from './tier-styles';

export interface PointsReceiptDrawerProps {
  receipt: IRewardsReceipt | null;
  onClose: () => void;
  privacyHidden: boolean;
}

export const PointsReceiptDrawer: React.FC<PointsReceiptDrawerProps> = ({ receipt, onClose, privacyHidden }) => {
  const { t } = useTranslation();
  const txIdMeta =
    receipt?.meta && typeof receipt.meta.txId === 'string' && receipt.meta.txId
      ? receipt.meta.txId
      : receipt?.meta && typeof receipt.meta.verifyTxIds === 'string' && receipt.meta.verifyTxIds
        ? receipt.meta.verifyTxIds
        : null;

  return (
    <Drawer
      open={Boolean(receipt)}
      onOpenChange={open => {
        if (!open) onClose();
      }}
      screenKey="rewards-receipt"
    >
      <DrawerContent data-testid="rewards-receipt-drawer">
        <DrawerHeader>
          <DrawerTitle>{receipt ? t(verticalTitleKey(receipt.vertical)) : t('rewardsReceiptTitle')}</DrawerTitle>
        </DrawerHeader>
        <DrawerDescription>{t('rewardsReceiptVerifiedDesc')}</DrawerDescription>
        {receipt && (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-6">
            <DetailCard>
              <DetailRow label={t('rewardsReceiptCreditedLabel')}>
                <span className="tabular-nums text-positive-ink" data-testid="rewards-receipt-credited">
                  {privacyHidden
                    ? PRIVACY_MASK
                    : t('rewardsReceiptPlusPts', { pts: formatRewardsPoints(receipt.creditedPoints) })}
                </span>
              </DetailRow>
              <DetailRow label={t('rewardsReceiptBaseLabel')}>
                <span className="tabular-nums">
                  {privacyHidden
                    ? PRIVACY_MASK
                    : t('rewardsReceiptPtsCount', { pts: formatRewardsPoints(receipt.rawPoints) })}
                </span>
              </DetailRow>
              <DetailRow label={t('rewardsReceiptDateLabel')}>{receipt.utcDay}</DetailRow>
              <DetailRow label={t('rewardsReceiptWeekLabel')}>{receipt.utcWeek}</DetailRow>
              <DetailRow label={t('rewardsReceiptStatusLabel')}>{t(receiptReasonKey(receipt.statusReason))}</DetailRow>
              {typeof receipt.penaltyFactor === 'number' && receipt.penaltyFactor < 1 && (
                <DetailRow label={t('rewardsReceiptFactorLabel')}>
                  {t('rewardsPercent', { pct: Math.round(receipt.penaltyFactor * 100) })}
                </DetailRow>
              )}
              {txIdMeta && (
                <DetailRow label={t('rewardsReceiptTxIdLabel')} stacked>
                  <span className="select-text break-all text-caption text-muted" data-testid="rewards-receipt-txid">
                    {txIdMeta}
                  </span>
                </DetailRow>
              )}
            </DetailCard>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
};
