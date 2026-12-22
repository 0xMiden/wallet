import React, { useEffect, useRef } from 'react';

import {
  autoUpdate,
  FloatingFocusManager,
  FloatingNode,
  FloatingPortal,
  FloatingTree,
  type Middleware,
  offset,
  type Placement,
  shift,
  size,
  useDismiss,
  useFloating,
  useFloatingNodeId,
  useFloatingParentNodeId,
  useInteractions,
  useRole
} from '@floating-ui/react';
import { AnimatePresence, motion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { useTabBarMotion } from 'lib/animation';
import { useOverlayScreenKey } from 'lib/e2e/useOverlayScreenKey';
import { useCloseOnBack } from 'lib/mobile/useCloseOnBack';
import { cn } from 'lib/ui/util';
import { useLocation } from 'lib/woozie';

import { BubblePointer, bubblePointer, POINTER_ANCHOR_GAP, pointerOrigin } from './BubblePointer';

export type PopoverAlign = 'start' | 'end';

export interface PopoverProps {
  open: boolean;
  /** Escape, a tap outside, the mobile back gesture, and anything the content itself decides. */
  onClose: () => void;
  /** The control the panel hangs from — normally the `IconButton` that opened it. */
  anchorRef: React.RefObject<HTMLElement | null>;
  align?: PopoverAlign;
  /** Draws the soft point at the anchor's centre: for a bubble that explains the anchor, not for a menu. */
  pointer?: boolean;
  /** Accessible name: a focus-trapped panel is a dialog and has to be named, by a label or a heading's id. */
  'aria-label'?: string;
  'aria-labelledby'?: string;
  /** Names this popover's overlay segment for the E2E screen key. */
  screenKey?: string;
  children: React.ReactNode;
  'data-testid'?: string;
}

/** 16px page margin: the panel never sits closer to an edge than the page's own content does. */
const VIEWPORT_MARGIN = 16;
/** 8px under the anchor, the same gap the header's rule leaves under itself. */
const ANCHOR_GAP = 8;
/** The shortest Command menu worth opening below its control: a search field and about three rows. */
const COMMAND_MIN_HEIGHT = 240;
const SCROLLS = 'overflow-y-auto overscroll-contain no-scrollbar';

/**
 * Command only, in place of `flip`: opens above when the room below is under the 240px floor and the
 * room above is larger. It returns nothing on a top placement, so it resets at most once.
 */
const commandFlip = (): Middleware => ({
  name: 'commandFlip',
  fn({ placement, rects }) {
    if (placement.startsWith('top')) return {};
    const roomBelow =
      document.documentElement.clientHeight -
      (rects.reference.y + rects.reference.height) -
      ANCHOR_GAP -
      VIEWPORT_MARGIN;
    const roomAbove = rects.reference.y - ANCHOR_GAP - VIEWPORT_MARGIN;
    if (roomBelow >= COMMAND_MIN_HEIGHT || roomBelow >= roomAbove) return {};
    // Only bottom-start / bottom-end reach here (placement is always `bottom-${align}`).
    const above: Placement = placement === 'bottom-start' ? 'top-start' : 'top-end';
    return { reset: { placement: above } };
  }
});

/**
 * The wallet's anchored popover: a panel hanging off the control that opened it, for a short menu
 * of choices that would be too much chrome as a sheet — the Activity screen's view switcher is the
 * first one.
 *
 * It is a dialog, not a tooltip: focus moves into the panel on open, Tab cycles inside it, and
 * Escape, a tap outside or the mobile back gesture closes it and hands focus back to the anchor.
 * It rides the tab bar's own spring (`useTabBarMotion`), so it opens with the same physics as the
 * nav highlight and the segmented control's bubble, and settles instantly under reduced motion.
 *
 * Placement, dismissal and the focus trap are floating-ui's, as in `InfoHint`. The panel keeps to
 * the 16px page margin and, if it would run off the bottom, scrolls rather than flipping above a
 * control that is usually already at the top of the screen.
 */
/** A popover opened from inside another joins its tree, so Escape in the inner one closes only the inner. */
export const Popover: React.FC<PopoverProps> = props =>
  useFloatingParentNodeId() === null ? (
    <FloatingTree>
      <PopoverNode {...props} />
    </FloatingTree>
  ) : (
    <PopoverNode {...props} />
  );

const PopoverNode: React.FC<PopoverProps> = ({
  open,
  onClose,
  anchorRef,
  align = 'end',
  pointer = false,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  screenKey,
  children,
  'data-testid': dataTestId
}) => {
  const motionTokens = useTabBarMotion();
  const command = useFlowPresentation() === 'command';

  const pointerRef = useRef<SVGSVGElement>(null);
  const gap = pointer ? POINTER_ANCHOR_GAP : ANCHOR_GAP;

  const nodeId = useFloatingNodeId();
  const { refs, floatingStyles, context, placement, middlewareData } = useFloating({
    nodeId,
    open,
    onOpenChange: next => {
      if (!next) onClose();
    },
    elements: { reference: anchorRef.current },
    placement: `bottom-${align}`,
    strategy: 'fixed',
    // top/left rather than a translate, so framer-motion owns the panel's transform.
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: command
      ? [
          offset(gap),
          // Picks the side first; the single size below then caps to that side's real room.
          commandFlip(),
          shift({ padding: VIEWPORT_MARGIN }),
          size({
            padding: VIEWPORT_MARGIN,
            apply: ({ availableHeight, elements }) => {
              elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
            }
          }),
          ...(pointer ? [bubblePointer(pointerRef)] : [])
        ]
      : [
          offset(gap),
          shift({ padding: VIEWPORT_MARGIN }),
          size({
            padding: VIEWPORT_MARGIN,
            apply: ({ availableHeight, elements }) => {
              elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
            }
          }),
          ...(pointer ? [bubblePointer(pointerRef)] : [])
        ]
  });

  const { getFloatingProps } = useInteractions([
    useDismiss(context, { outsidePress: true, escapeKey: true }),
    useRole(context, { role: 'dialog' })
  ]);

  // Portaled, so leaving the page does not unmount it: a tab switch keeps the page mounted but inactive and
  // fires no outside press. Close on a route or hash change and when the page goes off screen, as
  // NetworkModeSheet does. Only a change closes it, so a popover that mounts open stays open.
  const { pathname, hash } = useLocation();
  const pageActive = usePageActive();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const openRef = useRef(open);
  openRef.current = open;
  const lastWhere = useRef({ pathname, hash, pageActive });
  useEffect(() => {
    const last = lastWhere.current;
    lastWhere.current = { pathname, hash, pageActive };
    const moved = last.pathname !== pathname || last.hash !== hash || last.pageActive !== pageActive;
    if (moved && openRef.current) onCloseRef.current();
  }, [pathname, hash, pageActive]);

  useOverlayScreenKey(open, screenKey ? `popover:${screenKey}` : 'popover');
  useCloseOnBack(open, onClose);

  return (
    <FloatingNode id={nodeId}>
      <FloatingPortal>
        {/* Outside AnimatePresence and disabled once closed, so the page stops being hidden and
          focus returns to the anchor as the panel starts its exit, not after it. */}
        <FloatingFocusManager context={context} disabled={!open}>
          <AnimatePresence>
            {open && (
              <motion.div
                key="panel"
                ref={refs.setFloating}
                aria-modal="true"
                aria-label={ariaLabel}
                aria-labelledby={ariaLabelledBy}
                data-command-popover={command ? '' : undefined}
                data-testid={dataTestId}
                style={{
                  ...floatingStyles,
                  transformOrigin: pointer
                    ? pointerOrigin(placement, middlewareData)
                    : align === 'start'
                      ? 'top left'
                      : 'top right'
                }}
                initial={{ opacity: 0, scale: 0.94, y: -6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: -4 }}
                transition={motionTokens.highlight}
                className={cn(
                  'z-50 w-72 rounded-2xl border border-hairline bg-page shadow-raised outline-none',
                  !pointer && SCROLLS,
                  command && 'w-88 max-w-[calc(100vw-2rem)] text-ink'
                )}
                {...getFloatingProps()}
              >
                {pointer ? (
                  <>
                    {/* The panel cannot clip its own pointer, so the content scrolls one level in. */}
                    <div className={cn('max-h-[inherit] rounded-2xl', SCROLLS)}>{children}</div>
                    <BubblePointer ref={pointerRef} placement={placement} data={middlewareData} />
                  </>
                ) : (
                  children
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </FloatingFocusManager>
      </FloatingPortal>
    </FloatingNode>
  );
};

export default Popover;
