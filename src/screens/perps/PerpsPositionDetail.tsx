import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { Button, ButtonVariant, Card, MetricCard, Notice, Pill, PositionHealthBar } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { classifyPositionHealth, computeDistanceToLiqPct, lookupPerpsMid } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { HistoryAction, navigate } from 'lib/woozie';
import { AlertBellButton } from 'screens/alerts/AlertBellButton';
import { CrossMarginRescueDrawer } from 'screens/alerts/CrossMarginRescueDrawer';
import { QuickAlertDrawer } from 'screens/alerts/QuickAlertDrawer';
import { useAlertLocation } from 'screens/alerts/useAlertLocation';

import { AddRemoveMarginDrawer } from './AddRemoveMarginDrawer';
import { ClosePositionDrawer } from './ClosePositionDrawer';
import { EditTpSlDrawer } from './EditTpSlDrawer';
import { formatLeverageBadge, formatSignedPct, formatSignedUsd } from './formatters';
import { PnLShareCard } from './PnLShareCard';
import { ReversePositionDrawer } from './ReversePositionDrawer';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

export interface PerpsPositionDetailProps {
  coin: string;
}

/**
 * Open Perpetuals position cockpit with health telemetry, Close, Reverse, Margin adjustment,
 * TP/SL editing, and privacy-preserving Canvas2D PnL sharing.
 */
