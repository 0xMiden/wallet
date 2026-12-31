import React, { FC } from 'react';

import guardianSwitchAvatarUrl from 'app/icons/guardian-switch-avatar.webp';
import { Icon, IconName } from 'app/icons/v2';
import { cn } from 'lib/ui/util';

interface GuardianSwitchMarkProps {
  /** The transaction whose Activity row the picture flies out of, on its Activity page. */
  carryValue?: string;
  /** The success page leads with it large; the Activity page keeps the size of every other transaction's mark. */
  large?: boolean;
}

/** The Guardian with a switch badge, on the success page and the Activity page of a Guardian switch. */
export const GuardianSwitchMark: FC<GuardianSwitchMarkProps> = ({ carryValue, large }) => (
  <span className={cn('relative shrink-0', large ? 'size-32' : 'size-18')} data-testid="guardian-switch-mark">
    <span className="flex size-full" data-carry={carryValue && 'transaction-icon'} data-carry-value={carryValue}>
      <img src={guardianSwitchAvatarUrl} alt="" className="size-full rounded-full border border-hairline" />
    </span>
    <span
      data-carry-late={carryValue && ''}
      className={cn(
        'absolute grid place-items-center rounded-full border-page bg-accent-primary text-pure-white',
        large ? 'right-0 bottom-0 size-10 border-3' : '-right-1 -bottom-1 size-7 border-2'
      )}
    >
      <Icon name={IconName.SwitchArrows} size={large ? 'sm' : 'xs'} fill="currentColor" aria-hidden="true" />
    </span>
  </span>
);
