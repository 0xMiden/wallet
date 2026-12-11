import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { Button, ButtonVariant, Card, MetricCard, Notice, Pill, PositionHealthBar } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import type { AlertInboxItem } from 'lib/alerts/types';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import { classifyPositionHealth, computeDistanceToLiqPct, lookupPerpsMid } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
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

interface AlertMarginProof {
  alertId: string;
  accountPublicKey: string;
  network: string;
  burnerAddress: string;
}

const ALERT_MARGIN_REVIEW_ROUTE = '/alerts?tab=inbox';

function positionOnSnapshot(snapshot: PerpsBurnerAccountSnapshot | undefined, coin: string) {
  const positions = snapshot?.clearinghouse?.assetPositions;
  return (
    positions?.find(entry => entry.position.coin === coin) ??
    positions?.find(entry => entry.position.coin.toUpperCase() === coin.toUpperCase())
  )?.position;
}

function matchesAlertMarginItem(item: AlertInboxItem | undefined, proof: AlertMarginProof, coin: string): boolean {
  return Boolean(
    item &&
    item.id === proof.alertId &&
    item.accountPublicKey === proof.accountPublicKey &&
    item.network === proof.network &&
    item.burnerAddress?.trim().toLowerCase() === proof.burnerAddress.toLowerCase() &&
    (item.kind === 'liquidation_urgent' || item.kind === 'liquidation_caution') &&
    parseAlertDeepLink(item.route).pathname.toUpperCase() === `/perps/position/${coin}`.toUpperCase()
  );
}

