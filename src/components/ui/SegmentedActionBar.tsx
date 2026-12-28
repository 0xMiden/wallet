import React, { FC, ReactNode } from 'react';

import { motion } from 'framer-motion';

import { useTabShownAgain } from 'app/layouts/page-active';
import { Highlight, HighlightItem } from 'components/ui/animate/highlight';
import { raisedBubbleClassName } from 'components/ui/animate/raised-bubble';
import { tabBarSwap, useTabBarMotion, useTabIconPop, type TabBarMotion } from 'lib/animation';
import { hapticSelection } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

export interface SegmentedActionBarItem {
  id: string;
  label: string;
  icon: ReactNode;
}

export interface SegmentedActionBarProps {
  items: SegmentedActionBarItem[];
  activeId: string;
  onChange: (id: string) => void;
  /** Take a new `activeId` at once, with no motion: the bar is changing out of sight. */
  instant?: boolean;
  className?: string;
}

interface SegmentProps {
  item: SegmentedActionBarItem;
  active: boolean;
  onSelect: (id: string) => void;
  motionTokens: TabBarMotion;
  swap: boolean;
}

const Segment: FC<SegmentProps> = ({ item, active, onSelect, motionTokens, swap }) => {
  const pop = useTabIconPop(active, swap);

  return (
    <HighlightItem
      value={item.id}
      asChild
      as="span"
      // `min-w-0` lets this row shrink with its button, so a label too long for the bar reaches its ellipsis.
      className={cn('flex min-w-0 items-center justify-center', active ? 'gap-1.5 max-[389px]:gap-1' : 'gap-0')}
    >
      <motion.button
        type="button"
        role="tab"
        aria-selected={active}
        data-segment={item.id}
        aria-label={item.label}
        onClick={() => onSelect(item.id)}
        // One spring drives the pill AND the segment widths (Framer `layout`), so the active
        // segment growing and the pill sliding into it move as one; a CSS width transition could
        // not tween `flex-1` to a fixed width, so the segments used to snap while the pill tweened.
        layout
        transition={motionTokens.highlight}
        {...motionTokens.press}
        // Same reason as the pill above: this button's width really does change between states, so
        // its radius has to be readable by the scale corrector. It shapes the focus ring.
        style={{ borderRadius: '9999px' }}
        className={cn(
          // `group` drives the raised pill's pressed shadow; no overflow clip, or it would cut the
          // pill's shadow off at the segment's edge. Inactive segments always keep a >=44px (`min-w-11`)
          // tap target; the active floor tapers at 360px (`min-w-22`, 88px) so the bar + Activity button fit in 360px.
          'group flex h-12 items-center justify-center rounded-full',
          'text-text-primary-token transition-colors duration-200',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/30',
          active
            ? 'min-w-28 flex-initial px-2.5 max-[389px]:min-w-22 max-[389px]:px-2 max-[359px]:min-w-18 max-[359px]:px-1.5'
            : 'min-w-11 flex-1 px-0'
        )}
      >
        <motion.span
          layout="position"
          data-pop={pop.phase}
          animate={pop.animate}
          // The pop's own transition governs the scale; `layout` is overridden separately so the
          // icon's position move snaps together with the segment and the pill on a swap, instead of
          // gliding on the pop spring.
          transition={{ ...pop.transition, layout: motionTokens.highlight }}
          onAnimationComplete={pop.onAnimationComplete}
          data-slot="icon"
          className="relative flex h-5 w-5 shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
        >
          {item.icon}
        </motion.span>
        {active && (
          <motion.span
            key={`${item.id}-label`}
            data-slot="label"
            layout="position"
            // `leading-5` puts the label on a 20px line, so `truncate`'s hidden overflow keeps its descenders.
            className="relative truncate font-bold text-pill leading-5 max-[374px]:text-badge"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={motionTokens.label}
          >
            {item.label}
          </motion.span>
        )}
      </motion.button>
    </HighlightItem>
  );
};

export const SegmentedActionBar: FC<SegmentedActionBarProps> = ({
  items,
  activeId,
  onChange,
  instant = false,
  className
}) => {
  const tabBarMotion = useTabBarMotion();
  // A Home tab shown again takes its new segment at once, as the panes under it do.
  const shownAgain = useTabShownAgain();
  const swap = shownAgain || instant;
  const motionTokens = swap ? { ...tabBarMotion, highlight: tabBarSwap, label: tabBarSwap } : tabBarMotion;

  // A tap on another segment buzzes once, here; a route change from anywhere else (back, a link) is
  // silent. A tap on the active segment is silent and changes nothing.
  const handleSelect = (id: string) => {
    if (id === activeId) return;
    hapticSelection();
    onChange(id);
  };

  return (
    // The 48px segments and 4px clearance on either side match the height of a TabHeader row.
    // Omit overflow-hidden so raised pill shadows and focus rings never clip during spring overshoot.
    <div
      role="tablist"
      className={cn('flex items-center gap-1 max-[399px]:gap-0.5 max-[359px]:gap-0 px-3 py-1', className)}
    >
      {/* The white pill slides between segments on the shared Highlight primitive; its layoutId is
          scoped to this bar, so two mounted bars never trade pills. */}
      <Highlight
        controlledItems
        value={activeId}
        click={false}
        exitDelay={0}
        transition={motionTokens.highlight}
        // Framer can only undo a layout projection's corner distortion for a radius it reads from
        // `style` or a motion value; one that lives only in a class is invisible to the scale
        // corrector. The primitive spreads this onto the projected pill.
        style={{ borderRadius: '9999px' }}
        className={cn('inset-0', raisedBubbleClassName)}
      >
        {items.map(item => (
          <Segment
            key={item.id}
            item={item}
            active={item.id === activeId}
            onSelect={handleSelect}
            motionTokens={motionTokens}
            swap={swap}
          />
        ))}
      </Highlight>
    </div>
  );
};

export default SegmentedActionBar;
