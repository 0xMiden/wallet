import React, { FC, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { AlertSheet, Button, ButtonVariant, ErrorLine, Notice, Pill, UsdAmount } from 'components/ui';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { MAX_PREDICTIONS_BURNER_INDEX } from 'lib/miden/predictions-key/derive';
import { PREDICTIONS_MAX_CONSECUTIVE_UNFUNDED_BURNERS } from 'lib/predictions/config';
import { classifyPredictionsError } from 'lib/predictions/errors';
import { computePredictionBurnerEquityUsd, usePredictionsStore } from 'lib/predictions/store';
import { useWalletStore } from 'lib/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { truncateAddress } from 'utils/string';

export interface PredictionsTradingAddressSwitcherProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
  closeOnly?: boolean;
}

function trailingUnfundedCount(
  burners: ReadonlyArray<{ index: number }>,
  snapshots: Record<
    number,
    {
      activated: boolean;
      spotUsdcUsd: string;
      perpAccountValueUsd: string;
      perpWithdrawableUsd: string;
      outcomeSharesValueUsd: string;
      holdings: unknown[];
    }
  >
): number {
  const ordered = [...burners].sort((a, b) => a.index - b.index);
  let streak = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const snap = snapshots[ordered[i]!.index];
    const hasFunds = snap
      ? snap.activated ||
        Number(snap.spotUsdcUsd) > 0 ||
        Number(snap.perpAccountValueUsd) > 0 ||
        Number(snap.perpWithdrawableUsd) > 0 ||
        Number(snap.outcomeSharesValueUsd) > 0 ||
        snap.holdings.length > 0
      : false;
    if (hasFunds) break;
    streak += 1;
  }
  return streak;
}

/**
 * Isolated trading address switcher for Predictions burners (`0..19`).
 */
