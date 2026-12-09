import React, { FC, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ErrorLine, Notice } from 'components/ui';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import { computeMarketLimitPrice, quantizePerpsSize } from 'lib/perps/precision';
import type { AssetPosition, PerpsMarket } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface ReversePositionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  market: PerpsMarket;
  position: AssetPosition['position'];
  markPrice: string;
  slippageBps: number;
  closeOnly: boolean;
  feedStale: boolean;
  exchangeClient: PerpsExchangeClient | null;
  onSuccess: () => void | Promise<void>;
}

export const ReversePositionDrawer: FC<ReversePositionDrawerProps> = ({
  open,
  onOpenChange,
  accountPublicKey,
  burnerIndex,
  burnerAddress,
  market,
  position,
  markPrice,
  slippageBps,
  closeOnly,
  feedStale,
  exchangeClient,
  onSuccess
}) => {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const absSizeBn = new BigNumber(position.szi).abs();
  const targetBuy = Number(position.szi) < 0;
  const targetSideLabel = targetBuy ? t('perpsLong') : t('perpsShort');
  const reverseSize = absSizeBn.isFinite() ? quantizePerpsSize(absSizeBn.times(2), market.szDecimals) : '0';
  const displaySize = absSizeBn.isFinite() ? quantizePerpsSize(absSizeBn, market.szDecimals) : '0';
  const blocked = closeOnly || feedStale;

  const handleReverse = async () => {
    if (!exchangeClient || blocked || submitting || Number(reverseSize) <= 0) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const price = computeMarketLimitPrice(markPrice, targetBuy, slippageBps, market.szDecimals);
      await exchangeClient.placeOrder({
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        orders: [
          {
            asset: market.assetIndex,
            coin: market.coin,
            isBuy: targetBuy,
            price,
            size: reverseSize,
            reduceOnly: false,
            orderType: { limit: { tif: 'FrontendMarket' } }
          }
        ],
        grouping: 'na'
      });
      await onSuccess();
      onOpenChange(false);
    } catch {
      setErrorMsg(t('perpsPositionActionFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-reverse-position">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsReverseDrawerTitle', { coin: market.coin })}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          {closeOnly && (
            <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
              {t('perpsReverseBlockedCloseOnly')}
            </Notice>
          )}
          {!closeOnly && feedStale && (
            <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
              {t('perpsStaleOpenBlocked')}
            </Notice>
          )}

          <p className="text-body-sm text-muted">
            {t('perpsReverseDescription', {
              size: displaySize,
              coin: market.coin
            })}
          </p>

          <ErrorLine errorId="perpsPositionActionFailed">{errorMsg}</ErrorLine>

          <Button
            accent="perps"
            title={t('perpsReverseConfirmCta', { side: targetSideLabel })}
            isLoading={submitting}
            disabled={blocked || !exchangeClient || submitting || Number(reverseSize) <= 0}
            data-testid="perps-reverse-drawer-submit"
            onClick={() => void handleReverse()}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
