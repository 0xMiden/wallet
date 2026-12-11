import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Pill, PillSize } from 'components/ui/Pill';
import { isPrivateSwapOrder } from 'lib/miden/swap/order-note-type';

/** The type of a swap order note, as the screens name it. */
export type SwapOrderType = 'private' | 'public';

/** The order type of a swap row. A row with no note type is public (every order before private orders). */
export const swapOrderTypeOf = (row: Parameters<typeof isPrivateSwapOrder>[0]): SwapOrderType =>
  isPrivateSwapOrder(row) ? 'private' : 'public';

export interface SwapOrderTypeTagProps {
  orderType: SwapOrderType;
  size?: Extract<PillSize, 'tag' | 'xs' | 'sm'>;
  className?: string;
  'data-testid'?: string;
}

/**
 * The type of a swap order, as one mark that every swap screen shows the same way (review, progress, receipt,
 * history). A private order has the selected tone and a lock, so the user sees at once that the order is private.
 * A public order has the quiet muted tone and no glyph.
 */
export const SwapOrderTypeTag: FC<SwapOrderTypeTagProps> = ({
  orderType,
  size = 'xs',
  className,
  'data-testid': dataTestId = 'swap-order-type-tag'
}) => {
  const { t } = useTranslation();
  switch (orderType) {
    case 'private':
      return (
        <Pill
          size={size}
          tone="selected"
          icon={<Icon name={IconName.Lock} size="xs" fill="currentColor" />}
          className={className}
          data-testid={dataTestId}
        >
          {t('private')}
        </Pill>
      );
    case 'public':
      return (
        <Pill size={size} tone="muted" className={className} data-testid={dataTestId}>
          {t('public')}
        </Pill>
      );
  }
};