export const PerpsPositionDetail: FC<PerpsPositionDetailProps> = ({ coin }) => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const { closeOnly, accountPublicKey, exchangeClient, refreshSnapshot } = usePerpsRuntime();
  const command = useFlowPresentation() === 'command';
  const hideBalances = useHideBalances();

  const markets = usePerpsStore(state => state.markets);
  const mids = usePerpsStore(state => state.mids);
  const slippageBps = usePerpsStore(state => state.slippageBps);
  const feedStale = usePerpsStore(state => state.feedStale);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);

  const [closeOpen, setCloseOpen] = useState(false);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [marginOpen, setMarginOpen] = useState(false);
  const [tpSlOpen, setTpSlOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [alertDrawerOpen, setAlertDrawerOpen] = useState(false);
  const [rescueOpen, setRescueOpen] = useState(false);

  const location = useAlertLocation();
  const walletAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const alertScope = buildAlertScopeKey(walletAccountPublicKey, getEffectiveNetworkName());
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const markInboxRead = useAlertsStore(s => s.markInboxRead);
  const handledActionRef = useRef<string | null>(null);

  const activeCoinRules = useMemo(
    () =>
      (rulesByScope[alertScope] ?? []).filter(
        r =>
          r.status === 'active' &&
          ((r.kind === 'perps_price_target' && r.params.coin.toUpperCase() === coin.toUpperCase()) ||
            (r.kind === 'perps_pct_move_24h' && r.params.coin.toUpperCase() === coin.toUpperCase()))
      ),
    [alertScope, coin, rulesByScope]
  );

  const market = useMemo(
    () => markets.find(m => m.coin === coin) ?? markets.find(m => m.coin.toUpperCase() === coin.toUpperCase()),
    [coin, markets]
  );
  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const snapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const position = useMemo(
    () =>
      (
        snapshot?.clearinghouse?.assetPositions.find(p => p.position.coin === coin) ??
        snapshot?.clearinghouse?.assetPositions.find(p => p.position.coin.toUpperCase() === coin.toUpperCase())
      )?.position,
    [coin, snapshot]
  );
  const resolvedCoin = market?.coin ?? position?.coin ?? coin;

  useRefreshBurnerSnapshot(activeBurner?.index, refreshSnapshot);

  const sziNum = Number(position?.szi);
  useEffect(() => {
    const rawRoute = `${location.pathname}${location.search ?? ''}`;
    const parsed = parseAlertDeepLink(rawRoute);
    if (parsed.alertId) {
      markInboxRead(alertScope, parsed.alertId);
    }
    if (!position || !market || !activeBurner || !Number.isFinite(sziNum) || sziNum === 0) return;
    if (!parsed.action || handledActionRef.current === rawRoute) return;
    handledActionRef.current = rawRoute;

    if (parsed.action === 'close') {
      setCloseOpen(true);
    } else if (parsed.action === 'tpsl') {
      setTpSlOpen(true);
    } else if (parsed.action === 'add-margin') {
      if (position.leverage.type === 'isolated') {
        setMarginOpen(true);
      } else {
        setRescueOpen(true);
      }
    }
    navigate(location.pathname, HistoryAction.Replace);
  }, [activeBurner, alertScope, location.pathname, location.search, market, markInboxRead, position, sziNum]);

  if (!position || !market || !activeBurner || !Number.isFinite(sziNum) || sziNum === 0) {
    return (
      <SubPageLayout
        data-testid="perps-position"
        data-coin={coin}
        title={t('perpsPositionTitle', { coin })}
        onBack={handleBack}
      >
        <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">
          {t('perpsPositionNotFound', { coin })}
        </div>
      </SubPageLayout>
    );
  }

  const isLong = sziNum > 0;
  const markPx = lookupPerpsMid(mids, resolvedCoin, coin) ?? market.markPx;
  const pnl = Number(position.unrealizedPnl);
  const roePct = Number(position.returnOnEquity) * 100;
  const distPct = computeDistanceToLiqPct(markPx, position.liquidationPx, isLong);
  const health = classifyPositionHealth(distPct);
  const pnlText = formatSignedUsd(pnl);
  const roeText = formatSignedPct(roePct, 1);
  const sideLevText = `${isLong ? t('perpsLong') : t('perpsShort')} ${formatLeverageBadge(position.leverage.value)}`;
  const distLabel = distPct === null ? t('perpsNoLiqRisk') : t('perpsDistanceToLiq', { pct: distPct.toFixed(1) });
  const fundingSinceOpen = formatSignedUsd(position.cumFunding?.sinceOpen ?? 0);
  const absSizeDisplay = String(Math.abs(sziNum));

  const alertBell = (
    <AlertBellButton
      activeRuleCount={activeCoinRules.length}
      onClick={() => setAlertDrawerOpen(true)}
      testId="perps-position-alert-bell"
    />
  );

  const shareButton = (
    <Button
      size="sm"
      variant={ButtonVariant.Ghost}
      className="w-auto! shrink-0 whitespace-nowrap px-2.5!"
      title={t('perpsSharePnlCta')}
      data-testid="perps-position-share-btn"
      onClick={() => setShareOpen(true)}
    />
  );

  return (
    <SubPageLayout
      data-testid="perps-position"
      data-coin={resolvedCoin}
      title={t('perpsPositionTitle', { coin: resolvedCoin })}
      onBack={handleBack}
      headerActions={
        command ? undefined : (
          <div className="flex items-center gap-2">
            {alertBell}
            {shareButton}
          </div>
        )
      }
    >
      {closeOnly && (
        <Notice
          tone="warning"
          icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
          title={t('perpsCloseOnlyTitle')}
        >
          {t('perpsCloseOnlyBody')}
        </Notice>
      )}

      <Card surface="fill" padding="tile" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <Pill size="sm" tone={isLong ? 'positive' : 'negative'}>
            {sideLevText}
          </Pill>
          <div className="flex items-center gap-2">
            <span className="text-caption text-muted">{`${t('perpsShareRoiLabel')}: ${formatPrivateAmount(roeText, hideBalances)}`}</span>
            {command && (
              <>
                {alertBell}
                {shareButton}
              </>
            )}
          </div>
        </div>

        <div
          className={cn(
            'text-display tabular-nums',
            hideBalances ? 'text-muted' : pnl >= 0 ? 'text-positive-tint-ink' : 'text-negative-tint-ink'
          )}
        >
          {formatPrivateAmount(pnlText, hideBalances)}
        </div>

        <PositionHealthBar
          health={health}
          distanceToLiqPct={distPct}
          label={distLabel}
          aria-label={t('perpsHealthAriaLabel')}
        />

        <div className="grid grid-cols-2 gap-2">
          <MetricCard label={t('perpsPositionSizeLabel')} value={formatPrivateAmount(absSizeDisplay, hideBalances)} />
          <MetricCard
            label={t('perpsMarginLabel')}
            value={formatPrivateAmount(formatUsdDisplay(position.marginUsed), hideBalances)}
          />
          <MetricCard label={t('perpsEntryPriceLabel')} value={formatUsdDisplay(position.entryPx)} />
          <MetricCard label={t('perpsMarkPrice')} value={formatUsdDisplay(markPx)} />
          <MetricCard
            label={t('perpsEstLiqPrice')}
            value={position.liquidationPx ? formatUsdDisplay(position.liquidationPx) : t('perpsNoLiqRisk')}
          />
          <MetricCard label={t('perpsFundingSinceOpen')} value={formatPrivateAmount(fundingSinceOpen, hideBalances)} />
        </div>
      </Card>

      <div className="flex flex-col gap-2">
        <Button
          accent="perps"
          title={t('perpsClosePositionCta')}
          data-testid="perps-position-close-btn"
          onClick={() => setCloseOpen(true)}
        />
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant={ButtonVariant.Secondary}
            title={t('perpsReversePositionCta')}
            disabled={closeOnly || feedStale}
            data-testid="perps-position-reverse-btn"
            onClick={() => setReverseOpen(true)}
          />
          <Button
            variant={ButtonVariant.Secondary}
            title={t('perpsEditTpSlCta')}
            data-testid="perps-position-tpsl-btn"
            onClick={() => setTpSlOpen(true)}
          />
          {position.leverage.type === 'isolated' && (
            <Button
              variant={ButtonVariant.Secondary}
              title={t('perpsAddRemoveMarginCta')}
              data-testid="perps-position-margin-btn"
              className="col-span-2"
              onClick={() => setMarginOpen(true)}
            />
          )}
        </div>
      </div>

      <ClosePositionDrawer
        open={closeOpen}
        onOpenChange={setCloseOpen}
        accountPublicKey={accountPublicKey}
        burnerIndex={activeBurner.index}
        burnerAddress={activeBurner.address}
        market={market}
        position={position}
        markPrice={markPx}
        slippageBps={slippageBps}
        exchangeClient={exchangeClient}
        onSuccess={() => refreshSnapshot(activeBurner.index)}
      />

      <ReversePositionDrawer
        open={reverseOpen}
        onOpenChange={setReverseOpen}
        accountPublicKey={accountPublicKey}
        burnerIndex={activeBurner.index}
        burnerAddress={activeBurner.address}
        market={market}
        position={position}
        markPrice={markPx}
        slippageBps={slippageBps}
        closeOnly={closeOnly}
        feedStale={feedStale}
        exchangeClient={exchangeClient}
        onSuccess={() => refreshSnapshot(activeBurner.index)}
      />

      <AddRemoveMarginDrawer
        open={marginOpen}
        onOpenChange={setMarginOpen}
        accountPublicKey={accountPublicKey}
        burnerIndex={activeBurner.index}
        burnerAddress={activeBurner.address}
        market={market}
        position={position}
        exchangeClient={exchangeClient}
        onSuccess={() => refreshSnapshot(activeBurner.index)}
      />

      <EditTpSlDrawer
        open={tpSlOpen}
        onOpenChange={setTpSlOpen}
        accountPublicKey={accountPublicKey}
        burnerIndex={activeBurner.index}
        burnerAddress={activeBurner.address}
        market={market}
        position={position}
        markPrice={markPx}
        slippageBps={slippageBps}
        exchangeClient={exchangeClient}
        onSuccess={() => refreshSnapshot(activeBurner.index)}
      />

      <PnLShareCard
        open={shareOpen}
        onOpenChange={setShareOpen}
        coin={resolvedCoin}
        isLong={isLong}
        leverage={position.leverage.value}
        entryPx={position.entryPx}
        markPx={markPx}
        roePct={roePct}
        unrealizedPnlUsd={position.unrealizedPnl}
      />

      <CrossMarginRescueDrawer
        open={rescueOpen}
        onOpenChange={setRescueOpen}
        coin={resolvedCoin}
        onDepositPerps={() => navigate('/perps/deposit')}
        onClosePosition={() => setCloseOpen(true)}
        onEditTpSl={() => setTpSlOpen(true)}
      />

      <QuickAlertDrawer
        open={alertDrawerOpen}
        onOpenChange={setAlertDrawerOpen}
        target={{
          kind: 'perps',
          coin: resolvedCoin,
          currentPrice: Number.isFinite(Number(markPx)) && Number(markPx) > 0 ? Number(markPx) : undefined
        }}
      />
    </SubPageLayout>
  );
};
