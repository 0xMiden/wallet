import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant, ErrorLine, Pill } from 'components/ui';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import type { PerpsMarket, PerpsOpenOrder } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface OpenOrdersDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orders: readonly PerpsOpenOrder[];
  markets: readonly PerpsMarket[];
  onCancelOrder: (assetIndex: number, oid: number) => Promise<void>;
}

/**
 * Active open and trigger orders drawer allowing one-tap cancellation even in Close-Only Safe Mode.
 */
export const OpenOrdersDrawer: FC<OpenOrdersDrawerProps> = ({ open, onOpenChange, orders, markets, onCancelOrder }) => {
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const [cancellingOid, setCancellingOid] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const assetIndexForCoin = (coin: string): number => markets.find(m => m.coin === coin)?.assetIndex ?? 0;

  const handleCancel = async (order: PerpsOpenOrder) => {
    setErrorMessage(null);
    setCancellingOid(order.oid);
    try {
      await onCancelOrder(assetIndexForCoin(order.coin), order.oid);
    } catch {
      setErrorMessage(t('perpsCancelOrderFailed'));
    } finally {
      setCancellingOid(null);
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-open-orders">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsOpenOrders')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto px-4 pb-6">
          <ErrorLine errorId="perpsCancelOrderFailed">{errorMessage}</ErrorLine>

          {orders.length === 0 ? (
            <div className="rounded-2xl bg-fill p-4 text-center text-body-sm text-muted">{t('perpsNoOpenOrders')}</div>
          ) : (
            orders.map(order => (
              <div
                key={order.oid}
                className="flex items-center justify-between gap-3 rounded-2xl border border-hairline bg-fill p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-row-title font-semibold text-ink">{order.coin}</span>
                    <Pill size="xs" tone={order.side === 'B' ? 'positive' : 'negative'}>
                      {order.side === 'B' ? t('perpsLong') : t('perpsShort')}
                    </Pill>
                    {order.reduceOnly && (
                      <Pill size="xs" tone="neutral">
                        {t('perpsReduceOnlyTag')}
                      </Pill>
                    )}
                  </div>
                  <div className="mt-0.5 text-caption text-muted tabular-nums">
                    {`${formatPrivateAmount(String(order.sz), hideBalances)} @ ${order.triggerPx ?? order.limitPx}`}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={ButtonVariant.Secondary}
                  title={t('perpsCancelOrder')}
                  isLoading={cancellingOid === order.oid}
                  data-testid={`perps-cancel-order-${order.oid}`}
                  onClick={() => void handleCancel(order)}
                />
              </div>
            ))
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
};
