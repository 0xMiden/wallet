import React, { FC } from 'react';

import * as SliderPrimitive from '@radix-ui/react-slider';

import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  presets?: readonly number[];
  formatPreset?: (value: number) => string;
  onChange: (value: number) => void;
  accent?: FlowAccent;
  disabled?: boolean;
  'aria-label': string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Accessible Radix range slider with optional snap-preset pills.
 */
export const Slider: FC<SliderProps> = ({
  value,
  min,
  max,
  step = 1,
  presets,
  formatPreset = v => String(v),
  onChange,
  accent = 'brand',
  disabled = false,
  'aria-label': ariaLabel,
  className,
  'data-testid': dataTestId
}) => {
  const accentClasses = ACCENT_CLASSES[accent];
  const clamped = Math.min(Math.max(value, min), max);

  return (
    <div className={cn('flex flex-col gap-2', className)} data-testid={dataTestId}>
      <SliderPrimitive.Root
        min={min}
        max={max}
        step={step}
        value={[clamped]}
        disabled={disabled}
        aria-label={ariaLabel}
        onValueChange={values => {
          const next = values[0];
          if (typeof next === 'number' && next !== clamped) {
            onChange(next);
          }
        }}
        className={cn(
          'relative flex h-6 w-full touch-none select-none items-center',
          disabled && 'opacity-40 cursor-default'
        )}
      >
        <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-fill-pressed">
          <SliderPrimitive.Range className={cn('absolute h-full rounded-full', accentClasses.bg)} />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          aria-label={ariaLabel}
          className={cn(
            'block size-5 rounded-full border-2 bg-page shadow-raised outline-none transition-transform',
            'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
            !disabled && 'cursor-grab active:scale-110 active:cursor-grabbing',
            accentClasses.border
          )}
        />
      </SliderPrimitive.Root>

      {presets && presets.length > 0 && (
        <div role="group" aria-label={ariaLabel} className="flex flex-wrap gap-1.5 border-t border-hairline pt-2">
          {presets.map(preset => {
            const bounded = Math.min(Math.max(preset, min), max);
            const active = clamped === bounded;
            return (
              <button
                key={preset}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => {
                  if (disabled) return;
                  void hapticLight();
                  onChange(bounded);
                }}
                className={cn(
                  'min-w-8 rounded-full border px-2 py-1 text-center text-badge tabular-nums outline-none transition-colors',
                  'focus-visible:ring-2 focus-visible:ring-accent-primary',
                  active
                    ? cn(accentClasses.border, accentClasses.tint, accentClasses.ink)
                    : 'border-hairline bg-page text-ink hover:bg-fill-pressed'
                )}
              >
                {formatPreset(preset)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
