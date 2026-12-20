import React from 'react';

import { cva } from 'class-variance-authority';

import type { FlowAccent } from 'components/flow/accent';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

/**
 * Height and type scale. `xs` (20px) is the compact status badge in dense rows; `sm` (24px) is the
 * status pill in detail headers; `md` (32px) is every other chip, badge and action; `lg` (40px) is
 * a row of page-level shortcut chips (Arcade's Rankings / Coins / Activity); `tag` (18px, a
 * step under `xs`) is a mark after a row's name, such as a token's Unverified tag.
 */
export type PillSize = 'xs' | 'sm' | 'md' | 'lg' | 'tag';

/**
 * What the pill says about its content:
 * - `neutral` — the default quiet chip, `fill` with `ink`.
 * - `selected` — chosen, `accent-tint` with `accent-tint-ink`.
 * - `word` — a seed word: same quiet fill as `neutral`, named for where it's used.
 * - `positive` / `warning` / `negative` — status, on an opaque tint with its ink.
 * - `inactive`: a status that is neither good nor bad (cancelled, reclaimed, unavailable),
 *   `fill-pressed` with `ink`, so it still shows on a `fill` card.
 * - `muted`: a quiet mark that says nothing good or bad (a flat 24h move, an Unverified tag),
 *   `fill` with `muted`.
 * - `plain` — no colors, for a caller that brings its own (e.g. a network's chip).
 * - `outline` — no fill, a hairline border with `ink`: a setting beside filled action pills (Send's network).
 * - `inverse` - on a coloured surface: a darker well of that surface with its
 *   white ink, so it suits every card color and never brings a status hue of its own.
 *
 * A status is usually rendered through `StatusBadge`, which picks the tone and label for you.
 */
export type PillTone =
  | 'neutral'
  | 'selected'
  | 'word'
  | 'positive'
  | 'warning'
  | 'negative'
  | 'inactive'
  | 'muted'
  | 'plain'
  | 'outline'
  | 'page'
  | 'inverse';

/**
 * A pill is either static, and may announce itself as a polite live region, or tappable, and then
 * it is a `<button>`. Never both: only the static branch renders the live region, and a
 * `role="status"` on the button would replace its button role. Both arms keep `onClick` optional,
 * so a wrapper forwarding its own `onClick?: () => void` (NetworkChip) still type-checks.
 */
type PillBehaviourProps =
  | {
      onClick?: never;
      /**
       * The pill's content changes while it is on screen (a live status), so it becomes a polite
       * live region: `role="status"` plus an explicit `aria-live`, for readers that ignore the
       * implicit one.
       */
      live?: boolean;
    }
  | {
      /** Makes the pill a button, with a tap haptic. */
      onClick?: () => void;
      live?: never;
    };

export type PillProps = PillBehaviourProps & {
  children: React.ReactNode;
  /** Leading glyph, sized by the pill. */
  icon?: React.ReactNode;
  /** Trailing glyph, sized like `icon`; on a pill wider than its content it sits at the far end. */
  trailingIcon?: React.ReactNode;
  size?: PillSize;
  tone?: PillTone;
  accent?: FlowAccent;
  /** Soft corners for network tags; other pills retain their capsule shape. */
  shape?: 'capsule' | 'rounded';
  /**
   * Which haptic the tap fires: `'light'` (default) for an ordinary action, or `false` to fire
   * none and let the caller manage it. A single choice in a row is a `SegmentedControl`, which
   * fires the selection haptic itself.
   */
  haptic?: 'light' | false;
  /** Reflected as `aria-pressed` on a tappable pill. */
  selected?: boolean;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
  /** For a tappable pill that opens a sheet or menu. */
  'aria-haspopup'?: 'dialog' | 'menu';
  'aria-expanded'?: boolean;
  'data-testid'?: string;
  'data-phase'?: string;
};

// Literal class strings, so Tailwind generates them.
const pillVariants = cva('relative inline-flex max-w-full items-center border', {
  variants: {
    shape: { capsule: 'rounded-full', rounded: 'rounded-xl' },
    size: {
      // Semibold: at 20px the bold face reads heavier than the row title beside it.
      xs: 'h-5 gap-1 px-2 text-badge font-semibold',
      sm: 'h-6 gap-1 px-2 text-badge',
      md: 'h-8 gap-1.5 px-3 text-pill',
      lg: 'h-10 gap-1.5 px-3.5 text-pill',
      tag: 'h-4.5 gap-1 px-1.5 text-tag'
    } satisfies Record<PillSize, string>,
    tone: {
      neutral: 'border-transparent bg-fill text-ink',
      word: 'border-transparent bg-fill text-ink',
      selected: 'border-transparent bg-accent-tint text-accent-tint-ink',
      // Opaque tints from the activity icon family (sage, sand, clay), each with its own ink: a
      // translucent wash took the surface's color with it and fell under 4.5:1 on `fill`. On
      // their own tint the inks measure 5.41 / 5.33 / 5.17 light and 7.36 / 6.91 / 6.55 dark,
      // on any surface (`lib/ui/design-tokens.test.ts`).
      positive: 'border-transparent bg-positive-tint text-positive-tint-ink',
      warning: 'border-transparent bg-pending-tint text-pending-tint-ink',
      negative: 'border-transparent bg-negative-tint text-negative-tint-ink',
      inactive: 'border-transparent bg-fill-pressed text-ink',
      muted: 'border-transparent bg-fill text-muted',
      plain: 'border-transparent',
      outline: 'border-hairline bg-transparent text-ink',
      // A pill sitting INSIDE a `fill` element — the Paste and Scan pills in a text field, a tag
      // over a card's artwork — so it takes the page's surface to stand off the one under it.
      page: 'border-transparent bg-page text-ink',
      inverse: 'border-transparent bg-surface-balance-pill text-surface-balance-fg'
    } satisfies Record<PillTone, string>
  },
  defaultVariants: { size: 'md', tone: 'neutral', shape: 'capsule' }
});

