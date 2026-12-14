import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { AmountInput } from 'components/AmountInput';
import { Button, Card, ErrorLine, SegmentedControl } from 'components/ui';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { AssetPosition, PerpsMarket } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface AddRemoveMarginDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  market: PerpsMarket;
  position: AssetPosition['position'];
  exchangeClient: PerpsExchangeClient | null;
  onSuccess: () => void | Promise<void>;
}

export const AddRemoveMarginDrawer: FC<AddRemoveMarginDrawerProps> = ({
  open,
  onOpenChange,
  accountPublicKey,
  burnerIndex,
  burnerAddress,
  market,
  position,
  exchangeClient,
  onSuccess
}) => {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'add' | 'remove'>('add');
  const [amountStr, setAmountStr] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const items = useMemo(
    () => [
      { id: 'add' as const, label: t('perpsMarginAddTab') },
      { id: 'remove' as const, label: t('perpsMarginRemoveTab') }
    ],
    [t]
  );

  const amountNum = Number(amountStr);
  const valid = Number.isFinite(amountNum) && amountNum > 0;

  const handleSubmit = async () => {
    if (!exchangeClient || !valid || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    const isBuy = Number(position.szi) > 0;
    const microUsd = Math.round(amountNum * 1_000_000) * (mode === 'add' ? 1 : -1);
    try {
      await exchangeClient.updateIsolatedMargin(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        market.assetIndex,
        isBuy,
        microUsd
      );
      await onSuccess();
      onOpenChange(false);
    } catch {
      setErrorMsg(t('perpsPositionActionFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-adjust-margin">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsMarginDrawerTitle', { coin: market.coin })}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-3 px-4 pb-6">
          <SegmentedControl
            items={items}
            value={mode}
            onChange={setMode}
            layout="fill"
            size="sm"
            accent="perps"
            aria-label={t('perpsMarginDrawerTitle', { coin: market.coin })}
          />

          <Card surface="fill" padding="tile" className="border border-hairline">
            <AmountInput
              value={amountStr}
              preservePrecision
              decimalsLimit={6}
              size="compact"
              prefix="$"
              accent="perps"
              placeholder={t('perpsPricePlaceholder')}
              label={t('perpsMarginAmountLabel')}
              aria-label={t('perpsMarginAmountLabel')}
              data-testid="perps-margin-amount-input"
              onValueChange={value => setAmountStr(value ?? '')}
            />
          </Card>

          <ErrorLine errorId="perpsPositionActionFailed">{errorMsg}</ErrorLine>

          <Button
            accent="perps"
            title={t('perpsMarginConfirmCta')}
            isLoading={submitting}
            disabled={!exchangeClient || !valid || submitting}
            data-testid="perps-margin-drawer-submit"
            onClick={() => void handleSubmit()}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
