import React, { FC } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { hapticLight } from 'lib/mobile/haptics';
import { setCardColor, useCardColor } from 'lib/settings/card-color';
import { setCardDesign, useCardDesign } from 'lib/settings/card-design';
import { CARD_COLORS, CARD_DESIGNS, CardColor, CardDesign } from 'lib/settings/constants';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { navigate } from 'lib/woozie';

import { CARD_COLOR_BG, CardDesignLayers } from './BalanceCard';
import { ListGroup } from './ListGroup';
import { ListRow } from './ListRow';
import { SectionHeader } from './SectionHeader';

/* The picked swatch or tile: an ink ring outside a gap in the sheet's own colour. */
const SELECTED_RING = 'ring-2 ring-ink ring-offset-[2.5px] ring-offset-page';

export interface AccountsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Bottom sheet opened from the BalanceCard settings button. Lists
 * the balance-card color picker and the Settings action (navigates
 * to /settings). The wallet holds one account, so there is no
 * account import here.
 */
export const AccountsDrawer: FC<AccountsDrawerProps> = ({ open, onOpenChange }) => {
  const { t } = useTranslation();
  const selectedCardColor = useCardColor();
  const selectedCardDesign = useCardDesign();

  // `ListRow` fires the tap haptic itself, so the handler only closes and navigates.
  const handleSettings = () => {
    onOpenChange(false);
    navigate('/me');
  };

  const handleCardColorSelect = (color: CardColor) => {
    if (color === selectedCardColor) return;
    hapticLight();
    setCardColor(color);
  };

  const handleCardDesignSelect = (design: CardDesign) => {
    if (design === selectedCardDesign) return;
    hapticLight();
    setCardDesign(design);
  };

  const designLabel: Record<CardDesign, string> = {
    blank: t('cardDesignBlank'),
    etched: t('cardDesignEtched'),
    brushed: t('cardDesignBrushed'),
    frosted: t('cardDesignFrosted'),
    logo: t('cardDesignLogo')
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader closeButton={false}>
          <DrawerTitle>{t('accounts')}</DrawerTitle>
        </DrawerHeader>

        <div className="flex flex-col gap-5 px-4 pb-6">
          <section>
            <SectionHeader>{t('cardColor')}</SectionHeader>
            <div className="flex items-center gap-3.5 px-0.5">
              {CARD_COLORS.map(color => {
                const isSelected = color === selectedCardColor;
                return (
                  <button
                    key={color}
                    type="button"
                    aria-label={color}
                    aria-pressed={isSelected}
                    onClick={() => handleCardColorSelect(color)}
                    className={classNames(
                      'h-8 w-8 rounded-full transition-transform active:scale-95',
                      isSelected && SELECTED_RING,
                      CARD_COLOR_BG[color]
                    )}
                  />
                );
              })}
            </div>
          </section>

          <section>
            <SectionHeader>{t('cardDesign')}</SectionHeader>
            {/* Each tile is a small card in the picked colour wearing the finish, so the choice
                previews itself. */}
            <div className="grid grid-cols-5 gap-2">
              {CARD_DESIGNS.map(design => {
                const isSelected = design === selectedCardDesign;
                return (
                  <button
                    key={design}
                    type="button"
                    aria-label={designLabel[design]}
                    aria-pressed={isSelected}
                    onClick={() => handleCardDesignSelect(design)}
                    className="flex flex-col items-center gap-1.5 transition-transform active:scale-95"
                  >
                    <span
                      className={classNames(
                        'relative block aspect-[1.586] w-full overflow-hidden rounded-[9px]',
                        isSelected && SELECTED_RING,
                        CARD_COLOR_BG[selectedCardColor]
                      )}
                    >
                      <CardDesignLayers design={design} />
                    </span>
                    <span className={classNames('text-label', isSelected ? 'text-ink' : 'text-muted')}>
                      {designLabel[design]}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* The account action as a grouped list, like Settings' own rows: it navigates,
              so it carries the chevron. */}
          <ListGroup>
            <ListRow
              title={t('settings')}
              icon={<Icon name={IconName.SettingsNew} fill="currentColor" />}
              chevron
              onClick={handleSettings}
            />
          </ListGroup>
        </div>
      </DrawerContent>
    </Drawer>
  );
};

export default AccountsDrawer;
