import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Card, Pill, SegmentedControl, StatusBadge, type Status } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import type { IPerpsTransfer, PerpsTransferStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsFundingPayment, PerpsUserFill } from 'lib/perps/types';
import { cn } from 'lib/ui/util';

import { formatSignedUsd } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';

type HistoryTab = 'fills' | 'funding' | 'orders' | 'transfers';

function transferStatusBadge(status: PerpsTransferStatus): Status {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'refunded':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function formatPriceAt(price: string): string {
  return formatUsdDisplay(price);
}

export const PerpsHistory: FC = () => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const { accountPublicKey, infoClient } = usePerpsRuntime();

  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const openOrders = activeBurner ? (burnerSnapshots[activeBurner.index]?.openOrders ?? []) : [];

  const [tab, setTab] = useState<HistoryTab>('fills');
  const [fills, setFills] = useState<PerpsUserFill[]>([]);
  const [funding, setFunding] = useState<PerpsFundingPayment[]>([]);
  const [transfers, setTransfers] = useState<IPerpsTransfer[]>([]);

  useEffect(() => {
    if (!accountPublicKey) return undefined;
    let cancelled = false;
    void Repo.perpsTransfers
      .where('accountId')
      .equals(accountPublicKey)
      .reverse()
      .sortBy('createdAt')
      .then(rows => {
        if (!cancelled) setTransfers(rows);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  useEffect(() => {
    if (!infoClient || !activeBurner) return undefined;
    const controller = new AbortController();
    const startMs = Math.max(0, Date.now() - 30 * 24 * 60 * 60 * 1000);

    void Promise.allSettled([
      infoClient.fetchUserFillsByTime(activeBurner.address, startMs, undefined, controller.signal),
      infoClient.fetchUserFunding(activeBurner.address, startMs, undefined, controller.signal)
    ]).then(([fillsRes, fundingRes]) => {
      if (controller.signal.aborted) return;
      if (fillsRes.status === 'fulfilled') setFills(fillsRes.value);
      if (fundingRes.status === 'fulfilled') setFunding(fundingRes.value);
    });

    return () => controller.abort();
  }, [activeBurner, infoClient]);

  const tabItems = useMemo(
    () => [
      { id: 'fills' as const, label: t('perpsHistoryTabFills') },
      { id: 'funding' as const, label: t('perpsHistoryTabFunding') },
      { id: 'orders' as const, label: t('perpsHistoryTabOrders') },
      { id: 'transfers' as const, label: t('perpsHistoryTabTransfers') }
    ],
    [t]
  );

  return (
    <SubPageLayout data-testid="perps-history" title={t('perpsHistoryTitle')} onBack={handleBack}>
      <SegmentedControl
        items={tabItems}
        value={tab}
        onChange={setTab}
        layout="fill"
        size="sm"
        accent="perps"
        aria-label={t('perpsHistoryTitle')}
      />

      {tab === 'fills' &&
        (fills.length === 0 ? (
          <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">{t('perpsHistoryEmpty')}</div>
        ) : (
          <div className="flex flex-col gap-2">
            {fills.map(fill => (
              <Card
                key={`${fill.tid}-${fill.oid}`}
                surface="fill"
                padding="tile"
                className="flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-row-title font-semibold text-ink">{fill.coin}</span>
                    <Pill size="xs" tone={fill.side === 'B' ? 'positive' : 'negative'}>
                      {fill.side === 'B' ? t('perpsLong') : t('perpsShort')}
                    </Pill>
                  </div>
                  <div className="text-caption text-muted tabular-nums">
                    {`${formatPrivateAmount(String(fill.sz), hideBalances)} · ${formatPriceAt(fill.px)}`}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end text-caption tabular-nums">
                  <span className="text-ink">
                    {t('perpsHistoryFillFee', { fee: formatPrivateAmount(formatUsdDisplay(fill.fee), hideBalances) })}
                  </span>
                  <span className="text-muted">
                    {t('perpsHistoryClosedPnl', {
                      pnl: formatPrivateAmount(formatSignedUsd(fill.closedPnl), hideBalances)
                    })}
                  </span>
                </div>
              </Card>
            ))}
          </div>
        ))}

      {tab === 'funding' &&
        (funding.length === 0 ? (
          <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">{t('perpsHistoryEmpty')}</div>
        ) : (
          <div className="flex flex-col gap-2">
            {funding.map(entry => {
              const positive = Number(entry.delta.usdc) >= 0;
              return (
                <Card
                  key={`${entry.hash}-${entry.time}`}
                  surface="fill"
                  padding="tile"
                  className="flex items-center justify-between gap-2"
                >
                  <span className="text-row-title font-semibold text-ink">{entry.delta.coin}</span>
                  <span
                    className={cn(
                      'text-value tabular-nums',
                      hideBalances ? 'text-muted' : positive ? 'text-positive-tint-ink' : 'text-negative-tint-ink'
                    )}
                  >
                    {formatPrivateAmount(formatSignedUsd(entry.delta.usdc), hideBalances)}
                  </span>
                </Card>
              );
            })}
          </div>
        ))}

      {tab === 'orders' &&
        (openOrders.length === 0 ? (
          <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">{t('perpsHistoryEmpty')}</div>
        ) : (
          <div className="flex flex-col gap-2">
            {openOrders.map(order => (
              <Card key={order.oid} surface="fill" padding="tile" className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-row-title font-semibold text-ink">{order.coin}</span>
                  <Pill size="xs" tone={order.side === 'B' ? 'positive' : 'negative'}>
                    {order.side === 'B' ? t('perpsLong') : t('perpsShort')}
                  </Pill>
                </div>
                <span className="text-body-sm text-ink tabular-nums">
                  {`${formatPrivateAmount(String(order.sz), hideBalances)} · ${formatPriceAt(order.triggerPx ?? order.limitPx)}`}
                </span>
              </Card>
            ))}
          </div>
        ))}

      {tab === 'transfers' &&
        (transfers.length === 0 ? (
          <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">{t('perpsHistoryEmpty')}</div>
        ) : (
          <div className="flex flex-col gap-2">
            {transfers.map(row => (
              <Card key={row.id} surface="fill" padding="tile" className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-row-title font-semibold text-ink">
                    {row.direction === 'deposit' ? t('perpsDeposit') : t('perpsWithdraw')}
                  </div>
                  <div className="text-caption text-muted">{row.rail}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="text-value text-ink tabular-nums">
                    {formatPrivateAmount(formatUsdDisplay(row.amountUsd), hideBalances)}
                  </span>
                  <StatusBadge status={transferStatusBadge(row.status)} size="sm" />
                </div>
              </Card>
            ))}
          </div>
        ))}
    </SubPageLayout>
  );
};
