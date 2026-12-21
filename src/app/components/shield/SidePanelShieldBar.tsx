import React, { useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { formatUnits } from 'viem';

import { Icon, IconName } from 'app/icons/v2';
import { CopyButton } from 'components/ui/CopyButton';
import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import { createShieldEthCall, useShieldBurnerBalances, useShieldTabState } from 'lib/miden/front/use-shield';
import { SHIELD_CHAIN_METADATA, SHIELD_SUPPORTED_CHAIN_IDS } from 'lib/shield/constants';
import { dismissIdleAlert, findIdleShieldBurners } from 'lib/shield/idle-alert';
import { readMulticallNativeAndTokens } from 'lib/shield/multicall';
import { cn } from 'lib/ui/util';
import { navigate, useLocation } from 'lib/woozie';

import { ShieldBurnSweepModal } from './ShieldBurnSweepModal';
import { ShieldConfirmSheet } from './ShieldConfirmSheet';
import { ShieldFundDrawer } from './ShieldFundDrawer';
import { SHIELD_ZONE_THEME, isWebOrigin, shieldHostnameOf, truncateEvmAddress } from './ShieldZoneStyles';

export const SidePanelShieldBar: React.FC = () => {
  const { t } = useTranslation();
  const location = useLocation();
  const { isReady, accountPublicKey, state, actions } = useShieldTabState({ isSidePanel: true });

  const [selectedMode, setSelectedMode] = useState<ShieldBurnerMode>('sticky');
  const [drawer, setDrawer] = useState<'none' | 'fund' | 'sweep' | 'rotate'>('none');
  const [idleSweepBurner, setIdleSweepBurner] = useState<IShieldBurner | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [faviconError, setFaviconError] = useState(false);
  const [idleAlertBurners, setIdleAlertBurners] = useState<IShieldBurner[]>([]);
  const [idleBalancesByAddr, setIdleBalancesByAddr] = useState<Record<string, number>>({});
  const [idleDismissTick, setIdleDismissTick] = useState(0);
  const [idleRefreshTick, setIdleRefreshTick] = useState(0);
  const modeSeqRef = useRef(0);

  const isPublic = state.zone === 'public' && Boolean(state.burner);
  const activeMode: ShieldBurnerMode = state.burner?.mode ?? selectedMode;
  const activeChainId = state.burner?.chainId ?? state.chainId;
  const webOrigin = isWebOrigin(state.origin) ? state.origin : null;
  const host = shieldHostnameOf(webOrigin);

  const balances = useShieldBurnerBalances(isPublic ? state.burner?.address : null, activeChainId);

  useEffect(() => {
    setFaviconError(false);
  }, [state.origin, state.favicon]);

  useEffect(() => {
    if (state.pendingConfirm) {
      setDrawer('none');
    }
  }, [state.pendingConfirm]);

  useEffect(() => {
    modeSeqRef.current += 1;
    setIdleSweepBurner(null);
    setDrawer('none');
    setIdleAlertBurners([]);
    setIdleBalancesByAddr({});
  }, [accountPublicKey, isReady]);

  useEffect(() => {
    setDrawer('none');
  }, [state.origin, state.tabId]);

  useEffect(() => {
    if (!isReady || !accountPublicKey) {
      setIdleAlertBurners([]);
      return;
    }
    let cancelled = false;
    void actions
      .listBurners(false)
      .then(list => {
        if (!cancelled) setIdleAlertBurners(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isReady, accountPublicKey, actions, state.zone, state.burner?.epoch, idleRefreshTick]);

  useEffect(() => {
    const activeBurners = idleAlertBurners.filter(b => !b.retiredAt && Date.now() - b.lastActiveAt >= 24 * 3600_000);
    if (activeBurners.length === 0) {
      setIdleBalancesByAddr({});
      return;
    }
    let cancelled = false;
    const byChain = new Map<number, IShieldBurner[]>();
    for (const burner of activeBurners) {
      const list = byChain.get(burner.chainId) ?? [];
      list.push(burner);
      byChain.set(burner.chainId, list);
    }
    const next: Record<string, number> = {};
    void Promise.all(
      Array.from(byChain.entries()).map(async ([cid, list]) => {
        const meta = SHIELD_CHAIN_METADATA[cid];
        if (!meta) return;
        try {
          const results = await readMulticallNativeAndTokens(
            createShieldEthCall(cid),
            list.map(b => ({ account: b.address, tokens: [meta.usdc] }))
          );
          list.forEach((b, idx) => {
            const bal = results[idx]?.tokenBalances[0] ?? 0n;
            const num = Number(formatUnits(bal, 6));
            if (Number.isFinite(num)) {
              next[b.address.toLowerCase()] = num;
            }
          });
        } catch {
          // Non-fatal: active burner still uses live useShieldBurnerBalances
        }
      })
    ).then(() => {
      if (!cancelled) setIdleBalancesByAddr(next);
    });
    return () => {
      cancelled = true;
    };
  }, [idleAlertBurners]);

  const idleAlerts = useMemo(() => {
    void idleDismissTick;
    if (!accountPublicKey) return [];
    const scopedBurners = idleAlertBurners.filter(b => b.accountPublicKey === accountPublicKey);
    const balancesMap: Record<string, number> = { ...idleBalancesByAddr };
    if (state.burner && state.burner.accountPublicKey === accountPublicKey && !balances.loading && !balances.error) {
      balancesMap[state.burner.address.toLowerCase()] = balances.usdEstimate;
    }
    if (Object.keys(balancesMap).length === 0) return [];
    return findIdleShieldBurners(scopedBurners, balancesMap);
  }, [
    accountPublicKey,
    idleAlertBurners,
    idleBalancesByAddr,
    state.burner,
    balances.loading,
    balances.error,
    balances.usdEstimate,
    idleDismissTick
  ]);

  const primaryIdleAlert = idleAlerts[0] ?? null;

  if (
    !isReady ||
    location?.pathname === '/settings/burner-shields' ||
    (!webOrigin && !isPublic && !state.pendingConfirm && !idleSweepBurner && !primaryIdleAlert)
  ) {
    return null;
  }

  const handleConnect = async () => {
    if (!webOrigin) return;
    setBusyAction(true);
    try {
      await actions.connectTab(webOrigin, activeChainId, selectedMode);
    } catch (err) {
      console.warn('[shield] connectTab failed', err);
    } finally {
      setBusyAction(false);
    }
  };

  const handleDisconnect = async () => {
    if (!webOrigin) return;
    setBusyAction(true);
    try {
      setDrawer('none');
      await actions.disconnectTab(webOrigin);
    } catch (err) {
      console.warn('[shield] disconnectTab failed', err);
    } finally {
      setBusyAction(false);
    }
  };

  const handleModeChange = async (mode: ShieldBurnerMode) => {
    const prev = selectedMode;
    const seq = (modeSeqRef.current += 1);
    setSelectedMode(mode);
    if (isPublic && webOrigin) {
      await actions.setMode(webOrigin, mode).catch(err => {
        console.warn('[shield] setMode failed', err);
        if (modeSeqRef.current === seq) {
          setSelectedMode(curr => (curr === mode ? prev : curr));
        }
      });
    }
  };

  const handleChainChange = async (nextChainId: number) => {
    if (!webOrigin) return;
    setBusyAction(true);
    try {
      await actions.switchChain(webOrigin, nextChainId);
      balances.refresh();
    } catch (err) {
      console.warn('[shield] switchChain failed', err);
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <section
      data-testid="sidepanel-shield-bar"
      data-zone={isPublic ? 'public' : 'private'}
      aria-label={t('shieldSidePanelBarAria')}
      className={cn(
        'shrink-0 transition-colors',
        isPublic ? SHIELD_ZONE_THEME.public.barClass : SHIELD_ZONE_THEME.private.barClass
      )}
    >
      {/* Compact Header Row */}
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {webOrigin ? (
            <div className="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-md border border-hairline bg-pure-white dark:border-pure-white/15 dark:bg-pure-white/10">
              {state.favicon && !faviconError ? (
                <img
                  src={state.favicon}
                  alt=""
                  className="h-4 w-4 object-contain"
                  onError={() => setFaviconError(true)}
                />
              ) : (
                <span className="text-[11px] font-bold uppercase opacity-75">{host.slice(0, 1) || 'S'}</span>
              )}
            </div>
          ) : (
            <span className={SHIELD_ZONE_THEME.private.accentDotClass} />
          )}

          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                data-testid="shield-zone-badge"
                className={isPublic ? SHIELD_ZONE_THEME.public.badgeClass : SHIELD_ZONE_THEME.private.badgeClass}
              >
                <span
                  className={
                    isPublic ? SHIELD_ZONE_THEME.public.accentDotClass : SHIELD_ZONE_THEME.private.accentDotClass
                  }
                />
                {isPublic ? t('shieldZonePublicShort') : t('shieldZonePrivateShort')}
              </span>
              {host && (
                <span data-testid="shield-active-host" className="truncate text-xs font-semibold">
                  {host}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {webOrigin ? (
            <div
              role="group"
              aria-label={t('shieldModeGroupLabel')}
              className="inline-flex shrink-0 rounded-lg border border-hairline bg-[#0F172A]/5 p-0.5 text-[11px] dark:border-pure-white/15 dark:bg-pure-white/10"
            >
              <button
                type="button"
                data-testid="shield-mode-sticky"
                onClick={() => void handleModeChange('sticky')}
                className={cn(
                  'rounded-md px-1.5 py-0.5 font-medium transition',
                  activeMode === 'sticky'
                    ? SHIELD_ZONE_THEME.public.pillActiveClass
                    : SHIELD_ZONE_THEME.public.pillIdleClass
                )}
              >
                {t('shieldModeSticky')}
              </button>
              <button
                type="button"
                data-testid="shield-mode-oneshot"
                onClick={() => void handleModeChange('oneshot')}
                className={cn(
                  'rounded-md px-1.5 py-0.5 font-medium transition',
                  activeMode === 'oneshot'
                    ? SHIELD_ZONE_THEME.public.pillActiveClass
                    : SHIELD_ZONE_THEME.public.pillIdleClass
                )}
              >
                {t('shieldModeOneShot')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-testid="shield-retired-link"
              onClick={() => navigate('/settings/burner-shields')}
              className="rounded-lg border border-hairline px-2 py-0.5 text-[11px] font-medium text-muted hover:text-ink"
            >
              {t('shieldRetiredButton')}
            </button>
          )}
        </div>
      </div>

      {/* Private Zone Connect Row when viewing an HTTPS dApp tab */}
      {webOrigin && !isPublic && (
        <div className="flex items-center justify-between gap-2 border-t border-hairline px-3 py-1.5">
          <span className="truncate text-[11px] text-muted">{t('shieldPrivateTabHint')}</span>
          <button
            type="button"
            data-testid="shield-bar-connect-btn"
            disabled={busyAction}
            onClick={() => void handleConnect()}
            className={SHIELD_ZONE_THEME.public.primaryBtnClass}
          >
            {busyAction ? t('processing') : t('shieldConnectZeroFeeCta')}
          </button>
        </div>
      )}

      {/* Public Zone Burner Strip */}
      {isPublic && state.burner && (
        <div className="flex flex-col gap-1.5 border-t border-[#C7D2FE]/90 px-3 py-2 dark:border-[#6366F1]/30">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span data-testid="shield-burner-address" className="font-mono text-xs font-semibold select-text">
                {truncateEvmAddress(state.burner.address)}
              </span>
              <CopyButton text={state.burner.address} icon="only" iconSize="xs" />
              <span data-testid="shield-burner-balance" className={SHIELD_ZONE_THEME.public.chipClass}>
                ${balances.usdcFormatted} · {balances.nativeFormatted}{' '}
                {SHIELD_CHAIN_METADATA[activeChainId]?.nativeSymbol ?? 'ETH'}
              </span>
            </div>

            <select
              aria-label={t('shieldChainSelectAria')}
              data-testid="shield-chain-select"
              value={activeChainId}
              disabled={busyAction}
              onChange={e => void handleChainChange(Number(e.target.value))}
              className="rounded-lg border border-[#C7D2FE] bg-pure-white px-2 py-0.5 text-[11px] font-semibold text-[#1E1B4B] outline-none dark:border-[#6366F1]/45 dark:bg-[#262362] dark:text-[#EEF2FF]"
            >
              {SHIELD_SUPPORTED_CHAIN_IDS.map(cid => (
                <option key={cid} value={cid}>
                  {SHIELD_CHAIN_METADATA[cid]?.shortName ?? String(cid)}
                </option>
              ))}
            </select>
          </div>

          {(() => {
            const hasConfirm = Boolean(state.pendingConfirm);
            const fundBtnClass =
              !hasConfirm && (drawer === 'fund' || drawer === 'none')
                ? SHIELD_ZONE_THEME.public.primaryBtnClass
                : SHIELD_ZONE_THEME.public.subtleBtnClass;
            const rotateBtnClass =
              !hasConfirm && drawer === 'rotate'
                ? SHIELD_ZONE_THEME.public.primaryBtnClass
                : SHIELD_ZONE_THEME.public.subtleBtnClass;
            const sweepBtnClass =
              !hasConfirm && drawer === 'sweep'
                ? SHIELD_ZONE_THEME.public.primaryBtnClass
                : SHIELD_ZONE_THEME.public.subtleBtnClass;

            return (
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="shield-bar-fund-btn"
                    onClick={() => setDrawer(d => (d === 'fund' ? 'none' : 'fund'))}
                    className={fundBtnClass}
                  >
                    {t('shieldFundButton')}
                  </button>
                  <button
                    type="button"
                    data-testid="shield-bar-rotate-btn"
                    onClick={() => setDrawer(d => (d === 'rotate' ? 'none' : 'rotate'))}
                    className={rotateBtnClass}
                  >
                    {t('shieldRotateButton')}
                  </button>
                  <button
                    type="button"
                    data-testid="shield-bar-sweep-btn"
                    onClick={() => setDrawer(d => (d === 'sweep' ? 'none' : 'sweep'))}
                    className={sweepBtnClass}
                  >
                    {t('shieldBurnSweepButton')}
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="shield-bar-disconnect-btn"
                  disabled={busyAction}
                  onClick={() => void handleDisconnect()}
                  aria-label={t('disconnect')}
                  className="rounded-lg px-2 py-1 text-[11px] font-medium opacity-80 hover:bg-[#0F172A]/5 hover:opacity-100 dark:hover:bg-pure-white/10"
                >
                  {t('disconnect')}
                </button>
              </div>
            );
          })()}
        </div>
      )}

      {/* 24h Idle Balance Reminder */}
      {primaryIdleAlert && (
        <div
          data-testid="shield-idle-alert"
          className={cn(
            SHIELD_ZONE_THEME.public.warningBoxClass,
            'mx-3 mb-2 flex items-center justify-between gap-2 py-1.5 text-[11px]'
          )}
        >
          <span>
            {t('shieldIdleAlertText', {
              amount: primaryIdleAlert.balanceUsd.toFixed(2),
              site: shieldHostnameOf(primaryIdleAlert.burner.origin)
            })}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="shield-idle-sweep-btn"
              onClick={() => {
                if (state.burner && primaryIdleAlert.burner.origin === state.burner.origin && isPublic) {
                  setDrawer('sweep');
                } else {
                  setIdleSweepBurner(primaryIdleAlert.burner);
                }
              }}
              className="rounded-md bg-[#D97706] px-2 py-0.5 font-semibold text-pure-white hover:bg-[#B45309]"
            >
              {t('shieldSweepAction')}
            </button>
            <button
              type="button"
              onClick={() => {
                dismissIdleAlert(
                  primaryIdleAlert.burner.accountPublicKey,
                  primaryIdleAlert.burner.origin,
                  primaryIdleAlert.burner.epoch
                );
                setIdleDismissTick(n => n + 1);
              }}
              aria-label={t('dismiss')}
              className="px-1 text-[#92400E] opacity-85 hover:opacity-100 dark:text-[#FDE68A]"
            >
              <Icon name={IconName.Close} size="xs" fill="currentColor" />
            </button>
          </div>
        </div>
      )}

      {/* Inline Fund / Sweep / Rotate / Confirmation Panels */}
      {accountPublicKey && isPublic && state.burner && !state.pendingConfirm && drawer === 'fund' && (
        <div className="max-h-[68vh] overflow-y-auto px-3 pb-3">
          <ShieldFundDrawer
            key={`${accountPublicKey}-${state.burner.origin}-${state.burner.epoch}-${activeChainId}`}
            accountPublicKey={accountPublicKey}
            burner={state.burner}
            chainId={activeChainId}
            actions={actions}
            onClose={() => setDrawer('none')}
            onSuccess={() => {
              balances.refresh();
              setDrawer('none');
            }}
          />
        </div>
      )}

      {accountPublicKey &&
        isPublic &&
        state.burner &&
        !state.pendingConfirm &&
        (drawer === 'sweep' || drawer === 'rotate') && (
          <div className="max-h-[68vh] overflow-y-auto px-3 pb-3">
            <ShieldBurnSweepModal
              key={`${accountPublicKey}-${state.burner.origin}-${state.burner.epoch}-${activeChainId}-${drawer === 'rotate' ? 'rotate' : 'retire'}`}
              accountPublicKey={accountPublicKey}
              burner={state.burner}
              chainId={activeChainId}
              actions={actions}
              defaultAction={drawer === 'rotate' ? 'rotate' : 'retire'}
              onClose={() => setDrawer('none')}
              onCompleted={() => {
                balances.refresh();
                setIdleRefreshTick(n => n + 1);
                setDrawer('none');
              }}
            />
          </div>
        )}

      {accountPublicKey && idleSweepBurner && !state.pendingConfirm && (
        <div className="max-h-[68vh] overflow-y-auto px-3 pb-3">
          <ShieldBurnSweepModal
            key={`${accountPublicKey}-${idleSweepBurner.origin}-${idleSweepBurner.epoch}-${idleSweepBurner.chainId}-retire`}
            accountPublicKey={accountPublicKey}
            burner={idleSweepBurner}
            chainId={idleSweepBurner.chainId}
            actions={actions}
            defaultAction="retire"
            onClose={() => setIdleSweepBurner(null)}
            onCompleted={() => {
              balances.refresh();
              setIdleRefreshTick(n => n + 1);
              setIdleSweepBurner(null);
            }}
          />
        </div>
      )}

      {accountPublicKey && state.pendingConfirm && (
        <div className="max-h-[75vh] overflow-y-auto px-3 pb-3">
          <ShieldConfirmSheet
            key={state.pendingConfirm.id}
            confirm={state.pendingConfirm}
            accountPublicKey={accountPublicKey}
            burner={state.burner}
            actions={actions}
            onResolved={() => {
              balances.refresh();
            }}
          />
        </div>
      )}
    </section>
  );
};
