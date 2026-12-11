import React, { useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button } from 'components/ui/Button';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getNumberSymbols } from 'lib/i18n/core';
import { formatRewardsTierLabel } from 'lib/rewards/tiers';
import type { SeasonArchive } from 'lib/rewards/types';
import { Drawer, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { PRIVACY_MASK, formatRewardsPoints, type RewardsFeeVisibility } from './tier-styles';

export interface SeasonRecapDrawerProps {
  archive: SeasonArchive | null;
  open: boolean;
  onDismiss: () => void;
  privacyHidden: boolean;
  isMainnet: boolean;
  feeVisibility: RewardsFeeVisibility;
}

export const SeasonRecapDrawer: React.FC<SeasonRecapDrawerProps> = ({
  archive,
  open,
  onDismiss,
  privacyHidden,
  isMainnet,
  feeVisibility
}) => {
  const { t } = useTranslation();
  const numberSymbols = getNumberSymbols();
  // Retain last non-null archive so vaul's closing transition stays visually populated.
  const [cachedArchive, setCachedArchive] = useState<SeasonArchive | null>(archive);

  useEffect(() => {
    if (archive) setCachedArchive(archive);
  }, [archive]);

  const activeArchive = archive ?? cachedArchive;
  const showSavedFees =
    Boolean(activeArchive) &&
    isMainnet &&
    feeVisibility.hasAnyFeeDiscount &&
    (activeArchive?.estimatedFeesSavedUsd ?? 0) > 0;

  return (
    <Drawer
      open={Boolean(activeArchive) && open}
      onOpenChange={next => {
        if (!next) onDismiss();
      }}
      screenKey="rewards-recap"
    >
      <DrawerContent data-testid="rewards-recap-drawer">
        <DrawerHeader>
          <DrawerTitle>{t('rewardsRecapTitle', { number: activeArchive?.seasonNumber ?? 1 })}</DrawerTitle>
        </DrawerHeader>
        <DrawerDescription>{t('rewardsRecapSubtitle')}</DrawerDescription>
        {activeArchive && (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4">
            <DetailCard>
              <DetailRow label={t('rewardsRecapPeakTier')}>
                {formatRewardsTierLabel(activeArchive.peakTierId, t)}
              </DetailRow>
              <DetailRow label={t('rewardsRecapTotalPoints')}>
                <span className="tabular-nums">{formatRewardsPoints(activeArchive.totalPoints, privacyHidden)}</span>
              </DetailRow>
              <DetailRow label={t('rewardsRecapLongestStreak')}>
                {t('rewardsWeeksShort', { count: activeArchive.longestStreakWeeks })}
              </DetailRow>
              {showSavedFees && (
                <DetailRow label={t('rewardsEstFeesSavedLabel')} data-testid="rewards-recap-fees-saved">
                  <span className="tabular-nums">
                    {privacyHidden
                      ? PRIVACY_MASK
                      : formatUsdDisplay(activeArchive.estimatedFeesSavedUsd, {
                          separators: { group: numberSymbols.group, decimal: numberSymbols.decimal }
                        })}
                  </span>
                </DetailRow>
              )}
            </DetailCard>
          </div>
        )}
        <DrawerFooter>
          <Button onClick={onDismiss} className="w-full" data-testid="rewards-recap-dismiss-btn">
            {t('rewardsRecapDismissBtn')}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
};
