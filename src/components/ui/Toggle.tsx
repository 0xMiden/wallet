import React, { FC } from 'react';

import * as SwitchPrimitive from '@radix-ui/react-switch';

import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { hapticSelection } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

export interface ToggleProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  accent?: FlowAccent;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Accessible Radix Switch toggle following flow accent tokens and selection haptics.
 */
export const Toggle: FC<ToggleProps> = ({
  checked,
  onCheckedChange,
  disabled = false,
  accent = 'brand',
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  className,
  'data-testid': dataTestId
}) => {
  const accentClasses = ACCENT_CLASSES[accent];

  return (
    <SwitchPrimitive.Root
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={dataTestId}
      onCheckedChange={next => {
        if (disabled) return;
        void hapticSelection();
        onCheckedChange(next);
      }}
      className={cn(
        'peer -my-2.5 inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none',
        'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
        'disabled:cursor-default disabled:opacity-40',
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex h-6 w-11 items-center rounded-full border border-transparent p-0.5 transition-colors',
          checked ? accentClasses.bg : 'bg-fill-pressed'
        )}
      >
        <SwitchPrimitive.Thumb
          className={cn(
            'pointer-events-none block size-5 rounded-full bg-page shadow-raised transition-transform',
            checked ? 'translate-x-5' : 'translate-x-0'
          )}
        />
      </span>
    </SwitchPrimitive.Root>
  );
};