/**
 * The leading glyph's box, so every icon in a pill is the same size.
 *
 * The child is sized too: the build strips `width`/`height` off the raw `.svg` icons, so one
 * passed straight in renders 0x0 unless something gives it a size (the `Icon` component brings
 * its own, a bare SVG does not).
 */
const pillIconVariants = cva('flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full', {
  variants: {
    size: {
      xs: '-ml-0.5 h-3 w-3',
      sm: '-ml-0.5 h-3.5 w-3.5',
      md: '-ml-1 h-4 w-4',
      lg: '-ml-1 h-4 w-4',
      tag: '-ml-0.5 h-3 w-3'
    } satisfies Record<PillSize, string>
  },
  defaultVariants: { size: 'md' }
});

/** The trailing glyph's box: `pillIconVariants` mirrored, pushed to the far end of a stretched pill. */
const pillTrailingIconVariants = cva(
  'ml-auto flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full',
  {
    variants: {
      size: {
        xs: '-mr-0.5 h-3 w-3',
        sm: '-mr-0.5 h-3.5 w-3.5',
        md: '-mr-1 h-4 w-4',
        lg: '-mr-1 h-4 w-4',
        tag: '-mr-0.5 h-3 w-3'
      } satisfies Record<PillSize, string>
    },
    defaultVariants: { size: 'md' }
  }
);

/**
 * The app's pill: one height, padding and type scale for every chip, badge, label and small
 * action. Every tone reserves the same 1px border box (`border-transparent` unless the tone or
 * the caller gives it a color), so a selected pill is exactly the size of an unselected one and
 * nothing shifts when it is picked. Always positioned (`relative`), so a caller that overlays an
 * absolutely-positioned sibling behind it (e.g. a shared selection indicator) paints under the
 * pill's own content instead of over it — plain in-flow siblings ignore this.
 */
export const Pill = React.forwardRef<HTMLElement, PillProps>(function Pill(
  {
    children,
    icon,
    trailingIcon,
    size = 'md',
    tone = 'neutral',
    accent,
    shape = 'capsule',
    onClick,
    haptic = 'light',
    selected,
    disabled,
    className,
    live,
    'aria-label': ariaLabel,
    'aria-haspopup': ariaHasPopup,
    'aria-expanded': ariaExpanded,
    'data-testid': dataTestId,
    'data-phase': dataPhase
  },
  ref
) {
  // `cn` (tailwind-merge), not `clsx`: a caller's own border/background/text utility in
  // `className` has to REPLACE the tone default it conflicts with, not just coexist with it —
  // plain `clsx` leaves both classes in the string, and Tailwind v4's compiled order (alphabetical
  // by utility name) can then pick the tone default over the caller's class regardless of
  // argument order, e.g. `border-network-miden-border` losing to `border-transparent`.
  const hasLabel = children !== null && children !== undefined && children !== false;
  // An icon-only pill (named by its `aria-label`) is a circle with the icon centred: no label box,
  // and none of the leading icon's pull towards the text.
  const iconOnly = !!icon && !hasLabel;
  const classes = cn(
    pillVariants({ size, tone, shape }),
    tone === 'selected' &&
      accent === 'predictions' &&
      'border-transparent bg-accent-predictions-tint text-accent-predictions-ink',
    iconOnly && 'aspect-square justify-center px-0',
    onClick && !disabled && 'cursor-pointer',
    disabled && 'opacity-50',
    className
  );

  const content = (
    <>
      {icon && <span className={cn(pillIconVariants({ size }), iconOnly && 'ml-0')}>{icon}</span>}
      {hasLabel && (
        <span data-slot="pill-label" className="min-w-0 truncate">
          {children}
        </span>
      )}
      {trailingIcon && (
        <span data-slot="pill-trailing" className={pillTrailingIconVariants({ size })}>
          {trailingIcon}
        </span>
      )}
    </>
  );

  if (!onClick) {
    return (
      <span
        ref={ref}
        className={classes}
        role={live ? 'status' : undefined}
        aria-live={live ? 'polite' : undefined}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        data-phase={dataPhase}
      >
        {content}
      </span>
    );
  }

  return (
    <button
      ref={ref as React.Ref<HTMLButtonElement>}
      type="button"
      onClick={() => {
        if (haptic === 'light') {
          hapticLight();
        }
        onClick();
      }}
      disabled={disabled}
      aria-pressed={selected}
      aria-label={ariaLabel}
      aria-haspopup={ariaHasPopup}
      aria-expanded={ariaExpanded}
      data-testid={dataTestId}
      data-phase={dataPhase}
      className={classes}
    >
      {content}
    </button>
  );
});
