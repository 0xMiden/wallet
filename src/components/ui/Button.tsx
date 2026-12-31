import React, { useEffect, useState } from 'react';

import { cva } from 'class-variance-authority';
import { motion, useReducedMotion } from 'framer-motion';

import { IconName } from 'app/icons/v2';
import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { Loader } from 'components/Loader';
import { durations, easings, springs, usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';
import { IconOrComponent } from 'utils/icon-or-component';

export enum ButtonVariant {
  /** The one main action on a screen: accent fill, the accent's on-colour label. */
  Primary = 'primary',
  /** Every other action: `fill`, `ink` label. */
  Secondary = 'secondary',
  /** A destructive action: `fill`, `negative-ink` label. */
  Destructive = 'destructive',
  /** A quiet outlined action, for the few places a filled secondary is too heavy. */
  Ghost = 'ghost',
  /** The compact wallet's fixed high-contrast fullscreen launch action. */
  Launcher = 'launcher',
  /** Icon above its label in the fullscreen Command dock. */
  CommandShortcut = 'command-shortcut'
}

/** `lg` is the 48px CTA; `sm` the 36px compact button. */
export type ButtonSize = 'lg' | 'sm' | 'tile';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /**
   * The flow this button belongs to (design-system.md, "Action colours"): a send CTA is blue, a
   * swap CTA purple, and so on down every page of that flow. Only the `primary` fill reads it —
   * the other variants sit on `fill` in every flow. Defaults to the brand orange, which is what
   * an app-level action (onboarding, settings, a global confirmation) keeps.
   */
  accent?: FlowAccent;
  size?: ButtonSize;
  title?: string;
  iconLeft?: React.ReactNode | IconName;
  iconRight?: React.ReactNode | IconName;
  isLoading?: boolean;
  /**
   * The brand `primary` as a chunky key: it stands on a darker orange edge and sinks onto it when
   * pressed, like the chunky cards (Receive's actions, the Arcade).
   */
  chunky?: boolean;
  /** Stacks button contents vertically with automatic height for multi-line CTAs. */
  multiline?: boolean;
  /** Optional E2E hook, forwarded to the root <button>. Set by specific callers. */
  'data-testid'?: string;
}

/** The label and the spinner trading places. */
const handover = {
  scale: springs.snappy,
  opacity: { duration: durations.fast, ease: easings.easeOutCubic }
};
/** Long enough for `handover` to come to rest. */
const HANDOVER_MS = durations.normal * 1000;

const buttonVariants = cva(
  [
    'relative flex shrink-0 items-center justify-center gap-x-2 rounded-full px-4',
    'cursor-pointer select-none outline-none transition-colors duration-150 ease-hover',
    'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
    'disabled:cursor-default'
  ],
  {
    variants: {
      variant: {
        // The fill and label are applied separately, from `ACCENT_CLASSES[accent].cta`: the flow's
        // set has to REPLACE the brand's rest/hover/disabled classes wholesale, and merging them one
        // modifier at a time leaves the brand's `dark:disabled:` behind.
        [ButtonVariant.Primary]: '',
        [ButtonVariant.Secondary]: 'bg-fill text-ink hover:bg-fill-pressed disabled:bg-fill disabled:text-muted',
        [ButtonVariant.Destructive]:
          'bg-fill text-negative-ink hover:bg-fill-pressed disabled:bg-fill disabled:text-muted',
        [ButtonVariant.Ghost]:
          'border border-hairline bg-transparent text-ink hover:bg-fill disabled:bg-transparent disabled:text-muted',
        [ButtonVariant.Launcher]:
          'bg-launcher-fill bg-linear-to-br from-pure-white/40 via-pure-white/8 to-transparent text-launcher-ink inset-shadow-xs inset-shadow-pure-white/30 shadow-md shadow-pure-black/25 transition-[box-shadow,translate] hover:shadow-lg active:shadow-sm motion-safe:hover:-translate-y-0.5 motion-reduce:transition-none',
        [ButtonVariant.CommandShortcut]:
          'min-w-0 flex-1 flex-col gap-1 rounded-xl text-ink hover:bg-fill-pressed motion-reduce:transition-none'
      },
      size: {
        // 48px, not 52: a pinned CTA (often with a secondary under it) was eating the page.
        lg: 'h-12 w-full max-w-92.5 text-cta',
        sm: 'h-9 text-cta-sm',
        tile: 'min-h-24 w-full flex-col gap-2 rounded-2xl px-2 py-3 text-caption'
      }
    },
    defaultVariants: {
      variant: ButtonVariant.Primary,
      size: 'lg'
    }
  }
);

