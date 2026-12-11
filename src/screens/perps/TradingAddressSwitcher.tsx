import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { AlertSheet, Button, ButtonVariant, Notice, Pill } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { PERPS_MAX_CONSECUTIVE_UNFUNDED_BURNERS } from 'lib/perps/config';
import { usePerpsStore } from 'lib/perps/store';
import { useWalletStore } from 'lib/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { truncateAddress } from 'utils/string';

export interface TradingAddressSwitcherProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
}

function trailingUnfundedCount(
  burners: ReadonlyArray<{ index: number }>,
  snapshots: Record<number, { activated: boolean; accountValueUsd: string; spotUsdcUsd: string }>
): number {
  const ordered = [...burners].sort((a, b) => a.index - b.index);
  let streak = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const snap = snapshots[ordered[i]!.index];
    const hasFunds = snap ? snap.activated || Number(snap.accountValueUsd) > 0 || Number(snap.spotUsdcUsd) > 0 : false;
    if (hasFunds) break;
    streak += 1;
  }
  return streak;
}

/**
 * Burner trading address switcher displaying live HyperCore activation role badges,
 * inline encrypted alias renaming, consecutive-unfunded cap enforcement (<5), and an explicit
 * $1.00 USDC init fee warning dialog prior to spawning a fresh trading address.
 */
export const TradingAddressSwitcher: FC<TradingAddressSwitcherProps> = ({ open, onOpenChange, accountPublicKey }) => {
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const setActiveBurner = usePerpsStore(state => state.setActiveBurner);
  const hydrateBurners = usePerpsStore(state => state.hydrateBurners);

  const perpsCreateBurner = useWalletStore(state => state.perpsCreateBurner);
  const perpsRenameBurner = useWalletStore(state => state.perpsRenameBurner);

  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [aliasInput, setAliasInput] = useState('');
  const [confirmCreateOpen, setConfirmCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  const unfundedStreak = trailingUnfundedCount(burners, burnerSnapshots);
  const capReached = unfundedStreak >= PERPS_MAX_CONSECUTIVE_UNFUNDED_BURNERS;

  const handleSaveRename = async (index: number) => {
    const trimmed = aliasInput.trim();
    if (!trimmed || !accountPublicKey) {
      setEditingIndex(null);
      return;
    }
    const updated = await perpsRenameBurner(accountPublicKey, index, trimmed);
    hydrateBurners(updated);
    setEditingIndex(null);
  };

  const handleConfirmCreate = async () => {
    if (creating || !accountPublicKey || capReached) return;
    setCreating(true);
    try {
      const created = await perpsCreateBurner(accountPublicKey);
      hydrateBurners([...burners, created]);
      setActiveBurner(created.index);
      setConfirmCreateOpen(false);
      onOpenChange(false);
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-trading-addresses">
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{t('perpsTradingAddressTitle')}</DrawerTitle>
          </DrawerHeader>
          <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto px-4 pb-6">
            {burners.map(burner => {
              const snap = burnerSnapshots[burner.index];
              const activated = snap ? snap.activated : false;
              const isSelected = burner.index === activeBurnerIndex;
              const displayName = burner.alias || t('perpsDefaultAddressName', { num: burner.index + 1 });
              const equity = snap ? Number(snap.accountValueUsd) : 0;

              return (
                <div
                  key={burner.index}
                  className={cn(
                    'flex flex-col gap-2 rounded-2xl border p-3 transition-colors',
                    isSelected ? 'border-accent-perps bg-accent-perps-tint' : 'border-hairline bg-fill'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      data-testid={`perps-burner-row-${burner.index}`}
                      data-address={burner.address}
                      onClick={() => {
                        setActiveBurner(burner.index);
                        onOpenChange(false);
                      }}
                      className="flex min-w-0 flex-1 flex-col text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span className="truncate text-row-title font-semibold text-ink">{displayName}</span>
                      <span className="text-caption text-muted tabular-nums">
                        {truncateAddress(burner.address, false, 6)}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-value text-ink tabular-nums">
                        {formatPrivateAmount(formatUsdDisplay(equity), hideBalances)}
                      </span>
                      <Pill size="xs" tone={activated ? 'positive' : 'warning'}>
                        {activated ? t('perpsActivatedBadge') : t('perpsUnactivatedBadge')}
                      </Pill>
                      <button
                        type="button"
                        aria-label={t('perpsRenameAddress')}
                        data-testid={`perps-rename-burner-${burner.index}`}
                        onClick={() => {
                          setEditingIndex(burner.index);
                          setAliasInput(burner.alias ?? '');
                        }}
                        className="rounded-lg p-1.5 text-muted hover:bg-fill-pressed hover:text-ink"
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
                        data-testid={`perps-rename-input-${burner.index}`}
                        placeholder={t('perpsAliasPlaceholder')}
                        maxLength={32}
                        onChange={e => setAliasInput(e.target.value)}
                        className="h-9 min-w-0 flex-1 rounded-xl border border-hairline bg-page px-3 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                      />
                      <Button
                        size="sm"
                        accent="perps"
                        title={t('perpsSaveAlias')}
                        data-testid={`perps-rename-save-${burner.index}`}
                        onClick={() => void handleSaveRename(burner.index)}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {capReached && (
              <Notice tone="warning" className="mt-1">
                {t('perpsCreateAddressCapReached')}
              </Notice>
            )}

            <Button
              variant={ButtonVariant.Secondary}
              title={t('perpsCreateAddress')}
              disabled={capReached || creating}
              data-testid="perps-create-burner-button"
              className="mt-2"
              onClick={() => setConfirmCreateOpen(true)}
            />
          </div>
        </DrawerContent>
      </Drawer>

      <AlertSheet
        open={confirmCreateOpen}
        title={t('perpsCreateWarningTitle')}
        actionLabel={t('perpsCreateWarningConfirm')}
        cancelLabel={t('perpsCancel')}
        actionTestId="perps-create-burner-confirm"
        cancelTestId="perps-create-burner-cancel"
        onAction={() => void handleConfirmCreate()}
        onCancel={() => setConfirmCreateOpen(false)}
        screenKey="perps-create-burner-warning"
      >
        {t('perpsCreateWarningBody')}
      </AlertSheet>
    </>
  );
};
