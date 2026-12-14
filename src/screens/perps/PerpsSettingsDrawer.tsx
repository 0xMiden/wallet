import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { ListGroup, ListRow, SegmentedControl, Toggle } from 'components/ui';
import { usePerpsStore } from 'lib/perps/store';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { navigate } from 'lib/woozie';

export interface PerpsSettingsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  maxBuilderFeeBps: number;
}

const SLIPPAGE_OPTIONS = [
  { id: '10', label: '0.1%' },
  { id: '50', label: '0.5%' },
  { id: '100', label: '1.0%' }
] as const;

export const PerpsSettingsDrawer: FC<PerpsSettingsDrawerProps> = ({ open, onOpenChange, maxBuilderFeeBps }) => {
  const { t } = useTranslation();
  const proMode = usePerpsStore(state => state.proMode);
  const slippageBps = usePerpsStore(state => state.slippageBps);
  const setProMode = usePerpsStore(state => state.setProMode);
  const setSlippageBps = usePerpsStore(state => state.setSlippageBps);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-settings">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsSettingsTitle')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <ListGroup surface="fill">
            <ListRow
              title={t('perpsProModeLabel')}
              subtitle={t('perpsProModeDescription')}
              trailing={
                <Toggle
                  checked={proMode}
                  onCheckedChange={setProMode}
                  accent="perps"
                  aria-label={t('perpsProModeLabel')}
                  data-testid="perps-settings-pro-toggle"
                />
              }
            />
          </ListGroup>

          <div className="flex flex-col gap-2">
            <span className="text-label text-muted">{t('perpsSlippageLabel')}</span>
            <SegmentedControl
              items={SLIPPAGE_OPTIONS}
              value={String(slippageBps)}
              onChange={id => setSlippageBps(Number(id))}
              layout="fill"
              size="md"
              accent="perps"
              aria-label={t('perpsSlippageLabel')}
            />
          </div>

          <ListGroup surface="fill">
            {maxBuilderFeeBps > 0 && (
              <ListRow title={t('perpsBuilderFeeLabel')} value={t('perpsBuilderFeeValue', { bps: maxBuilderFeeBps })} />
            )}
            <ListRow
              title={t('perpsRecoveryLinkTitle')}
              subtitle={t('perpsRecoveryLinkSubtitle')}
              chevron
              data-testid="perps-settings-recovery-row"
              onClick={() => {
                onOpenChange(false);
                navigate('/perps/recovery');
              }}
            />
          </ListGroup>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
