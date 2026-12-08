import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, ErrorLine, Notice, Pill } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { usePredictionsStore } from 'lib/predictions/store';
import { decodeOutcome, outcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import {
  formatOutcomeCents,
  formatScalarValue,
  formatSharesCount,
  formatSignedPct,
  formatSignedUsd
} from './formatters';
import { usePredictionsRuntime } from './usePredictionsRuntime';

export interface PredictionsPositionDetailProps {
  encoding: number;
}

/**
 * Position detail & settlement receipt screen. Supports full Close/Sell (including
 * Close-Only Safe Mode), open order cancellation, and deep-link fallback to `SettledPositionReceipt`.
 */
export const PredictionsPositionDetail: FC<PredictionsPositionDetailProps> = ({ encoding }) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback('/predictions');

  const { closeOnly, accountPublicKey, venueClient, refreshSnapshot } = usePredictionsRuntime();
  const decoded = useMemo(() => decodeOutcome(encoding), [encoding]);

  const markets = usePredictionsStore(s => s.markets);
  const settledOutcomes = usePredictionsStore(s => s.settledOutcomes);
  const applySettledOutcomes = usePredictionsStore(s => s.applySettledOutcomes);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burners = usePredictionsStore(s => s.burners);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);

  const [cancelingOid, setCancelingOid] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [settledFillSummary, setSettledFillSummary] = useState<{
    encoding: number;
    shares: number;
    costBasisUsd: number;
  } | null>(null);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const snapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;

  const holding = useMemo(
    () => snapshot?.holdings.find(h => h.encoding === encoding && Number(h.shares) > 0),
    [encoding, snapshot]
  );

  const market = useMemo(
    () => (decoded ? markets.find(m => m.outcomeId === decoded.outcomeId) : undefined),
    [decoded, markets]
  );

  const settled = decoded ? (holding?.settled ?? settledOutcomes[decoded.outcomeId]) : undefined;

  // Query `settledOutcome` when deep-linked directly to an already-settled or closed position
  useEffect(() => {
    if (!decoded || settled || !venueClient) return undefined;
    const controller = new AbortController();
    void venueClient
      .fetchSettledOutcome(decoded.outcomeId, controller.signal)
      .then(result => {
        if (result && !controller.signal.aborted) {
          applySettledOutcomes({ [decoded.outcomeId]: result });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [applySettledOutcomes, decoded, settled, venueClient]);

  const matchingCoin = outcomeCoin(encoding);

  // Hydrate settled position fill summary (shares, cost basis, payout, net P&L)
  useEffect(() => {
    if (holding || !decoded || !activeBurner || typeof venueClient?.fetchUserFillsByTime !== 'function') {
      return undefined;
    }
    const controller = new AbortController();
    void venueClient
      .fetchUserFillsByTime(activeBurner.address, 0, undefined, controller.signal)
      .then(fills => {
        if (controller.signal.aborted) return;
        const coinFills = fills.filter(f => f.coin === matchingCoin).sort((a, b) => a.time - b.time);
        let qty = 0;
        let cost = 0;
        for (const f of coinFills) {
          const sz = Number(f.sz);
          const px = Number(f.px);
          if (!Number.isFinite(sz) || !Number.isFinite(px) || sz <= 0) continue;
          if (f.side === 'B') {
            qty += sz;
            cost += sz * px;
          } else if (qty > 0) {
            const sold = Math.min(qty, sz);
            cost -= cost * (sold / qty);
            qty -= sold;
          }
        }
        setSettledFillSummary(qty > 0 ? { encoding, shares: qty, costBasisUsd: cost } : null);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeBurner, decoded, encoding, holding, matchingCoin, venueClient]);

  if (!decoded) {
    return (
      <SubPageLayout
        data-testid="predictions-position-detail"
        title={t('predictionsPositionDetailTitle')}
        commandTitle={t('predictionsPositionDetailTitle')}
        onBack={handleBack}
      >
        <Card surface="fill" className="p-6 text-center text-body-sm text-muted">
          {t('predictionsOutcomeNotFound')}
        </Card>
      </SubPageLayout>
    );
  }

  const side = decoded.side;
  const sideLabel = market?.sideSpecs[side]?.shortLabel || (side === 0 ? t('predictionsYes') : t('predictionsNo'));
  const openOrders = (snapshot?.openOrders ?? []).filter(o => o.coin === matchingCoin);

  const handleCancelOrder = async (oid: number) => {
    if (!venueClient || !activeBurner || cancelingOid === oid) return;
    setCancelingOid(oid);
    setErrorMsg(null);
    try {
      await venueClient.cancelOrders({
        accountPublicKey,
        burnerIndex: activeBurner.index,
        burnerAddress: activeBurner.address,
        cancels: [{ outcomeId: decoded.outcomeId, side, oid }]
      });
      await refreshSnapshot(activeBurner.index);
    } catch {
      setErrorMsg(t('predictionsPositionActionFailed'));
    } finally {
      setCancelingOid(null);
    }
  };

  // SettledPositionReceipt fallback when no live shares remain or contract has settled
  if (!holding) {
    const settledPx = settled
      ? settled.settledPxBySide[side]
      : market
        ? side === 0
          ? market.yesPx
          : market.noPx
        : '0';
    const won = settled ? settled.winningSide === side || Number(settledPx) >= 0.99 : false;
    const scalarFraction = settled?.settleFractionSide0;

    return (
      <SubPageLayout
        data-testid="predictions-settled-receipt"
        title={t('predictionsSettledReceiptTitle')}
        commandTitle={t('predictionsSettledReceiptTitle')}
        onBack={handleBack}
        footer={
          <div className="grid w-full grid-cols-2 gap-2">
            <Button
              accent="predictions"
              size="lg"
              title={t('predictionsBackToMarkets')}
              onClick={() => navigate('/predictions')}
            />
            <Button
              variant={ButtonVariant.Secondary}
              size="lg"
              title={t('predictionsHistoryTitle')}
              onClick={() => navigate('/predictions/history')}
            />
          </div>
        }
      >
        <Card surface="fill" padding="none" className="flex flex-col gap-3 border border-hairline p-4">
          <div className="flex items-center justify-between gap-2">
            <Pill size="sm" tone={won ? 'positive' : settled ? 'neutral' : 'warning'}>
              {settled
                ? won
                  ? t('predictionsOutcomeWon')
                  : t('predictionsOutcomeResolved')
                : t('predictionsNoActivePosition')}
            </Pill>
            <span
              className={cn(
                'rounded-full px-2.5 py-0.5 text-badge font-semibold',
                side === 0
                  ? 'bg-predictions-yes-bg text-predictions-yes-on'
                  : 'bg-predictions-no-bg text-predictions-no-on'
              )}
            >
              {sideLabel}
            </span>
          </div>

          <div className="text-row-title font-bold text-ink">
            {market?.title ?? t('predictionsOutcomeFallbackTitle', { id: decoded.outcomeId })}
          </div>

          {settledFillSummary?.encoding === encoding && settledFillSummary.shares > 0 && (
            <div className="grid grid-cols-2 gap-3 border-t border-hairline pt-3 text-body-sm tabular-nums">
              <div className="flex flex-col">
                <span className="text-caption text-muted">{t('predictionsSettledSharesLabel')}</span>
                <span className="font-semibold text-ink">{formatSharesCount(settledFillSummary.shares)}</span>
              </div>
              <div className="flex flex-col">
                <span className="text-caption text-muted">{t('predictionsCostBasisLabel')}</span>
                <span className="font-semibold text-ink">
                  {formatUsdDisplay(settledFillSummary.costBasisUsd.toFixed(2))}
                </span>
              </div>
              {(() => {
                const payoutUsd = settledFillSummary.shares * Number(settledPx);
                const netPnlUsd = payoutUsd - settledFillSummary.costBasisUsd;
                return (
                  <>
                    <div className="flex flex-col">
                      <span className="text-caption text-muted">{t('predictionsSettledPayoutLabel')}</span>
                      <span className="font-bold text-ink">{formatUsdDisplay(payoutUsd.toFixed(2))}</span>
                    </div>
                    <div className="flex flex-col">
                      <span className="text-caption text-muted">{t('predictionsRealizedPnlLabel')}</span>
                      <span
                        className={cn(
                          'font-bold',
                          netPnlUsd > 0
                            ? 'text-positive-tint-ink'
                            : netPnlUsd < 0
                              ? 'text-negative-tint-ink'
                              : 'text-muted'
                        )}
                      >
                        {formatSignedUsd(netPnlUsd)}
                      </span>
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {settled && (
            <div className="flex flex-col gap-2 border-t border-hairline pt-3 text-body-sm tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-muted">{t('predictionsFinalSettlementPrice')}</span>
                <span className="font-bold text-ink">{formatUsdDisplay(Number(settledPx).toFixed(2))}</span>
              </div>
              {typeof settled.settledAt === 'number' && Number.isFinite(settled.settledAt) && (
                <div className="flex items-center justify-between">
                  <span className="text-muted">{t('predictionsSettledAtLabel')}</span>
                  <span className="font-semibold text-ink">
                    {new Date(settled.settledAt).toLocaleDateString(locale)}
                  </span>
                </div>
              )}
              {typeof scalarFraction === 'number' && market?.scalarBounds?.isScalar && (
                <div className="flex items-center justify-between">
                  <span className="text-muted">{t('predictionsScalarSettleSplit')}</span>
                  <span className="font-semibold text-ink">{`${Math.round(scalarFraction * 100)}%`}</span>
                </div>
              )}
              <p className="text-caption text-muted">{t('predictionsSettledAutoUsdcNote')}</p>
            </div>
          )}
        </Card>
      </SubPageLayout>
    );
  }

  const markPxStr = settled
    ? settled.settledPxBySide[side]
    : market
      ? side === 0
        ? market.yesPx
        : market.noPx
      : holding.markPx;
  const sharesNum = Number(holding.shares);
  const computedVal = sharesNum * Number(markPxStr);
  const valNum = Number.isFinite(computedVal) ? computedVal : Number(holding.marketValueUsd);
  const entryNum = holding.entryNtlUsd !== undefined ? Number(holding.entryNtlUsd) : NaN;
  const hasEntry = Number.isFinite(entryNum) && entryNum > 0;
  const avgEntryPx = hasEntry && sharesNum > 0 ? entryNum / sharesNum : null;
  const unrealizedPnl = hasEntry && Number.isFinite(valNum) ? valNum - entryNum : 0;
  const roiPct = hasEntry && entryNum > 0 ? (unrealizedPnl / entryNum) * 100 : null;

  return (
    <SubPageLayout
      data-testid="predictions-position-detail"
      title={t('predictionsPositionDetailTitle')}
      commandTitle={t('predictionsPositionDetailTitle')}
      onBack={handleBack}
      footer={
        <div className={cn('grid w-full gap-2', closeOnly ? 'grid-cols-1' : 'grid-cols-2')}>
          <Button
            accent="predictions"
            size="lg"
            data-testid="predictions-position-sell-btn"
            title={t('predictionsSellCloseCta')}
            onClick={() => navigate(`/predictions/trade/${decoded.outcomeId}?side=${side}&action=sell`)}
          />
          {!closeOnly && (
            <Button
              variant={ButtonVariant.Secondary}
              size="lg"
              data-testid="predictions-position-buy-more-btn"
              title={t('predictionsBuyMoreCta')}
              onClick={() => navigate(`/predictions/trade/${decoded.outcomeId}?side=${side}&action=buy`)}
            />
          )}
        </div>
      }
    >
      {closeOnly && (
        <Notice tone="warning" title={t('predictionsCloseOnlyBannerTitle')}>
          {t('predictionsCloseOnlySellOnlyHint')}
        </Notice>
      )}

      <Card surface="fill" padding="none" className="flex flex-col gap-3 border border-hairline p-4">
        <div className="flex items-center justify-between gap-2">
          <span
            className={cn(
              'rounded-full px-2.5 py-0.5 text-badge font-semibold',
              side === 0
                ? 'bg-predictions-yes-bg text-predictions-yes-on'
                : 'bg-predictions-no-bg text-predictions-no-on'
            )}
          >
            {sideLabel}
          </span>
          {settled && (
            <Pill size="sm" tone="positive">
              {t('predictionsSettledBadge')}
            </Pill>
          )}
        </div>

        <button
          type="button"
          onClick={() => navigate(`/predictions/event/${decoded.outcomeId}`)}
          className="flex w-full items-center justify-between gap-2 text-left text-title-section font-bold text-ink hover:underline"
        >
          <span className="min-w-0 flex-1">
            {market?.title ?? t('predictionsOutcomeFallbackTitle', { id: decoded.outcomeId })}
          </span>
          <Icon name={IconName.ChevronRight} size="xs" className="shrink-0 text-muted" />
        </button>

        <div className="grid grid-cols-2 gap-3 border-t border-hairline pt-3 tabular-nums">
          <div className="flex flex-col">
            <span className="text-caption text-muted">{t('predictionsSharesLabel')}</span>
            <span className="text-value font-bold text-ink">{formatSharesCount(holding.shares)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-caption text-muted">{t('predictionsCurrentValue')}</span>
            <span className="text-value font-bold text-ink">{formatUsdDisplay(valNum.toFixed(2))}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-caption text-muted">{t('predictionsMarkPrice')}</span>
            <span className="text-body-sm font-semibold text-ink">{formatOutcomeCents(markPxStr, locale)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-caption text-muted">{t('predictionsMaxPayout')}</span>
            <span className="text-body-sm font-semibold text-ink">{formatUsdDisplay(sharesNum.toFixed(2))}</span>
          </div>
          {avgEntryPx !== null && (
            <>
              <div className="flex flex-col">
                <span className="text-caption text-muted">{t('predictionsAvgEntry')}</span>
                <span className="text-body-sm font-semibold text-ink">{formatOutcomeCents(avgEntryPx, locale)}</span>
              </div>
              <div className="flex flex-col">
                <span className="text-caption text-muted">{t('predictionsUnrealizedPnl')}</span>
                <span
                  className={cn(
                    'text-body-sm font-bold',
                    unrealizedPnl > 0
                      ? 'text-positive-tint-ink'
                      : unrealizedPnl < 0
                        ? 'text-negative-tint-ink'
                        : 'text-muted'
                  )}
                >
                  {roiPct !== null && unrealizedPnl !== 0
                    ? `${formatSignedUsd(unrealizedPnl)} (${formatSignedPct(roiPct)})`
                    : formatSignedUsd(unrealizedPnl)}
                </span>
              </div>
            </>
          )}
        </div>

        {market?.scalarBounds?.isScalar && (
          <div className="border-t border-hairline pt-2 text-caption text-muted">
            {t('predictionsScalarRangeLabel', {
              low: formatScalarValue(market.scalarBounds.low, market.scalarBounds.unit),
              high: formatScalarValue(market.scalarBounds.high, market.scalarBounds.unit)
            })}
          </div>
        )}
      </Card>

      {openOrders.length > 0 && (
        <section className="flex flex-col gap-2">
          <div className="text-title-section font-bold text-ink">{t('predictionsOpenOrdersTitle')}</div>
          {openOrders.map(order => (
            <Card
              key={order.oid}
              surface="fill"
              padding="tile"
              className="flex items-center justify-between gap-2 border border-hairline"
            >
              <div className="min-w-0 text-body-sm text-ink tabular-nums">
                {`${order.side === 'B' ? t('predictionsBuy') : t('predictionsSell')} ${order.sz} @ ${formatOutcomeCents(order.limitPx, locale)}`}
              </div>
              <Button
                variant={ButtonVariant.Destructive}
                size="sm"
                className="border border-hairline bg-page hover:bg-fill-pressed"
                isLoading={cancelingOid === order.oid}
                title={t('predictionsCancelOrder')}
                onClick={() => void handleCancelOrder(order.oid)}
              />
            </Card>
          ))}
        </section>
      )}

      <ErrorLine errorId="predictionsPositionActionFailed">{errorMsg}</ErrorLine>
    </SubPageLayout>
  );
};
