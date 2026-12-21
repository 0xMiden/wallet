import React, { useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { CopyButton } from 'components/ui/CopyButton';
import type { DappSession } from 'lib/dapp-browser';
import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import { useShieldBurnerBalances, useShieldTabState } from 'lib/miden/front/use-shield';
import { SHIELD_CHAIN_METADATA, SHIELD_SUPPORTED_CHAIN_IDS } from 'lib/shield/constants';
import { cn } from 'lib/ui/util';

import { ShieldBurnSweepModal } from './ShieldBurnSweepModal';
import { ShieldFundDrawer } from './ShieldFundDrawer';
import { SHIELD_ZONE_THEME, truncateEvmAddress } from './ShieldZoneStyles';

const SHIELD_MODES: readonly ShieldBurnerMode[] = ['sticky', 'oneshot'];

export interface PublicBurnerSubBarProps {
  session: DappSession;
  onDrawerOpenChange?: (open: boolean) => void;
}

export const PublicBurnerSubBar: React.FC<PublicBurnerSubBarProps> = ({ session, onDrawerOpenChange }) => {
  const { t } = useTranslation();
  const { isReady, accountPublicKey, state, actions } = useShieldTabState({ isSidePanel: false });
  const [burner, setBurner] = useState<IShieldBurner | null>(null);
  const [modal, setModal] = useState<'none' | 'fund' | 'sweep' | 'rotate'>('none');
  const [controlsOpen, setControlsOpen] = useState(false);
  const [busyControl, setBusyControl] = useState(false);

  const sessionOrigin = session.origin;
  const drawerVisible = Boolean(burner && accountPublicKey) && (modal !== 'none' || controlsOpen);

  useEffect(() => {
    onDrawerOpenChange?.(drawerVisible);
    return () => {
      onDrawerOpenChange?.(false);
    };
  }, [drawerVisible, onDrawerOpenChange]);

  useEffect(() => {
    setModal('none');
    setControlsOpen(false);
  }, [accountPublicKey, sessionOrigin]);

  useEffect(() => {
    if (!burner || !accountPublicKey) {
      setModal('none');
      setControlsOpen(false);
    }
  }, [burner, accountPublicKey]);

  useEffect(() => {
    if (!isReady || !accountPublicKey) {
      setBurner(null);
      return;
    }
    if (state.origin === sessionOrigin) {
      setBurner(state.zone === 'public' ? state.burner : null);
      return;
    }
    if (Array.isArray(state.connectedOrigins) && !state.connectedOrigins.includes(sessionOrigin)) {
      setBurner(null);
      return;
    }
    setBurner(null);
    let cancelled = false;
    void actions
      .listBurners(false)
      .then(list => {
        if (!cancelled) {
          const match = list.find(b => b.origin === sessionOrigin && !b.retiredAt) ?? null;
          setBurner(match);
        }
      })
      .catch(() => {
        if (!cancelled) setBurner(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    isReady,
    accountPublicKey,
    sessionOrigin,
    state.origin,
    state.zone,
    state.burner,
    state.connectedOrigins,
    actions
  ]);

  const balances = useShieldBurnerBalances(burner?.address ?? null, burner?.chainId);

  if (!burner || !accountPublicKey) return null;

  const chainShort = SHIELD_CHAIN_METADATA[burner.chainId]?.shortName ?? String(burner.chainId);
  const metaSummary = `${chainShort} · $${balances.usdcFormatted}`;

  return (
    <div data-testid="public-burner-subbar" className="shrink-0">
      <div
        className={cn(
          SHIELD_ZONE_THEME.public.barClass,
          'flex min-h-[38px] items-center justify-between gap-2 px-3 py-1 text-xs'
        )}
      >
        <button
          type="button"
          data-testid="mobile-shield-toggle-controls"
          aria-expanded={controlsOpen}
          onClick={() => setControlsOpen(o => !o)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <span className={cn(SHIELD_ZONE_THEME.public.badgeClass, '!px-2')}>
            <span className={SHIELD_ZONE_THEME.public.accentDotClass} />
            {t('shieldZonePublicShort')}
          </span>
          <span className="truncate font-mono text-[11px] font-semibold select-text">
            {truncateEvmAddress(burner.address)}
          </span>
          <span className="shrink-0 whitespace-nowrap text-[11px] opacity-85">{metaSummary}</span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="mobile-shield-fund-btn"
            onClick={() => {
              setControlsOpen(false);
              setModal(m => (m === 'fund' ? 'none' : 'fund'));
            }}
            className="rounded-md bg-[#4F46E5] px-2 py-0.5 text-[11px] font-semibold text-pure-white dark:bg-[#6366F1]"
          >
            {t('shieldFundButton')}
          </button>
          <button
            type="button"
            data-testid="mobile-shield-sweep-btn"
            onClick={() => {
              setControlsOpen(false);
              setModal(m => (m === 'sweep' ? 'none' : 'sweep'));
            }}
            className={cn(SHIELD_ZONE_THEME.public.subtleBtnClass, '!px-2 !py-0.5 !text-[11px]')}
          >
            {t('shieldSweepAction')}
          </button>
        </div>
      </div>

      {controlsOpen && (
        <div
          data-testid="mobile-shield-controls-tray"
          className="flex flex-col gap-2 border-b border-[#C7D2FE] bg-[#F8FAFF] px-3 py-2 text-xs text-[#1E1B4B] dark:border-[#4F46E5]/35 dark:bg-[#14132E] dark:text-[#EEF2FF]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-[11px] font-semibold select-text">
                {truncateEvmAddress(burner.address)}
              </span>
              <CopyButton text={burner.address} />
            </div>
            <select
              aria-label={t('shieldChainSelectAria')}
              data-testid="mobile-shield-chain-select"
              value={burner.chainId}
              disabled={busyControl}
              onChange={e => {
                const cid = Number(e.target.value);
                setBusyControl(true);
                void actions
                  .switchChain(sessionOrigin, cid)
                  .then(() => balances.refresh())
                  .catch(err => console.warn('[shield] switchChain failed', err))
                  .finally(() => setBusyControl(false));
              }}
              className="rounded-lg border border-[#C7D2FE] bg-pure-white px-2 py-0.5 text-[11px] font-semibold text-[#1E1B4B] outline-none dark:border-[#6366F1]/45 dark:bg-[#262362] dark:text-[#EEF2FF]"
            >
              {SHIELD_SUPPORTED_CHAIN_IDS.map(cid => (
                <option key={cid} value={cid}>
                  {SHIELD_CHAIN_METADATA[cid]?.shortName ?? String(cid)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div
              role="group"
              aria-label={t('shieldModeGroupLabel')}
              className="inline-flex rounded-lg border border-[#C7D2FE] bg-pure-white p-0.5 text-[11px] dark:border-[#6366F1]/40 dark:bg-[#1E1B4B]"
            >
              {SHIELD_MODES.map(mode => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`mobile-shield-mode-${mode}`}
                  disabled={busyControl}
                  onClick={() => {
                    setBusyControl(true);
                    void actions
                      .setMode(sessionOrigin, mode)
                      .catch(err => console.warn('[shield] setMode failed', err))
                      .finally(() => setBusyControl(false));
                  }}
                  className={cn(
                    'rounded-md px-2 py-0.5 font-semibold transition',
                    burner.mode === mode
                      ? 'bg-[#4F46E5] text-pure-white dark:bg-[#6366F1]'
                      : 'opacity-75 hover:opacity-100'
                  )}
                >
                  {mode === 'sticky' ? t('shieldModeSticky') : t('shieldModeOneShot')}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="mobile-shield-rotate-btn"
                disabled={busyControl}
                onClick={() => {
                  setControlsOpen(false);
                  setModal('rotate');
                }}
                className={cn(SHIELD_ZONE_THEME.public.subtleBtnClass, '!px-2 !py-0.5 !text-[11px]')}
              >
                {t('shieldRotateButton')}
              </button>
              <button
                type="button"
                data-testid="mobile-shield-disconnect-btn"
                disabled={busyControl}
                onClick={() => {
                  setBusyControl(true);
                  setControlsOpen(false);
                  setModal('none');
                  void actions
                    .disconnectTab(sessionOrigin)
                    .catch(err => console.warn('[shield] disconnectTab failed', err))
                    .finally(() => setBusyControl(false));
                }}
                className="rounded-lg px-2 py-0.5 text-[11px] font-medium opacity-80 hover:bg-[#0F172A]/5 hover:opacity-100 dark:hover:bg-pure-white/10"
              >
                {t('disconnect')}
              </button>
            </div>
          </div>
        </div>
      )}

      {modal === 'fund' && (
        <div className="border-b border-[#C7D2FE] bg-[#F8FAFF] p-3 dark:border-[#4F46E5]/35 dark:bg-[#14132E]">
          <ShieldFundDrawer
            key={`${accountPublicKey}-${burner.origin}-${burner.epoch}-${burner.chainId}`}
            accountPublicKey={accountPublicKey}
            burner={burner}
            chainId={burner.chainId}
            actions={actions}
            onClose={() => setModal('none')}
            onSuccess={() => {
              balances.refresh();
              setModal('none');
            }}
          />
        </div>
      )}

      {(modal === 'sweep' || modal === 'rotate') && (
        <div className="border-b border-[#C7D2FE] bg-[#F8FAFF] p-3 dark:border-[#4F46E5]/35 dark:bg-[#14132E]">
          <ShieldBurnSweepModal
            key={`${accountPublicKey}-${burner.origin}-${burner.epoch}-${burner.chainId}-${modal}`}
            accountPublicKey={accountPublicKey}
            burner={burner}
            chainId={burner.chainId}
            actions={actions}
            defaultAction={modal === 'rotate' ? 'rotate' : 'retire'}
            onClose={() => setModal('none')}
            onCompleted={() => {
              balances.refresh();
              setModal('none');
            }}
          />
        </div>
      )}
    </div>
  );
};
