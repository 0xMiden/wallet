import React, { FC, useMemo, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Button, ErrorLine, SegmentedControl } from 'components/ui';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import { computeMarketLimitPrice, quantizePerpsSize } from 'lib/perps/precision';
import type { AssetPosition, PerpsMarket } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { formatPctBadge } from './formatters';

export interface ClosePositionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  market: PerpsMarket;
  position: AssetPosition['position'];
  markPrice: string;
  slippageBps: number;
  exchangeClient: PerpsExchangeClient | null;
  onSuccess: () => void | Promise<void>;
}

const PCT_FRACTIONS = ['0.25', '0.5', '0.75', '1'] as const;

export const ClosePositionDrawer: FC<ClosePositionDrawerProps> = ({
  open,
  onOpenChange,
  accountPublicKey,
  burnerIndex,
  burnerAddress,
  market,
  position,
  markPrice,
  slippageBps,
  exchangeClient,
  onSuccess
}) => {
  const { t } = useTranslation();
  const [fraction, setFraction] = useState<(typeof PCT_FRACTIONS)[number]>('1');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const items = useMemo(() => PCT_FRACTIONS.map(val => ({ id: val, label: formatPctBadge(Number(val)) })), []);

  const absSizeBn = useMemo(() => new BigNumber(position.szi).abs(), [position.szi]);
  const closeSize = useMemo(
    () => (absSizeBn.isFinite() ? quantizePerpsSize(absSizeBn.times(fraction), market.szDecimals) : '0'),
    [absSizeBn, fraction, market.szDecimals]
  );

  const handleClose = async () => {
    if (!exchangeClient || submitting || Number(closeSize) <= 0) return;
    setSubmitting(true);
    setErrorMsg(null);
    const isBuy = Number(position.szi) < 0;
    try {
      const price = computeMarketLimitPrice(markPrice, isBuy, slippageBps, market.szDecimals);
      await exchangeClient.placeOrder({
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        orders: [
          {
            asset: market.assetIndex,
            coin: market.coin,
            isBuy,
            price,
            size: closeSize,
            reduceOnly: true,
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
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-close-position">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsCloseDrawerTitle', { coin: market.coin })}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <SegmentedControl
            items={items}
            value={fraction}
            onChange={setFraction}
            layout="fill"
            size="md"
            accent="perps"
            aria-label={t('perpsCloseDrawerTitle', { coin: market.coin })}
          />

          <ErrorLine errorId="perpsPositionActionFailed">{errorMsg}</ErrorLine>

          <Button
            accent="perps"
            title={t('perpsCloseConfirmCta', {
              pct: Math.round(Number(fraction) * 100),
              size: closeSize,
              coin: market.coin
            })}
            isLoading={submitting}
            disabled={!exchangeClient || submitting || Number(closeSize) <= 0}
            data-testid="perps-close-drawer-submit"
            onClick={() => void handleClose()}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