function guardAlertMarginClient(
  client: PerpsExchangeClient,
  proof: AlertMarginProof,
  coin: string,
  invalidate: () => void
): PerpsExchangeClient {
  const requireCurrentPosition = (accountPublicKey: string, burnerIndex: number, burnerAddress: string) => {
    const scope = buildAlertScopeKey(proof.accountPublicKey, proof.network);
    const item = useAlertsStore.getState().inboxByScope[scope]?.find(entry => entry.id === proof.alertId);
    const { burners, burnerSnapshots } = usePerpsStore.getState();
    const liveBurner = burners.find(burner => burner.index === burnerIndex);
    const position = positionOnSnapshot(burnerSnapshots[burnerIndex], coin);
    if (
      useWalletStore.getState().currentAccount?.publicKey !== proof.accountPublicKey ||
      getEffectiveNetworkName() !== proof.network ||
      accountPublicKey !== proof.accountPublicKey ||
      burnerAddress.toLowerCase() !== proof.burnerAddress.toLowerCase() ||
      liveBurner?.address.toLowerCase() !== proof.burnerAddress.toLowerCase() ||
      !position ||
      !matchesAlertMarginItem(item, proof, coin)
    ) {
      invalidate();
      throw new Error('Alert position is no longer current');
    }
  };
  return {
    ...client,
    async updateIsolatedMargin(accountPublicKey, burnerIndex, burnerAddress, asset, isBuy, ntliMicroUsd) {
      requireCurrentPosition(accountPublicKey, burnerIndex, burnerAddress);
      return client.updateIsolatedMargin(accountPublicKey, burnerIndex, burnerAddress, asset, isBuy, ntliMicroUsd);
    },
    async placeOrder(input) {
      requireCurrentPosition(input.accountPublicKey, input.burnerIndex, input.burnerAddress);
      return client.placeOrder(input);
    }
  };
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
  const exposureChecking = usePerpsStore(state => state.exposureChecking);

  const [closeOpen, setCloseOpen] = useState(false);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [marginOpen, setMarginOpen] = useState(false);
  const [tpSlOpen, setTpSlOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [alertDrawerOpen, setAlertDrawerOpen] = useState(false);
  const [rescueOpen, setRescueOpen] = useState(false);

  const location = useAlertLocation();
  const walletAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const networkName = getEffectiveNetworkName();
  const alertScope = buildAlertScopeKey(walletAccountPublicKey, networkName);
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const inboxByScope = useAlertsStore(s => s.inboxByScope);
  const alertsHydrated = useAlertsStore(s => s.hydrated);
  const markInboxRead = useAlertsStore(s => s.markInboxRead);
  const handledActionRef = useRef<string | null>(null);
  const [alertMarginProof, setAlertMarginProof] = useState<AlertMarginProof | null>(null);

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
  const position = useMemo(() => positionOnSnapshot(snapshot, coin), [coin, snapshot]);
  const provenBurner = alertMarginProof
    ? burners.find(burner => burner.address.toLowerCase() === alertMarginProof.burnerAddress.toLowerCase())
    : undefined;
  const provenPosition = positionOnSnapshot(provenBurner ? burnerSnapshots[provenBurner.index] : undefined, coin);
  const alertMarginLive =
    alertMarginProof !== null &&
    walletAccountPublicKey === alertMarginProof.accountPublicKey &&
    networkName === alertMarginProof.network &&
    provenBurner !== undefined &&
    provenPosition !== undefined &&
    matchesAlertMarginItem(
      inboxByScope[alertScope]?.find(item => item.id === alertMarginProof.alertId),
      alertMarginProof,
      coin
    );
  const resolvedCoin = market?.coin ?? position?.coin ?? coin;
  const invalidateAlertMargin = useCallback(() => {
    setAlertMarginProof(null);
    setMarginOpen(false);
    setRescueOpen(false);
    setCloseOpen(false);
    setTpSlOpen(false);
  }, []);
  const marginExchangeClient =
    exchangeClient && alertMarginProof
      ? guardAlertMarginClient(exchangeClient, alertMarginProof, coin, invalidateAlertMargin)
      : exchangeClient;

  useRefreshBurnerSnapshot(activeBurner?.index, refreshSnapshot);

  const sziNum = Number(position?.szi);
  useEffect(() => {
    const rawRoute = `${location.pathname}${location.search ?? ''}`;
    const parsed = parseAlertDeepLink(rawRoute);
    if (parsed.alertId) {
      markInboxRead(alertScope, parsed.alertId);
    }
    if (!parsed.action) {
      handledActionRef.current = null;
      return;
    }
    if (
      !market ||
      (parsed.action !== 'add-margin' && (!position || !activeBurner || !Number.isFinite(sziNum) || sziNum === 0))
    )
      return;
    if (handledActionRef.current === rawRoute) return;
    if (parsed.action !== 'add-margin') handledActionRef.current = rawRoute;

    if (parsed.action === 'close') {
      setAlertMarginProof(null);
      setCloseOpen(true);
      navigate(location.pathname, HistoryAction.Replace);
      return;
    }
    if (parsed.action === 'tpsl') {
      setAlertMarginProof(null);
      setTpSlOpen(true);
      navigate(location.pathname, HistoryAction.Replace);
      return;
    }
    if (parsed.action !== 'add-margin' || (parsed.alertId && !alertsHydrated)) return;

    const item = parsed.alertId
      ? (inboxByScope[alertScope] ?? []).find(entry => entry.id === parsed.alertId)
      : undefined;
    const claimedBurner = item?.burnerAddress?.trim();
    const matchedBurner = claimedBurner
      ? burners.find(burner => burner.address.toLowerCase() === claimedBurner.toLowerCase())
      : undefined;
    const matchedPosition = positionOnSnapshot(matchedBurner ? burnerSnapshots[matchedBurner.index] : undefined, coin);
    const proof =
      item && claimedBurner && walletAccountPublicKey
        ? {
            alertId: item.id,
            accountPublicKey: walletAccountPublicKey,
            network: networkName,
            burnerAddress: claimedBurner
          }
        : undefined;
    const verifiedAlert = proof && matchesAlertMarginItem(item, proof, coin);
    if (verifiedAlert && !matchedPosition && exposureChecking) return;
    handledActionRef.current = rawRoute;

    if (!verifiedAlert || !proof || !matchedPosition) {
      invalidateAlertMargin();
      navigate(ALERT_MARGIN_REVIEW_ROUTE, HistoryAction.Replace);
      return;
    }

    setAlertMarginProof(proof);
    setCloseOpen(false);
    setTpSlOpen(false);
    if (matchedPosition.leverage.type === 'isolated') {
      setMarginOpen(true);
      setRescueOpen(false);
    } else {
      setRescueOpen(true);
      setMarginOpen(false);
    }
    navigate(location.pathname, HistoryAction.Replace);
  }, [
    activeBurner,
    alertScope,
    alertsHydrated,
    burners,
    burnerSnapshots,
    coin,
    exposureChecking,
    inboxByScope,
    invalidateAlertMargin,
    location.pathname,
    location.search,
    market,
    markInboxRead,
    networkName,
    position,
    sziNum,
    walletAccountPublicKey
  ]);

  useEffect(() => {
    if (alertMarginProof && !alertMarginLive) invalidateAlertMargin();
  }, [alertMarginLive, alertMarginProof, invalidateAlertMargin]);

  const drawerBurner = alertMarginLive ? provenBurner : activeBurner;
  const drawerPosition = alertMarginLive ? provenPosition : position;
  const markPx = lookupPerpsMid(mids, resolvedCoin, coin) ?? market?.markPx ?? '0';
  const positionDrawers =
    market && drawerBurner && drawerPosition && (!alertMarginProof || alertMarginLive) ? (
      <>
        <ClosePositionDrawer
          open={closeOpen}
          onOpenChange={setCloseOpen}
          accountPublicKey={accountPublicKey}
          burnerIndex={drawerBurner.index}
          burnerAddress={drawerBurner.address}
          market={market}
          position={drawerPosition}
          markPrice={markPx}
          slippageBps={slippageBps}
          exchangeClient={marginExchangeClient}
          onSuccess={() => refreshSnapshot(drawerBurner.index)}
        />
        <AddRemoveMarginDrawer
          open={marginOpen}
          onOpenChange={setMarginOpen}
          accountPublicKey={accountPublicKey}
          burnerIndex={drawerBurner.index}
          burnerAddress={drawerBurner.address}
          market={market}
          position={drawerPosition}
          exchangeClient={marginExchangeClient}
          onSuccess={() => refreshSnapshot(drawerBurner.index)}
        />
        <EditTpSlDrawer
          open={tpSlOpen}
          onOpenChange={setTpSlOpen}
          accountPublicKey={accountPublicKey}
          burnerIndex={drawerBurner.index}
          burnerAddress={drawerBurner.address}
          market={market}
          position={drawerPosition}
          markPrice={markPx}
          slippageBps={slippageBps}
          exchangeClient={marginExchangeClient}
          onSuccess={() => refreshSnapshot(drawerBurner.index)}
        />
        <CrossMarginRescueDrawer
          open={rescueOpen}
          onOpenChange={setRescueOpen}
          coin={resolvedCoin}
          onDepositPerps={() => navigate('/perps/deposit')}
          onClosePosition={() => setCloseOpen(true)}
          onEditTpSl={() => setTpSlOpen(true)}
        />
      </>
    ) : null;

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
        {positionDrawers}
      </SubPageLayout>
    );
  }

  const isLong = sziNum > 0;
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
          onClick={() => {
            setAlertMarginProof(null);
            setCloseOpen(true);
          }}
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
            onClick={() => {
              setAlertMarginProof(null);
              setTpSlOpen(true);
            }}
          />
          {position.leverage.type === 'isolated' && (
            <Button
              variant={ButtonVariant.Secondary}
              title={t('perpsAddRemoveMarginCta')}
              data-testid="perps-position-margin-btn"
              className="col-span-2"
              onClick={() => {
                setAlertMarginProof(null);
                setMarginOpen(true);
              }}
            />
          )}
        </div>
      </div>

      {positionDrawers}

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
