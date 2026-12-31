import React, { KeyboardEvent, useEffect, useLayoutEffect, useRef } from 'react';

import { cva } from 'class-variance-authority';
import { animate, motion, useMotionTemplate, useMotionValue, useReducedMotion } from 'framer-motion';

import { usePageActive, useTabShownAgain } from 'app/layouts/page-active';
import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { Highlight, HighlightItem } from 'components/ui/animate/highlight';
import { raisedBubbleClassName } from 'components/ui/animate/raised-bubble';
import { tabBarSwap, useTabBarMotion, useTabIconPop } from 'lib/animation';
import { hapticSelection } from 'lib/mobile/haptics';
import { isExtension } from 'lib/platform';
import { cn } from 'lib/ui/util';

import { radioGroupKeyTarget } from './radio-group-keys';
import { useMouseDragScroll } from './use-mouse-drag-scroll';

export interface SegmentedControlItem<T extends string = string> {
  id: T;
  /** Already-translated text, also the item's accessible name. */
  label: string;
  /** A short tag after the label, already translated (for example "BETA"). It is part of the accessible name. */
  badge?: string;
  /** `rainbow`: a rainbow ring that turns around the item, for a feature that is new or in beta. */
  ring?: 'rainbow';
  disabled?: boolean;
  'data-testid'?: string;
}

/** `sm` is 32px (a dense row: chart timeframes); `md` is 40px (a filter row, a settings choice); `lg` is 44px touch-target. */
export type SegmentedControlSize = 'sm' | 'md' | 'lg';

/**
 * `scroll`: items at their natural width in a row that scrolls sideways when it outgrows the
 * screen (filters). `fill`: items share the full width equally (a fixed handful of choices).
 */
export type SegmentedControlLayout = 'scroll' | 'fill';

/**
 * `solid`, the default and the system rule: the selected item on the brand orange with a white
 * label, the pairing the app's buttons already use, or on the flow's own colour with its `on` label
 * when the control takes an `accent`. White on the accent is 3:1; that is the accepted exception to
 * the 4.5:1 text rule for a selected pill's bold label (design-system.md, "Segmented control").
 * `tint` is the earlier look, the accent tint with its ink label; no control takes it by default.
 */
export type SegmentedControlBubble = 'tint' | 'solid';

export interface SegmentedControlProps<T extends string = string> {
  items: readonly SegmentedControlItem<T>[];
  value: T;
  /** Called once per real change: never for a tap on the item that is already selected. */
  onChange: (id: T) => void;
  /** Optional flow tint; omitted controls keep the standard brand tint. */
  accent?: FlowAccent;
  bubble?: SegmentedControlBubble;
  size?: SegmentedControlSize;
  layout?: SegmentedControlLayout;
  'aria-label'?: string;
  /** Layout only (margins, padding, width); the look is the control's own. */
  className?: string;
  'data-testid'?: string;
}

// No strip behind the items, like the tab bars. 4px above and below leaves room for the raised
// bubble's shadow and the focus ring, which a scrolling row would otherwise clip; 8px between the
// items, because each one is outlined and two hairlines 4px apart read as one seam. `fill` is a grid
// because a fill row is often sized to its content (a settings row's trailing slot): under
// max-content sizing fr columns each take the widest item, while basis-0 flex items split the row
// into the average and cut the longest label.
const container = cva('items-center gap-2 py-1', {
  variants: {
    layout: {
      scroll: 'flex overflow-x-auto no-scrollbar',
      fill: 'grid w-full grid-flow-col auto-cols-fr'
    }
  },
  defaultVariants: { layout: 'scroll' }
});

const segment = cva(
  [
    // `group` drives the bubble's pressed shadow; no overflow clip, or it would cut the shadow off.
    'group flex items-center justify-center rounded-full text-pill whitespace-nowrap',
    // The label crossfades to its selected colour as the bubble arrives rather than switching under
    // it: 280ms is `durations.normal`, the settle time of the `tabSwitch` spring the bubble rides.
    // `motion-reduce` drops it to an instant swap, as the bubble's own transition does.
    'transition-colors duration-280 motion-reduce:transition-none',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/30',
    'disabled:cursor-default disabled:opacity-50'
  ],
  {
    variants: {
      size: {
        sm: 'h-8 px-3',
        md: 'h-10 px-4',
        lg: 'h-11 min-w-11 px-3.5'
      },
      layout: {
        scroll: 'shrink-0',
        fill: 'min-w-0 px-2'
      },
      // Every item is an outlined pill on the page; the selected one hands its outline over to
      // the raised bubble that covers it, keeping the border transparent so the item's width,
      // and so the row, never shifts as the selection moves. The selected label's colour comes
      // from the bubble (`Segment` below): white on the solid accent by default, and
      // `accent-tint-ink` only on the `tint` bubble.
      active: {
        true: 'border border-transparent text-accent-tint-ink',
        false: 'border border-hairline bg-page text-ink'
      }
    },
    defaultVariants: { size: 'md', layout: 'scroll', active: false }
  }
);

