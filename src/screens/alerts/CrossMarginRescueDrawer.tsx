import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant, Notice } from 'components/ui';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface CrossMarginRescueDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  coin: string;
  onDepositPerps: () => void;
  onClosePosition: () => void;
  onEditTpSl: () => void;
}

/**
 * Contextual rescue sheet opened when `?action=add-margin` lands on a Cross-Margin position
 * where Hyperliquid isolated-margin top-up is unavailable.
 */
export const CrossMarginRescueDrawer: FC<CrossMarginRescueDrawerProps> = ({
  open,
  onOpenChange,
  coin,
  onDepositPerps,
  onClosePosition,
  onEditTpSl
}) => {
  const { t } = useTranslation();

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="cross-margin-rescue">
      <DrawerContent data-testid="cross-margin-rescue-drawer">
        <DrawerHeader>
          <DrawerTitle>{t('alertsCrossMarginRescueTitle', { coin })}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-3 px-4 pb-6">
          <Notice tone="caution" title={t('alertsCrossMarginRescueNoticeTitle')}>
            {t('alertsCrossMarginRescueBody', { coin })}
          </Notice>

          <div className="flex flex-col gap-2">
            <Button
              variant={ButtonVariant.Primary}
              size="lg"
              title={t('alertsCrossMarginDepositCta')}
              data-testid="cross-margin-deposit-btn"
              onClick={() => {
                onOpenChange(false);
                onDepositPerps();
              }}
            />
            <Button
              variant={ButtonVariant.Secondary}
              size="lg"
              title={t('alertsCrossMarginCloseCta')}
              data-testid="cross-margin-close-btn"
              onClick={() => {
                onOpenChange(false);
                onClosePosition();
              }}
            />
            <Button
              variant={ButtonVariant.Ghost}
              size="lg"
              title={t('alertsCrossMarginTpSlCta')}
              data-testid="cross-margin-tpsl-btn"
              onClick={() => {
                onOpenChange(false);
                onEditTpSl();
              }}
            />
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
