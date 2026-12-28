import React, { useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { formatUnits } from 'viem';

import type { IShieldBurner } from 'lib/miden/db/types';
import {
  createShieldEthCall,
  formatShieldNativeBalance,
  formatShieldUsdcBalance,
  type ShieldActions
} from 'lib/miden/front/use-shield';
import { shieldChainById } from 'lib/shield/constants';
import {
  buildDefaultReturnToMidenCalls,
  estimateShieldSweepDeductFeeUsdc,
  evaluateSweepSafetyGate,
  executeBurnAndSweep,
  scanBurnerInventory,
  type ShieldBurnerInventory
} from 'lib/shield/sweep';
import { cn } from 'lib/ui/util';

import { SHIELD_ZONE_THEME, shieldHostnameOf, truncateEvmAddress } from './ShieldZoneStyles';

function formatErc20InventoryBalance(balance: bigint, decimals?: number): string {
  if (decimals === undefined) return `${balance.toString()} units`;
  const formatted = formatUnits(balance, decimals);
  const trimmed = formatted.includes('.')
    ? formatted.slice(0, formatted.indexOf('.') + 7).replace(/\.?0+$/, '')
    : formatted;
  return trimmed || '0';
}

export interface ShieldBurnSweepModalProps {
  accountPublicKey: string;
  burner: IShieldBurner;
  chainId: number;
  actions: ShieldActions;
  defaultAction?: 'retire' | 'rotate';
  sweepOnly?: boolean;
  inventoryOverride?: ShieldBurnerInventory;
  onExecuteOverride?: (params: { action: 'retire' | 'rotate'; acknowledgeIlliquid: boolean }) => Promise<{
    status: 'completed' | 'blocked_illiquid_assets' | 'pending_settlement';
    sweptUsdcAmount?: bigint;
    sweepJobId?: string;
    sweepTxHash?: string;
  }>;
  onClose: () => void;
  onCompleted?: () => void;
}

export const ShieldBurnSweepModal: React.FC<ShieldBurnSweepModalProps> = ({
  accountPublicKey,
  burner,
  chainId,
  actions,
  defaultAction = 'retire',
  sweepOnly = false,
  inventoryOverride,
  onExecuteOverride,
  onClose,
  onCompleted
}) => {
  const { t } = useTranslation();
  const [inventory, setInventory] = useState<ShieldBurnerInventory | null>(inventoryOverride ?? null);
  const [loading, setLoading] = useState(!inventoryOverride);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanTick, setScanTick] = useState(0);
  const [ackIlliquid, setAckIlliquid] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingInfo, setPendingInfo] = useState<{ jobId?: string; txHash?: string } | null>(null);
  const scanFailedTextRef = useRef(t('shieldSweepScanFailed'));
  scanFailedTextRef.current = t('shieldSweepScanFailed');

  useEffect(() => {
    if (inventoryOverride) {
      setInventory(inventoryOverride);
      setScanError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setScanError(null);
    void scanBurnerInventory({
      chainId,
      burnerAddress: burner.address,
      ethCall: createShieldEthCall(chainId)
    })
      .then(inv => {
        if (!cancelled) {
          setInventory(inv);
          setScanError(null);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInventory(null);
          setScanError(scanFailedTextRef.current);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [burner.address, chainId, inventoryOverride, scanTick]);

  const safetyGate = inventory
    ? evaluateSweepSafetyGate(inventory, { explicitlyAcknowledgeArchiveWithIlliquidAssets: ackIlliquid })
    : { canProceed: false, nfts: [], lpPositions: [] };
  const hasIlliquid = (inventory?.nfts.length ?? 0) > 0 || (inventory?.lpPositions.length ?? 0) > 0;
  const hasUnswappedErc20s = inventory?.liquidErc20s.some(token => token.balance > 0n) ?? false;
  const hasNativeWei = (inventory?.nativeWei ?? 0n) > 0n;
  const requiresArchiveOverride = hasIlliquid || hasUnswappedErc20s || hasNativeWei;
  const isArchivedOrRecovered = burner.origin.startsWith('recovered://') || Boolean(burner.retiredAt);
  const skipLifecycleMutation = isArchivedOrRecovered || sweepOnly;
  const canProceed =
    Boolean(inventory) &&
    safetyGate.canProceed &&
    (!hasUnswappedErc20s || ackIlliquid) &&
    (!hasNativeWei || ackIlliquid);
  const chainMeta = shieldChainById(chainId);

  const handleRun = async (action: 'retire' | 'rotate') => {
    if (!inventory || pendingInfo) return;
    setSubmitting(true);
    setErrorMsg(null);
    setPendingInfo(null);
    try {
      if (onExecuteOverride) {
        const res = await onExecuteOverride({ action, acknowledgeIlliquid: ackIlliquid });
        if (res.status === 'blocked_illiquid_assets') {
          setErrorMsg(t('shieldSweepIlliquidBlocked'));
          return;
        }
        if (res.status === 'pending_settlement') {
          setPendingInfo({ jobId: res.sweepJobId, txHash: res.sweepTxHash });
          return;
        }
        onCompleted?.();
        return;
      }

      const outcome = await executeBurnAndSweep({
        accountPublicKey,
        origin: burner.origin,
        burner,
        destinationMidenAddress: accountPublicKey,
        inventory,
        action,
        explicitlyAcknowledgeArchiveWithIlliquidAssets: ackIlliquid,
        deps: {
          buildReturnToMidenCalls: buildDefaultReturnToMidenCalls,
          estimateDeductFeeUsdc: estimateShieldSweepDeductFeeUsdc,
          submitSweepBatch: calls =>
            actions.submitInternalBatch(
              burner.origin,
              chainId,
              calls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
              { siteIndex: burner.siteIndex, epoch: burner.epoch }
            ),
          retireBurner: skipLifecycleMutation ? async () => burner : (_pk, origin) => actions.retireBurner(origin),
          rotateBurner: skipLifecycleMutation
            ? async () => burner
            : (_pk, origin, cid) => actions.rotateBurner(origin, cid)
        }
      });

      if (outcome.status === 'blocked_illiquid_assets') {
        setErrorMsg(t('shieldSweepIlliquidBlocked'));
        return;
      }
      if (outcome.status === 'pending_settlement') {
        setPendingInfo({ jobId: outcome.sweepJobId, txHash: outcome.sweepTxHash });
        return;
      }
      onCompleted?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('smthWentWrong'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="shield-burn-sweep-modal"
      className={cn(SHIELD_ZONE_THEME.public.sheetSurfaceClass, 'rounded-2xl p-3.5 shadow-xl')}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold">{t('shieldBurnSweepTitle')}</h3>
          <p className="mt-0.5 text-[11px] opacity-75">
            {t('shieldBurnSweepSubtitle', {
              site: shieldHostnameOf(burner.origin),
              address: truncateEvmAddress(burner.address)
            })}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="rounded-lg px-1.5 py-0.5 text-xs opacity-70 hover:bg-[#0F172A]/5 hover:opacity-100 dark:hover:bg-pure-white/10"
        >
          {t('close')}
        </button>
      </div>

      <div className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'mt-3 p-3 text-xs')}>
        {loading ? (
          <div className="text-[11px] opacity-75">{t('shieldScanningInventory')}</div>
        ) : scanError ? (
          <div
            data-testid="shield-sweep-scan-error"
            className="flex items-center justify-between gap-2 text-[11px] text-[#E11D48] dark:text-[#FB7185]"
          >
            <span>{scanError}</span>
            <button
              type="button"
              data-testid="shield-sweep-retry-btn"
              onClick={() => setScanTick(n => n + 1)}
              className={SHIELD_ZONE_THEME.public.subtleBtnClass}
            >
              {t('shieldRetryScan')}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="opacity-75">{t('shieldInventoryChain')}</span>
              <span className="font-semibold">{chainMeta?.name ?? String(chainId)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="opacity-75">USDC</span>
              <span className="font-semibold tabular-nums">
                ${formatShieldUsdcBalance(inventory?.usdcBalance ?? 0n)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="opacity-75">{chainMeta?.nativeSymbol ?? 'ETH'}</span>
              <span className="font-semibold tabular-nums">
                {formatShieldNativeBalance(inventory?.nativeWei ?? 0n)}
              </span>
            </div>
            {(inventory?.liquidErc20s ?? []).map(token => (
              <div key={token.tokenAddress} className="flex items-center justify-between">
                <span className="opacity-75">{token.symbol}</span>
                <span className="font-mono text-[11px] tabular-nums">
                  {formatErc20InventoryBalance(token.balance, token.decimals)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {requiresArchiveOverride && (
        <div
          data-testid="shield-sweep-illiquid-gate"
          className={cn(SHIELD_ZONE_THEME.public.warningBoxClass, 'mt-3 text-xs')}
        >
          <div className="font-bold">{t('shieldSweepIlliquidTitle')}</div>
          {hasIlliquid && (
            <p className="mt-1 text-[11px]">
              {t('shieldSweepIlliquidDesc', {
                nfts: inventory?.nfts.length ?? 0,
                lps: inventory?.lpPositions.length ?? 0
              })}
            </p>
          )}
          {hasUnswappedErc20s && (
            <p className="mt-1 text-[11px]">
              {t('shieldSweepUnswappedDesc', {
                tokens: inventory?.liquidErc20s.filter(tok => tok.balance > 0n).length ?? 0
              })}
            </p>
          )}
          {hasNativeWei && (
            <p className="mt-1 text-[11px]">
              {t('shieldSweepNativeDesc', {
                symbol: chainMeta?.nativeSymbol ?? 'ETH'
              })}
            </p>
          )}
          <label className="mt-2 flex cursor-pointer items-start gap-2 text-[11px] font-medium">
            <input
              type="checkbox"
              data-testid="shield-sweep-illiquid-override"
              checked={ackIlliquid}
              onChange={e => setAckIlliquid(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-[#D97706]"
            />
            <span>{t('shieldSweepIlliquidConfirmCheck')}</span>
          </label>
        </div>
      )}

      {pendingInfo && (
        <div
          data-testid="shield-sweep-pending"
          className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'mt-2.5 p-2.5 text-[11px]')}
        >
          <div>{t('shieldSweepPendingSettlement')}</div>
          {(pendingInfo.txHash ?? pendingInfo.jobId) && (
            <div className="mt-1 truncate font-mono opacity-75 select-text">
              {pendingInfo.txHash ?? pendingInfo.jobId}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="mt-2.5 rounded-lg border border-[#F43F5E]/50 bg-[#FFF1F2] px-2.5 py-1.5 text-[11px] text-[#9F1239] dark:border-[#F43F5E]/40 dark:bg-[#4C0519]/75 dark:text-[#FECDD3]">
          {errorMsg}
        </div>
      )}

      <div className="mt-3 flex items-center gap-2">
        {!skipLifecycleMutation && (
          <button
            type="button"
            data-testid="shield-sweep-rotate-btn"
            disabled={loading || submitting || Boolean(scanError) || Boolean(pendingInfo) || !canProceed}
            onClick={() => void handleRun('rotate')}
            className={cn(
              defaultAction === 'rotate'
                ? SHIELD_ZONE_THEME.public.primaryBtnClass
                : SHIELD_ZONE_THEME.public.subtleBtnClass,
              'flex-1 py-2'
            )}
          >
            {t('shieldSweepAndRotate')}
          </button>
        )}
        <button
          type="button"
          data-testid="shield-sweep-retire-btn"
          disabled={loading || submitting || Boolean(scanError) || Boolean(pendingInfo) || !canProceed}
          onClick={() => void handleRun('retire')}
          className={cn(
            defaultAction === 'retire' || skipLifecycleMutation
              ? SHIELD_ZONE_THEME.public.primaryBtnClass
              : SHIELD_ZONE_THEME.public.subtleBtnClass,
            'flex-1 py-2'
          )}
        >
          {submitting ? t('processing') : skipLifecycleMutation ? t('shieldSweepToMiden') : t('shieldBurnAndRetire')}
        </button>
      </div>
    </div>
  );
};
