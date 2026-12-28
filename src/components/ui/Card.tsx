import React from 'react';

import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { motion } from 'framer-motion';

import { usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

import { outlineSurfaceClassName } from './surfaces';

/**
 * What the card holds, which sets its inner padding:
 * - `row` — one row: a leading 40px visual, text, a trailing value (64px tall with a 40px icon).
 * - `tile` — a stacked block of content, such as an app tile or a position summary.
 * - `none` — content that pads itself, such as sections split by hairlines.
 */
export type CardPadding = 'none' | 'row' | 'tile';

const cardVariants = cva('rounded-2xl text-left', {
  variants: {
    surface: {
      fill: 'bg-fill',
      // On `page` with a hairline edge: Activity's rows and pending transfers.
      outline: outlineSurfaceClassName,
      // On `page`, glossy with an outline and a soft drop, shrinking a little when pressed: the Arcade.
      chunky: [
        'bg-page bg-[image:var(--ds-chunky-gloss)] shadow-chunky transition-[box-shadow,background-color] duration-150 ease-hover',
        'active:shadow-chunky-pressed',
        'disabled:active:shadow-chunky'
      ],
      // White on a 2px ledge, moving down onto it when pressed, like the Unlock button: Home's Deposit and
      // Withdraw, and Receive's actions. `relative` keeps the balance card's drop under it.
      ledge: [
        'relative bg-page border-[1.5px] border-ledge-edge shadow-ledge',
        'active:translate-y-0.5 active:shadow-ledge-pressed',
        'disabled:active:translate-y-0 disabled:active:shadow-ledge'
      ]
    },
    padding: {
      none: '',
      row: 'px-4 py-3',
      tile: 'p-4'
    },
    // Press feedback works on anything tappable, so it stays a variant: `Card` takes it from a
    // caller (HistoryView's rows). The focus ring and the disabled states do not - they only mean
    // something on an element that can take focus, and `disabled:` matches `:disabled`, which a
    // `div` never is. They are FOCUSABLE_CLASSES, applied by the buttons themselves: CardButton,
    // and ActivityRow when it opens something.
    pressable: {
      true: [
        'cursor-pointer transition-colors duration-150 ease-hover',
        'hover:bg-fill-pressed active:bg-fill-pressed'
      ],
      false: ''
    }
  },
  compoundVariants: [
    {
      surface: 'chunky',
      pressable: true,
      class: 'transition-[box-shadow,background-color] duration-150 ease-hover hover:bg-page active:bg-page'
    },
    {
      surface: 'ledge',
      pressable: true,
      class: 'transition-[translate,box-shadow] duration-150 ease-hover hover:bg-page active:bg-page'
    }
  ],
  defaultVariants: { surface: 'fill', padding: 'tile', pressable: false }
});

type CardSurface = NonNullable<VariantProps<typeof cardVariants>['surface']>;

/**
 * The focusable half of the old split: real on a `button`, inert on anything that cannot focus.
 * CardButton applies it, as does ActivityRow's button when a row opens something. Card.test.tsx's
 * CardButton test names its ten classes outright and a second test counts them; only ActivityRow's
 * tests iterate it, to check the row's button applies whatever it holds.
 */
export const FOCUSABLE_CLASSES = [
  'select-none outline-none',
  'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
  'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-fill disabled:active:bg-fill'
];

export interface CardProps {
  children: React.ReactNode;
  /** `fill` (default) or `outline`: a hairline edge on `page` instead of the fill. */
  surface?: CardSurface;
  padding?: CardPadding;
  /**
   * Render the card's surface onto the single child instead of a `div`, for a child that is its
   * own element (a layout-animated row, an `article`).
   */
  asChild?: boolean;
  /**
   * Pressed feedback, for an `asChild` child that owns its own tap. A card that is itself the tap
   * target is a `CardButton`.
   */
  pressable?: boolean;
  /** Layout only (margins, width, flex). */
  className?: string;
  'aria-label'?: string;
  /** A card whose content is still loading (a skeleton, a check in flight). */
  'aria-busy'?: boolean;
  'data-testid'?: string;
}

/**
 * The design system's card (skills/miden-wallet-frontend/references/design-system.md, "Surfaces"):
 * 16px corners on one of two surfaces. `fill` is the default, for a card embedded in a page or a
 * sheet that has to read as one block; `outline` is a hairline edge on `page`, for a card that has
 * to separate itself where it sits (Activity's rows, pending transfers, Earn's cards, the home
 * prompt card). Hairlines inside a card only divide its rows.
 */
export const Card: React.FC<CardProps> = ({
  children,
  surface,
  padding,
  asChild = false,
  pressable = false,
  className,
  'aria-label': ariaLabel,
  'aria-busy': ariaBusy,
  'data-testid': dataTestId
}) => {
  const Comp = asChild ? Slot : 'div';
  return (
    <Comp
      className={cn(cardVariants({ surface, padding, pressable }), className)}
      aria-label={ariaLabel}
      aria-busy={ariaBusy}
      data-testid={dataTestId}
    >
      {children}
    </Comp>
  );
};

// Framer owns these names with a different signature (animation and drag events), so they can't
// be forwarded to a motion element.
type FramerConflictingHandlers = 'onAnimationStart' | 'onAnimationEnd' | 'onDrag' | 'onDragStart' | 'onDragEnd';

export interface CardButtonProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  FramerConflictingHandlers
> {
  /**
   * `fill` (default), `outline`: a hairline edge on `page` (Earn's position cards and vault rows),
   * `chunky`: a glossy key with a soft drop (the Arcade), or
   * `ledge`: a white key that stands on a solid ledge and sinks onto it when pressed (Home's Deposit and Withdraw,
   * Receive's actions).
   */
  surface?: CardSurface;
  padding?: CardPadding;
  /** Layout only (margins, width, flex). */
  className?: string;
  'data-testid'?: string;
}

/**
 * A `Card` that is one tap target: a `button` with the tap haptic, the `press` motion, the
 * `fill-pressed` state and a focus ring.
 */
export const CardButton = React.forwardRef<HTMLButtonElement, CardButtonProps>(function CardButton(
  { surface, padding, className, disabled, onClick, children, ...props },
  ref
) {
  const press = usePreset('press');

  return (
    <motion.button
      ref={ref}
      type="button"
      disabled={disabled}
      whileTap={disabled ? undefined : press.whileTap}
      transition={press.transition}
      className={cn(
        cardVariants({ surface, padding, pressable: true }),
        FOCUSABLE_CLASSES,
        (surface === 'chunky' || surface === 'ledge') && 'disabled:hover:bg-page disabled:active:bg-page',
        className
      )}
      {...props}
      onClick={e => {
        hapticLight();
        onClick?.(e);
      }}
    >
      {children}
    </motion.button>
  );
});