const content = cva('flex min-w-0 items-center', {
  variants: {
    size: {
      sm: 'gap-1',
      md: 'gap-1.5',
      lg: 'gap-1.5'
    }
  },
  defaultVariants: { size: 'md' }
});

// The colours of the rainbow ring, as conic-gradient stops. The first and the last are equal, so the ring has no
// seam. They are fixed colours and not theme tokens: a rainbow has the same colours in the light and dark themes.
const RAINBOW_STOPS = '#ff5f6d, #ffb347, #f4e04d, #4ade80, #38bdf8, #818cf8, #f472b6, #ff5f6d';
// The time of one full turn of the ring. It is slow, so the ring does not pull the eye from the content.
const RAINBOW_TURN_SECONDS = 4;
const RAINBOW_RING_WIDTH_PX = 1.5;
// The mask keeps only the border band of the element: the content box is cut out of the full box.
const RING_MASK = 'linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)';

/**
 * A rainbow ring on the edge of its positioned parent. The colours turn around the ring; the ring itself does not
 * move, so the pill keeps its shape. Under reduced motion the ring shows without the turn.
 */
function RainbowRing() {
  const pageActive = usePageActive();
  const reduce = useReducedMotion();
  const angle = useMotionValue(0);
  const backgroundImage = useMotionTemplate`conic-gradient(from ${angle}deg, ${RAINBOW_STOPS})`;

  useEffect(() => {
    if (!pageActive || reduce) return undefined;
    angle.set(0);
    const controls = animate(angle, 360, { duration: RAINBOW_TURN_SECONDS, ease: 'linear', repeat: Infinity });
    return () => controls.stop();
  }, [angle, pageActive, reduce]);

  return (
    <motion.span
      aria-hidden="true"
      data-testid="segmented-control-rainbow-ring"
      className="pointer-events-none absolute inset-0 z-10 rounded-full"
      style={{
        backgroundImage,
        padding: RAINBOW_RING_WIDTH_PX,
        WebkitMask: RING_MASK,
        WebkitMaskComposite: 'xor',
        mask: RING_MASK,
        maskComposite: 'exclude'
      }}
    />
  );
}

interface SegmentProps<T extends string> {
  item: SegmentedControlItem<T>;
  active: boolean;
  accent?: FlowAccent;
  bubble: SegmentedControlBubble;
  focusable: boolean;
  size: SegmentedControlSize;
  layout: SegmentedControlLayout;
  onSelect: (id: T) => void;
  swap: boolean;
}

/**
 * One item: a button whose content pops when it becomes selected. `HighlightItem` (asChild) clones
 * the button, adds the sliding bubble and wraps the content, so the whole item, bubble included,
 * dips when pressed.
 */
