import React, { FC, useMemo, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ErrorLine, Notice } from 'components/ui';
import type { PerpsExchangeClient, PlaceOrderLegInput } from 'lib/perps/exchange-client';
import { validateTpSl } from 'lib/perps/margin';
import { computeMarketLimitPrice, quantizePerpsPrice, quantizePerpsSize } from 'lib/perps/precision';
import type { AssetPosition, PerpsMarket } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface EditTpSlDrawerProps {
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

export const EditTpSlDrawer: FC<EditTpSlDrawerProps> = ({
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
  const [tpStr, setTpStr] = useState('');
  const [slStr, setSlStr] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isLong = Number(position.szi) > 0;
  const absSizeBn = new BigNumber(position.szi).abs();
  const absSize = absSizeBn.isFinite() ? quantizePerpsSize(absSizeBn, market.szDecimals) : '0';
  const referencePrice = Number.isFinite(Number(markPrice)) && Number(markPrice) > 0 ? markPrice : position.entryPx;
  const validation = useMemo(
    () =>
      validateTpSl({
        isLong,
        entryOrMarkPrice: referencePrice,
        liqPrice: position.liquidationPx,
        takeProfit: tpStr,
        stopLoss: slStr
      }),
    [isLong, position.liquidationPx, referencePrice, slStr, tpStr]
  );

  const hasAny = tpStr.trim() !== '' || slStr.trim() !== '';

  const handleSave = async () => {
    if (!exchangeClient || !hasAny || !validation.valid || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    const szDecimals = market.szDecimals;
    const isBuy = !isLong;
    const orders: PlaceOrderLegInput[] = [];

    try {
      if (tpStr.trim() !== '') {
        const tpPx = quantizePerpsPrice(tpStr, szDecimals);
        orders.push({
          asset: market.assetIndex,
          coin: market.coin,
          isBuy,
          price: computeMarketLimitPrice(tpPx, isBuy, slippageBps, szDecimals),
          size: absSize,
          reduceOnly: true,
          orderType: { trigger: { isMarket: true, triggerPx: tpPx, tpsl: 'tp' } }
        });
      }
      if (slStr.trim() !== '') {
        const slPx = quantizePerpsPrice(slStr, szDecimals);
        orders.push({
          asset: market.assetIndex,
          coin: market.coin,
          isBuy,
          price: computeMarketLimitPrice(slPx, isBuy, slippageBps, szDecimals),
          size: absSize,
          reduceOnly: true,
          orderType: { trigger: { isMarket: true, triggerPx: slPx, tpsl: 'sl' } }
        });
      }

      const res = await exchangeClient.placeOrder({
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        orders,
        grouping: 'positionTpsl'
      });
      await onSuccess();
      if (res?.partialErrors?.length) {
        setErrorMsg(t('perpsPositionActionFailed'));
        return;
      }
      onOpenChange(false);
    } catch {
      setErrorMsg(t('perpsPositionActionFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-edit-tpsl">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsTpSlDrawerTitle', { coin: market.coin })}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-3 px-4 pb-6">
          <label className="flex flex-col gap-1">
            <span className="text-label text-muted">{t('perpsTpLabel')}</span>
            <input
              type="text"
              inputMode="decimal"
              value={tpStr}
              placeholder={t('perpsPricePlaceholder')}
              data-testid="perps-edit-tp-input"
              onChange={e => setTpStr(e.target.value)}
              className="h-11 rounded-xl border border-hairline bg-fill px-3 text-value text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-label text-muted">{t('perpsSlLabel')}</span>
            <input
              type="text"
              inputMode="decimal"
              value={slStr}
              placeholder={t('perpsPricePlaceholder')}
              data-testid="perps-edit-sl-input"
              onChange={e => setSlStr(e.target.value)}
              className="h-11 rounded-xl border border-hairline bg-fill px-3 text-value text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
            />
          </label>

          {!validation.valid && (validation.tpError || validation.slError) && (
            <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
              {t((validation.slError ?? validation.tpError) as string)}
            </Notice>
          )}

          <ErrorLine errorId="perpsPositionActionFailed">{errorMsg}</ErrorLine>

          <Button
            accent="perps"
            title={t('perpsTpSlConfirmCta')}
            isLoading={submitting}
            disabled={!exchangeClient || !hasAny || !validation.valid || submitting || Number(absSize) <= 0}
            data-testid="perps-tpsl-drawer-submit"
            onClick={() => void handleSave()}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
