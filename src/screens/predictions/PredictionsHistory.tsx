import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Card, Pill, SegmentedControl, StatusBadge, type Status } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import type { IPredictionsTransfer, PredictionsTransferStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PerpsUserFill } from 'lib/predictions/types';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import { formatOutcomeCents, formatSharesCount, formatSignedUsd } from './formatters';
import { usePredictionsRuntime } from './usePredictionsRuntime';

type HistoryTab = 'trades' | 'transfers';

function transferStatusBadge(status: PredictionsTransferStatus): Status {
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

/**
 * Predictions trade fills, settlements, and funding transfer ledger.
 */
export const PredictionsHistory: FC = () => {
  const { t, i18n } = useTranslation();
  const hideBalances = useHideBalances();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback('/markets/predictions');

  const { accountPublicKey, venueClient } = usePredictionsRuntime();
  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const markets = usePredictionsStore(s => s.markets);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const marketById = useMemo(() => new Map(markets.map(m => [m.outcomeId, m])), [markets]);

  const [tab, setTab] = useState<HistoryTab>('trades');
  const [fills, setFills] = useState<PerpsUserFill[]>([]);
  const [transfers, setTransfers] = useState<IPredictionsTransfer[]>([]);

  useEffect(() => {
    setTransfers([]);
    if (!accountPublicKey) return undefined;
    let cancelled = false;
    void Repo.predictionsTransfers
      .where('accountId')
      .equals(accountPublicKey)
      .reverse()
      .sortBy('createdAt')
      .then(rows => {
        if (!cancelled) setTransfers(rows);
      })
      .catch(() => {
        if (!cancelled) setTransfers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  const burnerAddress = activeBurner?.address;
  useEffect(() => {
    setFills([]);
    if (!venueClient || !burnerAddress) return undefined;
    const controller = new AbortController();
    const startMs = Math.max(0, Date.now() - 30 * 24 * 60 * 60 * 1000);
    void venueClient
      .fetchUserFillsByTime(burnerAddress, startMs, undefined, controller.signal)
      .then(list => {
        if (!controller.signal.aborted) {
          setFills(list.filter(f => parseOutcomeCoin(f.coin) !== null));
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [burnerAddress, venueClient]);

  const tabItems = useMemo(
    () => [
      { id: 'trades' as const, label: t('predictionsHistoryTabTrades') },
      { id: 'transfers' as const, label: t('predictionsHistoryTabTransfers') }
    ],
    [t]
  );

  return (
    <SubPageLayout
      data-testid="predictions-history"
      title={t('predictionsHistoryTitle')}
      commandTitle={t('predictionsHistoryTitle')}
      onBack={handleBack}
    >
      <SegmentedControl items={tabItems} value={tab} onChange={setTab} layout="fill" size="sm" accent="predictions" />

      {tab === 'trades' &&
        (fills.length === 0 ? (
          <Card surface="fill" className="p-6 text-center text-body-sm text-muted">
            {t('predictionsHistoryEmpty')}
          </Card>
        ) : (
          <div className="flex flex-col gap-2">
            {fills.map(fill => {
              const parsed = parseOutcomeCoin(fill.coin);
              const market = parsed ? marketById.get(parsed.outcomeId) : undefined;
              const sideLabel =
                market?.sideSpecs[parsed?.side ?? 0]?.shortLabel ||
                (parsed?.side === 0 ? t('predictionsYes') : t('predictionsNo'));
              const pnl = Number(fill.closedPnl);

              return (
                <Card
                  key={`${fill.tid}-${fill.oid}`}
                  surface="fill"
                  padding="tile"
                  className="flex items-center justify-between gap-2 border border-hairline"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <Pill size="tag" tone={fill.side === 'B' ? 'positive' : 'negative'}>
                        {`${fill.side === 'B' ? t('predictionsBuy') : t('predictionsSell')} ${sideLabel}`}
                      </Pill>
                    </div>
                    <div className="mt-1 truncate text-row-title font-semibold text-ink">
                      {market?.title ?? fill.coin}
                    </div>
                    <div className="text-caption text-muted tabular-nums">
                      {`${formatPrivateAmount(formatSharesCount(fill.sz), hideBalances)} @ ${formatOutcomeCents(fill.px, locale)}`}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end tabular-nums">
                    {Number.isFinite(pnl) && Math.abs(pnl) > 0 && (
                      <span className="text-body-sm font-semibold text-ink">
                        {formatPrivateAmount(formatSignedUsd(pnl), hideBalances)}
                      </span>
                    )}
                    <span className="text-badge text-muted">{new Date(fill.time).toLocaleDateString(locale)}</span>
                  </div>
                </Card>
              );
            })}
          </div>
        ))}

      {tab === 'transfers' &&
        (transfers.length === 0 ? (
          <Card surface="fill" className="p-6 text-center text-body-sm text-muted">
            {t('predictionsHistoryEmpty')}
          </Card>
        ) : (
          <div className="flex flex-col gap-2">
            {transfers.map(row => (
              <Card
                key={row.id}
                surface="fill"
                padding="tile"
                className="flex items-center justify-between gap-2 border border-hairline"
              >
                <div className="min-w-0">
                  <div className="text-row-title font-semibold text-ink tabular-nums">
                    {`${row.direction === 'deposit' ? t('predictionsDeposit') : t('predictionsWithdraw')} ${formatPrivateAmount(formatUsdDisplay(row.amountUsd), hideBalances)}`}
                  </div>
                  <div className="text-caption text-muted">
                    {row.substage === 'awaiting-hypercore-sweep'
                      ? t('predictionsAwaitingSweep')
                      : row.rail === 'near-intents'
                        ? t('predictionsFundingRailNear')
                        : t('predictionsFundingRailCctp')}
                  </div>
                </div>
                <StatusBadge status={transferStatusBadge(row.status)} size="sm" />
              </Card>
            ))}
          </div>
        ))}
    </SubPageLayout>
  );
};