/**
 * The design system's primary action (skills/miden-wallet-frontend/references/design-system.md,
 * "Primary action"): a pill in one of four variants and two sizes. `className` is for layout
 * (margins, width), not for restyling. Loading swaps the label for the spinner and keeps the
 * label's width, so the button never changes size.
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = ButtonVariant.Primary,
    accent = 'brand',
    size = 'lg',
    title = 'Button Title',
    iconRight,
    iconLeft,
    disabled,
    className,
    isLoading,
    chunky = false,
    multiline = false,
    children,
    ...props
  },
  ref
) {
  const press = usePreset('press');
  const reduceMotion = useReducedMotion();
  // The label and the spinner trade places when loading starts or ends. A button that mounts loading shows the
  // spinner at once, and one at rest holds its content as direct children, so its own layout applies to them.
  const [settledLoading, setSettledLoading] = useState(Boolean(isLoading));
  const handingOver = !reduceMotion && settledLoading !== Boolean(isLoading);
  useEffect(() => {
    if (settledLoading === Boolean(isLoading)) return;
    const timer = setTimeout(() => setSettledLoading(Boolean(isLoading)), HANDOVER_MS);
    return () => clearTimeout(timer);
  }, [isLoading, settledLoading]);

  const content = children ?? (
    <>
      {iconLeft && (
        <span className="w-6">
          <IconOrComponent icon={iconLeft} color="currentColor" />
        </span>
      )}
      <span>{title}</span>
      {iconRight && (
        <span className="w-6">
          <IconOrComponent icon={iconRight} color="currentColor" />
        </span>
      )}
    </>
  );

  const onClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur();
    hapticLight();
    props.onClick?.(e);
  };
  // These DOM handlers share a name with framer's own (animation and drag events) and have a
  // different signature, so they can't be forwarded to a motion element. No caller passes them.
  const {
    onAnimationStart: _onAnimationStart,
    onAnimationEnd: _onAnimationEnd,
    onDrag: _onDrag,
    onDragStart: _onDragStart,
    onDragEnd: _onDragEnd,
    ...motionButtonProps
  } = props;

  return (
    <motion.button
      ref={ref}
      data-slot="button"
      className={cn(
        buttonVariants({ variant, size }),
        variant === ButtonVariant.Primary && ACCENT_CLASSES[accent].cta,
        variant === ButtonVariant.Launcher && 'max-w-none',
        chunky &&
          'shadow-chunky-accent transition-[translate,box-shadow] duration-150 ease-hover enabled:active:translate-y-0.5 enabled:active:shadow-chunky-accent-pressed disabled:shadow-none',
        multiline &&
          (size === 'sm'
            ? 'h-auto min-h-9 flex-col gap-y-0.5 py-1.5 text-center'
            : size === 'lg'
              ? 'h-auto min-h-12 flex-col gap-y-0.5 py-2 text-center'
              : 'flex-col gap-y-0.5 text-center'),
        isLoading && 'pointer-events-none',
        className
      )}
      disabled={disabled}
      type="button"
      aria-busy={isLoading || undefined}
      whileTap={!disabled && !isLoading ? press.whileTap : undefined}
      transition={press.transition}
      {...motionButtonProps}
      onClick={onClick}
    >
      {isLoading || handingOver ? (
        <>
          {/* The label stays laid out but transparent, so the button holds its width and keeps
              its accessible name (`invisible` would drop it from the accessibility tree). */}
          <motion.span
            className={cn(
              'flex items-center justify-center gap-x-2',
              isLoading && 'opacity-0',
              multiline && 'flex-col gap-y-0.5'
            )}
            initial={handingOver && { opacity: 1, scale: 1 }}
            animate={isLoading ? { opacity: 0, scale: 0.92 } : { opacity: 1, scale: 1 }}
            transition={handover}
          >
            {content}
          </motion.span>
          <motion.span
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center"
            initial={handingOver && { opacity: 0, scale: 0.6 }}
            animate={isLoading ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.6 }}
            transition={handover}
          >
            <Loader color="currentColor" />
          </motion.span>
        </>
      ) : (
        content
      )}
    </motion.button>
  );
});
