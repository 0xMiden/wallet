import React, { useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { formatUnits, parseUnits, type Address, type Hex } from 'viem';

import { formatAmountDisplay } from 'lib/i18n/amount-display';
import type { IShieldBurner } from 'lib/miden/db/types';
import type { ShieldActions } from 'lib/miden/front/use-shield';
import type { ShieldPendingConfirmView } from 'lib/shield/bridge-types';
import { shieldChainById, SHIELD_CHAIN_METADATA } from 'lib/shield/constants';
import { clampCallApproval } from 'lib/shield/provider';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';

import { ShieldFundDrawer } from './ShieldFundDrawer';
import { SHIELD_ZONE_THEME, shieldHostnameOf, truncateEvmAddress } from './ShieldZoneStyles';

export interface ShieldConfirmSheetProps {
  confirm: ShieldPendingConfirmView;
  accountPublicKey: string;
  burner?: IShieldBurner | null;
  actions: ShieldActions;
  onResolved?: (approved: boolean) => void;
  availableMidenBaseUnitsOverride?: bigint;
  standalone?: boolean;
}

function shieldTokenLabel(chainId: number, token: string, tokenType: string, tokenSymbol?: string): string {
  const meta = SHIELD_CHAIN_METADATA[chainId];
  if (tokenType === 'native') return meta?.nativeSymbol ?? 'ETH';
  if (tokenSymbol) return tokenSymbol;
  if (meta && token.toLowerCase() === meta.usdc.toLowerCase()) return 'USDC';
  if (meta && token.toLowerCase() === meta.wrappedNative.toLowerCase()) return meta.wrappedSymbol;
  return truncateEvmAddress(token);
}

function formatChangeAmount(
  chainId: number,
  token: string,
  rawAmount: string,
  tokenType: string,
  direction: 'in' | 'out',
  tokenDecimals?: number
): string {
  const prefix = direction === 'out' ? '-' : '+';
  try {
    const val = BigInt(rawAmount);
    if (tokenType === 'erc721' || tokenType === 'erc1155') return `${prefix}#${rawAmount}`;
    const meta = SHIELD_CHAIN_METADATA[chainId];
    let decimals: number | undefined = tokenDecimals;
    if (decimals === undefined) {
      if (tokenType === 'native') decimals = 18;
      else if (meta && token.toLowerCase() === meta.usdc.toLowerCase()) decimals = 6;
      else if (meta && token.toLowerCase() === meta.wrappedNative.toLowerCase()) decimals = 18;
    }
    if (decimals === undefined) {
      return `${prefix}${rawAmount} units`;
    }
    const isFixedUsdc = tokenType !== 'native' && decimals === 6;
    const minDigits = isFixedUsdc ? 2 : decimals > 6 || tokenType === 'native' ? 6 : 2;
    const displayed = formatAmountDisplay(val, {
      decimals,
      formatting: 'fixed',
      rounding: direction === 'out' ? 'up' : 'down',
      minimumFractionDigits: minDigits,
      trimTrailingZeros: !isFixedUsdc,
      grouping: false
    });
    return `${prefix}${displayed}`;
  } catch {
    return `${prefix}${rawAmount}`;
  }
}

function formatSuggestedClampAmount(rawAmount: string, decimals: number): string {
  const formatted = formatUnits(BigInt(rawAmount), decimals);
  return formatted.includes('.') ? formatted.replace(/\.?0+$/, '') : formatted;
}

export const ShieldConfirmSheet: React.FC<ShieldConfirmSheetProps> = ({
  confirm,
  accountPublicKey,
  burner,
  actions,
  onResolved,
  availableMidenBaseUnitsOverride,
  standalone = false
}) => {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const [fundOpen, setFundOpen] = useState(false);
  const [clampEnabledByIndex, setClampEnabledByIndex] = useState<Record<number, boolean>>({});
  const [clampAmountByIndex, setClampAmountByIndex] = useState<Record<number, string>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const chainMeta = shieldChainById(confirm.chainId);
  const unlimitedApprovals = useMemo(
    () =>
      (confirm.detectedApprovals ?? []).filter(
        a => a.isUnlimited && a.standard !== 'nft-all' && a.standard !== 'permit2'
      ),
    [confirm.detectedApprovals]
  );
  const permit2Approvals = useMemo(
    () => (confirm.detectedApprovals ?? []).filter(a => a.standard === 'permit2'),
    [confirm.detectedApprovals]
  );
  const nftAllApprovals = useMemo(
    () => (confirm.detectedApprovals ?? []).filter(a => a.standard === 'nft-all'),
    [confirm.detectedApprovals]
  );

  const activeBurnerForFunding: IShieldBurner = useMemo(
    () =>
      burner ?? {
        origin: confirm.origin,
        accountPublicKey,
        siteIndex: 0,
        epoch: 0,
        retry: 0,
        address: confirm.burnerAddress,
        mode: confirm.mode,
        chainId: confirm.chainId,
        dirtyApprovals: confirm.dirtyApprovals,
        activeApprovals: [],
        createdAt: confirm.createdAt,
        lastActiveAt: confirm.createdAt
      },
    [burner, confirm, accountPublicKey]
  );

  const buildClampedCallsPayload = (): Array<{ to: Address; value: string; data: Hex }> | undefined => {
    if (!confirm.calls || confirm.calls.length === 0) return undefined;
    let workingCalls = confirm.calls.map(c => ({
      to: c.to,
      value: BigInt(c.value),
      data: c.data
    }));

    let modified = false;
    for (const intent of unlimitedApprovals) {
      if (!clampEnabledByIndex[intent.callIndex]) continue;
      if (typeof intent.tokenDecimals !== 'number') {
        throw new Error(t('shieldClampDecimalsUnavailable'));
      }
      const humanVal = (clampAmountByIndex[intent.callIndex] ?? '').trim();
      if (!humanVal) {
        throw new Error(t('shieldClampAmountRequired'));
      }
      const parsedAmount = parseUnits(humanVal, intent.tokenDecimals);
      if (parsedAmount <= 0n) {
        throw new Error(t('shieldClampAmountRequired'));
      }
      workingCalls = clampCallApproval(workingCalls, intent.callIndex, parsedAmount);
      modified = true;
    }

    if (!modified) return undefined;
    return workingCalls.map(c => ({
      to: c.to,
      value: c.value.toString(),
      data: c.data
    }));
  };

  const handleDecision = async (approved: boolean) => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const clampedCalls = approved ? buildClampedCallsPayload() : undefined;
      await actions.resolveConfirm(confirm.id, approved, clampedCalls);
      onResolved?.(approved);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('smthWentWrong'));
    } finally {
      setSubmitting(false);
    }
  };

  const kindLabel =
    confirm.kind === 'tx'
      ? t('shieldConfirmKindTx')
      : confirm.kind === 'typed_data'
        ? t('shieldConfirmKindTypedData')
        : t('shieldConfirmKindMessage');

  return (
    <div
      data-testid="shield-confirm-sheet"
      className={cn(
        SHIELD_ZONE_THEME.public.sheetSurfaceClass,
        'flex flex-col gap-3 rounded-2xl p-3.5 shadow-xl',
        standalone && 'mx-auto my-4 w-full max-w-md'
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[#C7D2FE]/80 pb-2.5 dark:border-[#6366F1]/30">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={SHIELD_ZONE_THEME.public.badgeClass}>
              <span className={SHIELD_ZONE_THEME.public.accentDotClass} />
              {t('shieldZonePublicLabel')}
            </span>
            <span className={SHIELD_ZONE_THEME.public.chipClass}>
              {chainMeta?.shortName ?? String(confirm.chainId)}
            </span>
          </div>
          <div className="mt-1 truncate text-xs font-bold">{shieldHostnameOf(confirm.origin)}</div>
          <div className="mt-0.5 font-mono text-[11px] opacity-75 select-text">
            {truncateEvmAddress(confirm.burnerAddress)} ·{' '}
            {confirm.mode === 'sticky' ? t('shieldModeSticky') : t('shieldModeOneShot')}
          </div>
        </div>
        <span className="shrink-0 rounded-lg bg-[#4F46E5]/15 px-2 py-1 text-[11px] font-semibold text-[#312E81] dark:bg-[#6366F1]/25 dark:text-[#E0E7FF]">
          {kindLabel}
        </span>
      </div>

      {/* Transaction Simulation Diff or Message Preview */}
      {confirm.kind === 'tx' && (
        <div data-testid="shield-simulation-diff" className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'p-3')}>
          <div className="flex items-center justify-between text-[11px] font-semibold">
            <span>{t('shieldSimulationTitle')}</span>
            {confirm.simulation && (
              <span
                data-testid="shield-simulation-status"
                className={
                  confirm.simulation.ok
                    ? 'text-[#059669] dark:text-[#34D399]'
                    : confirm.simulation.limitedSimulation && confirm.simulation.gasEstimate === null
                      ? 'text-[#B45309] dark:text-[#FBBF24]'
                      : 'text-[#E11D48] dark:text-[#FB7185]'
                }
              >
                {confirm.simulation.ok
                  ? t('shieldSimulationSuccess')
                  : confirm.simulation.limitedSimulation && confirm.simulation.gasEstimate === null
                    ? t('shieldSimulationUnavailableShort')
                    : t('shieldSimulationFailed')}
              </span>
            )}
          </div>

          {confirm.simulation?.limitedSimulation && (
            <div
              data-testid="shield-limited-sim-banner"
              className={cn(SHIELD_ZONE_THEME.public.warningBoxClass, 'mt-2 p-2 text-[11px]')}
            >
              {t('shieldLimitedSimulationWarning')}
            </div>
          )}

          {confirm.simulation?.assetChanges && confirm.simulation.assetChanges.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-1.5 text-xs">
              {confirm.simulation.assetChanges.map((change, idx) => {
                const isOut = change.direction === 'out';
                return (
                  <li key={`${change.token}-${idx}`} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] font-medium opacity-85">
                      {shieldTokenLabel(confirm.chainId, change.token, change.tokenType, change.tokenSymbol)}
                    </span>
                    <span
                      className={cn(
                        'font-semibold tabular-nums',
                        isOut ? 'text-[#E11D48] dark:text-[#FB7185]' : 'text-[#059669] dark:text-[#34D399]'
                      )}
                    >
                      {formatChangeAmount(
                        confirm.chainId,
                        change.token,
                        change.amount,
                        change.tokenType,
                        change.direction,
                        change.tokenDecimals
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="mt-2 text-[11px] opacity-75">
              {confirm.simulation?.ok
                ? t('shieldSimulationNoBalanceChange')
                : (confirm.simulation?.revertReason ?? t('shieldSimulationUnavailable'))}
            </div>
          )}
        </div>
      )}

      {confirm.kind === 'personal_sign' && (
        <div className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'p-3 text-xs')}>
          <div className="mb-1 text-[11px] font-semibold opacity-75">{t('shieldMessagePreviewLabel')}</div>
          <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] select-text">
            {confirm.message ?? ''}
          </pre>
        </div>
      )}

      {confirm.kind === 'typed_data' && (
        <div className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'p-3 text-xs')}>
          <div className="mb-1 text-[11px] font-semibold opacity-75">{t('shieldTypedDataPreviewLabel')}</div>
          <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] select-text">
            {JSON.stringify(confirm.typedData ?? {}, null, 2)}
          </pre>
        </div>
      )}

      {/* Unlimited ERC-20 Approval Amber Callout + 1-Tap Clamp */}
      {unlimitedApprovals.map(intent => {
        const isClamped = Boolean(clampEnabledByIndex[intent.callIndex]);
        const tokenDecimals = intent.tokenDecimals;
        const canClamp = typeof tokenDecimals === 'number';
        const tokenLabel = intent.tokenSymbol ?? truncateEvmAddress(intent.token);
        return (
          <div
            key={`erc20-${intent.callIndex}`}
            data-testid={`shield-unlimited-approval-${intent.callIndex}`}
            className={SHIELD_ZONE_THEME.public.warningBoxClass}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold">{t('shieldUnlimitedApprovalTitle')}</span>
              <button
                type="button"
                data-testid={`shield-clamp-toggle-${intent.callIndex}`}
                disabled={!canClamp}
                onClick={() => {
                  if (!canClamp) return;
                  setClampEnabledByIndex(prev => ({ ...prev, [intent.callIndex]: !isClamped }));
                  setClampAmountByIndex(prev => {
                    if (prev[intent.callIndex]) return prev;
                    const outChange = confirm.simulation?.assetChanges.find(
                      c =>
                        c.direction === 'out' &&
                        c.tokenType === 'erc20' &&
                        c.token.toLowerCase() === intent.token.toLowerCase()
                    );
                    const suggested = outChange ? formatSuggestedClampAmount(outChange.amount, tokenDecimals) : '50';
                    return { ...prev, [intent.callIndex]: suggested };
                  });
                }}
                className={cn(
                  'rounded-lg px-2 py-0.5 text-[11px] font-semibold text-pure-white transition disabled:cursor-not-allowed disabled:opacity-50',
                  isClamped ? 'bg-[#059669] dark:bg-[#10B981]' : 'bg-[#D97706] hover:bg-[#B45309]'
                )}
              >
                {isClamped ? t('shieldClampedBadge') : t('shieldClampToExact')}
              </button>
            </div>
            <p className="mt-1 text-[11px] opacity-90">
              {t('shieldUnlimitedApprovalDesc', {
                token: tokenLabel,
                spender: truncateEvmAddress(intent.spender)
              })}
            </p>
            {!canClamp && (
              <p className="mt-1 text-[11px] font-medium opacity-85">{t('shieldClampDecimalsUnavailable')}</p>
            )}
            {isClamped && canClamp && (
              <div className="mt-2 flex items-center gap-2 rounded-lg border border-[#F59E0B]/70 bg-pure-white px-2.5 py-1.5 text-[#17153B] dark:bg-[#14132E]/90 dark:text-[#EEF2FF]">
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={clampAmountByIndex[intent.callIndex] ?? ''}
                  onChange={e => setClampAmountByIndex(prev => ({ ...prev, [intent.callIndex]: e.target.value }))}
                  placeholder={t('shieldClampInputPlaceholder')}
                  aria-label={t('shieldClampToExact')}
                  data-testid={`shield-clamp-input-${intent.callIndex}`}
                  className="w-full bg-transparent text-xs font-semibold outline-none select-text"
                />
                <span className="shrink-0 text-[11px] font-semibold opacity-75">{tokenLabel}</span>
              </div>
            )}
          </div>
        );
      })}

      {/* Permit2 Approval / Signature Amber Callout */}
      {permit2Approvals.map(intent => {
        const tokenLabel = intent.tokenSymbol ?? truncateEvmAddress(intent.token);
        return (
          <div
            key={`permit2-${intent.callIndex}`}
            data-testid={`shield-permit2-approval-${intent.callIndex}`}
            className={SHIELD_ZONE_THEME.public.warningBoxClass}
          >
            <div className="text-xs font-bold">{t('shieldPermit2ApprovalTitle')}</div>
            <p className="mt-1 text-[11px] opacity-90">
              {t('shieldPermit2ApprovalDesc', {
                token: tokenLabel,
                spender: truncateEvmAddress(intent.spender)
              })}
            </p>
          </div>
        );
      })}

      {/* NFT Collection-wide setApprovalForAll Amber Callout */}
      {nftAllApprovals.map(intent => (
        <div
          key={`nft-${intent.callIndex}`}
          data-testid={`shield-nft-all-approval-${intent.callIndex}`}
          className={SHIELD_ZONE_THEME.public.warningBoxClass}
        >
          <div className="text-xs font-bold">{t('shieldNftAllApprovalTitle')}</div>
          <p className="mt-1 text-[11px] opacity-90">
            {t('shieldNftAllApprovalDesc', {
              token: truncateEvmAddress(intent.token),
              spender: truncateEvmAddress(intent.spender)
            })}
          </p>
        </div>
      ))}

      {/* Gas Fee Guarantee + Inline Fund-First Trigger */}
      {confirm.kind === 'tx' && (
        <div
          className={cn(
            SHIELD_ZONE_THEME.public.cardSurfaceClass,
            'flex items-center justify-between gap-2 px-3 py-2 text-[11px]'
          )}
        >
          <div>
            <div className="font-semibold">
              {t('shieldFeeGuarantee', { fee: confirm.feeEstimateUsd ?? '$0.02', cap: '$0.50' })}
            </div>
            <div className="opacity-75">{t('shieldFeeZeroOnRevert')}</div>
          </div>
          <button
            type="button"
            data-testid="shield-confirm-open-fund"
            onClick={() => setFundOpen(o => !o)}
            className={SHIELD_ZONE_THEME.public.subtleBtnClass}
          >
            {t('shieldFundFirstButton')}
          </button>
        </div>
      )}

      {fundOpen && (
        <ShieldFundDrawer
          key={`${accountPublicKey}-${activeBurnerForFunding.origin}-${activeBurnerForFunding.epoch}-${confirm.chainId}`}
          accountPublicKey={accountPublicKey}
          burner={activeBurnerForFunding}
          chainId={confirm.chainId}
          actions={actions}
          availableMidenBaseUnitsOverride={availableMidenBaseUnitsOverride}
          onClose={() => setFundOpen(false)}
          onSuccess={() => setFundOpen(false)}
        />
      )}

      {errorMsg && (
        <div
          data-testid="shield-confirm-error"
          className="rounded-lg border border-[#F43F5E]/50 bg-[#FFF1F2] px-2.5 py-1.5 text-[11px] text-[#9F1239] dark:border-[#F43F5E]/40 dark:bg-[#4C0519]/75 dark:text-[#FECDD3]"
        >
          {errorMsg}
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          data-testid="shield-confirm-reject"
          disabled={submitting}
          onClick={() => void handleDecision(false)}
          className={cn(SHIELD_ZONE_THEME.public.subtleBtnClass, 'flex-1 py-2')}
        >
          {t('reject')}
        </button>
        <button
          type="button"
          data-testid="shield-confirm-approve"
          disabled={submitting}
          onClick={() => void handleDecision(true)}
          className={cn(SHIELD_ZONE_THEME.public.primaryBtnClass, 'flex-1 py-2')}
        >
          {submitting ? t('processing') : t('confirm')}
        </button>
      </div>
    </div>
  );
};