export const PredictionsTradingAddressSwitcher: FC<PredictionsTradingAddressSwitcherProps> = ({
  open,
  onOpenChange,
  accountPublicKey,
  closeOnly = false
}) => {
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const burners = usePredictionsStore(state => state.burners);
  const activeBurnerIndex = usePredictionsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(state => state.burnerSnapshots);
  const setActiveBurner = usePredictionsStore(state => state.setActiveBurner);
  const hydrateBurners = usePredictionsStore(state => state.hydrateBurners);

  const predictionsCreateBurner = useWalletStore(state => state.predictionsCreateBurner);
  const predictionsRenameBurner = useWalletStore(state => state.predictionsRenameBurner);

  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [aliasInput, setAliasInput] = useState('');
  const [confirmCreateOpen, setConfirmCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [savingRename, setSavingRename] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const savingRenameRef = useRef(false);
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setConfirmCreateOpen(false);
    setEditingIndex(null);
    setAliasInput('');
    setActionError(null);
  }, [accountPublicKey]);

  const unfundedStreak = trailingUnfundedCount(burners, burnerSnapshots);
  const maxIndexReached = burners.some(b => b.index >= MAX_PREDICTIONS_BURNER_INDEX);
  const capReached = unfundedStreak >= PREDICTIONS_MAX_CONSECUTIVE_UNFUNDED_BURNERS || maxIndexReached;

  const handleSaveRename = async (index: number) => {
    const trimmed = aliasInput.trim();
    if (!trimmed || !accountPublicKey) {
      if (!savingRenameRef.current) setEditingIndex(null);
      return;
    }
    if (savingRename || savingRenameRef.current) return;
    const capturedAccountKey = accountPublicKey;
    savingRenameRef.current = true;
    setSavingRename(true);
    setActionError(null);
    try {
      const updated = await predictionsRenameBurner(capturedAccountKey, index, trimmed);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      hydrateBurners(updated);
      setEditingIndex(null);
    } catch (err) {
      if (mountedRef.current && accountPublicKeyRef.current === capturedAccountKey) {
        const classified = classifyPredictionsError(err, 'predictionsPositionActionFailed');
        setActionError(t(classified.userErrorId));
      }
    } finally {
      savingRenameRef.current = false;
      if (mountedRef.current) {
        setSavingRename(false);
      }
    }
  };

  const handleConfirmCreate = async () => {
    if (creating || creatingRef.current || !accountPublicKey || capReached || closeOnly) return;
    const capturedAccountKey = accountPublicKey;
    creatingRef.current = true;
    setCreating(true);
    setActionError(null);
    try {
      const created = await predictionsCreateBurner(capturedAccountKey);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      const latestBurners = usePredictionsStore.getState?.()?.burners ?? burners;
      const merged = latestBurners.some(b => b.index === created.index)
        ? latestBurners.map(b => (b.index === created.index ? created : b))
        : [...latestBurners, created];
      hydrateBurners(merged);
      setActiveBurner(created.index);
      setConfirmCreateOpen(false);
      onOpenChange(false);
    } catch (err) {
      if (mountedRef.current && accountPublicKeyRef.current === capturedAccountKey) {
        const classified = classifyPredictionsError(err, 'predictionsPositionActionFailed');
        setActionError(t(classified.userErrorId));
        setConfirmCreateOpen(false);
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  };

  return (
    <>
      <Drawer
        open={open}
        onOpenChange={nextOpen => {
          if (!nextOpen) {
            if (savingRenameRef.current || creatingRef.current) return;
            setActionError(null);
            setEditingIndex(null);
          }
          onOpenChange(nextOpen);
        }}
        screenKey="predictions-trading-addresses"
      >
        <DrawerContent data-testid="predictions-trading-address-switcher">
          <DrawerHeader>
            <DrawerTitle>{t('predictionsTradingAddressTitle')}</DrawerTitle>
          </DrawerHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-6">
            <ErrorLine errorId="predictionsPositionActionFailed">{actionError}</ErrorLine>
            {burners.map(burner => {
              const snap = burnerSnapshots[burner.index];
              const isSelected = burner.index === activeBurnerIndex;
              const displayName = burner.alias || t('predictionsDefaultAddressName', { num: burner.index + 1 });
              const equity = snap ? computePredictionBurnerEquityUsd(snap) : 0;
              const positionsCount = snap?.holdings.length ?? 0;

              return (
                <div
                  key={burner.index}
                  className={cn(
                    'flex flex-col gap-2 rounded-2xl border p-3 transition-[border-color]',
                    isSelected ? 'border-accent-predictions bg-accent-predictions-tint' : 'border-hairline bg-fill'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      disabled={savingRename || creating}
                      data-testid={`predictions-burner-row-${burner.index}`}
                      data-address={burner.address}
                      onClick={() => {
                        if (savingRenameRef.current || creatingRef.current) return;
                        setActiveBurner(burner.index);
                        onOpenChange(false);
                      }}
                      className="flex min-w-0 flex-1 flex-col text-left outline-none disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent-predictions"
                    >
                      <span className="truncate text-row-title font-semibold text-ink">{displayName}</span>
                      <span className="text-caption text-muted tabular-nums">
                        {truncateAddress(burner.address, false, 6)}
                        {positionsCount > 0
                          ? ` · ${
                              positionsCount === 1
                                ? t('predictionsPositionsCountOne')
                                : t('predictionsPositionsCount', { count: positionsCount })
                            }`
                          : ''}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {hideBalances ? (
                        <span className="text-body-sm font-semibold text-ink tabular-nums">
                          {formatPrivateAmount('', true)}
                        </span>
                      ) : (
                        <UsdAmount
                          amount={equity}
                          rounding="down"
                          className="text-body-sm font-semibold text-ink tabular-nums"
                        />
                      )}
                      <Pill size="xs" tone={snap?.activated ? 'positive' : 'page'}>
                        {snap?.activated ? t('predictionsActivatedBadge') : t('predictionsUnactivatedBadge')}
                      </Pill>
                      <button
                        type="button"
                        disabled={savingRename || creating}
                        aria-label={t('predictionsRenameAddressAria')}
                        onClick={() => {
                          if (savingRenameRef.current || creatingRef.current) return;
                          setEditingIndex(burner.index);
                          setAliasInput(displayName);
                        }}
                        className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-fill-pressed hover:text-ink disabled:opacity-40"
                      >
                        <Icon name={IconName.Edit} size="xs" />
                      </button>
                    </div>
                  </div>

                  {editingIndex === burner.index && (
                    <div className="flex items-center gap-2 border-t border-hairline pt-2">
                      <input
                        type="text"
                        value={aliasInput}
                        disabled={savingRename}
                        onChange={e => setAliasInput(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !savingRenameRef.current) void handleSaveRename(burner.index);
                        }}
                        className="min-w-0 flex-1 rounded-xl border border-hairline bg-page px-2.5 py-1.5 text-body-sm text-ink outline-none disabled:opacity-50 focus:border-accent-predictions"
                        autoFocus
                      />
                      <Button
                        size="sm"
                        accent="predictions"
                        isLoading={savingRename}
                        disabled={savingRename}
                        title={t('confirm')}
                        onClick={() => void handleSaveRename(burner.index)}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {!closeOnly && (
              <div className="mt-2 flex flex-col gap-2">
                {capReached && (
                  <Notice tone="warning" className="py-2">
                    {t('predictionsUnfundedCapReached')}
                  </Notice>
                )}
                <Button
                  variant={ButtonVariant.Secondary}
                  size="lg"
                  disabled={capReached || savingRename || creating}
                  data-testid="predictions-create-address-btn"
                  title={t('predictionsCreateAddressButton')}
                  onClick={() => {
                    if (savingRenameRef.current || creatingRef.current) return;
                    setConfirmCreateOpen(true);
                  }}
                />
              </div>
            )}
          </div>
        </DrawerContent>
      </Drawer>

      <AlertSheet
        open={confirmCreateOpen}
        dismissible={!creating}
        title={t('predictionsCreateAddressConfirmTitle')}
        actionLabel={t('predictionsCreateAddressConfirmCta')}
        cancelLabel={t('cancel')}
        actionTestId="predictions-create-burner-confirm"
        cancelTestId="predictions-create-burner-cancel"
        onAction={() => void handleConfirmCreate()}
        onCancel={creating ? undefined : () => setConfirmCreateOpen(false)}
        screenKey="predictions-create-burner-warning"
      >
        {t('predictionsCreateAddressConfirmBody')}
      </AlertSheet>
    </>
  );
};