function Segment<T extends string>({
  item,
  active,
  accent,
  bubble,
  focusable,
  size,
  layout,
  onSelect,
  swap
}: SegmentProps<T>) {
  const motionTokens = useTabBarMotion();
  const pop = useTabIconPop(active, swap);

  // The ring and the badge sit on the edge of the pill. `HighlightItem` puts the children of the button in a box
  // of its own, so a child of the button cannot reach that edge: a decorated item gets a wrapper of the size of
  // the pill, and the ring and the badge are its children.
  const decorated = item.ring !== undefined || item.badge !== undefined;
  const button = (
    <HighlightItem value={item.id} asChild as="span" className="flex min-w-0 items-center justify-center">
      <motion.button
        type="button"
        role="radio"
        aria-checked={active}
        // The badge is drawn outside the button, so the name of the button states it.
        aria-label={item.badge ? `${item.label} ${item.badge}` : undefined}
        tabIndex={focusable ? 0 : -1}
        disabled={item.disabled}
        data-testid={item['data-testid']}
        onClick={() => onSelect(item.id)}
        {...(item.disabled ? {} : motionTokens.press)}
        // Shown again, the new selection's colours land at once instead of cross-fading.
        className={cn(
          segment({ size, layout, active }),
          decorated && 'w-full',
          active && bubble === 'tint' && accent && ACCENT_CLASSES[accent].ink,
          active && bubble === 'solid' && (accent ? ACCENT_CLASSES[accent].on : 'text-accent-brand-on'),
          swap && 'transition-none'
        )}
      >
        <motion.span
          data-pop={pop.phase}
          animate={pop.animate}
          transition={pop.transition}
          onAnimationComplete={pop.onAnimationComplete}
          className={content({ size })}
        >
          {/* `text-pill` sets a line as tall as its letters, and `truncate` would cut the g, p and j at it. */}
          <span className="min-w-0 truncate leading-snug">{item.label}</span>
        </motion.span>
      </motion.button>
    </HighlightItem>
  );
  if (!decorated) return button;

  return (
    <span className={cn('relative flex min-w-0', layout === 'scroll' && 'shrink-0')}>
      {button}
      {item.ring === 'rainbow' && <RainbowRing />}
      {item.badge && (
        // The badge sits on the top edge of the pill, half above it, and its page background interrupts the ring.
        <span
          aria-hidden="true"
          data-testid="segmented-control-badge"
          className="pointer-events-none absolute right-4 top-0 z-20 -translate-y-1/2 rounded-full bg-page px-1.5 text-badge font-bold tracking-wide text-ink"
        >
          {item.badge}
        </span>
      )}
    </span>
  );
}

/**
 * A single choice out of a few, drawn like the tab bars: no strip behind the items, each one an
 * outlined pill on the page, and the selected one on the bottom nav's raised bubble
 * (`raisedBubbleClassName` and `useTabBarMotion` verbatim, so the shadow, the pressed shadow and
 * the spring it slides on are the bottom bar's, not a copy of them), filled with the accent tint.
 * Its content pops as it lands and a press dips the item. One selection haptic per real change.
 * Under reduced motion the bubble moves instantly, nothing pops and a press does not scale.
 *
 * Arrow keys (and Home/End) move focus and the selection together, as the ARIA radio group and
 * tab patterns do; only the selected item is in the tab order. A disabled item is never reported
 * as selected (no bubble, no aria-checked, not the tab stop) unless every item is disabled, which
 * keeps the read-only look. In the `scroll` layout the selected item is kept on screen.
 */
