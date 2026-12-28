import React, { useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import type { IShieldBurner, IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import { formatShieldUsdcBalance, type ShieldActions } from 'lib/miden/front/use-shield';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNearIntentsConfig } from 'lib/one-click/config';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { resolveOneClickUsdcPair, shieldChainById } from 'lib/shield/constants';
import {
  computeMaxFundableFromMiden,
  evaluateFundingDirtyGuard,
  fundShieldBurner,
  type DirtyApprovalFundingAction
} from 'lib/shield/funding';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { getUsdcxXReserveSource } from 'lib/usdcx/constant';

import { SHIELD_PRESET_FUND_AMOUNTS, SHIELD_ZONE_THEME, truncateEvmAddress } from './ShieldZoneStyles';

export interface ShieldFundDrawerProps {
  accountPublicKey: string;
  burner: IShieldBurner;
  chainId: number;
  actions: ShieldActions;
  availableMidenBaseUnitsOverride?: bigint;
  faucetIdOverride?: string;
  onSuccess?: (info: { txId: string; rotatedBurner?: IShieldBurner }) => void;
  onClose: () => void;
  onFundSubmitOverride?: (params: {
    amountUsd: string;
    dirtyAction: DirtyApprovalFundingAction;
  }) => Promise<
    { status: 'submitted'; txId: string; rotatedBurner?: IShieldBurner } | { status: 'blocked_dirty_approvals' }
  >;
}

export const ShieldFundDrawer: React.FC<ShieldFundDrawerProps> = ({
  accountPublicKey,
  burner,
  chainId,
  actions,
  availableMidenBaseUnitsOverride,
  faucetIdOverride,
  onSuccess,
  onClose,
  onFundSubmitOverride
}) => {
  const { t } = useTranslation();
  const balancesForAccount = useWalletStore(s => s.balances[accountPublicKey]);

  const { availableBaseUnits, faucetId } = useMemo(() => {
    if (availableMidenBaseUnitsOverride !== undefined) {
      return { availableBaseUnits: availableMidenBaseUnitsOverride, faucetId: faucetIdOverride ?? 'usdcx-faucet' };
    }
    const list = balancesForAccount ?? [];
    const usdcLike = list.find(
      b => b.tokenSlug === 'USDCx' || b.tokenSlug === 'USDC' || b.tokenSlug.startsWith('USDC')
    );
    if (!usdcLike) {
      return { availableBaseUnits: 0n, faucetId: faucetIdOverride ?? '' };
    }
    const rawUnits = usdcLike.balanceBaseUnits
      ? BigInt(usdcLike.balanceBaseUnits)
      : BigInt(Math.floor(usdcLike.balance * 1_000_000));
    return { availableBaseUnits: rawUnits, faucetId: faucetIdOverride ?? usdcLike.tokenId };
  }, [availableMidenBaseUnitsOverride, balancesForAccount, faucetIdOverride]);

  const maxFundable = useMemo(() => computeMaxFundableFromMiden(availableBaseUnits, 6), [availableBaseUnits]);
  const chainMeta = shieldChainById(chainId);

  const [amountUsd, setAmountUsd] = useState<string>(() =>
    maxFundable.baseUnits >= 50_000_000n
      ? '50'
      : maxFundable.baseUnits > 0n && maxFundable.formatted !== '0'
        ? maxFundable.formatted
        : ''
  );
  const [dirtyBlocked, setDirtyBlocked] = useState<boolean>(() => evaluateFundingDirtyGuard(burner, 'prompt').blocked);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [txDoneId, setTxDoneId] = useState<string | null>(null);

  const numericAmount = Number(amountUsd);
  const maxUsdNum = Number(maxFundable.formatted || '0');
  const exceedsAvailable = availableBaseUnits > 0n && Number.isFinite(numericAmount) && numericAmount > maxUsdNum;
  const canSubmit =
    !submitting && availableBaseUnits > 0n && Number.isFinite(numericAmount) && numericAmount > 0 && !exceedsAvailable;

  const submitFunding = async (dirtyAction: DirtyApprovalFundingAction) => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (onFundSubmitOverride) {
        const res = await onFundSubmitOverride({ amountUsd, dirtyAction });
        if (res.status === 'blocked_dirty_approvals') {
          setDirtyBlocked(true);
          return;
        }
        setTxDoneId(res.txId);
        onSuccess?.({ txId: res.txId, rotatedBurner: res.rotatedBurner });
        return;
      }

      if (!faucetId) {
        throw new Error(t('shieldFundNoMidenUsdc'));
      }
      let xReserveSource;
      if (chainId === 1) {
        try {
          xReserveSource = getUsdcxXReserveSource(1);
        } catch {
          xReserveSource = undefined;
        }
      }
      const bridgeSnap = getBridgeConfigSnapshot();
      const rail: 'xreserve' | 'one-click' = xReserveSource ? 'xreserve' : 'one-click';

      let networkFeeBudget: IUsdcxNetworkFeeBudget | undefined;
      let pair: ReturnType<typeof resolveOneClickUsdcPair> = null;
      const nearIntentsConfig = rail === 'one-click' ? getNearIntentsConfig(bridgeSnap) : null;
      if (rail === 'xreserve') {
        const est = await useWalletStore.getState().estimateUsdcxBurnFee(accountPublicKey, chainId);
        if (est.outcome !== 'measured') {
          throw new Error(t('shieldFundFeeUnavailable'));
        }
        networkFeeBudget = { faucetId: est.faucetId, maxAmount: est.reserve.toString(), scope: est.scope };
      } else {
        pair = resolveOneClickUsdcPair(nearIntentsConfig, chainId);
        if (!pair || !nearIntentsConfig) {
          throw new Error(t('shieldFundRouteUnavailable'));
        }
      }

      const outcome = await fundShieldBurner({
        accountPublicKey,
        origin: burner.origin,
        chainId,
        amountUsd,
        availableMidenBaseUnits: availableBaseUnits,
        faucetId,
        burner,
        dirtyAction,
        rail,
        networkFeeBudget,
        nearIntentsConfig: nearIntentsConfig ?? undefined,
        midenAsset: pair?.midenAsset,
        evmUsdcAsset: pair?.evmUsdcAsset,
        preferTransitRing: true,
        deps: {
          accountAddress: accountPublicKey,
          rotateBurner: (_pk, orig, cid) => actions.rotateBurner(orig, cid),
          revokeDirtyApprovals: async (target, calls) => {
            await actions.submitInternalBatch(
              target.origin,
              chainId,
              calls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
              { siteIndex: target.siteIndex, epoch: target.epoch }
            );
          },
          onApprovalsUpdated: async (target, remainingApprovals) => {
            await actions.updateBurner(target.origin, {
              dirtyApprovals: remainingApprovals.length > 0,
              activeApprovals: remainingApprovals
            });
          },
          getTransitRingStatus: actions.getTransitRingStatus,
          ensureTransitRing: actions.ensureTransitRing,
          getTransitBalance: async (transitAccountId, reqFaucetId) => {
            const list = useWalletStore.getState().balances[transitAccountId] ?? [];
            const match = list.find(b => b.tokenId === reqFaucetId);
            if (!match) return 0n;
            return match.balanceBaseUnits
              ? BigInt(match.balanceBaseUnits)
              : BigInt(Math.floor(match.balance * 1_000_000));
          },
          networkName: getEffectiveNetworkName()
        }
      });

      if (outcome.status === 'blocked_dirty_approvals') {
        setDirtyBlocked(true);
        return;
      }
      setTxDoneId(outcome.txId);
      onSuccess?.({
        txId: outcome.txId,
        rotatedBurner: outcome.burner.address !== burner.address ? outcome.burner : undefined
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('shieldFundFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="shield-fund-drawer"
      className={cn(SHIELD_ZONE_THEME.public.sheetSurfaceClass, 'rounded-2xl p-3.5 shadow-lg')}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold tracking-tight">{t('shieldFundTitle')}</h3>
          <p className="mt-0.5 text-[11px] opacity-75">
            {t('shieldFundSubtitle', {
              chain: chainMeta?.shortName ?? String(chainId),
              address: truncateEvmAddress(burner.address)
            })}
          </p>
        </div>
        <button
          type="button"
          data-testid="shield-fund-close"
          onClick={onClose}
          aria-label={t('close')}
          className="rounded-lg px-1.5 py-0.5 text-xs opacity-70 hover:bg-[#0F172A]/5 hover:opacity-100 dark:hover:bg-pure-white/10"
        >
          {t('close')}
        </button>
      </div>

      {dirtyBlocked && (
        <div
          data-testid="shield-dirty-approvals-warning"
          className={cn(SHIELD_ZONE_THEME.public.warningBoxClass, 'mt-3 text-xs')}
        >
          <div className="font-semibold">{t('shieldDirtyApprovalsTitle')}</div>
          <p className="mt-1 text-[11px] opacity-90">
            {t('shieldDirtyApprovalsDescription', { count: burner.activeApprovals.length })}
          </p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="shield-dirty-rotate-btn"
              disabled={submitting}
              onClick={() => void submitFunding('rotate')}
              className={SHIELD_ZONE_THEME.public.primaryBtnClass}
            >
              {t('shieldRotateToCleanBurner')}
            </button>
            <button
              type="button"
              data-testid="shield-dirty-revoke-btn"
              disabled={submitting}
              onClick={() => void submitFunding('revoke-and-fund')}
              className={SHIELD_ZONE_THEME.public.subtleBtnClass}
            >
              {t('shieldRevokeAndFund')}
            </button>
          </div>
        </div>
      )}

      <div className="mt-3">
        <div className="flex items-center justify-between text-[11px]">
          <span className="opacity-75">{t('shieldFundAmountLabel')}</span>
          <button
            type="button"
            data-testid="shield-fund-max-btn"
            onClick={() => setAmountUsd(maxFundable.formatted)}
            className="font-semibold text-[#4F46E5] hover:underline dark:text-[#818CF8]"
          >
            {t('shieldFundAvailableUncapped', { amount: formatShieldUsdcBalance(maxFundable.baseUnits) })}
          </button>
        </div>

        <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-[#C7D2FE] bg-pure-white px-3 py-2 text-[#17153B] dark:border-[#6366F1]/40 dark:bg-[#1E1B4B] dark:text-[#EEF2FF]">
          <span className="text-sm font-semibold opacity-70">$</span>
          <input
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={amountUsd}
            onChange={e => setAmountUsd(e.target.value)}
            placeholder={t('shieldFundAmountPlaceholder')}
            aria-label={t('shieldFundAmountLabel')}
            data-testid="shield-fund-amount-input"
            className="w-full bg-transparent text-sm font-semibold outline-none select-text"
          />
          <span className="text-[11px] font-semibold opacity-70">USDC</span>
        </div>

        <div className="mt-2 flex flex-wrap gap-1.5">
          {SHIELD_PRESET_FUND_AMOUNTS.map(preset => {
            const presetTooHigh = availableBaseUnits < BigInt(preset) * 1_000_000n;
            return (
              <button
                key={preset}
                type="button"
                disabled={presetTooHigh}
                onClick={() => setAmountUsd(preset)}
                className={cn(
                  SHIELD_ZONE_THEME.public.chipClass,
                  'disabled:cursor-not-allowed disabled:opacity-45',
                  amountUsd === preset && 'border-[#4F46E5] bg-[#4F46E5]/15 font-semibold'
                )}
              >
                ${preset}
              </button>
            );
          })}
          {(() => {
            const noAvailable = availableBaseUnits <= 0n;
            return (
              <button
                type="button"
                disabled={noAvailable}
                onClick={() => setAmountUsd(maxFundable.formatted)}
                className={cn(SHIELD_ZONE_THEME.public.chipClass, 'disabled:cursor-not-allowed disabled:opacity-45')}
              >
                {t('max')}
              </button>
            );
          })()}
        </div>

        {(availableBaseUnits <= 0n || exceedsAvailable) && (
          <div
            data-testid="shield-fund-insufficient"
            className="mt-2 text-[11px] font-medium text-[#B45309] dark:text-[#FCD34D]"
          >
            {t('shieldFundInsufficientBalance')}
          </div>
        )}

        <div className="mt-2.5 rounded-xl border border-[#C7D2FE]/80 bg-pure-white/90 px-2.5 py-2 text-[11px] opacity-85 dark:border-[#6366F1]/30 dark:bg-[#1E1B4B]/75">
          {t('shieldFundGaslessNote')}
        </div>
      </div>

      {errorMsg && (
        <div
          data-testid="shield-fund-error"
          className="mt-2.5 rounded-lg border border-[#F43F5E]/50 bg-[#FFF1F2] px-2.5 py-1.5 text-[11px] text-[#9F1239] dark:border-[#F43F5E]/40 dark:bg-[#4C0519]/75 dark:text-[#FECDD3]"
        >
          {errorMsg}
        </div>
      )}

      {txDoneId && (
        <div
          data-testid="shield-fund-success"
          className="mt-2.5 rounded-lg border border-[#10B981]/50 bg-[#ECFDF5] px-2.5 py-1.5 text-[11px] text-[#065F46] dark:border-[#34D399]/40 dark:bg-[#064E3B]/70 dark:text-[#A7F3D0]"
        >
          {t('shieldFundSubmitted')}
        </div>
      )}

      {!dirtyBlocked && (
        <div className="mt-3 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={SHIELD_ZONE_THEME.public.subtleBtnClass}>
            {t('cancel')}
          </button>
          <button
            type="button"
            data-testid="shield-fund-submit-btn"
            disabled={!canSubmit}
            onClick={() => void submitFunding('prompt')}
            className={SHIELD_ZONE_THEME.public.primaryBtnClass}
          >
            {submitting ? t('shieldFundSubmitting') : t('shieldFundSubmit')}
          </button>
        </div>
      )}
    </div>
  );
};
