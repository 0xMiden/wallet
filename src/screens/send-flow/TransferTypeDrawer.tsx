import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button } from 'components/ui/Button';
import { ChoiceCardGroup } from 'components/ui/ChoiceCard';
import { Drawer, DrawerContent, DrawerFooter, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

/** How the note that carries a send is stored on chain: hidden (the default) or readable by anyone. */
export type TransferType = 'private' | 'public';

const TRANSFER_TYPES: readonly TransferType[] = ['private', 'public'];
const TYPE_ICONS: Record<TransferType, IconName> = { private: IconName.Lock, public: IconName.Globe };

/**
 * The flow that opens the sheet. `send` chooses the type of a transfer note. `swap` chooses the type of a swap
 * ORDER note: each choice tells who can see the order, and Done uses the swap flow colour.
 */
export type TransferTypeDrawerVariant = 'send' | 'swap';

/** The copy and the colour of each variant. */
interface VariantCopy {
  titleKey: string;
  screenKey: string;
  accent: 'send' | 'swap';
  /** The line under each choice: who can see what. */
  subtitleKeys: Record<TransferType, string>;
  /** One line under both choices, for what holds whichever is picked. */
  noteKey?: string;
}

const VARIANT_COPY: Record<TransferTypeDrawerVariant, VariantCopy> = {
  send: {
    titleKey: 'transferType',
    screenKey: 'transfer-type',
    accent: 'send',
    subtitleKeys: { private: 'privateTransferHelp', public: 'publicTransferHelp' },
    noteKey: 'senderAddressPublicNote'
  },
  swap: {
    titleKey: 'swapOrderType',
    screenKey: 'swap-order-type',
    accent: 'swap',
    subtitleKeys: { private: 'swapOrderTypePrivateHelp', public: 'swapOrderTypePublicHelp' }
  }
};

export interface TransferTypeDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: TransferType;
  onChange: (value: TransferType) => void;
  /** In Command the drawer opens as a dropdown under this control. */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** The flow that opens the sheet. Defaults to `send`. */
  variant?: TransferTypeDrawerVariant;
}

/**
 * The review page's "Transfer type" sheet: one choice between a private and a public note. The
 * choice applies as it is tapped (the row behind the sheet updates at once) and Done only closes.
 * Two tiles side by side, each with a line that says who can see what, so both consequences are read
 * before the pick. The swap review opens the same sheet as its "Order type" choice (`variant="swap"`).
 */
export const TransferTypeDrawer: React.FC<TransferTypeDrawerProps> = ({
  open,
  onOpenChange,
  value,
  onChange,
  anchorRef,
  variant = 'send'
}) => {
  const { t } = useTranslation();
  const copy = VARIANT_COPY[variant];

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey={copy.screenKey} anchorRef={anchorRef}>
      <DrawerContent className="pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
        <div className="flex min-h-0 flex-1 flex-col" data-testid="transfer-type-drawer">
          <div className="min-h-0 flex-1 overflow-y-auto">
            <DrawerHeader>
              <DrawerTitle>{t(copy.titleKey)}</DrawerTitle>
            </DrawerHeader>
            <div className="px-4 pt-2">
              <ChoiceCardGroup
                layout="tiles"
                accent={copy.accent}
                aria-label={t(copy.titleKey)}
                value={value}
                onChange={onChange}
                items={TRANSFER_TYPES.map(type => ({
                  id: type,
                  title: t(type),
                  subtitle: t(copy.subtitleKeys[type]),
                  leading: <Icon name={TYPE_ICONS[type]} size="sm" fill="currentColor" />,
                  'data-testid': `transfer-type-${type}`
                }))}
              />
              {copy.noteKey && (
                <p className="px-1 pt-3 text-center text-caption-heading text-muted" data-testid="transfer-type-note">
                  {t(copy.noteKey)}
                </p>
              )}
            </div>
          </div>
          {/* The shared Button fires its own tap haptic. */}
          <DrawerFooter className="shrink-0">
            <Button
              title={t('done')}
              accent={copy.accent}
              onClick={() => onOpenChange(false)}
              className="w-full max-w-none"
              data-testid="transfer-type-done"
            />
          </DrawerFooter>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