export const ShieldConfirmStandalone: React.FC<{ confirmId: string }> = ({ confirmId }) => {
  const { t } = useTranslation();
  const [confirmView, setConfirmView] = useState<ShieldPendingConfirmView | null | undefined>(undefined);
  const [matchedBurner, setMatchedBurner] = useState<IShieldBurner | null>(null);
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? '');

  React.useEffect(() => {
    let cancelled = false;
    void useWalletStore
      .getState()
      .shieldGetPendingConfirm(confirmId)
      .then(v => {
        if (!cancelled) setConfirmView(v);
      })
      .catch(() => {
        if (!cancelled) setConfirmView(null);
      });
    return () => {
      cancelled = true;
    };
  }, [confirmId]);

  React.useEffect(() => {
    if (!accountPublicKey || !confirmView) {
      setMatchedBurner(null);
      return;
    }
    let cancelled = false;
    void useWalletStore
      .getState()
      .shieldListBurners(accountPublicKey, true)
      .then(list => {
        if (cancelled) return;
        const found = list.find(b => b.address.toLowerCase() === confirmView.burnerAddress.toLowerCase()) ?? null;
        setMatchedBurner(found);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, confirmView]);

  const actions: ShieldActions = useMemo(
    () => ({
      connectTab: async (origin, chainId, mode) =>
        useWalletStore.getState().shieldConnectTab(accountPublicKey, origin, chainId, mode),
      disconnectTab: async origin => useWalletStore.getState().shieldDisconnectTab(origin),
      switchChain: async (origin, chainId) =>
        useWalletStore.getState().shieldSwitchChain(accountPublicKey, origin, chainId),
      setMode: async (origin, mode) => useWalletStore.getState().shieldSetMode(accountPublicKey, origin, mode),
      rotateBurner: async (origin, chainId) =>
        useWalletStore.getState().shieldRotateBurner(accountPublicKey, origin, chainId ?? confirmView?.chainId ?? 8453),
      retireBurner: async origin => useWalletStore.getState().shieldRetireBurner(accountPublicKey, origin),
      updateBurner: async (origin, patch) =>
        useWalletStore.getState().shieldUpdateBurner(accountPublicKey, origin, patch),
      listBurners: async includeRetired =>
        useWalletStore.getState().shieldListBurners(accountPublicKey, includeRetired),
      resolveConfirm: async (id, approved, clampedCalls) =>
        useWalletStore.getState().shieldResolveConfirm(id, approved, clampedCalls),
      getPendingConfirm: async id => useWalletStore.getState().shieldGetPendingConfirm(id),
      previewAddresses: async (start, count, epochs) =>
        useWalletStore.getState().shieldPreviewAddresses(accountPublicKey, start, count, epochs),
      getTransitRingStatus: async () => useWalletStore.getState().shieldGetTransitRingStatus(accountPublicKey),
      ensureTransitRing: async () => useWalletStore.getState().shieldEnsureTransitRing(accountPublicKey),
      submitInternalBatch: async (origin, chainId, calls, target) =>
        useWalletStore.getState().shieldSubmitInternalBatch(accountPublicKey, origin, chainId, calls, target),
      refreshState: async () => undefined
    }),
    [accountPublicKey, confirmView?.chainId]
  );

  if (confirmView === undefined) {
    return <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted">{t('loading')}</div>;
  }

  if (!confirmView) {
    return (
      <div className="mx-auto my-8 max-w-sm rounded-2xl border border-hairline bg-surface-solid p-5 text-center text-xs text-muted">
        {t('shieldConfirmExpired')}
      </div>
    );
  }

  return (
    <ShieldConfirmSheet
      key={confirmView.id}
      confirm={confirmView}
      accountPublicKey={accountPublicKey}
      burner={matchedBurner}
      actions={actions}
      standalone
      onResolved={() => {
        if (typeof window !== 'undefined' && typeof window.close === 'function') {
          window.close();
        }
      }}
    />
  );
};