export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  accent,
  bubble = 'solid',
  size = 'md',
  layout = 'scroll',
  'aria-label': ariaLabel,
  className,
  'data-testid': dataTestId
}: SegmentedControlProps<T>) {
  const motionTokens = useTabBarMotion();
  const reduceMotion = useReducedMotion();
  // A pane shown again (Activity's filter, set by a link while the tab was hidden) takes its new value
  // at once: no slide, no pop, no smooth scroll.
  const swap = useTabShownAgain();
  const rowRef = useRef<HTMLDivElement>(null);
  const mouseScrollable = layout === 'scroll' && isExtension();
  const mouseDrag = useMouseDragScroll(rowRef, mouseScrollable);
  // A disabled item is not the answer while another can be chosen, so the radio, the bubble, the tab
  // stop and the keyboard all read this one index. With nothing choosable the control is disabled as
  // a whole (read-only Developer Settings, a swap being submitted) and still shows its value.
  const choosable = items.some(item => !item.disabled);
  const selectedIndex = items.findIndex(item => item.id === value && !(choosable && item.disabled));
  // Mounting a page is not a selection change. scrollIntoView walks every scrollable ANCESTOR, so a
  // mount-time call in a row that cannot scroll itself (a scroll-layout control whose items fit)
  // moves the page under it instead, sideways.
  const lastSelectedIndex = useRef(selectedIndex);
  const initialSelectionRevealed = useRef(false);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (initialSelectionRevealed.current || layout !== 'scroll' || !row || row.clientWidth === 0) return;
    const node = row.children[selectedIndex];
    if (!(node instanceof HTMLElement)) return;
    initialSelectionRevealed.current = true;
    if (row.scrollWidth <= row.clientWidth) return;
    // A cold deep link can select a chip beyond the viewport. Move only this row,
    // never scrollIntoView's ancestors (the retained page or horizontal tab pager).
    const bounds = row.getBoundingClientRect();
    const item = node.getBoundingClientRect();
    if (item.right > bounds.right) row.scrollLeft += item.right - bounds.right;
    else if (item.left < bounds.left) row.scrollLeft -= bounds.left - item.left;
  }, [layout, selectedIndex, swap]);
  // The item Tab lands on: the selected one, or the first that can be chosen when none is.
  const focusIndex =
    selectedIndex >= 0 && !items[selectedIndex]?.disabled ? selectedIndex : items.findIndex(item => !item.disabled);

  const select = (id: T) => {
    if (id === value) return;
    hapticSelection();
    onChange(id);
  };

  // The buttons are the row's own children (Highlight's items mode adds no wrapper), in item order.
  const buttonAt = (index: number): HTMLElement | null => {
    const node = rowRef.current?.children[index];
    return node instanceof HTMLElement ? node : null;
  };

  useEffect(() => {
    // Scroll when the selection MOVED, not on the first render that happens to be scrollable with a
    // match: a control mounted with a value matching no item would otherwise swallow the scroll for
    // the user's first real selection, and a reduced-motion flip (a dep of this effect) would scroll
    // with no selection change at all.
    const previous = lastSelectedIndex.current;
    lastSelectedIndex.current = selectedIndex;
    if (layout !== 'scroll' || selectedIndex < 0 || selectedIndex === previous) return;
    const node = rowRef.current?.children[selectedIndex];
    if (!(node instanceof HTMLElement)) return;
    node.scrollIntoView({
      behavior: reduceMotion || swap ? 'auto' : 'smooth',
      block: 'nearest',
      inline: 'nearest'
    });
  }, [layout, selectedIndex, reduceMotion, swap]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = items.map((item, index) => ({ item, index })).filter(({ item }) => !item.disabled);
    if (enabled.length === 0) return;

    const current = enabled.findIndex(({ index }) => buttonAt(index) === document.activeElement);
    // The tab stop and the bubble already read `selectedIndex`; the keyboard's origin does too.
    // radio-group-keys.ts owns the no-origin case (-1) this falls back to.
    const from = current >= 0 ? current : enabled.findIndex(({ index }) => index === selectedIndex);
    const to = radioGroupKeyTarget(event.key, enabled.length, from);
    if (to === null) return;

    event.preventDefault();
    const target = enabled[to];
    if (!target) return;
    buttonAt(target.index)?.focus();
    select(target.item.id);
  };

  return (
    <motion.div
      ref={rowRef}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      data-testid={dataTestId}
      // Framer measures the bubble's slide in page coordinates; `layoutScroll` tells it this row
      // scrolls, so a row scrolled sideways does not throw the bubble off its item.
      layoutScroll={layout === 'scroll'}
      onKeyDown={handleKeyDown}
      {...mouseDrag}
      className={cn(container({ layout }), mouseScrollable && 'select-none', className)}
    >
      {/* One bubble shared by every item slides to the selected one; its layoutId is scoped to this
          control, so two mounted controls never trade bubbles. Controlled and click-free: the
          selection decides where it sits. `-inset-px` rather than the bottom nav's inset: the bubble is
          absolutely positioned against the item's PADDING box, so it has to reach 1px past it to
          cover the item's border and match the outlined pills beside it edge for edge. The bottom
          nav's bubble in every respect but its fill, the accent tint; shadow, pressed shadow and
          spring are the shared ones. */}
      <Highlight
        controlledItems
        value={selectedIndex >= 0 ? value : null}
        click={false}
        exitDelay={0}
        transition={swap ? tabBarSwap : motionTokens.highlight}
        // Unselected pills paint an opaque `page` fill, so the sliding bubble is lifted above them;
        // each item's label wrapper is also z-index 1 and later in the DOM, so labels stay on top.
        style={{ zIndex: 1 }}
        className={cn(
          '-inset-px',
          raisedBubbleClassName,
          bubble === 'solid'
            ? accent
              ? ACCENT_CLASSES[accent].bg
              : 'bg-accent-primary'
            : accent
              ? ACCENT_CLASSES[accent].tint
              : 'bg-accent-tint'
        )}
      >
        {items.map((item, index) => (
          <Segment
            key={item.id}
            item={item}
            active={index === selectedIndex}
            accent={accent}
            bubble={bubble}
            focusable={index === focusIndex}
            size={size}
            layout={layout}
            onSelect={select}
            swap={swap}
          />
        ))}
      </Highlight>
    </motion.div>
  );
}
