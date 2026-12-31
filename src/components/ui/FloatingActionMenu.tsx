import React, { FC, useLayoutEffect, useRef, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'framer-motion';

import { Icon, IconName } from 'app/icons/v2';
import { breadFaceClassName } from 'components/ui/animate/raised-bubble';
import { BreadMark, BreadRing } from 'components/ui/BreadMark';
import { durations, easings, usePreset, useSprings, useTabBarMotion } from 'lib/animation';
import { useOverlayScreenKey } from 'lib/e2e/useOverlayScreenKey';
import { hapticLight } from 'lib/mobile/haptics';
import { useCloseOnBack } from 'lib/mobile/useCloseOnBack';
import { flyInto, type FlightParts } from 'lib/ui/fly-into';
import { HOST_MODAL_LAYER } from 'lib/ui/host-modal';
import { useLongPress } from 'lib/ui/use-long-press';
import { cn } from 'lib/ui/util';

export interface FloatingAction {
  id: string;
  label: string;
  icon: IconName;
  /** The icon's colour. */
  tone: string;
  disabled?: boolean;
  onSelect: () => void;
  /** The tab this action opens, once its page has drawn it: the icon and the name fly into it. */
  landsIn?: () => FlightParts | null;
}

export interface FloatingActionMenuProps {
  actions: FloatingAction[];
  /** Names the button and the menu. */
  label: string;
  closeLabel: string;
  /** Follows the bottom bar beside it: 58px, 54px while the bar is condensed. */
  condensed?: boolean;
  className?: string;
  /** What a tap on the button opens. The menu then opens on a hold; without this it opens on the tap. */
  tap?: { label: string; onTap: (button: HTMLElement) => void };
  /** Tells assistive tech that a hold opens the menu. */
  holdHint?: string;
  /** The button is drawn elsewhere for now: it has grown into the card a tap opens. */
  away?: boolean;
}

/** Where the button rests, as distances from the window's edges, and the row the names can fill. */
interface Anchor {
  right: number;
  bottom: number;
  size: number;
  rowLeft: number;
  rowWidth: number;
  /** How much larger than its rest the hold has made it. */
  held: number;
}

/** The gap between the button and the last action. */
const LIST_GAP_PX = 24;
/** The margin on both sides of the names. */
const LIST_MARGIN_PX = 32;
/** How far right of its place an action starts. */
const SLIDE_PX = 110;
/** Closing plays the opening backwards: the last name in is the first out, each to the side it came from. */
const LEAVE_STAGGER_S = 0.022;
const LEAVE_SLIDE_S = 0.23;
const LEAVE_FADE_S = 0.19;
/** The glass clears as the last names go: sooner draws the page under them, later leaves an empty screen. */
const GLASS_LEAVE_S = 0.25;
const GLASS_LEAVE_DELAY_S = 0.15;
/**
 * The button swells under a finger that stays, and the menu's button goes on from that size. A CSS transition, so it
 * runs on through the frames the menu's first render takes. The delay leaves a tap alone.
 */
const SWELL_SCALE = 1.22;
const SWELL_TRANSITION = 'transform 460ms cubic-bezier(0.4, 0, 0.6, 1) 80ms';
const UNSWELL_TRANSITION = 'transform 180ms cubic-bezier(0.16, 1, 0.3, 1)';
/** The names' size, and the smallest they shrink to so the longest one fits its line. */
const NAME_SIZE_PX = 50;
const NAME_MIN_SIZE_PX = 24;

/** The whole screen turned to glass, behind the menu and behind the card a tap opens. */
export const glassScreenClassName = cn(
  'fixed inset-0 bg-page/60',
  '[backdrop-filter:blur(28px)_saturate(1.9)] [-webkit-backdrop-filter:blur(28px)_saturate(1.9)]',
  'contrast-more:bg-page [@media(prefers-reduced-transparency:reduce)]:bg-page',
  HOST_MODAL_LAYER
);

const BUTTON_CLASS_NAME = [
  'flex shrink-0 items-center justify-center rounded-full text-accent-primary',
  breadFaceClassName,
  'shadow-soft active:shadow-soft-pressed',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page'
].join(' ');

/**
 * The round button beside the bottom bar, in the soft finish of the bar's selected tab, on the app icon's off-white. Its menu turns the whole screen to
 * glass and brings its actions in from the right as big names, one line each: the icon in its colour, then the name. The
 * menu is drawn in a portal over the bar, so it draws the button again in the same place, turned into its close.
 */
export const FloatingActionMenu: FC<FloatingActionMenuProps> = ({
  actions,
  label,
  closeLabel,
  condensed = false,
  className,
  tap,
  holdHint,
  away = false
}) => {
  const [open, setOpen] = useState(false);
  // The menu draws the button, from the tap until its last frame: two of them would show one blurred by the glass.
  const [drawnByMenu, setDrawnByMenu] = useState(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [nameSize, setNameSize] = useState(NAME_SIZE_PX);
  const reduceMotion = useReducedMotion();
  const fade = usePreset('fade');
  const motionSprings = useSprings();
  const { press } = useTabBarMotion();

  const openMenu = () => {
    listRef.current?.querySelectorAll<HTMLElement>('[data-slot]').forEach(el => {
      el.style.removeProperty('visibility');
    });
    setDrawnByMenu(true);
    setOpen(true);
  };
  // A hold has its own haptic.
  const { holding, handlers } = useLongPress(tap && openMenu, () => {
    hapticLight();
    if (!tap) openMenu();
    else if (triggerRef.current) tap.onTap(triggerRef.current);
  });

  const select = (action: FloatingAction, row: HTMLElement) => {
    hapticLight();
    const icon = row.querySelector<HTMLElement>('[data-slot="icon"]');
    const name = row.querySelector<HTMLElement>('[data-slot="name"]');
    if (action.landsIn && icon && name && !reduceMotion) flyInto({ icon, label: name }, action.landsIn);
    setOpen(false);
    action.onSelect();
  };

  useCloseOnBack(open, () => setOpen(false));
  useOverlayScreenKey(open, 'quick-actions');

  useLayoutEffect(() => {
    if (!open) return undefined;
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      const row = triggerRef.current?.parentElement?.getBoundingClientRect();
      if (!rect || !row) return;
      const size = triggerRef.current?.offsetWidth || rect.width;
      // The button can still be swollen from the hold, around its own centre.
      const grown = (rect.width - size) / 2;
      setAnchor({
        right: window.innerWidth - rect.right + grown,
        bottom: window.innerHeight - rect.bottom + grown,
        size,
        rowLeft: row.left,
        rowWidth: row.width,
        held: size > 0 ? rect.width / size : 1
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  // Some languages name an action with two words: the names shrink together until the longest fits.
  const labels = actions.map(action => action.label).join('\n');
  useLayoutEffect(() => {
    if (!anchor || !listRef.current) return;
    const names = [...listRef.current.querySelectorAll<HTMLElement>('[data-slot="name"]')];
    const widest = Math.max(...names.map(name => name.offsetWidth / parseFloat(getComputedStyle(name).fontSize)));
    const lead = names[0]?.offsetLeft ?? 0;
    const room = anchor.rowWidth - 2 * LIST_MARGIN_PX - lead;
    if (!(widest > 0)) return;
    setNameSize(Math.max(NAME_MIN_SIZE_PX, Math.min(NAME_SIZE_PX, Math.floor(room / widest))));
  }, [anchor, labels]);

  const slide = reduceMotion ? 0 : SLIDE_PX;
  const leave = (index: number): Transition => {
    if (reduceMotion) return fade.transition;
    const delay = index * LEAVE_STAGGER_S;
    return {
      x: { duration: LEAVE_SLIDE_S, delay, ease: easings.leave },
      opacity: { duration: LEAVE_FADE_S, delay, ease: easings.leave }
    };
  };
  const glassLeave: Transition = reduceMotion
    ? fade.transition
    : { duration: GLASS_LEAVE_S, delay: GLASS_LEAVE_DELAY_S, ease: easings.easeInOut };
  // The button stays live while the menu leaves, so a second tap brings it back from where it is.
  const toggle = () => {
    hapticLight();
    listRef.current?.querySelectorAll<HTMLElement>('[data-slot]').forEach(part => {
      part.style.removeProperty('visibility');
    });
    setOpen(now => !now);
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={tap?.label ?? label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tap ? holdHint : undefined}
        style={
          tap && !reduceMotion
            ? {
                transform: holding ? `scale(${SWELL_SCALE})` : 'none',
                transition: holding ? SWELL_TRANSITION : UNSWELL_TRANSITION
              }
            : undefined
        }
        {...handlers}
        data-testid="quick-actions-button"
        className={cn(
          // A hold must not start iOS's own text selection or callout.
          'relative touch-manipulation select-none [-webkit-touch-callout:none]',
          BUTTON_CLASS_NAME,
          condensed ? 'size-13.5' : 'size-14.5',
          (away || (drawnByMenu && anchor)) && 'opacity-0',
          className
        )}
      >
        <BreadMark className="size-full" />
      </button>
      <AnimatePresence onExitComplete={() => setDrawnByMenu(false)}>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                {...fade}
                exit={{ opacity: 0, transition: glassLeave }}
                className={cn(glassScreenClassName, 'data-[state=closed]:pointer-events-none')}
              />
            </Dialog.Overlay>
            <Dialog.Content
              ref={contentRef}
              forceMount
              aria-describedby={undefined}
              // The menu itself takes focus, so no action opens with a focus ring on it.
              onOpenAutoFocus={event => {
                event.preventDefault();
                contentRef.current?.focus();
              }}
              // The content covers the glass, so a tap beside the actions lands on it.
              onClick={event => {
                if (event.target === event.currentTarget) setOpen(false);
              }}
              data-testid="quick-actions-menu"
              // The page takes taps again as soon as the menu starts to leave.
              className={cn('fixed inset-0 outline-none data-[state=closed]:pointer-events-none', HOST_MODAL_LAYER)}
            >
              <Dialog.Title className="sr-only">{label}</Dialog.Title>
              {anchor && (
                <>
                  <ul
                    ref={listRef}
                    className="absolute flex flex-col gap-0.5"
                    style={{ left: anchor.rowLeft + LIST_MARGIN_PX, bottom: anchor.bottom + anchor.size + LIST_GAP_PX }}
                  >
                    {actions.map((action, index) => (
                      <motion.li
                        key={action.id}
                        initial={{ opacity: 0, x: slide }}
                        animate={{
                          opacity: 1,
                          x: 0,
                          // The action nearest the button leads.
                          transition: {
                            ...motionSprings.standard,
                            delay: reduceMotion ? 0 : (actions.length - 1 - index) * durations.stagger
                          }
                        }}
                        exit={{ opacity: 0, x: slide, transition: leave(index) }}
                      >
                        <motion.button
                          type="button"
                          {...press}
                          disabled={action.disabled}
                          onClick={event => select(action, event.currentTarget)}
                          data-testid={`quick-action-${action.id}`}
                          className={cn(
                            'relative flex h-18 w-full items-center gap-5 rounded-2xl text-left',
                            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary',
                            'disabled:opacity-50'
                          )}
                        >
                          {/* Sized from the parent: Icon's own 24px default beats a size class passed to it. */}
                          <span data-slot="icon" className={cn('flex shrink-0 [&>svg]:size-10', action.tone)}>
                            <Icon name={action.icon} />
                          </span>
                          <span
                            data-slot="name"
                            className="whitespace-nowrap text-display leading-none font-black tracking-[-0.03em] text-pure-black/90 dark:text-pure-white"
                            style={{ fontSize: nameSize }}
                          >
                            {action.label}
                          </span>
                        </motion.button>
                      </motion.li>
                    ))}
                  </ul>
                  <motion.button
                    type="button"
                    initial={{ scale: reduceMotion ? 1 : anchor.held }}
                    animate={{ scale: 1 }}
                    transition={motionSprings.snappy}
                    aria-label={closeLabel}
                    onClick={toggle}
                    data-testid="quick-actions-close"
                    className={cn(BUTTON_CLASS_NAME, 'pointer-events-auto absolute')}
                    style={{ right: anchor.right, bottom: anchor.bottom, width: anchor.size, height: anchor.size }}
                  >
                    <BreadRing />
                    {/* The logo gives way to the close, and comes back as the menu leaves. */}
                    <motion.span
                      className="absolute inset-0"
                      initial={{ opacity: 1, scale: 1 }}
                      animate={{ opacity: 0, scale: reduceMotion ? 1 : 0.8 }}
                      exit={{ opacity: 1, scale: 1 }}
                      transition={fade.transition}
                    >
                      <BreadMark ring={false} className="size-full" />
                    </motion.span>
                    <motion.span
                      className="flex"
                      initial={{ opacity: 0, rotate: reduceMotion ? 45 : 0 }}
                      animate={{ opacity: 1, rotate: 45 }}
                      exit={{ opacity: 0, rotate: reduceMotion ? 45 : 0, transition: fade.transition }}
                      transition={motionSprings.snappy}
                    >
                      <Icon name={IconName.PlusBold} size="lg" />
                    </motion.span>
                  </motion.button>
                </>
              )}
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
};
